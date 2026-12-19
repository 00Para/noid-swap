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
      write(b, cb) {
        const text = Buffer.isBuffer(b) ? b.toString("utf8") : String(b);
        child.lines.push(text.includes('"secrets"') ? "<init>" : text);
        if (text.includes('"secrets"')) child.initFields = JSON.parse(text.replace(/,"secrets":\{.*$/s, "}")); // public fields only
        if (text.includes('"op":"pause"') && text.includes('"drain"') && !child.holdDrainStatus) {
          child.say({ activeSwaps: Array.isArray(child.fakeActiveSwaps) ? child.fakeActiveSwaps : [] });
        }
        if (text.includes('"op":"status"') && !child.holdDrainStatus) {
          child.say({ activeSwaps: Array.isArray(child.fakeActiveSwaps) ? child.fakeActiveSwaps : [] });
        }
        if (text.includes('"op":"stop"')) setImmediate(() => child.emit("exit", 0));
        if (typeof cb === "function") cb();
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
    rpcPost: null,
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
  assert.equal(r.argOf(init, "--period-blocks"), String(2880 * 7));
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

test("the executor's outflow limits: a day pays out at most the budget, an hour allows at least 4 per-swap caps (capped by budget)", () => {
  const d = mc.validateDraft(good); // budget 250, cap 12.5
  assert.deepEqual(mc.outflowLimits(d, 4), { maxConcurrentSwaps: 4, maxSwapNoidMicro: "12500000", maxHourlyNoidOutflowMicro: "50000000", maxDailyNoidOutflowMicro: "250000000" });
  assert.deepEqual(mc.outflowLimits(d, 1), { maxConcurrentSwaps: 1, maxSwapNoidMicro: "12500000", maxHourlyNoidOutflowMicro: "50000000", maxDailyNoidOutflowMicro: "250000000" });
  const big = mc.validateDraft({ ...good, perSwapCapNoid: "200" });
  assert.equal(mc.outflowLimits(big, 4).maxHourlyNoidOutflowMicro, "250000000", "never above the daily budget");
  assert.equal(mc.outflowLimits(big, 1).maxHourlyNoidOutflowMicro, "250000000", "remote mode still never above the daily budget");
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
  const submitRpcs = [];
  for (let i = 0; i < fund.length; i++) if (fund[i] === "--submit-rpc") submitRpcs.push(fund[i + 1]);
  assert.deepEqual(submitRpcs, ["http://127.0.0.1:1", "http://127.0.0.1:2"], "mm-vault fund broadcasts to both Parano1d nodes");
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
  assert.deepEqual(st.vault, { startHeight: TIP, recoverAt: TIP + 2880 * 7, tip, blocksLeft: 9, expired: false, endsSoon: true, pastPeriodBoundary: false, periodBlocks: 2880 * 7, windowDays: 7 });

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
    ["base-mainnet", "base-mainnet", "base", "0.2", "0.02"],
    ["arbitrum-mainnet", "arbitrum-mainnet", "arbitrum", "0.2", null],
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
      for (const bf of [1, 10, 50, 100]) await claimAt(bf, cap, tipWei);
      await assert.rejects(claimAt(101, cap, tipWei), /fee cap/, `${code}: only the cap stops a claim`);
      if (tip) {
        await claimAt(300, "0.6", tipWei * 3n);
        await assert.rejects(claimAt(100, cap, GW / 200n), /below a tenth of the latest base fee/, "Base: a 0.005 gwei tip fails at 0.1 gwei base fee");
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

test("clearHalt clears cached halt status when host already exited after recovery-only, and throws cleanly without clearing on non-zero exit", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  fs.writeFileSync(r.ctl.paths.executorState, "{}");
  await r.ctl.stop();

  const r2 = rig(t, { dataDir: r.dataDir });
  assert.equal(r2.ctl.resumeOnLaunch(), true);
  assert.equal(r2.spawns.length, 1);
  const host = r2.spawns[0].child;
  host.say({ activeSwaps: [], recoveryPending: false, degraded: false, halted: true, haltReasons: ["lock_mismatch"] });
  await new Promise((res) => setImmediate(res));

  let st = r2.ctl.status();
  assert.equal(st.engineRunning, false);
  assert.equal(st.recoveryOnly, false);
  assert.equal(st.halted, true);
  assert.deepEqual(st.haltReasons, ["lock_mismatch"]);
  assert.equal(st.liveHash, hash);

  // non-zero --clear-halt exit fails cleanly without clearing the cached halt state
  r2.hooks.run = async (_bin, args) => (args.includes("--clear-halt") ? { code: 1, stdout: "", stderr: "state file locked\n" } : undefined);
  await assert.rejects(
    r2.ctl.clearHalt(hash),
    (e) => e instanceof mc.MakerControlError && e.status === 500 && /failed to clear the halt: state file locked/.test(e.message),
  );
  st = r2.ctl.status();
  assert.equal(st.halted, true);
  assert.deepEqual(st.haltReasons, ["lock_mismatch"]);

  // successful --clear-halt clears cached halt state immediately even though host is not restarted
  r2.hooks.run = null;
  assert.deepEqual(await r2.ctl.clearHalt(hash), { ok: true });
  st = r2.ctl.status();
  assert.equal(st.engineRunning, false);
  assert.equal(st.halted, false);
  assert.deepEqual(st.haltReasons, []);
  assert.equal(r2.spawns.length, 1, "host is not restarted when unarmed and recovery-only already exited");
});

test("addresses() reports vaultFunded=true for a funded vault still at its initial opening, and fundVault() refuses duplicate funding", async (t) => {
  const { r, p } = await stoppedWithVault(t);
  const v = JSON.parse(fs.readFileSync(p.mmVault, "utf8"));
  v.current_balance_micronoid = 20_000_000;
  v.current_slot = 609938;
  fs.writeFileSync(p.mmVault, JSON.stringify(v));
  const a = await r.ctl.addresses();
  assert.equal(a.vaultFunded, true, "vault at initial opening with positive balance/slot is funded");
  await assert.rejects(
    r.ctl.fundVault("5"),
    (e) => e instanceof mc.MakerControlError && e.status === 409 && /already funded/i.test(e.message),
  );
});

test("soak P0: requestLive() and resumeOnLaunch() pass vault cold recovery_key_hex (never hot) as addresses.makerNoid while addresses().hotWallet stays hot", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);

  const liveHost = r.spawns.find((s) => s.bin === "electron");
  assert.ok(liveHost && liveHost.child.initFields, "host received init fields");
  assert.equal(liveHost.child.initFields.addresses.makerNoid, COLD, "requestLive passes vault cold recovery address as makerNoid");
  assert.notEqual(liveHost.child.initFields.addresses.makerNoid, HOT, "requestLive never passes hot spending wallet as makerNoid");
  assert.equal((await r.ctl.addresses()).hotWallet, HOT, "hot wallet address for funding the vault stays hot");

  // Relaunch recovery-only must also pass vault cold recovery address, never hot
  fs.writeFileSync(r.ctl.paths.executorState, "{}");
  await r.ctl.stop();
  const r2 = rig(t, { dataDir: r.dataDir });
  assert.equal(r2.ctl.resumeOnLaunch(), true);
  const relaunchHost = r2.spawns.find((s) => s.bin === "electron");
  assert.equal(relaunchHost.child.initFields.addresses.makerNoid, COLD, "resumeOnLaunch passes vault cold recovery address as makerNoid");
  assert.notEqual(relaunchHost.child.initFields.addresses.makerNoid, HOT, "resumeOnLaunch never passes hot spending wallet as makerNoid");
  assert.equal((await r2.ctl.addresses()).hotWallet, HOT);
  await r2.ctl.stop();

  // Fail closed if mm-vault.json's recovery_key_hex disagrees with confirmed coldRecoveryAddress or equals hot
  const v = JSON.parse(fs.readFileSync(r.ctl.paths.mmVault, "utf8"));
  v.params.recovery_key_hex = HOT;
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));
  const r3 = rig(t, { dataDir: r.dataDir });
  assert.equal(r3.ctl.resumeOnLaunch(), false, "resumeOnLaunch fails closed when vault recovery_key_hex is mismatched / hot");
});

test("soak P1: status().activeSwaps surfaces sanitized funding refusal details (redacting URLs and paths) while unfunded", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  host.say({
    activeSwaps: [
      {
        swap_id: "b5a5508a17920000",
        asset: "ETH",
        network: "sepolia",
        phase: "created",
        funded: false,
        fill_noid_micro: "5000000",
        needs_you: true,
        funding_refusal_count: 1,
        funding_last_refusal: "HTLC recovery_recipient (o1lyvz) does not match vault cold recovery_key (o10sf2) at /Users/cash/secret/mm-vault.json via https://rpc.example/key",
        funding_retry_after: 1797184809,
      },
      {
        swap_id: "c6b6619b28030000",
        asset: "ETH",
        network: "sepolia",
        phase: "funded",
        funded: true,
        fill_noid_micro: "5000000",
        needs_you: false,
        funded_txid: "aa".repeat(32),
        funding_refusal_count: 2,
        funding_last_refusal: "stale refusal",
      },
    ],
    recoveryPending: false,
    degraded: false,
  });
  const st = r.ctl.status();
  assert.equal(st.activeSwaps.length, 2);
  const refused = st.activeSwaps[0];
  assert.equal(refused.funded, false);
  assert.equal(refused.funding_refusal_count, 1);
  assert.equal(refused.funding_retry_after, 1797184809);
  assert.match(refused.funding_last_refusal, /does not match vault cold recovery_key/);
  assert.doesNotMatch(refused.funding_last_refusal, /\/Users\/cash|https:\/\/rpc\.example/);
  assert.match(refused.funding_last_refusal, /<path>/);
  assert.match(refused.funding_last_refusal, /<redacted>/);
  const funded = st.activeSwaps[1];
  assert.equal(funded.funded, true);
  assert.equal(funded.funding_refusal_count, undefined, "funded swaps do not surface refusal fields");
  assert.equal(funded.funding_last_refusal, undefined);
});

test("startHost passes cli.submitRpcs with both Parano1d nodes when distinct, and empty array when absent/identical", async (t) => {
  // 1. Distinct primary + secondary -> submitRpcs contains [primary, secondary] so --submit-rpc broadcasts to both.
  const r = rig(t, { noid: () => ({ primary: "http://127.0.0.1:9601", secondary: "https://noid2.example/rpc", remote: false }) });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host1 = r.spawns.find((s) => s.bin === "electron").child;
  assert.deepEqual(host1.initFields.cli.submitRpcs, ["http://127.0.0.1:9601", "https://noid2.example/rpc"]);

  // 2. Identical primary & secondary -> submitRpcs is [].
  const r2 = rig(t, { noid: () => ({ primary: "http://127.0.0.1:9601", secondary: "http://127.0.0.1:9601", remote: false }) });
  const d2 = await r2.ctl.setDraft(draft);
  await r2.ctl.requestLive(d2.hash);
  const host2 = r2.spawns.find((s) => s.bin === "electron").child;
  assert.deepEqual(host2.initFields.cli.submitRpcs, []);

  // 3. No secondary -> submitRpcs is [].
  const r3 = rig(t, { noid: () => ({ primary: "http://127.0.0.1:9601", secondary: null, remote: false }) });
  const d3 = await r3.ctl.setDraft(draft);
  await r3.ctl.requestLive(d3.hash);
  const host3 = r3.spawns.find((s) => s.bin === "electron").child;
  assert.deepEqual(host3.initFields.cli.submitRpcs, []);
});

