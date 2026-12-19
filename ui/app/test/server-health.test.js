"use strict";
// v0.8.2 App Health regression test: Parano1d node `state === "behind"` reports warn + syncing summary (never unreachable error).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function loadServerForHealth() {
  const ethLibPath = path.resolve(__dirname, "..", "lib", "eth.js");
  const ethersPath = path.resolve(__dirname, "..", "..", "..", "eth", "node_modules", "ethers");
  // When eth/node_modules/ethers is absent in minimal checkouts, stub ./lib/eth so server.programHealthCheck still runs verbatim.
  if (!fs.existsSync(ethersPath) && !require.cache[ethLibPath]) {
    require.cache[ethLibPath] = {
      id: ethLibPath,
      filename: ethLibPath,
      loaded: true,
      exports: {},
    };
  }
  return require("../server");
}

test("v0.8.2 App Health: noidState === 'behind' reports warn and syncing summary instead of unreachable error", async (t) => {
  const server = loadServerForHealth();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noid-health-behind-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mkProgram = (noidObj) => ({
    dataDir: tmp,
    runsDir: path.join(tmp, "runs"),
    vault: { ready: () => ({ ok: true }), recoveryConfirmed: () => true },
    nodeStatus: () => ({ noid: noidObj, eth: { state: "ok" }, solana: { state: "off" } }),
    checkHealth: async () => ({
      checked_at: Date.now(),
      noid: noidObj,
      eth: { state: "ok", fee: { base_fee_wei: "1000000000", at: Date.now() } },
      solana: { state: "off" },
      relays: { state: "ok", reachable: 2, total: 2, checked_at: Date.now() },
    }),
  });

  // 1. Primary behind with tip
  const resWithTip = await server.programHealthCheck(mkProgram({ state: "behind", tip: 250123, chain_checked: false }), null, { timeoutMs: 200 });
  const noidTip = resWithTip.items.find((x) => x.id === "noid");
  assert.equal(noidTip.status, "warn");
  assert.equal(noidTip.summary, "Parano1d node is behind and still syncing (block 250123).");
  assert.match(noidTip.fix, /catch up/i);
  assert.doesNotMatch(noidTip.summary, /could not reach/i);
  assert.equal(resWithTip.overall, "attention");

  // 2. Primary behind without tip (e.g. remote node not synced yet)
  const resNoTip = await server.programHealthCheck(mkProgram({ state: "behind", tip: null, chain_checked: false }), null, { timeoutMs: 200 });
  const noidNoTip = resNoTip.items.find((x) => x.id === "noid");
  assert.equal(noidNoTip.status, "warn");
  assert.equal(noidNoTip.summary, "Parano1d node is behind and still syncing.");
  assert.equal(resNoTip.overall, "attention");

  // 3. Primary ok, backup node behind -> warn (backup check pending)
  const resSecondBehind = await server.programHealthCheck(mkProgram({ state: "ok", tip: 300000, second_state: "behind", chain_checked: true }), null, { timeoutMs: 200 });
  const noidSecond = resSecondBehind.items.find((x) => x.id === "noid");
  assert.equal(noidSecond.status, "warn");
  assert.match(noidSecond.summary, /backup check pending/i);
});
