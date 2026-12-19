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
  assert.deepEqual(posts[0], ["draft", { draft: { side: "sell-noid", network: "mainnet", assets: ["ETH"], budgetNoid: "250", perSwapCapNoid: "25", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "https://p.example/n.json", vaultWindowDays: 7 } }]);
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
  assert.match(textOf(root), /hot wallet Send NOID here/, "the hot wallet's badge says what to do");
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
  assert.doesNotMatch(textOf(root), /passed a 24 h period boundary/, "expired vault does not show legacy boundary warning");
  await byText("Start a new vault…").click();
  await page.flush();
  assert.deepEqual(posts, [{}]);
  // legacy vault past a 24 h period boundary (not yet expired) renders an amber lp-warn warning
  status = {
    ...status,
    vault: { startHeight: 1000, recoverAt: 21160, tip: 4000, blocksLeft: 17159, expired: false, endsSoon: false, pastPeriodBoundary: true },
  };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  const warnNodes = root.all((n) => n.tag === "p" && (n.className || "").split(" ").includes("lp-warn"));
  assert.ok(
    warnNodes.some((n) => /passed a 24 h period boundary \(1-block reset window on Parano1d\)\. Drain active swaps and start a new single-period vault\./.test(textOf(n))),
    "legacy vault past 24h boundary shows amber lp-warn notice",
  );
});