test("single-period 7-day vaults use period_blocks=20160, warn endsSoon only within 2880 blocks, and flag legacy 24h vaults pastPeriodBoundary", async (t) => {
  let tip = TIP;
  const r = rig(t, { noidTip: () => tip });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);

  const createArgs = r.runs.find((a) => a[0] === "mm-vault" && a[1] === "create");
  assert.equal(r.argOf(createArgs, "--period-blocks"), String(2880 * 7));
  assert.equal(r.argOf(createArgs, "--recover-at"), String(TIP + 2880 * 7));

  const p = r.ctl.paths;
  const v = JSON.parse(fs.readFileSync(p.mmVault, "utf8"));
  v.accounting = { next_boundary_height: TIP + 2880 * 7, spent_in_period_micronoid: 0, vault_balance_micronoid: 0, last_noid_tip: TIP };
  fs.writeFileSync(p.mmVault, JSON.stringify(v));

  // Day 1 on a fresh 7-day single-period vault: endsSoon MUST be false (never compares against period_blocks=20160!)
  tip = TIP + 100;
  assert.deepEqual(r.ctl.status().vault, {
    startHeight: TIP,
    recoverAt: TIP + 2880 * 7,
    tip,
    blocksLeft: 2880 * 7 - 1 - 100,
    expired: false,
    endsSoon: false,
    pastPeriodBoundary: false,
    periodBlocks: 2880 * 7,
    windowDays: 7,
  });

  // Just outside END_SOON_BLOCKS (2881 blocks left) -> endsSoon false; right at 2880 blocks left -> endsSoon true
  tip = TIP + 2880 * 7 - 1 - 2881;
  assert.equal(r.ctl.status().vault.endsSoon, false);
  tip = TIP + 2880 * 7 - 1 - 2880;
  assert.equal(r.ctl.status().vault.endsSoon, true);
  assert.equal(r.ctl.status().vault.pastPeriodBoundary, false);

  // Legacy 24h multi-period vault (period_blocks=2880, recover_at=TIP+20160, next_boundary_height=TIP+2880)
  v.params.period_blocks = 2880;
  v.accounting.next_boundary_height = TIP + 2880;
  fs.writeFileSync(p.mmVault, JSON.stringify(v));

  tip = TIP + 2878; // tip + 1 = TIP + 2879 < TIP + 2880
  assert.equal(r.ctl.status().vault.pastPeriodBoundary, false);

  tip = TIP + 2879; // tip + 1 = TIP + 2880 >= next_boundary_height && next_boundary_height < recover_at
  assert.equal(r.ctl.status().vault.pastPeriodBoundary, true);
  assert.equal(r.ctl.status().vault.expired, false);
  assert.equal(r.ctl.status().vault.endsSoon, false);

  // Missing accounting fails safe to pastPeriodBoundary: false
  delete v.accounting;
  fs.writeFileSync(p.mmVault, JSON.stringify(v));
  assert.equal(r.ctl.status().vault.pastPeriodBoundary, false);
});

test("fundVault deduplicates --submit-rpc when primary and secondary Parano1d URLs are identical", async (t) => {
  const r = rig(t, { noid: () => ({ primary: "http://127.0.0.1:9601", secondary: "http://127.0.0.1:9601", remote: false }) });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const v = JSON.parse(fs.readFileSync(r.ctl.paths.mmVault, "utf8"));
  v.vault_id = "maker-sepolia";
  v.initial_root_address = v.current_root_address = "o1" + "r".repeat(58);
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));
  assert.deepEqual(await r.ctl.fundVault("10"), { ok: true });
  const fund = r.runs.find((a) => a[0] === "mm-vault" && a[1] === "fund");
  const submitRpcs = [];
  for (let i = 0; i < fund.length; i++) if (fund[i] === "--submit-rpc") submitRpcs.push(fund[i + 1]);
  assert.deepEqual(submitRpcs, ["http://127.0.0.1:9601"]);
});

test("async confirmation dialog works cleanly and still enforces post-dialog re-hash guard", async (t) => {
  const r = rig(t, {
    dialog: {
      confirm: async () => {
        await new Promise((res) => setImmediate(res));
        fs.appendFileSync(r.ctl.paths.draftConfig, " ");
        return true;
      },
    },
  });
  const { hash } = await r.ctl.setDraft(draft);
  await assert.rejects(r.ctl.requestLive(hash), /changed while the dialog was open/);
  assert.equal(fs.existsSync(r.ctl.paths.config), false);

  // Clean async confirm succeeds
  const r2 = rig(t, {
    dialog: {
      confirm: async () => {
        await new Promise((res) => setImmediate(res));
        return true;
      },
    },
  });
  const okDraft = await r2.ctl.setDraft(draft);
  assert.deepEqual(await r2.ctl.requestLive(okDraft.hash), { ok: true, live: true });
});

test("ethAddress caches by vault.keyCheck() and invalidates when vault changes; status() reads settings and config once", async (t) => {
  let keyByte = 7;
  let secretCalls = 0;
  let noidCalls = 0;
  let withSettingsCalls = 0;
  const r = rig(t, {
    vault: {
      keyCheck: () => `000000000000000${keyByte}`,
      makerSecrets: () => {
        secretCalls++;
        return require("../lib/derive").makerSecrets(Buffer.alloc(32, keyByte));
      },
    },
    noid: () => {
      noidCalls++;
      return { primary: "http://127.0.0.1:1", secondary: "http://127.0.0.1:2", remote: false };
    },
    withSettings: (fn) => {
      withSettingsCalls++;
      return fn();
    },
  });
  const a1 = await r.ctl.addresses();
  const a2 = await r.ctl.addresses();
  assert.equal(a1.ethHotWallet, a2.ethHotWallet);
  assert.equal(secretCalls, 1, "second addresses() reuses cached ethHotWallet");
  // Vault changes -> keyCheck changes -> cache invalidates
  keyByte = 9;
  const a3 = await r.ctl.addresses();
  assert.notEqual(a3.ethHotWallet, a1.ethHotWallet);
  assert.equal(secretCalls, 2);

  // status() invokes withSettings once and deps.noid() once (not 3x)
  noidCalls = 0;
  withSettingsCalls = 0;
  r.ctl.status();
  assert.equal(withSettingsCalls, 1);
  assert.equal(noidCalls, 1);
});

test("selectable single-period vault duration (1, 3, 7 days), fixed-param guard, persistence, and proportional endsSoon", async (t) => {
  // validateDraft allows 1, 3, 7, undefined/null; refuses anything else
  assert.equal(mc.validateDraft(good).vaultWindowDays, null);
  assert.equal(mc.validateDraft({ ...good, vaultWindowDays: null }).vaultWindowDays, null);
  for (const days of [1, 3, 7]) assert.equal(mc.validateDraft({ ...good, vaultWindowDays: days }).vaultWindowDays, days);
  for (const bad of [0, 2, 5, 14, -1, 1.5, "7", true]) {
    assert.throws(() => mc.validateDraft({ ...good, vaultWindowDays: bad }), (e) => e instanceof mc.MakerControlError && e.status === 400 && /choose 1, 3, or 7 days/.test(e.message), String(bad));
  }

  // 1-day single-period vault: period_blocks = 2880, recover_at = TIP + 2880, endsSoon at <= 720 blocks (not right away!)
  let tip = TIP;
  const r = rig(t, { noidTip: () => tip });
  const checked1 = await r.ctl.setDraft({ ...draft, vaultWindowDays: 1 });
  assert.equal(checked1.ok, true);
  const init1 = r.runs.find((a) => a[0] === "maker" && a[1] === "init");
  assert.equal(r.argOf(init1, "--period-blocks"), "2880");
  assert.equal(r.argOf(init1, "--recover-at"), String(TIP + 2880));
  assert.equal(r.ctl.status().draft.vaultWindowDays, 1);
  await r.ctl.requestLive(checked1.hash);
  assert.equal(r.ctl.status().liveConfig.vaultWindowDays, 1);

  // Fresh 1-day vault at start: blocksLeft = 2879 -> endsSoon MUST be false
  assert.deepEqual(r.ctl.status().vault, {
    startHeight: TIP,
    recoverAt: TIP + 2880,
    tip: TIP,
    blocksLeft: 2879,
    expired: false,
    endsSoon: false,
    pastPeriodBoundary: false,
    periodBlocks: 2880,
    windowDays: 1,
  });
  // 721 blocks left -> endsSoon false; 720 blocks left -> endsSoon true
  tip = TIP + 2880 - 1 - 721;
  assert.equal(r.ctl.status().vault.endsSoon, false);
  tip = TIP + 2880 - 1 - 720;
  assert.equal(r.ctl.status().vault.endsSoon, true);

  // Existing 1-day vault refuses changing duration to 3 or 7 days, while omitting vaultWindowDays preserves 1 day
  await assert.rejects(
    r.ctl.setDraft({ ...draft, vaultWindowDays: 7 }),
    (e) => e instanceof mc.MakerControlError && e.status === 409 && /vault duration \(1 days\)/.test(e.message),
  );
  const keepOmitted = await r.ctl.setDraft({ ...draft, spreadBps: 100 });
  assert.equal(keepOmitted.ok, true);
  assert.equal(r.ctl.status().draft.vaultWindowDays, 1);

  // Persisted in maker-ui.json and restored on relaunch
  const uiSaved = JSON.parse(fs.readFileSync(r.ctl.paths.ui, "utf8"));
  assert.equal(uiSaved.vaultWindowDays, 1);
  const r2 = mc.createMakerControl({ ...r.deps });
  assert.equal(r2.status().draft.vaultWindowDays, 1);
  assert.equal(r2.status().liveConfig.vaultWindowDays, 1);

  // Legacy maker-ui.json without vaultWindowDays defaults to 7 on startup
  delete uiSaved.vaultWindowDays;
  fs.writeFileSync(r.ctl.paths.ui, JSON.stringify(uiSaved));
  const rLegacy = mc.createMakerControl({ ...r.deps });
  assert.equal(rLegacy.status().draft.vaultWindowDays, 7);
  assert.equal(rLegacy.status().liveConfig.vaultWindowDays, 7);

  // 3-day single-period vault: period_blocks = 8640, endsSoon at <= 2160 blocks
  let tip3 = TIP;
  const r3 = rig(t, { noidTip: () => tip3 });
  const checked3 = await r3.ctl.setDraft({ ...draft, vaultWindowDays: 3 });
  assert.equal(checked3.ok, true);
  await r3.ctl.requestLive(checked3.hash);
  assert.equal(r3.ctl.status().vault.periodBlocks, 8640);
  assert.equal(r3.ctl.status().vault.windowDays, 3);
  tip3 = TIP + 8640 - 1 - 2161;
  assert.equal(r3.ctl.status().vault.endsSoon, false);
  tip3 = TIP + 8640 - 1 - 2160;
  assert.equal(r3.ctl.status().vault.endsSoon, true);
});

