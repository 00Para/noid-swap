"use strict";
// "Take this offer" on the Offers screen (program mode): the button hands the poster's invitation code to New swap, which reads it exactly as a pasted code is read. Nothing is started,
// nothing is sent, and the person still checks every value. Page only: what the routes answer is faked.
const test = require("node:test");
const assert = require("node:assert/strict");
const inv = require("../lib/invitation");
const { makeSettings, BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const MAINNET_CONTRACT = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const BOB_MAINNET = makeSettings({ role: "bob", profile: "production", chain_id: 1, contract: MAINNET_CONTRACT, amount_micronoid: "20000000000", amount_wei: "1000000000000000000", alice_noid: null, alice_eth: null, bob_eth: null });
const form = { profiles: { production: { chain: 1, max_noid: 20000, max_eth: 1, contract: MAINNET_CONTRACT } }, roles: ["alice", "bob"] };
const settings = { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_rpc2: null, noid_rpc2_remote: false, eth: { production: { rpc: "https://p.example", rpc2: "https://q.example" } }, eth_rpc2_remote: false, rpc_timeout_s: 60, alert_url: null, noid_payout: "o1" + "m".repeat(40), eth_payout: "0x" + "9a".repeat(20), bob_noid: null, board: { relays: [], lead_blocks: 60, fund_k: null, reserve_wei: null, allow_public: false, allow_local_test: false, min_pow_bits: 0 }, update_check: "ask" };

const CODE = inv.encodeCode(BOB_MAINNET, BOB_ETH);
const row = { id: "a".repeat(64), d: "1".repeat(32), side: "buy-noid", chain: "eth", network: "mainnet", asset: "ETH", noid_micro: "20000000000", quote_units: "1000000000000000000", noid_display: "20000", quote_display: "1", price_display: "0.00005", maker_noid: BOB_NOID, maker_quote_addr: BOB_ETH, source: "board", expires_in_s: 900, note: "", invite: CODE };
const snapshot = { ok: true, view: { pair: null, totals: { bid_noid_display: "20000", ask_noid_display: "0", bid_noid_micro: "20000000000", ask_noid_micro: "0" }, warnings: [], sides: { bids: [row], asks: [] } }, maker: null };

async function page(progOpts, parsed, made = []) {
  return loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form, ...progOpts }) }),
      "GET /api/settings": { ok: true, settings },
      "GET /api/orderbook/snapshot": () => ({ status: 200, body: snapshot }),
      "POST /api/newswap": (u, b) => (made.push(b), { status: 200, body: { ok: false, error: "not in this test" } }),
      "POST /api/invitation/parse": (u, b) => (parsed.push(b), { status: 200, body: { ok: true, fields: inv.parseCode(b.code).fields } }),
    }),
  });
}

test("Take this offer: the Offers screen closes, New swap opens with the poster's invitation read and filled, and nothing is made", async () => {
  const parsed = [];
  const made = [];
  const p = await page({}, parsed, made);
  await p.byId("orderbook-toggle").click();
  await p.flush();
  const ob = p.byId("ob-root");
  assert.equal(ob.hidden, false);
  const take = ob.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer");
  assert.equal(take.length, 1, "one open offer with an invitation: one button");
  assert.equal(textOf(take[0]).trim(), "Sell 20000 NOID → Get 1 ETH");
  assert.match(textOf(ob).replace(/\s+/g, " "), /These people want NOID\. If you take one, you sell your NOID and get their coin\./, "the poster wants NOID, so the taker sells it: said above the rows");
  await take[0].click();
  await p.flush();
  assert.equal(ob.hidden, true, "the Offers screen is closed");
  assert.deepEqual(parsed, [{ code: CODE }], "the poster's code, exactly, went through the same parse a pasted code goes through");
  const root = p.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];
  assert.equal(textOf(g("ns-h")).trim(), "New swap");
  assert.equal(g("ns-noid_amount").value, "20000");
  assert.equal(g("ns-eth_amount").value, "1");
  assert.equal(g("ns-bob_noid").value, BOB_NOID);
  assert.equal(g("ns-bob_eth").value, BOB_ETH);
  assert.equal(g("ns-inv-note").hidden, false, "the form says it was filled from an invitation, and the person still checks every value");
  assert.ok(g("ns-go"), "Make the swap is still the person's own click");
  assert.deepEqual(made, [], "taking an offer only fills the form: no swap is made until the person presses Make the swap");
});

