"use strict";
/**
 * Shareable offer cards (lib/offercard.js): the plain-text card and its `https://no1dswap.github.io/offer.html#<base64url>` link.
 *
 * Covered, adversarially: round-trip fidelity over every enabled chain, network and asset across all 8 chains (18 networks, 39 triples);
 * the allowlist held equal to lib/orderbook.js; malformed and fuzzed base64url; oversized input (bytes, not characters); HTML, ANSI, bidi
 * and other control characters; negative, NaN, Infinity, float, exponent and out-of-cap amounts; expired and too-far expiries; Sepolia
 * against mainnet; prototype pollution; duplicate, reordered, escaped and extra JSON fields; link look-alikes and every other scheme (the
 * private scheme of the desktop program's windows is refused, never accepted or written); a card whose text disagrees with its link; no
 * secret, address or invitation in a card; a review that holds no function; a source that has no network, DOM, Buffer, crypto or HTML sink.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ob = require("../lib/orderbook");
const obView = require("../lib/orderbook-view");
const note = require("../lib/board/note");
const { toChecksum } = require("../lib/walletrun");
const C = require("../lib/offercard");
const { BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const D = "0123456789abcdef0123456789abcdef";
const H = "ab".repeat(32);
const BASE = Object.freeze({
  side: "sell-noid",
  chain: "eth",
  network: "sepolia",
  asset: "ETH",
  noid_micro: "10000000",
  quote_units: "5000000000000000",
  expiration: NOW + 3600,
  d: D,
});
const offer = (over = {}) => ({ ...BASE, ...over });
const fmt = (o, opts = {}) => C.formatOfferCard(o, { now: NOW, ...opts });
const parse = (x, opts = {}) => C.parseOfferCard(x, { now: NOW, ...opts });
const code = (r) => (r.ok ? "ok" : r.code);
const b64 = (s) => Buffer.from(s, "latin1").toString("base64url");
const jsonOf = (o) => Buffer.from(fmt(o).payload, "base64url").toString("latin1");
const GOOD = fmt(offer({ id: H }));
const GOOD_JSON = Buffer.from(GOOD.payload, "base64url").toString("latin1");
const LINK = C.OFFER_URL_PREFIX;

// a seeded generator: the fuzz is the same on every run
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function canonicalOf(o) {
  return { side: o.side, chain: o.chain, network: o.network, asset: o.asset, noid_micro: String(o.noid_micro), quote_units: String(o.quote_units), expiration: o.expiration, d: o.d, id: o.id || null };
}

// ------------------------------------------------------------------ the allowlist is the board's
test("the lists and limits are held equal to lib/orderbook.js: all 8 chains, 18 networks, 39 assets, decimals, floors, caps and enabled state", () => {
  assert.deepEqual([...C.SIDES], [...ob.SIDES]);
  assert.equal(C.NOID_DECIMALS, ob.NOID_DECIMALS);
  let rows = 0;
  let networks = 0;
  for (const chain of Object.keys(ob.CHAIN_SPECS)) {
    for (const network of Object.keys(ob.CHAIN_SPECS[chain].networks)) {
      const spec = ob.CHAIN_SPECS[chain].networks[network];
      const mine = C.NETWORKS[`${chain}/${network}`];
      assert.ok(mine, `${chain}/${network}`);
      assert.equal(mine.label, spec.label, `${chain}/${network} label`);
      assert.equal(mine.noidMin, spec.minNoidMicro);
      assert.equal(mine.noidMax, spec.maxNoidMicro);
      assert.deepEqual(Object.keys(mine.assets).sort(), Object.keys(spec.assets).sort());
      for (const asset of Object.keys(spec.assets)) {
        assert.equal(mine.assets[asset].decimals, spec.assets[asset].decimals, `${chain}/${network}/${asset}`);
        assert.equal(mine.assets[asset].min, spec.assets[asset].minQuoteUnits, `${chain}/${network}/${asset}`);
        assert.equal(mine.assets[asset].max, spec.assets[asset].maxQuoteUnits, `${chain}/${network}/${asset}`);
        assert.equal(mine.enabled, ob.resolveOrderSpec(chain, network, asset).ok, `enabled ${chain}/${network}/${asset}`);
        rows++;
      }
      networks++;
    }
  }
  assert.equal(Object.keys(C.NETWORKS).length, networks);
  assert.equal(networks, 18);
  assert.equal(rows, 39);
});

test("a card is written for a chain/network/asset triple if and only if the board accepts that triple (the whole 8-chain grid, unknown names included)", () => {
  let accepted = 0;
  for (const chain of ["eth", "base", "optimism", "arbitrum", "polygon", "bsc", "sol", "btc", "xyz"]) {
    for (const network of ["mainnet", "sepolia", "amoy", "testnet", "devnet", "localnet", "signet", "regtest", "ropsten"]) {
      for (const asset of ["ETH", "POL", "BNB", "USDT", "USDC", "SOL", "BTC", "DOGE"]) {
        const spec = C.NETWORKS[`${chain}/${network}`];
        const min = spec && spec.assets[asset] ? spec.assets[asset].min : 1n;
        const r = fmt(offer({ chain, network, asset, noid_micro: "10000", quote_units: min }));
        const board = ob.resolveOrderSpec(chain, network, asset).ok;
        assert.equal(r.ok, board, `${chain}/${network}/${asset} -> ${code(r)}`);
        if (r.ok) accepted++;
      }
    }
  }
  assert.equal(accepted, 39);
});

test("v0.6.1 mainnets (Multi-EVM, Solana Mainnet, Bitcoin Mainnet) pass with exact caps and warnings; unsupported triples fail closed", () => {
  for (const [chain, asset, quote] of [
    ["base", "ETH", "100000000000000000"],
    ["base", "USDC", "1000000"],
    ["optimism", "ETH", "100000000000000000"],
    ["arbitrum", "USDT", "1000000"],
    ["polygon", "POL", "500000000000000000000"],
    ["bsc", "BNB", "400000000000000000"],
    ["bsc", "USDT", (250n * 10n ** 18n).toString()],
    ["bsc", "USDC", (250n * 10n ** 18n).toString()],
    ["sol", "SOL", "1500000000"],
    ["sol", "USDC", "1000000"],
    ["sol", "USDT", "1000000"],
    ["btc", "BTC", "500000"],
  ]) {
    const f = fmt(offer({ chain, network: "mainnet", asset, noid_micro: "10000000", quote_units: quote }));
    assert.equal(f.ok, true, `${chain}/${asset} -> ${code(f)}`);
    const r = parse(f.text);
    assert.equal(r.ok, true, `${chain}/${asset} parse -> ${code(r)}`);
    assert.equal(r.review.testnet, false);
    if (chain === "bsc" && (asset === "USDT" || asset === "USDC")) {
      assert.match(r.review.warnings.join("\n"), /Binance-Peg bridged token/);
    }
  }
  assert.equal(code(fmt(offer({ chain: "sol", network: "devnet", asset: "USDT", quote_units: "1000" }))), "unsupported-asset");
  assert.equal(code(fmt(offer({ chain: "base", network: "mainnet", asset: "USDT", quote_units: "1000" }))), "unsupported-asset");
  assert.equal(code(fmt(offer({ chain: "btc", network: "mainnet", asset: "ETH", quote_units: "1000" }))), "unsupported-asset");
  assert.equal(code(fmt(offer({ chain: "eth", network: "ropsten" }))), "unsupported-network");
  assert.equal(code(fmt(offer({ chain: "doge", network: "sepolia" }))), "unsupported-network");
  assert.equal(code(fmt(offer({ chain: "ab", network: "sepolia" }))), "bad-field");
});

// ------------------------------------------------------------------ round trip
test("round trip: every enabled chain, network and asset, at the floor, the cap and the middle, with and without a hash, through the card, the link, the fragment and the bare payload", () => {
  let n = 0;
  for (const net of Object.values(C.NETWORKS)) {
    if (!net.enabled) continue;
    for (const spec of Object.values(net.assets)) {
      for (const noid of [net.noidMin, net.noidMax, (net.noidMin + net.noidMax) / 2n]) {
        for (const quote of [spec.min, spec.max, (spec.min + spec.max) / 2n]) {
          for (const id of [undefined, H]) {
            const o = { side: n % 2 ? "buy-noid" : "sell-noid", chain: net.chain, network: net.network, asset: spec.asset, noid_micro: noid, quote_units: quote, expiration: NOW + 1 + (n % 86000), d: D, ...(id ? { id } : {}) };
            const f = fmt(o);
            assert.equal(f.ok, true, `${net.chain}/${net.network}/${spec.asset} ${code(f)}`);
            const want = canonicalOf(o);
            for (const input of [f.text, f.text.replace(/\n/g, "\r\n"), `  \n${f.text}\n\n `, f.url, `#${f.payload}`, f.payload, ` ${f.payload}\n`]) {
              const r = parse(input);
              assert.equal(r.ok, true, `${net.chain}/${net.network}/${spec.asset} ${code(r)}`);
              assert.deepEqual(r.offer, want);
              assert.equal(r.payload, f.payload);
              assert.equal(r.url, f.url);
            }
            // idempotent: what is read writes the very same card
            const again = fmt(parse(f.text).offer);
            assert.equal(again.text, f.text);
            assert.equal(again.url, f.url);
            // the writer's base64url is the platform's
            assert.equal(f.payload, Buffer.from(jsonOf(o), "latin1").toString("base64url"));
            n++;
          }
        }
      }
    }
  }
  assert.ok(n >= 700);
});

test("round trip: three hundred seeded random offers keep every digit (BigInt only: no float on an amount)", () => {
  const rnd = prng(7);
  const big = (lo, hi) => lo + BigInt(Math.floor(rnd() * 1e15)) * ((hi - lo) / 1_000_000_000_000_000n + 1n) % (hi - lo + 1n);
  const nets = Object.values(C.NETWORKS).filter((x) => x.enabled);
  for (let i = 0; i < 300; i++) {
    const net = nets[Math.floor(rnd() * nets.length)];
    const assets = Object.values(net.assets);
    const spec = assets[Math.floor(rnd() * assets.length)];
    const o = { side: rnd() < 0.5 ? "buy-noid" : "sell-noid", chain: net.chain, network: net.network, asset: spec.asset, noid_micro: big(net.noidMin, net.noidMax), quote_units: big(spec.min, spec.max), expiration: NOW + 1 + Math.floor(rnd() * 86000), d: Buffer.from(Array.from({ length: 16 }, () => Math.floor(rnd() * 256))).toString("hex") };
    const f = fmt(o);
    assert.equal(f.ok, true);
    const r = parse(f.text);
    assert.equal(r.offer.noid_micro, o.noid_micro.toString());
    assert.equal(r.offer.quote_units, o.quote_units.toString());
    assert.equal(r.offer.expiration, o.expiration);
    assert.equal(r.offer.d, o.d);
  }
});

test("the card of a real board order (the view the console draws): its figures are the view's figures, and nothing else of the order leaks into the card", () => {
  const sk = note.generateSecretKey();
  const ev = ob.buildOrderEvent({ side: "sell-noid", chain: "eth", network: "sepolia", asset: "ETH", noid_micro: "10000000", quote_units: "5000000000000000", maker_noid: BOB_NOID, maker_quote_addr: toChecksum(BOB_ETH), contract_version: 2, note: "SECRET-NOTE-TEXT", secret: sk, now: NOW, expirySeconds: 3600, powBits: 4 });
  const snap = ob.aggregateOrderbook([ev], { chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 10, minPowBits: 4 });
  const row = obView.buildOrderbookView(snap, { now: NOW + 10 }).sides.asks[0];
  const f = C.formatOfferCard(row, { now: NOW + 10 });
  assert.equal(f.ok, true, code(f));
  const r = C.parseOfferCard(f.text, { now: NOW + 10 });
  assert.equal(r.ok, true);
  assert.equal(r.offer.d, row.d);
  assert.equal(r.offer.id, row.id);
  assert.equal(r.offer.expiration, row.expiration);
  const rate = r.review.lines.find((l) => l.k === "Rate").v;
  assert.equal(rate, `${row.price_display} ETH per NOID`);
  assert.equal(r.review.lines.find((l) => l.k === "Quote amount").v, `${row.quote_display} ETH`);
  assert.equal(r.review.lines.find((l) => l.k === "NOID amount").v, `${row.noid_display} NOID`);
  const decoded = Buffer.from(f.payload, "base64url").toString("latin1");
  for (const secret of [row.maker_noid, row.maker_quote_addr, row.pubkey, "SECRET-NOTE-TEXT", "no1dinv1"]) {
    assert.ok(!f.text.includes(secret) && !f.url.includes(secret) && !decoded.includes(secret), `leaked ${secret}`);
  }
});

test("only the public terms are read: an invitation code, addresses, a note, keys and a status of closed never reach (or pass) a card", () => {
  const dirty = offer({ id: H, invite: "no1dinv1:AAAA", maker_noid: BOB_NOID, maker_quote_addr: "0xabc", note: "hello", secret: "00".repeat(32), privkey: "11".repeat(32), btc_pubkey: "02" + "ab".repeat(32) });
  const f = fmt(dirty);
  assert.equal(f.ok, true);
  for (const bad of ["no1dinv1", "hello", "0xabc", "00".repeat(32), "11".repeat(32), BOB_NOID]) assert.ok(!f.text.includes(bad) && !jsonOf(dirty).includes(bad), bad);
  assert.deepEqual(Object.keys(JSON.parse(jsonOf(dirty))), ["v", "t", "side", "chain", "network", "asset", "noid_micro", "quote_units", "expiration", "d", "id"]);
  assert.equal(code(fmt(offer({ status: "closed" }))), "bad-field");
  assert.equal(fmt(offer({ status: "open" })).ok, true);
  // the board's view writes an empty string for an offer without a hash
  assert.equal(fmt(offer({ id: "" })).ok, true);
  assert.ok(!jsonOf(offer({ id: "" })).includes('"id"'));
});

test("the rate is the board's own exact figure (formatPricePerNoid), and a rate that rounds to nothing is said so, not shown as 0", () => {
  const rnd = prng(11);
  for (let i = 0; i < 200; i++) {
    const noid = 10_000n + BigInt(Math.floor(rnd() * 19_990_000));
    const quote = 1_000_000_000n + BigInt(Math.floor(rnd() * 9_000_000_000_000_000));
    const r = parse(fmt(offer({ noid_micro: noid, quote_units: quote })).text);
    assert.equal(r.review.lines.find((l) => l.k === "Rate").v, `${ob.formatPricePerNoid(quote, noid, 18)} ETH per NOID`);
  }
  for (const [asset, dec, noid, quote] of [["USDC", 6, 1_234_567n, 7_654n], ["USDC", 6, 20_000_000n, 25_000_000n], ["USDC", 6, 10_000n, 1n]]) {
    const r = parse(fmt(offer({ asset, noid_micro: noid, quote_units: quote })).text);
    assert.equal(r.review.lines.find((l) => l.k === "Rate").v, `${ob.formatPricePerNoid(quote, noid, dec)} ${asset} per NOID`);
  }
  const tiny = parse(fmt(offer({ noid_micro: "20000000", quote_units: "1" })).text);
  assert.equal(tiny.review.lines.find((l) => l.k === "Rate").v, "less than 0.000000000000000001 ETH per NOID");
});

test("the card is plain ASCII, one line per term, and has the fields the share needs", () => {
  const f = fmt(offer({ id: H }));
  assert.match(f.text, /^[\x20-\x7e\n]+$/);
  const lines = f.text.split("\n");
  assert.equal(lines[0], "No1d Swap offer card");
  assert.deepEqual(
    lines.slice(1, 10).map((l) => l.split(":")[0]),
    ["Side", "Asset", "NOID amount", "Quote amount", "Rate", "Network", "Expires", "Offer ID", "Offer hash"],
  );
  assert.ok(lines.includes("Side: Sell NOID"));
  assert.ok(lines.includes("NOID amount: 10 NOID"));
  assert.ok(lines.includes("Quote amount: 0.005 ETH"));
  assert.ok(lines.includes("Rate: 0.0005 ETH per NOID"));
  assert.ok(lines.includes("Network: Ethereum Sepolia (testnet)"));
  assert.ok(lines.includes("Expires: 2027-01-15 09:00:00 UTC"));
  assert.ok(lines.includes(`Offer ID: ${D}`));
  assert.ok(lines.includes(`Offer hash: ${H}`));
  assert.equal(lines.at(-1), `Review: ${f.url}`);
  assert.ok(f.url.startsWith("https://no1dswap.github.io/offer.html#"));
  assert.equal(f.url.split("#").length, 2);
  assert.match(f.payload, /^[A-Za-z0-9_-]+$/);
  assert.ok(f.payload.length <= 683);
  assert.ok(!fmt(offer()).text.includes("Offer hash"));
});

// ------------------------------------------------------------------ the private scheme is not touched
test("the private scheme of the desktop windows is never written, accepted or named by this module", () => {
  for (const o of [offer(), offer({ id: H }), offer({ chain: "btc", network: "signet", asset: "BTC", quote_units: "5000" }), offer({ chain: "btc", network: "mainnet", asset: "BTC", quote_units: "10000" })]) {
    const f = fmt(o);
    assert.ok(!/no1d:/i.test(f.text) && !/no1d:/i.test(f.url));
  }
  const bare = GOOD.payload;
  for (const input of [`no1d://app/offer#${bare}`, `no1d://secret#${bare}`, `no1d://app#${bare}`, `NO1D://APP#${bare}`, `no1d:app#${bare}`, `no1d://secret`, `${GOOD.text}\nno1d://secret`, `no1d://app ${GOOD.url}`, GOOD.text.replace(LINK, "no1d://app/offer#")]) {
    assert.equal(code(parse(input)), "unsupported-url", input.slice(0, 40));
  }
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "offercard.js"), "utf8");
  assert.ok(!/no1d:/i.test(src), "the module's source does not even name the private scheme");
  assert.ok(!/registerSchemes|protocol\s*\.|setAsDefaultProtocolClient|app\.setAs/.test(src));
  // and the pieces that do own the scheme are not edited by the card
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /const SCHEME_NAME = "no1d";/);
  assert.match(server, /const SCHEME_HOST = "app";/);
});

// ------------------------------------------------------------------ links
test("the link is matched as an exact string: look-alike hosts, userinfo, ports, queries, case, paths and other schemes are all refused", () => {
  const p = GOOD.payload;
  const bad = [
    `https://no1dswap.github.io.evil.example/offer.html#${p}`,
    `https://evil.example/no1dswap.github.io/offer.html#${p}`,
    `https://no1dswap.github.io@evil.example/offer.html#${p}`,
    `https://user:pw@no1dswap.github.io/offer.html#${p}`,
    `https://no1dswap.github.io:8443/offer.html#${p}`,
    `https://no1dswap.github.io/offer.html?x=1#${p}`,
    `https://no1dswap.github.io/offer.html/#${p}`,
    `https://no1dswap.github.io/Offer.html#${p}`,
    `https://no1dswap.github.io/offers.html#${p}`,
    `https://no1dswap.github.io//offer.html#${p}`,
    `https://NO1DSWAP.GITHUB.IO/offer.html#${p}`,
    `HTTPS://no1dswap.github.io/offer.html#${p}`,
    `http://no1dswap.github.io/offer.html#${p}`,
    `https://www.no1dswap.github.io/offer.html#${p}`,
    `ftp://no1dswap.github.io/offer.html#${p}`,
    `file:///offer.html#${p}`,
    `javascript:alert(1)//${p}`,
    `javascript:void(0)`,
    `data:text/html;base64,${p}`,
    `blob:https://no1dswap.github.io/${p}`,
    `vbscript:msgbox(1)`,
    `ipfs://${p}`,
    `//no1dswap.github.io/offer.html#${p}`,
    `https://no1dswap.github.io/offer.html#${p}#${p}`,
    `https://no1dswap.github.io/offer.html#${p}?x=1`,
    `https://no1dswap.github.io/offer.html#${p}%20`,
    `https://no1dswap.github.io/offer.html#${p}.`,
    `(https://no1dswap.github.io/offer.html#${p})`,
    `<https://no1dswap.github.io/offer.html#${p}>`,
    `[x](https://no1dswap.github.io/offer.html#${p})`,
    `https://no1dswap.github.io/offer.html#`,
    `https://no1dswap.github.io/offer.html`,
  ];
  for (const x of bad) {
    const r = parse(x);
    assert.equal(r.ok, false, x.slice(0, 60));
    assert.ok(["unsupported-url", "bad-url", "bad-encoding", "not-found", "bad-json"].includes(r.code), `${x.slice(0, 60)} -> ${r.code}`);
  }
  assert.equal(parse(LINK + GOOD.payload).ok, true);
});

test("a card with a second link, or the link twice, or a foreign link beside the real one, is refused", () => {
  assert.equal(code(parse(`${GOOD.text}\n${GOOD.url}`)), "multiple-payloads");
  assert.equal(code(parse(`${GOOD.url} ${GOOD.url}`)), "multiple-payloads");
  assert.equal(code(parse(`${GOOD.text}\nhttps://evil.example/x`)), "unsupported-url");
  assert.equal(code(parse(`https://evil.example/x\n${GOOD.text}`)), "unsupported-url");
  assert.equal(code(parse(`${GOOD.text}\nhttp://no1dswap.github.io/offer.html#${GOOD.payload}`)), "unsupported-url");
  assert.equal(code(parse("hello, nothing to see")), "not-found");
  assert.equal(code(parse("Side: Sell NOID\nAsset: ETH")), "not-found");
});

// ------------------------------------------------------------------ the card text against its link
test("the lines of a pasted card that carry a term must say what the link says: every term, every value, spacing and case of the label forgiven", () => {
  const lines = GOOD.text.split("\n");
  const swap = (label, value) => lines.map((l) => (l.startsWith(`${label}:`) ? `${label}: ${value}` : l)).join("\n");
  const fakes = [
    ["Side", "Buy NOID"],
    ["Asset", "USDC"],
    ["NOID amount", "1000 NOID"],
    ["Quote amount", "0.0001 ETH"],
    ["Rate", "0.0000001 ETH per NOID"],
    ["Network", "Ethereum Mainnet"],
    ["Expires", "2027-12-31 23:59:59 UTC"],
    ["Offer ID", "f".repeat(32)],
    ["Offer hash", "e".repeat(64)],
  ];
  for (const [label, value] of fakes) assert.equal(code(parse(swap(label, value))), "text-mismatch", label);
  // forgiven: label case and a space before the colon, doubled spaces in a value
  assert.equal(parse(GOOD.text.replace("Side: Sell NOID", "SIDE :   Sell   NOID")).ok, true);
  // a true line and a false line of the same label: refused
  assert.equal(code(parse(`${GOOD.text}\nSide: Buy NOID`)), "text-mismatch");
  assert.equal(code(parse(`Network: Ethereum Mainnet\n${GOOD.text}`)), "text-mismatch");
  // the link swap: the text of one offer above the link of another
  const other = fmt(offer({ noid_micro: "20000000", quote_units: "9999999999999999" }));
  assert.equal(other.ok, true);
  assert.equal(code(parse(GOOD.text.replace(GOOD.url, other.url))), "text-mismatch");
  // a missing term line is only a missing line: the link alone is the card
  assert.equal(parse(`Look at this one!\n${GOOD.url}`).ok, true);
});

test("the review is built from the link's data only: a card with fake prose around it shows nothing of the prose, and the prose never reaches the result", () => {
  const prose = `<script>alert(1)</script> <img src=x onerror=alert(1)> javascript&colon;void(0) ${"x".repeat(200)}`;
  const r = parse(`${prose}\n${GOOD.text}\n${prose}`);
  assert.equal(r.ok, true);
  const dump = JSON.stringify(r);
  for (const bad of ["<", ">", "script", "onerror", "javascript", "xxxx"]) assert.ok(!dump.includes(bad), bad);
  assert.equal(parse(`🔥 Check this out 🔥\n${GOOD.text}`).ok, true);
});

// ------------------------------------------------------------------ control and hidden characters
test("control, format, bidi, zero-width, separator, private-use and surrogate characters are refused anywhere in a pasted card, in a link and in a payload", () => {
  const evil = ["\u001b[31m", "\u001b]0;x\u0007", "\u0000", "\u0007", "\u0008", "\t", "\u000b", "\u000c", "\r", "\u007f", "\u0085", "\u009b", "\u200b", "\u200c", "\u200d", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2028", "\u2029", "\u00ad", "\u061c", "\ufeff", "\ue000", "\ud800", "\udc00"];
  for (const ch of evil) {
    for (const input of [`${ch}${GOOD.text}`, `${GOOD.text}${ch}`, GOOD.text.replace("Side:", `Si${ch}de:`), GOOD.url.replace("offer.html", `offer${ch}.html`), `${GOOD.payload.slice(0, 20)}${ch}${GOOD.payload.slice(20)}`, `#${GOOD.payload}${ch}`, `${ch}`]) {
      const r = parse(input);
      assert.equal(r.ok, false, JSON.stringify(ch));
      assert.equal(r.code, "control-chars", JSON.stringify(ch));
    }
  }
  // LF and CRLF line ends only
  assert.equal(parse(GOOD.text.replace(/\n/g, "\r\n")).ok, true);
  assert.equal(code(parse(GOOD.text.replace(/\n/g, "\r"))), "control-chars");
  assert.equal(code(parse(GOOD.text.replace(/\n/g, "\n\r"))), "control-chars");
});

test("ANSI, HTML and script text cannot get into a field: every field of the writer is a strict pattern, so no such text can be in a card", () => {
  const junk = ["\u001b[31mETH\u001b[0m", "<b>ETH</b>", "ETH\n", "ETH ", " ETH", "<script>", "'; DROP TABLE", "${1+1}", "{{7*7}}", "ETH\u0000", "ＥＴＨ", "eth", "E\u0301TH"];
  for (const field of ["side", "chain", "network", "asset", "d", "id"]) {
    for (const j of junk) {
      if (j === BASE[field]) continue; // "eth" is the one good chain
      assert.equal(fmt(offer({ [field]: j })).ok, false, `${field} ${JSON.stringify(j)}`);
    }
  }
  for (const field of ["noid_micro", "quote_units", "expiration"]) {
    for (const j of junk) assert.equal(fmt(offer({ [field]: j })).ok, false, `${field} ${JSON.stringify(j)}`);
  }
  // and a payload that carries such text is refused whole
  for (const j of ["<script>alert(1)</script>", "\\u001b[31m", "ETH</td>", "&#60;"]) {
    const o = JSON.parse(GOOD_JSON);
    o.asset = j;
    assert.equal(parse(b64(JSON.stringify(o))).ok, false);
  }
});

// ------------------------------------------------------------------ amounts
test("amounts: negative, zero, NaN, Infinity, floats, exponents, hex, signs, spaces, leading zeros, wrong types and absurd lengths are all refused", () => {
  const bad = [-1, -1n, 0, 0n, "0", "-1", "-0", NaN, Infinity, -Infinity, 1.5, "1.5", "1e3", "1E3", "0x10", "+5", " 5", "5 ", "05", "", "٣", "５", null, undefined, true, {}, [], [5], () => 5, Symbol("x"), 2 ** 53, 1e21, Number.MAX_SAFE_INTEGER + 2, "9".repeat(31), 10n ** 40n, "1_000"];
  for (const field of ["noid_micro", "quote_units"]) {
    for (const v of bad) {
      const r = fmt(offer({ [field]: v }));
      assert.equal(r.ok, false, `${field} ${String(typeof v === "symbol" ? "sym" : v)}`);
      assert.ok(["bad-field", "amount-out-of-range"].includes(r.code) || r.code === "internal-error", `${field} ${String(typeof v === "symbol" ? "sym" : v)} -> ${r.code}`);
    }
  }
  // JSON numbers in a payload: never an amount, whatever their value
  for (const lit of ["1000000", "1e7", "1E7", "1.0", "-5", "0", "1e999", "-1e999", "null", "true", "[]", "{}", '"1e7"', '"-5"', '"0"', '"1.5"', '"0x10"']) {
    for (const field of ["noid_micro", "quote_units"]) {
      const text = GOOD_JSON.replace(new RegExp(`"${field}":"\\d+"`), `"${field}":${lit}`);
      const r = parse(b64(text));
      assert.equal(r.ok, false, `${field}=${lit}`);
    }
  }
});

test("the floors and caps are exact: the floor and cap pass, one below and one above are refused (NOID and the quote asset)", () => {
  const net = C.NETWORKS["eth/sepolia"];
  assert.equal(fmt(offer({ noid_micro: net.noidMin })).ok, true);
  assert.equal(code(fmt(offer({ noid_micro: net.noidMin - 1n }))), "amount-out-of-range");
  assert.equal(fmt(offer({ noid_micro: net.noidMax })).ok, true);
  assert.equal(code(fmt(offer({ noid_micro: net.noidMax + 1n }))), "amount-out-of-range");
  const eth = net.assets.ETH;
  assert.equal(fmt(offer({ quote_units: eth.min })).ok, true);
  assert.equal(code(fmt(offer({ quote_units: eth.min - 1n }))), "bad-field");
  assert.equal(fmt(offer({ quote_units: eth.max })).ok, true);
  assert.equal(code(fmt(offer({ quote_units: eth.max + 1n }))), "amount-out-of-range");
  const sol = C.NETWORKS["sol/devnet"].assets.SOL;
  assert.equal(code(fmt(offer({ chain: "sol", network: "devnet", asset: "SOL", quote_units: sol.min - 1n }))), "amount-out-of-range");
  assert.equal(fmt(offer({ chain: "sol", network: "devnet", asset: "SOL", quote_units: sol.min })).ok, true);
  const btc = C.NETWORKS["btc/mainnet"].assets.BTC;
  assert.equal(code(fmt(offer({ chain: "btc", network: "mainnet", asset: "BTC", quote_units: btc.min - 1n }))), "amount-out-of-range");
  assert.equal(fmt(offer({ chain: "btc", network: "mainnet", asset: "BTC", quote_units: btc.min })).ok, true);
  assert.equal(fmt(offer({ chain: "btc", network: "mainnet", asset: "BTC", quote_units: btc.max })).ok, true);
  assert.equal(code(fmt(offer({ chain: "btc", network: "mainnet", asset: "BTC", quote_units: btc.max + 1n }))), "amount-out-of-range");
  // a mainnet-sized amount on Sepolia is over Sepolia's cap, and the same on mainnet is fine
  const big = { noid_micro: "5000000000", quote_units: "500000000000000000" };
  assert.equal(code(fmt(offer(big))), "amount-out-of-range");
  assert.equal(fmt(offer({ ...big, network: "mainnet" })).ok, true);
});

test("amounts of every accepted kind give one card: a digit string, a BigInt and a safe integer", () => {
  const a = fmt(offer({ noid_micro: "10000000", quote_units: "5000000000000000" }));
  const b = fmt(offer({ noid_micro: 10000000n, quote_units: 5000000000000000n }));
  const c = fmt(offer({ noid_micro: 10000000, quote_units: 5000000000000000 }));
  assert.equal(a.ok && b.ok && c.ok, true);
  assert.equal(a.text, b.text);
  assert.equal(a.text, c.text);
  assert.equal(fmt(offer({ expiration: String(NOW + 3600) })).text, fmt(offer()).text);
});

// ------------------------------------------------------------------ time
test("expiry: an expired offer is refused at the second, one second left is read, a far-future expiry is refused, and a card ages out", () => {
  for (const e of [NOW, NOW - 1, NOW - 86400, 1, 0, -1, -NOW, NaN, Infinity, 1.5, "0", "abc", null, undefined, 2 ** 40, 10_000_000_000, 9_999_999_999]) {
    const r = fmt(offer({ expiration: e }));
    assert.equal(r.ok, false, String(e));
    assert.ok(["expired", "bad-field", "expiry-too-far"].includes(r.code), `${e} ${r.code}`);
  }
  assert.equal(code(fmt(offer({ expiration: NOW }))), "expired");
  assert.equal(fmt(offer({ expiration: NOW + 1 })).ok, true);
  const limit = NOW + C.MAX_EXPIRY_S + C.CLOCK_SKEW_S;
  assert.equal(fmt(offer({ expiration: limit })).ok, true);
  assert.equal(code(fmt(offer({ expiration: limit + 1 }))), "expiry-too-far");
  // reading: the same card, an hour later, an hour and a second later
  const f = fmt(offer({ expiration: NOW + 3600 }));
  assert.equal(parse(f.text, { now: NOW + 3599 }).ok, true);
  assert.equal(code(parse(f.text, { now: NOW + 3600 })), "expired");
  assert.equal(code(parse(f.url, { now: NOW + 3601 })), "expired");
  assert.equal(code(parse(f.payload, { now: NOW + 10 * 86400 })), "expired");
  // a card made now for a time that is too far from the reader's clock
  assert.equal(code(parse(fmt(offer({ expiration: limit })).text, { now: NOW - 10 })), "expiry-too-far");
});

test("the clock is injectable and checked: a bad `now` is refused, never guessed", () => {
  for (const now of [NaN, Infinity, -1, 1.5, "1800000000", null, {}, [], 10_000_000_000, () => NaN, () => "x"]) {
    assert.equal(code(C.parseOfferCard(GOOD.text, { now })), "bad-options", String(now));
    assert.equal(code(C.formatOfferCard(offer(), { now })), "bad-options", String(now));
  }
  assert.equal(C.parseOfferCard(GOOD.text, { now: () => NOW }).ok, true);
  // without `now` the real clock is read: a card made for the next hour is read, and a card that ended long ago is refused
  const live = C.formatOfferCard(offer({ expiration: Math.floor(Date.now() / 1000) + 3600 }));
  assert.equal(live.ok, true);
  assert.equal(C.parseOfferCard(live.text).ok, true);
  const old = C.formatOfferCard(offer({ expiration: 1_000_000_000 }), { now: 999_999_000 });
  assert.equal(old.ok, true);
  assert.equal(code(C.parseOfferCard(old.text)), "expired");
});

// ------------------------------------------------------------------ network mismatch
test("Sepolia against mainnet: `expect` refuses a card of the other network or chain, the text is held to the link, and the board's own caps hold the rest", () => {
  const sep = fmt(offer());
  const main = fmt(offer({ network: "mainnet" }));
  assert.equal(parse(sep.text, { expect: { network: "sepolia" } }).ok, true);
  assert.equal(parse(sep.text, { expect: { chain: "eth", network: "sepolia" } }).ok, true);
  assert.equal(code(parse(sep.text, { expect: { network: "mainnet" } })), "network-mismatch");
  assert.equal(code(parse(main.text, { expect: { network: "sepolia" } })), "network-mismatch");
  assert.equal(code(parse(main.url, { expect: { chain: "eth", network: "sepolia" } })), "network-mismatch");
  assert.equal(code(parse(main.payload, { expect: { chain: "sol" } })), "network-mismatch");
  assert.equal(code(parse(main.payload, { expect: { chain: "arbitrum" } })), "network-mismatch");
  assert.equal(parse(main.text, { expect: { network: "mainnet" } }).ok, true);
  for (const expect of [null, 5, "sepolia", [], {}, { network: "Sepolia!" }, { chain: 5 }, { network: null }, { network: "" }]) {
    assert.equal(code(parse(sep.text, { expect })), "bad-options", JSON.stringify(expect));
  }
  // the payload says mainnet but the text above it says Sepolia (the classic swap): refused, and refused by `expect` too
  const forged = sep.text.replace(sep.url, main.url);
  assert.equal(code(parse(forged)), "text-mismatch");
  assert.equal(code(parse(forged, { expect: { network: "sepolia" } })), "network-mismatch");
  // and the review names the network, as a test network or as real funds
  assert.equal(parse(sep.text).review.testnet, true);
  assert.match(parse(sep.text).review.warnings.join("\n"), /test network/);
  assert.equal(parse(main.text).review.testnet, false);
  assert.match(parse(main.text).review.warnings.join("\n"), /mainnet: real funds/);
});

// ------------------------------------------------------------------ base64url
test("base64url is strict: padding, the standard alphabet, spaces, stray bits, bad lengths and every truncation are refused", () => {
  const p = GOOD.payload;
  const bad = [`${p}=`, `${p}==`, `${p}===`, `${p}A`, `${p}AA`, `${p}AAA`, `${p.slice(0, -1)}+`, `${p.slice(0, -1)}/`, p.replace(/.$/, "*"), `${p.slice(0, 10)} ${p.slice(10)}`, `${p.slice(0, 10)}%41${p.slice(10)}`, `${p.slice(0, 10)}\u00e9${p.slice(10)}`, "A", "AAAAA", "====", "_", "-", p.toUpperCase(), p.toLowerCase()];
  for (const x of bad) assert.equal(parse(x).ok, false, x.slice(-12));
  for (let n = 0; n < p.length; n++) assert.equal(parse(p.slice(0, n)).ok, false, `cut ${n}`);
  for (let n = 1; n < p.length; n += 7) assert.equal(parse(p.slice(n)).ok, false, `drop ${n}`);
  assert.equal(code(parse("")), "empty");
  assert.equal(code(parse("   \n  ")), "empty");
  assert.equal(code(parse("#")), "bad-encoding");
  assert.equal(code(parse(`#${p}=`)), "bad-encoding");
  assert.equal(code(parse(`# ${p}`)), "bad-encoding");
});

test("stray bits: a last character that decodes to the same bytes but is not the canonical one is refused", () => {
  // payloads whose length leaves unused bits in the last character (the length of the JSON is not a multiple of three)
  const tails = new Set();
  let checked = 0;
  for (const asset of ["ETH", "USDC", "USDT"]) {
    for (const network of ["sepolia", "mainnet"]) {
      for (const side of ["sell-noid", "buy-noid"]) {
        for (const id of [undefined, H]) {
          const f = fmt(offer({ asset, network, side, quote_units: "1000000", ...(id ? { id } : {}) }));
          assert.equal(f.ok, true);
          if (f.payload.length % 4 === 0) continue;
          tails.add(f.payload.length % 4);
          const orig = Buffer.from(f.payload, "base64url");
          let variants = 0;
          for (const ch of ALPHABET) {
            if (ch === f.payload.at(-1)) continue;
            const mutated = f.payload.slice(0, -1) + ch;
            if (Buffer.from(mutated, "base64url").equals(orig)) {
              variants++;
              assert.equal(code(parse(mutated)), "bad-encoding", mutated.slice(-6));
            }
          }
          assert.ok(variants > 0, "there are stray-bit variants to refuse");
          checked++;
        }
      }
    }
  }
  assert.ok(checked >= 4);
  assert.deepEqual([...tails].sort(), [2, 3]);
});

test("fuzz: two thousand random strings never throw and are never an offer; every single-character change of a real payload is refused or is itself the canonical form of what it says", () => {
  const rnd = prng(2026);
  for (let i = 0; i < 2000; i++) {
    const len = 1 + Math.floor(rnd() * 800);
    let s = "";
    for (let k = 0; k < len; k++) s += ALPHABET[Math.floor(rnd() * 64)];
    const r = parse(s);
    assert.equal(r.ok, false);
    assert.equal(typeof r.reason, "string");
  }
  let accepted = 0;
  let refused = 0;
  const p = GOOD.payload;
  for (let pos = 0; pos < p.length; pos++) {
    for (const ch of ALPHABET) {
      if (ch === p[pos]) continue;
      const mutated = p.slice(0, pos) + ch + p.slice(pos + 1);
      const r = parse(mutated);
      if (!r.ok) {
        refused++;
        continue;
      }
      // a mutation can be another valid offer (a card is unsigned: that is what the review says), but only in the one canonical form
      accepted++;
      assert.equal(r.payload, mutated);
      assert.equal(fmt(r.offer).payload, mutated);
    }
  }
  assert.ok(refused > accepted * 10, `refused ${refused}, accepted ${accepted}`);
});

test("fuzz: random bytes inside the JSON, random splices of the card text and random truncations never throw", () => {
  const rnd = prng(99);
  for (let i = 0; i < 1500; i++) {
    const chars = [...GOOD_JSON];
    const at = Math.floor(rnd() * chars.length);
    chars[at] = String.fromCharCode(0x20 + Math.floor(rnd() * 95));
    if (rnd() < 0.3) chars.splice(Math.floor(rnd() * chars.length), Math.floor(rnd() * 5));
    const r = parse(b64(chars.join("")));
    assert.equal(typeof r.ok, "boolean");
    if (r.ok) assert.equal(fmt(r.offer).payload, r.payload);
  }
  const text = GOOD.text;
  for (let i = 0; i < 1500; i++) {
    const a = Math.floor(rnd() * text.length);
    const b = Math.floor(rnd() * text.length);
    const r = parse(rnd() < 0.5 ? text.slice(Math.min(a, b), Math.max(a, b)) : text.slice(0, a) + text.slice(b));
    assert.equal(typeof r.ok, "boolean");
    if (r.ok) assert.deepEqual(r.offer, canonicalOf({ ...BASE, id: H }));
  }
});

// ------------------------------------------------------------------ size
test("size: the cap is on UTF-8 bytes, checked first, so a huge string is refused at once and a multi-byte string is counted in bytes", () => {
  assert.equal(code(parse("A".repeat(4097))), "too-large");
  assert.equal(code(parse("A".repeat(4096))), "payload-too-large");
  const t0 = process.hrtime.bigint();
  assert.equal(code(parse("A".repeat(5_000_000))), "too-large");
  assert.equal(code(parse(" ".repeat(5_000_000))), "too-large");
  assert.ok(Number(process.hrtime.bigint() - t0) / 1e6 < 500, "a huge input is refused without work");
  assert.equal(code(parse("\u00e9".repeat(2049))), "too-large"); // 4098 bytes in 2049 characters
  assert.equal(code(parse("\u00e9".repeat(2048))), "not-found"); // exactly 4096 bytes: passes the cap
  assert.equal(code(parse("\u{1F600}".repeat(1025))), "too-large"); // 4100 bytes in 2050 code units
  assert.equal(code(parse("\u{1F600}".repeat(1024))), "not-found");
  // the card with a long preamble: read up to the cap, refused over it
  const room = 4096 - GOOD.text.length - 1;
  assert.equal(parse(`${"x".repeat(room)}\n${GOOD.text}`).ok, true);
  assert.equal(code(parse(`${"x".repeat(room + 1)}\n${GOOD.text}`)), "too-large");
  // a payload that decodes to more than 512 bytes is refused before it is decoded
  const padded = `${GOOD_JSON.slice(0, -1)}${" ".repeat(520)}}`;
  assert.equal(code(parse(b64(padded))), "payload-too-large");
  // and the real one is far under
  assert.ok(Buffer.byteLength(GOOD_JSON) < C.MAX_PAYLOAD_BYTES * 0.7);
  assert.equal(code(parse(5)), "bad-input");
});

// ------------------------------------------------------------------ strict JSON
test("strict JSON: duplicate keys, other key orders, whitespace, escapes, extra and missing fields, wrong types and a changed version are all refused", () => {
  const swapKeys = GOOD_JSON.replace('"side":"sell-noid","chain":"eth"', '"chain":"eth","side":"sell-noid"');
  const cases = {
    "duplicate key (last wins)": GOOD_JSON.replace('"asset":"ETH"', '"asset":"USDC","asset":"ETH"'),
    "duplicate key (first wins)": GOOD_JSON.replace('"asset":"ETH"', '"asset":"ETH","asset":"USDC"'),
    "duplicate amount": GOOD_JSON.replace('"noid_micro":"10000000"', '"noid_micro":"20000000","noid_micro":"10000000"'),
    "other key order": swapKeys,
    "whitespace after colon": GOOD_JSON.replace('"v":1', '"v": 1'),
    "leading whitespace": ` ${GOOD_JSON}`,
    "trailing whitespace": `${GOOD_JSON} `,
    "escaped key": GOOD_JSON.replace('"side"', '"\\u0073ide"'),
    "escaped value": GOOD_JSON.replace('"sell-noid"', '"sell\\u002dnoid"'),
    "extra field": GOOD_JSON.replace(/}$/, ',"note":"hi"}'),
    "extra empty field": GOOD_JSON.replace(/}$/, ',"x":null}'),
    "id null": GOOD_JSON.replace(`"id":"${H}"`, '"id":null'),
    "id upper hex": GOOD_JSON.replace(H, H.toUpperCase()),
    "id short": GOOD_JSON.replace(H, H.slice(2)),
    "d upper hex": GOOD_JSON.replace(D, D.toUpperCase()),
    "v string": GOOD_JSON.replace('"v":1', '"v":"1"'),
    "v 1.0": GOOD_JSON.replace('"v":1', '"v":1.0'),
    "v 2": GOOD_JSON.replace('"v":1', '"v":2'),
    "v 0": GOOD_JSON.replace('"v":1', '"v":0'),
    "v true": GOOD_JSON.replace('"v":1', '"v":true'),
    "wrong tag": GOOD_JSON.replace("no1d-offer-card", "no1d-offer-card2"),
    "expiration string": GOOD_JSON.replace(/"expiration":\d+/, `"expiration":"${NOW + 3600}"`),
    "expiration float": GOOD_JSON.replace(/"expiration":\d+/, `"expiration":${NOW + 3600}.0`),
    "expiration exponent": GOOD_JSON.replace(/"expiration":\d+/, '"expiration":1.8000036e9'),
    "expiration leading zero": GOOD_JSON.replace(/"expiration":\d+/, `"expiration":0${NOW + 3600}`),
    "expiration negative zero": GOOD_JSON.replace(/"expiration":\d+/, '"expiration":-0'),
    "not an object": "[1,2,3]",
    "a string": '"hello"',
    "a number": "5",
    "null": "null",
    "empty object": "{}",
    "truncated": GOOD_JSON.slice(0, -1),
    "trailing garbage": `${GOOD_JSON}x`,
    "two objects": `${GOOD_JSON}${GOOD_JSON}`,
    "comment": `${GOOD_JSON}//x`,
    "single quotes": GOOD_JSON.replace(/"/g, "'"),
    "nested": GOOD_JSON.replace('"asset":"ETH"', '"asset":{"x":"ETH"}'),
    "array value": GOOD_JSON.replace('"asset":"ETH"', '"asset":["ETH"]'),
  };
  for (const [name, text] of Object.entries(cases)) {
    const r = parse(b64(text));
    assert.equal(r.ok, false, name);
    assert.equal(typeof r.code, "string", name);
  }
  assert.equal(code(parse(b64(cases["duplicate key (last wins)"]))), "not-canonical");
  assert.equal(code(parse(b64(cases["other key order"]))), "not-canonical");
  assert.equal(code(parse(b64(cases["escaped key"]))), "not-canonical"); // the escape decodes to a real key; only the bytes differ
  assert.equal(code(parse(b64(cases["extra field"]))), "unknown-field");
  assert.equal(code(parse(b64(cases["v 2"]))), "unsupported-version");
  assert.equal(code(parse(b64(cases["id null"]))), "not-canonical");
  assert.equal(parse(b64(GOOD_JSON)).ok, true, "the untouched canonical JSON reads");
  // each field missing in turn
  for (const key of ["v", "t", "side", "chain", "network", "asset", "noid_micro", "quote_units", "expiration", "d"]) {
    const o = JSON.parse(GOOD_JSON);
    delete o[key];
    const r = parse(b64(JSON.stringify(o)));
    assert.equal(r.code, "missing-field", key);
    assert.equal(r.field, key);
  }
  // the control and non-ASCII bytes inside the JSON are refused before it is parsed
  for (const raw of [GOOD_JSON.replace("ETH", "E\u0000H"), GOOD_JSON.replace("ETH", "E\nH"), GOOD_JSON.replace("ETH", "E\u00e9H"), GOOD_JSON.replace("ETH", "E\u007fH")]) assert.equal(code(parse(Buffer.from(raw, "latin1").toString("base64url"))), "bad-encoding");
  assert.equal(code(parse(Buffer.from(GOOD_JSON.replace("ETH", "E\u20acH"), "utf8").toString("base64url"))), "bad-encoding");
});

// ------------------------------------------------------------------ prototype pollution
test("prototype pollution: __proto__, constructor and prototype keys are refused by name, nothing is polluted, and the offer read has no such key", () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  const withKey = (key, value) => GOOD_JSON.replace(/^{/, `{${JSON.stringify(key)}:${value},`);
  const payloads = [
    withKey("__proto__", '{"polluted":true}'),
    withKey("__proto__", '{"side":"buy-noid"}'),
    withKey("constructor", '{"prototype":{"polluted":true}}'),
    withKey("prototype", '{"polluted":true}'),
    GOOD_JSON.replace(/}$/, ',"__proto__":{"polluted":true}}'),
    GOOD_JSON.replace(/}$/, ',"constructor":"x"}'),
    GOOD_JSON.replace(/}$/, ',"prototype":null}'),
    '{"__proto__":{"polluted":true}}',
    '{"constructor":{"prototype":{"polluted":true}}}',
    GOOD_JSON.replace('"asset":"ETH"', '"asset":{"__proto__":{"polluted":true}}'),
    GOOD_JSON.replace('"side"', '"__proto__"'),
  ];
  for (const text of payloads) {
    const r = parse(b64(text));
    assert.equal(r.ok, false, text.slice(0, 50));
  }
  assert.equal(code(parse(b64(payloads[0]))), "forbidden-key");
  assert.equal(code(parse(b64(payloads[2]))), "forbidden-key");
  assert.equal(code(parse(b64(payloads[3]))), "forbidden-key");
  assert.equal(code(parse(b64(payloads[4]))), "forbidden-key");
  assert.equal(code(parse(b64(payloads[7]))), "forbidden-key");
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
  // the writer: a hostile input object cannot poison the card or the global object
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"side":"sell-noid","chain":"eth","network":"sepolia","asset":"ETH","noid_micro":"10000000","quote_units":"5000000000000000","expiration":1800003600,"d":"' + D + '"}');
  assert.equal(fmt(hostile).ok, true);
  assert.equal({}.polluted, undefined);
  assert.equal(code(fmt(Object.create({ side: "sell-noid" }))), "bad-input");
  assert.equal(code(fmt(new (class Offer { constructor() { Object.assign(this, BASE); } })())), "bad-input");
  assert.equal(code(fmt([BASE])), "bad-input");
  assert.equal(code(fmt(null)), "bad-input");
  assert.equal(code(fmt("card")), "bad-input");
  // what is read is an ordinary frozen object with exactly the nine fields and no extra key
  const r = parse(GOOD.text);
  assert.deepEqual(Object.keys(r.offer), ["side", "chain", "network", "asset", "noid_micro", "quote_units", "expiration", "d", "id"]);
  assert.equal(Object.getPrototypeOf(r.offer), Object.prototype);
  assert.equal(Object.isFrozen(r.offer), true);
  assert.equal(Object.hasOwn(r.offer, "__proto__"), false);
  assert.equal(fmt(Object.assign(Object.create(null), BASE)).ok, true, "a null-prototype record is a plain record");
});

// ------------------------------------------------------------------ never throws, never echoes
test("nothing throws and no refusal repeats the input: odd inputs, hostile getters, throwing clocks", () => {
  const SENTINEL = "ZZ-SENTINEL-1f9a";
  const inputs = [undefined, null, 0, 1, NaN, true, {}, [], [SENTINEL], () => 1, Symbol("s"), 10n, new Date(), new Map(), { toString() { throw new Error(SENTINEL); } }, { toString: () => SENTINEL }, `${SENTINEL}`, `${LINK}${SENTINEL}`, `#${SENTINEL}`, `${SENTINEL}://x`, b64(SENTINEL), b64(`{"side":"${SENTINEL}"}`), b64(JSON.stringify({ ...JSON.parse(GOOD_JSON), asset: SENTINEL })), b64(JSON.stringify({ ...JSON.parse(GOOD_JSON), [SENTINEL]: 1 }))];
  for (const input of inputs) {
    let r;
    assert.doesNotThrow(() => {
      r = C.parseOfferCard(input, { now: NOW });
    });
    assert.equal(r.ok, false);
    assert.ok(Object.values(C.REASONS).includes(r.reason));
    assert.ok(!JSON.stringify(r).includes(SENTINEL), "a refusal does not echo the input");
    let f;
    assert.doesNotThrow(() => {
      f = C.formatOfferCard(input, { now: NOW });
    });
    assert.equal(f.ok, false);
    assert.ok(!JSON.stringify(f).includes(SENTINEL));
  }
  // a line of prose that is not a term is decoration: the card reads, and the prose is nowhere in the result
  const decorated = parse(`${SENTINEL}: hello\n${GOOD.text}`);
  assert.equal(decorated.ok, true);
  assert.ok(!JSON.stringify(decorated).includes(SENTINEL));
  const trap = { get side() { throw new Error(SENTINEL); } };
  assert.equal(code(C.formatOfferCard(trap, { now: NOW })), "internal-error");
  assert.equal(code(C.parseOfferCard(GOOD.text, { now() { throw new Error(SENTINEL); } })), "internal-error");
  assert.equal(code(C.parseOfferCard(GOOD.text, { get now() { throw new Error(SENTINEL); } })), "internal-error");
  // each field is read once: a getter that changes its answer cannot split the check from the use
  let n = 0;
  const flip = { ...BASE, get noid_micro() { return n++ === 0 ? "10000000" : "-1"; } };
  const f = C.formatOfferCard(flip, { now: NOW });
  assert.equal(f.ok, true);
  assert.equal(n, 1);
  assert.equal(parse(f.text).offer.noid_micro, "10000000");
  // every code has a sentence, and there is a code for each refusal the module makes
  for (const [k, v] of Object.entries(C.REASONS)) assert.ok(typeof v === "string" && v.length > 10 && !/[\u0000-\u001f]/.test(v), k);
});

// ------------------------------------------------------------------ the read-only review
function walk(value, visit, seen = new Set()) {
  visit(value);
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const k of Reflect.ownKeys(value)) walk(value[k], visit, seen);
  }
}

test("the review is frozen data: no function, no getter, no handle on the offer, nothing to act on; and the preview is the review alone", () => {
  const r = parse(GOOD.text);
  assert.equal(r.ok, true);
  walk(r.review, (v) => {
    assert.notEqual(typeof v, "function");
    assert.notEqual(typeof v, "symbol");
    if (v !== null && typeof v === "object") assert.equal(Object.isFrozen(v), true);
  });
  for (const k of Reflect.ownKeys(r.review)) assert.equal(typeof Object.getOwnPropertyDescriptor(r.review, k).get, "undefined");
  assert.equal(r.review.readOnly, true);
  assert.equal(r.review.verified, false);
  assert.deepEqual(Object.keys(r.review), ["readOnly", "verified", "title", "summary", "lines", "warnings", "notice", "expiresInS", "testnet"]);
  assert.equal(r.review.summary, "Sell 10 NOID for 0.005 ETH on Ethereum Sepolia (testnet)");
  assert.match(r.review.warnings[0], /not signed/);
  assert.match(r.review.notice, /Nothing was started, signed, locked or sent/);
  assert.equal(r.review.expiresInS, 3600);
  assert.throws(() => {
    r.review.verified = true;
  }, TypeError);
  assert.throws(() => r.review.lines.push({ k: "x", v: "y" }), TypeError);
  assert.throws(() => {
    r.offer.noid_micro = "1";
  }, TypeError);
  const p = C.previewOfferCard(GOOD.text, { now: NOW });
  assert.deepEqual(Object.keys(p), ["ok", "review", "source"]);
  assert.deepEqual(p.review, r.review);
  assert.equal(p.source, "card");
  assert.equal(C.previewOfferCard(GOOD.url, { now: NOW }).source, "url");
  assert.equal(C.previewOfferCard(`#${GOOD.payload}`, { now: NOW }).source, "fragment");
  assert.equal(C.previewOfferCard(GOOD.payload, { now: NOW }).source, "payload");
  assert.equal(code(C.previewOfferCard("nope", { now: NOW })), "bad-encoding");
  const soon = parse(fmt(offer({ expiration: NOW + 120 })).text);
  assert.match(soon.review.warnings.join("\n"), /under 5 minutes/);
  assert.ok(!parse(GOOD.text).review.warnings.join("\n").includes("under 5 minutes"));
});

// ------------------------------------------------------------------ the module itself
test("the module is hermetic: no require, network, file, DOM, HTML sink, Buffer, crypto, process, storage, eval or float parse in its source", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "offercard.js"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const banned = [/\brequire\b/, /\bimport\b/, /\bfetch\b/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /sendBeacon/, /\bnavigator\b/, /\bdocument\b/, /\bwindow\b/, /\blocation\b/, /\binnerHTML\b/, /\bouterHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /\bnew\s+Function\b/, /\bBuffer\b/, /\bcrypto\b/, /\bprocess\b/, /\blocalStorage\b/, /\bsessionStorage\b/, /\bindexedDB\b/, /\bparseFloat\b/, /Math\.random/, /\bsetTimeout\b/, /\bsetInterval\b/, /\bchild_process\b/, /\bnode:/, /\bfs\b/, /https?:\/\/(?!no1dswap\.github\.io\/offer\.html#)/];
  for (const re of banned) assert.ok(!re.test(code), `source matches ${re}`);
  // the one outside link, and only as the prefix of the card's own link
  assert.deepEqual([...code.matchAll(/https?:\/\/[^"'`\s)]+/g)].map((m) => m[0]), ["https://no1dswap.github.io/offer.html#"]);
  assert.ok(!/no1d:/i.test(src));
});

test("the module loads and works in a bare context with no require, Buffer, process, fetch or DOM (the way the page loads it), and sets only window.NoidOfferCard", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "offercard.js"), "utf8");
  const sandbox = {};
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "offercard.js" });
  assert.deepEqual(Object.keys(sandbox).sort(), ["NoidOfferCard", "self"]);
  for (const g of ["require", "module", "Buffer", "process", "fetch", "document", "window", "XMLHttpRequest", "WebSocket", "TextEncoder"]) assert.equal(typeof sandbox[g], "undefined", g);
  const P = sandbox.NoidOfferCard;
  const f = P.formatOfferCard(offer({ id: H }), { now: NOW });
  assert.equal(f.ok, true);
  assert.equal(f.text, GOOD.text);
  assert.equal(f.payload, GOOD.payload);
  const r = P.parseOfferCard(f.text, { now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.review.summary, "Sell 10 NOID for 0.005 ETH on Ethereum Sepolia (testnet)");
  assert.equal(P.previewOfferCard("garbage!", { now: NOW }).ok, false);
  assert.equal(Object.isFrozen(P), true);
  assert.deepEqual(Object.keys(P).sort(), Object.keys(C).sort());
});

test("L3 regression: textMatches normalizes multi-space labels, rejects non-ASCII space separators, and refuses forged Offer hash when payload omits id", () => {
  // 1) Doubled spaces inside label must still be matched and refused on value mismatch
  assert.equal(code(parse(GOOD.text.replace("NOID amount: 10 NOID", "NOID  amount: 9999 NOID"))), "text-mismatch");
  assert.equal(code(parse(GOOD.text.replace("Quote amount: 0.005 ETH", "Quote   amount: 0.999 ETH"))), "text-mismatch");
  assert.equal(code(parse(GOOD.text.replace("Offer ID:", "Offer  ID:").replace(D, "f".repeat(32)))), "text-mismatch");
  assert.equal(code(parse(GOOD.text.replace("Offer hash:", "Offer  hash:").replace(H, "e".repeat(64)))), "text-mismatch");

  // 2) Non-ASCII Unicode space separators (Zs except U+0020) are rejected with control-chars anywhere in card text
  for (const sp of ["\u00a0", "\u1680", "\u2000", "\u2002", "\u200a", "\u202f", "\u205f", "\u3000"]) {
    assert.equal(code(parse(GOOD.text.replace("NOID amount:", `NOID${sp}amount:`))), "control-chars", JSON.stringify(sp));
    assert.equal(code(parse(`${sp}${GOOD.text}`)), "control-chars", JSON.stringify(sp));
  }

  // 3) Forged "Offer hash:" line when payload has no id must be refused as text-mismatch
  const noIdCard = fmt(offer({ id: null }));
  assert.equal(noIdCard.ok, true);
  assert.ok(!noIdCard.text.includes("Offer hash:"));
  assert.equal(parse(noIdCard.text).ok, true);
  assert.equal(code(parse(`${noIdCard.text}\nOffer hash: ${"a".repeat(64)}`)), "text-mismatch");
  assert.equal(code(parse(`${noIdCard.text}\nOffer  hash: ${"a".repeat(64)}`)), "text-mismatch");
});
