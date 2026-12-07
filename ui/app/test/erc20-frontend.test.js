"use strict";
// Phase 3B frontend DOM & integration tests for No1d Swap v0.3.0 (ERC-20 USDT + USDC atomic swaps).
// Exercises program.js, actions.js, stagecard.js, operator.js, practice.js, and operator.css via the
// offline DOM harness (program-page-dom.js), with zero network calls and strict CSP/XSS verification.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");
const { NOW, TERMS, mkTick, mkLock } = require("./helpers");
const H = require("./look-harness");
const Practice = require("../lib/practice");
const M = require("../lib/marketref");
const L = require("../lib/launchfacts");

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();
const has = (n, c) => !!(n && n.className && n.className.split(/\s+/).includes(c));
const btnWith = (root, text) => root.all((n) => n.tag === "button" && squash(textOf(n)).includes(text))[0] || null;

const SEP_ETH_HTLC = "0x9d7E5E5aA44D4D6803B9D472F509E7749996d591";
const SEP_ERC20_HTLC = "0x1111111111111111111111111111111111111111";
const MAIN_ETH_HTLC = "0x2222222222222222222222222222222222222222";
const MAIN_ERC20_HTLC = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
const SEP_USDT = "0x7169D38820dfd117C3FA1f22a697dBA58d90BA06";
const SEP_USDC = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
const MAIN_USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const MAIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SWAP_USDT_A = "c3".repeat(16);
const SWAP_USDC_B = "d4".repeat(16);
const BOB_ETH_KEY = "0x" + "b0".repeat(20);
const PAYOUT_ETH = "0x" + "3c".repeat(20);
const PAYOUT_NOID = "o1payoutxxxxxxxxxxxxxxxxxxxxxxxx";
const BOB_NOID = "o1bobparano1daddressxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

/** Program fixture with Phase 3A form.assets + profiles.assets (ETH, USDT, USDC; production ERC-20 deployed by default, overridable via mainnetErc20Deployed: false). */
function erc20Prog(o = {}) {
  const { mainnetErc20Deployed = true, ...rest } = o;
  const prodErc20Contract = mainnetErc20Deployed ? MAIN_ERC20_HTLC : null;
  return F.prog({
    form: {
      assets: ["ETH", "USDT", "USDC"],
      profiles: {
        sepolia: {
          contract: SEP_ETH_HTLC,
          max_noid: "20",
          max_eth: "0.01",
          assets: {
            ETH: { asset: "ETH", symbol: "ETH", decimals: 18, is_erc20: false, token: null, issuer: null, contract: SEP_ETH_HTLC, deployed: true, max_amount: "0.01", max_base_units: "10000000000000000" },
            USDT: { asset: "USDT", symbol: "USDT", decimals: 6, is_erc20: true, token: SEP_USDT, issuer: "Tether", contract: SEP_ERC20_HTLC, deployed: true, max_amount: "25", max_base_units: "25000000" },
            USDC: { asset: "USDC", symbol: "USDC", decimals: 6, is_erc20: true, token: SEP_USDC, issuer: "Circle", contract: SEP_ERC20_HTLC, deployed: true, max_amount: "25", max_base_units: "25000000" },
          },
        },
        rehearsal: {
          contract: null,
          max_noid: "20",
          max_eth: "0.01",
          assets: {
            ETH: { asset: "ETH", symbol: "ETH", decimals: 18, is_erc20: false, token: null, issuer: null, contract: null, deployed: true, max_amount: "0.01", max_base_units: "10000000000000000" },
            USDT: { asset: "USDT", symbol: "USDT", decimals: 6, is_erc20: true, token: SEP_USDT, issuer: "Tether", contract: null, deployed: true, max_amount: "25", max_base_units: "25000000" },
            USDC: { asset: "USDC", symbol: "USDC", decimals: 6, is_erc20: true, token: SEP_USDC, issuer: "Circle", contract: null, deployed: true, max_amount: "25", max_base_units: "25000000" },
          },
        },
        production: {
          contract: MAIN_ETH_HTLC,
          max_noid: "20000",
          max_eth: "1",
          assets: {
            ETH: { asset: "ETH", symbol: "ETH", decimals: 18, is_erc20: false, token: null, issuer: null, contract: MAIN_ETH_HTLC, deployed: true, max_amount: "1", max_base_units: "1000000000000000000" },
            USDT: { asset: "USDT", symbol: "USDT", decimals: 6, is_erc20: true, token: MAIN_USDT, issuer: "Tether", contract: prodErc20Contract, deployed: mainnetErc20Deployed, max_amount: "2500", max_base_units: "2500000000" },
            USDC: { asset: "USDC", symbol: "USDC", decimals: 6, is_erc20: true, token: MAIN_USDC, issuer: "Circle", contract: prodErc20Contract, deployed: mainnetErc20Deployed, max_amount: "2500", max_base_units: "2500000000" },
          },
        },
      },
    },
    swaps: [
      F.summary({
        swap: F.SWAP_A,
        role: "alice",
        label: "You sell 5 NOID for 0.001 ETH",
        give: { coin: "noid", text: "5" },
        get: { coin: "eth", text: "0.001" },
        active: true,
        phase: "created",
      }),
      F.summary({
        swap: SWAP_USDT_A,
        role: "alice",
        asset: "USDT",
        token: SEP_USDT,
        issuer: "Tether",
        quote_amount: "25",
        label: "You sell 40 NOID for 25 USDT",
        give: { coin: "noid", text: "40" },
        get: { coin: "usdt", text: "25" },
        active: true,
        phase: "funding_final",
      }),
      F.summary({
        swap: SWAP_USDC_B,
        role: "bob",
        asset: "USDC",
        token: SEP_USDC,
        issuer: "Circle",
        quote_amount: "25",
        label: "You sell 25 USDC for 40 NOID",
        give: { coin: "usdc", text: "25" },
        get: { coin: "noid", text: "40" },
        active: true,
        phase: "received",
      }),
    ],
    ...rest,
  });
}

function erc20RunPayload(role, asset, o = {}) {
  const token = asset === "USDT" ? SEP_USDT : SEP_USDC;
  const issuer = asset === "USDT" ? "Tether" : "Circle";
  const quoteDec = o.quote_amount || "25";
  const quoteUnits = o.token_amount || "25000000";
  const noidMicro = o.amount_micronoid || 40_000_000;
  const noidDec = o.noid_amount || "40";
  const p = H.cardPayload(role, {
    phase: o.phase || (role === "alice" ? "created" : "received"),
    tick: o.tick || {},
    line_match: o.line_match || null,
    status: o.status || null,
    jobs: o.jobs,
    wallet: o.wallet || {},
    autopilot: o.autopilot || {
      alice: H.AP("alice", {
        expected_typed: `${noidDec} NOID`,
        gets_text: `${quoteDec} ${asset}`,
        statements: [
          ...H.AP("alice").statements,
          H.STMT("stablecoin_issuer_risk", `The swap contract has no admin key, but ${issuer} controls ${asset} and can freeze or blacklist addresses, and ${asset} can lose its $1 peg.`),
        ],
        ...(o.apAlice || {}),
      }),
      bob: H.AP("bob", {
        expected_typed: `${quoteDec} ${asset}`,
        gets_text: `${noidDec} NOID`,
        statements: [
          ...H.AP("bob").statements,
          H.STMT("stablecoin_issuer_risk", `The swap contract has no admin key, but ${issuer} controls ${asset} and can freeze or blacklist addresses, and ${asset} can lose its $1 peg.`),
        ],
        ...(o.apBob || {}),
      }),
    },
    actions: o.actions,
  });
  p.terms = {
    ...TERMS,
    amount_micronoid: noidMicro,
    eth: {
      ...TERMS.eth,
      asset,
      token,
      token_decimals: 6,
      token_amount: quoteUnits,
      amount_wei: "0",
      contract: o.contract || SEP_ERC20_HTLC,
    },
  };
  p.program = {
    ...(p.program || {}),
    swap: role === "alice" ? SWAP_USDT_A : SWAP_USDC_B,
    own_noid: BOB_NOID,
    asset,
    token,
    issuer,
    quote_amount: quoteDec,
    ...(o.program || {}),
  };
  return p;
}

async function openNewForm(extraRoutes = {}, progOverride = {}) {
  const posted = [];
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog(progOverride) }),
      "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: { noid_payout: PAYOUT_NOID, eth_payout: PAYOUT_ETH, eth_payout_profile: "sepolia", bob_noid: BOB_NOID } } }),
      "POST /api/newswap": (u, b) => {
        posted.push(["/api/newswap", b]);
        return { status: 200, body: { ok: true, swap: SWAP_USDT_A } };
      },
      "GET /api/run": () => ({ status: 200, body: erc20RunPayload("alice", "USDT") }),
      ...extraRoutes,
    }),
  });
  await btnWith(page.byId("pg-root"), "New swap").click();
  await page.flush();
  page.posted = posted;
  return page;
}