test("program bar: Offers and Provide Liquidity each have their own grid cell (0.8.0 soak: both were drawn in the 'offers' cell, one over the other)", () => {
  const css = fs.readFileSync(path.join(APP, "operator.css"), "utf8");
  const src = fs.readFileSync(path.join(APP, "program.js"), "utf8");
  const classOf = (id) => {
    const m = src.match(new RegExp(`id:\\s*"${id}",\\s*type:\\s*"button",\\s*class:\\s*"([^"]+)"`));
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

test("already funded vault error maps to 'The liquidity vault is already funded.' instead of 'could not be read'", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const LIVE = "ee".repeat(32);
  const addrs = { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: false };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({
        status: 200,
        body: { draft: null, configHash: null, liveHash: LIVE, armed: true, live: true, engineRunning: true, quoting: false, paused: ["battery"], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "" },
      }),
      "GET /api/maker/addresses": () => ({ status: 200, body: addrs }),
      "POST /api/maker/fund-vault": () => ({
        status: 502,
        body: { ok: false, error: "the vault was not funded: error: vault maker-sepolia-386993 is already funded (balance=20000000 µNOID, slot=Some(609938)) refusing duplicate funding" },
      }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const amt = page.byId("lp-fund-amount");
  amt.value = "20";
  await amt.fire("input");
  const btn = root.all((n) => n.tag === "button" && textOf(n).trim() === "Fund the vault…")[0];
  await btn.click();
  await page.flush();
  const txt = textOf(root);
  assert.match(txt, /The liquidity vault is already funded\./);
  assert.doesNotMatch(txt, /The liquidity vault could not be read\./);
});

test("Active swaps card surfaces funding refusals with amber/red warning and folded technical details", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const LIVE = "ff".repeat(32);
  const status = {
    draft: null,
    configHash: null,
    liveHash: LIVE,
    armed: true,
    live: true,
    engineRunning: true,
    quoting: true,
    paused: [],
    halted: false,
    haltReasons: [],
    activeSwaps: [
      {
        swap_id: "b5a5508a17920000",
        asset: "ETH",
        network: "sepolia",
        phase: "created",
        noid: "5",
        needs_you: true,
        funding_refusal_count: 1,
        funding_last_refusal: "HTLC recovery_recipient (o1lyvz) does not match vault cold recovery_key (o10sf2)",
        funding_retry_after: 1797184809,
      },
      {
        swap_id: "d4c4407a99990000",
        asset: "ETH",
        network: "sepolia",
        phase: "created",
        noid: "3",
        needs_you: false,
        funding_refusal_count: 2,
        funding_last_refusal: "exceeds remaining period budget",
        funding_retry_after: 1797184900,
      },
      {
        swap_id: "a1b2c3d4e5f60000",
        asset: "ETH",
        network: "sepolia",
        phase: "funded",
        noid: "2",
        needs_you: false,
      },
    ],
    needsYou: [{ swap_id: "b5a5508a17920000", reason: "the vault permanently refused this funding", parked: false }],
    budgetNote: "",
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: true } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const boxes = root.all((n) => String(n.className || "").split(/\s+/).includes("lp-swap-refusal"));
  assert.equal(boxes.length, 2, "only the two refused swaps render a refusal box");
  assert.ok(String(boxes[0].className).includes("bad"), "needs_you refusal renders red alert");
  assert.equal(boxes[0].getAttribute("role"), "alert");
  assert.match(textOf(boxes[0]), /Vault refused funding: the swap's refund address does not match the vault's cold recovery address\./);
  const tech0 = boxes[0].all((n) => n.tag === "details" && /\blp-tech\b/.test(n.className || ""));
  assert.equal(tech0.length, 1);
  assert.match(textOf(tech0[0]), /HTLC recovery_recipient \(o1lyvz\) does not match vault cold recovery_key \(o10sf2\)/);

  assert.ok(String(boxes[1].className).includes("warn"), "retrying refusal renders amber warning");
  assert.equal(boxes[1].getAttribute("role"), "status");
  assert.match(textOf(boxes[1]), /Vault refused funding \(2×\): the vault's period budget is used up for now\. Next retry at \d\d:\d\d:\d\d\./);
  const tech1 = boxes[1].all((n) => n.tag === "details" && /\blp-tech\b/.test(n.className || ""));
  assert.equal(tech1.length, 1);
  assert.match(textOf(tech1[0]), /exceeds remaining period budget/);
});

test("Active swaps card renders high-visibility swap cards with plain-English colored phase pills and coin-colored pairs", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const LIVE = "aa".repeat(32);
  const status = {
    draft: null,
    configHash: null,
    liveHash: LIVE,
    armed: true,
    live: true,
    engineRunning: true,
    quoting: true,
    paused: [],
    halted: false,
    haltReasons: [],
    activeSwaps: [
      { swap_id: "111111111111aaaa", asset: "ETH", network: "sepolia", phase: "created", noid: "5", funded: true, needs_you: false },
      { swap_id: "222222222222bbbb", asset: "ETH", network: "sepolia", phase: "created", noid: "4", funded_txid: "0xdeadbeef", funding_refusal_count: 1, needs_you: false },
      { swap_id: "252525252525bebe", asset: "ETH", network: "sepolia", phase: "funded_sent", noid: "6", funded: false, needs_you: false },
      { swap_id: "333333333333cccc", asset: "ETH", network: "sepolia", phase: "created", noid: "3", funded: false, needs_you: false },
      { swap_id: "444444444444dddd", asset: "USDC", network: "mainnet", phase: "bundle_sent", noid: "10", needs_you: false },
      { swap_id: "555555555555eeee", asset: "USDC", network: "mainnet", phase: "funded", noid: "12", needs_you: false },
      { swap_id: "585858585858efef", asset: "ETH", network: "mainnet", phase: "bob_locked", noid: "7", needs_you: false },
      { swap_id: "595959595959f0f0", asset: "ETH", network: "mainnet", phase: "lock_seen", noid: "8", needs_you: false },
      { swap_id: "666666666666ffff", asset: "USDC", network: "mainnet", phase: "lock_final", noid: "15", needs_you: false },
      { swap_id: "6a6a6a6a6a6af1f1", asset: "ETH", network: "mainnet", phase: "reveal_submitted", noid: "9", needs_you: false },
      { swap_id: "7777777777770000", asset: "USDT", network: "mainnet", phase: "revealed", noid: "20", needs_you: false },
      { swap_id: "8888888888881111", asset: "ETH", network: "mainnet", phase: "refund_submitted", noid: "2", needs_you: false },
    ],
    needsYou: [],
    budgetNote: "",
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: true } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const items = root.all((n) => String(n.className || "").split(/\s+/).includes("lp-swap-item"));
  assert.equal(items.length, 12);

  const summary = items.map((item) => {
    const pill = item.querySelector(".lp-swap-phase");
    return {
      text: textOf(pill).trim(),
      cls: String(pill.className || ""),
      title: pill.getAttribute("title"),
      id: textOf(item.querySelector(".lp-swap-id")).trim(),
    };
  });
  assert.deepEqual(summary, [
    { text: "Funding sent · confirming", cls: "lp-swap-phase info", title: "created", id: "111111111111" },
    { text: "Funding sent · confirming", cls: "lp-swap-phase info", title: "created", id: "222222222222" },
    { text: "Funding sent · confirming", cls: "lp-swap-phase info", title: "funded_sent", id: "252525252525" },
    { text: "Starting…", cls: "lp-swap-phase muted", title: "created", id: "333333333333" },
    { text: "Waiting for taker", cls: "lp-swap-phase warn", title: "bundle_sent", id: "444444444444" },
    { text: "NOID locked", cls: "lp-swap-phase ok", title: "funded", id: "555555555555" },
    { text: "ETH locked · waiting for finality", cls: "lp-swap-phase ok", title: "bob_locked", id: "585858585858" },
    { text: "ETH locked · waiting for finality", cls: "lp-swap-phase ok", title: "lock_seen", id: "595959595959" },
    { text: "USDC locked · claiming", cls: "lp-swap-phase ok", title: "lock_final", id: "666666666666" },
    { text: "Claiming ETH", cls: "lp-swap-phase ok", title: "reveal_submitted", id: "6a6a6a6a6a6a" },
    { text: "USDT claimed · finalizing", cls: "lp-swap-phase ok", title: "revealed", id: "777777777777" },
    { text: "Refunding", cls: "lp-swap-phase warn", title: "refund_submitted", id: "888888888888" },
  ]);
  // Coin color tokens on pair and zero refusal box when funded_txid is already set
  assert.ok(items[0].querySelector(".lp-c-noid"), "NOID colored with --noid class");
  assert.ok(items[0].querySelector(".lp-c-eth"), "ETH colored with --eth class");
  assert.ok(items[4].querySelector(".lp-c-usdc"), "USDC colored with --usdc class");
  assert.ok(items[10].querySelector(".lp-c-usdt"), "USDT colored with --usdt class");
  assert.equal(root.all((n) => String(n.className || "").split(/\s+/).includes("lp-swap-refusal")).length, 0, "funded swap never renders refusal box");
});

test("Provide Liquidity: initial open shows loading hero (no false 'Not running'), and 5s poll transitions Step 2 from 'Waiting for deposit' to 'Funded' without disturbing Step 1 inputs", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  let addrs = { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: false };
  const status = {
    draft: null, configHash: null, liveHash: null, armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
  };
  let deferFirstStatus = true;
  let resolveStatus = null;
  let addrCalls = 0;
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => {
        if (deferFirstStatus) {
          deferFirstStatus = false;
          return new Promise((res) => {
            resolveStatus = () => res({ status: 200, body: status });
          });
        }
        return { status: 200, body: status };
      },
      "GET /api/maker/addresses": () => {
        addrCalls += 1;
        return { status: 200, body: addrs };
      },
    }),
  });
  await page.flush();
  const root = page.byId("lp-root");
  // Open while /api/maker/status is in flight: loading hero shows instead of false "Not running"
  page.byId("pg-lp-toggle").click();
  await page.flush();
  assert.match(textOf(root), /Loading liquidity status…/);
  assert.doesNotMatch(textOf(root), /Not running/);

  // Resolve initial status + addresses (fetched in parallel)
  assert.ok(resolveStatus, "initial status request was fired");
  resolveStatus();
  await page.flush();
  assert.equal(addrCalls, 1, "initial addresses fetched in parallel with status");
  assert.match(textOf(root), /Waiting for deposit/);
  assert.ok(page.byId("lp-fund-amount"), "Fund the vault input rendered while unfunded");

  // Type into Step 1 input before the next poll
  const budgetNode = page.byId("lp-budget");
  budgetNode.value = "123";
  await budgetNode.fire("input");

  // Simulate on-chain vault deposit confirming before the next 5s poll
  addrs = { ...addrs, vaultFunded: true };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();

  assert.equal(addrCalls, 2, "poll re-fetched /api/maker/addresses while vaultFunded was false");
  assert.doesNotMatch(textOf(root), /Waiting for deposit/, "Waiting for deposit badge cleared on poll");
  assert.match(textOf(root), /Funded/, "Step 2 transitioned to Funded on poll");
  assert.equal(page.byId("lp-fund-amount"), null, "Fund the vault form removed once funded");
  assert.equal(page.byId("lp-budget"), budgetNode, "Step 1 input DOM node preserved across funding update");
  assert.equal(page.byId("lp-budget").value, "123", "Step 1 typed value preserved");

  // Subsequent polls keep fetching /api/maker/addresses so live balances stay fresh even once funded
  addrs = { ...addrs, vaultBalanceNoid: "42.5" };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.equal(addrCalls, 3, "poll keeps /api/maker/addresses fresh for live balances");
  assert.match(textOf(root), /42\.5\s+NOID/, "live vault balance updates on poll");
});

