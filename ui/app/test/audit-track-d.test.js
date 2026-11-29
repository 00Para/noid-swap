"use strict";
// Focused regression tests for Track D audit findings:
// M-03 (mineAsync non-blocking + timeout), L-07 (BoardHost.takeOffer relay allowlist),
// M-05 (BoardHost.offerEvents per-relay partitioning), L-LOW-7 (CSS classes, no inline styles),
// L-LOW-8 (defaultReadTip body cap, readWalletAddresses lstat/size guard, terminal JSON reserved-key reviver).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { mineAsync, checkPow } = require("../lib/board/pow");
const N = require("../lib/board/note");
const O = require("../lib/board/offer");
const { defaultReadTip, MAX_TIP_BYTES } = require("../lib/board/host");
const { makeConsole, makeShared, RELAYS, OFFER_NOID, OFFER_WEI } = require("./board-host-harness");
const { FakeNetwork, settle } = require("./board-fake-relay");
const { createServer } = require("../server");

const APP = path.join(__dirname, "..");
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test("M-03: pow.mineAsync yields to the event loop and honors timeoutMs", async () => {
  const sk = N.generateSecretKey();
  const pub = N.getPublicKey(sk);
  const template = { kind: 32871, created_at: 1_800_000_000, tags: [["d", "a".repeat(32)]], content: "" };
  let ticks = 0;
  let running = true;
  const pump = () => {
    if (!running) return;
    ticks++;
    setImmediate(pump);
  };
  setImmediate(pump);
  const mined = await mineAsync(template, pub, 12, { chunkSize: 32, timeoutMs: 30000 });
  running = false;
  const ev = N.finalizeEvent(mined, sk);
  assert.equal(checkPow(ev, 12).ok, true);
  assert.ok(ticks >= 1, "event loop ticked while mineAsync ran");

  // Wall-clock timeout rejects cleanly with BoardError("pow")
  await assert.rejects(
    () => mineAsync(template, pub, 32, { chunkSize: 16, timeoutMs: 5 }),
    (e) => e && e.code === "pow" && /timed out/.test(e.message),
  );
});

test("L-07: BoardHost.takeOffer never dials untrusted maker-supplied relay domains", async () => {
  const net = new FakeNetwork();
  for (const u of RELAYS) net.add(u);
  const evil1 = "wss://evil-one.relays.net";
  const evil2 = "wss://evil-two.relays.net";
  net.add(evil1);
  net.add(evil2);
  const dialed = [];
  class TrackingWS extends net.WebSocket {
    constructor(url, opts) {
      dialed.push(url);
      super(url, opts);
    }
  }
  const shared = { net: { WebSocket: TrackingWS, fetchInfo: net.fetchInfo }, world: { tip: 280000, clock: { ms: 1_800_000_000_000 } } };
  const bob = makeConsole("bob", shared, { invite: false, settings: { allow_public: true } });
  cleanup.push(bob.f.base);
  await bob.host.pool.ready(2);

  // 1. Maker offer naming ONLY untrusted relays -> takeOffer refuses with 409, zero evil relays dialed
  const sk1 = N.generateSecretKey();
  const evOnlyEvil = O.buildOffer({
    secret: sk1,
    terms: { side: "sell-noid", noid: OFFER_NOID, wei: OFFER_WEI, chain: "11155111", profile: "sepolia", htlc: bob.host.settings.pinned_htlc["11155111"], lock: "poseidon", variant: "raw", cv: "1", relays: [evil1, evil2] },
    policy: bob.host.policy,
    now: bob.host.nowS(),
    board: { mode: "public" },
  });
  net.relays.get(RELAYS[0]).inject(evOnlyEvil);
  net.relays.get(RELAYS[0]).raw(JSON.stringify(["EVENT", bob.host.offerSub.id, evOnlyEvil]));
  await settle(40);
  dialed.length = 0;
  assert.throws(() => bob.host.takeOffer(evOnlyEvil.id), (e) => e && e.status === 409 && /configured relay/.test(e.message));
  assert.deepEqual(dialed, [], "no untrusted relay dialed when offer has no configured relays");

  // 2. Maker offer mixing one configured relay and one evil relay -> ONLY configured relay is dialed
  const sk2 = N.generateSecretKey();
  const evMixed = O.buildOffer({
    secret: sk2,
    terms: { side: "sell-noid", noid: OFFER_NOID, wei: OFFER_WEI, chain: "11155111", profile: "sepolia", htlc: bob.host.settings.pinned_htlc["11155111"], lock: "poseidon", variant: "raw", cv: "1", relays: [RELAYS[0], evil1] },
    policy: bob.host.policy,
    now: bob.host.nowS(),
    board: { mode: "public" },
  });
  net.relays.get(RELAYS[0]).raw(JSON.stringify(["EVENT", bob.host.offerSub.id, evMixed]));
  await settle(40);
  dialed.length = 0;
  bob.host.takeOffer(evMixed.id);
  await settle(40);
  assert.deepEqual(dialed, [RELAYS[0]], "only the allowlisted configured relay is dialed");
  assert.ok(!dialed.includes(evil1));
  bob.host.stop();
});