test("addresses() returns live NOID/vault/ETH balances (excluding carriers, fallback RPC, 5s cache) and in-flight .vault-fund.json state", async (t) => {
  let nowMs = 1_800_000_000_000;
  const rpcCalls = [];
  let ethPrimaryFail = true;
  let vaultLiveMicro = 0;
  let hotSlotMicro = 15_000_000;

  const rpcPost = async (url, body) => {
    rpcCalls.push({ url, method: body.method, params: body.params });
    if (body.method === "paranoid_getSlotsByOwner") {
      return {
        jsonrpc: "2.0",
        id: 1,
        result: [
          { slot_index: 1, value: hotSlotMicro, creation_id: 100, owner: HOT, empty: false },
          // Duplicate slot_index 1 must be deduplicated
          { slot_index: 1, value: hotSlotMicro, creation_id: 100, owner: HOT, empty: false },
          // Coinbase slot (bit 63 set = 2^63 + 5): MUST be counted as plain NOID
          { slot_index: 2, value: 2_500_000, creation_id: "9223372036854775813", owner: HOT, empty: false },
          // Native-asset carrier (bit 62 set, bit 63 clear = 2^62 + 7): MUST be excluded!
          { slot_index: 3, value: 99_000_000, creation_id: 4611686018427387911, owner: HOT, empty: false },
          // Empty slot and foreign owner MUST be excluded
          { slot_index: 4, value: 50_000_000, creation_id: 10, owner: HOT, empty: true },
          { slot_index: 5, value: 50_000_000, creation_id: 10, owner: COLD, empty: false },
        ],
      };
    }
    if (body.method === "paranoid_getObjectInstances") {
      return {
        jsonrpc: "2.0",
        id: 1,
        result: {
          height: TIP,
          slots: vaultLiveMicro > 0 ? [{ slot_index: 10, value: vaultLiveMicro, creation_id: 20, owner: "o1r", empty: false }] : [],
          next_slot: null,
        },
      };
    }
    if (body.method === "paranoid_getObjectStatus") {
      // Fallback when current_slot=77 is not in first page
      return {
        jsonrpc: "2.0",
        id: 2,
        result: {
          matches_opening: true,
          tip_height: TIP,
          slot: { slot_index: 77, value: 3_000_000, creation_id: 21, owner: "o1r", empty: false },
        },
      };
    }
    if (body.method === "eth_getBalance") {
      if (url === "https://a.example" && ethPrimaryFail) throw new Error("primary timeout");
      return { jsonrpc: "2.0", id: 1, result: "0x" + 51_234_999_999_999_999n.toString(16) }; // 0.051234999... ETH -> floored 0.051234
    }
    throw new Error(`unexpected rpc ${body.method}`);
  };

  const r = rig(t, { now: () => nowMs, rpcPost });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);

  // Populate opening hex in mm-vault.json
  const v = JSON.parse(fs.readFileSync(r.ctl.paths.mmVault, "utf8"));
  v.vault_id = `maker-sepolia-${TIP}`;
  v.initial_root_address = v.current_root_address = "o1" + "r".repeat(58);
  v.initial_opening_hex = v.current_opening_hex = "aa".repeat(32);
  v.current_balance_micronoid = 0;
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));

  // Write in-flight .vault-fund.json record before on-chain confirmation
  const fundTxid = "de".repeat(32);
  fs.writeFileSync(r.ctl.paths.mmVault + ".vault-fund.json", JSON.stringify({ txid: fundTxid, amount: 10_000_000 }));

  const a1 = await r.ctl.addresses();
  assert.equal(a1.hotWallet, HOT);
  assert.equal(a1.hotWalletBalanceMicro, "17500000"); // 15 + 2.5 NOID (carrier excluded, dup deduped)
  assert.equal(a1.hotWalletBalanceNoid, "17.5");
  assert.equal(a1.vaultBalanceMicro, "0");
  assert.equal(a1.vaultBalanceNoid, "0");
  assert.equal(a1.ethHotBalanceWei, "51234999999999999");
  assert.equal(a1.ethHotBalanceEth, "0.051234"); // fell back to secondary RPC
  assert.equal(a1.vaultFunded, false);
  assert.equal(a1.vaultFundPending, true);
  assert.equal(a1.vaultFundSeen, false);
  assert.equal(a1.vaultFundTxid, fundTxid);
  assert.equal(a1.vaultFundAmountNoid, "10");

  // Second call within 5s hits cache (no extra RPC calls)
  const callCountAfterFirst = rpcCalls.length;
  nowMs += 2_000;
  const aCached = await r.ctl.addresses();
  assert.equal(rpcCalls.length, callCountAfterFirst, "within 5s TTL, balances come from cache");
  assert.equal(aCached.hotWalletBalanceMicro, "17500000");

  // After 5s TTL, vault now has 10 NOID on chain -> vaultFundSeen becomes true, vaultFundPending becomes false
  nowMs += 4_000;
  vaultLiveMicro = 10_000_000;
  const a2 = await r.ctl.addresses();
  assert.equal(a2.vaultBalanceMicro, "10000000");
  assert.equal(a2.vaultBalanceNoid, "10");
  assert.equal(a2.vaultFundSeen, true);
  assert.equal(a2.vaultFundPending, false);

  // current_slot fallback via paranoid_getObjectStatus when slot is missing from instances page
  v.current_slot = 77;
  fs.writeFileSync(r.ctl.paths.mmVault, JSON.stringify(v));
  vaultLiveMicro = 0;
  nowMs += 6_000;
  const a3 = await r.ctl.addresses();
  assert.equal(a3.vaultBalanceMicro, "3000000");
  assert.equal(a3.vaultBalanceNoid, "3");

  // Symlinked .vault-fund.json is ignored safely
  fs.unlinkSync(r.ctl.paths.mmVault + ".vault-fund.json");
  const outside = path.join(r.dataDir, "outside.json");
  fs.writeFileSync(outside, JSON.stringify({ txid: fundTxid, amount: 5_000_000 }));
  fs.symlinkSync(outside, r.ctl.paths.mmVault + ".vault-fund.json");
  const aSym = await r.ctl.addresses();
  assert.equal(aSym.vaultFundPending, false);
  assert.equal(aSym.vaultFundTxid, null);
});

test("retiredVaults() lists & enriches retired vaults (sorted unlocked-first, no paths/URLs) and revealRetiredVault() validates strictly", async (t) => {
  let nowMs = 1_800_000_000_000;
  const revealed = [];
  const rpcCalls = [];
  const rpcPost = async (_url, body) => {
    rpcCalls.push(body);
    if (body.method === "paranoid_getObjectInstances") {
      const opening = body.params[0];
      const val = opening === "11".repeat(32) ? 7_500_000 : 0;
      return { jsonrpc: "2.0", id: 1, result: { height: TIP, slots: val ? [{ slot_index: 5, value: val, creation_id: 1, owner: "o1r", empty: false }] : [], next_slot: null } };
    }
    return { jsonrpc: "2.0", id: 1, result: null };
  };

  const r = rig(t, { now: () => nowMs, rpcPost, revealFile: (p) => revealed.push(p) });
  // Empty when directory does not exist yet
  assert.deepEqual(await r.ctl.retiredVaults(), { vaults: [] });

  fs.mkdirSync(r.ctl.paths.vaultRetired, { recursive: true, mode: 0o700 });
  const mkVault = (id, recoverAt, openingHex, bal, extra = {}) => ({
    schema: "no1d-mm-vault-state-v1",
    vault_id: id,
    params: { start_height: recoverAt - 2880, period_blocks: 2880, recover_at: recoverAt, recovery_key_hex: COLD, spending_key_hex: HOT, budget_micronoid: 100_000_000, max_payout_micronoid: 10_000_000 },
    initial_root_address: "o1" + "a".repeat(58),
    current_root_address: "o1" + "b".repeat(58),
    initial_opening_hex: openingHex,
    current_opening_hex: openingHex,
    current_balance_micronoid: bal,
    closed: false,
    pending_tx: null,
    ...extra,
  });

  // 1. Locked vault (recoverAt > TIP)
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "locked-1.json"), JSON.stringify(mkVault("v-locked", TIP + 500, "22".repeat(32), 2_000_000)));
  // 2. Unlocked older vault (recoverAt <= TIP)
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "unlocked-old.json"), JSON.stringify(mkVault("v-unlocked-old", TIP - 100, "11".repeat(32), 8_000_000)));
  // 3. Unlocked newer vault (recoverAt == TIP)
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "unlocked-new.json"), JSON.stringify(mkVault("v-unlocked-new", TIP, "33".repeat(32), 1_000_000, { closed: true })));
  // Sidecar JSONs and symlinks MUST be ignored
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "unlocked-old.maker-state.json"), JSON.stringify({ params: { recover_at: TIP } }));
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "unlocked-old.maker-config.json"), JSON.stringify({ params: { recover_at: TIP } }));
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "unlocked-old.maker-ui.json"), JSON.stringify({ params: { recover_at: TIP } }));
  fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, "unlocked-old.json.vault-fund.abcd.done.json"), JSON.stringify({ params: { recover_at: TIP } }));
  const outside = path.join(r.dataDir, "secret-outside.json");
  fs.writeFileSync(outside, JSON.stringify(mkVault("v-symlink", TIP, "44".repeat(32), 99_000_000)));
  fs.symlinkSync(outside, path.join(r.ctl.paths.vaultRetired, "symlink-vault.json"));

  const res = await r.ctl.retiredVaults();
  assert.deepEqual(res.vaults.map((v) => v.filename), ["unlocked-new.json", "unlocked-old.json", "locked-1.json"]);
  // Verify live balance enrichment and fields
  const uOld = res.vaults[1];
  assert.equal(uOld.vaultId, "v-unlocked-old");
  assert.equal(uOld.unlocked, true);
  assert.equal(uOld.blocksLeft, 0);
  assert.equal(uOld.liveBalanceMicro, "7500000");
  assert.equal(uOld.liveBalanceNoid, "7.5");
  assert.equal(uOld.cachedBalanceMicro, "8000000");
  assert.equal(uOld.cachedBalanceNoid, "8");
  assert.equal(uOld.recoveryAddress, COLD);

  const locked = res.vaults[2];
  assert.equal(locked.unlocked, false);
  assert.equal(locked.blocksLeft, 500);

  // Strict security: serialized response NEVER contains local filesystem paths or RPC URLs
  const rawJson = JSON.stringify(res);
  assert.equal(rawJson.includes(r.dataDir), false);
  assert.equal(rawJson.includes("127.0.0.1"), false);
  assert.equal(rawJson.includes("opening"), false);

  // 15s cache avoids repeated RPC calls
  const callsBefore = rpcCalls.length;
  nowMs += 5_000;
  await r.ctl.retiredVaults();
  assert.equal(rpcCalls.length, callsBefore, "retired vault live balance cached for 15s");

  // revealRetiredVault: valid regular file succeeds
  assert.deepEqual(await r.ctl.revealRetiredVault("unlocked-old.json"), { ok: true });
  assert.deepEqual(revealed, [path.join(r.ctl.paths.vaultRetired, "unlocked-old.json")]);

  // revealRetiredVault: rejects traversal, sidecars, symlinks, missing files
  for (const bad of ["../outside.json", "a/b.json", "..\\x.json", "unlocked-old.maker-state.json", "unlocked-old.maker-config.json", "unlocked-old.maker-ui.json", "foo.vault-fund.1.done.json", "notjson.txt", "", null]) {
    await assert.rejects(r.ctl.revealRetiredVault(bad), (e) => e instanceof mc.MakerControlError && e.status === 400, String(bad));
  }
  await assert.rejects(r.ctl.revealRetiredVault("symlink-vault.json"), (e) => e instanceof mc.MakerControlError && e.status === 400);
  await assert.rejects(r.ctl.revealRetiredVault("does-not-exist.json"), (e) => e instanceof mc.MakerControlError && e.status === 404);

  // 501 when revealFile / recovery dialogs are not wired (non-desktop)
  const rNoDesktop = rig(t, { dataDir: r.dataDir });
  await assert.rejects(
    rNoDesktop.ctl.revealRetiredVault("unlocked-old.json"),
    (e) => e instanceof mc.MakerControlError && e.status === 501 && /desktop program only/i.test(e.message),
  );
  await assert.rejects(
    rNoDesktop.ctl.recoverRetiredVault("unlocked-old.json"),
    (e) => e instanceof mc.MakerControlError && e.status === 501 && /desktop program only/i.test(e.message),
  );

  // recoverRetiredVault: native picker + isolated secret window, passes Buffer passphrase on stdin (zero-filled after), never leaks paths
  const coldFile = path.join(r.dataDir, "cold-test.wallet");
  fs.writeFileSync(coldFile, '{"wallet":1}');
  const runCalls = [];
  const rRec = rig(t, {
    dataDir: r.dataDir,
    chooseRecoveryWallet: async () => coldFile,
    askColdWalletPass: async () => "my-cold-password",
    noid: () => ({ primary: "https://rpc1.no1dwallet.tech", secondary: "https://rpc2.no1dwallet.tech", remote: true }),
    run: async (_bin, args, opts) => {
      const stdinIsBuf = !!(opts && Buffer.isBuffer(opts.stdin));
      const stdinText = stdinIsBuf ? opts.stdin.toString("utf8") : opts && opts.stdin;
      runCalls.push({ args, stdinIsBuf, stdinText, stdinBufRef: opts && opts.stdin });
      return { code: 0, stdout: JSON.stringify({ ok: true, txid: "c".repeat(64), swept_micronoid: 100000000, recovery_recipient: "o1cold" }), stderr: "" };
    },
  });
  const recOut = await rRec.ctl.recoverRetiredVault("unlocked-old.json");
  assert.equal(recOut.ok, true);
  assert.equal(recOut.txid, "c".repeat(64));
  assert.equal(recOut.sweptNoid, "100");
  assert.ok(!JSON.stringify(recOut).includes(r.dataDir), "full host path must never leak to renderer");
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].stdinIsBuf, true, "stdin passed as Buffer so runProcess writes it");
  assert.equal(runCalls[0].stdinText, "my-cold-password");
  assert.ok(runCalls[0].stdinBufRef.equals(Buffer.alloc(16, 0)), "stdin Buffer zero-filled after recovery");
  assert.ok(runCalls[0].args.includes("--passphrase-stdin"));
  assert.ok(runCalls[0].args.includes("--require-dual-node"));
  assert.ok(!runCalls[0].args.includes("my-cold-password"), "passphrase must never appear in argv");
});

