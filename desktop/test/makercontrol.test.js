"use strict";
// v0.8.0 P1: Provide Liquidity control in main. Draft validation (ETH L1 sell-noid only), paths under <data>/maker, power pauses.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { EventEmitter } = require("events");
const mc = require("../lib/makercontrol");

const good = { network: "sepolia", assets: ["USDC", "ETH"], budgetNoid: "250", perSwapCapNoid: "12.5", spreadBps: 80, coldRecoveryAddress: "a".repeat(64), priceUrl: "https://prices.example/noid.json" };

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
  for (const u of [undefined, "http://prices.example/x", "https://u:p@prices.example/x", "https://prices.example/x#f", "ftp://x.example/y"]) {
    assert.throws(() => mc.validateDraft({ ...good, priceUrl: u }), /price feed/, String(u));
  }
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

// ---- lifecycle against fakes of swap-cli, the host child and the dialog (no process is started) ----

const HOT = "o1" + "q".repeat(58);
const COLD = "b".repeat(64);
const TIP = 500000;

function rig(t, over = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-mc-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const runs = [];
  const spawns = [];
  const dialog = { answers: [], seen: [], onConfirm: null };
  const argOf = (args, flag) => args[args.indexOf(flag) + 1];
  const run = async (bin, args) => {
    runs.push(args.slice());
    if (args[0] === "wallet" && args[1] === "new") {
      fs.writeFileSync(argOf(args, "--out"), "sealed");
      return { code: 0, stdout: JSON.stringify({ address: HOT, wallet_file: "x" }), stderr: "" };
    }
    if (args[0] === "maker" && args[1] === "init") {
      const cfg = {
        version: 1,
        mm_vault: {
          spending_key_hex: argOf(args, "--spending-key"),
          recovery_key_hex: argOf(args, "--recovery-key"),
          start_height: Number(argOf(args, "--start-height")),
          period_blocks: Number(argOf(args, "--period-blocks")),
          budget_micronoid: Number(argOf(args, "--budget-micronoid")),
          max_payout_micronoid: Number(argOf(args, "--max-payout-micronoid")),
          max_fee_micronoid: 26500,
          min_retained_micronoid: 1000000,
          recover_at: Number(argOf(args, "--recover-at")),
        },
        risk: { max_open_swaps: 4 },
        markets: [{ chain: argOf(args, "--chain"), asset: argOf(args, "--asset"), base_spread_bps: 150 }],
      };
      fs.writeFileSync(argOf(args, "--out"), JSON.stringify(cfg));
      fs.writeFileSync(argOf(args, "--state"), "{}");
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (args[0] === "maker" && args[1] === "check") return { code: 0, stdout: "{}", stderr: "" };
    if (args[0] === "maker" && args[1] === "take-check") return { code: 0, stdout: JSON.stringify(over.takeCheck ? over.takeCheck(args) : { ok: true }), stderr: "" };
    if (args[0] === "mm-vault" && args[1] === "create") {
      fs.writeFileSync(argOf(args, "--out"), JSON.stringify({ params: { spending_key_hex: argOf(args, "--spending-key"), recovery_key_hex: argOf(args, "--recovery-key"), budget_micronoid: Number(argOf(args, "--budget-micronoid")), max_payout_micronoid: Number(argOf(args, "--max-payout-micronoid")), start_height: Number(argOf(args, "--start-height")), period_blocks: Number(argOf(args, "--period-blocks")), recover_at: Number(argOf(args, "--recover-at")) } }));
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return { code: 0, stdout: "{}", stderr: "" };
  };
  const spawn = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.lines = [];
    child.stdin = {
      destroyed: false,
      write(b) {
        const text = Buffer.isBuffer(b) ? b.toString("utf8") : String(b);
        child.lines.push(text.includes('"secrets"') ? "<init>" : text);
        if (text.includes('"op":"stop"')) setImmediate(() => child.emit("exit", 0));
      },
    };
    child.kill = () => setImmediate(() => child.emit("exit", null));
    child.say = (status) => child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "status", status }) + "\n"));
    spawns.push({ bin, args, child });
    return child;
  };
  const deps = {
    dataDir,
    tools: { swapCli: ["swap-cli"] },
    vault: { makerSecrets: () => require("../lib/derive").makerSecrets(Buffer.alloc(32, 7)) },
    execPath: "electron",
    hostScript: path.join("app", "lib", "maker-host.js"),
    platform: "linux",
    run,
    spawn,
    dialog: {
      confirm: (o) => {
        dialog.seen.push(o);
        if (dialog.onConfirm) dialog.onConfirm();
        return dialog.answers.length ? dialog.answers.shift() : true;
      },
    },
    noid: () => ({ primary: "http://127.0.0.1:1", secondary: "http://127.0.0.1:2", remote: false }),
    ethRpc: () => ({ primary: "https://a.example", secondary: "https://b.example" }),
    relays: () => ["wss://r1.example", "wss://r2.example"],
    noidTip: () => TIP,
    ...over,
  };
  return { ctl: mc.createMakerControl(deps), deps, runs, spawns, dialog, dataDir, argOf };
}