test("Take this offer: when a new swap cannot be made right now the button says why and New swap does not open", async () => {
  const parsed = [];
  const p = await page({ new_swap_allowed: { ok: false, why: "The wallet is not ready yet." } }, parsed);
  await p.byId("orderbook-toggle").click();
  await p.flush();
  const ob = p.byId("ob-root");
  const take = ob.all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer");
  assert.equal(take.length, 1);
  await take[0].click();
  await p.flush();
  assert.equal(ob.hidden, false, "the Offers screen stays open");
  assert.match(textOf(ob).replace(/\s+/g, " "), /The wallet is not ready yet\./);
  assert.deepEqual(parsed, []);
});

// ---- the paths a real offer can take: an ERC-20 invitation, a Solana one, a code that does not read, and an offer that is the person's own

const MAIN_ETH_HTLC = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const MAIN_ERC20_HTLC = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
const MAIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const MAIN_USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const spec = (asset, erc20) => ({ asset, symbol: asset, decimals: erc20 ? 6 : 18, is_erc20: erc20, token: asset === "USDC" ? MAIN_USDC : asset === "USDT" ? MAIN_USDT : null, issuer: erc20 ? "Circle" : null, contract: erc20 ? MAIN_ERC20_HTLC : MAIN_ETH_HTLC, deployed: true, max_amount: erc20 ? "2500" : "1", max_base_units: erc20 ? "2500000000" : "1000000000000000000" });
const formAssets = { assets: ["ETH", "USDT", "USDC"], profiles: { production: { chain: 1, contract: MAIN_ETH_HTLC, max_noid: "20000", max_eth: "1", assets: { ETH: spec("ETH", false), USDT: spec("USDT", true), USDC: spec("USDC", true) } } }, roles: ["alice", "bob"] };
const orderRow = (extra) => ({ ...row, ...extra });
const snap = (r) => ({ ok: true, view: { pair: null, totals: { bid_noid_display: "0", ask_noid_display: "0", bid_noid_micro: "0", ask_noid_micro: "0" }, warnings: [], sides: { bids: [r], asks: [] } }, maker: null });

async function pageWith({ rowExtra, parse, settingsOver }) {
  const parsed = [];
  const p = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: formAssets }) }),
      "GET /api/settings": { ok: true, settings: { ...settings, ...(settingsOver || {}) } },
      "GET /api/orderbook/snapshot": () => ({ status: 200, body: snap(orderRow(rowExtra)) }),
      "POST /api/invitation/parse": (u, b) => (parsed.push(b), parse(b)),
    }),
  });
  p.parsed = parsed;
  return p;
}
const takeButton = (p) => p.byId("ob-root").all((n) => n.tag === "button" && n.dataset && n.dataset.obAction === "take-offer")[0];
const gOf = (p) => (id) => p.byId("pg-root").all((n) => n.attrs.id === id)[0];

test("Take this offer on an ERC-20 offer: New swap opens on the USDC tile with the token's amounts and the ERC-20 contract the invitation names", async () => {
  const fields = { v: 2, profile: "production", contract: MAIN_ERC20_HTLC, contract_version: "1", eth_asset: "USDC", eth_token: MAIN_USDC, token_amount: "500", noid_amount: "10000", bob_noid: BOB_NOID, bob_eth: BOB_ETH };
  const p = await pageWith({ rowExtra: { asset: "USDC", quote_display: "500", invite: "no1dinv1:stubusdc" }, parse: () => ({ status: 200, body: { ok: true, fields } }) });
  await p.byId("orderbook-toggle").click();
  await p.flush();
  await takeButton(p).click();
  await p.flush();
  const g = gOf(p);
  assert.deepEqual(p.parsed, [{ code: "no1dinv1:stubusdc" }]);
  assert.equal(textOf(g("ns-h")).trim(), "New swap");
  assert.equal(g("ns-eth_asset").value, "USDC");
  assert.equal(g("ns-eth_amount").value, "500");
  assert.equal(g("ns-noid_amount").value, "10000");
  assert.equal(g("ns-contract").value, MAIN_ERC20_HTLC);
  const tiles = p.byId("pg-root").all((n) => n.tag === "button" && (n.className || "").split(/\s+/).includes("ns-tile"));
  const pressed = tiles.filter((t) => t.attrs["aria-pressed"] === "true").map((t) => textOf(t).replace(/\s+/g, " ").trim());
  assert.deepEqual(pressed, ["USDC on Ethereum"], "the USDC tile on Ethereum is the chosen one");
});

