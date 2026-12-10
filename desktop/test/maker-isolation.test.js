"use strict";
// v0.8.0 I4: the maker's folder (<data>/maker) and keys (maker-* labels, run id "install") are its own. Manual swap code never names the
// maker folder; maker code never names the manual run folders ("runs"); the maker labels are refused by the manual derivation K(L, R).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const derive = require("../lib/derive");

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const list = (dir) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".js")).map((f) => `${dir}/${f}`);
const MAKER_FILES = new Set(["desktop/lib/makercontrol.js", "desktop/lib/makerkeys.js", ...list("ui/app/lib").filter((f) => /\/maker-/.test(f))]);
const SOURCES = [...list("desktop/lib"), ...list("ui/app/lib"), "desktop/main.js", "ui/app/server.js"].filter((f) => fs.existsSync(path.join(ROOT, f)));

test("I4: only the maker's own files join the <data>/maker folder", () => {
  const joinsMaker = /join\([^)]*["']maker["']/;
  for (const f of SOURCES) {
    if (MAKER_FILES.has(f)) continue;
    assert.equal(joinsMaker.test(read(f)), false, `${f} names the maker folder`);
  }
  assert.ok(joinsMaker.test(read("desktop/lib/makercontrol.js")), "the maker's folder is made in makercontrol.js");
});

test("I4: maker files never join the manual run folders", () => {
  const joinsRuns = /join\([^)]*["']runs["']/;
  for (const f of MAKER_FILES) assert.equal(joinsRuns.test(read(f)), false, `${f} names the manual runs folder`);
});

test("I4: the maker labels are separate from every manual label", () => {
  for (const l of derive.MAKER_LABELS) assert.equal(derive.LABELS.includes(l), false);
  const S = Buffer.alloc(32, 7);
  for (const l of derive.MAKER_LABELS) assert.throws(() => derive.K(S, l, "0".repeat(32)));
  const keys = derive.MAKER_LABELS.map((l) => derive.makerKey(S, l).toString("hex"));
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(keys.includes(derive.passphrase(S, "0".repeat(32))), false);
});