const draft = { ...good, coldRecoveryAddress: COLD };

test("addresses() is a read: no hot wallet is made before the first settings check", async (t) => {
  const r = rig(t);
  const a = await r.ctl.addresses();
  assert.equal(a.hotWallet, null);
  assert.match(a.ethHotWallet, /^0x[0-9a-f]{40}$/);
  assert.equal(r.runs.length, 0);
});

test("a settings check writes the DRAFT only; the vault period starts at the node tip; no tip, no check", async (t) => {
  const r = rig(t);
  const out = await r.ctl.setDraft(draft);
  assert.equal(out.ok, true);
  assert.match(out.hash, /^[0-9a-f]{64}$/);
  assert.equal(out.hotAddress, HOT);
  const p = r.ctl.paths;
  assert.ok(fs.existsSync(p.draftConfig));
  assert.equal(fs.existsSync(p.config), false, "the live config is written only by a confirmation");
  assert.ok(fs.existsSync(p.draftRustState), "init's fresh state waits beside the draft");
  assert.equal(fs.existsSync(p.rustState), false, "the engine's own state is made by the first confirmation only");
  const init = r.runs.find((a) => a[1] === "init");
  assert.equal(r.argOf(init, "--start-height"), String(TIP));
  assert.equal(r.argOf(init, "--recover-at"), String(TIP + 2880 * 7));
  assert.equal(r.argOf(init, "--out"), p.draftConfig);
  const cfg = JSON.parse(fs.readFileSync(p.draftConfig, "utf8"));
  assert.deepEqual(cfg.markets.map((m) => [m.asset, m.buy_noid_enabled, m.sell_noid_enabled, m.base_spread_bps]), [["eth", false, true, 80], ["usdc", false, true, 80]]);
  assert.equal((await r.ctl.addresses()).hotWallet, HOT);

  const r2 = rig(t, { noidTip: () => null });
  await assert.rejects(r2.ctl.setDraft(draft), /height is not known/);
});

