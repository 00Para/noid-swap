"use strict";
// The top bar's Offers button has its own edge (a rectangle), and the bar's chips name chains only: there is no chip called "Mainnet".
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const CSS = fs.readFileSync(path.join(__dirname, "..", "operator.css"), "utf8");
const rule = (sel) => {
  const i = CSS.indexOf(`${sel} {`);
  assert.ok(i >= 0, `${sel} has a rule`);
  return CSS.slice(i, CSS.indexOf("}", i) + 1);
};

test("the Offers button in the top bar is an outlined rectangle, readable at rest and with a stronger edge on hover", () => {
  const rest = rule(".pg-bar-in #pg-ob-toggle");
  assert.match(rest, /border-color: var\(--rule-2\)/);
  assert.match(rest, /background: var\(--panel\)/);
  assert.match(rest, /color: var\(--text\)/);
  assert.match(rule(".pg-bar-in #pg-ob-toggle:hover"), /border-color: var\(--quiet\)/);
});

test("the Post an offer screen's callout and numbered steps have their own rules", () => {
  assert.match(rule(".ns-offer"), /border-left: 3px solid var\(--edge\)/);
  assert.match(rule(".ns-offer-steps li::before"), /content: counter\(nsoff\)/);
});

test("the Offers button sits beside Your swaps in the bar, not among the chains or the refresh and menu tools", () => {
  const { loadPage } = require("./program-page-dom");
  const F = require("./program-page-fixtures");
  return loadPage({ fetch: F.router({ "GET /api/program": () => ({ status: 200, body: F.prog({ swaps: [] }) }) }) }).then((page) => {
    const bar = page.byId("pg-bar");
    const row = bar.querySelector(".pg-bar-in");
    const ids = row.children.map((c) => c.attrs.id || (c.className || "").split(/\s+/)[0]);
    const i = ids.indexOf("pg-ob-toggle");
    assert.ok(i > 0, ids.join(","));
    assert.equal(row.children[i - 1].className.split(/\s+/)[0], "pg-swaps-btn", "right after Your swaps");
    assert.equal(bar.querySelector(".pg-status").all((n) => n.attrs.id === "pg-ob-toggle").length, 0);
    assert.equal(bar.querySelector(".pg-tools").all((n) => n.attrs.id === "pg-ob-toggle").length, 0);
  });
});
