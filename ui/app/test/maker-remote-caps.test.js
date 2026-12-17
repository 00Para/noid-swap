"use strict";
// v0.8.0 P0 E3 (I2/I3): the remote Parano1d caps in JS (noidremote.js) and Rust (swap-cli/src/maker/remote.rs) are one table:
// swap-cli/fixtures/maker/remote-caps.json. This side checks JS against it; remote.rs's own tests check Rust against the same file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const NR = require("../lib/noidremote");

const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "../../../swap-cli/fixtures/maker/remote-caps.json"), "utf8"));
const RUST = fs.readFileSync(path.join(__dirname, "../../../swap-cli/src/maker/remote.rs"), "utf8");

test("every JS remote cap is in the shared table, with the same value", () => {
  for (const row of FIXTURE.known) {
    const got = NR.capFor(row.asset, { decimals: row.decimals });
    assert.equal(got, BigInt(row.cap), `${row.asset}/${row.decimals}`);
  }
  // and nothing in JS is missing from the table
  const fixtureAssets = new Set(FIXTURE.known.map((r) => r.asset));
  for (const k of Object.keys(NR.REMOTE_CAPS.assets)) {
    assert.ok(fixtureAssets.has(k), `${k} is in noidremote.js but not in the shared table`);
    const spec = NR.REMOTE_CAPS.assets[k];
    assert.ok(FIXTURE.known.some((r) => r.asset === k && r.decimals === spec.decimals && BigInt(r.cap) === spec.cap), `${k}/${spec.decimals}`);
    if (spec.cap18 !== undefined) assert.ok(FIXTURE.known.some((r) => r.asset === k && r.decimals === 18 && BigInt(r.cap) === spec.cap18), `${k}/18`);
  }
});

test("unknown assets and precisions are 0 (fail closed) in JS, as in Rust", () => {
  for (const row of FIXTURE.unknown) {
    assert.equal(NR.capped(10n ** 30n, row.asset, { decimals: row.decimals }), 0n, `${row.asset}/${row.decimals}`);
  }
});

test("the Rust REMOTE_CAPS table has exactly the shared table's rows", () => {
  const rows = [...RUST.matchAll(/RemoteCap \{ asset: "([A-Z]+)", decimals: (\d+), cap: ([0-9_]+) \}/g)].map((m) => ({
    asset: m[1],
    decimals: Number(m[2]),
    cap: m[3].replace(/_/g, ""),
  }));
  const key = (r) => `${r.asset}/${r.decimals}=${r.cap}`;
  assert.deepEqual(rows.map(key).sort(), FIXTURE.known.map(key).sort());
});