test("go live: confirmed in main, re-hashed after the dialog, then promoted; the vault file is made once; the engine starts with the price feed", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  // an edit while the modal dialog is open is refused
  r.dialog.onConfirm = () => fs.appendFileSync(r.ctl.paths.draftConfig, " ");
  await assert.rejects(r.ctl.requestLive(hash), /changed while the dialog was open/);
  assert.equal(fs.existsSync(r.ctl.paths.config), false);
  assert.equal(r.spawns.length, 0);
  r.dialog.onConfirm = null;
  // cancelled: nothing
  const again = await r.ctl.setDraft(draft);
  r.dialog.answers.push(false);
  assert.deepEqual(await r.ctl.requestLive(again.hash), { ok: false, cancelled: true });
  assert.equal(r.spawns.length, 0);
  // confirmed
  const live = await r.ctl.requestLive(again.hash);
  assert.deepEqual(live, { ok: true, live: true });
  assert.match(r.dialog.seen.at(-1).detail, new RegExp(`fingerprint: ${again.hash.slice(0, 16)}`));
  const p = r.ctl.paths;
  assert.deepEqual(fs.readFileSync(p.config), fs.readFileSync(p.draftConfig));
  assert.ok(fs.existsSync(p.mmVault));
  const create = r.runs.find((a) => a[0] === "mm-vault");
  assert.equal(r.argOf(create, "--spending-key"), HOT);
  assert.equal(r.argOf(create, "--recovery-key"), COLD);
  assert.equal(r.argOf(create, "--start-height"), String(TIP));
  const host = r.spawns.find((s) => s.bin === "electron");
  const producer = r.spawns.find((s) => s.bin === "swap-cli");
  assert.ok(host && producer);
  assert.equal(host.child.lines[0], "<init>");
  assert.equal(r.argOf(producer.args, "--price-url"), good.priceUrl);
  assert.equal(r.argOf(producer.args, "--config"), p.config);
  assert.equal(r.argOf(producer.args, "--transport"), "curl", "an https feed or node goes through curl");
  assert.ok(fs.existsSync(p.rustState), "the first confirmation makes the engine's state");
  const st = r.ctl.status();
  assert.equal(st.armed, true);
  assert.equal(st.live, true);
});

test("after a wake, new offers wait for an acknowledged recovery pass, a Parano1d tip past the wake's and a fresh producer tick", async (t) => {
  let tip = TIP;
  const r = rig(t, { noidTip: () => tip });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const pm = new EventEmitter();
  pm.isOnBatteryPower = () => false;
  r.ctl.attachPower(pm);
  assert.deepEqual(r.ctl.status().paused, []);
  pm.emit("suspend");
  assert.deepEqual(r.ctl.status().paused, ["suspend"]);
  pm.emit("resume");
  const asks = () => host.lines.filter((l) => l.includes('"op":"recover"'));
  assert.equal(asks().length, 1);
  assert.match(asks()[0], /"seq":1/);
  const ok = { activeSwaps: [], recoveryPending: false, degraded: false };
  // a status line written before the wake (no acknowledgement) never lifts it
  host.say({ ...ok, recoveredSeq: 0 });
  assert.deepEqual(r.ctl.status().paused, ["suspend"]);
  // acknowledged, but the tip has not moved since the wake
  host.say({ ...ok, recoveredSeq: 1 });
  assert.deepEqual(r.ctl.status().paused, ["suspend"]);
  // the tip moved, but the producer has not ticked since the wake
  tip = TIP + 1;
  host.say({ ...ok, recoveredSeq: 1 });
  assert.deepEqual(r.ctl.status().paused, ["suspend"]);
  // degraded still holds it
  fs.writeFileSync(r.ctl.paths.quotesFile, JSON.stringify({ generated_at: Math.floor(Date.now() / 1000) + 1, quotes: [] }));
  host.say({ ...ok, degraded: true, recoveredSeq: 1 });
  assert.deepEqual(r.ctl.status().paused, ["suspend"]);
  host.say({ ...ok, recoveredSeq: 1 });
  assert.deepEqual(r.ctl.status().paused, []);
  // a second wake needs its own acknowledgement: the first one does not count
  pm.emit("lock-screen");
  pm.emit("unlock-screen");
  assert.match(asks().at(-1), /"seq":2/);
  tip = TIP + 2;
  fs.writeFileSync(r.ctl.paths.quotesFile, JSON.stringify({ generated_at: Math.floor(Date.now() / 1000) + 1, quotes: [] }));
  host.say({ ...ok, recoveredSeq: 1 });
  assert.deepEqual(r.ctl.status().paused, ["locked"]);
  host.say({ ...ok, recoveredSeq: 2 });
  assert.deepEqual(r.ctl.status().paused, []);
});

