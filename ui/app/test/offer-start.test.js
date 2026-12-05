"use strict";
// "Post an offer" on the start page of program mode: it opens the same new-swap form with the side set to Bob and one line, and the swap it makes gets its offers-board block first on
// Bob's card. It sends nothing by itself. Page only: what the routes answer is faked.
const test = require("node:test");
const assert = require("node:assert/strict");
const op = require("../lib/offerpost");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const PIN = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const BOB_ETH = "0x" + "b2".repeat(20);
const MY_NOID = "o1" + "m".repeat(40);
const MY_ETH = "0x" + "9a".repeat(20);
const LINE = "You give ETH and get NOID. Nothing is posted until you confirm.";
const STEPS = ["Fill in the offer and press Prepare the offer.", "Your swap opens with Post to the offers board at the top. Confirm there to post it."];
const form = { profiles: { sepolia: { chain: 11155111, max_noid: 20, max_eth: 0.01, contract: PIN } }, roles: ["alice", "bob"] };
const SETTINGS = { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_rpc2: null, noid_rpc2_remote: false, eth: { sepolia: { rpc: "https://s.example", rpc2: null } }, eth_rpc2_remote: false, rpc_timeout_s: 60, alert_url: null, noid_payout: MY_NOID, eth_payout: MY_ETH, bob_noid: null, board: { relays: ["wss://r1.example"], lead_blocks: 60, fund_k: null, reserve_wei: null, allow_public: false, allow_local_test: false, min_pow_bits: 0 }, update_check: "ask" };

const hasClass = (n, c) => n.className.split(/\s+/).includes(c);

async function startPage(routes = {}, progOpts = {}) {
  return loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form, ...progOpts }) }),
      "GET /api/settings": { ok: true, settings: SETTINGS },
      ...routes,
    }),
  });
}

test("start page: a visible Post an offer button sits beside New swap and sends nothing", async () => {
  const seen = [];
  const page = await startPage({ "POST /api/offerpost/preview": () => (seen.push("p"), { status: 200, body: {} }), "POST /api/offerpost/post": () => (seen.push("p"), { status: 200, body: {} }) });
  const b = page.byId("pg-post-offer");
  assert.ok(b, "the button is on the start page");
  assert.equal(textOf(b).trim(), "Post an offer");
  assert.ok(!b.disabled);
  await b.click();
  await page.flush();
  assert.deepEqual(seen, [], "opening the form makes no offer call");
});

test("Post an offer is its own screen: its title, its line, its button and only the coins that can be given; New swap has none of it", async () => {
  const page = await startPage();
  await page.byId("pg-post-offer").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];
  assert.equal(textOf(g("ns-h")).trim(), "Post an offer");
  assert.equal(g("ns-role").value, "bob");
  const line = g("ns-offer-line");
  assert.ok(line && !line.hidden);
  assert.equal(textOf(line).trim(), LINE);
  assert.equal(textOf(g("ns-go")).trim(), "Prepare the offer", "not Make the swap");
  const steps = g("ns-offer-steps").children.map((n) => textOf(n).trim());
  assert.deepEqual(steps, STEPS, "two steps: posting is the second one");
  assert.equal(textOf(g("ns-h-pick")).trim(), "You give");
  // the side picker is not shown: the offer cannot be turned into an ordinary swap here
  const hiddenWithRole = root.all((n) => n.hidden === true && n.all((m) => m.attrs && m.attrs.id === "ns-role").length > 0);
  assert.ok(hiddenWithRole.length > 0, "the box holding the side picker is hidden");
  // the closing line says that preparing posts nothing
  assert.ok(root.all((n) => /Preparing the offer posts nothing/.test(textOf(n))).length > 0);
  // the ordinary route
  const page2 = await startPage();
  await page2.byId("pg-new").click();
  await page2.flush();
  const r2 = page2.byId("pg-root");
  const g2 = (id) => r2.all((n) => n.attrs.id === id)[0];
  assert.equal(g2("ns-role").value, "alice");
  assert.equal(r2.all((n) => n.attrs.id === "ns-offer-line").length, 0);
  assert.equal(textOf(g2("ns-h")).trim(), "New swap");
  assert.equal(textOf(g2("ns-go")).trim(), "Make the swap");
  assert.equal(textOf(g2("ns-h-pick")).trim(), "Swap NOID with");
  assert.equal(r2.all((n) => n.hidden === true && n.all((m) => m.attrs && m.attrs.id === "ns-role").length > 0).length, 0, "the side picker is there");
});

test("Post an offer: the made swap is marked, a swap made with New swap is not", async () => {
  const page = await startPage({ "POST /api/newswap": () => ({ status: 200, body: { ok: true, swap: F.SWAP_B } }) });
  await page.byId("pg-post-offer").click();
  await page.flush();
  const g = (id) => page.byId("pg-root").all((n) => n.attrs.id === id)[0];
  g("ns-noid_amount").value = "5";
  g("ns-eth_amount").value = "0.001";
  g("ns-bob_noid").value = MY_NOID;
  g("ns-eth_payout").value = BOB_ETH;
  await g("ns-go").click();
  await page.flush();
  assert.equal(page.window.NoidProgram.isOfferFirst(F.SWAP_B), true);
  assert.equal(page.window.NoidProgram.isOfferFirst(F.SWAP_A), false);
});