test("audit H4: alert IPC, new needsYou notifications (even when unhalted), and sticky claim-gas / cold-recovery errors", async (t) => {
  let ms = 1_800_100_000_000;
  const alerts = [];
  let ethWeiHex = "0x" + (10n ** 15n).toString(16);
  const rpcPost = async (_url, body) => {
    if (body.method === "eth_getBalance") return { jsonrpc: "2.0", id: 1, result: ethWeiHex };
    return { jsonrpc: "2.0", id: 1, result: [] };
  };
  const r = rig(t, {
    now: () => ms,
    rpcPost,
    alert: (kind, detail) => alerts.push({ kind, detail }),
  });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const ok = { activeSwaps: [], recoveryPending: false, degraded: false, halted: false, haltReasons: [], waiting: null, nodeLag: null };

  // 1. status IPC with new needsYou fires OS notification once per swap_id:reason even when halted === false
  const swapA = { swap_id: "aa".repeat(16), asset: "ETH", network: "sepolia", phase: "parked", funded: true, fill_noid_micro: "1000000", needs_you: true, parked: true, reason: "COLD_RECOVERY_REQUIRED: sweep with cold key" };
  host.say({ ...ok, activeSwaps: [swapA] });
  host.say({ ...ok, activeSwaps: [swapA] });
  assert.equal(alerts.filter((a) => a.kind === "needs_you").length, 1, "one needs_you alert per swap_id:reason");
  assert.equal(alerts[0].detail.swap_id, swapA.swap_id);
  // Different reason on same swap alerts again
  host.say({ ...ok, activeSwaps: [{ ...swapA, reason: "INSUFFICIENT_CLAIM_GAS: top up ETH" }] });
  assert.equal(alerts.filter((a) => a.kind === "needs_you").length, 2);

  // 2. msg.type === "alert" fires alarm alert with clean scrubbed title/message & sets sticky lastError
  host.stdout.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        type: "alert",
        alert: {
          code: "COLD_RECOVERY_REQUIRED",
          swap_id: swapA.swap_id,
          title: "Cold recovery needed",
          message: "Sweep /Users/cash/secret/vault.json via https://user:pw@rpc.example/v2/key",
        },
      }) + "\n",
    ),
  );
  const alarm = alerts.find((a) => a.kind === "alarm");
  assert.ok(alarm, "alert IPC triggers alarm notification");
  assert.equal(alarm.detail.title, "Cold recovery needed");
  assert.doesNotMatch(alarm.detail.message, /\/Users\/cash|rpc\.example|user:pw/);
  assert.match(alarm.detail.message, /\[redacted-path\]/);
  assert.match(alarm.detail.message, /\[redacted-url\]/);
  assert.equal(r.ctl.status().lastError, alarm.detail.message);
  assert.equal(r.ctl.status().lastErrorCode, "COLD_RECOVERY_REQUIRED", "status() exposes lastErrorCode");

  // Sticky error MUST survive >60s healthy status polls AND routine non-sticky host errors
  ms += 120_000;
  host.stdout.emit("data", Buffer.from(JSON.stringify({ type: "error", where: "cycle", message: "transient rpc hiccup" }) + "\n"));
  host.say(ok);
  assert.equal(r.ctl.status().lastError, alarm.detail.message, "sticky alert error not wiped after 60s or overwritten by routine error");
  assert.equal(r.ctl.status().lastErrorCode, "COLD_RECOVERY_REQUIRED");

  // Dead event IPC is removed and does NOT clear sticky errors; acknowledgeParked / clearHalt / stop clears COLD_RECOVERY_REQUIRED
  host.stdout.emit("data", Buffer.from(JSON.stringify({ type: "event", event: "swap-completed" }) + "\n"));
  assert.equal(r.ctl.status().lastError, alarm.detail.message, "dead event IPC must not clear sticky COLD_RECOVERY_REQUIRED");
  await r.ctl.acknowledgeParked(swapA.swap_id, hash);
  assert.equal(r.ctl.status().lastError, null, "acknowledgeParked clears sticky COLD_RECOVERY_REQUIRED");
  assert.equal(r.ctl.status().lastErrorCode, null);

  // 3. msg.type === "error" with INSUFFICIENT_CLAIM_GAS is sticky until gas is topped up (even if balanceCache was invalidated!) OR an active swap finishes cleanly
  await r.ctl.addresses(); // seed initial ETH balance (also tracked in lastEthBalanceWei)
  await r.ctl.setDraft(draft); // invalidates balanceCache (balanceCache = null), lastEthBalanceWei stays seeded!
  host.stdout.emit("data", Buffer.from(JSON.stringify({ type: "error", code: "INSUFFICIENT_CLAIM_GAS", message: "need ETH gas to claim swap" }) + "\n"));
  assert.equal(r.ctl.status().lastError, "need ETH gas to claim swap");
  assert.equal(r.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS");
  ms += 120_000;
  host.say(ok);
  assert.equal(r.ctl.status().lastError, "need ETH gas to claim swap", "INSUFFICIENT_CLAIM_GAS stays sticky past 60s");
  // Gas top-up detected via addresses() clears it immediately even though balanceCache was null at alert time
  ethWeiHex = "0x" + (5n * 10n ** 16n).toString(16);
  ms += 10_000;
  await r.ctl.addresses();
  assert.equal(r.ctl.status().lastError, null, "INSUFFICIENT_CLAIM_GAS clears once ETH balance increases (even after balanceCache invalidation)");
  assert.equal(r.ctl.status().lastErrorCode, null);

  // 3b. Sticky INSUFFICIENT_CLAIM_GAS also clears when an active swap finishes cleanly (prevActiveSwaps > activeSwaps && !halted && !newError)
  const swapActive = { swap_id: "cc".repeat(16), asset: "ETH", network: "sepolia", phase: "locked", funded: true, fill_noid_micro: "1000000", needs_you: false };
  host.say({ ...ok, activeSwaps: [swapActive] });
  host.stdout.emit("data", Buffer.from(JSON.stringify({ type: "alert", alert: { code: "INSUFFICIENT_CLAIM_GAS", message: "declining take: insufficient ETH claim-gas reserve" } }) + "\n"));
  assert.equal(r.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS");
  // Status immediately after error (same active count) clears errorSinceLastStatus but keeps sticky alert
  host.say({ ...ok, activeSwaps: [swapActive] });
  assert.equal(r.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS");
  // Active swap finishes cleanly (1 -> 0, not halted, no needsYou, no new error) -> clears sticky gas error
  host.say({ ...ok, activeSwaps: [] });
  assert.equal(r.ctl.status().lastError, null, "INSUFFICIENT_CLAIM_GAS clears when active swap finishes cleanly");
  assert.equal(r.ctl.status().lastErrorCode, null);

  // 4. msg.type === "error" with COLD_RECOVERY_REQUIRED clears on stop()
  host.stdout.emit("data", Buffer.from(JSON.stringify({ type: "error", code: "COLD_RECOVERY_REQUIRED", message: "cold recovery required" }) + "\n"));
  ms += 120_000;
  host.say(ok);
  assert.equal(r.ctl.status().lastError, "cold recovery required");
  assert.equal(r.ctl.status().lastErrorCode, "COLD_RECOVERY_REQUIRED");
  await r.ctl.stop();
  assert.equal(r.ctl.status().lastError, null, "sticky error cleared on intentional stop");
  assert.equal(r.ctl.status().lastErrorCode, null);
});

test("H4 final sign-off: addresses() never false-clears sticky INSUFFICIENT_CLAIM_GAS when committedEthWei > 0 and clears once requiredTotalWei or actual top-up is reached", async (t) => {
  let ms = 1_700_000_000_000;
  let ethWeiHex = "0x" + (20n * 10n ** 15n).toString(16); // 0.020 ETH (balance >= required 0.015, but < total 0.030!)
  const rpcPost = async (_url, body) => {
    if (body && body.method === "eth_getBalance") return { jsonrpc: "2.0", id: 1, result: ethWeiHex };
    return { jsonrpc: "2.0", id: 1, result: [] };
  };
  const r = rig(t, { now: () => ms, rpcPost });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;
  const ok = { activeSwaps: [], recoveryPending: false, degraded: false, halted: false, haltReasons: [], waiting: null, nodeLag: null };
  const activeSwap = { swap_id: "dd".repeat(16), asset: "ETH", network: "sepolia", phase: "funding_final", funded: true, fill_noid_micro: "1000000", needs_you: false };

  // Panel NOT opened yet -> lastEthBalanceAtGasAlert === null. One active swap commits 0.015 ETH, new swap needs 0.015 ETH (total 0.030 ETH).
  host.say({ ...ok, activeSwaps: [activeSwap] });
  host.stdout.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        type: "alert",
        alert: {
          code: "INSUFFICIENT_CLAIM_GAS",
          message: "declining sell-noid take: insufficient ETH claim-gas reserve (available 5000000000000000 wei < required 15000000000000000 wei)",
          requiredTotalWei: "30000000000000000",
        },
      }) + "\n",
    ),
  );
  assert.equal(r.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS");

  // First addresses() poll sees 0.020 ETH (>= 0.015 required, < 0.030 requiredTotalWei): MUST NOT clear!
  await r.ctl.addresses();
  assert.equal(r.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS", "must NOT false-clear when balance < requiredTotalWei");

  // Partial top-up to 0.025 ETH (still < 0.030 requiredTotalWei): MUST NOT clear!
  ethWeiHex = "0x" + (25n * 10n ** 15n).toString(16);
  ms += 10_000;
  await r.ctl.addresses();
  assert.equal(r.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS", "partial top-up below requiredTotalWei must NOT clear");

  // Full top-up to 0.030 ETH (>= requiredTotalWei): CLEARS!
  ethWeiHex = "0x" + (30n * 10n ** 15n).toString(16);
  ms += 10_000;
  await r.ctl.addresses();
  assert.equal(r.ctl.status().lastError, null, "reaching requiredTotalWei clears INSUFFICIENT_CLAIM_GAS");
  assert.equal(r.ctl.status().lastErrorCode, null);

  // Fallback case (no requiredTotalWei field, activeSwaps > 0, panel unopened): first addresses() poll MUST NOT false-clear even when balance >= required!
  const r2 = rig(t, { now: () => ms, rpcPost });
  const { hash: h2 } = await r2.ctl.setDraft(draft);
  await r2.ctl.requestLive(h2);
  const host2 = r2.spawns.find((s) => s.bin === "electron").child;
  ethWeiHex = "0x" + (20n * 10n ** 15n).toString(16);
  host2.say({ ...ok, activeSwaps: [activeSwap] });
  host2.stdout.emit(
    "data",
    Buffer.from(
      JSON.stringify({
        type: "alert",
        alert: {
          code: "INSUFFICIENT_CLAIM_GAS",
          message: "declining sell-noid take: insufficient ETH claim-gas reserve (required 15000000000000000 wei)",
        },
      }) + "\n",
    ),
  );
  await r2.ctl.addresses();
  assert.equal(r2.ctl.status().lastErrorCode, "INSUFFICIENT_CLAIM_GAS", "fallback without requiredTotalWei must NOT false-clear on first poll while activeSwaps > 0");
  // Actual observed top-up above baseline clears it
  ethWeiHex = "0x" + (35n * 10n ** 15n).toString(16);
  ms += 10_000;
  await r2.ctl.addresses();
  assert.equal(r2.ctl.status().lastError, null, "actual ETH balance increase clears fallback sticky gas alert");
});

test("audit M8: lastStderrLine, firstLine, IPC errors, producerLastExit, and status scrub URLs (http/https/ws/wss) and OS paths", async (t) => {
  const timers = [];
  const r = rig(t, {
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return { unref() {} };
    },
    run: async (bin, args) => {
      if (args[0] === "wallet" && args[1] === "new") {
        fs.writeFileSync(args[args.indexOf("--out") + 1], "{}");
        return { code: 0, stdout: JSON.stringify({ address: HOT }), stderr: "" };
      }
      if (args[0] === "maker" && args[1] === "init") {
        return {
          code: 1,
          stdout: "",
          stderr: "failed reading /Users/cash/Library/Application Support/vault.json via https://user:pass@eth.example/v2/SECRET_KEY and wss://relay.example/tok=9\n",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });

  // 1. firstLine scrubs URLs and OS paths in checkErrors
  const badCheck = await r.ctl.setDraft(draft);
  assert.equal(badCheck.ok, false);
  const checkMsg = badCheck.errors[0];
  assert.doesNotMatch(checkMsg, /\/Users\/cash|SECRET_KEY|user:pass|eth\.example|relay\.example/);
  assert.match(checkMsg, /\[redacted-path\]/);
  assert.match(checkMsg, /\[redacted-url\]/);

  // 2. Host stderr, producerLastExit, IPC error, waiting/nodeLag/needsYou all scrub URLs and OS paths
  const r2 = rig(t, {
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return { unref() {} };
    },
  });
  const { hash } = await r2.ctl.setDraft(draft);
  await r2.ctl.requestLive(hash);
  const host = r2.spawns.find((s) => s.bin === "electron").child;
  const prod = r2.spawns.find((s) => s.bin === "swap-cli").child;

  prod.stderr.emit("data", Buffer.from("connect wss://key:secret@relay.priv.example/feed failed at C:\\Users\\alice\\AppData\\Local\\state.json\n"));
  prod.emit("exit", 1);
  assert.doesNotMatch(r2.ctl.status().producerLastExit, /relay\.priv\.example|key:secret|C:\\Users\\alice/);
  assert.match(r2.ctl.status().producerLastExit, /\[redacted-url\]/);
  assert.match(r2.ctl.status().producerLastExit, /\[redacted-path\]/);

  host.say({
    activeSwaps: [
      {
        swap_id: "bb".repeat(16),
        asset: "ETH",
        network: "sepolia",
        phase: "parked",
        funded: true,
        fill_noid_micro: "1000000",
        needs_you: true,
        parked: true,
        reason: "RPC https://rpc.secret.example/k=1 failed at /home/alice/.noid-swap/maker/ledger.json",
      },
    ],
    waiting: { code: "NODE_LAG", reasons: ["lag on http://10.0.0.1:9601/secret from /private/var/tmp/x"] },
    nodeLag: { since: 1797041783, reason: "node https://user:pw@noid.example/rpc lags at /opt/noid/bin", kind: "noid", chain: null },
    halted: true,
    haltReasons: [
      "halt at /Users/cash/Library/Application Support/No1d Swap/maker/vault.json and C:\\Program Files (x86)\\No1d Swap\\bin.exe via https://user:pw@rpc.halt.example/k=9",
      "unc error at \\\\fileserver\\share\\No1d Swap\\state.json",
    ],
  });
  const st = r2.ctl.status();
  assert.doesNotMatch(st.needsYou[0].reason, /rpc\.secret\.example|\/home\/alice/);
  assert.doesNotMatch(st.waiting.reasons[0], /10\.0\.0\.1|\/private\/var/);
  assert.doesNotMatch(st.nodeLag.reason, /noid\.example|\/opt\/noid/);
  assert.doesNotMatch(st.haltReasons[0], /\/Users\/cash|Application Support|No1d Swap|Program Files|rpc\.halt\.example|user:pw/);
  assert.match(st.haltReasons[0], /\[redacted-path\]/);
  assert.match(st.haltReasons[0], /\[redacted-url\]/);
  assert.doesNotMatch(st.haltReasons[1], /fileserver|share|No1d Swap|state\.json/);
  assert.match(st.haltReasons[1], /\[redacted-path\]/);

  // 3. takeSlackAtTip scrubs URLs, spaced paths, and UNC paths in take-check reason
  const r3 = rig(t);
  r3.hooks.run = async (_bin, args) => {
    if (args[0] === "maker" && args[1] === "take-check") {
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: false,
          reason: "slack rule failed reading /Users/cash/Library/Application Support/No1d Swap/cfg.json from https://user:secret@rpc.slack.example/v1",
        }),
        stderr: "",
      };
    }
    return undefined;
  };
  const badSlack = await r3.ctl.setDraft(draft);
  assert.equal(badSlack.ok, false);
  assert.doesNotMatch(badSlack.errors[0], /\/Users\/cash|Application Support|No1d Swap|rpc\.slack\.example|user:secret/);
  assert.match(badSlack.errors[0], /\[redacted-path\]/);
  assert.match(badSlack.errors[0], /\[redacted-url\]/);

  host.stderr.emit("data", Buffer.from("fatal: /Users/cash/secret.json https://api.example/v2/KEY123\n"));
  host.emit("exit", 1);
  assert.doesNotMatch(r2.ctl.status().lastError, /\/Users\/cash|KEY123|api\.example/);
  assert.match(r2.ctl.status().lastError, /\[redacted-path\]/);
  assert.match(r2.ctl.status().lastError, /\[redacted-url\]/);
});