test("swapPhaseView covers terminal phases cleanly and Needs you routes reasons through plainReason", () => {
  const sandbox = { window: {}, document: { getElementById: () => null }, setInterval, clearInterval };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"), sandbox);
  const P = sandbox.window.NoidLiquidityPanel;
  const view = (w) => ({ ...P._swapPhaseView(w) });
  assert.deepEqual(view({ phase: "done" }), { label: "Complete", tone: "ok" });
  assert.deepEqual(view({ phase: "settled" }), { label: "Complete", tone: "ok" });
  assert.deepEqual(view({ phase: "refunded" }), { label: "Refunded", tone: "muted" });
  assert.deepEqual(view({ phase: "aborted" }), { label: "Stopped", tone: "muted" });
  assert.deepEqual(view({ phase: "lost" }), { label: "Needs attention", tone: "bad" });
  assert.deepEqual(view({ phase: "custom_waiting_step" }), { label: "Custom waiting step", tone: "muted" });
  assert.deepEqual(view({ phase: "bob_locked", asset: "ETH" }), { label: "ETH locked · waiting for finality", tone: "ok" });
  assert.deepEqual(view({ phase: "revealed", asset: "ETH" }), { label: "ETH claimed · finalizing", tone: "ok" });
  assert.deepEqual(view({ phase: "reveal_submitted", asset: "ETH" }), { label: "Claiming ETH", tone: "ok" });
  assert.equal(P._plainReason("parked"), "this swap is parked and needs your review");
  assert.equal(P._plainReason("the vault permanently refused this funding"), "the liquidity vault permanently refused funding for this swap");
});

test("Vault duration selector: 1/3/7 days posts vaultWindowDays, disables with hint when an active vault exists, and shows in collapsed offer summary", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const HASH = "e5".repeat(32);
  let status = {
    scope: { chain: "Ethereum L1", side: "sell-noid", assets: ["ETH", "USDC", "USDT"] },
    draft: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "", vaultWindowDays: 3 },
    configHash: null, checkErrors: [], armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], draining: false, unsafeNotice: false,
    lastError: null, recoveryOnly: false, editedWhileLive: false, budgetNote: "", vault: null,
  };
  const posts = [];
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "a".repeat(58), ethHotWallet: "0x" + "12".repeat(20) } }),
      "POST /api/maker/draft": (_u, body) => {
        posts.push(body);
        status = { ...status, configHash: HASH, draft: body.draft };
        return { status: 200, body: { ok: true, hash: HASH } };
      },
      "POST /api/maker/live": () => {
        status = { ...status, armed: true, live: true, engineRunning: true, quoting: true, liveConfig: { ...status.draft } };
        return { status: 200, body: { ok: true, live: true } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const durGroup = page.byId("lp-vault-duration");
  assert.ok(durGroup, "vault duration pill group renders");
  const durBtns = () => durGroup.all((n) => n.tag === "button");
  assert.deepEqual(durBtns().map((b) => textOf(b).trim()), ["1 day", "3 days", "7 days"]);
  assert.equal(durBtns()[1].getAttribute("aria-pressed"), "true", "loaded 3 days from draft");
  assert.match(textOf(root), /Unsold NOID stays in the vault until it ends, then can only be swept back to your cold recovery address\./);

  // Switch to 1 day and check settings
  await durBtns()[0].click();
  assert.equal(durBtns()[0].getAttribute("aria-pressed"), "true");
  await root.all((n) => n.tag === "button" && textOf(n).trim() === "Check settings")[0].click();
  await page.flush();
  assert.equal(posts[0].draft.vaultWindowDays, 1);

  // Go live -> collapsed summary displays Duration 1 day
  await root.all((n) => n.tag === "button" && textOf(n).trim() === "Go live…")[0].click();
  await page.flush();
  assert.match(textOf(root), /Duration 1 day/);

  // Active non-expired vault disables duration pills with hint when editing
  status = { ...status, vault: { startHeight: 1000, recoverAt: 3880, tip: 1500, blocksLeft: 2380, expired: false, endsSoon: false, windowDays: 1 } };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  await root.all((n) => n.tag === "button" && textOf(n).trim() === "Edit the offer")[0].click();
  await page.flush();
  const lockedBtns = page.byId("lp-vault-duration").all((n) => n.tag === "button");
  assert.ok(lockedBtns.every((b) => b.disabled === true), "duration pills disabled while active vault exists");
  assert.match(textOf(root), /Retire the current vault to change duration\./);
});

test("Retired vaults card renders between flow and Details, shows locked/unlocked/closed states, and calls reveal-retired-vault", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const reveals = [];
  let retired = {
    vaults: [
      {
        filename: "vault-2026-12-01.json",
        vaultId: "maker-mainnet-1001",
        currentRoot: "o1" + "a".repeat(58),
        recoveryAddress: "o1" + "c".repeat(58),
        startHeight: 1000,
        recoverAt: 6760,
        periodBlocks: 5760,
        blocksLeft: 2880,
        unlocked: false,
        closed: false,
        hasPendingTx: false,
        liveBalanceMicro: 15000000,
        liveBalanceNoid: "15",
        cachedBalanceMicro: 15000000,
        cachedBalanceNoid: "15",
      },
      {
        filename: "vault-2026-11-20.json",
        vaultId: "maker-mainnet-0999",
        currentRoot: "o1" + "b".repeat(58),
        recoveryAddress: "o1" + "d".repeat(58),
        startHeight: 500,
        recoverAt: 3380,
        periodBlocks: 2880,
        blocksLeft: 0,
        unlocked: true,
        closed: false,
        hasPendingTx: true,
        liveBalanceMicro: null,
        liveBalanceNoid: null,
        cachedBalanceMicro: 8500000,
        cachedBalanceNoid: "8.5",
      },
      {
        filename: "vault-2026-11-01.json",
        vaultId: "maker-mainnet-0900",
        currentRoot: "o1" + "e".repeat(58),
        recoveryAddress: "o1" + "f".repeat(58),
        startHeight: 100,
        recoverAt: 2980,
        periodBlocks: 2880,
        blocksLeft: 0,
        unlocked: true,
        closed: true,
        hasPendingTx: false,
        liveBalanceMicro: 0,
        liveBalanceNoid: "0",
        cachedBalanceMicro: 0,
        cachedBalanceNoid: "0",
      },
    ],
  };
  const status = {
    draft: null, configHash: null, liveHash: null, armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20) } }),
      "GET /api/maker/retired-vaults": () => ({ status: 200, body: retired }),
      "POST /api/maker/reveal-retired-vault": (_u, body) => {
        reveals.push(body);
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const card = root.querySelector(".lp-retired-card");
  assert.ok(card, "retired vaults card renders when retired vaults exist");
  const txt = textOf(card);
  assert.match(txt, /Retired vaults \(3\)/);
  assert.match(txt, /maker-mainnet-1001/);
  assert.match(txt, /15\s+NOID/);
  assert.match(txt, /Locked · ~1 day \(block 6760\)/);
  assert.match(txt, /maker-mainnet-0999/);
  assert.match(txt, /8\.5\s+NOID/);
  assert.match(txt, /Unlocked · ready to recover/);
  assert.match(txt, /Recovery tx pending/);
  assert.match(txt, /Closed · 0 NOID/);
  assert.match(txt, /Recovered \/ closed/);
  assert.match(txt, /How to recover with cold wallet/);
  assert.match(txt, /swap-cli mm-vault recover --vault "<retired-folder>\/vault-2026-12-01\.json" --recovery-wallet "<cold\.wallet>" --noid-rpc <url> --noid-rpc-2 <url> --transport curl/);
  assert.doesNotMatch(txt, /\/Users\/|AppData|C:\\/, "no local OS paths in recovery guidance");

  // Typing in Step 1 is preserved when retired vaults update on a poll
  const budgetNode = page.byId("lp-budget");
  budgetNode.value = "77";
  await budgetNode.fire("input");
  retired = { vaults: retired.vaults.slice(0, 1) };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.equal(page.byId("lp-budget"), budgetNode);
  assert.equal(page.byId("lp-budget").value, "77");
  assert.match(textOf(root.querySelector(".lp-retired-card")), /Retired vaults \(1\)/);

  // Clicking Show file posts reveal-retired-vault with filename and displays notice
  const showBtn = root.querySelector(".lp-retired-card").all((n) => n.tag === "button" && textOf(n).trim() === "Show file")[0];
  await showBtn.click();
  await page.flush();
  assert.deepEqual(reveals, [{ filename: "vault-2026-12-01.json" }]);
  assert.match(textOf(root), /Opened file location for vault-2026-12-01\.json\./);
});

