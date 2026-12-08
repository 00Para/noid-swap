"use strict";
// The icons of the page (actions.js): one frozen table, built with createElementNS, no text inside, hidden from a screen reader. Display only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, textOf } = require("./program-page-dom");
const F = require("./program-page-fixtures");

const boot = () => loadPage({ fetch: async (url) => (url.startsWith("/api/program") ? { status: 200, body: F.prog({ swaps: [] }) } : { status: 404, body: {} }) });

test("the seventeen icons of the table each build an svg with the page's class, no text and no listener", async () => {
  const pg = await boot();
  const A = pg.window.NoidActions;
  const names = [...A.ICON_NAMES];
  assert.equal(names.length, 17);
  assert.deepEqual(names.slice().sort(), ["alert", "arrowR", "check", "chevL", "chevR", "clock", "copy", "file", "hand", "info", "key", "menu", "open", "plus", "refresh", "save", "sliders"]);
  for (const n of names) {
    const svg = A.icon(n);
    assert.ok(svg, n);
    assert.equal(svg.tag, "svg", n);
    assert.equal(svg.className, "ic", n);
    assert.equal(svg.getAttribute("aria-hidden"), "true", n);
    assert.equal(svg.getAttribute("focusable"), "false", n);
    assert.equal(svg.getAttribute("viewBox"), "0 0 16 16", n);
    assert.ok(svg.children.length >= 1, n);
    assert.equal(textOf(svg).trim(), "", `${n} holds no text`);
    assert.equal(svg.textContent, "", n);
    assert.equal(Object.keys(svg.listeners).length, 0, n);
    for (const c of svg.children) {
      assert.ok(["path", "circle", "rect"].includes(c.tag), `${n}: ${c.tag}`);
      assert.equal(c.children.length, 0, n);
    }
  }
});

test("an unknown name gives null, a name of the object's own prototype too, and an extra class is only added", async () => {
  const pg = await boot();
  const A = pg.window.NoidActions;
  for (const bad of ["", "nope", "toString", "__proto__", "constructor", null, undefined, 3, {}]) assert.equal(A.icon(bad), null, String(bad));
  assert.equal(A.icon("check", "go").className, "ic go");
});

test("the two coin glyphs are solid 20-unit svgs (a disc and its cuts) that differ in shape; any other name gives null", async () => {
  const pg = await boot();
  const A = pg.window.NoidActions;
  const cuts = {};
  for (const c of ["noid", "eth"]) {
    const g = A.coinGlyph(c);
    assert.equal(g.tag, "svg");
    assert.equal(g.className, `coin solid ${c}`);
    assert.equal(g.getAttribute("viewBox"), "0 0 20 20");
    assert.equal(g.getAttribute("aria-hidden"), "true");
    assert.equal(textOf(g).trim(), "");
    const paths = g.children;
    assert.ok(paths.every((n) => n.tag === "path"));
    // the disc first, then the cuts
    assert.equal(paths[0].className, "disc");
    cuts[c] = paths.slice(1).map((n) => n.getAttribute("d"));
    assert.ok(paths.slice(1).every((n) => n.className === "cut"));
  }
  // NOID: one diagonal cut (a slashed zero); ETH: three short horizontal cuts at y 7, 10 and 13 of widths 7, 5 and 7
  assert.deepEqual(cuts.noid, ["M6.2 13.8L13.8 6.2"]);
  assert.deepEqual(cuts.eth, ["M6.5 7h7", "M7.5 10h5", "M6.5 13h7"]);
  assert.notDeepEqual(cuts.noid, cuts.eth);
  assert.equal(A.coinGlyph("noid", "sm").className, "coin solid noid sm");
  for (const bad of ["", "doge", "NOID", null, undefined]) assert.equal(A.coinGlyph(bad), null, String(bad));
});

test("the SOL mark is a solid disc with three tilted bars, different in shape from NOID, ETH, USDT and USDC", async () => {
  const pg = await boot();
  const A = pg.window.NoidActions;
  const g = A.coinGlyph("sol", "sm");
  assert.equal(g.tag, "svg");
  assert.equal(g.className, "coin solid sol sm");
  assert.equal(g.getAttribute("aria-hidden"), "true");
  const cut = (c) => A.coinGlyph(c).children.slice(1).map((n) => n.getAttribute("d")).join("|");
  assert.equal(g.children[0].className, "disc");
  assert.equal(g.children.length, 4);
  for (const other of ["noid", "eth", "usdt", "usdc"]) assert.notEqual(cut("sol"), cut(other), `SOL differs from ${other}`);
  assert.equal(A.coinGlyph("SOL"), null, "names are lower case, as for the other coins");
});

test("the table cannot be changed from the page: the names list is frozen", async () => {
  const pg = await boot();
  assert.ok(Object.isFrozen(pg.window.NoidActions.ICON_NAMES));
  assert.ok(Object.isFrozen(pg.window.NoidActions.CHAIN_NAMES));
});

