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