test("Add funds two-tier overhaul: live balances, deduplicated Copy buttons, confirming states, and focused #lp-fund-amount guard", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  let addrs = {
    hotWallet: "o1" + "q".repeat(58),
    ethHotWallet: "0x" + "12".repeat(20),
    vaultRoot: "o1" + "r".repeat(58),
    vaultFunded: false,
    hotWalletBalanceNoid: "125",
    ethHotBalanceEth: "0.042",
    vaultBalanceNoid: "0",
    vaultFundPending: false,
    vaultFundSeen: false,
    vaultFundTxid: null,
    vaultFundAmountNoid: null,
  };
  const status = {
    draft: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: "o1" + "z".repeat(58), priceUrl: "", vaultWindowDays: 7 },
    configHash: null, liveHash: null, armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: addrs }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const sendTier = root.querySelector(".lp-tier-send");
  const managedTier = root.querySelector(".lp-tier-managed");
  assert.ok(sendTier && managedTier, "both tiers render");
  assert.match(textOf(sendTier), /Send funds here/);
  assert.match(textOf(sendTier), /Send NOID here/);
  assert.match(textOf(sendTier), /125\s+NOID/);
  assert.match(textOf(sendTier), /Send ETH for gas/);
  assert.match(textOf(sendTier), /0\.042\s+ETH/);
  assert.match(textOf(managedTier), /Managed by vault — do not send directly/);
  assert.match(textOf(managedTier), /Waiting for deposit/);
  assert.match(textOf(managedTier), /Do not send NOID directly to this address/);
  assert.match(textOf(managedTier), /Recovery only/);
  assert.match(textOf(managedTier), /Unsold NOID sweeps here after the vault ends — do not send funds here\./);

  // Deduplicated Copy buttons: every address row button shows "Copy", never a truncated address
  const copyBtns = root.querySelector(".lp-funding-slot").all((n) => n.tag === "button" && /\bcopy-txt\b/.test(n.className || ""));
  assert.equal(copyBtns.length, 4, "4 address rows each have a clean Copy button");
  for (const b of copyBtns) {
    assert.equal(textOf(b).trim(), "Copy", "copy button text is 'Copy', not a duplicate truncated address");
  }

  // Focused #lp-fund-amount input is NOT clobbered even when a live balance changes on poll
  const amt = page.byId("lp-fund-amount");
  amt.focus();
  amt.value = "55";
  await amt.fire("input");
  addrs = { ...addrs, hotWalletBalanceNoid: "130" };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.equal(page.byId("lp-fund-amount"), amt, "focused #lp-fund-amount node is not clobbered on balance tick");
  assert.equal(page.byId("lp-fund-amount").value, "55");

  // After blur, next poll updates Step 2 with new balance + Deposit sent · confirming strip
  page.document.activeElement = null;
  addrs = { ...addrs, vaultFundPending: true, vaultFundTxid: "ab".repeat(32), vaultFundAmountNoid: "55" };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.match(textOf(root), /130\s+NOID/);
  assert.match(textOf(root), /Deposit sent · confirming/);
  assert.match(textOf(root), /Vault deposit sent — waiting for Parano1d confirmation\./);
  assert.equal(page.byId("lp-fund-amount"), null, "fund input hidden while deposit is in flight");

  // Transition to Deposit seen · confirming
  addrs = { ...addrs, vaultFundSeen: true };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.match(textOf(root), /Deposit seen · confirming/);
  assert.match(textOf(root), /Vault deposit seen on Parano1d — waiting for confirmation\./);
});

test("Top-card legacy pastPeriodBoundary and expired vault banners render outside Details with conditional Start a new vault button", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  let status = {
    draft: null, configHash: null, liveHash: null, armed: true, live: true, engineRunning: true, quoting: true,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
    vault: { startHeight: 1000, recoverAt: 21160, tip: 4000, blocksLeft: 17160, expired: false, endsSoon: false, pastPeriodBoundary: true },
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: true } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const liveRegion = root.querySelector(".lp-live");
  assert.match(textOf(liveRegion), /passed a 24 h period boundary \(1-block reset window on Parano1d\)/, "legacy boundary warning is prominent at top outside Details");
  assert.equal(liveRegion.all((n) => n.tag === "button" && textOf(n).trim() === "Start a new vault…").length, 0, "no Start a new vault button while engine runs");

  // Once drained/stopped, inline Start a new vault button appears right in the top banner
  status = { ...status, live: false, engineRunning: false };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  assert.equal(liveRegion.all((n) => n.tag === "button" && textOf(n).trim() === "Start a new vault…").length, 1, "inline Start a new vault button in top warning banner");

  // Expired vault shows prominent bad banner at top with inline button
  status = { ...status, vault: { ...status.vault, expired: true, blocksLeft: 0 } };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  const badBanner = liveRegion.querySelector(".lp-banner.bad");
  assert.ok(badBanner, "expired vault shows prominent red alert banner at top");
  assert.match(textOf(badBanner), /Your vault reached its recovery height — it no longer pays takers\./);
  assert.equal(badBanner.all((n) => n.tag === "button" && textOf(n).trim() === "Start a new vault…").length, 1);
});

