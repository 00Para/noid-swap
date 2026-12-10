"use strict";
// v0.8.0 P1: Provide Liquidity control in main. Draft validation (ETH L1 sell-noid only), paths under <data>/maker, power pauses.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { EventEmitter } = require("events");
const mc = require("../lib/makercontrol");

const good = { network: "sepolia", assets: ["USDC", "ETH"], budgetNoid: "250", perSwapCapNoid: "12.5", spreadBps: 80, coldRecoveryAddress: "a".repeat(64) };

test("validateDraft accepts ETH L1 sell-noid and normalizes amounts", () => {
  const d = mc.validateDraft(good);
  assert.deepEqual(d.assets, ["ETH", "USDC"]);
  assert.equal(d.budgetMicro, "250000000");
  assert.equal(d.capMicro, "12500000");
});

test("validateDraft refuses buy-noid, other chains or assets, a cap above the budget and unknown keys", () => {
  assert.throws(() => mc.validateDraft({ ...good, side: "buy-noid" }), /selling NOID only/);
  assert.throws(() => mc.validateDraft({ ...good, network: "base" }), /network/);
  assert.throws(() => mc.validateDraft({ ...good, assets: ["SOL"] }), /ETH, USDC and USDT only/);
  assert.throws(() => mc.validateDraft({ ...good, perSwapCapNoid: "300" }), /at most the budget/);
  assert.throws(() => mc.validateDraft({ ...good, extra: 1 }), /unknown setting/);
  assert.throws(() => mc.validateDraft({ ...good, spreadBps: 5 }), /spread/);
});

test("makerPaths keeps everything under <data>/maker", () => {
  const p = mc.makerPaths(path.join("x", "data"));
  for (const v of Object.values(p)) assert.ok(v.startsWith(path.join("x", "data", "maker")));
  assert.equal(mc.microText("12500000"), "12.5");
});

test("power events pause new offers at once; resume waits for recovery", () => {
  const ctl = mc.createMakerControl({ dataDir: "/nonexistent", noid: () => ({ remote: true }), vault: {}, makeDirs() {} });
  const pm = new EventEmitter();
  pm.isOnBatteryPower = () => true;
  ctl.attachPower(pm);
  assert.deepEqual(ctl.status().paused, ["battery"]);
  pm.emit("suspend");
  pm.emit("lock-screen");
  assert.deepEqual(ctl.status().paused, ["battery", "locked", "suspend"]);
  pm.emit("resume"); // no host status yet: still held until recovery has run
  assert.ok(ctl.status().paused.includes("suspend"));
  assert.equal(ctl.status().quoting, false);
  assert.ok(ctl.status().remoteCaps);
});

test("unsafe notice blocks resuming new offers", () => {
  const ctl = mc.createMakerControl({ dataDir: "/nonexistent", noid: () => ({ remote: false }), vault: {}, updateStatus: () => ({ unsafeForNewSwaps: true }) });
  ctl.checkUnsafe();
  assert.deepEqual(ctl.status().paused, ["unsafe_notice"]);
  assert.throws(() => ctl.resumeNewOffers(), /security notice/);
});
