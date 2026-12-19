"use strict";
// v0.8.0 P1 /api/maker/*: drafts and requests only; the notice refuses live and resume; errors name no path.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMakerRoutes } = require("../lib/maker-routes");

class MakerControlError extends Error {
  constructor(m, s) {
    super(m);
    this.name = "MakerControlError";
    this.status = s;
  }
}
const H = "a".repeat(64);

function fakeMaker() {
  const calls = [];
  return {
    calls,
    status: () => ({ live: false }),
    addresses: async () => ({ hotWallet: "o1x" }),
    setDraft: async (d) => (calls.push(["draft", d]), { ok: true, hash: H }),
    requestLive: async (h) => (calls.push(["live", h]), { ok: true }),
    pauseNewOffers: () => (calls.push(["pause"]), {}),
    resumeNewOffers: () => (calls.push(["resume"]), {}),
    drain: () => ({ drainEtaSeconds: 0 }),
    clearHalt: async (h) => (calls.push(["clear", h]), { ok: true }),
    acknowledgeParked: async (s, h) => (calls.push(["ack", s, h]), { ok: true }),
    renewVault: async () => (calls.push(["renew"]), { ok: true }),
    retiredVaults: async () => (calls.push(["retired"]), { vaults: [{ filename: "v1.json" }] }),
    revealRetiredVault: async (fn) => (calls.push(["reveal", fn]), { ok: true }),
    syncRetiredVault: async (fn) => (calls.push(["sync", fn]), { ok: true, closed: false, hasPendingTx: false }),
    archiveRetiredVault: async (fn) => (calls.push(["archive", fn]), { ok: true, archived: fn }),
    recoverRetiredVault: async (fn, opts) => (calls.push(opts !== undefined ? ["recover", fn, opts] : ["recover", fn]), { ok: true, txid: "b".repeat(64), sweptNoid: "100" }),
  };
}

test("no maker: 404; unknown path: null", async () => {
  const r = createMakerRoutes({ getMaker: () => null, unsafe: () => ({ unsafe: false }) });
  assert.equal((await r.get("/api/maker/status")).status, 404);
  assert.equal(r.get("/api/maker/nope"), null);
  assert.equal(r.post("/api/maker/nope", {}), null);
});

test("draft, live, pause, clear-halt and ack reach the maker with validated fields", async () => {
  const m = fakeMaker();
  const r = createMakerRoutes({ getMaker: () => m, unsafe: () => ({ unsafe: false }) });
  assert.equal((await r.post("/api/maker/draft", { draft: { a: 1 } })).body.hash, H);
  assert.equal((await r.post("/api/maker/live", { hash: H })).status, 200);
  assert.equal((await r.post("/api/maker/live", { hash: "zz" })).status, 400);
  assert.equal((await r.post("/api/maker/pause", {})).status, 200);
  assert.equal((await r.post("/api/maker/ack", { hash: H, swap: "../x" })).status, 400);
  assert.equal((await r.post("/api/maker/ack", { hash: H, swap: "0123456789ab" })).status, 200);
  assert.equal((await r.post("/api/maker/clear-halt", { hash: H })).status, 200);
  assert.deepEqual(m.calls.map((c) => c[0]), ["draft", "live", "pause", "ack", "clear"]);
});

test("the signed notice refuses live and resume, never pause", async () => {
  const m = fakeMaker();
  const r = createMakerRoutes({ getMaker: () => m, unsafe: () => ({ unsafe: true, why: "paused by notice" }) });
  assert.equal((await r.post("/api/maker/live", { hash: H })).status, 409);
  assert.equal((await r.post("/api/maker/resume", {})).status, 409);
  assert.equal((await r.post("/api/maker/pause", {})).status, 200);
  assert.deepEqual(m.calls.map((c) => c[0]), ["pause"]);
});

test("a MakerControlError keeps its message and status; anything else answers a fixed sentence", async () => {
  const m = fakeMaker();
  m.setDraft = async () => {
    throw new MakerControlError("spread: 0.10 % to 20 %", 400);
  };
  m.requestLive = async () => {
    throw new Error("/some/private/path failed");
  };
  const r = createMakerRoutes({ getMaker: () => m, unsafe: () => ({ unsafe: false }) });
  const a = await r.post("/api/maker/draft", { draft: {} });
  assert.deepEqual([a.status, a.body.error], [400, "spread: 0.10 % to 20 %"]);
  const b = await r.post("/api/maker/live", { hash: H });
  assert.equal(b.status, 500);
  assert.ok(!b.body.error.includes("/"));
});

test("renew-vault reaches the maker (its own dialog decides) and has a small body cap", async () => {
  const { MAKER_BODY_MAX } = require("../lib/maker-routes");
  const m = fakeMaker();
  const r = createMakerRoutes({ getMaker: () => m, unsafe: () => ({ unsafe: true, why: "notice" }) });
  assert.equal((await r.post("/api/maker/renew-vault", {})).status, 200, "retiring a stopped vault adds no risk: the notice does not block it");
  assert.deepEqual(m.calls.map((c) => c[0]), ["renew"]);
  assert.equal(MAKER_BODY_MAX["/api/maker/renew-vault"], 512);
});