test("Transient poll blips never wipe the live panel: 1-2 failures stay quiet, 3+ show non-destructive reconnecting banner, recovery clears it", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  let mode = "ok";
  const status = {
    draft: null, configHash: null, liveHash: null, armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => {
        if (mode === "err") return { status: 503, body: { error: "engine busy" } };
        if (mode === "404") return { status: 404, body: { error: "not found" } };
        return { status: 200, body: status };
      },
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20) } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const budgetNode = page.byId("lp-budget");
  budgetNode.value = "99";
  await budgetNode.fire("input");
  const poll = async () => {
    await page.intervals.find((i) => i.ms === 5000).f();
    await page.flush();
  };

  // Failures 1 & 2: zero screen-wiping, zero banner, Step 1 input intact
  mode = "err";
  await poll();
  await poll();
  assert.equal(page.byId("lp-budget"), budgetNode, "UI and Step 1 input survive 2 poll failures");
  assert.equal(page.byId("lp-budget").value, "99");
  assert.doesNotMatch(textOf(root), /Reconnecting to local maker engine/);
  assert.doesNotMatch(textOf(root), /engine busy/);

  // Failure 3: calm non-destructive reconnecting banner appears, panel & input still intact
  await poll();
  assert.equal(page.byId("lp-budget"), budgetNode, "UI and Step 1 input stay intact on 3rd failure");
  assert.match(textOf(root), /Reconnecting to local maker engine…/);

  // Recovery: reconnecting banner disappears cleanly
  mode = "ok";
  await poll();
  assert.doesNotMatch(textOf(root), /Reconnecting to local maker engine…/);
  assert.equal(page.byId("lp-budget"), budgetNode);

  // Explicit 404 still marks unavailable
  mode = "404";
  await poll();
  assert.match(textOf(root), /available in the No1d Swap desktop program only/);
});

test("M12, M13 & I4: halted overrides recoveryOnly, live hero revokes on 3+/6+ poll failures, 401/403 surfaces immediately, 3 address failures clear stale balances, and expired vault stays duration-locked", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  let statusMode = "ok";
  let addrMode = "ok";
  let status = {
    draft: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "", vaultWindowDays: 3 },
    liveConfig: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, vaultWindowDays: 3 },
    configHash: "a1".repeat(32), liveHash: "a1".repeat(32), armed: true, live: true, engineRunning: true, quoting: true,
    paused: [], halted: true, haltReasons: ["price jump"], activeSwaps: [], needsYou: [], budgetNote: "",
    recoveryOnly: true,
    vault: { startHeight: 1000, recoverAt: 3880, tip: 4000, blocksLeft: 0, expired: true, endsSoon: false, windowDays: 3 },
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => {
        if (statusMode === "503") return { status: 503, body: { error: "engine busy" } };
        if (statusMode === "401") return { status: 401, body: { error: "invalid token" } };
        return { status: 200, body: status };
      },
      "GET /api/maker/addresses": () => {
        if (addrMode === "err") return { status: 503, body: { error: "node timeout" } };
        return { status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: true, hotWalletBalanceNoid: "125", ethHotBalanceEth: "0.05", vaultBalanceNoid: "80" } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const hero = () => root.querySelector(".lp-hero");
  const heroTitle = () => textOf(root.querySelector(".lp-hero-title")).trim();
  const poll = async () => {
    await page.intervals.find((i) => i.ms === 5000).f();
    await page.flush();
  };

  // M13: halted + recoveryOnly ALWAYS shows red "Stopped for safety", never amber "Finishing active swaps"
  assert.ok(hero().className.includes("bad"), "halted + recoveryOnly renders bad hero");
  assert.equal(heroTitle(), "Stopped for safety");
  assert.match(textOf(hero()), /The NOID price moved too fast/);

  // I4: expired vault keeps duration selector locked until retired
  await root.all((n) => n.tag === "button" && textOf(n).trim() === "Edit the offer")[0].click();
  await page.flush();
  const durBtns = page.byId("lp-vault-duration").all((n) => n.tag === "button");
  assert.ok(durBtns.every((b) => b.disabled === true), "expired vault keeps duration pills disabled");
  assert.match(textOf(root), /Retire the current vault to change duration\./);

  // M12 (addresses): 3 consecutive /api/maker/addresses failures clear stale numeric balances and warn
  assert.match(textOf(root.querySelector(".lp-funding-slot")), /125\s+NOID/);
  addrMode = "err";
  await poll();
  await poll();
  assert.match(textOf(root.querySelector(".lp-funding-slot")), /125\s+NOID/, "1-2 blips tolerate transiently");
  await poll();
  assert.doesNotMatch(textOf(root.querySelector(".lp-funding-slot")), /125\s+NOID/, "3rd address failure clears frozen numeric balance");
  assert.match(textOf(root.querySelector(".lp-funding-slot")), /Balances could not be refreshed/);
  addrMode = "ok";

  // M12 (hero revocation & escalation): switch to clean Live, then hit 3..5 failures -> amber "Connection interrupted", 6+ -> red "Lost connection to maker engine"
  status = { ...status, halted: false, haltReasons: [], recoveryOnly: false };
  await poll();
  assert.ok(hero().className.includes("ok"));
  assert.equal(heroTitle(), "Live");

  statusMode = "503";
  for (let i = 0; i < 3; i++) await poll();
  assert.ok(hero().className.includes("warn"), "3 poll failures revoke green Live hero to warn");
  assert.equal(heroTitle(), "Connection interrupted");
  for (let i = 0; i < 3; i++) await poll();
  assert.ok(hero().className.includes("bad"), "6 poll failures escalate hero to bad");
  assert.equal(heroTitle(), "Lost connection to maker engine");

  // M12 (401/403 immediate unavailable)
  statusMode = "401";
  await poll();
  assert.match(textOf(root), /invalid token/);
});