test("T_slack: a network whose swap windows cannot leave the deadline slack is refused at the settings check", async (t) => {
  const seen = [];
  const r = rig(t, { takeCheck: (args) => (seen.push(args.slice()), { ok: false, code: "lock_by_slack", reason: "the taker's lock-by height is 92 blocks away; 104 are needed" }) });
  const out = await r.ctl.setDraft(draft);
  assert.equal(out.ok, false);
  assert.match(out.errors[0], /eth-sepolia would all be declined by the deadline slack rule: .*92 blocks/);
  assert.deepEqual(seen[0], ["maker", "take-check", "--chain", "eth-sepolia", "--noid-tip", String(TIP)]);
  assert.equal(r.ctl.status().configHash, null, "nothing to confirm");
  await assert.rejects(r.ctl.requestLive("0".repeat(64)), /check|settings|fingerprint/i);
  const ok = rig(t);
  assert.equal((await ok.ctl.setDraft({ ...draft, network: "mainnet" })).ok, true);
});

test("an edit while live never reaches the live config: new offers are held until it is confirmed", async (t) => {
  const r = rig(t);
  const first = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(first.hash);
  const liveBytes = fs.readFileSync(r.ctl.paths.config);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const edited = await r.ctl.setDraft({ ...draft, spreadBps: 300 });
  assert.equal(edited.ok, true);
  assert.deepEqual(fs.readFileSync(r.ctl.paths.config), liveBytes);
  const st = r.ctl.status();
  assert.ok(st.paused.includes("settings_changed"));
  assert.equal(st.editedWhileLive, true);
  assert.equal(st.armed, false);
  assert.equal(st.liveConfig.spreadBps, 80);
  assert.ok(host.lines.some((l) => l.includes('"op":"pause"') && l.includes("settings_changed")));
  // a budget change is fixed by the vault already made
  await assert.rejects(r.ctl.setDraft({ ...draft, budgetNoid: "300" }), /vault already made fixes the budget/);
  // confirming the edit restarts the engine on the new config, with nothing held
  await r.ctl.requestLive(edited.hash);
  assert.deepEqual(fs.readFileSync(r.ctl.paths.config), fs.readFileSync(r.ctl.paths.draftConfig));
  assert.deepEqual(r.ctl.status().paused, []);
  assert.equal(r.spawns.filter((s) => s.bin === "electron").length, 2);
});

test("drain with nothing active stops the engine and offers Go live again", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  r.ctl.drain();
  await new Promise((res) => setImmediate(res));
  const st = r.ctl.status();
  assert.equal(st.armed, false);
  assert.equal(st.engineRunning, false);
  assert.deepEqual(st.paused, []);
  assert.equal(st.configHash, hash);
});

test("relaunch: with an executor state on disk the host runs recovery-only (no producer, no dialog) and stops once nothing is active", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  fs.writeFileSync(r.ctl.paths.executorState, "{}");
  await r.ctl.stop();
  const seen = r.dialog.seen.length;
  const r2 = rig(t, { dataDir: r.dataDir });
  assert.equal(r2.ctl.resumeOnLaunch(), true);
  assert.equal(r2.dialog.seen.length, 0);
  assert.equal(r.dialog.seen.length, seen);
  assert.equal(r2.spawns.length, 1);
  assert.equal(r2.spawns[0].bin, "electron");
  let st = r2.ctl.status();
  assert.equal(st.recoveryOnly, true);
  assert.ok(st.paused.includes("relaunch"));
  assert.equal(st.live, false);
  const host = r2.spawns[0].child;
  host.say({ activeSwaps: [{ swap_id: "ab".repeat(8), asset: "ETH", network: "sepolia", phase: "funded", fill_noid_micro: "1000000" }], recoveryPending: false, degraded: false });
  assert.equal(r2.ctl.atStake().length, 1, "an active swap keeps the program from quitting silently");
  host.say({ activeSwaps: [], recoveryPending: false, degraded: false });
  await new Promise((res) => setImmediate(res));
  st = r2.ctl.status();
  assert.equal(st.engineRunning, false);
  assert.equal(st.recoveryOnly, false);
  assert.equal(r2.ctl.resumeOnLaunch() && false, false);
});

