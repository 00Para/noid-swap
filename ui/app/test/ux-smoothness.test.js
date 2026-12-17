"use strict";
// No1d Swap v0.3.1 UX & click-smoothness regression tests:
// - Mainnet-first New swap with promoted #ns-profile outside #ns-optional, honest Sepolia NOID cap, and R23-1 immediate hint
// - NoidProgram.signature() stability across nodecheck timestamp/block/base_fee/tip churn while reacting to stale/state flips
// - NoidActions.wallet.walletSignature() stability across status.at churn
// - Pointer-active render deferral (never wipes a clicked button mid-press; flushes after pointerup)
// - Click-outside closes open .pg-menu <details>
// - clockTick() skips closed #pg-details, syncs immediately on toggle open, memoizes #pg-picture and #alarms, updates clock in place
// - navSeq prevents stale async goScreen / openSwap calls from overwriting a newer screen
// - operator.css removes translateY(1px) hit-target shift on .btn:active
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadPage, textOf, APP } = require("./program-page-dom");
const F = require("./program-page-fixtures");
const { NOW, TERMS, mkTick, mkLock } = require("./helpers");

const MAIN_ETH_HTLC = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
const MAIN_ERC20_HTLC = "0x725982F223714f26C8603E5a5230A00A83961a96";
const SEP_ETH_HTLC = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const SEP_ERC20_HTLC = "0x1111111111111111111111111111111111111111";
const MAIN_USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const MAIN_USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const SEP_USDT = "0x3333333333333333333333333333333333333333";
const SEP_USDC = "0x4444444444444444444444444444444444444444";
const MY_NOID = "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2";
const TEST_ETH = "0x" + "9a9A".repeat(10);

const FULL_FORM = {
  assets: ["ETH", "USDT", "USDC"],
  roles: ["alice", "bob"],
  profiles: {
    production: {
      chain: 1,
      max_noid: 20000,
      max_eth: 1,
      contract: MAIN_ETH_HTLC,
      mainnet: true,
      fee_cap_gwei: "1",
      tip_gwei: "0.05",
      assets: {
        ETH: { contract: MAIN_ETH_HTLC, max_amount: 1, deployed: true },
        USDT: { contract: MAIN_ERC20_HTLC, token: MAIN_USDT, issuer: "Tether", max_amount: 2500, deployed: true },
        USDC: { contract: MAIN_ERC20_HTLC, token: MAIN_USDC, issuer: "Circle", max_amount: 2500, deployed: true },
      },
    },
    sepolia: {
      chain: 11155111,
      max_noid: 20,
      max_eth: 0.01,
      contract: SEP_ETH_HTLC,
      assets: {
        ETH: { contract: SEP_ETH_HTLC, max_amount: 0.01, deployed: true },
        USDT: { contract: SEP_ERC20_HTLC, token: SEP_USDT, issuer: "Tether", max_amount: 25, deployed: true },
        USDC: { contract: SEP_ERC20_HTLC, token: SEP_USDC, issuer: "Circle", max_amount: 25, deployed: true },
      },
    },
    rehearsal: { chain: 31337, max_noid: 20, max_eth: 0.01, contract: null },
  },
};

const BASE_SETTINGS = {
  v: 1,
  noid_rpc: "http://127.0.0.1:9601",
  noid_rpc2: null,
  noid_rpc2_remote: false,
  eth: {
    sepolia: { rpc: "https://s.example", rpc2: null },
    rehearsal: { rpc: "http://127.0.0.1:8545", rpc2: null },
    production: { rpc: "https://p.example", rpc2: "https://q.example" },
  },
  eth_rpc2_remote: false,
  rpc_timeout_s: 60,
  alert_url: null,
  noid_payout: MY_NOID,
  eth_payout: TEST_ETH,
  eth_payout_profile: "sepolia",
  bob_noid: null,
  board: { relays: [], lead_blocks: 60, fund_k: null, reserve_wei: null, allow_public: false, allow_local_test: false, min_pow_bits: 0 },
  update_check: "ask",
};

const squash = (s) => String(s || "").replace(/\s+/g, " ").trim();