test("POL and BNB coin glyphs are solid 20-unit svgs with distinct cuts from all other coins", async () => {
  const pg = await boot();
  const A = pg.window.NoidActions;
  const cut = (c) => A.coinGlyph(c).children.slice(1).map((n) => n.getAttribute("d")).join("|");
  for (const c of ["pol", "bnb"]) {
    const g = A.coinGlyph(c, "sm");
    assert.ok(g, c);
    assert.equal(g.tag, "svg", c);
    assert.equal(g.className, `coin solid ${c} sm`, c);
    assert.equal(g.getAttribute("viewBox"), "0 0 20 20", c);
    assert.equal(g.getAttribute("aria-hidden"), "true", c);
    assert.equal(g.getAttribute("focusable"), "false", c);
    assert.equal(g.attrs.style, undefined, `${c}: no inline style`);
    assert.equal(textOf(g).trim(), "", `${c}: no text`);
    assert.equal(g.children[0].className, "disc", c);
    assert.ok(g.children.length >= 3, `${c} has multi-path cut`);
    for (const child of g.children.slice(1)) {
      assert.equal(child.tag, "path", c);
      assert.equal(child.className, "cut", c);
      assert.equal(child.attrs.style, undefined, `${c} child: no inline style`);
    }
  }
  const all = ["noid", "eth", "usdt", "usdc", "pol", "bnb", "sol", "btc"];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      assert.notEqual(cut(all[i]), cut(all[j]), `${all[i]} differs from ${all[j]}`);
    }
  }
});

test("chainGlyph renders CSP-safe inline SVGs for all 8 live chains and aliases, and operator.js exposes chainGlyph in H helpers", async () => {
  const receivedHelpers = {};
  const pg = await loadPage({
    fetch: async (url) => (url.startsWith("/api/program") ? { status: 200, body: F.prog({ swaps: [] }) } : { status: 404, body: {} }),
    patch(sb) {
      for (const name of ["NoidProgram", "NoidStage", "NoidOrderbookPanel", "NoidActions"]) {
        const mod = sb[name];
        if (mod && typeof mod.init === "function") {
          const orig = mod.init;
          mod.init = (h) => {
            receivedHelpers[name] = typeof h.chainGlyph === "function";
            return orig(h);
          };
        }
      }
    },
  });
  const A = pg.window.NoidActions;
  assert.equal(typeof A.chainGlyph, "function");
  assert.deepEqual([...A.CHAIN_NAMES].sort(), ["arbitrum", "base", "bsc", "btc", "eth", "optimism", "polygon", "sol"]);
  const cases = [
    ["eth", "eth"],
    ["ethereum", "eth"],
    ["production", "eth"],
    ["sepolia", "eth"],
    ["base", "base"],
    ["optimism", "optimism"],
    ["arbitrum", "arbitrum"],
    ["polygon", "polygon"],
    ["bsc", "bsc"],
    ["sol", "sol"],
    ["solana", "sol"],
    ["btc", "btc"],
    ["bitcoin", "btc"],
    ["btc-mainnet", "btc"],
    ["btc-signet", "btc"],
    ["btc-regtest", "btc"],
  ];
  for (const [input, canonical] of cases) {
    const svg = A.chainGlyph(input, "sm");
    assert.ok(svg, input);
    assert.equal(svg.tag, "svg", input);
    assert.equal(svg.className, `chain-glyph chain-${canonical} sm`, input);
    assert.equal(svg.getAttribute("viewBox"), "0 0 20 20", input);
    assert.equal(svg.getAttribute("aria-hidden"), "true", input);
    assert.equal(svg.getAttribute("focusable"), "false", input);
    assert.equal(svg.attrs.style, undefined, `${input}: no inline style`);
    assert.equal(textOf(svg).trim(), "", `${input}: no text`);
    assert.ok(svg.children.length >= 2, `${input} has multi-path/color vector nodes`);
    for (const c of svg.children) {
      assert.ok(["path", "circle", "rect"].includes(c.tag), `${input}: ${c.tag}`);
      assert.equal(c.attrs.style, undefined, `${input} child: no inline style`);
    }
  }
  for (const bad of ["", "nope", "toString", "__proto__", "constructor", null, undefined, 42]) {
    assert.equal(A.chainGlyph(bad), null, String(bad));
  }
  // operator.js wires chainGlyph into H helpers for Wave D consumers
  assert.equal(receivedHelpers.NoidProgram, true, "NoidProgram.init receives H.chainGlyph");
  assert.equal(receivedHelpers.NoidStage, true, "NoidStage.init receives H.chainGlyph");
  assert.equal(receivedHelpers.NoidActions, true, "NoidActions.init receives H.chainGlyph");

  // Stylesheets define --pol, --bnb, solid coin colors, chain-glyph sizing, and all 7 chain badge accents
  const fs = require("fs");
  const path = require("path");
  const opCss = fs.readFileSync(path.join(__dirname, "..", "operator.css"), "utf8");
  const launchCss = fs.readFileSync(path.join(__dirname, "..", "launch.css"), "utf8");
  for (const tok of ["--pol: #8247e5", "--bnb: #f0b90b", "--btc: #f7931a", "svg.coin.solid.pol", "svg.coin.solid.bnb", "svg.coin.solid.btc", "svg.chain-glyph", ".pg-chain-badge.chain-eth", ".pg-chain-badge.chain-base", ".pg-chain-badge.chain-optimism", ".pg-chain-badge.chain-arbitrum", ".pg-chain-badge.chain-polygon", ".pg-chain-badge.chain-bsc", ".pg-chain-badge.chain-sol", ".pg-chain-badge.chain-btc"]) {
    assert.ok(opCss.includes(tok), `operator.css must define ${tok}`);
  }
  for (const tok of ["svg.coin.solid.pol", "svg.coin.solid.bnb", "svg.chain-glyph"]) {
    assert.ok(launchCss.includes(tok), `launch.css must define ${tok}`);
  }
});