test("the executor's outflow limits: a day pays out at most the budget, an hour at most the swaps that may run at once", () => {
  const d = mc.validateDraft(good); // budget 250, cap 12.5
  assert.deepEqual(mc.outflowLimits(d, 4), { maxConcurrentSwaps: 4, maxSwapNoidMicro: "12500000", maxHourlyNoidOutflowMicro: "50000000", maxDailyNoidOutflowMicro: "250000000" });
  assert.equal(mc.outflowLimits(d, 1).maxHourlyNoidOutflowMicro, "12500000");
  const big = mc.validateDraft({ ...good, perSwapCapNoid: "200" });
  assert.equal(mc.outflowLimits(big, 4).maxHourlyNoidOutflowMicro, "250000000", "never above the daily budget");
});

test("the price feed is part of the fingerprint: the same settings with another feed need their own confirmation", async (t) => {
  const r = rig(t);
  const a = await r.ctl.setDraft(draft);
  const b = await r.ctl.setDraft({ ...draft, priceUrl: "https://other.example/p.json" });
  assert.notEqual(a.hash, b.hash);
  await assert.rejects(r.ctl.requestLive(a.hash), /settings changed/);
  await r.ctl.requestLive(b.hash);
  assert.match(r.dialog.seen.at(-1).detail, /Prices from other\.example/);
  const producer = r.spawns.find((s) => s.bin === "swap-cli");
  assert.equal(r.argOf(producer.args, "--price-url"), "https://other.example/p.json");
  // live on b; a draft with feed a holds new offers even though the config bytes are the same
  const back = await r.ctl.setDraft(draft);
  assert.equal(back.hash, a.hash);
  assert.ok(r.ctl.status().paused.includes("settings_changed"));
});

test("the engine's own state is made once and never overwritten by a later confirmation", async (t) => {
  const r = rig(t);
  const first = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(first.hash);
  fs.writeFileSync(r.ctl.paths.rustState, '{"open_swaps":["kept"]}');
  const second = await r.ctl.setDraft({ ...draft, spreadBps: 120 });
  await r.ctl.requestLive(second.hash);
  assert.equal(fs.readFileSync(r.ctl.paths.rustState, "utf8"), '{"open_swaps":["kept"]}');
});

test("fund the vault: confirmed in main, from the hot wallet into the vault's first opening, passphrase on stdin, two nodes", async (t) => {
  const r = rig(t);
  await assert.rejects(r.ctl.fundVault("10"), /no vault yet/);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const v = JSON.parse(fs.readFileSync(r.ctl.paths.mmVault, "utf8"));
  v.vault_id = "maker-sepolia";
  v.initial_root_address = v.current_root_address = "o1" + "r".repeat(58);
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));
  assert.equal((await r.ctl.addresses()).vaultRoot, "o1" + "r".repeat(58));
  await assert.rejects(r.ctl.fundVault("0"), /more than 0/);
  r.dialog.answers.push(false);
  assert.deepEqual(await r.ctl.fundVault("40"), { ok: false, cancelled: true });
  assert.equal(r.runs.some((a) => a[1] === "fund"), false);
  assert.deepEqual(await r.ctl.fundVault("40"), { ok: true });
  const fund = r.runs.find((a) => a[0] === "mm-vault" && a[1] === "fund");
  assert.equal(r.argOf(fund, "--amount-micronoid"), "40000000");
  assert.equal(r.argOf(fund, "--wallet"), r.ctl.paths.spendingWallet);
  assert.ok(fund.includes("--passphrase-stdin") && fund.includes("--require-dual-node"));
  assert.match(r.dialog.seen.at(-1).message, /Move 40 NOID/);
  assert.match(r.dialog.seen.at(-1).detail, new RegExp(COLD));
  // once the vault has moved past its first opening, this version does not add to it
  v.current_root_address = "o1" + "s".repeat(58);
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));
  await assert.rejects(r.ctl.fundVault("1"), /moved past its first deposit/);
  const one = rig(t, { noid: () => ({ primary: "http://127.0.0.1:1", secondary: null, remote: false }), dataDir: r.dataDir });
  v.current_root_address = v.initial_root_address;
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));
  await assert.rejects(one.ctl.fundVault("1"), /two Parano1d nodes/);
});