test("audit L6: retiredVaults() caches parsed metadata by (size, mtimeMs) and skips readFileSync on unchanged polls", async (t) => {
  let readCount = 0;
  const r = rig(t, { rpcPost: null });
  const retiredDir = r.ctl.paths.vaultRetired;
  fs.mkdirSync(retiredDir, { recursive: true });
  const vaultFile = path.join(retiredDir, "retired-cache-test.json");
  const makeVault = (bal) =>
    JSON.stringify({
      vault_id: "v-cache-1",
      initial_root_address: "o1root",
      current_root_address: "o1root",
      current_balance_micronoid: bal,
      params: { start_height: TIP - 500, period_blocks: 2880, recover_at: TIP + 100, recovery_key_hex: COLD },
    });
  fs.writeFileSync(vaultFile, makeVault(5_000_000));

  // Wrap fs so we can count readFileSync calls on retiredDir
  const wrappedFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === "readFileSync") {
        return (p, ...rest) => {
          if (String(p).includes("retired-cache-test.json")) readCount += 1;
          return target.readFileSync(p, ...rest);
        };
      }
      const val = target[prop];
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  const rCached = mc.createMakerControl({ ...r.deps, fs: wrappedFs, rpcPost: null });

  const first = await rCached.retiredVaults();
  assert.equal(first.vaults.length, 1);
  assert.equal(first.vaults[0].cachedBalanceMicro, "5000000");
  assert.equal(readCount, 1, "first poll reads the file once");

  // Repeated polls with identical (size, mtimeMs) MUST skip readFileSync
  const second = await rCached.retiredVaults();
  const third = await rCached.retiredVaults();
  assert.equal(second.vaults[0].cachedBalanceMicro, "5000000");
  assert.equal(third.vaults[0].cachedBalanceMicro, "5000000");
  assert.equal(readCount, 1, "unchanged polls hit retiredMetaCache and skip readFileSync");

  // Modifying the file (new size + mtimeMs) invalidates the cache entry and re-reads
  fs.writeFileSync(vaultFile, makeVault(12_345_678));
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(vaultFile, future, future);
  const fourth = await rCached.retiredVaults();
  assert.equal(fourth.vaults[0].cachedBalanceMicro, "12345678");
  assert.equal(readCount, 2, "changed (size, mtimeMs) re-reads the file");
});

test("Check settings refuses when all planned_quotes are suppressed by gas floor and surfaces the reason", async (t) => {
  const r = rig(t, {
    liveTick: () => ({
      mode: "live",
      halted: false,
      halt_reasons: [],
      planned_quotes: [],
      warnings: ["market eth-mainnet/eth sell-noid tier 0: the clamped quote's spread does not cover gas; suppressed"],
    }),
  });
  const res = await r.ctl.setDraft(draft);
  assert.equal(res.ok, false);
  assert.match(res.errors[0], /0 offers/i);
  assert.match(res.errors[1], /does not cover gas; suppressed/);
});