test("H4 & M12 re-audit: INSUFFICIENT_CLAIM_GAS downgrades green Live hero to amber warn + banner, HTTP 500 surfaces immediately, and 3+ retired-vaults failures warn non-destructively", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");

  // 1. plainReason rule for INSUFFICIENT_CLAIM_GAS / insufficient gas
  const sandbox = { window: {}, document: { getElementById: () => null }, setInterval, clearInterval };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"), sandbox);
  const P = sandbox.window.NoidLiquidityPanel;
  assert.equal(
    P._plainReason("INSUFFICIENT_CLAIM_GAS"),
    "Not enough ETH in your fee wallet to cover claim gas — top up your ETH fee address.",
  );
  assert.equal(
    P._plainReason("declining sell-noid take: insufficient ETH claim-gas reserve (balance 100 wei < required 500 wei)"),
    "Not enough ETH in your fee wallet to cover claim gas — top up your ETH fee address.",
  );
  assert.equal(
    P._errorView("INSUFFICIENT_CLAIM_GAS: top up").text,
    "Not enough ETH in your fee wallet to cover claim gas — top up your ETH fee address.",
    "errorView avoids double trailing periods",
  );

  // 2. Hero downgrade + warning banner + retired-vaults stale warning + immediate HTTP 500
  let statusMode = "ok";
  let retiredMode = "ok";
  let status = {
    draft: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: "b".repeat(64), priceUrl: "", vaultWindowDays: 7 },
    liveConfig: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, vaultWindowDays: 7 },
    configHash: "a1".repeat(32),
    liveHash: "a1".repeat(32),
    armed: true,
    live: true,
    engineRunning: true,
    quoting: true,
    paused: [],
    halted: false,
    haltReasons: [],
    activeSwaps: [],
    needsYou: [],
    lastError: "declining sell-noid take: insufficient ETH claim-gas reserve",
    lastErrorCode: "INSUFFICIENT_CLAIM_GAS",
    lastErrorAt: Date.now(),
    budgetNote: "",
  };
  const retiredOk = {
    vaults: [
      {
        filename: "vault-old.json",
        vaultId: "maker-mainnet-0001",
        recoveryAddress: "o1" + "c".repeat(58),
        recoverAt: 5000,
        blocksLeft: 100,
        unlocked: false,
        closed: false,
        hasPendingTx: false,
        liveBalanceNoid: "12.5",
        cachedBalanceNoid: "12.5",
      },
    ],
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => {
        if (statusMode === "500") return { status: 500, body: { error: "the program could not answer this request" } };
        return { status: 200, body: status };
      },
      "GET /api/maker/addresses": () => ({
        status: 200,
        body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultRoot: "o1" + "r".repeat(58), vaultFunded: true, hotWalletBalanceNoid: "125", ethHotBalanceEth: "0.0001", vaultBalanceNoid: "80" },
      }),
      "GET /api/maker/retired-vaults": () => {
        if (retiredMode === "err") return { status: 503, body: { error: "rpc down" } };
        return { status: 200, body: retiredOk };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const root = page.byId("lp-root");
  const hero = () => root.querySelector(".lp-hero");
  const heroTitle = () => textOf(root.querySelector(".lp-hero-title")).trim();
  const poll = async () => {
    await page.intervals.find((i) => i.ms === 5000).f();
    await page.flush();
  };

  // H4: live + quoting + INSUFFICIENT_CLAIM_GAS -> amber warn hero "Low ETH gas" (NOT green "Live") + warn banner below hero
  assert.ok(hero().className.includes("warn"), "INSUFFICIENT_CLAIM_GAS downgrades green Live hero to amber warn");
  assert.equal(heroTitle(), "Low ETH gas");
  assert.match(textOf(hero()), /Top up your ETH fee address so new swaps can be accepted\./);
  const liveWrap = root.querySelector(".lp-live");
  const warnBanner = liveWrap.querySelector(".lp-banner.warn");
  assert.ok(warnBanner, "plain-English low-gas warn banner shown below hero");
  assert.match(textOf(warnBanner), /Not enough ETH in your fee wallet to cover claim gas — top up your ETH fee address\./);

  // Clearing low-gas error restores green Live hero
  status = { ...status, lastError: null, lastErrorCode: null, lastErrorAt: null };
  await poll();
  assert.ok(hero().className.includes("ok"), "clearing low-gas error restores green Live hero");
  assert.equal(heroTitle(), "Live");

  // M12: 3 consecutive /api/maker/retired-vaults errors show calm non-destructive stale warning inside retiredVaultsCard()
  retiredMode = "err";
  await poll();
  await poll();
  assert.doesNotMatch(textOf(root.querySelector(".lp-retired-slot")), /may be stale/, "1-2 blips tolerated");
  await poll();
  assert.match(textOf(root.querySelector(".lp-retired-slot")), /Retired vault balances could not be refreshed — displayed balances may be stale\./);
  assert.match(textOf(root.querySelector(".lp-retired-slot")), /maker-mainnet-0001/, "retired vault list preserved non-destructively");
  retiredMode = "ok";
  await poll();
  assert.doesNotMatch(textOf(root.querySelector(".lp-retired-slot")), /may be stale/, "stale warning clears on recovery");

  // M12: /api/maker/status HTTP 500 surfaces IMMEDIATELY as ui.unavailable on first failure (never waited out for 3 polls)
  statusMode = "500";
  await poll();
  assert.match(textOf(root), /the program could not answer this request/, "HTTP 500 surfaces immediately on first miss");

  // Final RC H4 polish: COLD_RECOVERY_REQUIRED plainReason, no double '..' in needsYou, and Step 3 "Go live" is NOT done while halted
  assert.equal(
    P._plainReason("COLD_RECOVERY_REQUIRED"),
    "A swap needs manual cold-wallet recovery — see Details and mark handled once complete.",
  );
  statusMode = "ok";
  status = {
    ...status,
    live: true,
    halted: true,
    haltReasons: ["COLD_RECOVERY_REQUIRED"],
    needsYou: [
      { swap_id: "aa".repeat(16), reason: "COLD_RECOVERY_REQUIRED", parked: true },
      { swap_id: "bb".repeat(16), reason: "INSUFFICIENT_CLAIM_GAS", parked: false },
    ],
    lastError: null,
    lastErrorCode: null,
  };
  await poll();
  const needsItems = root.all((n) => n.tag === "li" && /manual cold-wallet recovery|cover claim gas/.test(textOf(n)));
  assert.equal(needsItems.length, 2, "both needsYou entries rendered");
  for (const li of needsItems) {
    assert.doesNotMatch(textOf(li), /\.\./, "needsYou must never render double periods '..'");
  }
  const step3Card = root.all((n) => n.className && n.className.includes("lp-step") && /Go live/.test(textOf(n)))[0];
  assert.ok(step3Card, "Step 3 Go live card exists");
  assert.equal(step3Card.className.split(/\s+/).includes("done"), false, "Step 3 Go live must NOT be marked done when halted");
});

