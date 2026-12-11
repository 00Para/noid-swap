"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createStallWatch } = require("../lib/stallwatch");

test("stall recorder: a late timer names the request in flight; a slow request and a page line are noted; no query string is written", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-stall-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let clock = 1000;
  let tick = null;
  const w = createStallWatch({ dataDir, now: () => clock, setIntervalFn: (fn) => ((tick = fn), { unref() {} }), clearIntervalFn() {} });
  const done = w.request("GET", "/api/run?swap=secret-ish-id");
  clock += 250;
  tick(); // on time: nothing
  clock += 1250;
  tick(); // 1000 ms late
  clock += 600;
  done();
  w.pageLine("[stall] page task 340 ms on swap (run)");
  w.pageLine("an ordinary console line");
  const lines = fs.readFileSync(w.file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.kind), ["main", "slow", "page"]);
  assert.equal(lines[0].ms, 1000);
  assert.match(lines[0].during[0], /^GET \/api\/run \(\d+ ms\)$/);
  assert.equal(lines[1].request, "GET /api/run");
  assert.equal(lines[2].what, "page task 340 ms on swap (run)");
  assert.doesNotMatch(fs.readFileSync(w.file, "utf8"), /secret-ish-id/);
});