test("New swap opens on Ethereum mainnet with #ns-profile outside #ns-optional, mainnet caps immediately visible, and honest Sepolia real-NOID cap", async () => {
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog({ form: FULL_FORM }) }),
      "GET /api/settings": { ok: true, settings: { ...BASE_SETTINGS, eth_payout_profile: "production" }, payout_history: [], payout_history_state: "ok" },
    }),
  });
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  const g = (id) => root.all((n) => n.attrs.id === id)[0];

  assert.equal(g("ns-profile").value, "production", "defaults to Ethereum mainnet");
  assert.equal(g("ns-optional").open, false);
  assert.equal(g("ns-optional").contains(g("ns-profile")), false, "#ns-profile is promoted out of #ns-optional");
  assert.equal(g("ns-network-adv").open, false, "the test-network choice sits in a closed Advanced fold on mainnet");
  assert.equal(g("ns-network-adv").contains(g("ns-profile")), true);
  assert.match(textOf(g("ns-network-adv")), /Advanced: use a test network instead/);
  assert.equal(g("ns-network-adv").hidden, true, "the release hides the test-network choice: the practice swap is how people try things");
  assert.equal(g("ns-single-fold").open, false, "the one-node tick sits in a closed fold");
  assert.equal(g("ns-single-fold").contains(g("ns-single_node_ok")), true);
  assert.equal(!!g("ns-single_node_ok").checked, false, "and stays off");
  assert.equal(textOf(g("ns-hint-noid_amount")), "At least 5 NOID and at most 20,000 NOID per swap on mainnet.");
  assert.equal(textOf(g("ns-hint-eth_amount")), "At most 1 ETH per swap on mainnet.");
  assert.equal(g("ns-mainnet-tag").hidden, false);

  // Switch assets on mainnet: 2,500 USDT and 2,500 USDC caps
  g("ns-eth_asset").value = "USDT";
  await g("ns-eth_asset").fire("change");
  assert.equal(textOf(g("ns-hint-eth_amount")), "At most 2,500 USDT per swap on mainnet (up to 6 decimals).");
  g("ns-eth_asset").value = "USDC";
  await g("ns-eth_asset").fire("change");
  assert.equal(textOf(g("ns-hint-eth_amount")), "At most 2,500 USDC per swap on mainnet (up to 6 decimals).");

  // Switch to Sepolia: explicitly honest that Parano1d NOID is real
  g("ns-profile").value = "sepolia";
  await g("ns-profile").fire("change");
  assert.equal(textOf(g("ns-hint-noid_amount")), "Sepolia cap: at most 20 real NOID per swap.");
  assert.equal(g("ns-network-adv").open, true, "a test network is chosen: the fold opens so it is never hidden");
  assert.equal(g("ns-network-adv").hidden, false, "and it shows, so the person sees the network the swap is on");
  assert.equal(textOf(g("ns-hint-eth_amount")), "Test limit: at most 25 USDC per swap (up to 6 decimals).");
});

test("R23-1 init: opening New swap on mainnet with saved Sepolia or unknown eth_payout does NOT prefill it and immediately shows #ns-eth_payout-mainnet-hint", async () => {
  for (const prof of ["sepolia", null, undefined]) {
    const settings = { ...BASE_SETTINGS, eth_payout: TEST_ETH };
    if (prof === undefined) delete settings.eth_payout_profile;
    else settings.eth_payout_profile = prof;
    const page = await loadPage({
      fetch: F.router({
        "GET /api/program": () => ({ status: 200, body: F.prog({ form: FULL_FORM }) }),
        "GET /api/settings": { ok: true, settings, payout_history: [], payout_history_state: "ok" },
      }),
    });
    await page.byId("pg-new").click();
    await page.flush();
    assert.equal(page.byId("ns-profile").value, "production");
    assert.equal(page.byId("ns-eth_payout").value, "", `saved address held back on mainnet (${String(prof)})`);
    assert.equal(page.byId("ns-eth_payout-mainnet-hint").hidden, false, `hint shown immediately (${String(prof)})`);
  }
});

test("NoidProgram.signature ignores nodecheck timestamp/tip/block/base_fee churn while still reacting to stale and state changes", async () => {
  const prog = F.prog({
    form: FULL_FORM,
    node: {
      noid: { state: "ok", tip: 280000, chain_checked: true, ok_since_start: true, checked_at: 1000 },
      eth: {
        state: "ok",
        chain_id: 1,
        endpoints: 2,
        checked_at: 1000,
        production: { state: "ok", chain_id: 1, endpoints: 2, checked_at: 1000 },
        fee: { base_fee_wei: "500000000", block: 21000000, at: 1000000, age_s: 5, stale: false },
        fees: {
          production: { base_fee_wei: "500000000", block: 21000000, at: 1000000, age_s: 5, stale: false },
          sepolia: { base_fee_wei: "100000000", block: 7000000, at: 1000000, age_s: 5, stale: false },
        },
      },
    },
  });
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: prog }) }) });
  const sig = page.window.NoidProgram.signature;
  const base = sig(prog);

  // Churn every volatile field produced by 15s nodecheck ticks
  const churned = JSON.parse(JSON.stringify(prog));
  churned.node.noid.tip += 3;
  churned.node.noid.checked_at += 15000;
  churned.node.eth.checked_at += 15000;
  churned.node.eth.production.checked_at += 15000;
  churned.node.eth.fee.base_fee_wei = "812345678";
  churned.node.eth.fee.block += 1;
  churned.node.eth.fee.at += 15000;
  churned.node.eth.fee.age_s = 20;
  churned.node.eth.fees.production.base_fee_wei = "812345678";
  churned.node.eth.fees.production.block += 1;
  churned.node.eth.fees.production.at += 15000;
  churned.node.eth.fees.production.age_s = 20;
  assert.equal(sig(churned), base, "signature must stay identical across volatile nodecheck churn");

  // Meaningful rendered state transitions MUST change signature
  const staleFlip = JSON.parse(JSON.stringify(prog));
  staleFlip.node.eth.fees.production.stale = true;
  assert.notEqual(sig(staleFlip), base, "fees.production.stale flip must trigger redraw");

  const ethStateFlip = JSON.parse(JSON.stringify(prog));
  ethStateFlip.node.eth.state = "unreachable";
  assert.notEqual(sig(ethStateFlip), base, "eth.state flip must trigger redraw");

  const prodStateFlip = JSON.parse(JSON.stringify(prog));
  prodStateFlip.node.eth.production.state = "behind";
  assert.notEqual(sig(prodStateFlip), base, "eth.production.state flip must trigger redraw");

  const chainFlip = JSON.parse(JSON.stringify(prog));
  chainFlip.node.noid.chain_checked = false;
  assert.notEqual(sig(chainFlip), base, "noid.chain_checked flip must trigger redraw");
});