// ====================================================================
// 1. New-swap form: asset selector, dynamic labels/caps/decimals/pin, payload
// ====================================================================
test("new-swap form: asset selector lists ETH, USDT, USDC (USDT before USDC) and updates labels, 6-dec hints, payout hint, pinned contract, and POST /api/newswap payload", async () => {
  const page = await openNewForm();
  const root = page.byId("pg-root");
  const assetSel = page.byId("ns-eth_asset");
  assert.ok(assetSel, "asset selector #ns-eth_asset is rendered");
  assert.deepEqual(assetSel.children.map((o) => o.attrs.value), ["ETH", "USDT", "USDC"], "USDT listed before USDC");
  assert.equal(assetSel.value, "ETH");
  assert.equal(page.byId("ns-profile").value, "production", "opens on Ethereum mainnet by default");
  assert.equal(page.byId("ns-contract").value, MAIN_ETH_HTLC, "starts with mainnet native ETH pinned contract");

  // Switch to Sepolia to verify Sepolia test limits and Sepolia pins
  page.byId("ns-profile").value = "sepolia";
  await page.byId("ns-profile").fire("change");
  await page.flush();
  assert.equal(page.byId("ns-contract").value, SEP_ETH_HTLC, "switches to Sepolia native ETH pinned contract");

  // Switch to USDT
  assetSel.value = "USDT";
  await assetSel.fire("change");
  await page.flush();

  const roleOpts = page.byId("ns-role").children.map((o) => o.textContent);
  assert.deepEqual(roleOpts, ["I sell NOID and get USDT", "I sell USDT and get NOID"]);
  assert.equal(page.byId("ns-eth_amount").dataset.decimals, "6");
  assert.match(page.byId("ns-eth_amount").getAttribute("aria-label"), /You get USDT/);
  assert.match(squash(textOf(page.byId("ns-hint-eth_amount"))), /at most 25 USDT per swap \(up to 6 decimals\)/);
  assert.equal(page.byId("ns-contract").value, SEP_ERC20_HTLC, "switches to pinned ERC-20 HTLC contract");
  assert.equal(page.byId("ns-token-note").hidden, false);
  assert.match(squash(textOf(page.byId("ns-token-note"))), new RegExp(`Tether USDT.*6 decimals.*${SEP_USDT}`));
  assert.match(squash(textOf(page.byId("ns-hint-eth_payout"))), /The USDT you get and any leftover ETH gas are sent here/);

  // Quote convert block uses usdt classes and glyph
  const quoteBox = page.byId("ns-eth_amount").closest(".field");
  assert.ok(has(quoteBox, "amt-usdt"), `expected amt-usdt class, got ${quoteBox.className}`);
  assert.ok(quoteBox.querySelector("svg.coin.solid.usdt"), "USDT SVG glyph rendered");
  assert.equal(squash(textOf(quoteBox.querySelector(".tic"))), "USDT");

  // Fill form and submit USDT swap -> sends eth_asset, eth_token, token_amount (no eth_amount)
  page.byId("ns-noid_amount").value = "40";
  page.byId("ns-eth_amount").value = "25";
  page.byId("ns-bob_noid").value = BOB_NOID;
  page.byId("ns-bob_eth").value = BOB_ETH_KEY;
  await page.byId("ns-go").click();
  await page.flush();
  assert.equal(page.posted.length, 1);
  const fUsdt = page.posted[0][1].fields;
  assert.equal(fUsdt.eth_asset, "USDT");
  assert.equal(fUsdt.eth_token, SEP_USDT);
  assert.equal(fUsdt.token_amount, "25");
  assert.equal(fUsdt.eth_amount, undefined, "ERC-20 submit omits eth_amount");
  assert.equal(fUsdt.contract, SEP_ERC20_HTLC);

  // Open fresh form and verify native ETH payload remains 100% unchanged
  const ethPage = await openNewForm();
  ethPage.byId("ns-noid_amount").value = "5";
  ethPage.byId("ns-eth_amount").value = "0.001";
  ethPage.byId("ns-bob_noid").value = BOB_NOID;
  ethPage.byId("ns-bob_eth").value = BOB_ETH_KEY;
  await ethPage.byId("ns-go").click();
  await ethPage.flush();
  const fEth = ethPage.posted[0][1].fields;
  assert.equal(fEth.eth_amount, "0.001");
  assert.equal(fEth.eth_asset, undefined, "native ETH omits eth_asset");
  assert.equal(fEth.eth_token, undefined, "native ETH omits eth_token");
  assert.equal(fEth.token_amount, undefined, "native ETH omits token_amount");
  void root;
});

// ====================================================================
// 2. Mainnet deployed ERC-20 (live pin) + defensive undeployed UI branch
// ====================================================================
test("new-swap form: live deployed mainnet USDT/USDC populates pinned mainnet ERC-20 HTLC, hides #ns-undeployed, enables Make the swap, and submits v2 payload", async () => {
  const page = await openNewForm();
  const prof = page.byId("ns-profile");
  const assetSel = page.byId("ns-eth_asset");
  const go = page.byId("ns-go");
  const undeployed = page.byId("ns-undeployed");

  assert.equal(undeployed.hidden, true, "hidden on Sepolia ETH");
  prof.value = "production";
  await prof.fire("change");
  await page.flush();
  assert.equal(undeployed.hidden, true, "still hidden on mainnet ETH");
  assert.equal(page.byId("ns-contract").value, MAIN_ETH_HTLC);

  // Switch to USDT on deployed mainnet
  assetSel.value = "USDT";
  await assetSel.fire("change");
  await page.flush();
  assert.equal(undeployed.hidden, true, "#ns-undeployed stays hidden when mainnet USDT is deployed");
  assert.equal(page.byId("ns-contract").value, MAIN_ERC20_HTLC, "populates pinned mainnet HTLCPoseidonERC20");
  assert.match(squash(textOf(page.byId("ns-hint-eth_amount"))), /At most 2,500 USDT per swap on mainnet \(up to 6 decimals\)/);
  assert.match(squash(textOf(page.byId("ns-token-note"))), new RegExp(`Tether USDT.*6 decimals.*${MAIN_USDT}`));
  assert.equal(go.disabled, false, "Make the swap stays enabled on deployed mainnet USDT");

  // Switch to USDC on deployed mainnet
  assetSel.value = "USDC";
  await assetSel.fire("change");
  await page.flush();
  assert.equal(undeployed.hidden, true, "#ns-undeployed stays hidden when mainnet USDC is deployed");
  assert.equal(page.byId("ns-contract").value, MAIN_ERC20_HTLC, "populates pinned mainnet HTLCPoseidonERC20 for USDC");
  assert.match(squash(textOf(page.byId("ns-hint-eth_amount"))), /At most 2,500 USDC per swap on mainnet \(up to 6 decimals\)/);
  assert.match(squash(textOf(page.byId("ns-token-note"))), new RegExp(`Circle USDC.*6 decimals.*${MAIN_USDC}`));
  assert.equal(go.disabled, false, "Make the swap stays enabled on deployed mainnet USDC");

  // Submit mainnet USDC swap and verify payload carries pinned mainnet contract & canonical mainnet token
  page.byId("ns-noid_amount").value = "100";
  page.byId("ns-eth_amount").value = "250";
  page.byId("ns-bob_noid").value = BOB_NOID;
  page.byId("ns-bob_eth").value = BOB_ETH_KEY;
  page.byId("ns-eth_payout").value = "0x921f6A054D99cAf681D74Ca1508476B914F98508";
  for (const cb of page.byId("pg-root").all((n) => n.tag === "input" && n.attrs.type === "checkbox" && n.attrs.id && n.attrs.id.startsWith("ns-chk-"))) {
    cb.checked = true;
    await cb.fire("change");
  }
  await page.flush();
  assert.equal(go.disabled, false);
  await go.click();
  await page.flush();
  assert.equal(page.posted.length, 1);
  const fMain = page.posted[0][1].fields;
  assert.equal(fMain.profile, "production");
  assert.equal(fMain.eth_asset, "USDC");
  assert.equal(fMain.eth_token, MAIN_USDC);
  assert.equal(fMain.token_amount, "250");
  assert.equal(fMain.contract, MAIN_ERC20_HTLC);
  assert.equal(fMain.eth_amount, undefined);
});

