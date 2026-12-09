"use strict";
/**
 * Shareable offer cards: a plain-text card for Telegram, Discord or X, and the link it carries.
 *
 * `formatOfferCard(offer)` turns one offer of the board (the field names of the board's own order record) into
 *   - a plain ASCII card (side, asset, amounts, rate, network, expiry, offer id and hash), and
 *   - a link `https://no1dswap.github.io/offer.html#<base64url>`. The offer rides in the fragment, which a browser never sends to a
 *     server, so the offer data never reaches a server log.
 * `parseOfferCard(input)` reads back the whole pasted card, the link, the fragment (`#...`) or the bare payload, and refuses anything
 * that is not exactly what `formatOfferCard` writes. `previewOfferCard(input)` is the same read, handed on as a frozen read-only review.
 *
 * What a card is not. It is unsigned text: anyone can write one, so it proves nothing about the offer. It carries the public terms only
 * (no invitation code, no address, no note, no key, no secret), and reading one starts nothing, signs nothing and locks nothing: the
 * result is data to look at, with no function in it. The link is only ever the exact https link above. No other scheme or origin is
 * written, accepted or registered here: the private scheme of the desktop program's own windows is not touched by this module.
 *
 * Pure: no network, no file, no DOM, no HTML, no `require`, no Buffer, no crypto, no environment. The only outside value is the clock,
 * and `opts.now` (unix seconds, or a function returning them) replaces it. Nothing throws on untrusted input: every refusal is
 * `{ ok: false, code, reason }` with a fixed sentence that never repeats the input. Loaded by node (`require`) and by the page
 * (`window.NoidOfferCard`).
 *
 * Strictness of the read, in the order it is applied:
 *   1. a string of at most 4096 UTF-8 bytes, with no control, format, bidi, private-use, surrogate or line-separator character
 *      (only LF and CRLF line ends are allowed), and no other link than the one offer link;
 *   2. exactly one payload, found as the bare payload, `#payload`, the exact link, or the one link inside the card text;
 *   3. strict base64url (no padding, no other alphabet, no stray bits), at most 512 decoded bytes, printable ASCII only;
 *   4. strict JSON of exactly the known fields: no unknown, missing or repeated field, no prototype key, amounts as digit strings;
 *   5. the payload must equal the canonical form of what it says, byte for byte (this also refuses duplicate keys, other key orders,
 *      whitespace, escapes and numbers such as 1e9);
 *   6. the board's own lists and limits: allowlisted chain, network and asset, a network that is enabled, amounts inside the
 *      network's floors and caps, an expiry that has not passed and is at most 24 h (plus the board's clock skew) away;
 *   7. when asked (`opts.expect`), the chain and network of the app must be the card's;
 *   8. when the card text is pasted, every line that carries a term (Side, Asset, ...) must say what the payload says.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NoidOfferCard = factory();
})(typeof self !== "undefined" ? self : this, function () {
  // ------------------------------------------------------------------ constants
  const OFFER_URL_PREFIX = "https://no1dswap.github.io/offer.html#";
  const CARD_TAG = "no1d-offer-card";
  const CARD_VERSION = 1;
  const CARD_TITLE = "No1d Swap offer card";
  const CARD_FOOTNOTE = "Unsigned card: it proves nothing and moves no funds. Check the offer in the No1d Swap app.";
  const MAX_INPUT_BYTES = 4096;
  const MAX_PAYLOAD_BYTES = 512;
  const MAX_PAYLOAD_B64 = Math.ceil((MAX_PAYLOAD_BYTES * 4) / 3);
  const MAX_EXPIRY_S = 24 * 3600; // the board's own maximum
  const CLOCK_SKEW_S = 300; // the board's own tolerance
  const SOON_S = 300;
  const MAX_EXPIRATION = 9_999_999_999;
  const NOID_DECIMALS = 6;
  const NOID_MIN_MICRO = 10_000n;

  const SIDES = Object.freeze(["buy-noid", "sell-noid"]);
  const SIDE_LABEL = Object.freeze({ "buy-noid": "Buy NOID", "sell-noid": "Sell NOID" });
  const SIDE_VERB = Object.freeze({ "buy-noid": "Buy", "sell-noid": "Sell" });

  const HEX32_RE = /^[0-9a-f]{32}$/;
  const HEX64_RE = /^[0-9a-f]{64}$/;
  const AMOUNT_RE = /^[1-9][0-9]{0,29}$/;
  const EXPIRATION_RE = /^[1-9][0-9]{0,9}$/;
  const CHAIN_RE = /^[a-z]{3,10}$/;
  const NETWORK_RE = /^[a-z]{1,10}$/;
  const ASSET_RE = /^[A-Z]{2,5}$/;
  const B64URL_RE = /^[A-Za-z0-9_-]+$/;
  const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // control, format (bidi, zero width), line and paragraph separators, non-ASCII space separators (Zs except U+0020), lone surrogates, private use; LF and CRLF are taken out first
  const UNSAFE_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u;
  const FORBIDDEN_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);
  const REQUIRED_KEYS = Object.freeze(["v", "t", "side", "chain", "network", "asset", "noid_micro", "quote_units", "expiration", "d"]);
  const OPTIONAL_KEYS = Object.freeze(["id"]);

  // ------------------------------------------------------------------ the board's lists and limits
  // Exact 1-to-1 copy of v0.6.1 lib/orderbook.js CHAIN_SPECS (all 8 chains, 18 networks, assets, decimals, floors and caps); a test holds the two equal.
  function nullMap(entries) {
    return Object.freeze(Object.assign(Object.create(null), entries));
  }
  function networkRow(chain, network, label, enabled, noidMax, assets) {
    const byAsset = Object.create(null);
    for (const [asset, decimals, min, max] of assets) byAsset[asset] = Object.freeze({ asset, decimals, min, max });
    return [`${chain}/${network}`, Object.freeze({ chain, network, label, enabled, testnet: network !== "mainnet", noidMin: NOID_MIN_MICRO, noidMax, assets: Object.freeze(byAsset) })];
  }
  const NETWORKS = nullMap(
    Object.fromEntries([
      networkRow("eth", "mainnet", "Ethereum Mainnet", true, 20_000_000_000n, [
        ["ETH", 18, 1n, 1_000_000_000_000_000_000n],
        ["USDT", 6, 1n, 2_500_000_000n],
        ["USDC", 6, 1n, 2_500_000_000n],
      ]),
      networkRow("eth", "sepolia", "Ethereum Sepolia (testnet)", true, 20_000_000n, [
        ["ETH", 18, 1n, 10_000_000_000_000_000n],
        ["USDT", 6, 1n, 25_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("base", "mainnet", "Base Mainnet", true, 20_000_000_000n, [
        ["ETH", 18, 1n, 1_000_000_000_000_000_000n],
        ["USDC", 6, 1n, 2_500_000_000n],
      ]),
      networkRow("base", "sepolia", "Base Sepolia (testnet)", true, 20_000_000n, [
        ["ETH", 18, 1n, 10_000_000_000_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("optimism", "mainnet", "Optimism Mainnet", true, 20_000_000_000n, [
        ["ETH", 18, 1n, 1_000_000_000_000_000_000n],
        ["USDC", 6, 1n, 2_500_000_000n],
        ["USDT", 6, 1n, 2_500_000_000n],
      ]),
      networkRow("optimism", "sepolia", "Optimism Sepolia (testnet)", true, 20_000_000n, [
        ["ETH", 18, 1n, 10_000_000_000_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("arbitrum", "mainnet", "Arbitrum One", true, 20_000_000_000n, [
        ["ETH", 18, 1n, 1_000_000_000_000_000_000n],
        ["USDC", 6, 1n, 2_500_000_000n],
        ["USDT", 6, 1n, 2_500_000_000n],
      ]),
      networkRow("arbitrum", "sepolia", "Arbitrum Sepolia (testnet)", true, 20_000_000n, [
        ["ETH", 18, 1n, 10_000_000_000_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("polygon", "mainnet", "Polygon PoS", true, 20_000_000_000n, [
        ["POL", 18, 1n, 5_000_000_000_000_000_000_000n],
        ["USDC", 6, 1n, 2_500_000_000n],
        ["USDT", 6, 1n, 2_500_000_000n],
      ]),
      networkRow("polygon", "amoy", "Polygon Amoy (testnet)", true, 20_000_000n, [
        ["POL", 18, 1n, 50_000_000_000_000_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("bsc", "mainnet", "BNB Smart Chain", true, 20_000_000_000n, [
        ["BNB", 18, 1n, 5_000_000_000_000_000_000n],
        ["USDT", 18, 1n, 2_500n * 10n ** 18n],
        ["USDC", 18, 1n, 2_500n * 10n ** 18n],
      ]),
      networkRow("bsc", "testnet", "BSC Testnet", true, 20_000_000n, [
        ["BNB", 18, 1n, 50_000_000_000_000_000n],
      ]),
      networkRow("sol", "mainnet", "Solana Mainnet", true, 500_000_000n, [
        ["SOL", 9, 890_880n, 25_000_000_000n],
        ["USDT", 6, 1n, 2_500_000_000n],
        ["USDC", 6, 1n, 2_500_000_000n],
      ]),
      networkRow("sol", "devnet", "Solana Devnet (testnet)", true, 20_000_000n, [
        ["SOL", 9, 890_880n, 500_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("sol", "localnet", "Solana Localnet (rehearsal)", true, 20_000_000n, [
        ["SOL", 9, 890_880n, 500_000_000n],
        ["USDC", 6, 1n, 25_000_000n],
      ]),
      networkRow("btc", "mainnet", "Bitcoin Mainnet", true, 500_000_000n, [["BTC", 8, 10_000n, 25_000_000n]]),
      networkRow("btc", "signet", "Bitcoin Signet (testnet)", true, 20_000_000n, [["BTC", 8, 5_000n, 2_000_000n]]),
      networkRow("btc", "regtest", "Bitcoin Regtest (rehearsal)", true, 20_000_000n, [["BTC", 8, 5_000n, 50_000_000n]]),
    ]),
  );

  // ------------------------------------------------------------------ refusals: fixed sentences, never the input
  const REASONS = nullMap({
    "bad-input": "The offer card must be text.",
    "bad-options": "The options of the read are not valid.",
    "empty": "Nothing was pasted.",
    "too-large": "The pasted text is too large to be an offer card.",
    "control-chars": "The text holds a control, hidden or direction character. Paste the plain card only.",
    "unsupported-url": "Only the one No1d Swap offer link is accepted, and no other link.",
    "not-found": "No offer was found in the text.",
    "multiple-payloads": "The text holds more than one offer. Paste one card.",
    "bad-url": "The offer link is not exactly the one the card writes.",
    "bad-encoding": "The offer data is not valid base64url.",
    "payload-too-large": "The offer data is too large.",
    "bad-json": "The offer data is not valid.",
    "forbidden-key": "The offer data holds a forbidden field.",
    "unknown-field": "The offer data holds a field that is not part of an offer.",
    "missing-field": "The offer data lacks a field of an offer.",
    "unsupported-version": "This offer card has a version that is not supported.",
    "bad-field": "A field of the offer is not valid.",
    "not-canonical": "The offer data is not in the exact form the card writes.",
    "unsupported-network": "This chain and network are not on the list of the board.",
    "network-disabled": "This network is not enabled yet.",
    "unsupported-asset": "This asset is not on the list of the board for this network.",
    "amount-out-of-range": "An amount is outside the limits of the board for this network.",
    "expired": "This offer has expired.",
    "expiry-too-far": "The expiry of this offer is further away than the board allows.",
    "network-mismatch": "This offer is for another network than the one of the app.",
    "text-mismatch": "The text of the card does not say what the offer inside it says.",
    "internal-error": "The offer card could not be read.",
  });
  function fail(code, field) {
    const out = { ok: false, code, reason: REASONS[code] };
    if (field !== undefined) out.field = field;
    return Object.freeze(out);
  }

  // ------------------------------------------------------------------ small exact helpers (BigInt only: no float on an amount)
  // a plain record of any realm: a prototype that is itself a root (Object.prototype, here or in another frame) or none; no array, class instance, Map or Date
  function isObj(o) {
    if (o === null || typeof o !== "object" || Array.isArray(o)) return false;
    const proto = Object.getPrototypeOf(o);
    return proto === null || Object.getPrototypeOf(proto) === null;
  }

  /** Base units as an exact trimmed decimal string. */
  function formatUnits(units, decimals) {
    const scale = 10n ** BigInt(decimals);
    const whole = units / scale;
    const frac = (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  }

  /** The price of one whole NOID in whole quote units, rounded half up at max(decimals, 8) places: the board's own figure (orderbook.formatPricePerNoid). */
  function ratePerNoid(quote, noidMicro, decimals) {
    const places = Math.max(decimals, 8);
    const num = quote * 10n ** BigInt(NOID_DECIMALS) * 10n ** BigInt(places);
    const den = noidMicro * 10n ** BigInt(decimals);
    const scaled = (num * 2n + den) / (den * 2n);
    return scaled === 0n ? `less than ${formatUnits(1n, places)}` : formatUnits(scaled, places);
  }

  /** "2027-01-15 08:00:00 UTC" from unix seconds (1 .. 9999999999). */
  function utcText(seconds) {
    return `${new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
  }

  /** Printable ASCII to base64url, no padding. */
  function encodeAscii(str) {
    let out = "";
    for (let i = 0; i < str.length; i += 3) {
      const a = str.charCodeAt(i);
      const hasB = i + 1 < str.length;
      const hasC = i + 2 < str.length;
      const n = (a << 16) | ((hasB ? str.charCodeAt(i + 1) : 0) << 8) | (hasC ? str.charCodeAt(i + 2) : 0);
      out += B64URL_ALPHABET[(n >> 18) & 63] + B64URL_ALPHABET[(n >> 12) & 63];
      if (hasB) out += B64URL_ALPHABET[(n >> 6) & 63];
      if (hasC) out += B64URL_ALPHABET[n & 63];
    }
    return out;
  }

  /** Strict base64url to printable ASCII, else null: only the alphabet, no padding, a length that can be real, no stray bits, and bytes 0x20..0x7e only. */
  function decodeAscii(text) {
    if (typeof text !== "string" || text.length === 0 || text.length % 4 === 1 || !B64URL_RE.test(text)) return null;
    let out = "";
    for (let i = 0; i < text.length; i += 4) {
      const chunk = text.slice(i, i + 4);
      let n = 0;
      for (let k = 0; k < 4; k++) n = (n << 6) | (k < chunk.length ? B64URL_ALPHABET.indexOf(chunk[k]) : 0);
      const bytes = [(n >> 16) & 255, (n >> 8) & 255, n & 255].slice(0, chunk.length - 1);
      for (const b of bytes) {
        if (b < 0x20 || b > 0x7e) return null;
        out += String.fromCharCode(b);
      }
    }
    return encodeAscii(out) === text ? out : null;
  }

  function utf8Length(str) {
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }

  /** Trim spaces and line feeds from both ends, in one pass each way (no backtracking on a long run of spaces). */
  function trimSpaceLf(str) {
    let a = 0;
    let b = str.length;
    while (a < b && (str[a] === " " || str[a] === "\n")) a++;
    while (b > a && (str[b - 1] === " " || str[b - 1] === "\n")) b--;
    return str.slice(a, b);
  }

  function deepFreeze(value) {
    if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const k of Object.keys(value)) deepFreeze(value[k]);
    }
    return value;
  }

  function resolveNow(opts) {
    let v = opts && opts.now !== undefined ? opts.now : undefined;
    if (typeof v === "function") v = v();
    if (v === undefined) return Math.floor(Date.now() / 1000);
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EXPIRATION ? v : null;
  }

  function resolveExpect(opts) {
    const e = opts && opts.expect !== undefined ? opts.expect : undefined;
    if (e === undefined) return { ok: true, expect: null };
    if (!isObj(e)) return { ok: false };
    const chain = e.chain;
    const network = e.network;
    if (chain !== undefined && !(typeof chain === "string" && CHAIN_RE.test(chain))) return { ok: false };
    if (network !== undefined && !(typeof network === "string" && NETWORK_RE.test(network))) return { ok: false };
    if (chain === undefined && network === undefined) return { ok: false };
    return { ok: true, expect: { chain, network } };
  }

  // ------------------------------------------------------------------ the terms: one validator for both directions
  /**
   * `c`: { side, chain, network, asset, noid_micro, quote_units, expiration, d, id } with the field values already strings, except `expiration` (a number) and `id` (a string or null).
   * @returns {{ok:true, terms:object, net:object, assetSpec:object, noid:bigint, quote:bigint} | {ok:false, code:string, field?:string}}
   */
  function checkTerms(c, now, expect) {
    if (typeof c.side !== "string" || !SIDES.includes(c.side)) return fail("bad-field", "side");
    if (typeof c.chain !== "string" || !CHAIN_RE.test(c.chain)) return fail("bad-field", "chain");
    if (typeof c.network !== "string" || !NETWORK_RE.test(c.network)) return fail("bad-field", "network");
    if (typeof c.asset !== "string" || !ASSET_RE.test(c.asset)) return fail("bad-field", "asset");
    if (typeof c.noid_micro !== "string" || !AMOUNT_RE.test(c.noid_micro)) return fail("bad-field", "noid_micro");
    if (typeof c.quote_units !== "string" || !AMOUNT_RE.test(c.quote_units)) return fail("bad-field", "quote_units");
    if (!(typeof c.expiration === "number" && Number.isSafeInteger(c.expiration) && c.expiration >= 1 && c.expiration <= MAX_EXPIRATION)) return fail("bad-field", "expiration");
    if (typeof c.d !== "string" || !HEX32_RE.test(c.d)) return fail("bad-field", "d");
    if (c.id !== null && !(typeof c.id === "string" && HEX64_RE.test(c.id))) return fail("bad-field", "id");

    const net = NETWORKS[`${c.chain}/${c.network}`];
    if (!net) return fail("unsupported-network");
    if (expect && ((expect.chain !== undefined && expect.chain !== c.chain) || (expect.network !== undefined && expect.network !== c.network))) return fail("network-mismatch");
    if (!net.enabled) return fail("network-disabled");
    const assetSpec = net.assets[c.asset];
    if (!assetSpec) return fail("unsupported-asset");
    const noid = BigInt(c.noid_micro);
    const quote = BigInt(c.quote_units);
    if (noid < net.noidMin || noid > net.noidMax || quote < assetSpec.min || quote > assetSpec.max) return fail("amount-out-of-range");
    if (c.expiration <= now) return fail("expired");
    if (c.expiration > now + MAX_EXPIRY_S + CLOCK_SKEW_S) return fail("expiry-too-far");
    const terms = Object.freeze({ side: c.side, chain: c.chain, network: c.network, asset: c.asset, noid_micro: c.noid_micro, quote_units: c.quote_units, expiration: c.expiration, d: c.d, id: c.id });
    return { ok: true, terms, net, assetSpec, noid, quote };
  }

  /** What the card says, line by line: shared by the writer, the reader's text check and the review, so they cannot drift apart. */
  function termLines(v) {
    const { terms: t, net, assetSpec, noid, quote } = v;
    const lines = [
      ["Side", SIDE_LABEL[t.side]],
      ["Asset", t.asset],
      ["NOID amount", `${formatUnits(noid, NOID_DECIMALS)} NOID`],
      ["Quote amount", `${formatUnits(quote, assetSpec.decimals)} ${t.asset}`],
      ["Rate", `${ratePerNoid(quote, noid, assetSpec.decimals)} ${t.asset} per NOID`],
      ["Network", net.label],
      ["Expires", utcText(t.expiration)],
      ["Offer ID", t.d],
    ];
    if (t.id) lines.push(["Offer hash", t.id]);
    return lines;
  }

  function canonicalJson(t) {
    return `{"v":${CARD_VERSION},"t":"${CARD_TAG}","side":"${t.side}","chain":"${t.chain}","network":"${t.network}","asset":"${t.asset}","noid_micro":"${t.noid_micro}","quote_units":"${t.quote_units}","expiration":${t.expiration},"d":"${t.d}"${t.id ? `,"id":"${t.id}"` : ""}}`;
  }

  // ------------------------------------------------------------------ writing a card
  function amountText(v) {
    if (typeof v === "bigint") return v > 0n ? v.toString() : null;
    if (typeof v === "number") return Number.isSafeInteger(v) && v > 0 ? String(v) : null;
    return typeof v === "string" ? v : null;
  }
  function expirationValue(v) {
    if (typeof v === "number") return v;
    if (typeof v === "string" && EXPIRATION_RE.test(v)) return Number(v);
    return null;
  }

  /**
   * The card of one offer. `offer` is the board's order record or its view (`toOrderDto`): side, chain, network, asset, noid_micro, quote_units
   * (digit strings, BigInt or safe integers), expiration (unix seconds), `d` (or `order_id`: the 32-hex offer id) and, optionally, `id` (the 64-hex event hash).
   * Every other field (invitation, addresses, note, keys) is never read, so none can reach a card.
   * @param {object} offer
   * @param {{now?:number|(()=>number)}} [opts]
   * @returns {{ok:true, text:string, url:string, payload:string} | {ok:false, code:string, reason:string, field?:string}}
   */
  function formatOfferCard(offer, opts) {
    try {
      if (!isObj(offer)) return fail("bad-input");
      const now = resolveNow(opts);
      if (now === null) return fail("bad-options");
      // each field is read once
      const side = offer.side;
      const chain = offer.chain;
      const network = offer.network;
      const asset = offer.asset;
      const noid = offer.noid_micro;
      const quote = offer.quote_units;
      const expiration = offer.expiration;
      const d = offer.d !== undefined ? offer.d : offer.order_id;
      const id = offer.id === undefined || offer.id === null || offer.id === "" ? null : offer.id; // the board's view writes "" for a missing hash
      const status = offer.status;
      if (status !== undefined && status !== "open") return fail("bad-field", "status");
      const v = checkTerms({ side, chain, network, asset, noid_micro: amountText(noid), quote_units: amountText(quote), expiration: expirationValue(expiration), d, id }, now, null);
      if (!v.ok) return v;
      const payload = encodeAscii(canonicalJson(v.terms));
      const url = OFFER_URL_PREFIX + payload;
      const text = [CARD_TITLE, ...termLines(v).map(([k, val]) => `${k}: ${val}`), CARD_FOOTNOTE, `Review: ${url}`].join("\n");
      return Object.freeze({ ok: true, text, url, payload });
    } catch {
      return fail("internal-error");
    }
  }

  // ------------------------------------------------------------------ reading a card
  /** The one payload of the input, and where it came from. */
  function extractPayload(raw) {
    if (raw.length > MAX_INPUT_BYTES || utf8Length(raw) > MAX_INPUT_BYTES) return fail("too-large");
    const text = raw.replace(/\r\n/g, "\n");
    if (UNSAFE_CHARS_RE.test(text.replace(/\n/g, ""))) return fail("control-chars");
    const trimmed = trimSpaceLf(text);
    if (trimmed === "") return fail("empty");
    if (B64URL_RE.test(trimmed)) return { ok: true, payload: trimmed, source: "payload", text: null };
    if (trimmed[0] === "#") {
      const frag = trimmed.slice(1);
      return B64URL_RE.test(frag) ? { ok: true, payload: frag, source: "fragment", text: null } : fail("bad-encoding");
    }
    const tokens = trimmed.split(/\s+/);
    const links = tokens.filter((tok) => tok.includes("://") || /^[A-Za-z][A-Za-z0-9+.-]*:\S/.test(tok));
    if (links.some((tok) => !tok.startsWith(OFFER_URL_PREFIX))) return fail("unsupported-url");
    if (links.length === 0) return fail("not-found");
    if (links.length > 1) return fail("multiple-payloads");
    const frag = links[0].slice(OFFER_URL_PREFIX.length);
    if (!B64URL_RE.test(frag)) return fail("bad-url");
    return tokens.length === 1 ? { ok: true, payload: frag, source: "url", text: null } : { ok: true, payload: frag, source: "card", text: trimmed };
  }

  /** The strict payload: exactly the known fields, in the canonical bytes. */
  function readPayload(payload, now, expect) {
    if (payload.length > MAX_PAYLOAD_B64) return fail("payload-too-large");
    const json = decodeAscii(payload);
    if (json === null) return fail("bad-encoding");
    if (json.length > MAX_PAYLOAD_BYTES) return fail("payload-too-large");
    let obj;
    try {
      obj = JSON.parse(json);
    } catch {
      return fail("bad-json");
    }
    if (!isObj(obj)) return fail("bad-json");
    const keys = Object.keys(obj);
    if (keys.some((k) => FORBIDDEN_KEYS.includes(k))) return fail("forbidden-key");
    if (keys.some((k) => !REQUIRED_KEYS.includes(k) && !OPTIONAL_KEYS.includes(k))) return fail("unknown-field");
    for (const k of REQUIRED_KEYS) if (!keys.includes(k)) return fail("missing-field", k);
    if (obj.v !== CARD_VERSION) return fail("unsupported-version");
    if (obj.t !== CARD_TAG) return fail("bad-field", "t");
    const v = checkTerms(
      { side: obj.side, chain: obj.chain, network: obj.network, asset: obj.asset, noid_micro: obj.noid_micro, quote_units: obj.quote_units, expiration: obj.expiration, d: obj.d, id: keys.includes("id") ? obj.id : null },
      now,
      expect,
    );
    if (!v.ok) return v;
    if (canonicalJson(v.terms) !== json) return fail("not-canonical");
    return v;
  }

  const norm = (s) => s.replace(/\s+/g, " ").trim();
  /** Every line of the pasted card that carries a term must say what the payload says. Other lines are decoration and are never shown. */
  function textMatches(text, v) {
    const expected = new Map(termLines(v).map(([k, val]) => [k.toLowerCase(), norm(val)]));
    for (const line of text.split("\n")) {
      const m = /^([A-Za-z][A-Za-z ]*?):\s*(.*)$/.exec(line.trim());
      if (!m) continue;
      const label = norm(m[1]).toLowerCase();
      if (!v.terms.id && label === "offer hash") return false;
      if (expected.has(label) && norm(m[2]) !== expected.get(label)) return false;
    }
    return true;
  }

  /**
   * Read a pasted card, link, fragment or bare payload.
   * @param {string} input
   * @param {{now?:number|(()=>number), expect?:{chain?:string, network?:string}}} [opts]
   * @returns {{ok:true, offer:object, source:"card"|"url"|"fragment"|"payload", payload:string, url:string, review:object} | {ok:false, code:string, reason:string, field?:string}}
   */
  function parseOfferCard(input, opts) {
    try {
      if (typeof input !== "string") return fail("bad-input");
      const now = resolveNow(opts);
      if (now === null) return fail("bad-options");
      const ex = resolveExpect(opts);
      if (!ex.ok) return fail("bad-options");
      const found = extractPayload(input);
      if (!found.ok) return found;
      const v = readPayload(found.payload, now, ex.expect);
      if (!v.ok) return v;
      if (found.text !== null && !textMatches(found.text, v)) return fail("text-mismatch");
      const payload = encodeAscii(canonicalJson(v.terms));
      return Object.freeze({ ok: true, offer: v.terms, source: found.source, payload, url: OFFER_URL_PREFIX + payload, review: buildReview(v, now) });
    } catch {
      return fail("internal-error");
    }
  }

  // ------------------------------------------------------------------ the read-only review
  /**
   * The frozen review of a card the app has read: plain strings and numbers only, no function, nothing to act on.
   * It says what the card says, that the card is unsigned, and what kind of network it is.
   */
  function buildReview(v, now) {
    const t = v.terms;
    const lines = termLines(v).map(([k, val]) => ({ k, v: val }));
    const warnings = ["This card is not signed: anyone can write one. Take an offer only from the board, where it is checked."];
    warnings.push(v.net.testnet ? "This offer is on a test network: no real funds." : "This offer is on a mainnet: real funds.");
    if (t.chain === "bsc" && (t.asset === "USDT" || t.asset === "USDC")) {
      warnings.push(`${t.asset} on BNB Smart Chain is a Binance-Peg bridged token custodied by Binance (not native Tether/Circle), carrying custodian, bridge, freeze, and depeg risk.`);
    }
    const expiresInS = t.expiration - now;
    if (expiresInS < SOON_S) warnings.push("This offer expires in under 5 minutes.");
    return deepFreeze({
      readOnly: true,
      verified: false,
      title: "Offer card (unverified, read-only)",
      summary: `${SIDE_VERB[t.side]} ${formatUnits(v.noid, NOID_DECIMALS)} NOID for ${formatUnits(v.quote, v.assetSpec.decimals)} ${t.asset} on ${v.net.label}`,
      lines,
      warnings,
      notice: "Nothing was started, signed, locked or sent. This is only what the card says.",
      expiresInS,
      testnet: v.net.testnet,
    });
  }

  /**
   * `parseOfferCard` handed on as the review only: the one thing a page needs to show a pasted card.
   * @returns {{ok:true, review:object, source:string} | {ok:false, code:string, reason:string, field?:string}}
   */
  function previewOfferCard(input, opts) {
    const r = parseOfferCard(input, opts);
    return r.ok ? Object.freeze({ ok: true, review: r.review, source: r.source }) : r;
  }

  return Object.freeze({
    formatOfferCard,
    parseOfferCard,
    previewOfferCard,
    OFFER_URL_PREFIX,
    CARD_VERSION,
    CARD_TAG,
    MAX_INPUT_BYTES,
    MAX_PAYLOAD_BYTES,
    MAX_EXPIRY_S,
    CLOCK_SKEW_S,
    NOID_DECIMALS,
    SIDES,
    REASONS,
    NETWORKS,
  });
});