test("NoidActions.wallet.walletSignature ignores volatile status.at poll timestamps", async () => {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog() }) }) });
  const ws = page.window.NoidActions.wallet.walletSignature;
  const mk = (at, covered = true) => ({
    wallet: {
      on: true,
      ambiguous: false,
      noid_payout: MY_NOID,
      eth_payout: TEST_ETH,
      funded_marker: false,
      swept: false,
      recovered_txid: null,
      roles: {
        alice: { swap_file: true, addresses_file: true, key_address: null, status: { at, ok: true, show: true, problems: [], noid: { covers: true, plain_micronoid: "5000000" }, eth: { covered, balance_wei: "1000000" } } },
        bob: null,
      },
    },
  });
  assert.deepEqual(ws(mk(1000)), ws(mk(1015)), "status.at change does not alter walletSignature");
  assert.notDeepEqual(ws(mk(1000, true)), ws(mk(1000, false)), "real coverage change alters walletSignature");
});

test("Pointer-active render deferral delays background poll DOM wipe until after pointerup and click", async () => {
  let swapLabel = "5 NOID for 0.001 ETH";
  const timers = [];
  const page = await loadPage({
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length;
    },
    fetch: F.router({
      "GET /api/program": () => ({
        status: 200,
        body: F.prog({ swaps: [F.summary({ swap: F.SWAP_A, label: swapLabel, active: true, phase: "created" })] }),
      }),
    }),
  });
  const pollInterval = page.intervals.find((x) => x.ms === 4000);
  assert.ok(pollInterval, "4s poll interval registered");

  const initialBtn = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[0];
  assert.ok(initialBtn);

  // User presses pointer down on button; background 4s poll returns changed data mid-press
  await page.document.fire("pointerdown", { target: initialBtn });
  swapLabel = "5 NOID for 0.002 ETH";
  await pollInterval.f();
  await page.flush();

  // Button DOM node must STILL be the exact same mounted node (not wiped mid-press!)
  const stillSameBtn = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[0];
  assert.equal(stillSameBtn, initialBtn, "background render was deferred while pointer was active");
  assert.match(textOf(page.byId("pg-root")), /0\.001 ETH/);

  // User releases pointer -> deferred render flushes on next 0ms tick (strictly after click)
  await page.document.fire("pointerup", { target: initialBtn });
  const flushTimers = timers.filter((t) => t.ms === 0);
  assert.ok(flushTimers.length >= 1, "scheduled deferred flush after pointerup");
  flushTimers[flushTimers.length - 1].fn();
  assert.match(textOf(page.byId("pg-root")), /0\.002 ETH/, "deferred render flushed cleanly after release");
});

test("Click-outside closes an open .pg-menu details element", async () => {
  const page = await loadPage({
    fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog() }) }),
  });
  const menu = page.byId("pg-bar").querySelector(".pg-menu");
  assert.ok(menu);
  menu.open = true;
  // Click inside menu keeps it open
  await page.document.fire("click", { target: menu.querySelector("summary") });
  assert.equal(menu.open, true);
  // Click outside menu closes it
  await page.document.fire("click", { target: page.byId("pg-root") });
  assert.equal(menu.open, false);
});

test("clockTick skips closed #pg-details, syncs immediately on toggle open, and memoizes #pg-picture and #alarms", async () => {
  let fakeNowMs = NOW * 1000;
  const FakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNowMs]));
    }
    static now() {
      return fakeNowMs;
    }
  };
  const apOn = {
    available: true,
    on: true,
    terms_changed: false,
    expected_typed: "5 NOID",
    gets_text: "0.001 ETH",
    statements: [],
    needs_you: [],
    wallet: true,
    funding_offered: true,
    payouts: { noid: MY_NOID, eth: TEST_ETH },
    board: false,
    doing: "Watching the chains.",
    waiting_reason: null,
    approved_at: NOW - 60,
  };
  const runBody = F.runPayload("alice", {
    jobs: [F.job("setup"), F.job("wallet-setup-alice")],
    bundle_file: { name: "alice.bundle.json" },
    wallet: {
      roles: {
        alice: {
          swap_file: true,
          addresses_file: true,
          status: {
            at: NOW,
            age_s: 5,
            ok: true,
            problems: [],
            show: true,
            noid: { address: MY_NOID, plain_micronoid: "5100000", amount_micronoid: "5000000", fee_reserve_micronoid: "9000", need_micronoid: "5009000", covers: true, tip: "280500" },
            eth: { address: TEST_ETH, required_wei: "1000000000000000", reserve_wei: "200000000000000", amount_wei: "0", balance_wei: "5000000000000000", shortfall_wei: "0", covered: true, key_checked: true },
          },
        },
        bob: { swap_file: false, addresses_file: true, key_address: TEST_ETH, status: null },
      },
    },
    watch: { started_here: true, some_loop_running: true, mode: "read" },
    check_line: { hex: "b4271c7f3ea51fe7", from: "prepare" },
    line_match: { ok: true, line: "b427 1c7f 3ea5 1fe7" },
    autopilot: { alice: apOn, bob: null },
    program: { swap: null, own_noid: MY_NOID },
    table: ["setup", "wallet-setup-alice", "prepare", "watch-start", "watch-stop", "tick-alice", "wallet-status-alice"],
  });
  runBody.roles = {
    alice: {
      tick: mkTick({ phase: "lock_final", lock: mkLock({ timelock: NOW + 3000 }) }),
      tick_mtime: NOW - 3,
      tick_error: null,
      tick_writing: false,
      err_text: null,
      loop: null,
    },
    bob: null,
  };
  runBody.terms = { ...TERMS, amount_micronoid: 5000000 };
  runBody.server_now = NOW;

  const page = await loadPage({
    Date: FakeDate,
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/run": () => ({ status: 200, body: runBody }),
    }),
  });
  const firstRow = page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[0];
  await firstRow.click();
  await page.flush();

  const det = page.byId("pg-details");
  assert.equal(det.open, false, "Details fold starts closed");
  const clockInterval = page.intervals.find((x) => x.ms === 1000);
  assert.ok(clockInterval, "1s clockTick interval registered");

  const deadlinesChildBefore = page.byId("deadlines").firstChild;
  const alarmsChildBefore = page.byId("alarms").firstChild;
  const mainPicChildBefore = page.byId("pg-picture").firstChild;
  assert.ok(deadlinesChildBefore && alarmsChildBefore && mainPicChildBefore);

  // Advance clock by 1 second (countdown minute label unchanged, #pg-details closed)
  fakeNowMs += 1000;
  clockInterval.f();
  assert.equal(page.byId("deadlines").firstChild, deadlinesChildBefore, "closed #pg-details deadlines untouched on 1Hz tick");
  assert.equal(page.byId("alarms").firstChild, alarmsChildBefore, "#alarms untouched on 1Hz tick");
  assert.equal(page.byId("pg-picture").firstChild, mainPicChildBefore, "#pg-picture SVG memoized when minute label unchanged");

  // Open #pg-details -> toggle listener syncs deadlines immediately, while #alarms stays memoized
  det.open = true;
  await det.fire("toggle");
  assert.notEqual(page.byId("deadlines").firstChild, deadlinesChildBefore, "opening #pg-details refreshes deadlines immediately");
  assert.equal(page.byId("alarms").firstChild, alarmsChildBefore, "unchanged #alarms remains memoized even when Details opens");
});

