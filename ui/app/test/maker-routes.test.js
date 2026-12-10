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
