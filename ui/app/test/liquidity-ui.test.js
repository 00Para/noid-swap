"use strict";
// v0.8.0 P1-6 "Provide Liquidity" panel: strict CSP (no HTML strings, no inline style or handler, no external fetch), wired into the page,
// served by the program, and its small helpers.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const APP = path.join(__dirname, "..");
const stripComments = (raw) => raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");

test("static: the panel and its stylesheet pass the CSP and XSS-sink checks, and never ask for a secret", () => {
  const src = stripComments(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"));
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|\.style\b|setAttribute\(\s*["']style|\bon\w+\s*=\s*["']|<script/i);
  assert.doesNotMatch(src, /fetch\(\s*["'`]https?:/i);
  assert.doesNotMatch(src, /type:\s*"password"|passphrase|private key|mnemonic|seed phrase/i, "the panel never asks for a secret");
  for (const m of src.matchAll(/api\("(GET|POST)", "([^"]+)"/g)) assert.match(m[2], /^\/api\/maker\//, "the panel talks to /api/maker/* only");
  const css = fs.readFileSync(path.join(APP, "liquidity.css"), "utf8");
  assert.doesNotMatch(css, /url\(\s*["']?https?:|@import/i);
  const html = fs.readFileSync(path.join(APP, "index.html"), "utf8");
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/liquidity\.css">/);
  assert.match(html, /<button\s+id="lp-toggle"[^>]*>Provide Liquidity<\/button>/);
  assert.match(html, /<div\s+id="lp-root"\s+class="lp-root"[^>]*hidden><\/div>/);
  assert.match(html, /<script\s+src="\/liquidity-panel\.js"><\/script>/);
  assert.doesNotMatch(html, /style=|\son\w+=/i);
});

test("the server serves the panel's files", () => {
  const src = fs.readFileSync(path.join(APP, "server.js"), "utf8");
  assert.match(src, /"\/liquidity-panel\.js": \["liquidity-panel\.js", "text\/javascript; charset=utf-8"\]/);
  assert.match(src, /"\/liquidity\.css": \["liquidity\.css", "text\/css; charset=utf-8"\]/);
});

test("helpers: the spread in % becomes basis points within 0.10 % .. 20 %, and the drain ETA reads plainly", () => {
  const sandbox = { window: {}, document: { getElementById: () => null }, setInterval, clearInterval };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(APP, "liquidity-panel.js"), "utf8"), sandbox);
  const P = sandbox.window.NoidLiquidityPanel;
  assert.equal(P._pctToBps("0.75"), 75);
  assert.equal(P._pctToBps("20"), 2000);
  assert.equal(P._pctToBps("0.1"), 10);
  for (const bad of ["0.05", "21", "abc", "-1", "1.234", ""]) assert.equal(P._pctToBps(bad), null, bad);
  assert.equal(P._etaText(0), "now");
  assert.equal(P._etaText(45 * 60), "about 45 min");
  assert.equal(P._etaText(3 * 3600), "about 3 h");
});