test("navSeq prevents a slow earlier goScreen from overwriting a newer screen", async () => {
  let resolveSettings;
  const page = await loadPage({
    fetch: F.router({
      "GET /api/program": () => ({ status: 200, body: F.prog() }),
      "GET /api/settings": () =>
        new Promise((resolve) => {
          resolveSettings = () => resolve({ status: 200, body: { ok: true, settings: BASE_SETTINGS } });
        }),
    }),
  });
  const settingsBtn = page.byId("pg-bar").all((n) => n.tag === "button" && squash(textOf(n)) === "Settings")[0];
  const swapsBtn = page.byId("pg-bar").querySelector(".pg-swaps-btn");
  assert.ok(settingsBtn && swapsBtn);

  // Start navigating to Settings (slow async /api/settings), then immediately click Your swaps
  const slowNav = settingsBtn.click();
  await page.flush(3);
  await swapsBtn.click();
  await page.flush(3);
  assert.equal(page.byId("pg-root").querySelector("h1").textContent, "Your swaps");

  // Now the slow earlier Settings fetch finishes: navSeq must discard it so Your swaps stays mounted
  resolveSettings();
  await slowNav;
  await page.flush();
  assert.equal(page.byId("pg-root").querySelector("h1").textContent, "Your swaps", "stale Settings navigation did not overwrite Your swaps");
});

test("operator.css removes translateY(1px) hit-target shift on .btn:active", () => {
  const css = fs.readFileSync(path.join(APP, "operator.css"), "utf8");
  assert.doesNotMatch(css, /\.btn:active\s*\{[^}]*translateY/);
  assert.match(css, /\.btn:active\s*\{[^}]*transform:\s*none/);
  assert.match(css, /transition:\s*background-color 90ms/);
});