test("M1 UI: cold recovery tip, matched local wallet pill, Use recovery key button, and plain-English retired vault copy", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const recoverPosts = [];
  const retired = {
    vaults: [
      {
        filename: "vault-matched.json",
        vaultId: "maker-mainnet-2001",
        currentRoot: "o1" + "a".repeat(58),
        recoveryAddress: "o1" + "c".repeat(58),
        recoverAt: 3000,
        blocksLeft: 0,
        unlocked: true,
        closed: false,
        hasPendingTx: false,
        liveBalanceNoid: "25",
        cachedBalanceNoid: "25",
        hasMatchedLocalWallet: true,
        matchedWalletKind: "noid-key",
      },
    ],
  };
  const status = {
    draft: null, configHash: null, liveHash: null, armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
  };
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20) } }),
      "GET /api/maker/retired-vaults": () => ({ status: 200, body: retired }),
      "POST /api/maker/recover-retired-vault": (_u, body) => {
        recoverPosts.push(body);
        return { status: 200, body: { ok: true, txid: "f".repeat(64), sweptNoid: "25" } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();

  const root = page.byId("lp-root");
  assert.match(
    textOf(root),
    /Tip: use an address from your official Parano1d wallet on this computer for 1-click recovery when the vault expires, or a separate wallet for cold storage\./,
  );
  const card = root.querySelector(".lp-retired-card");
  assert.ok(card);
  const txt = textOf(card);
  assert.match(txt, /Old vaults stay listed here until their remaining NOID returns to your cold wallet\./);
  assert.match(txt, /Local wallet matched/);

  const recoverBtn = card.all((n) => n.tag === "button" && textOf(n).trim() === "Recover 25 NOID…")[0];
  const keyBtn = card.all((n) => n.tag === "button" && textOf(n).trim() === "Use recovery key…")[0];
  assert.ok(recoverBtn && keyBtn, "both primary recover button and secondary Use recovery key button render");

  await recoverBtn.click();
  await page.flush();
  await keyBtn.click();
  await page.flush();
  assert.deepEqual(recoverPosts, [{ filename: "vault-matched.json" }, { filename: "vault-matched.json", mode: "cold-key" }]);
});

test("M2-LP: Step 2 renders inline CSP-safe SVG QR cards only on Send funds here addresses, never on vaultRoot or coldRecoveryAddress", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const qrSrc = fs.readFileSync(path.join(APP, "lib", "qr.js"), "utf8");
  const HOT_NOID = "o1" + "q".repeat(58);
  const HOT_ETH = "0x" + "12".repeat(20);
  const VAULT_ROOT = "o1" + "r".repeat(58);
  const COLD_REC = "o1" + "z".repeat(58);
  const status = {
    draft: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: COLD_REC, priceUrl: "", vaultWindowDays: 7 },
    configHash: null, liveHash: null, armed: false, live: false, engineRunning: false, quoting: false,
    paused: [], halted: false, haltReasons: [], activeSwaps: [], needsYou: [], budgetNote: "",
  };
  let addrs = { hotWallet: HOT_NOID, ethHotWallet: HOT_ETH, vaultRoot: VAULT_ROOT, vaultFunded: false };
  const page = await loadPage({
    patch(ctx) {
      vm.runInContext(qrSrc, ctx, { filename: "lib/qr.js" });
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: addrs }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();

  const root = page.byId("lp-root");
  const sendTier = root.querySelector(".lp-tier-send");
  const managedTier = root.querySelector(".lp-tier-managed");
  const hasClass = (n, cls) => String(n.className || "").split(/\s+/).includes(cls);
  const sendQrs = sendTier.all((n) => hasClass(n, "deposit-qr"));
  const managedQrs = managedTier.all((n) => hasClass(n, "deposit-qr"));
  assert.equal(sendQrs.length, 2, "Send funds here renders 2 SVG QR cards (NOID + ETH)");
  assert.equal(managedQrs.length, 0, "Managed by vault (vaultRoot + coldRecoveryAddress) MUST never render QRs");
  assert.equal(sendQrs[0].getAttribute("data-qr-addr"), HOT_NOID);
  assert.equal(sendQrs[1].getAttribute("data-qr-addr"), HOT_ETH);
  for (const qr of sendQrs) {
    const svg = qr.querySelector("svg.qr-svg");
    assert.ok(svg, "inline SVG QR rendered");
    assert.equal(svg.getAttribute("style"), null, "zero inline styles on SVG QR");
    assert.match(textOf(qr), /QR encodes address only — enter exact amount in your wallet/);
  }

  // Empty hotWallet omits its QR cleanly
  addrs = { hotWallet: null, ethHotWallet: HOT_ETH, vaultRoot: VAULT_ROOT, vaultFunded: false };
  await page.intervals.find((i) => i.ms === 5000).f();
  await page.flush();
  const sendQrsAfter = root.querySelector(".lp-tier-send").all((n) => hasClass(n, "deposit-qr"));
  assert.equal(sendQrsAfter.length, 1);
  assert.equal(sendQrsAfter[0].getAttribute("data-qr-addr"), HOT_ETH);
});

test("M3-LP: NoidErrorTranslate surfaces calm plain-English guidance + auto-retry + fail-closed alerts across hero, banners, activeSwaps, and retired recovery", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const etSrc = fs.readFileSync(path.join(APP, "lib", "errortranslate.js"), "utf8");
  const LIVE = "ab".repeat(32);
  let status = {
    draft: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, coldRecoveryAddress: "o1" + "z".repeat(58), priceUrl: "", vaultWindowDays: 7 },
    liveConfig: { network: "mainnet", assets: ["ETH"], budgetNoid: "100", perSwapCapNoid: "10", spreadBps: 75, vaultWindowDays: 7 },
    configHash: LIVE, liveHash: LIVE, armed: true, live: true, engineRunning: true, quoting: false,
    paused: [], halted: true, haltReasons: ["curl: (28) Operation timed out after 10000 ms"],
    lastError: "MAY_HAVE_SENT: transaction timed out here and may still settle",
    lastErrorAt: Date.now(),
    activeSwaps: [
      {
        swap_id: "1122334455667788",
        asset: "ETH",
        network: "sepolia",
        phase: "created",
        noid: "5",
        needs_you: false,
        funding_refusal_count: 1,
        funding_last_refusal: "FUNDING_REFUSED",
      },
    ],
    needsYou: [],
    budgetNote: "",
  };
  const retired = {
    vaults: [
      {
        filename: "vault-err.json",
        vaultId: "maker-mainnet-5000",
        recoveryAddress: "o1" + "c".repeat(58),
        recoverAt: 3000,
        blocksLeft: 0,
        unlocked: true,
        closed: false,
        hasPendingTx: false,
        liveBalanceNoid: "10",
        cachedBalanceNoid: "10",
      },
    ],
  };
  const page = await loadPage({
    patch(ctx) {
      vm.runInContext(etSrc, ctx, { filename: "lib/errortranslate.js" });
    },
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: status }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultFunded: true } }),
      "GET /api/maker/retired-vaults": () => ({ status: 200, body: retired }),
      "POST /api/maker/recover-retired-vault": () => ({ status: 502, body: { error: "recovery failed: curl: (7) Failed to connect to node" } }),
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();

  const root = page.byId("lp-root");
  // Halted engine hero translates raw curl timeout cleanly, NEVER claims "Retrying automatically",
  // ALWAYS preserves "Your offers were withdrawn", and keeps raw curl in .lp-hero-tech
  const hero = root.querySelector(".lp-hero");
  assert.match(textOf(hero), /Could not reach a blockchain node just now\./);
  assert.match(textOf(hero), /Your offers were withdrawn/);
  assert.doesNotMatch(textOf(hero), /retrying automatically/i);
  assert.match(textOf(hero.querySelector(".lp-hero-tech")), /curl: \(28\) Operation timed out/);

  // Banners translated fail-closed MAY_HAVE_SENT as red alert banner (no auto-retry) with raw error in .lp-tech
  const badBanner = root.querySelector(".lp-live").querySelector(".lp-banner.bad");
  assert.ok(badBanner, "MAY_HAVE_SENT renders fail-closed bad alert banner");
  assert.match(textOf(badBanner), /Do not send this step again until you verify the transaction on chain in Details\./);
  assert.match(textOf(badBanner.querySelector(".lp-tech")), /MAY_HAVE_SENT/);

  // Active swaps refusal translated raw FUNDING_REFUSED while keeping raw code in .lp-tech
  const refBox = root.querySelector(".lp-swap-refusal");
  assert.match(textOf(refBox), /Funding check refused — nothing was sent/);
  assert.match(textOf(refBox.querySelector(".lp-tech")), /FUNDING_REFUSED/);

  // One-shot retired vault recovery translates curl error cleanly, NEVER claims "Retrying automatically",
  // and keeps raw error in .lp-tech
  const recBtn = root.querySelector(".lp-retired-card").all((n) => n.tag === "button" && textOf(n).trim() === "Recover 10 NOID…")[0];
  await recBtn.click();
  await page.flush();
  const recCard = root.querySelector(".lp-retired-card");
  const recBanner = recCard.querySelector(".lp-banner.bad");
  assert.ok(recBanner);
  assert.match(textOf(recBanner), /Could not reach a blockchain node just now\./);
  assert.doesNotMatch(textOf(recBanner), /retrying automatically/i);
  assert.match(textOf(recBanner.querySelector(".lp-tech")), /curl: \(7\) Failed to connect/);

  // Details also preserves full lastError
  const detailsBox = root.querySelector(".lp-details");
  assert.match(textOf(detailsBox), /Last error.*MAY_HAVE_SENT/);
});

