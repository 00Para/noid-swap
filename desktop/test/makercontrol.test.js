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
  for (const u of ["http://prices.example/x", "https://u:p@prices.example/x", "https://prices.example/x#f", "ftp://x.example/y", "x", 7]) {
    assert.throws(() => mc.validateDraft({ ...good, priceUrl: u }), /price feed/, String(u));
  }
  // soak decision D1: no address is the built-in public prices (swap-cli --price-builtin)
  for (const u of [undefined, null, "", "   "]) assert.equal(mc.validateDraft({ ...good, priceUrl: u }).priceUrl, null, String(u));
  assert.equal(mc.validateDraft({ ...good, priceUrl: " https://p.example/n.json " }).priceUrl, "https://p.example/n.json");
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
  const hooks = { run: null }; // a test may answer (or hold) a command first: return undefined to fall through
  const run = async (bin, args, opts) => {
    runs.push(args.slice());
    if (hooks.run) {
      const hooked = await hooks.run(bin, args, opts);
      if (hooked !== undefined) return hooked;
    }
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
    if (args[0] === "maker" && args[1] === "tick") return { code: 0, stdout: JSON.stringify(over.liveTick ? over.liveTick(args) : { mode: "live", halted: false, halt_reasons: [], planned_quotes: [] }), stderr: "" };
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
        if (text.includes('"secrets"')) child.initFields = JSON.parse(text.replace(/,"secrets":\{.*$/s, "}")); // public fields only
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
  return { ctl: mc.createMakerControl(deps), deps, runs, spawns, dialog, dataDir, argOf, hooks };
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
  // swap-cli's files beside the vault (a deposit record a sync has seen on chain is archived as .vault-fund.<txid>.done.json)
  for (const sfx of [".successors.jsonl", ".vault-fund.abcd1234.done.json", ".lock"]) fs.writeFileSync(p.mmVault + sfx, sfx);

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
  for (const sfx of [".successors.jsonl", ".vault-fund.abcd1234.done.json", ".lock"]) {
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

// ---- audit round 2: renewal against in-flight work, and the wake race ----

/** A live-confirmed rig, drained and stopped, with a vault at its first opening and an engine state: ready for renewVault. */
async function stoppedWithVault(t, over = {}) {
  const r = rig(t, over);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const p = r.ctl.paths;
  const v = JSON.parse(fs.readFileSync(p.mmVault, "utf8"));
  v.vault_id = `maker-sepolia-${TIP}`;
  v.initial_root_address = v.current_root_address = "o1" + "r".repeat(58);
  v.current_balance_micronoid = 0;
  v.pending_tx = null;
  fs.writeFileSync(p.mmVault, JSON.stringify(v));
  fs.writeFileSync(p.rustState, JSON.stringify({ version: 1, used_hashlocks: ["aa".repeat(32)], open_swaps: [] }));
  r.ctl.drain();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.ctl.status().engineRunning, false);
  const untouched = () => {
    assert.ok(fs.existsSync(p.mmVault), "the vault file is where it was");
    assert.ok(fs.existsSync(p.rustState), "the engine state is where it was");
    assert.ok(fs.existsSync(p.config), "the confirmed settings are where they were");
    assert.equal(fs.existsSync(p.rustStateCarry), false, "no carry file was written");
    assert.equal(fs.existsSync(p.vaultRetired) && fs.readdirSync(p.vaultRetired).length > 0, false, "nothing was retired");
  };
  return { r, hash, p, v, untouched };
}

const tick = () => new Promise((res) => setImmediate(res));

test("audit M-2: a renewal waits for a vault deposit in flight, and then refuses while its record is not seen on chain", async (t) => {
  const { r, p, untouched } = await stoppedWithVault(t);
  let release = null;
  let syncs = 0;
  let syncArchives = false;
  r.hooks.run = async (bin, args) => {
    if (args[0] === "mm-vault" && args[1] === "fund") {
      fs.writeFileSync(p.mmVault + ".vault-fund.json", "{}"); // swap-cli writes its send record before it submits
      await new Promise((res) => (release = res));
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (args[0] === "mm-vault" && args[1] === "sync") {
      syncs += 1;
      if (syncArchives) fs.renameSync(p.mmVault + ".vault-fund.json", p.mmVault + ".vault-fund.abcd1234.done.json");
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return undefined;
  };
  const funding = r.ctl.fundVault("40");
  for (let i = 0; i < 5 && !release; i += 1) await tick();
  assert.ok(release, "mm-vault fund is running");
  const seen = r.dialog.seen.length;
  const renewing = r.ctl.renewVault();
  for (let i = 0; i < 5; i += 1) await tick();
  assert.equal(r.dialog.seen.length, seen, "the renewal has not started while the deposit is being sent");
  untouched();
  release();
  assert.deepEqual(await funding, { ok: true });
  // the deposit's record is still there (no sync has seen it): one sync, then a refusal that changed nothing
  await assert.rejects(renewing, (e) => e.status === 409 && /not been seen on chain/.test(e.message));
  assert.equal(syncs, 1);
  const sync = r.runs.find((a) => a[0] === "mm-vault" && a[1] === "sync");
  assert.ok(sync.includes("--require-dual-node") && r.argOf(sync, "--vault") === p.mmVault);
  assert.equal(r.dialog.seen.length, seen, "refused before the dialog");
  untouched();
  // once a sync sees it on chain the record is archived, and the archive moves with the vault
  syncArchives = true;
  const out = await r.ctl.renewVault();
  assert.equal(out.ok, true);
  assert.ok(fs.existsSync(path.join(p.vaultRetired, out.retired + ".vault-fund.abcd1234.done.json")));
});

test("audit M-2: a deposit record that appears while the renewal dialog is open refuses after it, before anything moves", async (t) => {
  const { r, p, untouched } = await stoppedWithVault(t);
  r.dialog.onConfirm = () => {
    r.dialog.onConfirm = null;
    fs.writeFileSync(p.mmVault + ".vault-fund.json", "{}");
  };
  await assert.rejects(r.ctl.renewVault(), (e) => e.status === 409 && /not been seen on chain/.test(e.message));
  untouched();
});

test("audit M-2: a link or a directory beside the vault refuses the renewal before the dialog", async (t) => {
  const { r, p, untouched } = await stoppedWithVault(t);
  const outside = path.join(r.dataDir, "elsewhere.txt");
  fs.writeFileSync(outside, "x");
  fs.symlinkSync(outside, p.mmVault + ".successors.jsonl");
  const seen = r.dialog.seen.length;
  await assert.rejects(r.ctl.renewVault(), (e) => e.status === 409 && /not a plain file/.test(e.message));
  fs.unlinkSync(p.mmVault + ".successors.jsonl");
  fs.symlinkSync(outside, p.mmVault + ".vault-fund.json");
  await assert.rejects(r.ctl.renewVault(), (e) => e.status === 409 && /not been seen on chain/.test(e.message), "a dangling or linked record still refuses");
  fs.unlinkSync(p.mmVault + ".vault-fund.json");
  fs.mkdirSync(p.mmVault + ".lock");
  await assert.rejects(r.ctl.renewVault(), (e) => e.status === 409 && /not a plain file/.test(e.message));
  assert.equal(r.dialog.seen.length, seen);
  untouched();
});

test("audit M-1: fund, clear-halt and parked-ack asked while a renewal's dialog is open wait for it, then refuse against the retired settings", async (t) => {
  const { r, hash } = await stoppedWithVault(t);
  const before = r.dialog.seen.length;
  const queued = [];
  r.dialog.onConfirm = () => {
    r.dialog.onConfirm = null;
    queued.push(r.ctl.fundVault("1"), r.ctl.clearHalt(hash), r.ctl.acknowledgeParked("ab".repeat(8), hash));
  };
  const out = await r.ctl.renewVault();
  assert.equal(out.ok, true);
  const [fund, clear, ack] = await Promise.allSettled(queued);
  assert.equal(fund.status, "rejected");
  assert.match(fund.reason.message, /no vault yet/);
  assert.equal(clear.status, "rejected");
  assert.match(clear.reason.message, /not the confirmed settings/);
  assert.equal(ack.status, "rejected");
  assert.match(ack.reason.message, /not the confirmed settings/);
  assert.equal(r.runs.some((a) => a[0] === "mm-vault" && a[1] === "fund"), false, "no deposit into a retired vault");
  assert.equal(r.runs.some((a) => a.includes("--clear-halt") || a.includes("--ack-attention")), false);
  assert.equal(r.dialog.seen.length, before + 1, "only the renewal's dialog was shown");
});

test("audit M-1: a renewal asked while clear-halt runs waits for it", async (t) => {
  const { r, hash, untouched } = await stoppedWithVault(t);
  let release = null;
  r.hooks.run = async (bin, args) => {
    if (args.includes("--clear-halt")) {
      await new Promise((res) => (release = res));
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return undefined;
  };
  const before = r.dialog.seen.length;
  const clearing = r.ctl.clearHalt(hash);
  for (let i = 0; i < 5 && !release; i += 1) await tick();
  assert.ok(release, "the clear-halt command is running");
  const renewing = r.ctl.renewVault();
  for (let i = 0; i < 5; i += 1) await tick();
  untouched();
  assert.equal(r.dialog.seen.length, before + 1, "only clear-halt's dialog so far");
  release();
  assert.deepEqual(await clearing, { ok: true });
  assert.equal((await renewing).ok, true);
});

test("audit M-1: the fund dialog's vault must still be the vault after it closes", async (t) => {
  const { r, p, v } = await stoppedWithVault(t);
  r.dialog.onConfirm = () => {
    r.dialog.onConfirm = null;
    fs.writeFileSync(p.mmVault, JSON.stringify({ ...v, current_root_address: "o1" + "s".repeat(58) }));
  };
  await assert.rejects(r.ctl.fundVault("1"), /moved past its first deposit/);
  r.dialog.onConfirm = () => {
    r.dialog.onConfirm = null;
    fs.writeFileSync(p.mmVault, JSON.stringify({ ...v, vault_id: "maker-sepolia-1" }));
  };
  fs.writeFileSync(p.mmVault, JSON.stringify(v));
  await assert.rejects(r.ctl.fundVault("1"), (e) => e.status === 409 && /changed while the dialog was open/.test(e.message));
  assert.equal(r.runs.some((a) => a[0] === "mm-vault" && a[1] === "fund"), false);
});

test("audit L-1: a pause that comes back before its wake's recovery finished is not lifted by that recovery's status", async (t) => {
  let tip = TIP;
  const r = rig(t, { noidTip: () => tip });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const pm = new EventEmitter();
  pm.isOnBatteryPower = () => false;
  r.ctl.attachPower(pm);
  const asks = () => host.lines.filter((l) => l.includes('"op":"recover"'));
  const ok = { activeSwaps: [], recoveryPending: false, degraded: false };
  const ticked = () => fs.writeFileSync(r.ctl.paths.quotesFile, JSON.stringify({ generated_at: Math.floor(Date.now() / 1000) + 1, quotes: [] }));
  let seq = 0;
  for (const [pause, wakeUp, reason] of [["suspend", "resume", "suspend"], ["lock-screen", "unlock-screen", "locked"], ["on-battery", "on-ac", "battery"]]) {
    pm.emit(pause);
    pm.emit(wakeUp);
    seq += 1;
    assert.match(asks().at(-1), new RegExp(`"seq":${seq}`));
    // it pauses again before the recovery pass came back
    pm.emit(pause);
    assert.deepEqual(r.ctl.status().paused, [reason]);
    // the first wake's recovery now reports, with everything else satisfied: the new pause holds
    tip += 1;
    ticked();
    host.say({ ...ok, recoveredSeq: seq });
    assert.deepEqual(r.ctl.status().paused, [reason], `${pause}: a stale recovery does not lift the new pause`);
    // the next wake needs its own pass
    pm.emit(wakeUp);
    seq += 1;
    tip += 1;
    ticked();
    host.say({ ...ok, recoveredSeq: seq - 1 });
    assert.deepEqual(r.ctl.status().paused, [reason]);
    host.say({ ...ok, recoveredSeq: seq });
    assert.deepEqual(r.ctl.status().paused, [], `${wakeUp}: its own recovery lifts it`);
  }
});

test("audit L-1: re-pausing one reason keeps the wake another reason still waits on", async (t) => {
  let tip = TIP;
  const r = rig(t, { noidTip: () => tip });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const pm = new EventEmitter();
  pm.isOnBatteryPower = () => false;
  r.ctl.attachPower(pm);
  pm.emit("lock-screen");
  pm.emit("suspend");
  pm.emit("resume");
  pm.emit("unlock-screen"); // both wait on wake 2
  pm.emit("suspend"); // suspend pauses again; locked still waits
  tip += 1;
  fs.writeFileSync(r.ctl.paths.quotesFile, JSON.stringify({ generated_at: Math.floor(Date.now() / 1000) + 1, quotes: [] }));
  host.say({ activeSwaps: [], recoveryPending: false, degraded: false, recoveredSeq: 1 });
  assert.deepEqual(r.ctl.status().paused.sort(), ["locked", "suspend"], "wake 2 has not been acknowledged");
  host.say({ activeSwaps: [], recoveryPending: false, degraded: false, recoveredSeq: 2 });
  assert.deepEqual(r.ctl.status().paused, ["suspend"], "locked lifts with its own wake; suspend stays paused");
});

test("an engine that stops says why: its own error, else its last stderr line, stays in the restart notice (Sepolia soak: the reason was lost)", async (t) => {
  const timers = [];
  const r = rig(t, { setTimeout: (fn) => (timers.push(fn), { unref() {} }) });
  const { hash } = await r.ctl.setDraft(draft);
  assert.deepEqual(await r.ctl.requestLive(hash), { ok: true, live: true });
  const hosts = () => r.spawns.filter((s) => s.bin === "electron");
  // 1. the host reports its error on stdout, then exits
  const first = hosts()[0].child;
  first.stdout.emit("data", Buffer.from(JSON.stringify({ type: "error", where: "init", code: "RELAYS", message: "at least two relays are needed to quote" }) + "\n"));
  first.emit("exit", 1);
  assert.equal(r.ctl.status().lastError, "the liquidity engine stopped unexpectedly (at least two relays are needed to quote); it restarted recovery-first");
  assert.equal(timers.length, 1);
  timers.shift()();
  assert.equal(hosts().length, 2, "restarted");
  // 2. a crash with no JSON error: the last stderr line, one line, no control characters
  const second = hosts()[1].child;
  second.stderr.emit("data", Buffer.from("node:internal/x:1\n    at foo (bar.js:1:1)\nTypeError: cannot read properties of undefined\u0007\n\n"));
  second.emit("exit", 1);
  assert.equal(r.ctl.status().lastError, "the liquidity engine stopped unexpectedly (TypeError: cannot read properties of undefined); it restarted recovery-first");
  // 3. an exit that says nothing keeps the plain notice
  timers.shift()();
  hosts()[2].child.emit("exit", 1);
  assert.equal(r.ctl.status().lastError, "the liquidity engine stopped unexpectedly; it restarted recovery-first");
  // 4. once a restarted host reports ready, the notice is out of date and goes (Sepolia soak: it stayed after the cause was fixed)
  timers.shift()();
  hosts()[3].child.stdout.emit("data", Buffer.from(JSON.stringify({ type: "ready", status: { activeSwaps: [], recoveredSeq: 0 } }) + "\n"));
  assert.equal(r.ctl.status().lastError, null);
});

// ---- Sepolia soak fixes (v0.8.0): built-in prices, the live check, the producer's restart, node changes ----

test("F5 + halt alert: the engine's node lag reaches the panel status; a new halt raises one fixed-text OS alert, not again while it stays halted", async (t) => {
  const alerts = [];
  const r = rig(t, { alert: (k) => alerts.push(k) });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const ok = { activeSwaps: [], recoveryPending: false, degraded: false, halted: false, haltReasons: [] };
  host.say({ ...ok, nodeLag: { since: 1797041783, reason: "tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)" }, waiting: { code: "NODE_LAG", reasons: ["node lags (F5)"] } });
  assert.deepEqual(r.ctl.status().nodeLag, { since: 1797041783, reason: "tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s (limit 300 s): node lags (F5)", kind: "noid", chain: null });
  assert.equal(r.ctl.status().waiting.code, "NODE_LAG");
  // P2-1: which node lags reaches the panel (an EVM lag with its chain); an unknown chain or kind is not passed on as given
  host.say({ ...ok, nodeLag: { since: 1797041783, reason: "eth latest block time trails the clock by 700 s (limit 600 s): the node lags (F5)", kind: "evm", chain: "base" }, waiting: { code: "NODE_LAG", reasons: ["x"] } });
  assert.deepEqual({ ...r.ctl.status().nodeLag, reason: "" }, { since: 1797041783, reason: "", kind: "evm", chain: "base" });
  host.say({ ...ok, nodeLag: { since: 1797041783, reason: "x", kind: "<b>", chain: "evil" }, waiting: { code: "NODE_LAG", reasons: ["x"] } });
  assert.deepEqual({ ...r.ctl.status().nodeLag }, { since: 1797041783, reason: "x", kind: "noid", chain: null });
  assert.equal(r.ctl.status().quoting, false);
  assert.deepEqual(alerts, []);
  host.say({ ...ok, nodeLag: null });
  assert.equal(r.ctl.status().nodeLag, null);
  host.say({ ...ok, halted: true, haltReasons: ["NODE_LAG_PERSISTENT"] });
  host.say({ ...ok, halted: true, haltReasons: ["NODE_LAG_PERSISTENT"] });
  assert.deepEqual(alerts, ["maker_halted"], "one alert per new halt");
  host.say({ ...ok });
  host.say({ ...ok, halted: true, haltReasons: ["CONSECUTIVE_ERRORS"] });
  assert.deepEqual(alerts, ["maker_halted", "maker_halted"]);
});

test("panel: an error the running engine reported is shown with its time and goes once the engine is healthy again a minute later; never while it still halts, waits or lags; an engine-stopped notice stays", async (t) => {
  let ms = 1_797_000_000_000;
  const r = rig(t, { now: () => ms });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const ok = { activeSwaps: [], recoveryPending: false, degraded: false, halted: false, haltReasons: [], waiting: null, nodeLag: null };
  const err = "startup mm-vault sync failed; starting degraded: swap-cli failed: error: Parano1d preflight failed (refusing sync): tip block header timestamp 1797041783 trails wall clock 1797042146 by 363 s";
  host.stdout.emit("data", Buffer.from(JSON.stringify({ type: "error", where: "executor", message: err }) + "\n"));
  assert.equal(r.ctl.status().lastError, err.slice(0, 200));
  assert.equal(r.ctl.status().lastErrorAt, ms);
  ms += 10_000;
  host.say(ok);
  assert.equal(r.ctl.status().lastError, err.slice(0, 200), "still news 10 s later");
  ms += 60_000;
  host.say({ ...ok, nodeLag: { since: 1797041783, reason: "node lags (F5)" } });
  host.say({ ...ok, waiting: { code: "NODE_LAG", reasons: [] } });
  host.say({ ...ok, halted: true, haltReasons: ["NODE_LAG_PERSISTENT"] });
  assert.ok(r.ctl.status().lastError, "kept while the engine still lags, waits or is halted");
  host.say(ok);
  assert.equal(r.ctl.status().lastError, null, "healthy a minute later: the notice is over");
  assert.equal(r.ctl.status().lastErrorAt, null);
  // the program's own notice that the engine stopped is not cleared by a status
  host.emit("exit", 1);
  const stopped = r.ctl.status().lastError;
  assert.match(String(stopped), /the liquidity engine stopped/);
});

test("soak D1: no price address runs the built-in prices (swap-cli --price-builtin through curl); the Go live dialog names them", async (t) => {
  const r = rig(t, { noid: () => ({ primary: "http://127.0.0.1:1", secondary: "http://127.0.0.1:2", remote: false }), ethRpc: () => ({ primary: "http://127.0.0.1:3", secondary: "http://127.0.0.1:4" }) });
  const { ok, hash } = await r.ctl.setDraft({ ...draft, priceUrl: "" });
  assert.equal(ok, true);
  const tick = r.runs.find((a) => a[0] === "maker" && a[1] === "tick");
  assert.ok(tick.includes("--price-builtin") && !tick.includes("--price-url"));
  assert.equal(r.argOf(tick, "--transport"), "curl", "the built-in sources are https: curl even with loopback nodes");
  assert.ok(!tick.includes("--write") && !tick.includes("--quotes-out"), "the check's tick writes nothing");
  await r.ctl.requestLive(hash);
  assert.match(r.dialog.seen.at(-1).detail, /Prices from the built-in public sources/);
  const producer = r.spawns.find((s) => s.bin === "swap-cli");
  assert.ok(producer.args.includes("--price-builtin") && !producer.args.includes("--price-url"));
  assert.equal(r.argOf(producer.args, "--transport"), "curl");
  assert.equal(r.ctl.status().priceSource, "built-in");
});

test("soak F8: Check settings runs one live-rules tick and refuses with the engine's own reasons (no fingerprint, no Go live)", async (t) => {
  const r = rig(t, { liveTick: () => ({ mode: "dry-run", halted: true, halt_reasons: ["live mode refused: enabled USDC market requires an explicitly observed usdc_usd price"], planned_quotes: [] }) });
  const out = await r.ctl.setDraft(draft);
  assert.equal(out.ok, false);
  assert.match(out.errors[0], /usdc_usd/);
  assert.equal(r.ctl.status().configHash, null);
  const r2 = rig(t);
  r2.hooks.run = (_b, args) => (args[1] === "tick" ? { code: 2, stdout: "", stderr: "error: dual-RPC F5 consensus failed on eth-sepolia\nmore" } : undefined);
  const out2 = await r2.ctl.setDraft(draft);
  assert.deepEqual(out2, { ok: false, errors: ["error: dual-RPC F5 consensus failed on eth-sepolia"] });
});

test("soak: a quote producer that ends on its own starts again, slower each time, only while the engine still runs", async (t) => {
  const timers = [];
  const r = rig(t, { setTimeout: (fn, ms) => (timers.push({ fn, ms }), { unref() {} }) });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const producers = () => r.spawns.filter((s) => s.bin === "swap-cli");
  assert.equal(producers().length, 1);
  producers()[0].child.stderr.emit("data", Buffer.from("error: Parano1d preflight failed: node lags (F5)\n"));
  producers()[0].child.emit("exit", 1);
  assert.equal(timers.at(-1).ms, 15000);
  assert.equal(r.ctl.status().producerLastExit, "error: Parano1d preflight failed: node lags (F5)");
  timers.at(-1).fn();
  assert.equal(producers().length, 2);
  producers()[1].child.emit("exit", 1);
  assert.equal(timers.at(-1).ms, 30000, "backs off");
  // the engine was stopped meanwhile: the pending restart does nothing
  await r.ctl.drain();
  await new Promise((res) => setImmediate(res));
  timers.at(-1).fn();
  assert.equal(producers().length, 2);
});

test("soak F7: saving new node settings restarts a running engine on them (recovery-first); unchanged settings or a stopped engine do nothing", async (t) => {
  let second = "http://127.0.0.1:2";
  const r = rig(t, { noid: () => ({ primary: "http://127.0.0.1:1", secondary: second, remote: false }) });
  assert.equal(await r.ctl.nodesChanged(), false, "nothing runs");
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const hosts = () => r.spawns.filter((s) => s.bin === "electron");
  assert.equal(await r.ctl.nodesChanged(), false, "nothing changed");
  assert.equal(hosts().length, 1);
  second = "https://rpc1.no1dwallet.tech";
  assert.equal(await r.ctl.nodesChanged(), true);
  assert.equal(hosts().length, 2);
  const producer = r.spawns.filter((s) => s.bin === "swap-cli").at(-1);
  assert.equal(r.argOf(producer.args, "--noid-rpc-2"), "https://rpc1.no1dwallet.tech");
  assert.equal(r.ctl.status().armed, true);
});

test("soak D3: the second node the program filled in is reported once, by host only", async (t) => {
  const r = rig(t, { noid: () => ({ primary: "http://127.0.0.1:1", secondary: "https://rpc1.no1dwallet.tech", remote: true, autoSecond: true }) });
  assert.equal(r.ctl.status().autoSecondNode, "rpc1.no1dwallet.tech");
  assert.equal(r.ctl.status().remoteCaps.noid, "2,000 NOID", "the automatic public node makes the pair remote, as swap-cli enforces");
  const r2 = rig(t);
  assert.equal(r2.ctl.status().autoSecondNode, null);
});

test("soak: settings and a vault confirmed by 0.8.0 (a price address in maker-ui.json) still load, with the same fingerprint formula", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const ui = JSON.parse(fs.readFileSync(r.ctl.paths.ui, "utf8"));
  assert.equal(ui.priceUrl, good.priceUrl);
  const crypto = require("crypto");
  const expect = crypto.createHash("sha256").update(fs.readFileSync(r.ctl.paths.config)).update("\0price_url=").update(good.priceUrl).digest("hex");
  assert.equal(hash, expect, "the 0.8.0 fingerprint formula is unchanged for a price address");
  const r2 = mc.createMakerControl({ ...r.deps });
  assert.equal(r2.status().draft.priceUrl, good.priceUrl, "a relaunch shows the confirmed price address");
});

test("soak audit: a Parano1d endpoint is remote exactly as swap-cli decides it (any host off this machine; brackets for IPv6; credentials or junk fail closed)", () => {
  const { noidUrlRemote } = require("../lib/makercontrol");
  for (const u of ["http://127.0.0.1:9332", "http://127.8.9.10:1/", "http://localhost:9332", "http://node.localhost:1", "http://[::1]:9332", "http://LOCALHOST.:9332"]) assert.equal(noidUrlRemote(u), false, u);
  for (const u of ["https://rpc1.no1dwallet.tech", "https://rpc2.no1dwallet.tech/", "http://192.168.1.4:9332", "http://user:pw@127.0.0.1:9332", "not a url", "", null, "ftp://127.0.0.1"]) assert.equal(noidUrlRemote(u), true, String(u));
});

test("mainnet: the engine gets the fee cap live.js requires to claim (--mainnet --max-fee-gwei); a test network gets none, which live.js would refuse", async (t) => {
  const { createCliAdapters } = require("../../ui/app/lib/maker-executor");
  const claimArgs = async (cli, network) => {
    const calls = [];
    const execFn = async (bin, args) => {
      calls.push([...args]);
      return { stdout: "{}", stderr: "", json: {} };
    };
    const a = createCliAdapters({ ...cli, execFn, ethKeyFile: "/k" });
    await a.revealCounter({ chain: "eth", network, swap_file: "/s.json" }, {}, 0, { live: false });
    return calls.find((c) => c.includes("claim"));
  };
  for (const network of ["mainnet", "sepolia"]) {
    const r = rig(t);
    const checked = await r.ctl.setDraft({ ...draft, network });
    assert.equal(checked.ok, true);
    const { hash } = checked;
    assert.deepEqual(await r.ctl.requestLive(hash), { ok: true, live: true });
    const host = r.spawns.find((s) => s.bin === "electron");
    const fields = host.child.initFields;
    assert.ok(fields && fields.cli, "the init line's public fields");
    assert.equal(JSON.stringify(fields).includes('"secrets"'), false);
    const args = await claimArgs(fields.cli, network);
    if (network === "mainnet") {
      assert.equal(fields.allowProduction, true);
      assert.ok(args.includes("--mainnet"), args.join(" "));
      assert.equal(args[args.indexOf("--max-fee-gwei") + 1], "30");
      assert.equal(args[args.indexOf("--priority-fee-gwei") + 1], "1");
      assert.equal(fields.cli.ethFeeCeilingFactor, 3, "a replacement stays under the app's 100 gwei mainnet cap");
      // live.js takes that claim at any base fee its cap covers (a claim needs the cap at twice the base fee): the 1 gwei tip clears the
      // tip floor (a tenth of the base fee, never above 1 gwei), where 0.1 was refused above a 1 gwei base fee
      if (fs.existsSync(path.join(__dirname, "..", "..", "eth", "node_modules", "ethers", "package.json"))) {
        const live = require("../../eth/scripts/live.js");
        const GW = 1_000_000_000n;
        const fees = live.feeOverrides({ mainnet: true, maxFeeGwei: "30", priorityFeeGwei: "1" }, 1);
        const claimAt = (bfGwei, tipWei) =>
          live.checkFeeCap({ getBlock: async () => ({ number: 1, baseFeePerGas: BigInt(bfGwei) * GW }) }, fees, 2n, true, "claim", tipWei, 1);
        for (const bf of [1, 2, 15]) await claimAt(bf, GW);
        await assert.rejects(claimAt(2, GW / 10n), /below a tenth of the latest base fee/, "the old 0.1 gwei tip");
        // a fully raised replacement (3x: 90 gwei cap, 3 gwei tip) is still taken
        const raised = live.feeOverrides({ mainnet: true, maxFeeGwei: "90", priorityFeeGwei: "3" }, 1);
        await live.checkFeeCap({ getBlock: async () => ({ number: 1, baseFeePerGas: 40n * GW }) }, raised, 2n, true, "claim", 3n * GW, 1);
      }
    } else {
      for (const k of ["ethMaxFeeGwei", "ethPriorityFeeGwei", "ethFeeCeilingFactor"]) assert.equal(k in fields.cli, false, k);
      for (const f of ["--mainnet", "--max-fee-gwei", "--priority-fee-gwei"]) assert.equal(args.includes(f), false, f);
    }
  }
});

test("L2: Base and Arbitrum mainnet run on their own MakerChain and nodes, with the fee cap live.js requires there; Arbitrum gets no tip", async (t) => {
  const { createCliAdapters } = require("../../ui/app/lib/maker-executor");
  for (const [network, chain, code, cap, tip] of [
    ["base-mainnet", "base-mainnet", "base", "2", "0.2"],
    ["arbitrum-mainnet", "arbitrum-mainnet", "arbitrum", "2", null],
  ]) {
    const asked = [];
    const r = rig(t, { ethRpc: (n) => (asked.push(n), { primary: "https://a.example", secondary: "https://b.example" }) });
    const checked = await r.ctl.setDraft({ ...draft, network, assets: ["ETH", "USDC"] });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    const init = r.runs.find((a) => a[0] === "maker" && a[1] === "init");
    assert.equal(r.argOf(init, "--chain"), chain);
    const takeCheck = r.runs.find((a) => a[0] === "maker" && a[1] === "take-check");
    assert.equal(r.argOf(takeCheck, "--chain"), chain);
    const cfg = JSON.parse(fs.readFileSync(r.ctl.paths.draftConfig, "utf8"));
    assert.deepEqual(cfg.markets.map((m) => m.chain), [chain, chain]);
    assert.deepEqual(await r.ctl.requestLive(checked.hash), { ok: true, live: true });
    assert.match(r.dialog.seen.at(-1).message, network === "base-mainnet" ? /on Base mainnet\?$/ : /on Arbitrum mainnet\?$/);
    assert.ok(asked.length > 0 && asked.every((n) => n === network), `the nodes asked for: ${asked.join(", ")}`);
    const fields = r.spawns.find((s) => s.bin === "electron").child.initFields;
    assert.equal(fields.allowProduction, true);
    assert.equal(fields.cli.ethMaxFeeGwei, cap);
    assert.equal(fields.cli.ethFeeCeilingFactor, 3);
    const calls = [];
    const a = createCliAdapters({ ...fields.cli, ethKeyFile: "/k", execFn: async (bin, args) => (calls.push([...args]), { stdout: "{}", stderr: "", json: {} }) });
    await a.revealCounter({ chain: code, network: "mainnet", swap_file: "/s.json" }, {}, 0, { live: false });
    const claim = calls.find((c) => c.includes("claim"));
    assert.ok(claim.includes("--mainnet"), claim.join(" "));
    assert.equal(claim[claim.indexOf("--max-fee-gwei") + 1], cap);
    if (tip) assert.equal(claim[claim.indexOf("--priority-fee-gwei") + 1], tip);
    else assert.equal(claim.includes("--priority-fee-gwei"), false, "Arbitrum ignores tips");
    // P2-2: live.js takes the maker's claim at every base fee its cap covers (a claim: cap >= 2 x base fee, so up to 1 gwei on Base), and
    // the fully raised replacement (3x) too; Arbitrum sends no tip flag, so no tip floor applies there
    if (fs.existsSync(path.join(__dirname, "..", "..", "eth", "node_modules", "ethers", "package.json"))) {
      const live = require("../../eth/scripts/live.js");
      const GW = 1_000_000_000n;
      const chainId = code === "base" ? 8453 : 42161;
      const tipWei = tip ? (BigInt(Math.round(Number(tip) * 1000)) * GW) / 1000n : null;
      const claimAt = (bfMilli, capGwei, tWei) =>
        live.checkFeeCap(
          { getBlock: async () => ({ number: 1, baseFeePerGas: (BigInt(bfMilli) * GW) / 1000n }) },
          live.feeOverrides({ mainnet: true, maxFeeGwei: capGwei, ...(tWei !== null ? { priorityFeeGwei: String(Number(tWei) / 1e9) } : {}) }, chainId),
          2n,
          true,
          "claim",
          tWei,
          chainId,
        );
      for (const bf of [10, 100, 110, 500, 1000]) await claimAt(bf, cap, tipWei);
      await assert.rejects(claimAt(1001, cap, tipWei), /fee cap/, `${code}: only the cap stops a claim`);
      if (tip) {
        await claimAt(3000, "6", tipWei * 3n);
        await assert.rejects(claimAt(110, cap, GW / 100n), /below a tenth of the latest base fee/, "Base: the old 0.01 gwei tip");
      }
    }
    // the quit confirmation and tray name the swap's own profile, never "production" for an L2 swap
    r.spawns.find((s) => s.bin === "electron").child.say({ activeSwaps: [{ swap_id: "ab".repeat(16), chain: code, network: "mainnet", asset: "ETH", phase: "locked", fill_noid_micro: "1000000" }], recoveryPending: false, degraded: false });
    assert.equal(r.ctl.atStake()[0].profile, code);
    // a relaunch reads the confirmed L2 network back
    assert.equal(mc.createMakerControl({ ...r.deps }).status().draft.network, network);
  }
});

test("L2: per-network assets, the unpinned L2 test networks and a network without nodes are refused with a sentence", async (t) => {
  assert.throws(() => mc.validateDraft({ ...good, network: "base-mainnet", assets: ["USDT"] }), /assets: ETH and USDC only \(Base\)/);
  assert.deepEqual(mc.validateDraft({ ...good, network: "arbitrum-mainnet", assets: ["USDT", "ETH"] }).assets, ["ETH", "USDT"]);
  for (const network of ["base-sepolia", "arbitrum-sepolia"]) assert.throws(() => mc.validateDraft({ ...good, network }), /not available in this version/);
  for (const network of ["base", "optimism-mainnet", "eth-mainnet", "__proto__"]) assert.throws(() => mc.validateDraft({ ...good, network }), /network/, network);
  const r = rig(t, { ethRpc: (n) => (n === "base-mainnet" ? { primary: null, secondary: null } : { primary: "https://a.example", secondary: "https://b.example" }) });
  await assert.rejects(() => r.ctl.setDraft({ ...draft, network: "base-mainnet", assets: ["ETH"] }), /no Base node is set/);
  const nets = r.ctl.status().scope.networks;
  assert.deepEqual(nets.map((n) => n.key), ["mainnet", "sepolia", "base-mainnet", "base-sepolia", "arbitrum-mainnet", "arbitrum-sepolia"]);
  assert.deepEqual(nets.filter((n) => n.available).map((n) => n.key), ["mainnet", "sepolia", "base-mainnet", "arbitrum-mainnet"]);
  assert.equal(nets.find((n) => n.key === "base-mainnet").nodes, false);
});

test("L2: going live on one network while a swap is still active on another is refused (the engine is given one network's nodes)", async (t) => {
  const r = rig(t);
  const first = await r.ctl.setDraft({ ...draft, network: "mainnet" });
  assert.deepEqual(await r.ctl.requestLive(first.hash), { ok: true, live: true });
  const host = r.spawns.find((s) => s.bin === "electron");
  host.child.say({ activeSwaps: [{ swap_id: "cd".repeat(16), chain: "eth", network: "mainnet", asset: "ETH", phase: "locked", fill_noid_micro: "1000000" }], recoveryPending: false, degraded: false });
  const next = await r.ctl.setDraft({ ...draft, network: "base-mainnet", assets: ["ETH"] });
  assert.equal(next.ok, true);
  const seen = r.dialog.seen.length;
  await assert.rejects(() => r.ctl.requestLive(next.hash), /still active on Ethereum: let it finish/);
  assert.equal(r.dialog.seen.length, seen, "no dialog is shown");
  host.child.say({ activeSwaps: [], recoveryPending: false, degraded: false });
  assert.deepEqual(await r.ctl.requestLive(next.hash), { ok: true, live: true });
});

test("L2: the maker's nodes are the network's own settings (eth.<profile>) with its default second node; an unknown network has none", () => {
  const ps = require("../../ui/app/lib/programsettings");
  const eth = ps.defaults().eth;
  const nodes = (n, e = eth) => mc.makerEthNodes(e, n, ps);
  assert.deepEqual(nodes("mainnet"), { primary: eth.production.rpc, secondary: eth.production.rpc2 });
  assert.equal(nodes("sepolia").primary, eth.sepolia.rpc);
  assert.deepEqual(nodes("base-mainnet"), { primary: eth.base.rpc, secondary: eth.base.rpc2 });
  assert.deepEqual(nodes("arbitrum-mainnet"), { primary: eth.arbitrum.rpc, secondary: eth.arbitrum.rpc2 });
  for (const n of ["base-sepolia", "arbitrum-sepolia", "optimism-mainnet", "base", null, "__proto__", "constructor"]) assert.deepEqual(nodes(n), { primary: null, secondary: null }, String(n));
  // a Base node set without a second one gets Base's default second node, never Ethereum's or Sepolia's
  assert.deepEqual(nodes("base-mainnet", { base: { rpc: "https://my-base.example", rpc2: null } }), { primary: "https://my-base.example", secondary: ps.EXTRA_ETH_MAINNET_RPCS.base.rpc2 });
  assert.deepEqual(nodes("mainnet", { production: { rpc: "https://my-eth.example" } }), { primary: "https://my-eth.example", secondary: ps.PRODUCTION_ETH_RPC2 });
});

test("L2: with no engine running, the cross-network guard reads the engine's saved state (a stale report is not trusted)", async (t) => {
  const r = rig(t);
  const first = await r.ctl.setDraft({ ...draft, network: "mainnet" });
  assert.deepEqual(await r.ctl.requestLive(first.hash), { ok: true, live: true });
  r.spawns.find((s) => s.bin === "electron").child.say({ activeSwaps: [], recoveryPending: false, degraded: false });
  await r.ctl.stop();
  // the saved state still holds an Ethereum swap (the last report said none)
  fs.writeFileSync(r.ctl.paths.executorState, JSON.stringify({ activeSwaps: { x: { chain: "eth", network: "mainnet", terminal_phase: null }, y: { chain: "eth", network: "sepolia", terminal_phase: "settled" } } }));
  const next = await r.ctl.setDraft({ ...draft, network: "arbitrum-mainnet", assets: ["ETH"] });
  assert.equal(next.ok, true);
  await assert.rejects(() => r.ctl.requestLive(next.hash), /still active on Ethereum: let it finish/);
  fs.writeFileSync(r.ctl.paths.executorState, JSON.stringify({ activeSwaps: { x: { chain: "eth", network: "mainnet", terminal_phase: "settled" } } }));
  assert.deepEqual(await r.ctl.requestLive(next.hash), { ok: true, live: true });
});
