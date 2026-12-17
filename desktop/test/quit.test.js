"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFakeElectron } = require("./fake-electron");
const { createQuitGuard, quitText, formatNoid, formatEth, formatToken, formatSol, lineFor } = require("../lib/quit");
const { tooltipFor } = require("../lib/tray");
const { createKeepAwake } = require("../lib/keepawake");
const { createLoginItem } = require("../lib/loginitem");

const ID1 = "1".repeat(32);
const ID2 = "2".repeat(32);
const alice = { swap_id: ID1, role: "alice", phase: "funded", active: true, in_contract: true, coins: { noid_micronoid: "5000000", eth_wei: null }, until_unix: null, until_text: "about 14:20", needs_you: false };
const bob = { swap_id: ID2, role: "bob", phase: "locked", active: true, in_contract: true, coins: { noid_micronoid: null, eth_wei: "1000000000000000" }, until_unix: null, until_text: null, needs_you: false };

const tick = () => new Promise((r) => setImmediate(r));

test("amount formats", () => {
  assert.equal(formatNoid("5000000"), "5");
  assert.equal(formatNoid("1500000"), "1.5");
  assert.equal(formatNoid("1"), "0.000001");
  assert.equal(formatNoid(null), null);
  assert.equal(formatNoid("5.0"), null);
  assert.equal(formatEth("1000000000000000"), "0.001");
  assert.equal(formatEth("1000000000000000000"), "1");
  assert.equal(formatEth("x"), null);
  assert.equal(formatToken("25000000"), "25");
  assert.equal(formatToken("12500000"), "12.5");
  assert.equal(formatToken("1"), "0.000001");
  assert.equal(formatToken(null), null);
  assert.equal(formatSol("1500000000"), "1.5");
  assert.equal(formatSol("1000000000"), "1");
  assert.equal(formatSol("1"), "0.000000001");
  assert.equal(formatSol("0"), "0");
  assert.equal(formatSol(null), null);
  assert.equal(formatSol("1.5"), null);
  assert.equal(formatSol("-1"), null);
});

test("ERC-20 Bob swaps show You sell USDT/USDC and format token_amount (from coins.asset or top-level asset)", () => {
  const bobUsdt = { swap_id: ID2, role: "bob", phase: "locked", active: true, in_contract: true, coins: { noid_micronoid: null, eth_wei: null, asset: "USDT", token_amount: "25000000" }, until_unix: null, until_text: "about 15:10", needs_you: false };
  const bobUsdc = { swap_id: ID1, role: "bob", asset: "USDC", phase: "locked", active: true, in_contract: false, coins: { noid_micronoid: null, eth_wei: null, token_amount: "12500000" }, until_unix: null, until_text: "about 16:00", needs_you: false };
  assert.equal(lineFor(bobUsdt), "You sell USDT: 25 USDT in the contract until about 15:10");
  assert.equal(lineFor(bobUsdc), "You sell USDC: 12.5 USDC committed to this swap until about 16:00");
  const bobNoAmt = { swap_id: ID2, role: "bob", asset: "USDT", phase: "locked", active: true, in_contract: true, coins: { eth_wei: null, token_amount: null }, until_text: "about 17:00" };
  assert.equal(lineFor(bobNoAmt), "You sell USDT: coins in the contract until about 17:00");
});

test("the quit text names every swap at stake and until when", () => {
  const t = quitText([alice, bob, { ...alice, active: false }]);
  assert.match(t.message, /2 swaps/);
  assert.match(t.detail, /You sell NOID: 5 NOID in the contract until about 14:20/);
  assert.match(t.detail, /You sell ETH: 0\.001 ETH in the contract until a time the program cannot read now/);
  assert.equal(t.detail.split("\n").filter((l) => l.startsWith("You sell")).length, 2);
  const unix = quitText([{ ...alice, until_text: null, until_unix: Date.UTC(2026, 10, 18, 14, 20) / 1000 }]);
  assert.match(unix.detail, /until about \d\d:\d\d/);
  const nocoin = quitText([{ ...alice, coins: { noid_micronoid: null, eth_wei: null }, in_contract: false }]);
  assert.match(nocoin.detail, /coins committed to this swap/);
});