test("detached-mount mainnet-fee wake-up: root.isConnected false -> true fires /api/program?want=mainnet-fee right after mount (not 30s later) and never leaks when unmounted", async () => {
  const timers = [];
  let feeReads = 0;
  let sawDetachedDuringBuild = null;

  const progWithFee = (baseFeeWei) =>
    F.prog({
      form: FULL_FORM,
      node: {
        noid: { state: "ok", tip: 280000, chain_checked: true, ok_since_start: true, checked_at: 1000 },
        eth: {
          state: "ok",
          chain_id: 1,
          endpoints: 2,
          checked_at: 1000,
          production: { state: "ok", chain_id: 1, endpoints: 2, checked_at: 1000 },
          fee: { base_fee_wei: "100000000", block: 7000000, at: 1000000, age_s: 2, stale: false },
          fees: {
            production: baseFeeWei
              ? { base_fee_wei: baseFeeWei, block: 21000001, at: Date.now(), age_s: 1, stale: false }
              : null,
            sepolia: { base_fee_wei: "100000000", block: 7000000, at: 1000000, age_s: 2, stale: false },
          },
        },
      },
    });

  const page = await loadPage({
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    patch: (win) => {
      const orig = win.NoidProgram.newSwapForm;
      win.NoidProgram.newSwapForm = (...args) => {
        const res = orig(...args);
        if (sawDetachedDuringBuild === null) sawDetachedDuringBuild = res.node.isConnected;
        return res;
      };
    },
    fetch: (url) => {
      if (url === "/api/program") return { status: 200, body: progWithFee(null) };
      if (url === "/api/program?want=mainnet-fee") {
        feeReads++;
        // First call wakes nodecheck (returns empty fee); second call (4s follow-up) returns the freshly fetched mainnet fee
        return { status: 200, body: progWithFee(feeReads >= 2 ? "500000000" : null) };
      }
      if (url === "/api/settings") {
        return { status: 200, body: { ok: true, settings: { ...BASE_SETTINGS, eth_payout_profile: "production" }, payout_history: [], payout_history_state: "ok" } };
      }
      if (url === "/api/market") return { status: 200, body: { state: "off", ref: null } };
      return { status: 404, body: { error: "not found" } };
    },
  });

  // Open New swap (defaults to Ethereum mainnet)
  await page.byId("pg-new").click();
  await page.flush();

  assert.equal(sawDetachedDuringBuild, false, "form root is detached (isConnected=false) during newSwapForm()");
  const formRoot = page.byId("pg-root").firstChild;
  assert.equal(formRoot.isConnected, true, "form root is connected once mounted into #pg-root");

  // Initial /api/program?want=mainnet-fee MUST have fired immediately after mount (before 4s timer runs!)
  const wantCallsBefore4s = page.calls.filter((c) => c.url === "/api/program?want=mainnet-fee");
  assert.equal(wantCallsBefore4s.length, 1, "initial mainnet-fee wake-up fired right after mount");

  // The 4s follow-up timer MUST be scheduled and read the freshly fetched mainnet fee (no 30s wait)
  const followUp4s = timers.filter((t) => t.ms === 4000);
  assert.equal(followUp4s.length, 1, "4s follow-up timer registered once after mount");
  await followUp4s[0].fn();
  await page.flush();
  assert.equal(page.calls.filter((c) => c.url === "/api/program?want=mainnet-fee").length, 2, "4s follow-up read fresh mainnet fee");
  assert.equal(feeReads, 2);

  // Unmounted form constructed directly MUST NOT leak any mainnet-fee request or 4s timer
  const callsBeforeUnmounted = page.calls.filter((c) => c.url === "/api/program?want=mainnet-fee").length;
  const timers4sBeforeUnmounted = timers.filter((t) => t.ms === 4000).length;
  const detached = page.window.NoidProgram.newSwapForm(progWithFee(null), BASE_SETTINGS, {});
  assert.equal(detached.node.isConnected, false);
  await page.flush();
  assert.equal(page.calls.filter((c) => c.url === "/api/program?want=mainnet-fee").length, callsBeforeUnmounted, "unmounted form never leaks mainnet-fee request");
  assert.equal(timers.filter((t) => t.ms === 4000).length, timers4sBeforeUnmounted, "unmounted form never leaks 4s timer");
});

test("Transient background poll failures keep loaded swap rendered for 1-2 misses, show non-destructive reconnecting banner at 3 misses, and recover cleanly", async () => {
  let failRun = false;
  const summary = F.summary({ swap: F.SWAP_A, active: true, phase: "funding_final" });
  const runBody = F.runPayload("alice", {
    phase: "funding_final",
    program: { swap: null, own_noid: MY_NOID },
    wallet: {
      roles: {
        alice: {
          swap_file: true,
          addresses_file: true,
          status: { at: NOW, age_s: 5, ok: true, show: true, problems: [], noid: { address: MY_NOID, plain_micronoid: "5009000", amount_micronoid: "5000000", fee_reserve_micronoid: "9000", need_micronoid: "5009000", covers: true }, eth: { address: TEST_ETH, required_wei: "1000000000000000", reserve_wei: "1000000000000000", amount_wei: "0", balance_wei: "2000000000000000", shortfall_wei: "0", covered: true, key_checked: true } },
        },
        bob: {},
      },
    },
    autopilot: {
      alice: { available: true, on: true, terms_changed: false, expected_typed: "5 NOID", gets_text: "0.001 ETH", statements: [], needs_you: [], wallet: true, payouts: { noid: MY_NOID, eth: TEST_ETH } },
      bob: null,
    },
  });
  const page = await loadPage({
    fetch: (url) => {
      if (url.startsWith("/api/program")) return { status: 200, body: F.prog({ swaps: [summary] }) };
      if (url.startsWith("/api/run")) {
        if (failRun) return Promise.reject(new Error("transient blip"));
        return { status: 200, body: runBody };
      }
      return { status: 404, body: { error: "not found" } };
    },
  });
  // Open swap cleanly
  await page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[0].click();
  await page.flush();
  assert.match(textOf(page.byId("pg-card")), /Deposit received/);
  const poll = page.intervals.find((x) => x.ms === 4000);
  assert.ok(poll);

  // Miss 1 & 2: silently tolerated, swap stays intact with no reconnect banner and no error flash
  failRun = true;
  await poll.f();
  await page.flush();
  await poll.f();
  await page.flush();
  assert.match(textOf(page.byId("pg-card")), /Deposit received/);
  assert.doesNotMatch(textOf(page.byId("pg-card")), /Something needs a look/);
  assert.equal(page.byId("pg-swapbar").all((n) => n.className.includes("poll-reconnect")).length, 0);

  // Miss 3: non-destructive reconnecting banner appears, swap STILL stays rendered
  await poll.f();
  await page.flush();
  assert.match(textOf(page.byId("pg-card")), /Deposit received/);
  assert.equal(page.byId("pg-swapbar").all((n) => n.className.includes("poll-reconnect")).length, 1);

  // Recovery: next successful poll clears reconnecting banner
  failRun = false;
  await poll.f();
  await page.flush();
  assert.equal(page.byId("pg-swapbar").all((n) => n.className.includes("poll-reconnect")).length, 0);
  assert.match(textOf(page.byId("pg-card")), /Deposit received/);
});

