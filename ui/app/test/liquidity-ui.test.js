"use strict";
// v0.8.0 P1-6 "Provide Liquidity" panel: strict CSP (no HTML strings, no inline style or handler, no external fetch), wired into the page,
// served by the program, and its small helpers.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const APP = path.join(__dirname, "..");
const stripComments = (raw) => raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");

test("static: the panel and its stylesheet pass the CSP and XSS-sink checks, and never ask for a secret", () => {
  const src = stripComments(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"));
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']|<script/i);
  assert.doesNotMatch(src, /fetch\(\s*["'`]https?:/i);
  assert.doesNotMatch(src, /type:\s*"password"|passphrase|private key|mnemonic|seed phrase/i, "the panel never asks for a secret");
  for (const m of src.matchAll(/api\("(GET|POST)", "([^"]+)"/g)) assert.match(m[2], /^\/api\/maker\//, "the panel talks to /api/maker/* only");
  const css = fs.readFileSync(path.join(APP, "liquidity.css"), "utf8");
  assert.doesNotMatch(css, /url\(\s*["']?https?:|@import/i);
  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/liquidity\.css">/);
  assert.match(html, /<button\s+id="lp-toggle"[^>]*>Provide Liquidity<\/button>/);
  assert.match(html, /<div\s+id="lp-root"\s+class="lp-root"[^>]*hidden><\/div>/);
  assert.match(html, /<script\s+src="\/liquidity-panel\.js"><\/script>/);
  assert.doesNotMatch(html, /style=|\son\w+=/i);
});

test("the server serves the panel's files", () => {
  const src = fs.readFileSync(path.join(APP, "server.js"), "utf8");
  assert.match(src, /"\/liquidity-panel\.js": \["liquidity-panel\.js", "text\/javascript; charset=utf-8"\]/);
  assert.match(src, /"\/liquidity\.css": \["liquidity\.css", "text\/css; charset=utf-8"\]/);
});

test("helpers: the spread in % becomes basis points within 0.10 % .. 20 %, and the drain ETA reads plainly", () => {
  const sandbox = { window: {}, document: { getElementById: () => null }, setInterval, clearInterval };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"), sandbox);
  const P = sandbox.window.NoidLiquidityPanel;
  assert.equal(P._pctToBps("0.75"), 75);
  assert.equal(P._pctToBps("20"), 2000);
  assert.equal(P._pctToBps("0.1"), 10);
  for (const bad of ["0.05", "21", "abc", "-1", "1.234", ""]) assert.equal(P._pctToBps(bad), null, bad);
  assert.equal(P._etaText(0), "now");
  assert.equal(P._etaText(45 * 60), "about 45 min");
  assert.equal(P._etaText(3 * 3600), "about 3 h");
  // soak D5: the engine's reasons in plain words (the raw text stays under Details)
  const say = P._plainReason;
  assert.equal(say("swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1 trails wall clock 2 by 332 s (limit 300 s): node lags (F5)"), "a Parano1d node is behind the chain");
  assert.equal(say("live mode refused: enabled USDC market requires an explicitly observed usdc_usd price"), "prices are not available right now");
  assert.equal(say("dual-RPC F5 consensus failed on eth-sepolia: eth_second eth_chainId failed"), "the Ethereum nodes did not answer or disagree");
  assert.equal(say("kill switch file present on disk: quoting and new locks halted"), "the emergency stop is on");
  assert.equal(say("SPREAD_INVERSION"), "two of your own prices crossed");
  assert.equal(say("something new"), "a safety check failed");
  // P2-1: an Ethereum-type node's lag is said as that node's, never as Parano1d's
  assert.equal(say("eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)"), "the Ethereum node is behind its chain");
  assert.equal(say("stale Ethereum finalized block timestamp: lag 700s exceeds max 600s (block_time=1, now=701)"), "the Ethereum node is behind its chain");
  // Parano1d's own messages stay Parano1d's, whatever else they name (a flag, a network, Bob's NOID claim branch)
  assert.equal(say("Parano1d tip header timestamp trails wall clock by 400s (limit 300s) (--eth-rpc set, eth-sepolia)"), "a Parano1d node is behind the chain");
  assert.equal(say("F5 dual-node tip skew too large: primary tip=10, secondary tip=20 (skew=10 > 2)"), "a Parano1d node is behind the chain");
  assert.equal(say("NODE_LAG_PERSISTENT; eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)"), "the Ethereum node stayed behind its chain for 30 minutes");
  assert.equal(say("NODE_LAG_PERSISTENT; A node has lagged for too long."), "a Parano1d node stayed behind the chain for 30 minutes");
});

test("program page: #pg-lp-toggle opens the panel; a poll keeps what was typed; check -> Go live posts the checked hash; the edit hides Go live at once", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const HASH = "c3".repeat(32);
  let status = {
    scope: { chain: "Ethereum L1", side: "sell-noid", assets: ["ETH", "USDC", "USDT"] },
    draft: null,
    configHash: null,
    checkErrors: [],
    armed: false,
    live: false,
    engineRunning: false,
    quoting: false,
    paused: [],
    remote: true,
    remoteCaps: { noid: "2,000 NOID" },
    halted: false,
    haltReasons: [],
    activeSwaps: [],
    needsYou: [],
    draining: false,
    unsafeNotice: false,
    lastError: null,
    recoveryOnly: false,
    editedWhileLive: false,
    budgetNote: "Budget note.",
  };
  const posts = [];
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: null, ethHotWallet: "0x" + "12".repeat(20) } }),
      "POST /api/maker/draft": (_u, body) => {
        posts.push(["draft", body]);
        status = { ...status, configHash: HASH, draft: { network: "sepolia", assets: ["ETH"], budgetNoid: "250", perSwapCapNoid: "25", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "https://p.example/n.json" } };
        return { status: 200, body: { ok: true, hash: HASH } };
      },
      "POST /api/maker/live": (_u, body) => {
        posts.push(["live", body]);
        status = { ...status, armed: true, live: true, engineRunning: true, quoting: true };
        return { status: 200, body: { ok: true, live: true } };
      },
    }),
  });
  await page.flush();
  const btn = page.byId("pg-lp-toggle");
  assert.ok(btn, "the program bar has its own Provide Liquidity button (the operator strip is hidden in program mode)");
  assert.equal(page.byId("lp-root").hidden, true);
  assert.equal(page.calls.some((c) => c.url.startsWith("/api/maker/")), false, "nothing is asked before the panel is opened");
  await btn.click();
  await page.flush();
  assert.equal(page.byId("lp-root").hidden, false);
  assert.equal(page.byId("pg-lp-toggle").getAttribute("aria-expanded"), "true");
  assert.ok(page.calls.some((c) => c.url === "/api/maker/status" && c.headers["x-swap-token"]));
  const root = page.byId("lp-root");
  assert.match(textOf(root), /Remote nodes: at most 2,000 NOID per swap/);
  assert.match(textOf(root), /Not running/, "one status line in plain words");
  assert.match(textOf(root), /Your offer/);
  assert.match(textOf(root), /Add funds/);
  assert.equal(root.all((n) => n.tag === "button" && /Go live/.test(textOf(n))).length, 0, "no Go live button before a check");

  const type = async (id, v) => {
    const n = page.byId(id);
    n.value = v;
    await n.fire("input");
  };
  await type("lp-budget", "250");
  await type("lp-cap", "25");
  await type("lp-cold", "b".repeat(64));
  await type("lp-price", "https://p.example/n.json");
  const budgetNode = page.byId("lp-budget");
  // a poll redraws the status, never the form
  const poll = page.intervals.find((i) => i.ms === 5000);
  assert.ok(poll, "the panel polls every 5 s while open");
  await poll.f();
  await page.flush();
  assert.equal(page.byId("lp-budget"), budgetNode, "the input is the same node after a poll");
  assert.equal(page.byId("lp-budget").value, "250");

  const byText = (t) => root.all((n) => n.tag === "button" && textOf(n).trim() === t)[0];
  await byText("Check settings").click();
  await page.flush();
  assert.deepEqual(posts[0], ["draft", { draft: { side: "sell-noid", network: "mainnet", assets: ["ETH"], budgetNoid: "250", perSwapCapNoid: "25", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "https://p.example/n.json" } }]);
  assert.match(textOf(root), new RegExp(`fingerprint ${HASH.slice(0, 16)}`));
  assert.ok(byText("Go live…"));
  // an edit makes the check stale: Go live goes at once
  await type("lp-spread", "1.5");
  assert.equal(byText("Go live…"), undefined);
  await byText("Check settings").click();
  await page.flush();
  await byText("Go live…").click();
  await page.flush();
  assert.deepEqual(posts.at(-1), ["live", { hash: HASH }]);
  assert.match(textOf(root), /Live Selling/);
  assert.ok(byText("Pause new offers") && byText("Drain active swaps"));
});

test("program page: the funding card offers Fund the vault (amount posted as typed) only while the vault takes its first deposit", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const LIVE = "d4".repeat(32);
  let addrs = { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: false };
  const posts = [];
  const status = { draft: null, configHash: null, liveHash: LIVE, armed: true, live: true, engineRunning: true, quoting: true, paused: [], halted: true, haltReasons: ["price jump"], activeSwaps: [], needsYou: [{ swap_id: "ab".repeat(8), reason: "parked", parked: true }], budgetNote: "" };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: addrs }),
      "POST /api/maker/fund-vault": (_u, body) => {
        posts.push(["fund", body]);
        addrs = { ...addrs, vaultFunded: true };
        return { status: 200, body: { ok: true } };
      },
      "POST /api/maker/ack": (_u, body) => {
        posts.push(["ack", body]);
        return { status: 200, body: { ok: true } };
      },
      "POST /api/maker/clear-halt": (_u, body) => {
        posts.push(["clear", body]);
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const byText = (t) => root.all((n) => n.tag === "button" && textOf(n).trim() === t)[0];
  assert.match(textOf(root), /Liquidity vault/);
  assert.match(textOf(root), /hot wallet Send here/, "the hot wallet's badge says what to do");
  assert.match(textOf(root), /Stopped for safety/);
  const stepper = root.all((n) => (n.className || "").split(" ").includes("lp-stepper"))[0];
  assert.ok(stepper, "the header shows the steps");
  assert.match(textOf(stepper), /! Stopped/, "halted: step 3 is the stopped state");
  assert.doesNotMatch(textOf(stepper), /✓\s*Live/, "halted: Live is never ticked");
  assert.match(textOf(root), /The NOID price moved too fast\. Your offers were withdrawn/);
  assert.match(textOf(root), /price jump/, "the raw reason stays under Details");
  const amt = page.byId("lp-fund-amount");
  amt.value = "40";
  await amt.fire("input");
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.equal(page.byId("lp-fund-amount"), amt, "a poll keeps the amount field");
  await byText("Fund the vault…").click();
  await page.flush();
  assert.deepEqual(posts[0], ["fund", { amountNoid: "40" }]);
  assert.equal(byText("Fund the vault…"), undefined, "a funded vault is not offered again");
  assert.match(textOf(root), /Funded/);
  // halt and parked swaps bind to the confirmed settings' fingerprint
  await byText("Mark handled…").click();
  await page.flush();
  await byText("Clear the halt…").click();
  await page.flush();
  assert.deepEqual(posts.slice(1), [["ack", { swap: "ab".repeat(8), hash: LIVE }], ["clear", { hash: LIVE }]]);
});

test("program page: the vault's height window shows; Start a new vault is offered only once the engine is stopped with nothing active; the hard caps are stated (I4)", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const addrs = { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: true };
  const posts = [];
  let status = {
    draft: null, configHash: null, liveHash: null, armed: true, live: true, engineRunning: true, quoting: true, paused: [], halted: false, haltReasons: [],
    activeSwaps: [{ swap_id: "cd".repeat(8), asset: "ETH", network: "sepolia", phase: "locked", noid: "1" }], needsYou: [], budgetNote: "",
    vault: { startHeight: 1000, recoverAt: 21160, tip: 21000, blocksLeft: 159, expired: false, endsSoon: true },
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: addrs }),
      "POST /api/maker/renew-vault": (_u, body) => {
        posts.push(body);
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const byText = (t) => root.all((n) => n.tag === "button" && textOf(n).trim() === t)[0];
  assert.match(textOf(root), /pays takers until height 21160 \(about 159 blocks from now\)\. It ends soon/);
  assert.match(textOf(root), /only hard caps are the on-chain vault's period budget and what you deposit to the hot wallets/);
  assert.match(textOf(root), /separate from your manual swap keys/);
  assert.equal(byText("Start a new vault…"), undefined, "never while the engine runs or a swap is active");
  assert.match(textOf(root), /drain active swaps first/);
  status = { ...status, live: false, engineRunning: false, activeSwaps: [], vault: { ...status.vault, tip: 21160, blocksLeft: 0, expired: true } };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.match(textOf(root), /reached its recovery height 21160/);
  await byText("Start a new vault…").click();
  await page.flush();
  assert.deepEqual(posts, [{}]);
});

test("program bar: Offers and Provide Liquidity each have their own grid cell (0.8.0 soak: both were drawn in the 'offers' cell, one over the other)", () => {
  const css = fs.readFileSync(path.join(APP, "operator.css"), "utf8");
  const src = fs.readFileSync(path.join(APP, "program.js"), "utf8");
  const classOf = (id) => {
    const m = src.match(new RegExp(`id: "${id}", type: "button", class: "([^"]+)"`));
    assert.ok(m, `${id} is in the program bar`);
    return m[1].split(/\s+/).filter((c) => c.startsWith("pg-"));
  };
  const areaOf = (cls) => {
    const m = css.match(new RegExp(`\\.${cls} \\{ grid-area: ([a-z]+); \\}`));
    return m ? m[1] : null;
  };
  const areas = (id) => classOf(id).map(areaOf).filter(Boolean);
  const offers = areas("pg-ob-toggle");
  const lp = areas("pg-lp-toggle");
  assert.deepEqual(offers, ["offers"]);
  assert.deepEqual(lp, ["liquidity"]);
  const templates = [...css.matchAll(/\.pg-bar-in \{[^}]*grid-template-areas: ([^;]+);/g)].map((m) => m[1]);
  assert.ok(templates.length >= 2, "the wide and the medium bar layouts");
  for (const t of templates) {
    const rows = [...t.matchAll(/"([^"]+)"/g)].map((m) => m[1].trim().split(/\s+/));
    assert.ok(rows.every((r) => r.length === rows[0].length), `every row of ${t} has the same number of cells`);
    assert.ok(rows[0].includes("offers") && rows[0].includes("liquidity"), `${t} places both buttons`);
  }
  const wide = css.match(/\.pg-bar-in \{ display: grid; grid-template-columns: ([^;]+);/);
  assert.ok(wide);
  assert.equal(wide[1].trim().split(/\s+(?![^(]*\))/).length, templates[0].match(/"([^"]+)"/)[1].trim().split(/\s+/).length, "one column per named cell");
});

test("program page: the network pills list Ethereum, Base and Arbitrum; Base offers ETH and USDC only, says when its node is missing, and posts base-mainnet", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const net = (key, label, code, mainnet, assets, extra = {}) => ({ key, label, code, mainnet, assets, available: true, nodes: true, ...extra });
  const status = {
    scope: {
      chain: "Ethereum L1",
      side: "sell-noid",
      assets: ["ETH", "USDC", "USDT"],
      networks: [
        net("mainnet", "Ethereum", "eth", true, ["ETH", "USDC", "USDT"]),
        net("sepolia", "Ethereum Sepolia", "eth", false, ["ETH", "USDC", "USDT"]),
        net("base-mainnet", "Base", "base", true, ["ETH", "USDC"], { nodes: false }),
        net("base-sepolia", "Base Sepolia", "base", false, ["ETH", "USDC"], { available: false, nodes: false }),
        net("arbitrum-mainnet", "Arbitrum", "arbitrum", true, ["ETH", "USDC", "USDT"]),
        net("arbitrum-sepolia", "Arbitrum Sepolia", "arbitrum", false, ["ETH", "USDC"], { available: false, nodes: false }),
      ],
    },
    draft: null, configHash: null, checkErrors: [], armed: false, live: false, engineRunning: false, quoting: false, paused: [], remote: false,
    halted: false, haltReasons: [], activeSwaps: [], needsYou: [], draining: false, unsafeNotice: false, lastError: null, recoveryOnly: false, editedWhileLive: false, budgetNote: "",
  };
  const posts = [];
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: null, ethHotWallet: "0x" + "12".repeat(20) } }),
      "POST /api/maker/draft": (_u, body) => (posts.push(body), { status: 200, body: { ok: false, errors: ["x"] } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const pills = () => page.byId("lp-network").all((n) => n.tag === "button").map((n) => textOf(n).trim());
  const shownByDefault = pills();
  assert.deepEqual(shownByDefault.filter((p) => !/\(test\)$/.test(p)), ["Ethereum", "Base", "Arbitrum"], "every mainnet this version offers");
  assert.equal(shownByDefault.some((p) => /^Base Sepolia|^Arbitrum Sepolia/.test(p)), false, "an L2 test network without a pinned contract is never offered");
  const chips = () => root.all((n) => n.tag === "label" && /\blp-chip\b/.test(n.className || "")).map((n) => textOf(n).replace("✓", "").trim());
  assert.deepEqual(chips(), ["ETH", "USDC", "USDT"]);
  await page.byId("lp-network").all((n) => n.tag === "button" && textOf(n).trim() === "Base")[0].click();
  await page.flush();
  assert.deepEqual(chips(), ["ETH", "USDC"], "USDT has no pinned token on Base");
  assert.match(textOf(root), /No Base node is set: add one in Settings, Advanced\./);
  const type = async (id, v) => {
    const n = page.byId(id);
    n.value = v;
    await n.fire("input");
  };
  await type("lp-budget", "250");
  await type("lp-cap", "25");
  await type("lp-cold", "b".repeat(64));
  await root.all((n) => n.tag === "button" && textOf(n).trim() === "Check settings")[0].click();
  await page.flush();
  assert.equal(posts[0].draft.network, "base-mainnet");
  assert.deepEqual(posts[0].draft.assets, ["ETH"]);
});

test("errorView: the owner's banner (a CLI error repeated, unix times, cut at 200 characters) becomes one plain sentence and deduplicated technical lines", () => {
  const sandbox = { window: {}, document: { getElementById: () => null }, setInterval, clearInterval };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"), sandbox);
  const V = sandbox.window.NoidLiquidityPanel._errorView;
  const one = "swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)";
  const raw = `${one}; ${one}; ${one}`.slice(0, 200);
  const v = V(raw);
  assert.equal(v.text, "A Parano1d node is behind the chain. Offers wait for the next NOID block and come back by themselves.");
  assert.equal(v.details.length, 1, "the repeats and the cut repeat are one line");
  assert.doesNotMatch(v.details[0], /swap-cli failed|^error:|1797041783|1797042146/);
  assert.match(v.details[0], /^Parano1d preflight failed \(refusing sync\): tip block header timestamp \d\d:\d\d:\d\d trails wall clock \d\d:\d\d:\d\d by 363 s/);
  const st = V(`startup mm-vault sync failed; starting degraded: ${one}`);
  assert.match(st.text, /^At start the liquidity vault could not be checked: a Parano1d node is behind the chain\. The engine started with offers held and retries by itself\.$/);
  assert.equal(V("NODE_LAG_PERSISTENT; A node has lagged for too long.").text, "A Parano1d node stayed behind the chain for 30 minutes.");
  assert.equal(V("eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)").text, "The Ethereum node is behind its chain. Offers wait for the next Ethereum block and come back by themselves.");
  assert.equal(V("ALERT swap 0123456789ab still needs an operator: x").text, "A swap needs your attention: see Active swaps.");
  assert.equal(V("weird thing").text, "Something went wrong. The details below say what failed.");
  assert.deepEqual([...V("weird thing").details], ["weird thing"]);
});

test("program page: one consistent state at a time: halted shows Stopped for safety with Clear the halt only (no Pause, no green 'Halt cleared.' beside it), clean banners with folded details; the NOID-block wait; resumed", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const HASH = "c3".repeat(32);
  const one = "swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)";
  const base = {
    scope: { chain: "Ethereum L1", side: "sell-noid", assets: ["ETH", "USDC", "USDT"] },
    draft: { side: "sell-noid", network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "" },
    liveConfig: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75 },
    configHash: HASH, liveHash: HASH, checkErrors: [], armed: true, live: true, engineRunning: true, quoting: false, paused: [], remote: false,
    halted: false, haltReasons: [], activeSwaps: [], needsYou: [], draining: false, unsafeNotice: false, lastError: null, recoveryOnly: false, editedWhileLive: false, budgetNote: "",
    waiting: null, nodeLag: null,
  };
  let status = { ...base, halted: true, haltReasons: ["CONSECUTIVE_ERRORS", `${one}; ${one}; ${one}`.slice(0, 200)], lastError: `${one}; ${one}`.slice(0, 200), lastErrorAt: 1797042146000 };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: null, ethHotWallet: "0x" + "12".repeat(20), vaultFunded: true } }),
      "POST /api/maker/clear-halt": () => ({ status: 200, body: { ok: true } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const buttons = () => root.all((n) => n.tag === "button").map((n) => textOf(n).trim());
  const heroTitle = () => textOf(root.all((n) => /\blp-hero-title\b/.test(n.className || ""))[0]).trim();
  const bannerTexts = () => root.all((n) => String(n.className || "").split(/\s+/).includes("lp-banner")).map((n) => textOf(n));
  const step3 = () => {
    const li = root.all((n) => n.tag === "li" && /\blp-stepper-i\b/.test(n.className || ""))[2];
    return `${String(li.className).replace("lp-stepper-i", "").trim()}:${textOf(li).replace(/\s+/g, "")}`;
  };
  assert.equal(heroTitle(), "Stopped for safety");
  assert.equal(step3(), "halted:!Stopped");
  assert.ok(buttons().includes("Clear the halt…"));
  assert.equal(buttons().some((b) => /Pause new offers|Resume new offers/.test(b)), false, "no Pause or Resume while halted");
  assert.doesNotMatch(textOf(root), /swap-cli failed|1797041783/, "no raw CLI text or unix time outside the folded details");
  assert.equal(bannerTexts().length, 0, "the halt's own line says why: the same lag is not a second banner");
  assert.match(textOf(root), /Halt reasons.*CONSECUTIVE_ERRORS; Parano1d preflight failed \(refusing sync\): tip block header timestamp \d\d:\d\d:\d\d/, "Details: each reason once, times as clock times");
  // Clear the halt: the engine halts again at once (the soak): the green notice is not drawn beside the new halt
  await root.all((n) => n.tag === "button" && textOf(n).trim() === "Clear the halt…")[0].click();
  await page.flush();
  assert.equal(heroTitle(), "Stopped for safety");
  assert.equal(bannerTexts().some((t) => /Halt cleared/.test(t)), false);
  // the engine waits on a lagging node: one title, Pause offered, no duplicate red banner for the same lag
  status = { ...base, waiting: { code: "NODE_LAG", reasons: ["node lags (F5)"] }, nodeLag: { since: Math.floor(Date.now() / 1000) - 7 * 60, reason: one }, lastError: one, lastErrorAt: Date.now() };
  const poll = async () => {
    await page.intervals.find((i) => i.ms === 5000).f();
    await page.flush();
  };
  await poll();
  assert.equal(heroTitle(), "Waiting for the next NOID block");
  assert.equal(step3(), "held:…Waiting", "the stepper says the same as the hero: no green Live tick beside the wait");
  assert.match(textOf(root), /\(for 7 min now\)/);
  assert.match(textOf(root), /If it lasts 30 minutes, the engine stops for safety and tells you\./);
  assert.ok(buttons().includes("Pause new offers"));
  assert.deepEqual(bannerTexts(), ["Halt cleared."], "the click's result shows once it is true; the lag is said by the status line only (no second banner)");
  // P2-1: the Base node lags (the engine says which): the wait names Base, not NOID, and so does Details
  const baseLag = "eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)";
  status = { ...base, liveConfig: { ...base.liveConfig, network: "base-mainnet" }, waiting: { code: "NODE_LAG", reasons: [baseLag] }, nodeLag: { since: Math.floor(Date.now() / 1000) - 3 * 60, reason: baseLag, kind: "evm", chain: "base" } };
  await poll();
  assert.equal(heroTitle(), "Waiting for the next Base block");
  assert.match(textOf(root), /The newest Base block your Base node knows is too old \(for 3 min now\)/);
  assert.doesNotMatch(textOf(root), /NOID block/);
  // the price engine paused on its Ethereum node (no nodeLag kind from the engine): worded from its words and the live network
  status = { ...base, waiting: { code: "PRODUCER_PAUSED", reasons: ["stale Ethereum finalized block timestamp: lag 700s exceeds max 600s"] }, nodeLag: null };
  await poll();
  assert.equal(heroTitle(), "Waiting for the next Ethereum block");
  // live again; another problem the engine reported: one plain sentence with its time, the technical line folded away
  status = { ...base, quoting: true, lastError: "reservation reconcile failed: swap-cli failed: error: vault read refused at 1797042146", lastErrorAt: Date.now() };
  await poll();
  assert.equal(heroTitle(), "Live");
  assert.equal(step3(), "done:✓Live");
  assert.deepEqual(bannerTexts().filter((t) => t !== "Halt cleared.").map((t) => t.split("Technical details")[0].replace(/\(at \d\d:\d\d\)/, "(at HH:MM)").trim()), ["The liquidity vault could not be read. (at HH:MM)"]);
  const tech = root.all((n) => n.tag === "details" && /\blp-tech\b/.test(n.className || ""));
  assert.equal(tech.length, 1, "the technical line is folded away");
  assert.equal(textOf(tech[0].all((n) => n.tag === "summary")[0]).trim(), "Technical details");
  assert.match(textOf(tech[0]), /reservation reconcile failed: swap-cli failed: error: vault read refused at \d\d:\d\d:\d\d|vault read refused at \d\d:\d\d:\d\d/);
  assert.doesNotMatch(textOf(tech[0]), /1797042146/);
});
