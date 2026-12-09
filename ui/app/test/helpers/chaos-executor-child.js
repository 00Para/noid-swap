#!/usr/bin/env node
"use strict";
/*
 * The crashable maker of the chaos suite: a REAL `MakerExecutor` with REAL `createCliAdapters` (real `swap-cli`, real `eth/scripts/live.js`)
 * in its OWN OS process, so the suite can kill it the way a power cut or the OOM killer does (SIGKILL: no `finally`, no `stop()`, no
 * lock release, no state flush). Not a test file; only `maker-chaos-soak.test.js` spawns it.
 *
 *   node chaos-executor-child.js <config.json>      (the parent talks to it over the IPC channel)
 *
 * config: { execOpts, adapterOpts, crashAfter: null | "lockCounter" | "revealCounter" }
 *   - `crashAfter: "lockCounter"`: the process SIGKILLs ITSELF the instant the real `live.js lock` returned (the lock transaction is mined,
 *     the executor has not booked it: the tombstone, the transaction hash and the state flush all still lie ahead).
 * messages in:  { id, cmd: "start"|"seed"|"tick"|"poll"|"status"|"stop", ... }
 * messages out: { id, ok: true, result } | { id, ok: false, error: { message, code } }
 */

const fs = require("node:fs");
const path = require("node:path");

const LIB = path.resolve(__dirname, "../../lib");
const N = require(path.join(LIB, "board/note"));
const { MakerExecutor, createCliAdapters } = require(path.join(LIB, "maker-executor"));

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const real = createCliAdapters(cfg.adapterOpts);
const hardCrash = () => {
  // an abrupt stop with nothing flushed after this instruction
  process.kill(process.pid, "SIGKILL");
  return new Promise(() => {});
};
const adapters = { ...real };
if (cfg.crashAfter) {
  const name = cfg.crashAfter;
  adapters[name] = async (...args) => {
    const res = await real[name](...args);
    return hardCrash(res);
  };
}

const exec = new MakerExecutor({
  ...cfg.execOpts,
  nostrSecret: N.generateSecretKey(),
  relay: { async publish() { return { accepted: 3, results: [] }; } },
  adapters,
});
exec.on("error", () => {});
exec.on("alert", (a) => process.send({ event: "alert", alert: { code: a && a.code, swap_id: a && a.swap_id } }));

const handlers = {
  async start() {
    return exec.start();
  },
  async seed({ swaps }) {
    for (const s of swaps) exec.state.activeSwaps[s.swap_id] = s;
    exec._persistState();
    return { seeded: swaps.length };
  },
  async tick() {
    const r = await exec.tickActiveSwaps();
    return { ok: r.ok, errors: r.errors, halted: r.halted, recoveryPending: r.recoveryPending, degraded: r.degraded, results: r.results };
  },
  async poll() {
    const r = await exec.pollQuotes();
    return { ok: r.ok, code: r.code || null, published: (r.published || []).length, withdrawn: (r.withdrawn || []).length, skippedPublish: r.skippedPublish || null };
  },
  async status() {
    return exec.status();
  },
  async stop() {
    await exec.stop();
    return { stopped: true };
  },
};

process.on("message", async (m) => {
  const h = m && handlers[m.cmd];
  try {
    if (!h) throw new Error(`unknown command ${m && m.cmd}`);
    const result = await h(m);
    process.send({ id: m.id, ok: true, result });
    if (m.cmd === "stop") setImmediate(() => process.exit(0));
  } catch (e) {
    process.send({ id: m && m.id, ok: false, error: { message: String(e && e.message), code: (e && e.code) || null } });
  }
});
process.send({ event: "ready" });