test("new-swap form: defensive undeployed ERC-20 branch (pinned contract null) shows #ns-undeployed, disables Make the swap, and refuses submission", async () => {
  const page = await openNewForm({}, { mainnetErc20Deployed: false });
  const prof = page.byId("ns-profile");
  const assetSel = page.byId("ns-eth_asset");
  const go = page.byId("ns-go");
  const undeployed = page.byId("ns-undeployed");

  assert.equal(undeployed.hidden, true, "hidden on Sepolia ETH");
  prof.value = "production";
  await prof.fire("change");
  await page.flush();
  assert.equal(undeployed.hidden, true, "still hidden on mainnet ETH");
  assert.equal(page.byId("ns-contract").value, MAIN_ETH_HTLC);

  // Switch to USDT on mainnet (fixture: contract: null, deployed: false)
  assetSel.value = "USDT";
  await assetSel.fire("change");
  await page.flush();
  assert.equal(undeployed.hidden, false, "undeployed notice shown for mainnet USDT when fixture contract is null");
  assert.match(squash(textOf(undeployed)), /ERC-20 mainnet HTLC is not yet deployed/);
  assert.match(squash(textOf(page.byId("ns-hint-eth_amount"))), /At most 2,500 USDT per swap on mainnet \(up to 6 decimals\)/);
  assert.equal(page.byId("ns-contract").value, "", "clears contract when ERC-20 mainnet is undeployed");
  assert.equal(go.disabled, true, "submit button disabled when undeployed");

  // Even a forced click never calls POST /api/newswap
  go.disabled = false;
  await go.click();
  await page.flush();
  assert.equal(page.posted.length, 0, "POST /api/newswap must not fire for undeployed mainnet ERC-20");
  assert.match(squash(textOf(page.byId("ns-general"))), /ERC-20 mainnet HTLC is not yet deployed/);
  assert.equal(go.disabled, true, "button re-disabled after blocked submit");

  // Switch back to ETH on mainnet -> notice hides and native mainnet contract restores
  assetSel.value = "ETH";
  await assetSel.fire("change");
  await page.flush();
  assert.equal(undeployed.hidden, true, "undeployed notice hides when switching back to ETH");
  assert.equal(page.byId("ns-contract").value, MAIN_ETH_HTLC);
  assert.equal(go.disabled, false);
});

// ====================================================================
// 3. v: 2 invitation fillInvitation & clearInvitation round-trip
// ====================================================================
test("new-swap form: v: 2 ERC-20 invitation code fills eth_asset, eth_token, token_amount and role switch clears back to ETH", async () => {
  const page = await openNewForm({
    "POST /api/invitation/parse": (u, b) => {
      assert.equal(b.code, "no1dinv1:stubv2usdt");
      return {
        status: 200,
        body: {
          ok: true,
          fields: {
            v: 2,
            profile: "sepolia",
            contract: SEP_ERC20_HTLC,
            contract_version: "1",
            eth_asset: "USDT",
            eth_token: SEP_USDT,
            token_amount: "12.5",
            noid_amount: "20",
            bob_noid: BOB_NOID,
            bob_eth: BOB_ETH_KEY,
          },
        },
      };
    },
    "POST /api/invitation/open": () => ({
      status: 200,
      body: {
        ok: true,
        chosen: true,
        fields: {
          v: 2,
          profile: "sepolia",
          contract: SEP_ERC20_HTLC,
          contract_version: "1",
          eth_asset: "USDC",
          eth_token: SEP_USDC,
          token_amount: "18.25",
          noid_amount: "30",
          bob_noid: BOB_NOID,
          bob_eth: BOB_ETH_KEY,
        },
      },
    }),
  });

  // Paste v: 2 USDT invitation code
  page.byId("ns-inv-code").value = "no1dinv1:stubv2usdt";
  await page.byId("ns-paste-invitation").click();
  await page.flush();
  assert.equal(page.byId("ns-eth_asset").value, "USDT");
  assert.equal(page.byId("ns-eth_amount").value, "12.5");
  assert.equal(page.byId("ns-noid_amount").value, "20");
  assert.equal(page.byId("ns-contract").value, SEP_ERC20_HTLC);
  assert.match(squash(textOf(page.byId("ns-token-note"))), /Tether USDT/);
  assert.equal(page.byId("ns-inv-note").hidden, false);

  // Switch role Alice -> Bob triggers clearInvitation(), resetting back to ETH on default profile (mainnet)
  page.byId("ns-role").value = "bob";
  await page.byId("ns-role").fire("change");
  await page.flush();
  assert.equal(page.byId("ns-eth_asset").value, "ETH", "clearInvitation resets asset to ETH");
  assert.equal(page.byId("ns-eth_amount").value, "", "clearInvitation clears amount");
  assert.equal(page.byId("ns-profile").value, "production", "clearInvitation resets profile to default (production)");
  assert.equal(page.byId("ns-contract").value, MAIN_ETH_HTLC, "clearInvitation restores native ETH pin");
  assert.equal(page.byId("ns-token-note"), null, "clearInvitation removes ERC-20 token note");
  assert.equal(page.byId("ns-inv-note").hidden, true);

  // Open v: 2 USDC invitation file -> switches back to Alice + USDC
  await page.byId("ns-open-invitation").click();
  await page.flush();
  assert.equal(page.byId("ns-role").value, "alice");
  assert.equal(page.byId("ns-eth_asset").value, "USDC");
  assert.equal(page.byId("ns-eth_amount").value, "18.25");
  assert.match(squash(textOf(page.byId("ns-token-note"))), /Circle USDC/);
});

// ====================================================================
// 4. Direct NOID/USD market reference rate on USDT/USDC (with eth_usd: null)
// ====================================================================
test("market reference rate: direct NOID/USD renders cleanly on USDT/USDC even when eth_usd is null (form + approval card)", async () => {
  const nowMs = Date.now();
  const freshRef = {
    eth_usd: null,
    noid_usd: 0.64,
    venue: "SafeTrade NOID/USDT",
    volume: 25000,
    generated_ms: nowMs - 5 * 60 * 1000,
    noid_ts_ms: nowMs - 5 * 60 * 1000,
    noid_stale: false,
  };
  const page = await openNewForm({
    "GET /api/market": () => ({ status: 200, body: { state: "ok", ref: freshRef } }),
  });

  // Switch to mainnet (production)
  page.byId("ns-profile").value = "production";
  await page.byId("ns-profile").fire("change");
  await page.flush();

  // With ETH selected and eth_usd === null: reference rate is unavailable
  assert.equal(page.byId("ns-market").hidden, false);
  assert.match(squash(textOf(page.byId("ns-market"))), /No market price to compare with right now \(no ETH price yet\)/);

  // Switch to USDT + type amounts (40 NOID for 25 USDT => 1 USDT = 1.6 NOID vs 1 / 0.64 = 1.5625 NOID)
  page.byId("ns-eth_asset").value = "USDT";
  await page.byId("ns-eth_asset").fire("change");
  page.byId("ns-noid_amount").value = "40";
  page.byId("ns-eth_amount").value = "25";
  await page.byId("ns-eth_amount").fire("input");
  await page.flush();

  const mkText = squash(textOf(page.byId("ns-market")));
  assert.match(mkText, /Market reference: 1 USDT ≈ 1\.563 NOID \(\$1 peg assumed;.*SafeTrade NOID\/USDT\)/);
  assert.match(mkText, /This swap: 1 USDT = 1\.6 NOID, 2 % above the reference/);

  // Approval card on mainnet for USDC with eth_usd: null also renders direct NOID/USD rate
  const apPayload = erc20RunPayload("bob", "USDC", {
    phase: "received",
    line_match: H.LM,
    program: {
      mainnet: true,
      limits_read: true,
      market: { state: "ok", ref: freshRef },
      launch: {
        mainnet: true,
        profile: "production",
        asset: "USDC",
        rate: L.rate(40_000_000n, 25_000_000n, { asset: "USDC" }),
        fees: null,
        times: { usual_min: 55, back_after_s: 8400, bob_online_min: 75 },
      },
    },
  });
  const apPage = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: apPayload }),
    }),
  });
  const rows = apPage.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[2].click(); // USDC Bob swap
  await apPage.flush();
  const apMarket = apPage.byId("pg-card").querySelector(".market-ref");
  assert.ok(apMarket, "approval card renders .market-ref for mainnet USDC");
  const apMkText = squash(textOf(apMarket));
  assert.match(apMkText, /Market reference: 1 USDC ≈ 1\.563 NOID \(\$1 peg assumed;/);
  assert.match(apMkText, /This swap: 1 USDC = 1\.6 NOID/);
  void M;
  void L;
});