test("quit with an active swap asks first: Keep running keeps the program", async () => {
  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const g = createQuitGuard({ electron, getList: () => [alice, bob] });
  g.install();
  electron.app.quit();
  await tick();
  assert.equal(electron.dialog.boxes.length, 1);
  const box = electron.dialog.boxes[0];
  assert.deepEqual(box.buttons, ["Keep running", "Quit anyway"]);
  assert.equal(box.defaultId, 0);
  assert.equal(box.cancelId, 0);
  assert.match(box.detail, /You sell NOID/);
  assert.match(box.detail, /You sell ETH/);
  assert.equal(electron.app.exitCode, undefined);
  assert.equal(g.isConfirmed(), false);
  assert.equal(electron.calls.filter((c) => c.name === "quit").length, 1, "the app was not told to quit again");
});

test("Quit anyway lets the second quit through", async () => {
  const electron = createFakeElectron({ messageBoxAnswers: [1] });
  let accepted = 0;
  const g = createQuitGuard({ electron, getList: () => [alice], onAccepted: () => accepted++ });
  g.install();
  electron.app.quit();
  await tick();
  assert.equal(g.isConfirmed(), true);
  assert.equal(electron.calls.filter((c) => c.name === "quit").length, 2);
  assert.ok(accepted >= 1);
});

test("a second quit while the dialog is open does not open another", async () => {
  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const g = createQuitGuard({ electron, getList: () => [alice] });
  g.install();
  electron.app.quit();
  electron.app.quit();
  await tick();
  assert.equal(electron.dialog.boxes.length, 1);
});

test("with no active swap, quit is not asked", () => {
  const electron = createFakeElectron();
  let accepted = 0;
  const g = createQuitGuard({ electron, getList: () => [{ ...alice, active: false }], onAccepted: () => accepted++ });
  g.install();
  electron.app.quit();
  assert.equal(electron.dialog.boxes.length, 0);
  assert.equal(accepted, 1);
});