test("Newly created swap shows calm 'Setting up swap…' during transient initial read instead of 'Something needs a look'", async () => {
  let runReady = false;
  const page = await loadPage({
    fetch: (url) => {
      if (url === "/api/program") return { status: 200, body: F.prog({ swaps: [F.summary({ swap: F.SWAP_A, active: true, phase: "created" })] }) };
      if (url === "/api/settings") return { status: 200, body: { ok: true, settings: BASE_SETTINGS, payout_history: [], payout_history_state: "ok" } };
      if (url === "/api/newswap") return { status: 200, body: { ok: true, swap: F.SWAP_A } };
      if (url.startsWith("/api/run")) {
        if (!runReady) return { status: 404, body: { error: "initializing swap folder" } };
        return { status: 200, body: F.runPayload("alice", { first_steps: { running: "wallet", failed: null, waiting: null } }) };
      }
      return { status: 200, body: { state: "off", ref: null } };
    },
  });
  await page.byId("pg-new").click();
  await page.flush();
  const g = (id) => page.byId("pg-root").all((n) => n.attrs.id === id)[0];
  g("ns-noid_amount").value = "5";
  g("ns-eth_amount").value = "0.001";
  await g("ns-go").click();
  await page.flush();

  // During initial transient 404 on newly created swap, calm "Setting up swap…" card is shown
  assert.match(textOf(page.byId("pg-card")), /Setting up swap…/);
  assert.match(textOf(page.byId("pg-card")), /Preparing swap keys and reading the chains…/);
  assert.doesNotMatch(textOf(page.byId("pg-card")), /Something needs a look/);
  assert.doesNotMatch(textOf(page.byId("swap-head")), /This swap cannot be shown/);

  // Once the swap folder is ready on the next poll, normal swap card renders
  runReady = true;
  const poll = page.intervals.find((x) => x.ms === 4000);
  await poll.f();
  await page.flush();
  assert.match(textOf(page.byId("pg-card")), /Setting up this swap/);
});

test("M11: opening grace never masks HTTP 401/403/500 or unknown-role errors, and auto-expires via scheduled timer", async () => {
  // (a) HTTP 500 during newly created swap immediately surfaces error (no grace masking)
  const page500 = await loadPage({
    fetch: (url) => {
      if (url === "/api/program") return { status: 200, body: F.prog({ swaps: [F.summary({ swap: F.SWAP_A, active: true, phase: "created" })] }) };
      if (url === "/api/settings") return { status: 200, body: { ok: true, settings: BASE_SETTINGS, payout_history: [], payout_history_state: "ok" } };
      if (url === "/api/newswap") return { status: 200, body: { ok: true, swap: F.SWAP_A } };
      if (url.startsWith("/api/run")) return { status: 500, body: { error: "internal failure" } };
      return { status: 200, body: { state: "off", ref: null } };
    },
  });
  await page500.byId("pg-new").click();
  await page500.flush();
  const g5 = (id) => page500.byId("pg-root").all((n) => n.attrs.id === id)[0];
  g5("ns-noid_amount").value = "5";
  g5("ns-eth_amount").value = "0.001";
  await g5("ns-go").click();
  await page500.flush();
  assert.doesNotMatch(textOf(page500.byId("pg-card")), /Setting up swap…/, "HTTP 500 must never be masked by opening grace");
  assert.match(textOf(page500.byId("pg-card")), /internal failure/);

  // (b) Unknown role on newly created swap immediately surfaces error (no grace masking)
  const pageRole = await loadPage({
    fetch: (url) => {
      if (url === "/api/program") return { status: 200, body: F.prog({ swaps: [] }) };
      if (url === "/api/settings") return { status: 200, body: { ok: true, settings: BASE_SETTINGS, payout_history: [], payout_history_state: "ok" } };
      if (url === "/api/newswap") return { status: 200, body: { ok: true, swap: F.SWAP_A } };
      if (url.startsWith("/api/run")) return { status: 200, body: { readable: true, role: null, roles: {}, dirs: [], errors: [], actions: { enabled: true } } };
      return { status: 200, body: { state: "off", ref: null } };
    },
  });
  await pageRole.byId("pg-new").click();
  await pageRole.flush();
  const gR = (id) => pageRole.byId("pg-root").all((n) => n.attrs.id === id)[0];
  gR("ns-noid_amount").value = "5";
  gR("ns-eth_amount").value = "0.001";
  await gR("ns-go").click();
  await pageRole.flush();
  assert.doesNotMatch(textOf(pageRole.byId("pg-card")), /Setting up swap…/, "unknown role must never be masked by opening grace");
  assert.match(textOf(pageRole.byId("pg-card")), /The role of this swap is not known/);

  // (c) Pure 404 grace schedules expiry timer and automatically re-renders to error once grace expires
  const timers = [];
  const pageExp = await loadPage({
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    fetch: (url) => {
      if (url === "/api/program") return { status: 200, body: F.prog({ swaps: [F.summary({ swap: F.SWAP_A, active: true, phase: "created" })] }) };
      if (url === "/api/settings") return { status: 200, body: { ok: true, settings: BASE_SETTINGS, payout_history: [], payout_history_state: "ok" } };
      if (url === "/api/newswap") return { status: 200, body: { ok: true, swap: F.SWAP_A } };
      if (url.startsWith("/api/run")) return { status: 404, body: { error: "initializing swap folder" } };
      return { status: 200, body: { state: "off", ref: null } };
    },
  });
  await pageExp.byId("pg-new").click();
  await pageExp.flush();
  const gE = (id) => pageExp.byId("pg-root").all((n) => n.attrs.id === id)[0];
  gE("ns-noid_amount").value = "5";
  gE("ns-eth_amount").value = "0.001";
  await gE("ns-go").click();
  await pageExp.flush();
  assert.match(textOf(pageExp.byId("pg-card")), /Setting up swap…/);
  const graceTimer = timers.find((t) => t.ms >= 10_000 && t.ms <= 13_000);
  assert.ok(graceTimer, "opening grace scheduled an expiry timer");
  graceTimer.fn();
  assert.match(textOf(pageExp.byId("pg-card")), /initializing swap folder/, "grace expiry re-renders real error cleanly");
});

