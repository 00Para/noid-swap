"use strict";
// Ended swaps in the list: one or two follow a one-line "Ended"; three or more wait in a closed fold under the live ones, so a long history does not push the live swaps away. Display only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const has = (n, c) => n.className.split(/\s+/).includes(c);
const ended = (id) => F.summary({ swap: id, active: false, needs_you: false, phase: "done" });

async function list(swaps) {
  const page = await loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps }) }) }) });
  return page.byId("pg-root");
}

test("two ended swaps stay in the list under one line, Ended", async () => {
  const root = await list([F.summary({ swap: "live", active: true }), ended("e1"), ended("e2")]);
  assert.equal(root.all((n) => has(n, "pg-ended-fold")).length, 0);
  assert.equal(root.all((n) => has(n, "pg-group")).map((n) => textOf(n).trim()).join("|"), "Ended");
});

test("three or more ended swaps wait in a closed fold with their number, and the live swap stays above", async () => {
  const root = await list([ended("e1"), F.summary({ swap: "live", active: true }), ended("e2"), ended("e3")]);
  const fold = root.all((n) => has(n, "pg-ended-fold"))[0];
  assert.ok(fold, "a fold");
  assert.equal(fold.tag, "details");
  assert.equal(fold.open, false);
  assert.equal(textOf(fold.children[0]).trim(), "Ended swaps (3)");
  assert.equal(fold.all((n) => has(n, "pg-swap")).length, 3, "all three ended swaps are inside it");
  const rows = root.all((n) => has(n, "pg-swap"));
  assert.equal(rows.length, 4);
  assert.ok(!fold.contains(rows.find((r) => !fold.contains(r))), "the live swap is outside the fold");
  assert.equal(root.all((n) => has(n, "pg-group")).length, 0);
});
