"use strict";
// v0.8.0 P1: the maker-host child. The init line from desktop/lib/makerkeys.js buildInitLine is decoded byte by byte (no JS string of a key),
// the executor runs recovery-first with the hot key and the vault passphrase piped on stdin, pause/resume/stop arrive as JSON lines, and the
// keys are zero-filled on stop. A fake executor and fake adapters stand in for the real ones: nothing runs.
const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");
const path = require("node:path");
const os = require("node:os");
const host = require("../lib/maker-host");
const makerkeys = require("../../../desktop/lib/makerkeys");

const S = (b) => Buffer.alloc(32, b);
const secrets = () => ({ eth: S(1), sol: S(2), btc: S(3), nostr: S(4), vaultPass: S(5) });
const MAKER_DIR = path.join(os.tmpdir(), "no1d-maker-host-test", "maker");

function fakes() {
  const log = { adapters: null, ctor: null, started: 0, stopped: null, paused: [], resumed: [], ticks: 0 };
  class FakeExecutor {
    constructor(o) {
      log.ctor = { ...o, nostrHex: Buffer.from(o.nostrSecret).toString("hex") };
      this.live = o.live;
      this.remoteNoid = o.remoteNoid;
      this.state = { activeSwaps: { s1: { swap_id: "s1", terminal_phase: null, side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", phase: "locked", fill_noid_micro: "1", locked_quote_units: "2", needs_operator_attention: false } }, quoteMap: {}, halted: false, haltReasons: [] };
      this.recoveryPending = false;
      this._blocks = new Set();
    }
    on() {}
    status() {
      return {};
    }
    async start() {
      log.started++;
    }
    async stop(o) {
      log.stopped = o;
    }
    async pauseNewWork(r) {
      this._blocks.add(r);
      log.paused.push(r);
    }
    resumeNewWork(r) {
      this._blocks.delete(r);
      log.resumed.push(r);
    }
    newWorkPausedReasons() {
      return [...this._blocks].sort();
    }
    async tickActiveSwaps() {
      log.ticks++;
      if (log.failTick) throw new Error("node unreachable");
    }
    async pollQuotes() {}
  }
  const createCliAdapters = (o) => {
    log.adapters = o;
    return {};
  };
  return { log, deps: { MakerExecutor: FakeExecutor, createCliAdapters, RelayPool: null, setTimeout: () => 1, clearTimeout: () => {} } };
}

function run(fields, deps) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  let buf = "";
  output.on("data", (c) => {
    buf += c.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const done = host.runHost({ input, output, deps });
  const sec = secrets();
  const line = makerkeys.buildInitLine(fields, sec);
  input.write(line);
  line.fill(0);
  makerkeys.zeroSecrets(sec);
  return { input, lines, done };
}

const tick = () => new Promise((r) => setImmediate(r));
async function until(pred) {
  for (let i = 0; i < 200 && !pred(); i++) await tick();
  assert.ok(pred(), "condition not reached");
}

test("init: keys decoded from bytes, piped as 0x-hex on demand, executor runs sell-noid only with a reservation, under <data>/maker", async () => {
  const { log, deps } = fakes();
  const { input, lines, done } = run({ makerDir: MAKER_DIR, live: false, remoteNoid: true, pausedAtStart: ["locked"] }, deps);
  await until(() => lines.some((l) => l.type === "ready"));
  assert.equal(log.ctor.nostrHex, "04".repeat(32));
  assert.equal(log.ctor.preset, "miner-auto-sell");
  assert.equal(log.ctor.requireReservation, true);
  assert.equal(log.ctor.remoteNoid, true);
  assert.equal(log.ctor.stateDir, path.join(MAKER_DIR, "state"));
  assert.equal(log.ctor.quotesFile, path.join(MAKER_DIR, "quotes", "quotes.json"));
  assert.equal(log.adapters.reservationLedger, path.join(MAKER_DIR, "state", "ledger.json"));
  const k = log.adapters.ethKeyStdin();
  assert.equal(k.toString("ascii"), "0x" + "01".repeat(32));
  const pass = log.adapters.passphraseStdin();
  assert.equal(pass.toString("ascii"), "05".repeat(32));
  assert.deepEqual(log.paused, ["locked"]);
  const ready = lines.find((l) => l.type === "ready");
  assert.equal(ready.status.activeSwaps.length, 1);
  assert.ok(!JSON.stringify(lines).includes("01".repeat(32)), "no key on stdout");

  input.write('{"op":"pause","reason":"suspend"}\n');
  input.write('{"op":"resume","reason":"locked"}\n');
  input.write('{"op":"recover"}\n');
  input.write('{"op":"stop"}\n');
  const res = await done;
  assert.equal(res.code, 0);
  assert.deepEqual(log.paused, ["locked", "suspend"]);
  assert.deepEqual(log.resumed, ["locked"]);
  assert.equal(log.ticks, 1);
  assert.deepEqual(log.stopped, { withdrawQuotes: true });
  assert.equal(log.adapters.ethKeyStdin().toString("hex"), "3078" + "30".repeat(64), "keys are zero-filled on stop");
  assert.equal(lines[lines.length - 1].type, "stopped");
});

test("recover acknowledges a wake number only after an active-swap pass that completed; an older number never lowers it", async () => {
  const { log, deps } = fakes();
  const { input, lines, done } = run({ makerDir: MAKER_DIR, live: false, remoteNoid: false }, deps);
  await until(() => lines.some((l) => l.type === "ready"));
  assert.equal(lines.find((l) => l.type === "ready").status.recoveredSeq, 0);
  const lastStatus = () => lines.filter((l) => l.type === "status").at(-1);
  log.failTick = true;
  input.write('{"op":"recover","seq":1}\n');
  await until(() => lines.some((l) => l.type === "error" && l.where === "recover"));
  await until(() => lastStatus() !== undefined);
  assert.equal(lastStatus().status.recoveredSeq, 0, "a failed pass acknowledges nothing");
  log.failTick = false;
  input.write('{"op":"recover","seq":2}\n');
  await until(() => lastStatus().status.recoveredSeq === 2);
  input.write('{"op":"recover","seq":1}\n');
  input.write('{"op":"recover"}\n');
  input.write('{"op":"status"}\n');
  await until(() => lines.filter((l) => l.type === "status").length >= 5);
  assert.equal(lastStatus().status.recoveredSeq, 2);
  input.write('{"op":"stop"}\n');
  assert.equal((await done).code, 0);
});

test("stdin closing (main died) stops the host the same way", async () => {
  const { log, deps } = fakes();
  const { input, done } = run({ makerDir: MAKER_DIR, live: false }, deps);
  await until(() => log.started === 1);
  input.end();
  const res = await done;
  assert.equal(res.code, 0);
  assert.deepEqual(log.stopped, { withdrawQuotes: true });
});

test("a path outside <data>/maker, a malformed init line, or live with fewer than two relays is refused", async () => {
  {
    const { deps } = fakes();
    const { lines, done } = run({ makerDir: MAKER_DIR, live: false, vaultPath: path.join(os.tmpdir(), "elsewhere", "v.json") }, deps);
    assert.equal((await done).code, 1);
    assert.match(lines.find((l) => l.type === "error").message, /under <data>\/maker/);
  }
  {
    const { deps } = fakes();
    deps.RelayPool = class {};
    const { lines, done } = run({ makerDir: MAKER_DIR, live: true, relays: ["wss://one.example"] }, deps);
    assert.equal((await done).code, 1);
    assert.match(lines.find((l) => l.type === "error").message, /two relays/);
  }
  assert.throws(() => host.parseInitLine(Buffer.from('{"op":"init","secrets":{"eth":"zz"}}\n')), /expected order|hex|terminated/);
  const good = makerkeys.buildInitLine({ a: 1 }, secrets());
  const copy = Buffer.from(good);
  const parsed = host.parseInitLine(good);
  assert.ok(good.every((b) => b === 0), "the init line buffer is zero-filled");
  assert.deepEqual(parsed.fields, { a: 1 });
  assert.equal(parsed.secrets.vaultPass.toString("hex"), "05".repeat(32));
  const tampered = Buffer.from(copy.toString().replace('}}\n', '},"x":1}\n'));
  assert.throws(() => host.parseInitLine(tampered), /trailing/);
});

test("status() surfaces funding refusal fields for unfunded active swaps and omits them once funded", async () => {
  const { deps } = fakes();
  const Orig = deps.MakerExecutor;
  deps.MakerExecutor = class extends Orig {
    constructor(o) {
      super(o);
      this.state.activeSwaps = {
        refused: {
          swap_id: "b5a5508a1792",
          terminal_phase: null,
          side: "sell-noid",
          chain: "eth",
          network: "sepolia",
          asset: "ETH",
          phase: "created",
          fill_noid_micro: "5000000",
          locked_quote_units: "100",
          funded_txid: null,
          funding_refusal_count: 1,
          funding_last_refusal: "HTLC recovery_recipient does not match vault cold recovery_key",
          funding_retry_after: 1797184809,
          needs_operator_attention: true,
          operator_attention_reason: "vault permanently refused",
        },
        funded: {
          swap_id: "c6b6619b2803",
          terminal_phase: null,
          side: "sell-noid",
          chain: "eth",
          network: "sepolia",
          asset: "ETH",
          phase: "funded",
          fill_noid_micro: "5000000",
          locked_quote_units: "100",
          funded_txid: "aa".repeat(32),
          funding_refusal_count: 1,
          funding_last_refusal: "stale",
          funding_retry_after: 1797184809,
          needs_operator_attention: false,
        },
      };
    }
  };
  const { input, lines, done } = run({ makerDir: MAKER_DIR, live: false }, deps);
  await until(() => lines.some((l) => l.type === "ready"));
  const swaps = lines.find((l) => l.type === "ready").status.activeSwaps;
  const r = swaps.find((s) => s.swap_id === "b5a5508a1792");
  const f = swaps.find((s) => s.swap_id === "c6b6619b2803");
  assert.equal(r.funded, false);
  assert.equal(r.funding_refusal_count, 1);
  assert.match(r.funding_last_refusal, /does not match vault cold recovery_key/);
  assert.equal(r.funding_retry_after, 1797184809);
  assert.equal(f.funded, true);
  assert.equal(f.funding_refusal_count, undefined);
  assert.equal(f.funding_last_refusal, undefined);
  input.write('{"op":"stop"}\n');
  assert.equal((await done).code, 0);
});

test("cli.submitRpcs validates strictly as http/https URL array, wires to createCliAdapters, and never leaks bad URLs in errors", async () => {
  {
    const { log, deps } = fakes();
    const { input, lines, done } = run(
      {
        makerDir: MAKER_DIR,
        live: false,
        cli: {
          noidRpc: "http://127.0.0.1:9601",
          noidRpc2: "https://node2.example/rpc",
          submitRpcs: [" https://node2.example/rpc ", "https://node2.example/rpc", "http://127.0.0.1:9603"],
        },
      },
      deps,
    );
    await until(() => lines.some((l) => l.type === "ready"));
    assert.deepEqual(log.adapters.submitRpcs, ["https://node2.example/rpc", "http://127.0.0.1:9603"]);
    input.write('{"op":"stop"}\n');
    assert.equal((await done).code, 0);
  }
  for (const bad of [
    "https://secret-token.example/rpc",
    ["file:///etc/passwd"],
    ["ftp://secret.example/rpc"],
    ["https://secret.example/rpc --extra-flag"],
    Array.from({ length: 9 }, (_, i) => `https://n${i}.example/rpc`),
  ]) {
    const { deps } = fakes();
    const { lines, done } = run({ makerDir: MAKER_DIR, live: false, cli: { submitRpcs: bad } }, deps);
    assert.equal((await done).code, 1);
    const err = lines.find((l) => l.type === "error");
    assert.ok(err && err.code === "BAD_INIT");
    assert.doesNotMatch(JSON.stringify(lines), /secret|passwd|extra-flag|n0\.example/);
  }
});

test("H4: maker-host forwards structured executor alerts and coded errors over IPC with URLs and paths scrubbed", async () => {
  const { EventEmitter } = require("node:events");
  const { deps } = fakes();
  const Orig = deps.MakerExecutor;
  let capturedExec = null;
  deps.MakerExecutor = class extends Orig {
    constructor(o) {
      super(o);
      this._ee = new EventEmitter();
      capturedExec = this;
    }
    on(ev, fn) {
      this._ee.on(ev, fn);
    }
    emit(ev, payload) {
      this._ee.emit(ev, payload);
    }
  };
  const { input, lines, done } = run({ makerDir: MAKER_DIR, live: false }, deps);
  await until(() => lines.some((l) => l.type === "ready"));
  assert.ok(capturedExec);

  // 1. Alert event forwarded as { type: "alert", code, message, swap_id, reason } with URLs/paths scrubbed
  capturedExec.emit("alert", {
    code: "INSUFFICIENT_CLAIM_GAS",
    swap_id: "aa".repeat(32),
    message: "low gas talking to https://secret-rpc.example/v2/APIKEY from /Users/cash/key.json",
    reason: "rpc https://secret-rpc.example/v2/APIKEY failed at /tmp/wallet",
  });
  await until(() => lines.some((l) => l.type === "alert"));
  const alertMsg = lines.find((l) => l.type === "alert");
  assert.equal(alertMsg.code, "INSUFFICIENT_CLAIM_GAS");
  assert.equal(alertMsg.swap_id, "aa".repeat(32));
  assert.doesNotMatch(alertMsg.message, /secret-rpc\.example|APIKEY|\/Users\/cash/);
  assert.match(alertMsg.message, /https:\/\/<redacted>/);
  assert.match(alertMsg.message, /<path>/);
  assert.doesNotMatch(alertMsg.reason, /secret-rpc\.example|APIKEY|\/tmp\/wallet/);

  // 2. Coded errors preserve err.code (e.g. INSUFFICIENT_CLAIM_GAS, COLD_RECOVERY_REQUIRED) and scrub URLs/paths
  const e1 = new Error("declining sell-noid take at https://priv.example/tok from /Users/cash/v.json");
  e1.code = "INSUFFICIENT_CLAIM_GAS";
  capturedExec.emit("error", e1);
  const e2 = new Error("cold recovery needed for /home/op/mm-vault.json via wss://relay.priv/s");
  e2.code = "COLD_RECOVERY_REQUIRED";
  capturedExec.emit("error", e2);

  await until(() => lines.filter((l) => l.type === "error" && l.where === "executor").length === 2);
  const errs = lines.filter((l) => l.type === "error" && l.where === "executor");
  assert.equal(errs[0].code, "INSUFFICIENT_CLAIM_GAS");
  assert.doesNotMatch(errs[0].message, /priv\.example|\/Users\/cash/);
  assert.match(errs[0].message, /https:\/\/<redacted>/);
  assert.equal(errs[1].code, "COLD_RECOVERY_REQUIRED");
  assert.doesNotMatch(errs[1].message, /relay\.priv|\/home\/op/);
  assert.match(errs[1].message, /wss:\/\/<redacted>/);

  input.write('{"op":"stop"}\n');
  assert.equal((await done).code, 0);
});

test("M8: maker-host scrubs haltReasons, init errors, forward-slash Windows paths, UNC paths, and spaced paths over IPC", async () => {
  // 1. status().haltReasons scrubs URLs and all OS path forms
  {
    const { deps } = fakes();
    const Orig = deps.MakerExecutor;
    deps.MakerExecutor = class extends Orig {
      constructor(o) {
        super(o);
        this.state.halted = true;
        this.state.haltReasons = [
          "failed talking to https://secret-rpc.example/v2/KEY at /Users/cash/Library/Application Support/No1d Swap/maker/mm-vault.json",
          "cannot open C:/Users/alice/No1d Swap/key.txt or C:\\Program Files (x86)\\No1d Swap\\bin\\swap-cli.exe or \\\\fileserver\\share\\No1d Swap\\vault.json",
        ];
      }
    };
    const { input, lines, done } = run({ makerDir: MAKER_DIR, live: false }, deps);
    await until(() => lines.some((l) => l.type === "ready"));
    const ready = lines.find((l) => l.type === "ready");
    assert.equal(ready.status.halted, true);
    assert.equal(ready.status.haltReasons.length, 2);
    const sensitive = /secret-rpc\.example|\/Users\/cash|Application Support|No1d Swap|C:\/Users|Program Files|fileserver|vault\.json|key\.txt/;
    for (const r of ready.status.haltReasons) {
      assert.doesNotMatch(r, sensitive);
      assert.match(r, /<path>/);
    }
    assert.match(ready.status.haltReasons[0], /https:\/\/<redacted>/);
    input.write('{"op":"stop"}\n');
    assert.equal((await done).code, 0);
  }

  // 2. init catch scrubs URLs and OS paths from error message
  {
    const { deps } = fakes();
    const Orig = deps.MakerExecutor;
    deps.MakerExecutor = class extends Orig {
      async start() {
        const e = new Error(
          "cannot read /Users/cash/Library/Application Support/No1d Swap/state.json from https://priv.rpc/tok or \\\\nas\\share\\k.json",
        );
        e.code = "START_FAIL";
        throw e;
      }
    };
    const { lines, done } = run({ makerDir: MAKER_DIR, live: false }, deps);
    assert.equal((await done).code, 1);
    const err = lines.find((l) => l.type === "error" && l.where === "init");
    assert.ok(err);
    assert.equal(err.code, "START_FAIL");
    assert.doesNotMatch(err.message, /\/Users\/cash|Application Support|No1d Swap|priv\.rpc|nas\\share|state\.json/);
    assert.match(err.message, /<path>/);
    assert.match(err.message, /https:\/\/<redacted>/);
  }

  // 3. H4: alert & error IPC preserve structured requiredTotalWei even when message exceeds 200 chars
  {
    const { deps } = fakes();
    const Orig = deps.MakerExecutor;
    let execInst = null;
    deps.MakerExecutor = class extends Orig {
      constructor(o) {
        super(o);
        this._listeners = new Map();
        execInst = this;
      }
      on(ev, fn) {
        if (!this._listeners.has(ev)) this._listeners.set(ev, []);
        this._listeners.get(ev).push(fn);
      }
      emit(ev, val) {
        for (const fn of this._listeners.get(ev) || []) fn(val);
      }
    };
    const { input, lines, done } = run({ makerDir: MAKER_DIR, live: false }, deps);
    await until(() => lines.some((l) => l.type === "ready"));
    const longMsg = `declining sell-noid take: insufficient ETH claim-gas reserve (${"x".repeat(260)} required 15000000000000000 wei)`;
    execInst.emit("alert", {
      code: "INSUFFICIENT_CLAIM_GAS",
      swap_id: "aa".repeat(16),
      message: longMsg,
      reason: longMsg,
      requiredTotalWei: "30000000000000000",
    });
    const errObj = new Error(longMsg);
    errObj.code = "INSUFFICIENT_CLAIM_GAS";
    errObj.requiredTotalWei = "30000000000000000";
    execInst.emit("error", errObj);
    await until(() => lines.some((l) => l.type === "alert") && lines.some((l) => l.type === "error" && l.code === "INSUFFICIENT_CLAIM_GAS"));
    const al = lines.find((l) => l.type === "alert");
    const er = lines.find((l) => l.type === "error" && l.code === "INSUFFICIENT_CLAIM_GAS");
    assert.equal(al.requiredTotalWei, "30000000000000000");
    assert.equal(er.requiredTotalWei, "30000000000000000");
    input.write('{"op":"stop"}\n');
    assert.equal((await done).code, 0);
  }
});