test("M12 operator.js: permanent HTTP 401/403/404/500 surfaces immediately on background poll, and 6+ transient failures escalate reconnect banner to danger", async () => {
  let runMode = "ok";
  const summary = F.summary({ swap: F.SWAP_A, active: true, phase: "funding_final" });
  const runBody = F.runPayload("alice", {
    phase: "funding_final",
    program: { swap: null, own_noid: MY_NOID },
    wallet: {
      roles: {
        alice: {
          swap_file: true,
          addresses_file: true,
          status: { at: NOW, age_s: 5, ok: true, show: true, problems: [], noid: { address: MY_NOID, plain_micronoid: "5009000", amount_micronoid: "5000000", fee_reserve_micronoid: "9000", need_micronoid: "5009000", covers: true }, eth: { address: TEST_ETH, required_wei: "1000000000000000", reserve_wei: "1000000000000000", amount_wei: "0", balance_wei: "2000000000000000", shortfall_wei: "0", covered: true, key_checked: true } },
        },
        bob: {},
      },
    },
    autopilot: {
      alice: { available: true, on: true, terms_changed: false, expected_typed: "5 NOID", gets_text: "0.001 ETH", statements: [], needs_you: [], wallet: true, payouts: { noid: MY_NOID, eth: TEST_ETH } },
      bob: null,
    },
  });
  const page = await loadPage({
    fetch: (url) => {
      if (url.startsWith("/api/program")) return { status: 200, body: F.prog({ swaps: [summary] }) };
      if (url.startsWith("/api/run")) {
        if (runMode === "503") return { status: 503, body: { error: "busy" } };
        if (runMode === "401") return { status: 401, body: { error: "unauthorized" } };
        return { status: 200, body: runBody };
      }
      return { status: 404, body: { error: "not found" } };
    },
  });
  await page.byId("pg-root").all((n) => n.tag === "button" && n.className.includes("pg-row"))[0].click();
  await page.flush();
  const poll = page.intervals.find((x) => x.ms === 4000);

  // 3..5 transient 503 failures show info reconnect banner; 6th escalates to danger alert
  runMode = "503";
  for (let i = 0; i < 3; i++) {
    await poll.f();
    await page.flush();
  }
  const b3 = page.byId("pg-swapbar").querySelector(".poll-reconnect");
  assert.ok(b3 && b3.className.includes("info"), "3 failures show info reconnect banner");
  for (let i = 0; i < 3; i++) {
    await poll.f();
    await page.flush();
  }
  const b6 = page.byId("pg-swapbar").querySelector(".poll-reconnect");
  assert.ok(b6 && b6.className.includes("danger"), "6 failures escalate reconnect banner to danger");
  assert.match(textOf(b6), /Lost connection to local program — displayed state may be stale\./);

  // Recovery clears banner, then permanent 401 surfaces immediately on first miss
  runMode = "ok";
  await poll.f();
  await page.flush();
  assert.equal(page.byId("pg-swapbar").querySelector(".poll-reconnect"), null);

  runMode = "401";
  await poll.f();
  await page.flush();
  assert.match(textOf(page.byId("pg-card")), /unauthorized/, "permanent HTTP 401 surfaces immediately on background poll");
});