test("M-05: BoardHost.offerEvents is partitioned per relay so hostile relay flood cannot evict honest relay offers", async () => {
  const shared = makeShared();
  const bob = makeConsole("bob", shared, { invite: false, settings: { allow_public: true } });
  cleanup.push(bob.f.base);
  await bob.host.pool.ready(2);

  const now = bob.host.nowS();
  const htlc = bob.host.settings.pinned_htlc["11155111"];
  const honestEv = O.buildOffer({
    secret: N.generateSecretKey(),
    terms: { side: "sell-noid", noid: OFFER_NOID, wei: OFFER_WEI, chain: "11155111", profile: "sepolia", htlc, lock: "poseidon", variant: "raw", cv: "1", relays: RELAYS },
    policy: bob.host.policy,
    now,
    board: { mode: "public" },
  });
  bob.host.pool.emit("event", honestEv, RELAYS[0], bob.host.offerSub.id);

  // Hostile relay RELAYS[1] emits 520 distinct offer events (> 500 per-relay cap)
  for (let i = 0; i < 520; i++) {
    bob.host.pool.emit("event", { kind: N.KINDS.OFFER, id: i.toString(16).padStart(64, "0") }, RELAYS[1], bob.host.offerSub.id);
  }
  const shown = bob.host.offers();
  assert.ok(shown.some((o) => o.id === honestEv.id), "honest offer from RELAYS[0] survived 520-event flood from RELAYS[1]");
  bob.host.stop();
});

test("L-LOW-8: defaultReadTip caps response body size at MAX_TIP_BYTES (1 MiB) and readWalletAddresses rejects symlinks & oversize files", async () => {
  // 1. defaultReadTip streaming body cap
  const bigChunk = new Uint8Array(300 * 1024);
  let reads = 0;
  const fakeRes = {
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (reads++ >= 10) return { done: true, value: undefined };
            return { done: false, value: bigChunk };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
  };
  assert.equal(MAX_TIP_BYTES, 1024 * 1024);
  await assert.rejects(() => defaultReadTip("http://127.0.0.1:9601", { fetchImpl: async () => fakeRes }), /too large/);
  assert.ok(reads < 10, "stopped streaming as soon as MAX_TIP_BYTES was exceeded");

  // Good response still works
  const tip = await defaultReadTip("http://127.0.0.1:9601", {
    fetchImpl: async () => ({ ok: true, text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: 42123 }) }),
  });
  assert.equal(tip, 42123);

  // 2. readWalletAddresses rejects symlinks and oversized files
  const shared = makeShared();
  const bob = makeConsole("bob", shared);
  cleanup.push(bob.f.base);
  const waPath = path.join(bob.f.run, "wallet-addresses.txt");
  fs.writeFileSync(waPath, "ROLE=bob\nBOB_ETH=0x" + "11".repeat(20) + "\n" + "x".repeat(5000));
  assert.equal(bob.host.readWalletAddresses(), null, "oversize wallet-addresses.txt rejected");

  fs.unlinkSync(waPath);
  const outside = path.join(bob.f.run, "real-addr.txt");
  fs.writeFileSync(outside, "ROLE=bob\nBOB_ETH=0x" + "11".repeat(20) + "\n");
  if (process.platform !== "win32") {
    fs.symlinkSync(outside, waPath);
    assert.equal(bob.host.readWalletAddresses(), null, "symlink wallet-addresses.txt rejected");
    fs.unlinkSync(waPath);
  }
  fs.writeFileSync(waPath, "ROLE=bob\nBOB_ETH=0x" + "11".repeat(20) + "\n");
  assert.deepEqual(bob.host.readWalletAddresses(), { ROLE: "bob", BOB_ETH: "0x" + "11".repeat(20) });
  bob.host.stop();
});