const offer = { can_post: true, why: null, network: "sepolia", relays: [...op.RELAYS], expiry_hours: 24, note_max: 140, posted: null };
async function bobCard(mark, posted) {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({
        status: 200,
        body: F.runPayload("bob", {
          jobs: [F.job("setup"), F.job("wallet-setup-bob")],
          wallet: { roles: { alice: {}, bob: { swap_file: false, addresses_file: true, key_address: BOB_ETH, status: null } } },
          program: { swap: null, own_noid: null, offer_post: posted ? { ...offer, posted } : offer },
        }),
      }),
    }),
  });
  if (mark) page.window.NoidProgram.markOfferFirst(F.SWAP_B);
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  const ob = page.byId("sc-offer");
  return { page, ob, index: ob ? ob.parent.children.indexOf(ob) : -1 };
}

test("Bob's card: the offers-board block is first and marked only for a swap begun with Post an offer, and only until it is posted", async () => {
  const plain = await bobCard(false);
  const first = await bobCard(true);
  assert.ok(plain.ob && first.ob);
  assert.ok(!hasClass(plain.ob, "sc-offer-first"));
  assert.ok(plain.index > 0, "an ordinary swap keeps the block below the action area");
  assert.ok(hasClass(first.ob, "sc-offer-first"));
  assert.ok(first.index < plain.index, "the block comes before the action area");
  assert.match(textOf(first.ob), /You began this swap with Post an offer\. Press the button below to post it\./);
  assert.match(textOf(first.ob), /Post to the offers board/);
  assert.doesNotMatch(textOf(plain.ob), /You began this swap with Post an offer/);
  const posted = await bobCard(true, { status: "open", pending: false, expired: false, accepted: 3, total: 3, expires_at: 2_000_000_000, mark_taken: true });
  assert.ok(!hasClass(posted.ob, "sc-offer-first"), "once the offer is up the block is no longer highlighted");
});

test("first-start guide: one line says where offers are posted and seen", async () => {
  const page = await startPage({}, { swaps: [] });
  const t = textOf(page.byId("pg-guide-list"));
  assert.match(t, /offers board, https:\/\/no1dswap\.github\.io\//);
  assert.match(t, /Only the one who sells ETH, USDT, or USDC posts, with Post an offer on this page and then Post to the offers board on the swap card\./);
  assert.match(t, /The one who sells NOID copies a code from the board and pastes it into New swap\./);
});

test("L-LOW-8: Post an offer does not call markOfferFirst when switched to Alice or rehearsal before submit", async () => {
  const formWithRehearsal = {
    profiles: {
      sepolia: { chain: 11155111, max_noid: 20, max_eth: 0.01, contract: PIN },
      rehearsal: { chain: 31337, max_noid: 20, max_eth: 0.01, contract: null },
    },
    roles: ["alice", "bob"],
  };
  // 1. Switched to Alice
  const pageAlice = await startPage(
    { "POST /api/newswap": () => ({ status: 200, body: { ok: true, swap: F.SWAP_A } }) },
    { form: formWithRehearsal },
  );
  await pageAlice.byId("pg-post-offer").click();
  await pageAlice.flush();
  const gA = (id) => pageAlice.byId("pg-root").all((n) => n.attrs.id === id)[0];
  gA("ns-role").value = "alice";
  await gA("ns-role").fire("change");
  gA("ns-noid_amount").value = "5";
  gA("ns-eth_amount").value = "0.001";
  gA("ns-bob_noid").value = MY_NOID;
  gA("ns-bob_eth").value = BOB_ETH;
  gA("ns-noid_payout").value = MY_NOID;
  gA("ns-eth_payout").value = MY_ETH;
  await gA("ns-go").click();
  await pageAlice.flush();
  assert.equal(pageAlice.window.NoidProgram.isOfferFirst(F.SWAP_A), false, "Alice swap must not be marked offerFirst");

  // 2. Switched to rehearsal
  const pageReh = await startPage(
    { "POST /api/newswap": () => ({ status: 200, body: { ok: true, swap: F.SWAP_B } }) },
    { form: formWithRehearsal },
  );
  await pageReh.byId("pg-post-offer").click();
  await pageReh.flush();
  const gR = (id) => pageReh.byId("pg-root").all((n) => n.attrs.id === id)[0];
  gR("ns-profile").value = "rehearsal";
  await gR("ns-profile").fire("change");
  gR("ns-noid_amount").value = "5";
  gR("ns-eth_amount").value = "0.001";
  gR("ns-bob_noid").value = MY_NOID;
  gR("ns-eth_payout").value = BOB_ETH;
  await gR("ns-go").click();
  await pageReh.flush();
  assert.equal(pageReh.window.NoidProgram.isOfferFirst(F.SWAP_B), false, "rehearsal swap must not be marked offerFirst");
});