test("M12 operator.js: pollFailures >= 3 surfaces non-destructive reconnect banner on list, form (preserving typed input), and practice screens", async () => {
  let progMode = "ok";
  let pracMode = "ok";
  const page = await loadPage({
    fetch: (url) => {
      if (url.startsWith("/api/program")) {
        if (progMode === "503") return { status: 503, body: { error: "busy" } };
        return { status: 200, body: F.prog({ form: FULL_FORM, swaps: [F.summary({ swap: F.SWAP_A, active: true, phase: "created" })] }) };
      }
      if (url.startsWith("/api/settings")) {
        return { status: 200, body: { ok: true, settings: BASE_SETTINGS, payout_history: [], payout_history_state: "ok" } };
      }
      if (url.startsWith("/api/practice")) {
        if (pracMode === "503") return { status: 503, body: { error: "busy" } };
        return { status: 200, body: { enabled: true, session: null, scenarios: [] } };
      }
      return { status: 404, body: { error: "not found" } };
    },
  });
  const poll = page.intervals.find((x) => x.ms === 4000);
  const tickPolls = async (n) => {
    for (let i = 0; i < n; i++) {
      await poll.f();
      await page.flush();
    }
  };

  // 1. List screen: 3 transient failures show .poll-reconnect info banner; recovery clears it
  progMode = "503";
  await tickPolls(3);
  const listBanner = page.byId("pg-root").querySelector(".poll-reconnect");
  assert.ok(listBanner && listBanner.className.includes("info"), "list screen shows reconnect banner at 3 failures");
  progMode = "ok";
  await tickPolls(1);
  assert.equal(page.byId("pg-root").querySelector(".poll-reconnect"), null, "list screen clears reconnect banner on recovery");

  // 2. Form screen (New swap): 3 transient failures show .poll-reconnect WITHOUT wiping typed input
  await page.byId("pg-new").click();
  await page.flush();
  const amtInput = page.byId("pg-root").all((n) => n.attrs.id === "ns-noid_amount")[0];
  assert.ok(amtInput);
  amtInput.value = "12.5";
  progMode = "503";
  await tickPolls(3);
  const formBanner = page.byId("pg-root").querySelector(".poll-reconnect");
  assert.ok(formBanner && formBanner.className.includes("info"), "form screen shows reconnect banner at 3 failures");
  assert.equal(page.byId("pg-root").all((n) => n.attrs.id === "ns-noid_amount")[0].value, "12.5", "typed form input preserved");
  progMode = "ok";
  await tickPolls(1);
  assert.equal(page.byId("pg-root").querySelector(".poll-reconnect"), null, "form screen clears reconnect banner on recovery");
  assert.equal(page.byId("pg-root").all((n) => n.attrs.id === "ns-noid_amount")[0].value, "12.5", "typed form input still preserved after recovery");

  // 3. Practice screen: 3 transient failures show .poll-reconnect banner
  const pracBtn = page.byId("pg-bar").all((n) => n.tag === "button" && textOf(n).includes("Practice"))[0];
  if (pracBtn) {
    await pracBtn.click();
    await page.flush();
    pracMode = "503";
    await tickPolls(3);
    const pracBanner = page.byId("pg-root").querySelector(".poll-reconnect");
    assert.ok(pracBanner && pracBanner.className.includes("info"), "practice screen shows reconnect banner at 3 failures");
    pracMode = "ok";
    await tickPolls(1);
    assert.equal(page.byId("pg-root").querySelector(".poll-reconnect"), null, "practice screen clears reconnect banner on recovery");
  }
});

test("M12 final sign-off: permanent HTTP 500/401 error renders alert banner on pgForm (preserving typed input & clean children[0] when clear) and on loaded practice screen", async () => {
  let progMode = "ok";
  let pracMode = "ok";
  const page = await loadPage({
    fetch: (url) => {
      if (url.startsWith("/api/program")) {
        if (progMode === "500") return { status: 500, body: { error: "the program could not answer this request" } };
        if (progMode === "401") return { status: 401, body: { error: "bad token" } };
        return { status: 200, body: F.prog({ swaps: [F.SWAP_A], practice: true }) };
      }
      if (url.startsWith("/api/practice")) {
        if (pracMode === "500") return { status: 500, body: { error: "practice backend error" } };
        return { status: 200, body: { enabled: true, session: null, scenarios: [] } };
      }
      return { status: 404, body: { error: "not found" } };
    },
  });
  const poll = page.intervals.find((x) => x.ms === 4000);

  // 1. Form screen (New swap): permanent HTTP 500 surfaces inside .pg-form-poll-slot WITHOUT wiping typed input
  await page.byId("pg-new").click();
  await page.flush();
  const root = page.byId("pg-root");
  assert.equal(root.querySelector(".pg-form-poll-slot"), null, "no poll slot when healthy");
  const formFirstChild = root.children[0];
  const amtInput = root.all((n) => n.attrs.id === "ns-noid_amount")[0];
  assert.ok(amtInput);
  amtInput.value = "42.5";

  progMode = "500";
  await poll.f();
  await page.flush();
  const slot = root.querySelector(".pg-form-poll-slot");
  assert.ok(slot, "permanent error creates .pg-form-poll-slot above form");
  assert.match(textOf(slot), /The last read failed: the program could not answer this request/);
  assert.equal(root.all((n) => n.attrs.id === "ns-noid_amount")[0].value, "42.5", "typed form input preserved on HTTP 500");

  // Recovery removes .pg-form-poll-slot and restores root.children[0] === form node
  progMode = "ok";
  await poll.f();
  await page.flush();
  assert.equal(root.querySelector(".pg-form-poll-slot"), null, "slot removed on recovery");
  assert.equal(root.children[0], formFirstChild, "root.children[0] restored to form node");
  assert.equal(root.all((n) => n.attrs.id === "ns-noid_amount")[0].value, "42.5");

  // 2. Loaded practice screen: permanent HTTP 500 surfaces alert banner above loaded practice UI
  const pracBtn = page.byId("pg-bar").all((n) => n.tag === "button" && textOf(n).includes("Practice"))[0];
  assert.ok(pracBtn, "Practice button exists");
  await pracBtn.click();
  await page.flush();
  pracMode = "500";
  await poll.f();
  await page.flush();
  const pracAlerts = root.all((n) => n.tag === "p" && n.attrs.role === "alert" && n.className.includes("attn"));
  assert.ok(pracAlerts.some((n) => /The last read failed: practice backend error/.test(textOf(n))), "HTTP 500 surfaces on loaded practice screen");
});