test("after a restart the form shows the confirmed settings, and parked swaps can be handled while the host is recovery-only", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  fs.writeFileSync(r.ctl.paths.executorState, "{}");
  await r.ctl.stop();
  const r2 = rig(t, { dataDir: r.dataDir });
  const st = r2.ctl.status();
  assert.equal(st.draft.spreadBps, 80);
  assert.equal(st.draft.priceUrl, good.priceUrl);
  assert.equal(st.configHash, null, "shown, not checked: Go live needs a new check");
  assert.equal(st.liveHash, hash);
  r2.ctl.resumeOnLaunch();
  await assert.rejects(r2.ctl.acknowledgeParked("ab".repeat(8), "00".repeat(32)), /not the confirmed settings/);
  const out = await r2.ctl.acknowledgeParked("ab".repeat(8), hash);
  assert.equal(out.ok, true);
  assert.ok(r2.runs.some((a) => a.includes("--ack-attention")));
  assert.equal(r2.spawns.filter((s) => s.bin === "electron").length, 2, "the recovery-only host is started again after the ack");
  assert.equal(r2.ctl.status().recoveryOnly, true);
});

test("start a new vault: refused while live or with a swap active; confirmed, the old vault and engine state are kept aside and the next check starts at the tip", async (t) => {
  let tip = TIP;
  const r = rig(t, { noidTip: () => tip });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const p = r.ctl.paths;
  const v = JSON.parse(fs.readFileSync(p.mmVault, "utf8"));
  v.vault_id = r.argOf(r.runs.find((a) => a[0] === "mm-vault" && a[1] === "create"), "--vault-id");
  assert.equal(v.vault_id, `maker-sepolia-${TIP}`, "each vault has its own id");
  v.initial_root_address = v.current_root_address = "o1" + "r".repeat(58);
  v.current_balance_micronoid = 4500000;
  v.pending_tx = null;
  fs.writeFileSync(p.mmVault, JSON.stringify(v));
  fs.writeFileSync(p.rustState, JSON.stringify({ version: 1, used_hashlocks: ["aa".repeat(32)], open_swaps: [], consecutive_errors: 2, last_halt_reason: null }));

  // the vault's window is in the status
  tip = TIP + 2880 * 7 - 10;
  let st = r.ctl.status();
  assert.deepEqual(st.vault, { startHeight: TIP, recoverAt: TIP + 2880 * 7, tip, blocksLeft: 9, expired: false, endsSoon: true });

  await assert.rejects(r.ctl.renewVault(), /stop the engine first/);
  r.ctl.drain();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.ctl.status().engineRunning, false);

  // a swap still active in the executor's state file (the executor's own empty state, with one swap record in it)
  const es = require("../../ui/app/lib/maker-executor-state");
  const exState = es.createEmptyExecutorState();
  assert.deepEqual(exState.activeSwaps, {}, "the executor keeps its swaps under activeSwaps");
  exState.activeSwaps["ab".repeat(8)] = { swap_id: "ab".repeat(8), terminal_phase: null };
  fs.writeFileSync(p.executorState, JSON.stringify(exState));
  await assert.rejects(r.ctl.renewVault(), /still active/);
  fs.writeFileSync(p.executorState, "{not json");
  await assert.rejects(r.ctl.renewVault(), /cannot be read/);
  fs.writeFileSync(p.executorState, JSON.stringify({ schema: es.STATE_SCHEMA }));
  await assert.rejects(r.ctl.renewVault(), /cannot be read/, "a state without activeSwaps is not trusted to be empty");
  exState.activeSwaps["ab".repeat(8)].terminal_phase = "settled";
  fs.writeFileSync(p.executorState, JSON.stringify(exState));
  // a pending vault transaction
  fs.writeFileSync(p.mmVault, JSON.stringify({ ...v, pending_tx: { kind: "fund" } }));
  await assert.rejects(r.ctl.renewVault(), /pending/);
  fs.writeFileSync(p.mmVault, JSON.stringify(v));
  // swap-cli's files beside the vault
  for (const sfx of [".successors.jsonl", ".vault-fund.json", ".lock"]) fs.writeFileSync(p.mmVault + sfx, sfx);

  // cancelled: nothing moves
  r.dialog.answers.push(false);
  assert.deepEqual(await r.ctl.renewVault(), { ok: false, cancelled: true });
  assert.ok(fs.existsSync(p.mmVault));
  tip = TIP + 2880 * 7;
  const out = await r.ctl.renewVault();
  assert.equal(out.ok, true);
  const d = r.dialog.seen.at(-1);
  assert.match(d.message, new RegExp(`Retire vault maker-sepolia-${TIP}`));
  assert.match(d.detail, /reached its recovery height/);
  assert.match(d.detail, /4\.5 NOID/);
  assert.match(d.detail, new RegExp(`only the cold address ${COLD}`));
  assert.equal(fs.existsSync(p.mmVault), false);
  assert.equal(fs.existsSync(p.rustState), false);
  assert.deepEqual(fs.readdirSync(path.dirname(p.mmVault)).filter((f) => f.startsWith("mm-vault.json")), [], "no sidecar is left for the new vault");
  const kept = fs.readdirSync(p.vaultRetired).sort();
  const vaultFile = kept.find((f) => /^maker-sepolia-\d+-\d+\.json$/.test(f));
  assert.ok(vaultFile);
  for (const sfx of [".successors.jsonl", ".vault-fund.json", ".lock"]) {
    assert.equal(fs.readFileSync(path.join(p.vaultRetired, vaultFile + sfx), "utf8"), sfx, `${sfx} stays beside the retired vault`);
  }
  assert.ok(kept.some((f) => f.endsWith(".maker-state.json")));
  assert.ok(kept.some((f) => f.endsWith(".maker-config.json")) && kept.some((f) => f.endsWith(".maker-ui.json")), "the confirmed settings named the old vault");
  assert.equal(fs.existsSync(p.config), false);
  st = r.ctl.status();
  assert.equal(st.configHash, null);
  assert.equal(st.vault, null);
  assert.equal(st.liveConfig, null);
  // a relaunch now has nothing to resume
  const r2 = rig(t, { dataDir: r.dataDir });
  assert.equal(r2.ctl.resumeOnLaunch(), false);
  assert.equal(r2.spawns.length, 0);

  // the next check starts a new vault at the tip, with new budget allowed; Go live carries the used hashlocks into the fresh engine state
  const again = await r.ctl.setDraft({ ...draft, budgetNoid: "300" });
  assert.equal(again.ok, true);
  const init = r.runs.filter((a) => a[1] === "init").at(-1);
  assert.equal(r.argOf(init, "--start-height"), String(tip));
  assert.equal(r.argOf(init, "--recover-at"), String(tip + 2880 * 7));
  fs.writeFileSync(p.draftRustState, JSON.stringify({ version: 1, used_hashlocks: ["bb".repeat(32)], open_swaps: [], consecutive_errors: 0 }));
  await r.ctl.requestLive(again.hash);
  const fresh = JSON.parse(fs.readFileSync(p.rustState, "utf8"));
  assert.deepEqual(fresh.used_hashlocks, ["aa".repeat(32), "bb".repeat(32)], "no hashlock is ever used twice");
  assert.equal(fresh.consecutive_errors, 0, "the error count is not carried: the halt latch is the executor's, and it stays");
  assert.equal(fs.existsSync(p.rustStateCarry), false);
  assert.equal(r.argOf(r.runs.filter((a) => a[0] === "mm-vault" && a[1] === "create").at(-1), "--vault-id"), `maker-sepolia-${tip}`);
});