// ====================================================================
// 5. Swap list rows & swapbar / header coin badges
// ====================================================================
test("swap list and swap header render USDT/USDC coin badges while leaving native ETH rows untouched", async () => {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: erc20RunPayload("alice", "USDT", { phase: "funding_final", line_match: H.LM, autopilot: { alice: H.ON("alice"), bob: H.AP("bob") } }) }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  assert.equal(rows.length, 3);
  // Row 0: native ETH -> no pill-usdt / pill-usdc tag
  assert.equal(rows[0].querySelector(".pill-usdt"), null);
  assert.equal(rows[0].querySelector(".pill-usdc"), null);
  // Row 1: USDT -> coin-usdt glyph + pill-usdt tag
  assert.ok(rows[1].querySelector("svg.coin.solid.usdt"), "USDT row renders USDT coin glyph");
  assert.ok(rows[1].querySelector(".tag.pill-usdt"), "USDT row renders pill-usdt badge");
  assert.ok(rows[1].querySelector("span.amt.usdt"), "USDT amount styled with amt usdt");
  // Row 2: USDC -> coin-usdc glyph + pill-usdc tag
  assert.ok(rows[2].querySelector("svg.coin.solid.usdc"), "USDC row renders USDC coin glyph");
  assert.ok(rows[2].querySelector(".tag.pill-usdc"), "USDC row renders pill-usdc badge");
  assert.ok(rows[2].querySelector("span.amt.usdc"), "USDC amount styled with amt usdc");

  // Click USDT row -> swapbar & header carry pill-usdt badge & USDT leg
  await rows[1].click();
  await page.flush();
  assert.ok(page.byId("pg-swapbar").querySelector(".tag.pill-usdt"), "swapbar shows USDT ERC-20 pill");
  assert.match(squash(textOf(page.byId("pg-swapbar"))), /USDT ERC-20/);
  assert.ok(page.byId("swap-head").querySelector(".leg.usdt"), "swap-head draws USDT leg");
  assert.ok(page.byId("swap-head").querySelector(".tag.pill-usdt"), "swap-head headline carries USDT ERC-20 badge");
  assert.match(squash(textOf(page.byId("swap-head"))), /25USDT|25 USDT/);
});

// ====================================================================
// 6. Bob dual-funding deposit UI (USDT + ETH gas) & depositSeen gating
// ====================================================================
test("Bob dual-funding deposit card: shows USDT row + ETH gas row, 6-dec shortfall, and depositSeen requires BOTH covered", async () => {
  const makeBobStatus = ({ tokenCovered, ethCovered, tokenBal = "10000000", ethBal = "2000000000000000", omitToken = false }) => ({
    at: NOW,
    age_s: 5,
    ok: true,
    problems: [],
    show: true,
    noid: null,
    eth: {
      address: BOB_ETH_KEY,
      required_wei: "2000000000000000",
      reserve_wei: "2000000000000000",
      amount_wei: "0",
      balance_wei: ethBal,
      shortfall_wei: ethCovered ? "0" : "1000000000000000",
      covered: ethCovered,
      key_checked: true,
    },
    ...(omitToken
      ? {}
      : {
          token: {
            address: BOB_ETH_KEY,
            asset: "USDT",
            token: SEP_USDT,
            required: "25000000",
            balance: tokenBal,
            shortfall: tokenCovered ? "0" : "15000000",
            covered: tokenCovered,
            key_checked: true,
          },
        }),
  });

  async function openBobDeposit(st) {
    const payload = erc20RunPayload("bob", "USDT", {
      phase: "funding_final",
      line_match: H.LM,
      status: st,
      apBob: { on: true, doing: "Waiting for your deposit.", approved_at: NOW - 60 },
    });
    const page = await loadPage({
      fetch: F.router({
        "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
        "GET /api/run": () => ({ status: 200, body: payload }),
      }),
    });
    const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
    await rows[2].click();
    await page.flush();
    return { page, payload };
  }

  // Case A: ETH gas covered, USDT short (10 / 25 USDT) -> stays on Deposit stage!
  const caseA = await openBobDeposit(makeBobStatus({ tokenCovered: false, ethCovered: true, tokenBal: "10000000" }));
  assert.equal(caseA.page.window.NoidActions.card.depositSeen(caseA.payload.actions, "bob"), false, "ETH-only covered must NOT satisfy depositSeen");
  assert.equal(squash(textOf(caseA.page.byId("pg-headline"))), "Deposit 25 USDT and 0.002 ETH");
  const depRows = caseA.page.byId("pg-card").all((n) => has(n, "deposit-row"));
  assert.equal(depRows.length, 2, "Bob ERC-20 deposit renders 2 rows (token + ETH gas)");
  assert.match(squash(textOf(depRows[0])), /USDT to deposit \(ERC-20 on Ethereum\).*not yet.*Send at least 25 USDT/);
  assert.match(squash(textOf(depRows[1])), /ETH to deposit \(for gas\).*seen.*Send at least 0\.002 ETH.*to the same Ethereum address.*Pays Ethereum gas for approve, lock, and refund\/sweep\./);
  assert.match(squash(textOf(caseA.page.byId("pg-card"))), /Short: this key holds 10 USDT of 25 USDT; send 15 USDT more\./);

  // Case B: USDT covered, ETH gas short -> stays on Deposit stage!
  const caseB = await openBobDeposit(makeBobStatus({ tokenCovered: true, ethCovered: false, tokenBal: "25000000", ethBal: "1000000000000000" }));
  assert.equal(caseB.page.window.NoidActions.card.depositSeen(caseB.payload.actions, "bob"), false, "token-only covered must NOT satisfy depositSeen");
  assert.equal(squash(textOf(caseB.page.byId("pg-headline"))), "Deposit 25 USDT and 0.002 ETH");

  // Case C: Token status omitted on ERC-20 Bob -> fail-closed false!
  const caseC = await openBobDeposit(makeBobStatus({ tokenCovered: true, ethCovered: true, omitToken: true }));
  assert.equal(caseC.page.window.NoidActions.card.depositSeen(caseC.payload.actions, "bob"), false, "missing token status must fail closed");

  // Case D: BOTH USDT and ETH gas covered -> depositSeen true, advances past Deposit stage!
  const caseD = await openBobDeposit(makeBobStatus({ tokenCovered: true, ethCovered: true, tokenBal: "25000000" }));
  assert.equal(caseD.page.window.NoidActions.card.depositSeen(caseD.payload.actions, "bob"), true, "both covered satisfies depositSeen");
  assert.equal(squash(textOf(caseD.page.byId("pg-headline"))), "The other person's funding is final");
});

// ====================================================================
// 7. Approval card: typed USDT/USDC, issuer-risk banner, checkbox, ETH fees
// ====================================================================
test("approval card: USDT/USDC shows convert blocks, issuer-risk callout banner above checkboxes, requires stablecoin_issuer_risk + typed amount, and keeps fees in ETH", async () => {
  const bobStatus = {
    at: NOW,
    age_s: 4,
    ok: true,
    problems: [],
    show: true,
    noid: null,
    eth: { address: BOB_ETH_KEY, required_wei: "2000000000000000", reserve_wei: "2000000000000000", amount_wei: "0", balance_wei: "0", shortfall_wei: "2000000000000000", covered: false, key_checked: true },
    token: { address: BOB_ETH_KEY, asset: "USDT", token: SEP_USDT, required: "25000000", balance: "0", shortfall: "25000000", covered: false, key_checked: true },
  };
  const payload = erc20RunPayload("bob", "USDT", { phase: "received", line_match: H.LM, status: bobStatus });
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: payload }),
      "POST /api/autopilot": () => ({ status: 200, body: { ok: true } }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[2].click();
  await page.flush();

  const apBox = page.byId("pg-card").querySelector(".autopilot-box");
  assert.ok(apBox, "approval box rendered on stage card");
  // Convert blocks render USDT glyph + side usdt
  const cv = apBox.querySelector(".convert");
  assert.ok(cv && cv.querySelector(".side.usdt"), "convert block renders side.usdt");
  assert.ok(apBox.querySelector("svg.coin.solid.usdt"), "convert block renders USDT glyph");
  // Kept back for fees is in ETH (gas reserve)
  assert.match(squash(textOf(apBox)), /Kept back for fees 0\.002 ETH/);
  // Issuer-risk callout banner rendered ABOVE .stmts
  const banner = apBox.querySelector(".issuer-risk-banner");
  const stmts = apBox.querySelector(".stmts");
  assert.ok(banner, "issuer-risk callout banner rendered for USDT");
  assert.ok(stmts, "statements container rendered");
  assert.ok(apBox.children.indexOf(banner) < apBox.children.indexOf(stmts), "issuer-risk banner appears before checkboxes");
  assert.match(squash(textOf(banner)), /USDT issuer risk.*no admin key.*Tether.*freeze.*blacklist.*\$1 peg/i);

  // stablecoin_issuer_risk checkbox is required along with typed "25 USDT"
  const issuerCb = page.byId("ap-stmt-stablecoin_issuer_risk");
  assert.ok(issuerCb, "stablecoin_issuer_risk checkbox present");
  const typed = page.byId("ap-typed");
  const approveBtn = btnWith(apBox, "Approve");
  assert.equal(approveBtn.disabled, true);

  // Tick all non-issuer boxes + type "25 USDT" -> STILL disabled without issuer checkbox
  for (const cb of apBox.all((n) => n.tag === "input" && n.attrs.type === "checkbox")) {
    if (cb.attrs.id !== "ap-stmt-stablecoin_issuer_risk") {
      cb.checked = true;
      await cb.fire("change");
    }
  }
  typed.value = "25 USDT";
  await typed.fire("input");
  assert.equal(approveBtn.disabled, true, "cannot approve without ticking stablecoin_issuer_risk");

  // Tick issuer checkbox -> Approve enables!
  issuerCb.checked = true;
  await issuerCb.fire("change");
  assert.equal(approveBtn.disabled, false, "Approve enables once all checkboxes + '25 USDT' match");

  // Native ETH swap MUST NOT render .issuer-risk-banner
  const ethPage = await H.openSwap(F.SWAP_A, (r) => H.cardPayload(r, { phase: "created", line_match: H.LM }));
  assert.equal(ethPage.byId("pg-card").querySelector(".issuer-risk-banner"), null, "native ETH never shows issuer-risk banner");
});