test("M1: retiredVaults() probes noidDataDir safely and recoverRetiredVault() handles real Buffer stdin, auto-match, cold-secret, and fallback picker", async (t) => {
  const rBase = rig(t);
  fs.mkdirSync(rBase.ctl.paths.vaultRetired, { recursive: true, mode: 0o700 });
  const mkVault = (id, recoverAt, extra = {}) => ({
    schema: "no1d-mm-vault-state-v1",
    vault_id: id,
    params: { start_height: recoverAt - 2880, period_blocks: 2880, recover_at: recoverAt, recovery_key_hex: COLD, spending_key_hex: HOT, budget_micronoid: 100_000_000, max_payout_micronoid: 10_000_000 },
    initial_root_address: "o1" + "a".repeat(58),
    current_root_address: "o1" + "b".repeat(58),
    initial_opening_hex: "11".repeat(32),
    current_opening_hex: "11".repeat(32),
    current_balance_micronoid: 10_000_000,
    closed: false,
    pending_tx: null,
    ...extra,
  });
  fs.writeFileSync(path.join(rBase.ctl.paths.vaultRetired, "unlocked.json"), JSON.stringify(mkVault("v-unlocked", TIP - 10)));
  fs.writeFileSync(path.join(rBase.ctl.paths.vaultRetired, "locked.json"), JSON.stringify(mkVault("v-locked", TIP + 200)));
  fs.writeFileSync(path.join(rBase.ctl.paths.vaultRetired, "closed.json"), JSON.stringify(mkVault("v-closed", TIP - 10, { closed: true })));

  const noidDir = path.join(rBase.dataDir, "fake-parano1d-data");
  fs.mkdirSync(noidDir, { recursive: true, mode: 0o700 });
  const walletKeyPath = path.join(noidDir, "wallet.key");
  fs.writeFileSync(walletKeyPath, Buffer.alloc(48, 9));
  const matchedWalletFile = path.join(noidDir, "cold-match.wallet");
  fs.writeFileSync(matchedWalletFile, '{"wallet":1}');

  // 1. Default runProcess via mocked spawn receives Buffer stdin (not dropped string!) and zero-fills it
  const spawnPipes = [];
  const rSpawn = mc.createMakerControl({
    ...rBase.deps,
    run: undefined,
    spawn: (bin, args) => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      let captured = null;
      c.stdin = {
        end(buf) {
          captured = Buffer.isBuffer(buf) ? Buffer.from(buf) : null;
          spawnPipes.push({ bin, args, captured, rawRef: buf });
          setImmediate(() => {
            c.stdout.emit("data", Buffer.from(JSON.stringify({ ok: true, txid: "d".repeat(64), swept_micronoid: 5_000_000 })));
            c.emit("close", 0);
          });
        },
      };
      c.kill = () => {};
      return c;
    },
    chooseRecoveryWallet: async () => matchedWalletFile,
    askColdWalletPass: async () => "pipe-pass-99",
  });
  const spawnRes = await rSpawn.recoverRetiredVault("unlocked.json", { mode: "file" });
  assert.equal(spawnRes.ok, true);
  assert.equal(spawnPipes.length, 1);
  assert.equal(spawnPipes[0].captured.toString("utf8"), "pipe-pass-99");
  assert.ok(spawnPipes[0].rawRef.equals(Buffer.alloc(12, 0)), "runProcess stdin buffer zero-filled");

  // 2. match-wallet with noid-key: retiredVaults() marks hasMatchedLocalWallet without probing locked/closed or leaking paths
  let matchMode = "noid-key";
  let confirmCalls = 0;
  let pickerCalls = 0;
  let passCalls = 0;
  let methodCalls = 0;
  let secretCalls = 0;
  const cliCalls = [];
  const rAuto = mc.createMakerControl({
    ...rBase.deps,
    noidDataDir: () => noidDir,
    askColdKeyConfirm: async () => ((confirmCalls += 1), true),
    askColdWalletPass: async () => ((passCalls += 1), "wallet-pass"),
    chooseRecoveryWallet: async () => ((pickerCalls += 1), matchedWalletFile),
    chooseRecoveryMethod: async () => ((methodCalls += 1), "cold-key"),
    askColdRecoverySecret: async () => ((secretCalls += 1), "0x" + "ab".repeat(32)),
    run: async (_bin, args, opts) => {
      const stdinBuf = opts && opts.stdin;
      cliCalls.push({
        args: args.slice(),
        stdinIsBuf: Buffer.isBuffer(stdinBuf),
        stdinCopy: Buffer.isBuffer(stdinBuf) ? stdinBuf.toString("utf8") : null,
        stdinRef: stdinBuf || null,
      });
      if (args[0] === "mm-vault" && args[1] === "match-wallet") {
        if (matchMode === "noid-key") {
          return { code: 0, stdout: JSON.stringify({ ok: true, recovery_address: COLD, unique: true, matches: [{ kind: "noid-key", filename: "wallet.key", index: 2 }], warnings: [] }), stderr: "" };
        }
        if (matchMode === "wallet-file") {
          return { code: 0, stdout: JSON.stringify({ ok: true, recovery_address: COLD, unique: true, matches: [{ kind: "wallet-file", filename: "cold-match.wallet", index: null }], warnings: [] }), stderr: "" };
        }
        return { code: 0, stdout: JSON.stringify({ ok: true, recovery_address: COLD, unique: false, matches: [], warnings: [] }), stderr: "" };
      }
      if (args[0] === "mm-vault" && args[1] === "recover") {
        return { code: 0, stdout: JSON.stringify({ ok: true, txid: "e".repeat(64), swept_micronoid: 9_000_000, recovery_recipient: COLD }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });

  const list = await rAuto.retiredVaults();
  assert.equal(cliCalls.filter((c) => c.args[1] === "match-wallet").length, 1, "only unlocked non-closed non-pending vault is probed");
  const uItem = list.vaults.find((v) => v.filename === "unlocked.json");
  const lItem = list.vaults.find((v) => v.filename === "locked.json");
  const cItem = list.vaults.find((v) => v.filename === "closed.json");
  assert.equal(uItem.hasMatchedLocalWallet, true);
  assert.equal(uItem.matchedWalletKind, "noid-key");
  assert.equal(lItem.hasMatchedLocalWallet, false);
  assert.equal(lItem.matchedWalletKind, null);
  assert.equal(cItem.hasMatchedLocalWallet, false);
  assert.ok(!JSON.stringify(list).includes(noidDir) && !JSON.stringify(list).includes("wallet.key"), "no directory path or wallet filename leaked");

  // Auto-recover uses --recovery-key-file + --recovery-index 2, skips picker/password/passphrase-stdin
  const autoKeyRes = await rAuto.recoverRetiredVault("unlocked.json");
  assert.equal(autoKeyRes.ok, true);
  assert.equal(confirmCalls, 1);
  assert.equal(pickerCalls, 0);
  assert.equal(passCalls, 0);
  const recKeyCall = cliCalls.at(-1);
  assert.ok(recKeyCall.args.includes("--recovery-key-file"));
  assert.equal(recKeyCall.args[recKeyCall.args.indexOf("--recovery-key-file") + 1], walletKeyPath);
  assert.equal(recKeyCall.args[recKeyCall.args.indexOf("--recovery-index") + 1], "2");
  assert.equal(recKeyCall.args.includes("--passphrase-stdin"), false);

  // 3. Unique wallet-file match skips picker, asks password, passes Buffer stdin
  matchMode = "wallet-file";
  const autoFileRes = await rAuto.recoverRetiredVault("unlocked.json");
  assert.equal(autoFileRes.ok, true);
  assert.equal(pickerCalls, 0, "skipped native picker on unique wallet-file match");
  assert.equal(passCalls, 1);
  const recFileCall = cliCalls.at(-1);
  assert.equal(recFileCall.args[recFileCall.args.indexOf("--recovery-wallet") + 1], matchedWalletFile);
  assert.ok(recFileCall.args.includes("--passphrase-stdin"));
  assert.equal(recFileCall.stdinIsBuf, true);
  assert.equal(recFileCall.stdinCopy, "wallet-pass");
  assert.ok(recFileCall.stdinRef.equals(Buffer.alloc(11, 0)), "wallet password Buffer zero-filled");

  // 4. Zero match -> chooseRecoveryMethod -> cold-key -> --recovery-secret-stdin with zero-filled Buffer
  matchMode = "none";
  const autoSecretRes = await rAuto.recoverRetiredVault("unlocked.json");
  assert.equal(autoSecretRes.ok, true);
  assert.equal(methodCalls, 1);
  assert.equal(secretCalls, 1);
  const recSecCall = cliCalls.at(-1);
  assert.ok(recSecCall.args.includes("--recovery-secret-stdin"));
  assert.equal(recSecCall.args.includes("--passphrase-stdin"), false);
  assert.equal(recSecCall.stdinIsBuf, true);
  assert.equal(recSecCall.stdinCopy, "ab".repeat(32));
  assert.ok(recSecCall.stdinRef.equals(Buffer.alloc(64, 0)), "cold recovery secret Buffer zero-filled");

  // 5. Direct mode: "cold-key" scrubs secret and paths on CLI failure, and invalid mode rejects with 400
  const secretCanary = "cd".repeat(32);
  const rFail = mc.createMakerControl({
    ...rBase.deps,
    askColdRecoverySecret: async () => secretCanary,
    run: async () => ({ code: 1, stdout: "", stderr: `error opening ${rBase.ctl.paths.vaultRetired}/unlocked.json for ${secretCanary}` }),
  });
  await assert.rejects(
    rFail.recoverRetiredVault("unlocked.json", { mode: "cold-key" }),
    (e) => e instanceof mc.MakerControlError && e.status === 502 && !e.message.includes(secretCanary) && !e.message.includes(rBase.dataDir),
  );
  await assert.rejects(
    rAuto.recoverRetiredVault("unlocked.json", { mode: "bogus" }),
    (e) => e instanceof mc.MakerControlError && e.status === 400,
  );

  // 6. Symlinked noidDataDir fails soft in retiredVaults()
  const linkDir = path.join(rBase.dataDir, "link-parano1d");
  fs.symlinkSync(noidDir, linkDir, "dir");
  const rSym = mc.createMakerControl({ ...rBase.deps, noidDataDir: () => linkDir });
  const symList = await rSym.retiredVaults();
  assert.equal(symList.vaults.find((v) => v.filename === "unlocked.json").hasMatchedLocalWallet, false);

  // 7. Audit M1: mode="retry-pending" runs --retry-pending with 240_000 ms timeout and zero secret prompts
  let retryCall = null;
  const rRetry = mc.createMakerControl({
    ...rBase.deps,
    chooseRecoveryWallet: undefined,
    askColdWalletPass: undefined,
    askColdRecoverySecret: undefined,
    askColdKeyConfirm: undefined,
    run: async (_bin, args, opts) => {
      retryCall = { args, opts };
      return { code: 0, stdout: JSON.stringify({ txid: "ee".repeat(32), swept_micronoid: 10_000_000 }), stderr: "" };
    },
  });
  const retryRes = await rRetry.recoverRetiredVault("unlocked.json", { mode: "retry-pending" });
  assert.equal(retryRes.ok, true);
  assert.ok(retryCall.args.includes("--retry-pending"));
  assert.equal(retryCall.args.includes("--passphrase-stdin"), false);
  assert.equal(retryCall.opts.timeoutMs, 240_000);
});

// =========================================================================
// v0.8.2 Security & Reliability Fixes (P1-6, P1-7, P1-8, P2 A-M1..M3, M-3..M-5)
// =========================================================================

test("v0.8.2 P1-6 (A-H1): syncRetiredVault(), auto-sync on pending retired vaults, retry-pending expiry sync, and archiveRetiredVault()", async (t) => {
  let nowMs = 1_800_500_000_000;
  let liveVaultBalance = "0";
  const rpcPost = async (_url, body) => {
    if (body && body.method === "paranoid_getObjectInstances") {
      return { jsonrpc: "2.0", id: 1, result: { slots: liveVaultBalance === "0" ? [] : [{ slot_index: 1, value: liveVaultBalance, empty: false }] } };
    }
    return { jsonrpc: "2.0", id: 1, result: [] };
  };
  const syncCalls = [];
  let syncMode = "clear-expired";
  const r = rig(t, {
    now: () => nowMs,
    rpcPost,
    run: async (_bin, args) => {
      if (args[0] === "mm-vault" && args[1] === "sync") {
        const vp = args[args.indexOf("--vault") + 1];
        syncCalls.push(args.slice());
        const v = JSON.parse(fs.readFileSync(vp, "utf8"));
        if (syncMode === "clear-expired") {
          v.pending_tx = null;
          v.closed = false;
          fs.writeFileSync(vp, JSON.stringify(v));
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, closed: false, busy_pending_tx: false, cleared_pending_txid: "aa".repeat(32), reconciled_action: "cleared_expired_pending_tx" }),
            stderr: "",
          };
        }
        if (syncMode === "finalize-close") {
          v.pending_tx = null;
          v.closed = true;
          v.current_balance_micronoid = 0;
          fs.writeFileSync(vp, JSON.stringify(v));
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, closed: true, busy_pending_tx: false, confirmed_txid: "bb".repeat(32), reconciled_action: "confirmed_recover" }),
            stderr: "",
          };
        }
        if (syncMode === "still-awaiting") {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, closed: false, busy_pending_tx: true, pending_txid: "cc".repeat(32), reconciled_action: "awaiting_recover_finality" }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: `sync error at ${vp} https://user:pw@rpc.example/key` };
      }
      if (args[0] === "mm-vault" && args[1] === "recover" && args.includes("--retry-pending")) {
        return {
          code: 1,
          stdout: "",
          stderr: "pending recover aaaa validity window expired (next block 500200 > effective_last_valid_height 500144); wait for finality and run `mm-vault sync`",
        };
      }
      return { code: 0, stdout: "{}", stderr: "" };
    },
  });

  fs.mkdirSync(r.ctl.paths.vaultRetired, { recursive: true, mode: 0o700 });
  const mkVault = (id, extra = {}) => ({
    schema: "no1d-mm-vault-state-v1",
    vault_id: id,
    params: { start_height: TIP - 5000, period_blocks: 2880, recover_at: TIP - 10, recovery_key_hex: COLD, spending_key_hex: HOT, budget_micronoid: 100_000_000, max_payout_micronoid: 10_000_000 },
    initial_root_address: "o1" + "a".repeat(58),
    current_root_address: "o1" + "b".repeat(58),
    initial_opening_hex: "11".repeat(32),
    current_opening_hex: "11".repeat(32),
    current_balance_micronoid: 10_000_000,
    closed: false,
    pending_tx: { kind: "recover", txid: "aa".repeat(32) },
    ...extra,
  });

  // 1. Path traversal / bad filename rejected by syncRetiredVault & archiveRetiredVault
  for (const bad of ["../escape.json", "a/b.json", "bad.maker-state.json", "notjson.txt", ""]) {
    await assert.rejects(r.ctl.syncRetiredVault(bad), (e) => e instanceof mc.MakerControlError && e.status === 400);
    await assert.rejects(r.ctl.archiveRetiredVault(bad), (e) => e instanceof mc.MakerControlError && e.status === 400);
  }

  // 2. Auto-sync in retiredVaults() runs mm-vault sync on hasPendingTx && !closed and refreshes state; rate-limited for 45s
  const pendingFile = path.join(r.ctl.paths.vaultRetired, "pending-auto.json");
  fs.writeFileSync(pendingFile, JSON.stringify(mkVault("v-pending-auto")));
  syncMode = "still-awaiting";
  let list = await r.ctl.retiredVaults();
  assert.equal(syncCalls.length, 1, "retiredVaults() auto-syncs pending retired vault");
  assert.ok(syncCalls[0].includes("--require-dual-node"));
  assert.equal(list.vaults[0].hasPendingTx, true);

  // Within 45s TTL, repeated poll does NOT re-run mm-vault sync
  nowMs += 10_000;
  await r.ctl.retiredVaults();
  assert.equal(syncCalls.length, 1, "auto-sync is rate-limited within 45s TTL");

  // After TTL expires, sync clears expired pending_tx -> hasPendingTx flips false
  nowMs += 40_000;
  syncMode = "clear-expired";
  list = await r.ctl.retiredVaults();
  assert.equal(syncCalls.length, 2);
  assert.equal(list.vaults[0].hasPendingTx, false, "cleared expired pending_tx unlocks recovery UI");
  assert.equal(list.vaults[0].closed, false);

  // 3. Explicit syncRetiredVault() reconciles and scrubs errors
  fs.writeFileSync(pendingFile, JSON.stringify(mkVault("v-pending-auto")));
  syncMode = "finalize-close";
  const syncOut = await r.ctl.syncRetiredVault("pending-auto.json");
  assert.equal(syncOut.ok, true);
  assert.equal(syncOut.closed, true);
  assert.equal(syncOut.hasPendingTx, false);
  assert.equal(syncOut.reconciledAction, "confirmed_recover");

  syncMode = "fail";
  await assert.rejects(
    r.ctl.syncRetiredVault("pending-auto.json"),
    (e) => e instanceof mc.MakerControlError && e.status === 502 && !e.message.includes(r.dataDir) && !e.message.includes("rpc.example"),
  );

  // 4. retry-pending expiry automatically runs mm-vault sync and clears expired pending tx
  const retryFile = path.join(r.ctl.paths.vaultRetired, "retry-expired.json");
  fs.writeFileSync(retryFile, JSON.stringify(mkVault("v-retry-expired")));
  syncMode = "clear-expired";
  const retryCleared = await r.ctl.recoverRetiredVault("retry-expired.json", { mode: "retry-pending" });
  assert.equal(retryCleared.ok, true);
  assert.equal(retryCleared.synced, true);
  assert.equal(retryCleared.pendingCleared, true);
  assert.equal(retryCleared.closed, false);

  // retry-pending when still awaiting finality throws calm 409
  fs.writeFileSync(retryFile, JSON.stringify(mkVault("v-retry-expired")));
  syncMode = "still-awaiting";
  await assert.rejects(
    r.ctl.recoverRetiredVault("retry-expired.json", { mode: "retry-pending" }),
    (e) => e instanceof mc.MakerControlError && e.status === 409 && /18-block finality/i.test(e.message),
  );

  // 5. archiveRetiredVault(): refuses pending or non-zero unclosed vaults; moves closed / verified-zero vault + sidecars to archived/
  await assert.rejects(
    r.ctl.archiveRetiredVault("retry-expired.json"),
    (e) => e instanceof mc.MakerControlError && e.status === 409 && /pending/i.test(e.message),
  );
  const zeroFile = path.join(r.ctl.paths.vaultRetired, "swept-zero.json");
  const zeroSidecar1 = path.join(r.ctl.paths.vaultRetired, "swept-zero.maker-state.json");
  const zeroSidecar2 = path.join(r.ctl.paths.vaultRetired, "swept-zero.json.successors.jsonl");
  fs.writeFileSync(zeroFile, JSON.stringify(mkVault("v-swept-zero", { pending_tx: null, closed: false })));
  fs.writeFileSync(zeroSidecar1, "{}");
  fs.writeFileSync(zeroSidecar2, "");

  liveVaultBalance = "5000000";
  await assert.rejects(
    r.ctl.archiveRetiredVault("swept-zero.json"),
    (e) => e instanceof mc.MakerControlError && e.status === 409 && /non-zero/i.test(e.message),
  );

  liveVaultBalance = "0";
  const archRes = await r.ctl.archiveRetiredVault("swept-zero.json");
  assert.deepEqual(archRes, { ok: true, archived: "swept-zero.json" });
  assert.equal(fs.existsSync(zeroFile), false);
  assert.equal(fs.existsSync(zeroSidecar1), false);
  assert.equal(fs.existsSync(zeroSidecar2), false);
  assert.ok(fs.existsSync(path.join(r.ctl.paths.vaultRetired, "archived", "swept-zero.json")));
  assert.ok(fs.existsSync(path.join(r.ctl.paths.vaultRetired, "archived", "swept-zero.maker-state.json")));
  assert.ok(fs.existsSync(path.join(r.ctl.paths.vaultRetired, "archived", "swept-zero.json.successors.jsonl")));
});