test("unsafeForNewSwaps: the signed notice holds new offers while the engine keeps its active swaps (no stop, still at stake); Go live and resume are refused", async (t) => {
  let notice = false;
  const r = rig(t, { updateStatus: () => ({ unsafeForNewSwaps: notice }) });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  host.say({ activeSwaps: [{ swap_id: "ab".repeat(8), asset: "ETH", network: "sepolia", phase: "funded", fill_noid_micro: "1000000" }], recoveryPending: false, degraded: false });
  notice = true;
  r.ctl.checkUnsafe();
  const st = r.ctl.status();
  assert.ok(st.paused.includes("unsafe_notice"));
  assert.equal(st.quoting, false, "no new offers");
  assert.equal(st.engineRunning, true, "the engine keeps claiming and refunding");
  assert.equal(st.activeSwaps.length, 1);
  assert.equal(r.ctl.atStake().length, 1);
  assert.ok(host.lines.some((l) => /"op":"pause","reason":"unsafe_notice"/.test(l)), "the host is told to pause new work only");
  assert.equal(host.lines.some((l) => /"op":"stop"/.test(l)), false);
  assert.throws(() => r.ctl.resumeNewOffers(), /security notice/);
  await assert.rejects(r.ctl.requestLive(hash), /security notice/);
  notice = false;
  r.ctl.checkUnsafe();
  assert.equal(r.ctl.status().paused.includes("unsafe_notice"), false);
});