// ====================================================================
// 8. Stage card trust footer honesty & dynamic ERC-20 headlines
// ====================================================================
test("stage card & ticket: honest trust footer distinguishes HTLC vs Tether/Circle freeze keys, native ETH unchanged, dynamic headlines", async () => {
  // Native ETH: keeps exact v0.2.x trust footer verbatim
  const ethPage = await H.openSwap(F.SWAP_A, (r) => H.cardPayload(r, { phase: "funding_final", line_match: H.LM, autopilot: { alice: H.ON("alice"), bob: H.AP("bob") } }));
  assert.equal(
    squash(textOf(ethPage.byId("pg-ticket").querySelector(".tk-trust"))),
    "Non-custodial: your coins are held by this swap's own wallet and contracts, never by a third party."
  );
  assert.equal(squash(textOf(ethPage.byId("pg-headline"))), "Waiting for the other person to lock their ETH");

  // USDT (Alice, funding_final): honest Tether trust footer & dynamic headline
  const usdtPayload = erc20RunPayload("alice", "USDT", {
    phase: "funding_final",
    line_match: H.LM,
    apAlice: { on: true, doing: "Watching Ethereum for Bob's lock.", approved_at: NOW - 60 },
  });
  const usdtPage = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: usdtPayload }),
    }),
  });
  const usdtRows = usdtPage.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await usdtRows[1].click();
  await usdtPage.flush();
  assert.equal(squash(textOf(usdtPage.byId("pg-headline"))), "Waiting for the other person to lock their USDT");
  const usdtTrust = usdtPage.byId("pg-ticket").querySelector(".tk-trust");
  assert.ok(has(usdtTrust, "erc20"));
  const usdtTrustText = squash(textOf(usdtTrust));
  assert.match(usdtTrustText, /HTLC contract has no admin key.*Tether controls freeze and blacklist keys on USDT.*\$1 peg/);
  assert.ok(!/never by a third party|no company can freeze/i.test(usdtTrustText), "must not claim no third party can freeze USDT");
  assert.ok(usdtPage.byId("pg-ticket").querySelector(".tk-leg.usdt"), "ticket draws USDT leg");

  // USDC (Bob, locked): honest Circle trust footer & dynamic headline
  const usdcPayload = erc20RunPayload("bob", "USDC", {
    phase: "locked",
    tick: { eth: { lock: mkLock({ claimed: false, refunded: false }), t_reveal: NOW + 3600 } },
    line_match: H.LM,
    apBob: { on: true, doing: "Watching Ethereum for Alice's reveal.", approved_at: NOW - 60 },
  });
  const usdcPage = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: usdcPayload }),
    }),
  });
  const usdcRows = usdcPage.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await usdcRows[2].click();
  await usdcPage.flush();
  assert.equal(squash(textOf(usdcPage.byId("pg-headline"))), "Your USDC is locked");
  const usdcTrustText = squash(textOf(usdcPage.byId("pg-ticket").querySelector(".tk-trust")));
  assert.match(usdcTrustText, /HTLC contract has no admin key.*Circle controls freeze and blacklist keys on USDC.*\$1 peg/);
  assert.ok(!/never by a third party|no company can freeze/i.test(usdcTrustText), "must not claim no third party can freeze USDC");
});

// ====================================================================
// 9. Ordered sweeps UI: send-sweep-token-* strictly before send-sweep-eth-*
// ====================================================================
test("ordered sweeps: send-sweep-token-* renders strictly before send-sweep-eth-* with token_sweep_first explanation and Alice done stage tracks both sweeps", async () => {
  const mkSweepSpends = () => ({
    "send-sweep-eth-alice": {
      id: "send-sweep-eth-alice",
      dry_id: "dry-sweep-eth-alice",
      role: "alice",
      kind: "sweep_eth",
      relevant: true,
      eligible: false,
      command: "wallet-sweep-eth alice",
      expected_typed: "0.001 ETH",
      plain: { title: "Sweep leftover ETH to your payout address", lines: ["Sends leftover ETH gas."] },
      reasons: [{ code: "token_sweep_first", text: "Sweep USDT first before sweeping leftover ETH gas." }],
    },
    "send-sweep-token-alice": {
      id: "send-sweep-token-alice",
      dry_id: "dry-sweep-token-alice",
      role: "alice",
      kind: "sweep_token",
      relevant: true,
      eligible: true,
      command: "wallet-sweep-token alice",
      expected_typed: "25 USDT",
      plain: { title: "Sweep token to your payout address", lines: ["Sends 25 USDT to your payout address."] },
      reasons: [],
    },
  });

  // Step 1: Neither token nor ETH swept yet (manual mode, autopilot off) -> stage is "Swap settled" with spendBlock
  const doneTick = { instance: null, action: "done" };
  const payload1 = erc20RunPayload("alice", "USDT", {
    phase: "done",
    tick: doneTick,
    line_match: H.LM,
    wallet: { swept: { noid: true, token_alice: false, eth_alice: false } },
    actions: { spends: mkSweepSpends() },
    apAlice: { on: false },
  });
  const page1 = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: payload1 }),
    }),
  });
  const rows1 = page1.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows1[1].click();
  await page1.flush();

  assert.equal(squash(textOf(page1.byId("pg-headline"))), "Swap settled", "not Swap complete until token + ETH swept");
  assert.match(squash(textOf(page1.byId("pg-card"))), /sweeps USDT first, then leftover ETH gas/);

  const boxes = page1.byId("pg-card").all((n) => n.tag === "section" && has(n, "spend-box"));
  assert.equal(boxes.length, 2, "both token sweep and ETH sweep boxes rendered");
  assert.equal(boxes[0].getAttribute("aria-label"), "Sweep USDT to your payout address", "token sweep renders strictly FIRST");
  assert.match(squash(textOf(boxes[0])), /Sweep USDT to your payout address.*while this swap's Ethereum key still holds ETH to pay gas/);
  assert.match(squash(textOf(boxes[1])), /Sweep USDT first: sweeping ETH before USDT would leave no gas on this key to move them/);

  // Step 2: Token swept, ETH not swept yet -> still "Swap settled", says USDT sent and sweeping leftover ETH gas
  const payload2 = erc20RunPayload("alice", "USDT", {
    phase: "done",
    tick: doneTick,
    line_match: H.LM,
    wallet: { swept: { noid: true, token_alice: true, eth_alice: false } },
    apAlice: { on: true, doing: "Sweeping leftover ETH." },
  });
  const page2 = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: payload2 }),
    }),
  });
  await page2.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[1].click();
  await page2.flush();
  assert.equal(squash(textOf(page2.byId("pg-headline"))), "Swap settled");
  assert.match(squash(textOf(page2.byId("pg-card"))), /Your USDT was sent\. The program is sweeping leftover ETH gas/);

  // Step 3: BOTH token & ETH swept -> "Swap complete" with token sweep row & receipt before ETH sweep
  const tokTx = "0x" + "1a".repeat(32);
  const ethTx = "0x" + "2b".repeat(32);
  const payload3 = erc20RunPayload("alice", "USDT", {
    phase: "done",
    tick: doneTick,
    line_match: H.LM,
    wallet: { swept: { noid: true, token_alice: true, eth_alice: true } },
    jobs: [
      F.job("setup"),
      F.job("wallet-setup-alice"),
      F.job("send-sweep-token-alice", { files: [{ name: "sweep-token.json", summary: { txHash: tokTx, sweep: { amount: "25000000", feeWei: "65000000000000", payout: PAYOUT_ETH } } }] }),
      F.job("send-sweep-eth-alice", { files: [{ name: "sweep-eth.json", summary: { txHash: ethTx, sweep: { valueWei: "800000000000000", feeWei: "21000000000000", payout: PAYOUT_ETH } } }] }),
    ],
    apAlice: { on: true, doing: "Done." },
  });
  const page3 = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: payload3 }),
    }),
  });
  await page3.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[1].click();
  await page3.flush();
  assert.equal(squash(textOf(page3.byId("pg-headline"))), "Swap complete");
  const doneBox = page3.byId("pg-card").querySelector(".sc-done");
  assert.ok(doneBox && doneBox.querySelector(".side.usdt"), "done card draws USDT side");
  const doneText = squash(textOf(page3.byId("pg-card")));
  assert.match(doneText, /USDT reached your address 25 USDT/);
  assert.ok(doneText.indexOf("USDT reached your address") < doneText.indexOf("Left over, sent to you"), "token sweep row appears before ETH sweep row");
  const tkText = squash(textOf(page3.byId("pg-ticket")));
  assert.ok(tkText.includes("Token sweep to your address, on Ethereum"), "receipts ticket includes token sweep tx");
  assert.ok(tkText.indexOf("Token sweep to your address") < tkText.indexOf("Sweep to your address"), "token sweep receipt appears before ETH sweep receipt");
});