test("L-LOW-8: terminal server POST body parser rejects __proto__, constructor, and prototype keys with HTTP 400", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-term-proto-"));
  const pub = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-term-pub-"));
  cleanup.push(dir, pub);
  const srv = createServer({
    mock: false,
    host: "127.0.0.1",
    config: path.join(APP, "swaps.json"),
    mockDir: path.join(APP, "mock"),
    runDirs: [dir, pub],
    allowActions: true,
    skipFolderCheck: true,
    wslDistro: "Ubuntu-24.04",
    wslRunDir: "/home/u/live-run-1",
    helpersDir: "/home/u/live-run-1/bin",
    repoLiveDir: "/mnt/c/repo/scripts/live",
    runNumber: 1,
    autopilotIntervalMs: 0,
    actionsDeps: { exec: () => {}, spawnDetached: () => ({ unref() {}, on() {} }), pollWatch: false },
  });
  const call = (rawBody) =>
    new Promise((resolve) => {
      const req = new EventEmitter();
      req.method = "POST";
      req.url = "/api/action";
      req.socket = { localPort: 8787 };
      req.headers = {
        host: "127.0.0.1:8787",
        origin: "http://127.0.0.1:8787",
        "x-swap-token": srv.runToken,
        "content-type": "application/json",
      };
      req.destroy = () => {};
      const res = {
        status: null,
        body: "",
        writeHead(s) {
          this.status = s;
        },
        end(b) {
          this.body = b ? String(b) : "";
          resolve({ status: this.status, json: this.body ? JSON.parse(this.body) : null });
        },
      };
      srv.requestHandler(req, res);
      setImmediate(() => {
        req.emit("data", Buffer.from(rawBody, "utf8"));
        req.emit("end");
      });
    });

  try {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const r = await call(`{"${key}":{"polluted":true},"id":"setup"}`);
      assert.equal(r.status, 400, key);
      assert.match(r.json.error, /reserved key/);
    }
    assert.equal(({}).polluted, undefined);
  } finally {
    if (srv.runLock) srv.runLock.release();
  }
});

test("L-LOW-7: operator.css defines invite-code-msg and invite-code-show classes and JS files have no inline style attributes there", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "operator.css"), "utf8");
  assert.match(css, /\.invite-code-msg\s*\{[^}]*flex:\s*1 0 100%/);
  assert.match(css, /\.invite-code-show\s*\{[^}]*word-break:\s*break-all/);
  const prog = fs.readFileSync(path.join(__dirname, "..", "program.js"), "utf8");
  const act = fs.readFileSync(path.join(__dirname, "..", "actions.js"), "utf8");
  assert.ok(!/id:\s*"ns-inv-code-msg"[^}]*style:/.test(prog), "program.js must not set inline style on ns-inv-code-msg");
  assert.ok(!/class:\s*"invite-code-show"[^}]*style:/.test(act), "actions.js must not set inline style on invite-code-show");
});