test("audit M1: retired vault with hasPendingTx shows Retry pending recovery button wired to mode='retry-pending'", async () => {
  const { loadPage: loadLpPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const posted = [];
  const page = await loadLpPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: { live: false, halted: false, haltReasons: [] } }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultFunded: false } }),
      "GET /api/maker/retired-vaults": () => ({
        status: 200,
        body: {
          vaults: [
            {
              filename: "pending-vault.json",
              vaultId: "v-pending",
              recoveryAddress: "o1" + "r".repeat(58),
              recoverAt: 100,
              unlocked: true,
              closed: false,
              hasPendingTx: true,
              liveBalanceNoid: "10",
            },
          ],
        },
      }),
      "POST /api/maker/recover-retired-vault": (_url, body) => {
        posted.push(body);
        return { status: 200, body: { ok: true, txid: "ff".repeat(32), sweptNoid: "10" } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();
  const card = page.byId("lp-root").querySelector(".lp-retired-card");
  const retryBtn = card.all((n) => n.tag === "button" && textOf(n).trim() === "Retry pending recovery")[0];
  assert.ok(retryBtn, "hasPendingTx retired vault must render Retry pending recovery button");
  await retryBtn.click();
  await page.flush();
  assert.deepEqual(posted, [{ filename: "pending-vault.json", mode: "retry-pending" }]);
});

test("v0.8.2 P1-6 (A-H1): retired vault Sync status button, Swept · 0 NOID pill, and Archive cleanup button", async () => {
  const { loadPage: loadLpPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const syncPosts = [];
  const archivePosts = [];
  let vaults = [
    {
      filename: "pending-vault.json",
      vaultId: "v-pending-sync",
      recoveryAddress: "o1" + "r".repeat(58),
      recoverAt: 100,
      unlocked: true,
      closed: false,
      hasPendingTx: true,
      liveBalanceNoid: "10",
    },
    {
      filename: "swept-vault.json",
      vaultId: "v-swept-zero",
      recoveryAddress: "o1" + "s".repeat(58),
      recoverAt: 90,
      unlocked: true,
      closed: false,
      hasPendingTx: false,
      liveBalanceNoid: "0",
      cachedBalanceNoid: "10",
    },
  ];
  const page = await loadLpPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }),
      "GET /api/maker/status": () => ({ status: 200, body: { live: false, halted: false, haltReasons: [] } }),
      "GET /api/maker/addresses": () => ({ status: 200, body: { hotWallet: "o1" + "q".repeat(58), ethHotWallet: "0x" + "12".repeat(20), vaultFunded: false } }),
      "GET /api/maker/retired-vaults": () => ({ status: 200, body: { vaults, truncated: true, totalVaults: 205 } }),
      "POST /api/maker/sync-retired-vault": (_url, body) => {
        syncPosts.push(body);
        vaults = vaults.map((v) => (v.filename === body.filename ? { ...v, hasPendingTx: false } : v));
        return { status: 200, body: { ok: true, closed: false, hasPendingTx: false, clearedPendingTxid: "aa".repeat(32) } };
      },
      "POST /api/maker/archive-retired-vault": (_url, body) => {
        archivePosts.push(body);
        vaults = vaults.filter((v) => v.filename !== body.filename);
        return { status: 200, body: { ok: true, archived: body.filename } };
      },
    }),
  });
  await page.flush();
  await page.byId("pg-lp-toggle").click();
  await page.flush();

  const card = () => page.byId("lp-root").querySelector(".lp-retired-card");
  assert.match(textOf(card()), /Showing the 200 most recent retired vaults\./);
  assert.match(textOf(card()), /Swept · 0 NOID/);

  // Clicking Sync status on pending vault posts sync-retired-vault and clears pending state -> Recover button appears
  const syncBtn = card().all((n) => n.tag === "button" && textOf(n).trim() === "Sync status")[0];
  assert.ok(syncBtn, "pending retired vault renders Sync status button");
  await syncBtn.click();
  await page.flush();
  assert.deepEqual(syncPosts, [{ filename: "pending-vault.json" }]);
  assert.ok(
    card().all((n) => n.tag === "button" && /Recover 10 NOID/.test(textOf(n))).length === 1,
    "clearing pending_tx via Sync status restores Recover button",
  );

  // Clicking Archive on Swept · 0 NOID vault posts archive-retired-vault and removes it from the list
  const archBtn = card().all((n) => n.tag === "button" && textOf(n).trim() === "Archive")[0];
  assert.ok(archBtn, "Swept · 0 NOID vault renders Archive button");
  await archBtn.click();
  await page.flush();
  assert.deepEqual(archivePosts, [{ filename: "swept-vault.json" }]);
  assert.doesNotMatch(textOf(card()), /v-swept-zero/);
});