// ====================================================================
// 10. Practice mode: USDT & USDC selection, ticket & approval
// ====================================================================
test("practice mode: supports selecting ETH, USDT, or USDC (defaulting to ETH), posts asset, renders token ticket & issuer-risk checkbox", async () => {
  let now = 1_800_000_000;
  const host = Practice.createHost();
  const starts = [];
  const call = (fn) => (u, b) => {
    try {
      return { status: 200, body: fn(b) };
    } catch (e) {
      return { status: e.status || 500, body: { error: e.message } };
    }
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog({ swaps: [] }) }),
      "GET /api/practice": () => ({ status: 200, body: Practice.get(host, now) }),
      "POST /api/practice/start": call((b) => {
        starts.push(b);
        return Practice.start(host, b, now);
      }),
      "POST /api/practice/act": call((b) => Practice.act(host, b, now)),
      "POST /api/practice/skip": call((b) => Practice.skip(host, b, now)),
      "POST /api/practice/end": call((b) => Practice.end(host, b)),
    }),
  });
  await page.byId("pg-practice").click();
  await page.flush();

  const root = page.byId("pg-root");
  const prAsset = page.byId("pr-asset");
  assert.ok(prAsset, "practice asset selector #pr-asset present");
  assert.deepEqual(prAsset.children.map((o) => o.attrs.value), ["ETH", "USDT", "USDC"]);
  assert.equal(prAsset.value, "ETH", "defaults to ETH");

  // Select USDC and verify Bob label + scenario description update
  prAsset.value = "USDC";
  await prAsset.fire("change");
  await page.flush();
  assert.match(squash(textOf(root)), /You sell USDC/);
  assert.match(squash(textOf(root.querySelector("#pr-sc-bob-never-locks").closest("label"))), /the other person never locks their USDC/);

  // Pick Bob + Start
  const bobRadio = root.querySelector("#pr-role-bob");
  bobRadio.checked = true;
  await bobRadio.fire("change");
  await btnWith(root, "Start the practice").click();
  await page.flush();
  assert.deepEqual(starts, [{ scenario: "settled", role: "bob", asset: "USDC" }]);

  // Practice ticket renders 25 USDC with usdc class & glyph
  const tk = root.querySelector(".pr-ticket");
  assert.ok(tk.querySelector(".tk-leg.usdc"), "practice ticket draws USDC leg");
  assert.ok(tk.querySelector("svg.coin.solid.usdc"), "practice ticket draws USDC glyph");
  assert.match(squash(textOf(tk)), /25USDC|25 USDC/);

  // Walk Bob to approval step and confirm stablecoin_issuer_risk checkbox + "25 USDC"
  await btnWith(root, "Save an invitation").click();
  await page.flush();
  await btnWith(root, "Choose the other person's file").click();
  await page.flush();
  const cl = root.querySelector("#cl-match");
  cl.checked = true;
  await cl.fire("change");
  await btnWith(root, "Confirm").click();
  await page.flush();
  assert.ok(root.querySelector("#ap-stmt-stablecoin_issuer_risk"), "practice USDC approval requires stablecoin_issuer_risk checkbox");
  assert.match(squash(textOf(root)), /25 USDC/);
});

// ====================================================================
// 12. Audit Fix Track F3 regressions (A3-#2, A3-#3, A3-#4, A3-#6)
// ====================================================================

test("F3 [A3-#2]: operator.js paramRows() normalizes lowercase/mixed p.asset ('usdt'/'usdc') so amount_wei renders 6-dec token units (never 0.000000000025 ETH)", async () => {
  for (const [rawAsset, upper] of [["usdt", "USDT"], [" usdc ", "USDC"]]) {
    const payload = erc20RunPayload("bob", upper, {
      phase: "funding_final",
      line_match: H.LM,
      tick: {
        action: {
          action: "lock_eth",
          reason: `Ready to lock 25 ${upper}.`,
          asset: rawAsset,
          amount_wei: "25000000",
          token_amount: "25000000",
        },
      },
      apBob: { on: false },
    });
    const page = await loadPage({
      fetch: F.router({
        "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
        "GET /api/run": () => ({ status: 200, body: payload }),
      }),
    });
    await page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[2].click();
    await page.flush();
    const naText = squash(textOf(page.byId("next-action")));
    assert.match(naText, new RegExp(`25 ${upper}`), `expected 25 ${upper} in next-action, got: ${naText}`);
    assert.ok(!naText.includes("0.000000000025 ETH"), `must NOT format 6-dec ${upper} as ETH: ${naText}`);
  }

  // Native ETH (no ERC-20 asset) still formats amount_wei as 18-dec ETH
  const ethPage = await H.openSwap(F.SWAP_A, (r) =>
    H.cardPayload(r, {
      phase: "funding_final",
      line_match: H.LM,
      tick: { action: { action: "lock_eth", reason: "Ready to lock ETH.", amount_wei: "1000000000000000" } },
      autopilot: { alice: H.AP("alice"), bob: H.AP("bob") },
    }),
  );
  assert.match(squash(textOf(ethPage.byId("next-action"))), /0\.001 ETH/);
});

test("F3 [A3-#3]: stagecard.js transitions ERC-20 Alice to 'Swap complete' when token swept + ETH confirmed dust (native ETH stays 'Swap settled')", async () => {
  const doneTick = { instance: null, action: "done" };
  // Case 1: ERC-20 Alice with token_sweep_done + eth_sweep_dust from program.settlement -> Swap complete + total fees + dust row
  const pDust = erc20RunPayload("alice", "USDT", {
    phase: "done",
    tick: doneTick,
    line_match: H.LM,
    wallet: { swept: { noid: true, token_alice: true, eth_alice: false } },
    apAlice: { on: true, doing: "Done." },
    program: {
      settlement: {
        state: "ready",
        complete: true,
        sweep_done: false,
        token_sweep_done: true,
        eth_sweep_dust: true,
        sweep_sent: false,
        fees: { eth_wei: "90000000000000", noid_micro: "9000", share_bp: null },
        receipts_pending: 0,
        receipts_failed: false,
        time_min: 14,
        settled_at: "2026-11-30T10:15:00Z",
        left_wei: null,
      },
    },
  });
  const pgDust = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: pDust }),
    }),
  });
  await pgDust.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[1].click();
  await pgDust.flush();
  assert.equal(squash(textOf(pgDust.byId("pg-headline"))), "Swap complete");
  const cardTxt = squash(textOf(pgDust.byId("pg-card")));
  assert.match(cardTxt, /Network fees, total 0\.00009 ETH and 0\.009 NOID/);
  assert.match(cardTxt, /Left in this swap's key dust ETH, too small to send back/);

  // Case 2: Fallback via jobs (dry-sweep-eth-alice nothing_left: true) when program.settlement is absent -> Swap complete
  const pJobDust = erc20RunPayload("alice", "USDT", {
    phase: "done",
    tick: doneTick,
    line_match: H.LM,
    wallet: { swept: { noid: true, token_alice: true, eth_alice: false } },
    jobs: [
      F.job("setup"),
      F.job("wallet-setup-alice"),
      { ...F.job("dry-sweep-eth-alice"), ok: false, exit_code: 3, nothing_left: true },
    ],
    apAlice: { on: true, doing: "Done." },
  });
  const pgJobDust = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: pJobDust }),
    }),
  });
  await pgJobDust.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[1].click();
  await pgJobDust.flush();
  assert.equal(squash(textOf(pgJobDust.byId("pg-headline"))), "Swap complete");

  // Case 3: Native ETH Alice stays "Swap settled" even if eth_sweep_dust is true
  const ethPage = await H.openSwap(F.SWAP_A, (r) =>
    H.cardPayload(r, {
      phase: "done",
      tick: doneTick,
      line_match: H.LM,
      wallet: { swept: { noid: true, eth_alice: false } },
      autopilot: { alice: H.ON("alice"), bob: H.AP("bob") },
      prog: {
        settlement: {
          state: "reading",
          complete: false,
          sweep_done: false,
          token_sweep_done: false,
          eth_sweep_dust: true,
          sweep_sent: false,
          fees: null,
          receipts_pending: 0,
          receipts_failed: false,
          time_min: null,
          settled_at: null,
          left_wei: null,
        },
      },
    }),
  );
  assert.equal(squash(textOf(ethPage.byId("pg-headline"))), "Swap settled");
});