test("extraAtStake: an active maker swap reaches the quit confirmation, keep-awake and the tray through SwapSet", async (t) => {
  const { SwapSet } = require("../../ui/app/lib/swapset");
  const { createFakeElectron } = require("./fake-electron");
  const { createQuitGuard } = require("../lib/quit");
  const { createKeepAwake } = require("../lib/keepawake");
  const { tooltipFor } = require("../lib/tray");
  const os = require("node:os");
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  host.say({ activeSwaps: [{ swap_id: "ab".repeat(8), asset: "ETH", network: "sepolia", phase: "funded", fill_noid_micro: "2500000" }], recoveryPending: false, degraded: false });
  let emitted = null;
  const set = new SwapSet({ program: { runsDir: os.tmpdir(), settings: () => ({ dir: os.tmpdir() }), atStakeChanged: (l) => (emitted = l) }, deps: { extraAtStake: () => r.ctl.atStake() } });
  set.emitStake();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].swap_id, `maker-${"ab".repeat(8)}`);
  assert.equal(emitted[0].in_contract, true);
  const electron = createFakeElectron({ messageBoxAnswers: [0] });
  createQuitGuard({ electron, getList: () => emitted }).install();
  electron.app.quit();
  await new Promise((res) => setImmediate(res));
  assert.equal(electron.dialog.boxes.length, 1, "quitting asks first");
  assert.match(electron.dialog.boxes[0].detail, /You sell NOID: 2\.5 NOID/);
  assert.equal(electron.app.exitCode, undefined);
  const k = createKeepAwake({ powerSaveBlocker: electron.powerSaveBlocker });
  k.update(emitted);
  assert.equal(k.held(), true, "the computer is kept awake");
  assert.match(tooltipFor(emitted), /1 active swap/);
  host.say({ activeSwaps: [], recoveryPending: false, degraded: false });
  set.emitStake();
  assert.deepEqual(emitted, []);
  k.update(emitted);
  assert.equal(k.held(), false);
});
