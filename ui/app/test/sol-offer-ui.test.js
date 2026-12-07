"use strict";
// "Post an offer" for Solana on the page (sol-panel.js, the offer screen opened by the SOL and USDC tiles of Post an offer): the form, the offer's own Solana address and where its key is kept,
// the post by the person's click with a preview first, the withdrawal, and the swap made from the offer. Page only: what the routes answer is faked, and every request is recorded.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadPage, textOf, APP } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const MY_NOID = "o1" + "m".repeat(40);
const BOB_SOL = "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w";
const ID = "a".repeat(32);
const SWAP = `offer-${"a".repeat(12)}`;
const form = { profiles: { sepolia: { chain: 11155111, max_noid: 20, max_eth: 0.01, contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF" } }, roles: ["alice", "bob"] };
const SETTINGS = { v: 1, noid_rpc: "http://127.0.0.1:9601", noid_rpc2: null, noid_rpc2_remote: false, eth: { sepolia: { rpc: "https://s.example", rpc2: null } }, eth_rpc2_remote: false, rpc_timeout_s: 60, alert_url: null, noid_payout: MY_NOID, eth_payout: "0x" + "9a".repeat(20), bob_noid: null, board: { relays: ["wss://r1.example"], lead_blocks: 60, fund_k: null, reserve_wei: null, allow_public: false, allow_local_test: false, min_pow_bits: 0 }, update_check: "ask" };
const RELAYS = ["wss://nos.lol", "wss://relay.primal.net", "wss://relay.snort.social"];
const REFUND = "Solana: about 1 hour. NOID: about 4 hours 34 minutes.";

/** A fake of the program's Solana offer routes: one offer at a time, the answers shaped as lib/soloffer.js shapes them. */
function fakeServer(over = {}) {
  const st = { offers: [], calls: [], caps: { ok: true, solDirConfigured: true, mainnetBlocked: false, passphraseStatus: { ready: true }, swaps: [], ...(over.caps || {}) } };
  const ok = (body) => ({ status: 200, body: { ok: true, ...body } });
  const record = (name, body) => st.calls.push([name, body]);
  const routes = {
    "GET /api/program": () => ({ status: 200, body: F.prog({ form }) }),
    "GET /api/settings": { ok: true, settings: SETTINGS },
    "GET /api/sol/state": () => ({ status: 200, body: st.caps }),
    "GET /api/sol/offers": () => ok({ offers: st.offers }),
    "POST /api/sol/offer/prepare": (u, body) => {
      record("prepare", body);
      if (over.prepareRefusal) return { status: 422, body: { ok: false, error: over.prepareRefusal } };
      const o = { offer: ID, chain: "solana", network: "mainnet", asset: body.asset, noid_amount: body.noid_amount, amount: body.amount, bob_sol: BOB_SOL, bob_noid: body.bob_noid, swap_name: SWAP, key_ready: over.keyReady !== false, folder: `sol-offers/${ID}`, refund: REFUND, created_at: 1800000000, posted: null };
      st.offers = [o];
      return ok({ offer: o });
    },
    "POST /api/sol/offer/preview": (u, body) => {
      record("preview", body);
      return ok({ preview: { lines: [{ k: "Network", v: "Solana mainnet" }, { k: "You give", v: "0.5 SOL" }, { k: "Refund deadlines", v: REFUND }, { k: "Note", v: String(body.note || "").trim() || "(none)" }], note: String(body.note || "").trim(), network: "mainnet", chain: "solana", relays: RELAYS, expiry_hours: 24, mark_taken: body.mark_taken === true, digest: "d".repeat(32) } });
    },
    "POST /api/sol/offer/post": (u, body) => {
      record("post", body);
      st.offers[0].posted = { status: "open", accepted: 3, total: 3, pending: false, expired: false, expires_at: 1800086400, d: "e".repeat(32), mark_taken: body.mark_taken === true, withdraw_requested: false };
      return ok({ offer: st.offers[0] });
    },
    "POST /api/sol/offer/status": (u, body) => {
      record("status", body);
      st.offers[0].posted = { ...st.offers[0].posted, status: body.status, withdraw_requested: body.withdraw === true };
      return ok({ offer: st.offers[0] });
    },
    "POST /api/sol/swaps/create": (u, body) => {
      record("create", body);
      if (over.createRefusal) return { status: 409, body: { ok: false, error: over.createRefusal } };
      const swap = { id: SWAP, role: "bob", phase: "created", network: "mainnet", asset: String(st.offers[0].asset).toLowerCase(), hasSolKey: true };
      st.caps.swaps = [swap]; // as the real list has it once the file is made
      return ok({ swap });
    },
    "POST /api/sol/offer/sweep": (u, body) => {
      record("sweep", body);
      return ok({
        offer: body.offer,
        asset: body.asset,
        to: body.to,
        dryRun: !body.send,
        send: Boolean(body.send),
        result: {
          ok: true,
          asset: body.asset,
          symbol: String(body.asset || "sol").toUpperCase(),
          from: BOB_SOL,
          to: body.to,
          sweepLamports: "12029130",
          feeLamports: "5100",
          sent: Boolean(body.send),
        },
      });
    },
    "POST /api/sol/offer/backup": (u, body) => {
      record("backup", body);
      const status = typeof over.backupStatus === "function" ? over.backupStatus(body) : over.backupStatus || "saved";
      if (status === "http_error") return { status: 500, body: { ok: false, error: "Could not access disk" } };
      return ok({ status });
    },
  };
  return { st, routes };
}
async function openOffer(over = {}, coin = "sol") {
  const srv = fakeServer(over);
  const page = await loadPage({ fetch: F.router(srv.routes) });
  await page.window.NoidSolPanel.openWithAsset(coin, { offer: true });
  await page.flush();
  return { page, srv };
}
const type = async (page, id, v) => {
  const n = page.byId(id);
  n.value = v;
  await n.fire("input");
};
const fill = async (page, { noid = "10", amount = "0.5", bobNoid } = {}) => {
  await type(page, "sol-offer-noid-amount", noid);
  await type(page, "sol-offer-amount", amount);
  if (bobNoid !== undefined) await type(page, "sol-offer-bob-noid", bobNoid);
};
const squash = (s) => s.replace(/\s+/g, " ").trim();
const prepare = async (page) => {
  await page.byId("sol-offer-prepare").click();
  await page.flush();
};

test("the offer screen: its own title and line, SOL or USDC only, the limits, and your NOID address filled in from the settings", async () => {
  const { page } = await openOffer();
  assert.equal(page.byId("sol-root").hidden, false);
  const screen = page.byId("sol-offer-screen");
  assert.ok(screen);
  assert.equal(textOf(page.byId("sol-offer-title")).trim(), "Post an offer");
  assert.equal(squash(textOf(page.byId("sol-offer-line"))), "You give SOL and get NOID. Nothing is posted until you confirm.");
  const coins = screen.all((n) => n.tag === "button" && /^sol-offer-coin-/.test(n.attrs.id || ""));
  assert.deepEqual(coins.map((b) => textOf(b).trim()), ["SOL", "USDC"], "no USDT on Solana");
  assert.deepEqual(coins.map((b) => b.attrs["aria-pressed"]), ["true", "false"]);
  assert.match(textOf(screen), /up to 25 SOL/);
  assert.match(textOf(screen), /up to 500 NOID/);
  assert.equal(page.byId("sol-offer-bob-noid").value, MY_NOID);
  assert.equal(page.byId("sol-offer-prepare").disabled, false);
  await page.byId("sol-offer-coin-usdc").click();
  await page.flush();
  assert.equal(squash(textOf(page.byId("sol-offer-line"))), "You give USDC and get NOID. Nothing is posted until you confirm.");
  assert.match(textOf(page.byId("sol-offer-screen")), /up to 2,500 USDC/);
  assert.equal(page.byId("sol-offer-bob-noid").value, MY_NOID, "what was typed or filled in stays when the coin changes");
  // the panel can also be opened on a coin for the offer from the USDC tile
  const again = await openOffer({}, "usdc");
  assert.equal(squash(textOf(again.page.byId("sol-offer-line"))), "You give USDC and get NOID. Nothing is posted until you confirm.");
  // an unsupported coin does not open the offer screen
  const usdt = await openOffer({}, "usdt");
  assert.equal(usdt.page.byId("sol-offer-screen"), null);
});

test("Prepare the offer sends the coin, the two amounts and your NOID address and nothing else; nothing is posted; the offer then shows its own address and where its key is kept", async () => {
  const { page, srv } = await openOffer();
  await fill(page, { noid: "10", amount: "0.5" });
  await prepare(page);
  assert.deepEqual(srv.st.calls, [["prepare", { asset: "SOL", noid_amount: "10", amount: "0.5", bob_noid: MY_NOID }]], "no Solana address, no code, no program: the program makes them");
  const card = page.byId(`sol-offer-card-${ID}`);
  assert.ok(card);
  assert.equal(squash(textOf(card.querySelector("h3"))), "10 NOID for 0.5 SOL");
  const t = squash(textOf(card));
  assert.ok(t.includes(BOB_SOL), "the offer's own Solana address");
  assert.ok(t.includes(REFUND));
  assert.ok(t.includes(MY_NOID));
  assert.match(squash(textOf(page.byId(`sol-offer-fund-warn-${ID}`))), /Do not send SOL or USDC to this address until someone takes the offer and you make the swap\./);
  const box = squash(textOf(page.byId(`sol-offer-keybox-${ID}`)));
  assert.match(box, /new Solana address for this offer/);
  assert.match(box, /sealed on this computer/);
  assert.match(box, /NOT in your backup file \(\.no1dbackup\)/, "the user is told plainly that it is not in the backup");
  assert.match(box, /Copy the whole folder somewhere safe and keep your recovery code/);
  assert.match(box, /never deletes this folder/);
  assert.ok(box.includes(`sol-offers/${ID}`) && box.includes("sol-key.json") && box.includes(SWAP));
  assert.match(box, /Inside the program's data folder Windows: %LOCALAPPDATA%\\No1d Swap\. Mac: Library\/Application Support\/No1d Swap in your home folder\./, "where the data folder is, on both systems");
  assert.match(textOf(page.byId("sol-notice-banner")), /Nothing is posted yet/);
  // the form's own line says it before the button is pressed
  assert.match(squash(textOf(page.byId("sol-offer-keysay"))), /not in your backup file \(\.no1dbackup\)/);
  assert.equal(srv.st.calls.filter((c) => c[0] === "post").length, 0);
});

test("a refusal is said in the program's words and nothing is made; a locked vault or a blocked build disables the button", async () => {
  const { page, srv } = await openOffer({ prepareRefusal: "The NOID amount is over the board's limit for Solana mainnet (500 NOID)." });
  await fill(page, { noid: "501", amount: "1" });
  await prepare(page);
  assert.match(textOf(page.byId("sol-offer-msg")), /over the board's limit/);
  assert.equal(page.byId(`sol-offer-card-${ID}`), null);
  assert.equal(srv.st.calls.length, 1);
  const locked = await openOffer({ caps: { passphraseStatus: { ready: false, reason: "The vault is locked. Unlock the vault before signing or sealing Solana swaps." } } });
  assert.equal(locked.page.byId("sol-offer-prepare").disabled, true);
  assert.match(textOf(locked.page.byId("sol-offer-locked")), /Signing is locked/);
  const blocked = await openOffer({ caps: { mainnetBlocked: true } });
  assert.equal(blocked.page.byId("sol-offer-prepare").disabled, true);
  assert.ok(blocked.page.byId("sol-offer-blocked"));
});

test("the post: a preview first, with exactly what is published and who sees it; nothing is sent until Publish offer; then the state, and the withdrawal asks first", async () => {
  const { page, srv } = await openOffer();
  await fill(page);
  await prepare(page);
  await type(page, `sol-offer-note-${ID}`, "  hello  ");
  await page.byId(`sol-offer-preview-${ID}`).click();
  await page.flush();
  assert.deepEqual(srv.st.calls.at(-1), ["preview", { offer: ID, note: "  hello  ", mark_taken: true }]);
  assert.equal(srv.st.calls.filter((c) => c[0] === "post").length, 0, "a preview is not a post");
  const board = squash(textOf(page.byId(`sol-offer-board-${ID}`)));
  assert.match(board, /exactly what will be published/);
  assert.ok(board.includes("Solana mainnet") && board.includes(REFUND));
  assert.ok(board.includes("nos.lol, relay.primal.net, relay.snort.social"));
  assert.match(squash(textOf(page.byId(`sol-offer-say-${ID}`))), /three public relays\. The relays see your IP address\. Anyone can read it\. Nothing secret is sent\./);
  // Back returns to the note; nothing was sent
  await page.byId(`sol-offer-back-to-note-${ID}`).click();
  await page.flush();
  assert.equal(page.byId(`sol-offer-publish-${ID}`), null);
  assert.equal(page.byId(`sol-offer-note-${ID}`).value, "  hello  ", "the note is kept");
  await page.byId(`sol-offer-preview-${ID}`).click();
  await page.flush();
  await page.byId(`sol-offer-publish-${ID}`).click();
  await page.flush();
  assert.deepEqual(srv.st.calls.at(-1), ["post", { offer: ID, note: "hello", mark_taken: true, digest: "d".repeat(32), enable_handover: true }], "the digest of the preview, the note as the preview cleaned it, and default enable_handover");
  assert.match(squash(textOf(page.byId(`sol-offer-board-${ID}`))), /Your offer is up: 3 of 3 relays took it\. It stays until /);
  assert.match(squash(textOf(page.byId(`sol-offer-card-${ID}`))), /Up on the board/);
  assert.match(squash(textOf(page.byId(`sol-offer-board-${ID}`))), /marks it taken when the other person's NOID funding is seen/);
  // the withdrawal asks first and says what it does
  const before = srv.st.calls.length;
  await page.byId(`sol-offer-withdraw-${ID}`).click();
  await page.flush();
  assert.equal(srv.st.calls.length, before, "the first click sends nothing");
  assert.match(squash(textOf(page.byId(`sol-offer-withdraw-say-${ID}`))), /marks your offer withdrawn and asks the three public relays to delete it\. Relays may keep copies/);
  await page.byId(`sol-offer-withdraw-back-${ID}`).click();
  await page.flush();
  assert.equal(srv.st.calls.length, before);
  await page.byId(`sol-offer-withdraw-${ID}`).click();
  await page.flush();
  await page.byId(`sol-offer-withdraw-confirm-${ID}`).click();
  await page.flush();
  assert.deepEqual(srv.st.calls.at(-1), ["status", { offer: ID, status: "closed", withdraw: true, d: "e".repeat(32) }]);
  assert.match(squash(textOf(page.byId(`sol-offer-board-${ID}`))), /Your offer is withdrawn/);
  // withdrawing from the public board does NOT lock the seller out of making the swap with their partner
  assert.equal(page.byId(`sol-offer-make-swap-${ID}`).disabled, false, "withdrawn offer can still make a swap");
});

test("the swap made from the offer: the other person's file is pasted, the request carries the offer and the file only, and the page goes on to the swap", async () => {
  const { page, srv } = await openOffer();
  await fill(page);
  await prepare(page);
  const area = page.byId(`sol-offer-bundle-${ID}`);
  // nothing pasted: nothing sent
  const n0 = srv.st.calls.length;
  await page.byId(`sol-offer-make-swap-${ID}`).click();
  await page.flush();
  assert.equal(srv.st.calls.length, n0);
  assert.match(textOf(page.byId(`sol-offer-card-${ID}`)), /Paste the other person's file first/);
  const file = '{"version":1,"chain":"solana"}';
  const area2 = page.byId(`sol-offer-bundle-${ID}`);
  area2.value = file;
  await area2.fire("input");
  await page.byId(`sol-offer-make-swap-${ID}`).click();
  await page.flush();
  assert.deepEqual(srv.st.calls.at(-1), ["create", { offer: ID, role: "bob", bundle: file }], "no amount, no address, no name: the offer fixes them");
  const state = page.window.NoidSolPanel.getState();
  assert.equal(state.offer.on, false, "off the offer screen");
  assert.equal(state.selectedSwapId, SWAP);
  assert.equal(page.byId("sol-offer-screen"), null);
  assert.match(textOf(page.byId("sol-notice-banner")), /made from your offer, with the offer's Solana address and key\. Send the SOL to that address before you lock, with a little extra for the network fees: that address pays them\./);
  assert.ok(area);
});

test("for a USDC offer the notice after the swap is made also asks for a little SOL, since the address pays the network fees", async () => {
  const { page, srv } = await openOffer({}, "usdc");
  await fill(page, { noid: "10", amount: "25" });
  await prepare(page);
  assert.equal(srv.st.calls[0][1].asset, "USDC");
  const area = page.byId(`sol-offer-bundle-${ID}`);
  area.value = "{}";
  await area.fire("input");
  await page.byId(`sol-offer-make-swap-${ID}`).click();
  await page.flush();
  assert.match(squash(textOf(page.byId("sol-notice-banner"))), /Send the USDC to that address before you lock, and a little SOL as well: that address pays the network fees\./);
});

test("a refusal to make the swap is said and the offer stays; Back leaves the offer screen, and the ordinary Solana panel opens on its own", async () => {
  const { page, srv } = await openOffer({ createRefusal: "Swap file already exists: offer-aaaaaaaaaaaa.sol.json" });
  await fill(page);
  await prepare(page);
  const area = page.byId(`sol-offer-bundle-${ID}`);
  area.value = "{}";
  await area.fire("input");
  await page.byId(`sol-offer-make-swap-${ID}`).click();
  await page.flush();
  assert.match(textOf(page.byId(`sol-offer-card-${ID}`)), /Swap file already exists/);
  assert.ok(page.byId("sol-offer-screen"));
  assert.equal(srv.st.calls.filter((c) => c[0] === "create").length, 1);
  await page.byId("sol-offer-close").click();
  await page.flush();
  assert.equal(page.byId("sol-root").hidden, true);
  await page.window.NoidSolPanel.openWithAsset("sol");
  await page.flush();
  assert.equal(page.byId("sol-offer-screen"), null, "the ordinary panel, not the offer screen");
  assert.ok(page.byId("sol-create-submit"));
});

test("a key file that is missing is said, and neither the post nor the swap can start from that offer", async () => {
  const { page } = await openOffer({ keyReady: false });
  await fill(page);
  await prepare(page);
  assert.match(textOf(page.byId(`sol-offer-keybox-${ID}`)), /The key file is missing from this folder/);
  assert.equal(page.byId(`sol-offer-preview-${ID}`).disabled, true);
  assert.equal(page.byId(`sol-offer-make-swap-${ID}`).disabled, true);
});

test("audit regressions: open() and openWithInvite() leave the offer screen; an offer whose swap already exists shows Open this swap", async () => {
  const { page } = await openOffer({ caps: { swaps: [{ id: SWAP, role: "bob", phase: "created", network: "mainnet", asset: "sol", hasSolKey: true }] } });
  await fill(page);
  await prepare(page);
  assert.equal(page.byId(`sol-offer-make-swap-${ID}`), null, "bundle form is replaced when swap exists");
  const openBtn = page.byId(`sol-offer-open-swap-${ID}`);
  assert.ok(openBtn, "Open this swap button shown");
  await openBtn.click();
  await page.flush();
  assert.equal(page.window.NoidSolPanel.getState().offer.on, false);
  assert.equal(page.window.NoidSolPanel.getState().selectedSwapId, SWAP);
  // open() and openWithInvite() from offer screen must reset offerUi.on
  await page.window.NoidSolPanel.openWithAsset("sol", { offer: true });
  await page.flush();
  assert.ok(page.byId("sol-offer-screen"));
  await page.window.NoidSolPanel.open();
  await page.flush();
  assert.equal(page.byId("sol-offer-screen"), null, "open() leaves offer screen");
  await page.window.NoidSolPanel.openWithAsset("sol", { offer: true });
  await page.flush();
  assert.ok(page.byId("sol-offer-screen"));
  await page.window.NoidSolPanel.openWithInvite({ v: 3, chain: "solana", network: "mainnet", asset: "SOL", noid_micronoid: "10000000", sol_amount_units: "500000000", bob_noid: MY_NOID, bob_sol: BOB_SOL });
  await page.flush();
  assert.equal(page.byId("sol-offer-screen"), null, "openWithInvite() leaves offer screen");
});

test("no word of Bitcoin on the offer screen or in its code, and the code makes no request of its own to anything but the program's routes", async () => {
  const { page } = await openOffer();
  await fill(page);
  await prepare(page);
  assert.doesNotMatch(textOf(page.byId("sol-offer-screen")), /bitcoin|btc|sats/i);
  const src = fs.readFileSync(path.join(APP, "sol-panel.js"), "utf8");
  const block = src.slice(src.indexOf("// ------------------------------------------------------------------ Post an offer (0.4.1)"), src.indexOf("  function render() {"));
  assert.ok(block.length > 5000);
  assert.doesNotMatch(block, /bitcoin|btc|sats|signet/i);
  const urls = [...block.matchAll(/apiJson\("(?:GET|POST)",\s*"([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(urls, ["/api/settings", "/api/sol/offer/backup", "/api/sol/offer/post", "/api/sol/offer/prepare", "/api/sol/offer/preview", "/api/sol/offer/status", "/api/sol/offer/sweep", "/api/sol/offers", "/api/sol/swaps/create"]);
  assert.doesNotMatch(block, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b/);
});

test("offer card includes collapsible rescue sweep with dry-run preview, formatted SOL, typed confirm, and live send", async () => {
  const DEST = "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW";
  const { page, srv } = await openOffer();
  await fill(page);
  await prepare(page);
  const det = page.byId(`sol-offer-sweep-${ID}`);
  assert.ok(det, "collapsible rescue sweep details exists on offer card");
  assert.match(textOf(det), /Rescue coins sent to this offer address/);
  const sendBtn = page.byId(`sol-offer-sweep-send-${ID}`);
  assert.equal(sendBtn.disabled, true);

  await type(page, `sol-offer-sweep-to-${ID}`, DEST);
  const exp = `SWEEP SOL TO ${DEST.slice(0, 6)}...${DEST.slice(-6)} ON MAINNET`;
  assert.equal(textOf(page.byId(`sol-offer-sweep-expected-${ID}`)), exp);

  await page.byId(`sol-offer-sweep-check-${ID}`).click();
  await page.flush();
  const dryCall = srv.st.calls.filter((c) => c[0] === "sweep").at(-1);
  assert.equal(dryCall[1].offer, ID);
  assert.equal(dryCall[1].to, DEST);
  assert.equal(dryCall[1].send, false);
  assert.match(textOf(page.byId(`sol-offer-sweep-preview-${ID}`)), /0\.01202913 SOL \(12029130 lamports\)/);

  await type(page, `sol-offer-sweep-confirm-${ID}`, exp);
  assert.equal(page.byId(`sol-offer-sweep-send-${ID}`).disabled, false);
  await page.byId(`sol-offer-sweep-send-${ID}`).click();
  await page.flush();
  const liveCall = srv.st.calls.filter((c) => c[0] === "sweep").at(-1);
  assert.equal(liveCall[1].send, true);
  assert.equal(liveCall[1].typed_confirm, exp);
});

test("v0.5.0 sub-navigation reaches Solana offers in 1 click from the Solana panel and returns cleanly", async () => {
  const srv = fakeServer();
  const page = await loadPage({ fetch: F.router(srv.routes) });
  await page.window.No1dSol.open();
  await page.flush();
  assert.equal(page.byId("sol-offer-screen"), null);
  await page.byId("sol-tab-offers").click();
  await page.flush();
  assert.ok(page.byId("sol-offer-screen"));
  assert.equal(page.byId("sol-tab-offers").attrs["aria-selected"], "true");
  await page.byId("sol-tab-new").click();
  await page.flush();
  assert.equal(page.byId("sol-offer-screen"), null);
  assert.equal(page.window.No1dSol.getState().activeTab, "new");
  await page.window.No1dSol.openOffer("usdc");
  await page.flush();
  assert.ok(page.byId("sol-offer-screen"));
  assert.equal(squash(textOf(page.byId("sol-offer-line"))), "You give USDC and get NOID. Nothing is posted until you confirm.");
});

test("v0.5.0 Track 2C: offer card includes one-click Save encrypted offer backup button with saved/cancelled/error feedback, mainnetBlocked & keyReady guards, and zero sol-offers / CSP violations", async () => {
  let nextStatus = "saved";
  const { page, srv } = await openOffer({ backupStatus: () => nextStatus });
  await fill(page);
  await prepare(page);

  const btn = page.byId(`sol-offer-backup-btn-${ID}`);
  assert.ok(btn, "Save encrypted offer backup button exists on offer card");
  assert.equal(textOf(btn), "Save encrypted offer backup");
  assert.equal(btn.disabled, false);

  // Saved
  await btn.click();
  await page.flush();
  assert.deepEqual(srv.st.calls.at(-1), ["backup", { offer: ID }]);
  assert.equal(textOf(page.byId(`sol-offer-backup-status-${ID}`)), "Encrypted offer backup saved.");
  assert.equal(page.byId(`sol-offer-backup-status-${ID}`).classList.contains("ok"), true);

  // Cancelled
  nextStatus = "cancelled";
  await page.byId(`sol-offer-backup-btn-${ID}`).click();
  await page.flush();
  assert.equal(textOf(page.byId(`sol-offer-backup-status-${ID}`)), "Offer backup cancelled.");
  assert.equal(page.byId(`sol-offer-backup-status-${ID}`).classList.contains("warn"), true);

  // Refused / HTTP error
  nextStatus = "cannot_write";
  await page.byId(`sol-offer-backup-btn-${ID}`).click();
  await page.flush();
  assert.match(textOf(page.byId(`sol-offer-backup-status-${ID}`)), /Could not write offer backup/i);
  assert.equal(page.byId(`sol-offer-backup-status-${ID}`).classList.contains("danger"), true);

  nextStatus = "http_error";
  await page.byId(`sol-offer-backup-btn-${ID}`).click();
  await page.flush();
  assert.match(textOf(page.byId(`sol-offer-backup-status-${ID}`)), /Could not access disk/);

  // keyReady === false disables backup button
  const missingKey = await openOffer({ keyReady: false });
  await fill(missingKey.page);
  await prepare(missingKey.page);
  assert.equal(missingKey.page.byId(`sol-offer-backup-btn-${ID}`).disabled, true);

  // mainnetBlocked === true disables offer backup button even when an offer is already listed
  const existingOffer = { offer: ID, chain: "solana", network: "mainnet", asset: "SOL", noid_amount: "10", amount: "0.5", bob_sol: BOB_SOL, bob_noid: MY_NOID, swap_name: SWAP, key_ready: true, folder: `offer-dir/${ID}`, refund: REFUND, created_at: 1800000000, posted: null };
  const blockedSrv = fakeServer({ caps: { mainnetBlocked: true } });
  blockedSrv.st.offers = [existingOffer];
  const blockedPage = await loadPage({ fetch: F.router(blockedSrv.routes) });
  await blockedPage.window.NoidSolPanel.openWithAsset("sol", { offer: true });
  await blockedPage.flush();
  assert.equal(blockedPage.byId(`sol-offer-backup-btn-${ID}`).disabled, true, "mainnetBlocked must disable offer backup button");

  // Static guards on sol-panel.js and sol.css
  const panelSrc = fs.readFileSync(path.join(APP, "sol-panel.js"), "utf8");
  const cssSrc = fs.readFileSync(path.join(APP, "sol.css"), "utf8");
  assert.equal(panelSrc.includes("sol-offers"), false, 'sol-panel.js must NEVER contain "sol-offers"');
  assert.equal(cssSrc.includes("sol-offers"), false, 'sol.css must NEVER contain "sol-offers"');
  assert.doesNotMatch(panelSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1"), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style/);
});