test("F3 [A3-#4]: stagecard.js tokenSweepOf() and ethSweepOf() read real live.js send JSON shapes (without legacy summary.sweep)", async () => {
  const doneTick = { instance: null, action: "done" };
  const tokTx = "0x" + "3c".repeat(32);
  const ethTx = "0x" + "4d".repeat(32);
  const payload = erc20RunPayload("alice", "USDT", {
    phase: "done",
    tick: doneTick,
    line_match: H.LM,
    wallet: { swept: { noid: true, token_alice: true, eth_alice: true } },
    jobs: [
      F.job("setup"),
      F.job("wallet-setup-alice"),
      F.job("send-sweep-token-alice", {
        files: [
          {
            name: "token-sweep-alice-1.json",
            summary: {
              txHash: tokTx,
              blockNumber: 123,
              from: "0x" + "a1".repeat(20),
              to: PAYOUT_ETH,
              role: "alice",
              lockKind: "poseidon_erc20",
              tokenOnly: true,
              token: SEP_USDT,
              asset: "USDT",
              tokenAmount: "25000000",
              tokenSweep: {
                skipped: false,
                txHash: tokTx,
                blockNumber: 123,
                token: SEP_USDT,
                asset: "USDT",
                amount: "25000000",
                gasLimit: "78000",
                feeCapWei: "2000000000",
                remainingTokenBalance: "0",
              },
              ethSweep: { skipped: true, reason: "--token-only" },
            },
          },
        ],
      }),
      F.job("send-sweep-eth-alice", {
        files: [
          {
            name: "eth-sweep-alice-1.json",
            summary: {
              txHash: ethTx,
              blockNumber: 124,
              from: "0x" + "a1".repeat(20),
              to: PAYOUT_ETH,
              valueWei: "800000000000000",
              feeCapWei: "2000000000",
              gasLimit: "25200",
              balanceBeforeWei: "850400000000000",
              role: "alice",
              lockKind: "poseidon_erc20",
              token: SEP_USDT,
              asset: "USDT",
              tokenAmount: "0",
              tokenSweep: { skipped: true, reason: "zero token balance" },
              ethSweep: {
                skipped: false,
                txHash: ethTx,
                blockNumber: 124,
                valueWei: "800000000000000",
                feeCapWei: "2000000000",
                gasLimit: "25200",
                balanceBeforeWei: "850400000000000",
              },
            },
          },
        ],
      }),
    ],
    apAlice: { on: true, doing: "Done." },
  });
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog() }),
      "GET /api/run": () => ({ status: 200, body: payload }),
    }),
  });
  await page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[1].click();
  await page.flush();
  const txt = squash(textOf(page.byId("pg-card")));
  assert.match(txt, /USDT reached your address 25 USDT to 0x3c3c3c3c/);
  assert.match(txt, /Left over, sent to you 0\.0008 ETH to 0x3c3c3c3c/);

  // Real native ETH live.js send shape (top-level valueWei + to, no summary.sweep, no summary.ethSweep)
  const nativePage = await H.openSwap(F.SWAP_A, (r) =>
    H.cardPayload(r, {
      phase: "done",
      tick: doneTick,
      line_match: H.LM,
      wallet: { swept: { noid: true, eth_alice: true } },
      jobs: [
        F.job("setup"),
        F.job("wallet-setup-alice"),
        F.job("send-sweep-eth-alice", {
          files: [{ name: "eth-sweep-alice-2.json", summary: { txHash: ethTx, blockNumber: 125, from: "0x" + "a1".repeat(20), to: PAYOUT_ETH, valueWei: "916000000000000", feeCapWei: "2000000000", gasLimit: "25200", role: "alice" } }],
        }),
      ],
      autopilot: { alice: H.ON("alice"), bob: H.AP("bob") },
    }),
  );
  assert.match(squash(textOf(nativePage.byId("pg-card"))), /Reached your address 0\.000916 ETH to 0x3c3c3c3c/);
});

test("F3 [A3-#6]: actions.js joinResult() supports both 10-line native ETH and 12-line ERC-20 terms blocks", async () => {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: erc20Prog({ swaps: [] }) }),
    }),
  });
  const J = page.window.NoidActions.join;
  const HEAD = "Your terms, as this machine will state them (check them against what you agreed):";
  const CHECK = "bundle check: 0123456789abcdef ok";

  const erc20Lines = [
    `  your Parano1d address:  ${BOB_NOID}`,
    `  your Ethereum address:  ${BOB_ETH_KEY}`,
    `  the contract:           ${SEP_ERC20_HTLC}`,
    "  the NOID amount:        10000000 micro-NOID",
    "  the ERC-20 asset:       USDT",
    `  the ERC-20 token:       ${SEP_USDT}`,
    "  the token amount:       25000000 base units",
    "  the chain:              11155111",
    "  the profile:            sepolia",
    "  the contract version:   1",
    "  the lock kind:          poseidon",
    "  the variant:            raw",
  ];
  const rErc20 = J.joinResult([F.job("join", { stdout: [HEAD, ...erc20Lines, CHECK].join("\n") })]);
  assert.equal(rErc20.line, CHECK);
  assert.equal(rErc20.terms.length, 12);
  assert.equal(rErc20.terms[4].label, "the ERC-20 asset");
  assert.equal(rErc20.terms[4].value, "USDT");
  assert.equal(rErc20.terms[5].label, "the ERC-20 token");
  assert.equal(rErc20.terms[5].value, SEP_USDT);
  assert.equal(rErc20.terms[6].label, "the token amount");
  assert.equal(rErc20.terms[6].value, "25000000 base units");

  // Native ETH 10-line block remains accepted
  const ethLines = [
    `  your Parano1d address:  ${BOB_NOID}`,
    `  your Ethereum address:  ${BOB_ETH_KEY}`,
    `  the contract:           ${SEP_ETH_HTLC}`,
    "  the NOID amount:        10000000 micro-NOID",
    "  the ETH amount:         1000000000000000 wei",
    "  the chain:              11155111",
    "  the profile:            sepolia",
    "  the contract version:   1",
    "  the lock kind:          poseidon",
    "  the variant:            raw",
  ];
  const rEth = J.joinResult([F.job("join", { stdout: [HEAD, ...ethLines, CHECK].join("\n") })]);
  assert.equal(rEth.line, CHECK);
  assert.equal(rEth.terms.length, 10);

  // Truncated / malformed ERC-20 block is rejected cleanly
  const rBad = J.joinResult([F.job("join", { stdout: [HEAD, ...erc20Lines.slice(0, 11), CHECK].join("\n") })]);
  assert.equal(rBad.terms, null);
});

