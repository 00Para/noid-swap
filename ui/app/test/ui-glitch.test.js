"use strict";
// The app-wide glitch fixes of v0.8.0 (no sideways jump, one screen at a time, no flash of the old screen, no redraw of an unchanged screen), held in place.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const APP = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(APP, f), "utf8");

test("the page keeps its scrollbar gutter, so the header does not jump sideways between a short and a long screen", () => {
  assert.match(read("operator.css"), /html \{[^}]*scrollbar-gutter: stable;[^}]*\}/);
});

test("Provide Liquidity, like Offers, Solana and Bitcoin, replaces the page's screen and its swap bar instead of stacking above them", () => {
  const css = read("operator.css");
  const hide = css.match(/body\.program main:has\(> :is\(([^)]*)\):not\(\[hidden\]\)\) > :is\(([^)]*)\) \{ display: none; \}/);
  assert.ok(hide, "one rule hides the page under an open screen");
  for (const id of ["#ob-root", "#sol-root", "#btc-root", "#lp-root"]) assert.ok(hide[1].includes(id), `${id} hides the page`);
  for (const id of ["#pg-root", "#pg-card", "#pg-ticket", "#pg-picture", "#pg-details", "#op-view", "#bd-root"]) assert.ok(hide[2].includes(id), `${id} is hidden`);
  assert.match(css, /body\.program:has\(main > :is\(#ob-root, #sol-root, #btc-root, #lp-root\):not\(\[hidden\]\)\) #pg-swapbar \{ display: none; \}/);
});

test("the bar's ways out close the open screen only once the next screen is ready (goScreen beforeShow), Limits and risks included", () => {
  const pg = read("program.js");
  assert.match(pg, /const goTo = \(screen\) => \{[\s\S]*?navigate\(screen, \{ beforeShow: closePanels/);
  assert.match(pg, /item\("Limits and risks", \(\) => \{[\s\S]*?navigate\("list", \{ beforeShow: closePanels/);
  const op = read("operator.js");
  const go = op.slice(op.indexOf("async function goScreen("), op.indexOf("/** The real swaps that need the person now"));
  assert.ok(go.indexOf("runBeforeShow(opts)") > go.indexOf("PG.loadSettings()"), "the screen closes after the settings are read");
  assert.ok(go.indexOf("runBeforeShow(opts)") < go.indexOf("render({ immediate: true })"), "and before the next screen is drawn");
  assert.match(go, /if \(changed\) \{[\s\S]*?window\.scrollTo\(0, 0\)[\s\S]*?focusNoScroll\(h\)/, "focus and scroll move only on a real change of screen");
});

test("a change of screen alone brings the bar along in place (no clear of #pg-bar)", () => {
  const op = read("operator.js");
  const fn = op.slice(op.indexOf("function renderProgramBar()"), op.indexOf("function renderSwapBar()"));
  assert.ok(fn.indexOf("updateTopBar(bar") < fn.indexOf("clear(bar)"));
  assert.match(read("program.js"), /function updateTopBar\(bar, ui\)/);
});

test("each screen over the page names the tab while it is open and gives the page's title back when it closes", () => {
  for (const [f, title] of [
    ["orderbook-panel.js", "Offers, No1d Swap"],
    ["liquidity-panel.js", "Provide Liquidity, No1d Swap"],
    ["sol-panel.js", "Solana, No1d Swap"],
    ["btc-panel.js", "Bitcoin, No1d Swap"],
  ]) {
    const src = read(f);
    assert.ok(src.includes(`PANEL_TITLE = "${title}"`), f);
    assert.match(src, /document\.title = titleBeforeOpen/, f);
  }
  assert.match(read("operator.js"), /function pageTitle\(t\) \{\s*if \(overPanelOpen\(\)\) return;/);
});

test("no full redraw where nothing changed: Offers opens once, tabs swap in place, the 5 s Provide Liquidity poll draws nothing new", () => {
  const ob = read("orderbook-panel.js");
  const open = ob.slice(ob.indexOf("    function open() {"), ob.indexOf("    function close() {"));
  assert.equal(/\brender\(\)/.test(open), false, "open() leaves the drawing to refresh()");
  assert.match(ob, /if \(alertsGo \|\| !state\.loadedOnce \|\| !syncControlsInPlace\(\)\) render\(\);/);
  assert.match(ob, /if \(!showTabInPlace\(\)\) render\(\);/);
  const lp = read("liquidity-panel.js");
  assert.match(lp, /if \(!same\) render\(\{ full: fullDraw \}\);/);
  for (const f of ["sol-panel.js", "btc-panel.js"]) {
    const src = read(f);
    const fn = src.slice(src.indexOf("function setTab("), src.indexOf("function setTab(") + 900);
    assert.match(fn, /showTabInPlace\(/, f);
  }
});

test("v0.8.0 T1 polish: single Ethereum chip, >=400ms refresh spin hold, grouped menu, and quiet liveTakes refresh", async () => {
  const { loadPage } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  // 1. Default Sepolia RPC2 uses ethpandaops (not 403 tenderly.co)
  const mc = fs.readFileSync(path.join(APP, "../../desktop/lib/makercontrol.js"), "utf8");
  assert.match(mc, /rpc\.sepolia\.ethpandaops\.io/);
  assert.doesNotMatch(mc, /sepolia\.gateway\.tenderly\.co/);

  // 2. Refresh button holds is-refreshing for >= 400ms when a real timer is scheduled
  const scheduled = [];
  const page = await loadPage({
    fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }) }),
    setTimeout: (fn, ms) => {
      scheduled.push({ fn, ms });
      return scheduled.length;
    },
  });
  await page.flush();
  const refreshBtn = page.byId("pg-bar").all((n) => n.tag === "button" && /\bpg-refresh-btn\b/.test(n.className || ""))[0];
  assert.ok(refreshBtn, "refresh button present");
  refreshBtn.click();
  await page.flush();
  assert.equal(/\bis-refreshing\b/.test(refreshBtn.className || ""), true, "keeps spinning after instant HTTP settle");
  const spinTimer = scheduled.find((t) => t.ms >= 400);
  assert.ok(spinTimer, "scheduled >= 400ms minimum spin timer");
  spinTimer.fn();
  assert.equal(/\bis-refreshing\b/.test(refreshBtn.className || ""), false, "stops spinning once minimum hold expires");

  // 3. Menu preserves all entries with clean section dividers
  const menuList = page.byId("pg-bar").querySelector(".pg-menu-list");
  assert.ok(menuList.all((n) => /\bpg-menu-sep\b/.test(n.className || "")).length >= 2, "menu has section dividers");
  assert.equal(menuList.all((n) => n.tag === "button").length, 10, "all 10 menu actions preserved");

  // 4. Offers loadLiveTakes only re-renders when liveTakes actually changes
  const ob = read("orderbook-panel.js");
  assert.match(ob, /loadLiveTakes\(\)\.then\(\(changed\) => \{\s*if \(changed && state\.open\) render\(\);/);
});

test("v0.8.0 soak UI fixes: approval amount copy button, summary ticket overflow containment, hidden offer-post on takes, and Offers layout alignment", () => {
  // 1. Approval confirmation prompt includes a Copy button beside the exact phrase
  const acts = read("actions.js");
  assert.match(acts, /H\.copyButton\(f\.expected_typed, "approval amount", "Copy", \{ icon: true \}\)/);
  assert.match(acts, /class: "typed-head"/);

  // 2. Right summary card (.tk) prevents long decimal amounts from overflowing past the card border
  const sc = read("stagecard.js");
  assert.match(sc, /m2\[1\]\.length >= 12 \? "v long" : "v"/);
  const opCss = read("operator.css");
  assert.match(opCss, /\.tk \{[^}]*grid-template-columns: minmax\(0, 1fr\);[^}]*min-width: 0;[^}]*overflow: hidden;/);
  assert.match(opCss, /\.tk-leg \.v\.long \{[^}]*font-size: 16px;/);
  assert.match(opCss, /\.tk-leg \.v \.num \{[^}]*overflow-wrap: anywhere;/);

  // 3. Taker-v2 swaps hide "Post to the offers board" in offerPostView and refuse offerpost routes
  const srv = read("server.js");
  const opv = srv.slice(srv.indexOf("function offerPostView("), srv.indexOf("function offerPostView(") + 500);
  assert.match(opv, /takerOrigin\.readOrigin\(swap\.dir\)\) return null;/);
  const opr = srv.slice(srv.indexOf("async function offerPostRoute("), srv.indexOf("async function offerPostRoute(") + 4000);
  assert.match(opr, /takerOrigin\.readOrigin\(swap\.dir\)\) \{[\s\S]*?cannot be posted to the offers board/);

  // 4. Offers side tabs sit in a balanced 3-column grid, hero CTA stays aligned, volume pill never shrinks
  const obCss = read("orderbook.css");
  assert.match(obCss, /\.ob-tabs \{[^}]*display: grid;[^}]*grid-template-columns: auto minmax\(0, 1fr\) minmax\(0, 1fr\);/);
  assert.match(obCss, /\.ob-title-group \{[^}]*flex: 1 1 320px;[^}]*min-width: 0;/);
  assert.match(obCss, /\.ob-head-actions \{[^}]*flex: none;/);
  assert.match(obCss, /\.ob-side-total \{[^}]*flex: none;/);

  // 5. Aborted / refunded swaps never light all stepper/progress stages green as completed
  assert.match(sc, /const stoppedAt = stoppedMilestone\(m\);/);
  assert.match(sc, /m && m\.stage >= 0 \? \(m\.kind === "abort" \? STAGE_AT\.swap : m\.kind === "refund" \? STAGE_AT\.done : -1\) : -1/);
  assert.match(opCss, /\.sc-progress li\.stopped \{/);
  assert.match(opCss, /\.sc-step\.is-stopped \{/);
});

test("v0.8.0 T1 UI polish: full-label 4-step stepper, automated check-line copy, framed Offer card button, and high-visibility Active swaps", async () => {
  const { loadPage, textOf } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const { NOW, TERMS, mkTick } = require("./helpers");

  // 1. 4-step milestone labels never truncate with ellipsis and wrap cleanly into 2x2 below 720px
  const opCss = read("operator.css");
  const lblRule = opCss.match(/\.sc-step-lbl \{([^}]*)\}/);
  assert.ok(lblRule, ".sc-step-lbl rule present");
  assert.match(lblRule[1], /white-space:\s*normal/);
  assert.match(lblRule[1], /line-height:\s*1\.25/);
  assert.doesNotMatch(lblRule[1], /text-overflow:\s*ellipsis|white-space:\s*nowrap/);
  assert.match(opCss, /@media \(max-width: 720px\) \{\s*\.sc-stepper \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);

  // 2. Automated takes (by_program: true) display "verified automatically" under Check line in the right ticket
  const sc = read("stagecard.js");
  assert.match(sc, /a\.by_program === true \? "verified automatically" : "compared with the other person"/);
  const HEX = "b4271c7f3ea51fe7";
  const autoPayload = F.runPayload("bob", {
    jobs: [F.job("setup"), F.job("wallet-setup-bob")],
    wallet: { roles: { alice: { swap_file: false, addresses_file: true, status: null }, bob: { swap_file: true, addresses_file: true, status: null } } },
    watch: { started_here: true, some_loop_running: true, mode: "read" },
    check_line: { hex: HEX, from: "join" },
    line_match: { hex: HEX, at: NOW },
    autopilot: { alice: null, bob: { available: true, on: true, doing: "Watching.", payouts: { noid: "o1payoutxxxxxxxxxxxxxxxxxxxxxxxx", eth: "0x" + "3c".repeat(20) }, needs_you: [], statements: [] } },
    program: { swap: null, own_noid: "o1bobparano1daddressxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
    table: ["setup", "wallet-setup-bob", "join", "watch-start", "tick-bob", "wallet-status-bob"],
  });
  autoPayload.actions.by_program = true;
  autoPayload.roles = { alice: null, bob: { tick: mkTick({ phase: "funding_final" }), tick_mtime: NOW - 3, tick_error: null, tick_writing: false, err_text: null, loop: null } };
  autoPayload.terms = { ...TERMS, amount_micronoid: 5000000 };
  autoPayload.server_now = NOW;
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({ status: 200, body: autoPayload }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  const tkText = textOf(page.byId("pg-ticket")).replace(/\s+/g, " ").trim();
  assert.match(tkText, /Check line b427 1c7f 3ea5 1fe7 verified automatically/);
  assert.doesNotMatch(tkText, /compared with the other person/);

  // 3. Offers #ob-card-toggle styled as a subtle bordered pill/control button
  const obCss = read("orderbook.css");
  assert.match(obCss, /#ob-card-toggle \{[^}]*border:\s*1px solid var\(--rule-2\);[^}]*background:\s*var\(--bg\);[^}]*border-radius:\s*var\(--r-ctl\);/s);
  assert.match(obCss, /#ob-card-toggle:hover[^{]*\{[^}]*border-color:\s*var\(--edge\);[^}]*color:\s*var\(--text\);[^}]*background:\s*var\(--raise\);/s);

  // 4. Provide Liquidity Active swaps uses structured cards, semantic phase pills, and defensive funded check
  const lpJs = read("liquidity-panel.js");
  const lpCss = read("liquidity.css");
  assert.match(lpJs, /const isFunded = w\.funded === true \|\| Boolean\(w\.funded_txid\);/);
  assert.match(lpJs, /Funding sent · confirming/);
  assert.match(lpJs, /Waiting for taker/);
  assert.match(lpCss, /\.lp-swap-item \{/);
  assert.match(lpCss, /\.lp-swap-phase\.info \{/);
  assert.match(lpCss, /\.lp-swap-phase\.ok \{/);
  assert.match(lpCss, /\.lp-swap-phase\.warn \{/);
  assert.match(lpCss, /\.lp-swap-phase\.bad \{/);
  assert.match(lpCss, /\.lp-swap-id \{[^}]*margin-left:\s*auto;/s);
});

test("v0.8.0 live-soak UI glitches: Approve .convert long-decimal containment, .tk right-edge containment, and funded_sent pill", async () => {
  const { loadPage } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  const { NOW, TERMS, mkTick } = require("./helpers");
  const acts = read("actions.js");
  const opCss = read("operator.css");
  const lpJs = read("liquidity-panel.js");

  // 1. Approve this swap .convert .side scales and wraps long 18-decimal amounts cleanly inside the card (zero inline styles)
  assert.match(acts, /numText\.length >= 12 \|\| m\[1\]\.length >= 12 \? "v long" : "v"/);
  assert.match(opCss, /\.convert \.side \{[^}]*grid-template-columns: minmax\(0, 1fr\);[^}]*min-width: 0;[^}]*overflow: hidden;/);
  assert.match(opCss, /\.convert \.side \.v \{[^}]*flex-wrap: wrap;[^}]*min-width: 0;[^}]*max-width: 100%;/);
  assert.match(opCss, /\.convert \.side \.v\.long \{[^}]*font-size: 15px;/);
  assert.match(opCss, /\.convert \.side \.v \.num \{[^}]*overflow-wrap: anywhere;/);

  // Real DOM check: Bob approving an 18-decimal ETH amount gets `v long` on "You give" and plain `v` on "You get"
  const approvePayload = F.runPayload("bob", {
    jobs: [F.job("setup"), F.job("wallet-setup-bob")],
    wallet: { roles: { alice: { swap_file: false, addresses_file: true, status: null }, bob: { swap_file: true, addresses_file: true, status: null } } },
    watch: { started_here: true, some_loop_running: true, mode: "read" },
    check_line: { hex: "b4271c7f3ea51fe7", from: "join" },
    line_match: { hex: "b4271c7f3ea51fe7", at: NOW },
    autopilot: {
      alice: null,
      bob: {
        available: true,
        on: false,
        terms_changed: false,
        expected_typed: "0.000890046700977589 ETH",
        gets_text: "5 NOID",
        payouts: { noid: "o1payoutxxxxxxxxxxxxxxxxxxxxxxxx", eth: "0x" + "3c".repeat(20) },
        needs_you: [],
        wallet: true,
        funding_offered: true,
        board: false,
        statements: [
          { id: "stay_on", text: "This computer stays on and awake until the swap is over." },
          { id: "alice_check_matches", text: "Alice's check line matches mine." },
        ],
      },
    },
    program: { swap: null, own_noid: "o1bobparano1daddressxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" },
    table: ["setup", "wallet-setup-bob", "join", "watch-start", "tick-bob", "wallet-status-bob"],
  });
  approvePayload.roles = { alice: null, bob: { tick: mkTick({ phase: "received" }), tick_mtime: NOW - 3, tick_error: null, tick_writing: false, err_text: null, loop: null } };
  approvePayload.terms = { ...TERMS, amount_micronoid: 5000000, amount_wei: "890046700977589" };
  approvePayload.server_now = NOW;
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({ status: 200, body: approvePayload }),
    }),
  });
  const rows = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"));
  await rows[1].click();
  await page.flush();
  const convertEl = page.byId("pg-card").querySelector(".convert");
  assert.ok(convertEl, "Approve this swap renders .convert two-column summary");
  const sides = convertEl.all((n) => String(n.className || "").split(/\s+/).includes("side"));
  assert.equal(sides.length, 2, "two sides (You give / You get)");
  const giveV = sides[0].all((n) => String(n.className || "").split(/\s+/).includes("v"))[0];
  const getV = sides[1].all((n) => String(n.className || "").split(/\s+/).includes("v"))[0];
  assert.equal(giveV.className, "v long", "18-decimal You give amount uses scaled .v.long class");
  assert.equal(getV.className, "v", "short You get amount keeps normal .v class");

  // 2. Right summary card (.tk) uses fluid bounded track width and wraps label row (.tk-leg .k) on narrow windows
  assert.match(opCss, /body\.program\.on-swap main:has\(> #pg-ticket:not\(\[hidden\]\)\) \{[^}]*grid-template-columns: minmax\(0, 1fr\) minmax\(0, min\(336px, 34%\)\);/);
  assert.match(opCss, /\.tk \{[^}]*min-width: 0;[^}]*max-width: 100%;[^}]*overflow: hidden;/);
  assert.match(opCss, /\.tk-leg \.k \{[^}]*flex-wrap: wrap;[^}]*min-width: 0;[^}]*max-width: 100%;/);

  // 3. Provide Liquidity Active Swaps maps funded_sent handover phase to the blue "Funding sent · confirming" pill
  assert.match(lpJs, /case "funding_submitted":\s*case "funded_sent":\s*return \{ label: "Funding sent · confirming", tone: "info" \};/);
});

test("v0.8.0 UI Polish Auditor fixes: narrow-window CSS, doneBlock v.long, humanized enums, and fetch timeouts", () => {
  const opCss = read("operator.css");
  const obCss = read("orderbook.css");
  const lpCss = read("liquidity.css");
  const sc = read("stagecard.js");
  const acts = read("actions.js");
  const obJs = read("orderbook-panel.js");
  const lpJs = read("liquidity-panel.js");

  // Narrow-window breakpoints & 18-decimal wrapping in operator.css
  assert.match(opCss, /@media \(min-width: 560px\) and \(max-width: 1259px\)/);
  assert.match(opCss, /\.pg-status \{ flex-wrap: wrap;/);
  assert.match(opCss, /\.pg-pair \{ display: flex; flex-wrap: wrap;/);
  assert.match(opCss, /\.pg-pair span\.amt \{ white-space: normal; overflow-wrap: anywhere; \}/);
  assert.match(opCss, /\.held-box \.deposit-row \.line \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(opCss, /\.deposit-row \.line \.leg \{ display: inline-flex; flex-wrap: wrap;[^}]*min-width: 0;/);
  assert.match(opCss, /\.deposit-row \.line \.leg \.amt \{[^}]*overflow-wrap: anywhere;/);
  assert.match(opCss, /\.deposit-qr-amt \{[^}]*overflow-wrap: anywhere;/);
  assert.match(opCss, /\.facts dd \{[^}]*overflow-wrap: anywhere;/);
  assert.match(opCss, /body\.program\.on-swap \.sc-stepper \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);

  // stagecard.js doneBlock scales 18-decimal numbers
  assert.match(sc, /String\(x\.num \|\| ""\)\.length >= 12 \? "v long" : "v"/);

  // orderbook.css & orderbook-panel.js responsive polish + badge mapping + AbortController timeout
  assert.match(obCss, /\.ob-summary-val \{[^}]*overflow-wrap: anywhere;/s);
  assert.match(obCss, /@media \(max-width: 1120px\) \{[\s\S]*?\.ob-table th:last-child,\s*\.ob-table td:last-child \{\s*position: static;\s*box-shadow: none;/);
  assert.match(obCss, /\.ob-take-cta \{[^}]*max-width: 240px;[^}]*text-overflow: ellipsis;/s);
  assert.match(obJs, /title: takeLabel/);
  assert.match(obJs, /Pending relay/);
  assert.match(obJs, /Withdrawing…/);
  assert.match(obJs, /typeof AbortController === "function"/);

  // liquidity.css & liquidity-panel.js polish + AbortController timeout
  assert.match(lpCss, /\.lp-live \{ display: grid; gap: var\(--s3\); \}/);
  assert.match(lpCss, /\.lp-actions, \.lp-vault-window \{ display: grid; gap: var\(--s2\); \}/);
  assert.match(lpCss, /\.lp-kvcard > \.lp-row \{ padding: 12px 14px; border-top: 1px solid var\(--rule\); align-items: flex-end; \}/);
  assert.match(lpCss, /\.lp-kvcard > \.lp-row \+ \.lp-kv \{ border-top: 1px solid var\(--rule\); \}/);
  assert.match(lpCss, /\.lp-stats, \.lp-summary \{[^}]*minmax\(150px, 1fr\)/);
  assert.match(lpCss, /\.lp-tile-v \{[^}]*overflow-wrap: anywhere;/);
  assert.match(lpCss, /\.lp-hero-main \{ align-items: flex-start; \}/);
  assert.match(lpJs, /typeof AbortController === "function"/);

  // actions.js humanized fee steps & busy label
  assert.match(acts, /function busyActionLabel\(/);
  assert.match(acts, /if \(id === "erc20Sweep"\) return `\$\{asset\} sweep`;/);
  assert.match(acts, /if \(id === "ethSweep"\) return `\$\{nativeCoin\} sweep`;/);
});
