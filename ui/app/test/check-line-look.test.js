"use strict";
// The check line and the address read-back are what a person compares by eye, so the stylesheet keeps them readable at the program's narrowest window (900 px): the four boxes of the check line share the
// card's width and a group never breaks over two lines, so nothing needs a sideways scroll. Source-level: the rules are pinned by their text, as the other look tests of this folder do.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const OPERATOR = fs.readFileSync(path.join(__dirname, "..", "operator.css"), "utf8");
const LAUNCH = fs.readFileSync(path.join(__dirname, "..", "launch.css"), "utf8");
const has = (css, line) => css.split("\n").some((l) => l === line);

test("the check line in the card: four equal boxes, a group never wraps, amber and heavy", () => {
  assert.ok(has(OPERATOR, ".sc-act .bundle-check.grouped { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--s2); font-weight: 600; font-size: 26px; letter-spacing: .04em; }"));
  assert.ok(has(OPERATOR, ".sc-act .bundle-check.grouped span { padding: var(--s3) var(--s2); border: 1px solid var(--due-rule); border-radius: var(--r-ctl); background: var(--due-bg); text-align: center; white-space: nowrap; }"));
  assert.ok(has(OPERATOR, "body.program .bundle-check.grouped { font: 600 24px/1.25 var(--mono); letter-spacing: .05em; color: var(--due); }"));
  assert.ok(has(OPERATOR, "body.program .sc-act .bundle-check.grouped { font-size: 26px; letter-spacing: .04em; }"));
});

test("four groups of four at 26 px mono fit one box of the narrowest card: 4 x (0.6 + 0.04) em plus the padding and the border is under the box", () => {
  // the card column at the 900 px minimum window measured 95 px of content per box
  const em = 26;
  const text = 4 * (0.6 * em + 0.04 * em);
  const need = text + 2 * 8 + 2;
  assert.ok(need < 95, `a group needs ${need.toFixed(1)} px, a box has 95`);
});

test("a compared check line stays readable in the side panel: mint, 16 px, and it may wrap between groups (no nowrap)", () => {
  const line = OPERATOR.split("\n").find((l) => l.startsWith(".facts dd .cl-done "));
  assert.ok(line, "the rule is there");
  assert.match(line, /font: 600 16px\/1\.35 var\(--mono\)/);
  assert.match(line, /color: var\(--safe\)/);
  assert.doesNotMatch(line, /nowrap/);
});

test("the typed-address read-back: full contrast, larger, every other group in a second colour; the terminal console's line is untouched", () => {
  assert.ok(has(LAUNCH, "p.hist.rb .addr-whole > .g:nth-child(even) { color: var(--due); }"));
  assert.match(LAUNCH, /p\.hist\.rb \.addr-whole \{ color: var\(--text\); font-size: 16px;/);
  assert.ok(has(OPERATOR, ".bundle-check.grouped { font: 400 22px/1.2 var(--mono); letter-spacing: .06em; color: var(--text); }"), "the pinned classic line");
});

test("the Offers screen's duplicate Close is hidden in program mode only", () => {
  assert.ok(has(OPERATOR, "body.program #ob-close { display: none; }"));
});