// ====================================================================
// 11. Static CSP & XSS security audit on all frontend files
// ====================================================================
test("static security audit: zero innerHTML/outerHTML/insertAdjacentHTML/eval/Function and zero inline style= across frontend files", () => {
  const dir = path.join(__dirname, "..");
  const jsFiles = ["program.js", "actions.js", "stagecard.js", "operator.js", "practice.js"];
  const forbiddenSink = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(|\bnew\s+Function\b/;
  const forbiddenStyle = /\.style\b|setAttribute\(\s*["']style["']|\bstyle\s*=\s*["']/;
  for (const name of jsFiles) {
    const src = fs.readFileSync(path.join(dir, name), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    assert.ok(!forbiddenSink.test(code), `${name} must have zero unsafe HTML/eval sinks`);
    assert.ok(!forbiddenStyle.test(code), `${name} must have zero inline style attributes or .style mutations`);
  }
  const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  assert.ok(!/\bstyle\s*=\s*["']/.test(html), "index.html must have zero inline style= attributes");
  const css = fs.readFileSync(path.join(dir, "operator.css"), "utf8");
  for (const token of ["--usdt:", "--usdc:", "--pol:", "--bnb:", ".coin-usdt", ".coin-usdc", ".coin-pol", ".coin-bnb", ".pill-usdt", ".pill-usdc", ".pill-pol", ".pill-bnb", ".issuer-risk-banner", ".tk-trust.erc20", "svg.chain-glyph"]) {
    assert.ok(css.includes(token), `operator.css must define ${token}`);
  }
});

// ====================================================================
// 12. Wave C: BSC 18-decimal display & copy-amount + limitsFactsOf + copy sweep
// ====================================================================
test("BSC 18-decimal 10 USDT renders and copies as '10' (never '10000000000000') across actions.js, stagecard.js, and operator.js", async () => {
  const BSC_USDT = "0x55d398326f99059fF775485246999027B3197955";
  const SWAP_BSC_B = "b5".repeat(16);
  const prog = erc20Prog();
  prog.form.profiles.bsc = {
    chain: 56,
    contract: MAIN_ETH_HTLC,
    max_noid: "20000",
    max_eth: "1",
    assets: {
      BNB: { asset: "BNB", symbol: "BNB", decimals: 18, is_erc20: false, token: null, issuer: null, contract: MAIN_ETH_HTLC, deployed: true, max_amount: "1", max_base_units: "1000000000000000000" },
      USDT: { asset: "USDT", symbol: "USDT", decimals: 18, is_erc20: true, token: BSC_USDT, issuer: "Binance-Peg", contract: MAIN_ERC20_HTLC, deployed: true, max_amount: "2500", max_base_units: "2500000000000000000000" },
    },
  };
  prog.swaps.push(
    F.summary({
      swap: SWAP_BSC_B,
      role: "bob",
      network: "mainnet",
      profile: "bsc",
      chain_id: 56,
      asset: "USDT",
      token: BSC_USDT,
      issuer: "Binance-Peg",
      quote_amount: "10",
      label: "You sell 10 USDT for 40 NOID",
      give: { coin: "usdt", text: "10" },
      get: { coin: "noid", text: "40" },
      active: true,
      phase: "funding_final",
    })
  );

  // Deposit phase: Bob needs 10 USDT (10e18 base units) and holds 4 USDT (4e18), short 6 USDT (6e18); omit token.decimals on status to also test BSC chain_id/profile fallback!
  const bscPayload = erc20RunPayload("bob", "USDT", {
    phase: "funding_final",
    line_match: H.LM,
    status: {
      at: NOW,
      age_s: 5,
      ok: true,
      problems: [],
      show: true,
      noid: null,
      token: {
        asset: "USDT",
        token: BSC_USDT,
        address: BOB_ETH_KEY,
        required: "10000000000000000000",
        balance: "4000000000000000000",
        shortfall: "6000000000000000000",
        covered: false,
      },
      eth: {
        address: BOB_ETH_KEY,
        required_wei: "5000000000000000",
        reserve_wei: "5000000000000000",
        amount_wei: "0",
        balance_wei: "5000000000000000",
        shortfall_wei: "0",
        covered: true,
        key_checked: true,
      },
    },
    tick: {
      eth: { chain_id: 56 },
      action: {
        action: "lock_eth",
        reason: "funding final",
        asset: "USDT",
        token_amount: "10000000000000000000",
      },
    },
    apBob: { on: true, doing: "Waiting for deposit.", expected_typed: "10 USDT", gets_text: "40 NOID" },
  });
  bscPayload.terms = {
    ...bscPayload.terms,
    profile: "bsc",
    eth: {
      ...bscPayload.terms.eth,
      chain_id: 56,
      asset: "USDT",
      token: BSC_USDT,
      token_decimals: 18,
      token_amount: "10000000000000000000",
      amount_wei: "0",
    },
  };
  bscPayload.program = {
    ...bscPayload.program,
    swap: SWAP_BSC_B,
    profile: "bsc",
    asset: "USDT",
    token: BSC_USDT,
    issuer: "Binance-Peg",
    quote_amount: "10",
    launch: L.launch({
      profile: "bsc",
      role: "bob",
      asset: "USDT",
      tokenDecimals: 18,
      amountMicro: 40_000_000,
      tokenAmount: "10000000000000000000",
      amountWei: "0",
      capGwei: "5",
      tipGwei: "1",
      baseFee: { base_fee_wei: "1000000000", block: 999, at: Date.now() },
      nowMs: Date.now(),
      fundingFeeMicro: null,
      maxFeeMicro: 50000,
    }),
    summary: { network: "mainnet", profile: "bsc", asset: "USDT" },
  };

  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: prog }),
      "GET /api/run": () => ({ status: 200, body: bscPayload }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[rows.length - 1].click();
  await page.flush();

  const Ac = page.window.NoidActions;
  // 1. Direct tokenFigure & limitsFactsOf checks
  assert.equal(Ac.card.tokenFigure("10000000000000000000", 18), "10");
  assert.equal(Ac.card.tokenFigure("10500000000000000000", 18), "10.5");
  assert.equal(Ac.card.tokenFigure("10000000", 6), "10");
  assert.equal(Ac.card.depositWords(bscPayload.actions, "bob", bscPayload), "10 USDT and 0.005 BNB");
  const lf = Ac.launch.limitsFactsOf(bscPayload);
  assert.equal(lf.profile, "bsc", "limitsFactsOf passes actual swap profile 'bsc', not hardcoded 'production'");
  assert.equal(lf.asset, "USDT");
  assert.equal(lf.max_token, 2500);

  // 2. Stage card deposit headline, depositCompact amount, Copy amount button, shortLine, and BSC copy
  const cardTxt = squash(textOf(page.byId("pg-card")));
  assert.match(cardTxt, /Deposit 10 USDT and 0\.005 BNB/);
  assert.doesNotMatch(cardTxt, /10000000000000/, "never displays 1e13 USDT!");
  assert.match(cardTxt, /USDT to deposit \(ERC-20 on BNB Smart Chain\)/);
  assert.match(cardTxt, /BNB to deposit \(for gas\)/);
  assert.match(cardTxt, /Short: this key holds 4 USDT of 10 USDT; send 6 USDT more\./);
  const copyAmtBtn = page.byId("pg-card").all((n) => n.tag === "button" && n.attrs["aria-label"] === "Copy the USDT amount: 10")[0];
  assert.ok(copyAmtBtn, "Copy amount button copies exact '10', not '10000000000000'");

  // 3. operator.js paramRows in Details renders '10 USDT' (not '10000000000000 USDT')
  const actionTxt = squash(textOf(page.byId("next-action")));
  assert.match(actionTxt, /\b10 USDT\b/);
  assert.doesNotMatch(actionTxt, /10000000000000/);

  // 4. stagecard.js plan() unstartedHeldWords with 18-dec BSC USDT held renders '10 USDT' (not '10000000000000')
  const heldPayload = JSON.parse(JSON.stringify(bscPayload));
  heldPayload.terms.eth.token_decimals = undefined; // force chain_id: 56 -> 18 fallback!
  heldPayload.program.unstarted = { ended: true, holds: "funds", held: { token_amount: "10000000000000000000", eth_wei: "5000000000000000" } };
  const heldPlan = page.window.NoidStage.plan({ payload: heldPayload, role: "bob", view: page.window.NoidView.buildView({ role: "bob", now: NOW, tick: heldPayload.roles.bob.tick, tick_mtime: NOW - 3, terms: heldPayload.terms, helpers: [], verify: null, commands: {}, program: true }), error: null, now: NOW });
  assert.equal(heldPlan.kind, "look");
  assert.match(heldPlan.reasons.join(" "), /about 10 USDT and 0\.005 BNB/);
  assert.doesNotMatch(heldPlan.reasons.join(" "), /10000000000000/);

  // 5. Approval screen on BSC USDT shows Binance-Peg custody advisory and 5-minute finality (not 19 minutes)
  const apPayload = JSON.parse(JSON.stringify(bscPayload));
  apPayload.actions.autopilot.bob.on = false;
  apPayload.program.limits_read = true;
  const apBox = Ac.autopilotBlock({ role: "bob", phase: { id: "funding_final" } }, apPayload);
  const apTxt = squash(textOf(apBox));
  assert.match(apTxt, /Binance-Peg/);
  assert.match(apTxt, /BNB Smart Chain's finality \(about 5 minutes\)/);
  assert.doesNotMatch(apTxt, /about 19 minutes/);
});