test("the system's own shutdown is not blocked", () => {
  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const g = createQuitGuard({ electron, getList: () => [alice] });
  g.install();
  g.markSystemShutdown();
  let prevented = false;
  g.beforeQuit({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, false);
  assert.equal(electron.dialog.boxes.length, 0);
});

test("the dialog is a child of the window when one is shown", async () => {
  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const parent = { isVisible: () => true };
  const g = createQuitGuard({ electron, getList: () => [alice], getWindow: () => parent });
  g.install();
  electron.app.quit();
  await tick();
  assert.equal(electron.dialog.boxes.length, 1);
});

test("Solana swaps format native SOL and SPL USDC/USDT cleanly in lineFor and quitText", () => {
  const bobSol = { swap_id: "sol:s1", chain: "solana", role: "bob", asset: "SOL", phase: "sol_locked", active: true, in_contract: true, coins: { noid_micronoid: null, asset: "SOL", sol_lamports: "1500000000" }, until_unix: null, until_text: "about 14:30", needs_you: false };
  const bobSolUnits = { swap_id: "sol:s2", chain: "solana", role: "bob", asset: "SOL", phase: "created", active: true, in_contract: false, coins: { noid_micronoid: null, asset: "SOL", sol_units: "250000000" }, until_unix: null, until_text: "about 15:00", needs_you: true };
  const aliceSol = { swap_id: "sol:s3", chain: "solana", role: "alice", asset: "SOL", phase: "noid_funded", active: true, in_contract: true, coins: { noid_micronoid: "5000000", asset: "SOL", sol_lamports: null }, until_unix: null, until_text: "about 18:00", needs_you: false };
  const bobUsdc = { swap_id: "sol:s4", chain: "solana", role: "bob", asset: "USDC", phase: "sol_locked", active: true, in_contract: true, coins: { noid_micronoid: null, asset: "USDC", token_amount: "25000000" }, until_unix: null, until_text: "about 15:10", needs_you: false };
  const bobUsdtUnits = { swap_id: "sol:s5", chain: "solana", role: "bob", asset: "USDT", phase: "created", active: true, in_contract: false, coins: { noid_micronoid: null, asset: "USDT", sol_units: "12500000" }, until_unix: null, until_text: "about 16:00", needs_you: true };
  const aliceUsdc = { swap_id: "sol:s6", chain: "solana", role: "alice", asset: "USDC", phase: "created", active: true, in_contract: false, coins: { noid_micronoid: "7500000", asset: "USDC", token_amount: null }, until_unix: null, until_text: "about 19:00", needs_you: true };
  const bobSolBad = { swap_id: "sol:s7", chain: "solana", role: "bob", asset: "SOL", phase: "sol_locked", active: true, in_contract: true, coins: { asset: "SOL", sol_lamports: null }, until_unix: null, until_text: "about 17:00", needs_you: false };

  assert.equal(lineFor(bobSol), "You sell SOL: 1.5 SOL in the contract until about 14:30");
  assert.equal(lineFor(bobSolUnits), "You sell SOL: 0.25 SOL committed to this swap until about 15:00");
  assert.equal(lineFor(aliceSol), "You sell NOID: 5 NOID in the contract until about 18:00");
  assert.equal(lineFor(bobUsdc), "You sell USDC: 25 USDC in the contract until about 15:10");
  assert.equal(lineFor(bobUsdtUnits), "You sell USDT: 12.5 USDT committed to this swap until about 16:00");
  assert.equal(lineFor(aliceUsdc), "You sell NOID: 7.5 NOID committed to this swap until about 19:00");
  assert.equal(lineFor(bobSolBad), "You sell SOL: coins in the contract until about 17:00");

  const t = quitText([bobSol, aliceSol, bobUsdc, { ...bobSol, swap_id: "sol:done", phase: "settled", active: false, in_contract: false }]);
  assert.match(t.message, /3 swaps/);
  assert.match(t.detail, /You sell SOL: 1\.5 SOL in the contract until about 14:30/);
  assert.match(t.detail, /You sell NOID: 5 NOID in the contract until about 18:00/);
  assert.match(t.detail, /You sell USDC: 25 USDC in the contract until about 15:10/);
  assert.equal(t.detail.split("\n").filter((l) => l.startsWith("You sell")).length, 3);
});

test("quit guard, tray tooltip, keep-awake, and login item handle active vs ended Solana swaps", async () => {
  const activeSol = { swap_id: "sol:live-1", chain: "solana", role: "bob", asset: "SOL", phase: "sol_locked", active: true, in_contract: true, coins: { noid_micronoid: null, asset: "SOL", sol_lamports: "2000000000" }, until_unix: null, until_text: "about 14:45", needs_you: false };
  const endedSol = { swap_id: "sol:done-1", chain: "solana", role: "bob", asset: "SOL", phase: "settled", active: false, in_contract: false, coins: { noid_micronoid: null, asset: "SOL", sol_lamports: "2000000000" }, until_unix: null, until_text: null, needs_you: false };

  // Active Solana swap blocks quit and activates tray/keep-awake/login-item
  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const g = createQuitGuard({ electron, getList: () => [activeSol] });
  g.install();
  electron.app.quit();
  await tick();
  assert.equal(electron.dialog.boxes.length, 1);
  assert.match(electron.dialog.boxes[0].detail, /You sell SOL: 2 SOL in the contract until about 14:45/);
  assert.equal(tooltipFor([activeSol, endedSol]), "No1d Swap: 1 active swap");

  const ka = createKeepAwake({ powerSaveBlocker: electron.powerSaveBlocker });
  ka.update([activeSol]);
  assert.equal(ka.held(), true);
  ka.update([endedSol]);
  assert.equal(ka.held(), false);

  const li = createLoginItem({ app: electron.app, platform: "darwin", execPath: "/app", isPackaged: true });
  li.update([activeSol]);
  assert.equal(li.current(), true);
  li.update([endedSol]);
  assert.equal(li.current(), false);

  // Ended Solana swap does NOT block quit
  const electron2 = createFakeElectron();
  let accepted = 0;
  const g2 = createQuitGuard({ electron: electron2, getList: () => [endedSol], onAccepted: () => accepted++ });
  g2.install();
  electron2.app.quit();
  assert.equal(electron2.dialog.boxes.length, 0);
  assert.equal(accepted, 1);
});

test("BSC 18-dec ERC-20 quit guard formats 10 USDT cleanly (never 10000000000000 USDT) and Polygon/BSC native swaps show POL/BNB", async () => {
  assert.equal(formatToken("10000000000000000000", 18), "10");
  assert.equal(formatToken("12500000000000000000", 18), "12.5");
  assert.equal(formatToken("1", 18), "0.000000000000000001");
  assert.equal(formatToken("25000000", 6), "25");

  const bscUsdt = {
    swap_id: ID1,
    profile: "bsc",
    role: "bob",
    asset: "USDT",
    token_decimals: 18,
    phase: "locked",
    active: true,
    in_contract: true,
    coins: { noid_micronoid: null, eth_wei: null, asset: "USDT", token_decimals: 18, token_amount: "10000000000000000000" },
    until_unix: null,
    until_text: "about 15:00",
    needs_you: false,
  };
  const bscUsdcProfileFallback = {
    swap_id: ID2,
    profile: "bsc",
    role: "bob",
    asset: "USDC",
    phase: "locked",
    active: true,
    in_contract: false,
    coins: { noid_micronoid: null, eth_wei: null, asset: "USDC", token_amount: "10000000000000000000" },
    until_unix: null,
    until_text: "about 15:30",
    needs_you: false,
  };
  const polyPol = {
    swap_id: "3".repeat(32),
    profile: "polygon",
    role: "bob",
    asset: "POL",
    phase: "locked",
    active: true,
    in_contract: true,
    coins: { noid_micronoid: null, eth_wei: "10000000000000000000", asset: "POL" },
    until_unix: null,
    until_text: "about 16:00",
    needs_you: false,
  };
  const bscBnb = {
    swap_id: "4".repeat(32),
    profile: "bsc",
    role: "bob",
    asset: "BNB",
    phase: "locked",
    active: true,
    in_contract: true,
    coins: { noid_micronoid: null, eth_wei: "500000000000000000", asset: "BNB" },
    until_unix: null,
    until_text: "about 16:15",
    needs_you: false,
  };
  const polyProfileOnly = {
    swap_id: "5".repeat(32),
    profile: "polygon-amoy",
    role: "bob",
    phase: "locked",
    active: true,
    in_contract: false,
    coins: { noid_micronoid: null, eth_wei: "2000000000000000000" },
    until_unix: null,
    until_text: "about 16:30",
    needs_you: false,
  };

  assert.equal(lineFor(bscUsdt), "You sell USDT: 10 USDT in the contract until about 15:00");
  assert.doesNotMatch(lineFor(bscUsdt), /10000000000000/);
  assert.equal(lineFor(bscUsdcProfileFallback), "You sell USDC: 10 USDC committed to this swap until about 15:30");
  assert.equal(lineFor(polyPol), "You sell POL: 10 POL in the contract until about 16:00");
  assert.equal(lineFor(bscBnb), "You sell BNB: 0.5 BNB in the contract until about 16:15");
  assert.equal(lineFor(polyProfileOnly), "You sell POL: 2 POL committed to this swap until about 16:30");

  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const g = createQuitGuard({ electron, getList: () => [bscUsdt, polyPol, bscBnb] });
  g.install();
  electron.app.quit();
  await tick();
  assert.equal(electron.dialog.boxes.length, 1);
  assert.match(electron.dialog.boxes[0].detail, /You sell USDT: 10 USDT in the contract/);
  assert.match(electron.dialog.boxes[0].detail, /You sell POL: 10 POL in the contract/);
  assert.match(electron.dialog.boxes[0].detail, /You sell BNB: 0\.5 BNB in the contract/);
  assert.doesNotMatch(electron.dialog.boxes[0].detail, /You sell ETH|10000000000000/);
});

test("audit H5: quit confirmation formats active BTC swaps (Alice and Bob) and blocks quit while active", async () => {
  const { formatBtc } = require("../lib/quit");
  assert.equal(formatBtc("15000000"), "0.15");
  assert.equal(formatBtc("100000000"), "1");
  assert.equal(formatBtc("1"), "0.00000001");
  assert.equal(formatBtc("not-a-num"), null);

  const btcBob = {
    swap_id: "btc:bob-swap-1",
    chain: "bitcoin",
    profile: "btc-signet",
    role: "bob",
    asset: "BTC",
    phase: "btc_locked",
    active: true,
    in_contract: true,
    coins: { noid_micronoid: null, asset: "BTC", btc_sats: "15000000" },
    until_unix: null,
    until_text: "about 14:20",
    needs_you: false,
  };
  const btcAlice = {
    swap_id: "btc:alice-swap-1",
    chain: "bitcoin",
    profile: "btc-signet",
    role: "alice",
    asset: "BTC",
    phase: "noid_funded",
    active: true,
    in_contract: true,
    coins: { noid_micronoid: "5000000", asset: "BTC", btc_sats: null },
    until_unix: null,
    until_text: "about 15:45",
    needs_you: false,
  };
  assert.equal(lineFor(btcBob), "You sell BTC: 0.15 BTC in the contract until about 14:20");
  assert.equal(lineFor(btcAlice), "You sell NOID: 5 NOID in the contract until about 15:45");

  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  const g = createQuitGuard({ electron, getList: () => [btcBob, btcAlice] });
  g.install();
  electron.app.quit();
  await tick();
  assert.equal(electron.dialog.boxes.length, 1);
  assert.equal(electron.dialog.boxes[0].message, "2 swaps are still running.");
  assert.match(electron.dialog.boxes[0].detail, /You sell BTC: 0\.15 BTC in the contract until about 14:20/);
  assert.match(electron.dialog.boxes[0].detail, /You sell NOID: 5 NOID in the contract until about 15:45/);
});