test("retired-vaults GET and reveal-retired-vault POST route cleanly and enforce filename validation + body cap", async () => {
  const { MAKER_BODY_MAX } = require("../lib/maker-routes");
  const m = fakeMaker();
  const r = createMakerRoutes({ getMaker: () => m, unsafe: () => ({ unsafe: false }) });
  const listRes = await r.get("/api/maker/retired-vaults");
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body, { vaults: [{ filename: "v1.json" }] });

  assert.equal((await r.post("/api/maker/reveal-retired-vault", { filename: "../etc/passwd.json" })).status, 400);
  assert.equal((await r.post("/api/maker/reveal-retired-vault", { filename: "bad.txt" })).status, 400);
  assert.equal((await r.post("/api/maker/reveal-retired-vault", {})).status, 400);
  const okRes = await r.post("/api/maker/reveal-retired-vault", { filename: "maker-sepolia-500000-1700.json" });
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.body, { ok: true });
  assert.deepEqual(m.calls, [["retired"], ["reveal", "maker-sepolia-500000-1700.json"]]);
  assert.equal(MAKER_BODY_MAX["/api/maker/reveal-retired-vault"], 1024);
  assert.equal(MAKER_BODY_MAX["/api/maker/recover-retired-vault"], 1024);

  assert.equal((await r.post("/api/maker/recover-retired-vault", { filename: "../bad.json" })).status, 400);
  assert.equal((await r.post("/api/maker/recover-retired-vault", {})).status, 400);
  const recRes = await r.post("/api/maker/recover-retired-vault", { filename: "v1.json" });
  assert.equal(recRes.status, 200);
  assert.equal(recRes.body.txid, "b".repeat(64));
  assert.deepEqual(m.calls.at(-1), ["recover", "v1.json"], "omitted mode keeps 1-arg call");

  for (const mode of ["auto", "file", "cold-key", "retry-pending"]) {
    const modeRes = await r.post("/api/maker/recover-retired-vault", { filename: "v1.json", mode });
    assert.equal(modeRes.status, 200);
    assert.deepEqual(m.calls.at(-1), ["recover", "v1.json", { mode }]);
  }
  for (const badMode of ["bogus", "", null, 123, {}]) {
    assert.equal((await r.post("/api/maker/recover-retired-vault", { filename: "v1.json", mode: badMode })).status, 400);
  }

  // v0.8.2 P1-6: sync-retired-vault and archive-retired-vault routes + filename validation + body caps
  assert.equal(MAKER_BODY_MAX["/api/maker/sync-retired-vault"], 1024);
  assert.equal(MAKER_BODY_MAX["/api/maker/archive-retired-vault"], 1024);
  for (const ep of ["/api/maker/sync-retired-vault", "/api/maker/archive-retired-vault"]) {
    assert.equal((await r.post(ep, { filename: "../escape.json" })).status, 400);
    assert.equal((await r.post(ep, { filename: "bad.txt" })).status, 400);
    assert.equal((await r.post(ep, {})).status, 400);
  }
  const syncRes = await r.post("/api/maker/sync-retired-vault", { filename: "v1.json" });
  assert.equal(syncRes.status, 200);
  assert.deepEqual(m.calls.at(-1), ["sync", "v1.json"]);
  const archRes = await r.post("/api/maker/archive-retired-vault", { filename: "v1.json" });
  assert.equal(archRes.status, 200);
  assert.deepEqual(m.calls.at(-1), ["archive", "v1.json"]);
});

test("programPayload exposes lightweight maker summary and fails soft when maker is absent or throws", () => {
  const { programPayload } = require("../server");
  const fakeSwapSet = {
    scanIfStale() {},
    programSettings: () => ({ board: { relays: [] }, eth: {} }),
    slotSwap: () => null,
    list: () => [],
  };
  const baseProgram = {
    version: "0.8.0",
    dataDir: "/nonexistent",
    vault: {
      ready: () => ({ ok: true }),
      recoveryConfirmed: () => true,
      newSwapAllowed: () => ({ ok: true }),
    },
    nodeStatus: () => ({ noid: null, eth: null }),
  };

  // Absent maker -> available: false
  const pNone = programPayload(baseProgram, fakeSwapSet);
  assert.deepEqual(pNone.maker, { available: false, live: false, running: false, halted: false, waiting: false, has_error: false, active_swaps: 0, needs_you: 0 });

  // Present maker -> live, running, counts
  const pLive = programPayload(
    {
      ...baseProgram,
      maker: {
        status: () => ({
          live: true,
          engineRunning: true,
          activeSwaps: [{ swap_id: "a" }, { swap_id: "b" }],
          needsYou: [{ swap_id: "a" }],
        }),
      },
    },
    fakeSwapSet,
  );
  assert.deepEqual(pLive.maker, { available: true, live: true, running: true, halted: false, waiting: false, has_error: false, active_swaps: 2, needs_you: 1 });

  // Throwing maker -> fails soft without breaking /api/program
  const pErr = programPayload(
    {
      ...baseProgram,
      maker: {
        status: () => {
          throw new Error("boom");
        },
      },
    },
    fakeSwapSet,
  );
  assert.deepEqual(pErr.maker, { available: false, live: false, running: false, halted: false, waiting: false, has_error: false, active_swaps: 0, needs_you: 0 });
});