test("Take this offer on a Solana offer: the Solana screen opens with the invitation, and the page under it is the list, not an empty New swap", async () => {
  const solJson = { ok: true, chain: "solana", fields: { v: 3 } };
  const p = await pageWith({ rowExtra: { chain: "sol", asset: "USDC", invite: "no1dinv1:stubsol" }, parse: () => ({ status: 200, body: solJson }) });
  const opened = [];
  p.window.NoidSolPanel.openWithInvite = async (j) => { opened.push(j); };
  await p.byId("orderbook-toggle").click();
  await p.flush();
  await takeButton(p).click();
  await p.flush();
  assert.equal(opened.length, 1, "the Solana screen was given the parsed invitation");
  assert.equal(opened[0].chain, "solana");
  assert.equal(p.byId("ob-root").hidden, true);
  assert.equal(textOf(p.byId("pg-root").querySelector("h1")).trim(), "Your swaps");
});

test("Take this offer with a code that does not read: New swap opens, the reason is under the invitation box, and the code stays there to look at", async () => {
  const p = await pageWith({ rowExtra: { invite: "no1dinv1:broken" }, parse: () => ({ status: 400, body: { ok: false, error: "That invitation code is not valid." } }) });
  await p.byId("orderbook-toggle").click();
  await p.flush();
  await takeButton(p).click();
  await p.flush();
  const g = gOf(p);
  assert.equal(textOf(g("ns-h")).trim(), "New swap");
  assert.match(textOf(g("ns-inv-code-msg")).replace(/\s+/g, " "), /not valid/);
  assert.equal(g("ns-inv-code").value, "no1dinv1:broken");
  assert.equal(g("ns-noid_amount").value, "", "nothing was filled");
});

test("Take this offer on an offer that pays the person's own Parano1d address: the form says it may be their own offer", async () => {
  const fields = inv.parseCode(CODE).fields;
  const p = await pageWith({ rowExtra: { invite: CODE }, parse: () => ({ status: 200, body: { ok: true, fields } }), settingsOver: { noid_payout: fields.bob_noid } });
  await p.byId("orderbook-toggle").click();
  await p.flush();
  await takeButton(p).click();
  await p.flush();
  assert.match(textOf(gOf(p)("ns-inv-note")).replace(/\s+/g, " "), /may be an offer you made yourself/);
  // and a different person's offer carries no such line
  const q = await pageWith({ rowExtra: { invite: CODE }, parse: () => ({ status: 200, body: { ok: true, fields } }) });
  await q.byId("orderbook-toggle").click();
  await q.flush();
  await takeButton(q).click();
  await q.flush();
  assert.doesNotMatch(textOf(gOf(q)("ns-inv-note")).replace(/\s+/g, " "), /made yourself/);
});

// ---- "Post an offer" on the Offers screen: it is the home screen's button, so every listing comes from a prepared swap and carries its invitation

test("Post an offer on the Offers screen opens New swap on the offer side (the same as the home button) and the old second form is not offered", async () => {
  const p = await pageWith({ rowExtra: { invite: CODE }, parse: () => ({ status: 200, body: { ok: true, fields: inv.parseCode(CODE).fields } }) });
  await p.byId("orderbook-toggle").click();
  await p.flush();
  const ob = p.byId("ob-root");
  const btn = p.byId("ob-post-toggle");
  assert.equal(textOf(btn).trim(), "Post an offer");
  assert.equal(btn.attrs["aria-expanded"], undefined, "it opens a screen, not a drawer");
  await btn.click();
  await p.flush();
  assert.equal(ob.hidden, true, "the Offers screen is closed");
  const g = gOf(p);
  assert.equal(textOf(g("ns-h")).trim(), "Post an offer", "its own title, not New swap");
  assert.equal(g("ns-role").value, "bob", "the offer side");  assert.ok(!g("ns-offer-line").hidden, "the line that says where the offer is posted from");
  assert.equal(ob.all((n) => n.attrs && n.attrs.id === "ob-post-form").length, 0, "no second form");
});

test("Post an offer on the Offers screen: when a new swap cannot be made right now it says why, the Offers screen stays, and nothing is asked of the server", async () => {
  const asked = [];
  const p = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: formAssets, new_swap_allowed: { ok: false, why: "The wallet is not ready yet." } }) }),
      "GET /api/settings": { ok: true, settings },
      "GET /api/orderbook/snapshot": () => ({ status: 200, body: snap(orderRow({ invite: CODE })) }),
      "POST /api/orderbook/preview": () => (asked.push("preview"), { status: 200, body: {} }),
      "POST /api/orderbook/post": () => (asked.push("post"), { status: 200, body: {} }),
      "POST /api/offerpost/post": () => (asked.push("offerpost"), { status: 200, body: {} }),
    }),
  });
  await p.byId("orderbook-toggle").click();
  await p.flush();
  await p.byId("ob-post-toggle").click();
  await p.flush();
  assert.equal(p.byId("ob-root").hidden, false);
  assert.match(textOf(p.byId("ob-root")).replace(/\s+/g, " "), /The wallet is not ready yet\./);
  assert.deepEqual(asked, []);
});