test("v0.8.2 P1-7 (A-H2): startHost() zero-fills init secret buffer only in async stdin.write callback (and in finally on sync throw)", async (t) => {
  let capturedBuf = null;
  let flushWrite = null;
  const r = rig(t, {
    spawn: (bin, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      child.stdin = new EventEmitter();
      child.stdin.destroyed = false;
      child.stdin.write = (buf, cb) => {
        capturedBuf = buf;
        flushWrite = () => cb();
        return true;
      };
      return child;
    },
  });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  assert.ok(Buffer.isBuffer(capturedBuf), "init line passed as Buffer");
  assert.equal(capturedBuf.every((b) => b === 0), false, "buffer MUST NOT be zeroed synchronously while async write is in flight");
  assert.ok(capturedBuf.toString("utf8").includes('"secrets":{'), "secrets intact until write callback fires");
  flushWrite();
  assert.equal(capturedBuf.every((b) => b === 0), true, "buffer zero-filled inside write callback");

  // Synchronous throw in stdin.write -> finally zeroes buffer immediately and cleans up host
  let thrownBuf = null;
  let killed = false;
  const rThrow = rig(t, {
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        killed = true;
      };
      child.stdin = new EventEmitter();
      child.stdin.destroyed = false;
      child.stdin.write = (buf) => {
        thrownBuf = buf;
        throw new Error("EPIPE sync");
      };
      return child;
    },
  });
  const { hash: h2 } = await rThrow.ctl.setDraft(draft);
  await assert.rejects(rThrow.ctl.requestLive(h2), /EPIPE sync/);
  assert.ok(Buffer.isBuffer(thrownBuf));
  assert.equal(thrownBuf.every((b) => b === 0), true, "sync throw before handoff zero-fills buffer in finally");
  assert.equal(killed, true);
  assert.equal(rThrow.ctl.status().engineRunning, false);
});

test("v0.8.2 P1-8 (A-H3 / M-6): error listeners on host, host.stdin, producer, and try/catch guarded restart timers", async (t) => {
  const timers = [];
  const alerts = [];
  let failNextSecret = false;
  let failNextProducerSpawn = false;
  const children = [];
  const r = rig(t, {
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return { unref() {} };
    },
    alert: (kind, detail) => alerts.push({ kind, detail }),
    vault: {
      makerSecrets: () => {
        if (failNextSecret) throw new Error("vault locked at /Users/cash/secret");
        return require("../lib/derive").makerSecrets(Buffer.alloc(32, 7));
      },
    },
    spawn: (bin, args) => {
      if (bin === "swap-cli" && failNextProducerSpawn) throw new Error("ENOENT /opt/swap-cli");
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.destroyed = false;
      child.stdin.write = (b, cb) => {
        if (typeof cb === "function") cb();
      };
      child.kill = () => {};
      children.push({ bin, args, child });
      return child;
    },
  });

  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const hostChild = children.find((c) => c.bin === "electron").child;
  const prodChild = children.find((c) => c.bin === "swap-cli").child;

  assert.ok(hostChild.listenerCount("error") >= 1, "host child has error listener");
  assert.ok(hostChild.stdin.listenerCount("error") >= 1, "host stdin has error listener");
  assert.ok(prodChild.listenerCount("error") >= 1, "producer child has error listener");

  // Emitting EPIPE on host.stdin must NOT throw
  assert.doesNotThrow(() => hostChild.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));

  // Emitting error on producer handles cleanly and schedules backoff restart; throwing inside producer restart timer does NOT crash
  assert.doesNotThrow(() => prodChild.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })));
  assert.match(r.ctl.status().producerLastExit, /ENOENT/);
  failNextProducerSpawn = true;
  assert.doesNotThrow(() => timers.at(-1).fn());
  failNextProducerSpawn = false;

  // Emitting error on host schedules restart; throwing inside host restart timer does NOT crash, disarms, and fires alarm
  assert.doesNotThrow(() => hostChild.emit("error", Object.assign(new Error("spawn ENOENT /usr/bin/electron"), { code: "ENOENT" })));
  const restartTimer = timers.at(-1);
  assert.equal(restartTimer.ms, 3000);
  failNextSecret = true;
  assert.doesNotThrow(() => restartTimer.fn());
  assert.equal(r.ctl.status().armed, false, "failed restart timer cleanly disarms");
  assert.doesNotMatch(r.ctl.status().lastError, /\/Users\/cash/);
  assert.ok(alerts.some((a) => a.kind === "alarm" && a.detail && a.detail.code === "ENGINE_STOPPED"), "failed restart fires alarm");
});

test("v0.8.2 P2 (A-M1): drain() queries fresh host status instead of trusting stale 5s cache, and checks disk when !host", async (t) => {
  const r = rig(t);
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const host = r.spawns.find((s) => s.bin === "electron").child;

  // Stale cached status says 0 active swaps
  host.say({ activeSwaps: [] });
  // Meanwhile a brand-new swap was accepted on the host 1 second ago
  host.fakeActiveSwaps = [{ swap_id: "aa".repeat(16), asset: "ETH", network: "sepolia", phase: "funding_final", funded: true, fill_noid_micro: "1000000" }];

  const drainOut = await r.ctl.drain();
  assert.equal(r.ctl.status().engineRunning, true, "drain() must NOT stop host while fresh status reports an active swap");
  assert.equal(r.ctl.status().draining, true);
  assert.equal(host.lines.some((l) => l.includes('"op":"stop"')), false, "must NOT send op:stop while swap active");
  assert.ok(drainOut.drainEtaSeconds > 0);

  // Once the swap actually finishes, host status with [] disarms and stops
  host.say({ activeSwaps: [] });
  await new Promise((res) => setImmediate(res));
  assert.equal(r.ctl.status().engineRunning, false);
  assert.equal(r.ctl.status().armed, false);

  // When !host, drain() fails closed if executorState has an active swap or is unreadable, and disarms when 0 on disk
  const r2 = rig(t, {
    setTimeout: () => ({ unref() {} }),
  });
  const { hash: h2 } = await r2.ctl.setDraft(draft);
  await r2.ctl.requestLive(h2);
  const host2 = r2.spawns.find((s) => s.bin === "electron").child;
  fs.writeFileSync(r2.ctl.paths.executorState, JSON.stringify({ activeSwaps: { s1: { swap_id: "s1", terminal_phase: null } } }));
  host2.emit("exit", 1); // host is now null (waiting on restart timer), armedHash still set
  const dDiskActive = await r2.ctl.drain();
  assert.equal(r2.ctl.status().armed, true, "must NOT disarm when !host and active swap exists on disk");
  assert.ok(dDiskActive.drainEtaSeconds > 0);

  // Corrupt state also fails closed
  fs.writeFileSync(r2.ctl.paths.executorState, "{corrupt");
  await r2.ctl.drain();
  assert.equal(r2.ctl.status().armed, true, "must NOT disarm when !host and executorState is unreadable");

  // 0 active swaps on disk -> disarms cleanly
  fs.writeFileSync(r2.ctl.paths.executorState, JSON.stringify({ activeSwaps: { s1: { swap_id: "s1", terminal_phase: "settled" } } }));
  const dDiskEmpty = await r2.ctl.drain();
  assert.equal(r2.ctl.status().armed, false);
  assert.equal(dDiskEmpty.drainEtaSeconds, 0);
});

test("v0.8.2 P2 (Claude 03:M-4): clearHalt() cancels pending 3s restart timer and never spawns a second orphaned engine", async (t) => {
  const timers = [];
  let releaseClearTool = null;
  const r = rig(t, {
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return { unref() {} };
    },
  });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const hosts = () => r.spawns.filter((s) => s.bin === "electron");
  assert.equal(hosts().length, 1);

  // Host crashes -> schedules 3s restart timer while host === null
  hosts()[0].child.emit("exit", 1);
  assert.equal(r.ctl.status().engineRunning, false);
  const pendingTimer = timers.at(-1);
  assert.equal(pendingTimer.ms, 3000);

  // Hold maker-executor-cli.js --clear-halt in flight and fire the old 3s restart timer mid-flight
  r.hooks.run = async (_bin, args) => {
    if (args.includes("--clear-halt")) {
      await new Promise((resolve) => {
        releaseClearTool = resolve;
      });
      return { code: 0, stdout: "{}", stderr: "" };
    }
    return undefined;
  };
  const clearP = r.ctl.clearHalt(hash);
  await new Promise((res) => setImmediate(res));
  assert.ok(typeof releaseClearTool === "function", "clear-halt tool is in flight");
  pendingTimer.fn(); // stale 3s restart timer fires while clearHalt runs!
  assert.equal(hosts().length, 1, "stale restart timer MUST NOT spawn a second engine while clearHalt runs");
  releaseClearTool();
  const clearRes = await clearP;
  assert.deepEqual(clearRes, { ok: true });
  assert.equal(hosts().length, 2, "exactly one fresh engine spawned after clearHalt");
  assert.equal(r.ctl.status().engineRunning, true);
});

test("v0.8.2 P2 (Claude 03:M-3): crash counter decays across healthy window; 6 rapid crashes fire alarm notification", async (t) => {
  let nowMs = 1_800_000_000_000;
  const timers = [];
  const alerts = [];
  const r = rig(t, {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return { unref() {} };
    },
    alert: (kind, detail) => alerts.push({ kind, detail }),
  });
  const { hash } = await r.ctl.setDraft(draft);
  await r.ctl.requestLive(hash);
  const hosts = () => r.spawns.filter((s) => s.bin === "electron");

  // 6 isolated exits spaced 15 minutes apart (> 10-min window): NEVER disarms and fires zero ENGINE_STOPPED alarms
  for (let i = 0; i < 6; i += 1) {
    nowMs += 15 * 60 * 1000;
    hosts().at(-1).child.emit("exit", 1);
    assert.equal(r.ctl.status().armed, true, `isolated exit #${i + 1} stays armed`);
    timers.at(-1).fn();
    assert.equal(r.ctl.status().engineRunning, true);
  }
  assert.equal(alerts.filter((a) => a.kind === "alarm").length, 0, "isolated exits across healthy windows do not trigger crash-loop alarm");

  // Healthy uptime >= 10 minutes resets the window cleanly before the rapid-crash burst
  nowMs += 15 * 60 * 1000;
  hosts().at(-1).child.say({ activeSwaps: [], halted: false });

  // 6 rapid exits within 10 minutes: first 5 restart, 6th disarms and fires urgent alarm notification
  for (let i = 0; i < 5; i += 1) {
    nowMs += 10_000;
    hosts().at(-1).child.emit("exit", 1);
    assert.equal(r.ctl.status().armed, true, `rapid exit #${i + 1} restarts`);
    timers.at(-1).fn();
  }
  nowMs += 10_000;
  hosts().at(-1).child.emit("exit", 1);
  assert.equal(r.ctl.status().armed, false, "6th rapid exit within window disarms");
  assert.equal(r.ctl.status().engineRunning, false);
  const crashAlarm = alerts.find((a) => a.kind === "alarm" && a.detail && a.detail.code === "ENGINE_STOPPED");
  assert.ok(crashAlarm, "6th rapid exit fires alarm notification");
});

test("v0.8.2 P2 (A-M3 / M-5): retiredVaults() filters sidecars before slicing and sorts newest-first deterministically", async (t) => {
  const r = rig(t);
  fs.mkdirSync(r.ctl.paths.vaultRetired, { recursive: true, mode: 0o700 });
  const mkVault = (id, recoverAt) => ({
    schema: "no1d-mm-vault-state-v1",
    vault_id: id,
    params: { start_height: recoverAt - 2880, period_blocks: 2880, recover_at: recoverAt, recovery_key_hex: COLD, spending_key_hex: HOT, budget_micronoid: 100_000_000, max_payout_micronoid: 10_000_000 },
    initial_root_address: "o1" + "a".repeat(58),
    current_root_address: "o1" + "b".repeat(58),
    current_balance_micronoid: 5_000_000,
    closed: false,
    pending_tx: null,
  });

  // Create 240 sidecar files (which previously filled the 200-entry readdir slice!) + 40 real retired vaults
  for (let i = 0; i < 40; i += 1) {
    const base = `maker-sepolia-500000-${1_700_000_000_000 + i}`;
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.json`), JSON.stringify(mkVault(`v-${i}`, TIP - 10)));
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.maker-state.json`), "{}");
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.maker-config.json`), "{}");
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.maker-ui.json`), "{}");
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.json.lock`), "");
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.json.successors.jsonl`), "");
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.json.vault-fund.abc.done.json`), "{}");
  }
  const res40 = await r.ctl.retiredVaults();
  assert.equal(res40.vaults.length, 40, "all 40 real retired vaults returned despite 240 companion files");
  assert.equal(res40.truncated, undefined);

  // Adding 165 more real vaults (205 total) truncates to the 200 newest deterministically
  for (let i = 40; i < 205; i += 1) {
    const base = `maker-sepolia-500000-${1_700_000_000_000 + i}`;
    fs.writeFileSync(path.join(r.ctl.paths.vaultRetired, `${base}.json`), JSON.stringify(mkVault(`v-${i}`, TIP - 10)));
  }
  const res205 = await r.ctl.retiredVaults();
  assert.equal(res205.vaults.length, 200);
  assert.equal(res205.truncated, true);
  assert.equal(res205.totalVaults, 205);
  assert.ok(res205.vaults.some((v) => v.vaultId === "v-204"), "newest vault kept");
  assert.equal(res205.vaults.some((v) => v.vaultId === "v-0"), false, "oldest vault past 200 dropped");
});

test("v0.8.2 P2 (A-M2): probeMatchedLocalWallet() preserves valid wallet.key active_index > 64 up to 100000 and rejects invalid indices", async (t) => {
  const rBase = rig(t);
  fs.mkdirSync(rBase.ctl.paths.vaultRetired, { recursive: true, mode: 0o700 });
  const noidDir = path.join(rBase.dataDir, "noid-high-idx");
  fs.mkdirSync(noidDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(noidDir, "wallet.key"), Buffer.alloc(48, 5));
  fs.writeFileSync(
    path.join(rBase.ctl.paths.vaultRetired, "high-idx.json"),
    JSON.stringify({
      schema: "no1d-mm-vault-state-v1",
      vault_id: "v-high-idx",
      params: { start_height: TIP - 5000, period_blocks: 2880, recover_at: TIP - 10, recovery_key_hex: COLD, spending_key_hex: HOT, budget_micronoid: 100_000_000, max_payout_micronoid: 10_000_000 },
      initial_root_address: "o1" + "a".repeat(58),
      current_root_address: "o1" + "b".repeat(58),
      current_balance_micronoid: 10_000_000,
      closed: false,
      pending_tx: null,
    }),
  );

  let reportedIndex = 120;
  const recoverArgsSeen = [];
  const ctl = mc.createMakerControl({
    ...rBase.deps,
    noidDataDir: () => noidDir,
    askColdKeyConfirm: async () => true,
    run: async (_bin, args) => {
      if (args[0] === "mm-vault" && args[1] === "match-wallet") {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, recovery_address: COLD, unique: true, matches: [{ kind: "noid-key", filename: "wallet.key", index: reportedIndex }] }),
          stderr: "",
        };
      }
      if (args[0] === "mm-vault" && args[1] === "recover") {
        recoverArgsSeen.push(args.slice());
        return { code: 0, stdout: JSON.stringify({ ok: true, txid: "f".repeat(64), swept_micronoid: 10_000_000 }), stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  });

  // active_index = 120 (> 64) preserved and passed as --recovery-index 120
  const list120 = await ctl.retiredVaults();
  assert.equal(list120.vaults[0].hasMatchedLocalWallet, true);
  await ctl.recoverRetiredVault("high-idx.json");
  assert.equal(recoverArgsSeen.at(-1)[recoverArgsSeen.at(-1).indexOf("--recovery-index") + 1], "120");

  // active_index = 100000 (WalletKey::MAX_PREFERRED_INDEX) also preserved
  reportedIndex = 100_000;
  await ctl.recoverRetiredVault("high-idx.json");
  assert.equal(recoverArgsSeen.at(-1)[recoverArgsSeen.at(-1).indexOf("--recovery-index") + 1], "100000");

  // Invalid indices (-1, 100001, "abc") are rejected rather than coerced to null
  for (const badIdx of [-1, 100_001, "abc", 1.5]) {
    reportedIndex = badIdx;
    const ctlBad = mc.createMakerControl({
      ...rBase.deps,
      noidDataDir: () => noidDir,
      run: async (_bin, args) => {
        if (args[0] === "mm-vault" && args[1] === "match-wallet") {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, recovery_address: COLD, unique: true, matches: [{ kind: "noid-key", filename: "wallet.key", index: badIdx }] }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const badList = await ctlBad.retiredVaults();
    assert.equal(badList.vaults[0].hasMatchedLocalWallet, false, `invalid index ${String(badIdx)} must be rejected, not coerced to null`);
  }
});
