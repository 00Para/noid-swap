"use strict";
/*
 * Pure, zero-dependency Two-Sided Orderbook View Model & Maker Quotes Reader.
 *
 * Transforms `orderbook.snapshot(...)` outputs into JSON-safe, display-sanitized Console UI
 * DTOs (every numeric base-unit quantity serialized as a base-10 string; zero BigInt throws
 * under `JSON.stringify`; zero IEEE-754 float math for amounts, prices, or spreads).
 *
 * Also provides strict, fail-closed ingestion of `swap-cli maker --quotes-out` JSON files
 * (`O_NOFOLLOW` + `fstatSync` regular file <= 512 KiB, duplicate-key & prototype-pollution
 * token scan, exact base-10 integer parsing, and full `orderbook.js` chain/asset/floor/cap
 * validation).
 */

const fs = require("node:fs");
const ob = require("./orderbook");
/** The maker chains whose quotes may carry a gas reservation (swap-cli's EVM maker chains). */
const GAS_RESERVED_CHAINS = new Set(["eth", "base", "arbitrum"]);
const solInv = require("./sol-invitation");

const MAX_MAKER_QUOTES_BYTES = 512 * 1024;
const MAX_MAKER_QUOTES_COUNT = 256;
const MAX_MAKER_HALT_REASONS = 64;
const MAX_MAKER_WITHDRAW_IDS = 256;
const MAX_JSON_DEPTH = 8;

const NONNEG_INT_RE = /^(?:0|[1-9][0-9]{0,39})$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,29}$/;
const QUOTE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_U64 = (1n << 64n) - 1n;

const FORBIDDEN_PROTO_KEY_SET = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_SECRET_KEY_RE =
  /(?:^|[_-])(?:secret|seed|preimage|mnemonic|passphrase|password|keypair|privkey|wif|xprv|nsec)(?:$|[_-])|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|swap[_-]?key|btc[_-]?key|eth[_-]?key|sol[_-]?key|seed[_-]?hex|seedhex|revealed[_-]?secret/i;

const MAKER_DOC_KEYS = new Set([
  "version",
  "mode",
  "simulated",
  "generated_at",
  "halted",
  "halt_reasons",
  "quotes",
  "withdraw_quote_ids",
]);

const MAKER_QUOTE_REQUIRED_KEYS = new Set([
  "quote_id",
  "side",
  "chain",
  "network",
  "asset",
  "noid_micro",
  "quote_units",
  "tier_index",
  "tier_usd_cents",
  "eff_price_e8",
  "expires_at",
]);

const MAKER_QUOTE_KEYS = new Set([
  ...MAKER_QUOTE_REQUIRED_KEYS,
  "btc_pubkey",
  "btc_address",
  "gas_reserved_wei", // v0.8.0 P1-5: gas (wei) set aside for the swap, carried into the maker reservation
]);

const MAKER_MODES = new Set(["dry-run", "live"]);

const ASSET_NORMALIZE = Object.freeze(
  Object.assign(Object.create(null), {
    ETH: "ETH",
    eth: "ETH",
    POL: "POL",
    pol: "POL",
    BNB: "BNB",
    bnb: "BNB",
    USDT: "USDT",
    usdt: "USDT",
    USDC: "USDC",
    usdc: "USDC",
    SOL: "SOL",
    sol: "SOL",
    BTC: "BTC",
    btc: "BTC",
  }),
);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

// ------------------------------------------------------------------ Exact BigInt Display Formatting

/**
 * Format a non-negative integer base-unit quantity (`BigInt` or base-10 integer string)
 * into a human-readable decimal string using exact BigInt arithmetic (zero float math).
 *
 * When `maxFrac` is provided (`0 <= maxFrac < decimals`), rounds half-away-from-zero in BigInt
 * to at most `maxFrac` fractional digits. Trailing fractional zeros are stripped.
 *
 * @param {bigint | string} unitsBigInt
 * @param {number} decimals integer in 0..18
 * @param {number} [maxFrac] optional integer in 0..decimals
 * @returns {string}
 */
function formatAssetUnits(unitsBigInt, decimals, maxFrac) {
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new RangeError(`decimals must be an integer in 0..18, got ${String(decimals)}`);
  }
  let n;
  if (typeof unitsBigInt === "bigint") {
    n = unitsBigInt;
  } else if (typeof unitsBigInt === "string" && NONNEG_INT_RE.test(unitsBigInt)) {
    n = BigInt(unitsBigInt);
  } else {
    throw new TypeError("unitsBigInt must be a non-negative BigInt or base-10 integer string");
  }
  if (n < 0n) {
    throw new RangeError("unitsBigInt must be non-negative");
  }

  let effectiveDecimals = decimals;
  let value = n;
  if (maxFrac !== undefined && maxFrac !== null) {
    if (typeof maxFrac !== "number" || !Number.isInteger(maxFrac) || maxFrac < 0 || maxFrac > 18) {
      throw new RangeError(`maxFrac must be an integer in 0..18, got ${String(maxFrac)}`);
    }
    if (maxFrac < decimals) {
      const drop = decimals - maxFrac;
      const factor = 10n ** BigInt(drop);
      // Exact BigInt round-half-up (non-negative value)
      value = (value * 2n + factor) / (factor * 2n);
      effectiveDecimals = maxFrac;
    }
  }

  return ob.formatUnits(value, effectiveDecimals);
}

function decimalsForOrder(order) {
  if (
    typeof order.asset_decimals === "number" &&
    Number.isInteger(order.asset_decimals) &&
    order.asset_decimals >= 0 &&
    order.asset_decimals <= 18
  ) {
    return order.asset_decimals;
  }
  if (
    typeof order.chain === "string" &&
    order.chain in ob.CHAIN_SPECS &&
    typeof order.network === "string" &&
    order.network in ob.CHAIN_SPECS[order.chain].networks &&
    typeof order.asset === "string" &&
    order.asset in ob.CHAIN_SPECS[order.chain].networks[order.network].assets
  ) {
    return ob.CHAIN_SPECS[order.chain].networks[order.network].assets[order.asset].decimals;
  }
  throw new RangeError(`cannot determine decimals for ${String(order.chain)}/${String(order.network)}/${String(order.asset)}`);
}

/**
 * Format an order or maker quote into exact, display-sanitized summary strings (zero float math).
 *
 * @param {object} order
 * @param {{ maxFrac?: number }} [opts]
 */
function formatQuoteSummary(order, opts = {}) {
  if (!order || typeof order !== "object") {
    throw new TypeError("order must be an object");
  }
  const decimals = decimalsForOrder(order);
  const noidMicro = typeof order.noid_micro === "bigint" ? order.noid_micro : BigInt(order.noid_micro);
  const quoteUnits = typeof order.quote_units === "bigint" ? order.quote_units : BigInt(order.quote_units);
  const asset = ob.sanitizeDisplayText(String(order.asset || ""), 16);
  const sideLabel = order.side === "buy-noid" ? "Buy NOID" : order.side === "sell-noid" ? "Sell NOID" : "Order";
  const verb = order.side === "buy-noid" ? "Buy" : order.side === "sell-noid" ? "Sell" : "Quote";

  const noidAmount = formatAssetUnits(noidMicro, ob.NOID_DECIMALS, opts.maxFrac);
  const quoteAmount = formatAssetUnits(quoteUnits, decimals, opts.maxFrac);
  const pricePerNoid = ob.formatPricePerNoid(quoteUnits, noidMicro, decimals);

  const summary = ob.sanitizeDisplayText(
    `${verb} ${noidAmount} NOID for ${quoteAmount} ${asset} (${pricePerNoid} ${asset}/NOID)`,
    200,
  );

  return {
    side: order.side,
    side_label: sideLabel,
    noid_amount: noidAmount,
    quote_amount: quoteAmount,
    noid_display: `${noidAmount} NOID`,
    quote_display: `${quoteAmount} ${asset}`,
    price_per_noid: pricePerNoid,
    price_display: `${pricePerNoid} ${asset}/NOID`,
    summary,
  };
}

// ------------------------------------------------------------------ Orderbook View Model DTO

function issuerAdvisoryFor(chain, asset) {
  if (chain === "sol") return solInv.issuerFreezeWarning(asset);
  if (chain === "bsc" && (asset === "USDT" || asset === "USDC")) {
    return `${asset} on BNB Smart Chain is a Binance-Peg bridged token custodied by Binance (not native Tether/Circle), carrying custodian, bridge, freeze, and depeg risk.`;
  }
  if (chain && chain !== "btc" && chain in ob.CHAIN_SPECS) {
    const label = ob.CHAIN_SPECS[chain].label;
    if (asset === "USDT") {
      return `USDT on ${label} is issued by Tether, which retains blacklist/freeze authority over token balances.`;
    }
    if (asset === "USDC") {
      return `USDC on ${label} is issued by Circle, which retains blacklist/freeze authority over token balances.`;
    }
  }
  return null;
}

function toOrderDto(order, now, opts = {}) {
  const decimals = decimalsForOrder(order);
  const summary = formatQuoteSummary(order, opts);
  const expiresIn = Number.isSafeInteger(order.expiration) ? Math.max(0, order.expiration - now) : 0;
  const minMicro = order.min_noid_micro !== undefined && order.min_noid_micro !== null ? BigInt(order.min_noid_micro) : null;
  const noidMicro = typeof order.noid_micro === "bigint" ? order.noid_micro : BigInt(order.noid_micro);
  const quoteUnits = typeof order.quote_units === "bigint" ? order.quote_units : BigInt(order.quote_units);
  const priceScaled =
    order.priceQuoteUnitsPerNoidScaled !== undefined && order.priceQuoteUnitsPerNoidScaled !== null
      ? BigInt(order.priceQuoteUnitsPerNoidScaled)
      : (quoteUnits * ob.PRICE_SCALE_MICRO) / noidMicro;

  const handover =
    order.handover &&
    typeof order.handover === "object" &&
    !Array.isArray(order.handover) &&
    order.handover.v === 1 &&
    typeof order.handover.pub === "string" &&
    /^[0-9a-f]{64}$/.test(order.handover.pub)
      ? { v: 1, pub: order.handover.pub }
      : null;

  return {
    id: ob.sanitizeDisplayText(String(order.id || ""), 64),
    pubkey: ob.sanitizeDisplayText(String(order.pubkey || ""), 64),
    d: ob.sanitizeDisplayText(String(order.d || ""), 32),
    side: order.side,
    side_label: summary.side_label,
    chain: order.chain,
    network: order.network,
    asset: order.asset,
    contract_version: order.contract_version,
    noid_micro: noidMicro.toString(),
    quote_units: quoteUnits.toString(),
    min_noid_micro: minMicro !== null ? minMicro.toString() : null,
    noid_display: summary.noid_amount,
    quote_display: summary.quote_amount,
    price_scaled: priceScaled.toString(),
    price_display: summary.price_per_noid,
    summary: summary.summary,
    maker_noid: ob.sanitizeDisplayText(String(order.maker_noid || ""), 96),
    maker_quote_addr: ob.sanitizeDisplayText(String(order.maker_quote_addr || ""), 96),
    ...(order.chain === "btc" && typeof order.btc_pubkey === "string" && order.btc_pubkey
      ? { btc_pubkey: ob.sanitizeDisplayText(order.btc_pubkey, 66) }
      : {}),
    ...(order.chain === "btc" && typeof order.btc_address === "string" && order.btc_address
      ? { btc_address: ob.sanitizeDisplayText(order.btc_address, 90) }
      : {}),
    has_invite: Boolean(order.invite),
    invite: order.invite ? ob.sanitizeDisplayText(String(order.invite), 2048) : null,
    handover,
    source: order.source === "maker" ? "maker" : "board",
    note: ob.sanitizeDisplayText(typeof order.note === "string" ? order.note : "", ob.NOTE_MAX),
    deviation_bps:
      typeof order.deviationBps === "number" && Number.isSafeInteger(order.deviationBps) ? order.deviationBps : null,
    off_market: order.offMarket === true,
    stale: order.stale === true,
    partial_fill: minMicro !== null && minMicro < noidMicro,
    legacy: order.legacy === true,
    created_at: order.created_at,
    expiration: order.expiration,
    expires_in_secs: expiresIn,
    expires_in_s: expiresIn,
    pow_bits: order.pow_bits,
  };
}

/**
 * Transform an `orderbook.snapshot(...)` object into a pure, JSON-safe, display-sanitized
 * Console UI view DTO. Every numeric quantity/ID is serialized as a string or safe integer.
 *
 * @param {object} snapshot
 * @param {{ now?: number, maxFrac?: number }} [opts]
 */
function buildOrderbookView(snapshot, opts = {}) {
  if (!snapshot || typeof snapshot !== "object") {
    throw new TypeError("snapshot must be an object");
  }
  const now =
    typeof opts.now === "number" && Number.isSafeInteger(opts.now)
      ? opts.now
      : typeof snapshot.now === "number" && Number.isSafeInteger(snapshot.now)
        ? snapshot.now
        : Math.floor(Date.now() / 1000);

  const chain = snapshot.chain || null;
  const network = snapshot.network || null;
  const asset = snapshot.asset || null;

  let netSpec = null;
  let assetDecimals = null;
  if (chain && network && chain in ob.CHAIN_SPECS && network in ob.CHAIN_SPECS[chain].networks) {
    netSpec = ob.CHAIN_SPECS[chain].networks[network];
    if (asset && asset in netSpec.assets) {
      assetDecimals = netSpec.assets[asset].decimals;
    }
  }

  const disabledMainnetPair =
    (chain === "btc" && network === "mainnet" && !ob.BTC_MAINNET_ENABLED) ||
    (chain === "sol" && network === "mainnet" && solInv.SOL_PINNED_PROGRAMS.mainnet === null);
  const isDisabledMainnetOrder = (o) =>
    o &&
    typeof o === "object" &&
    ((o.chain === "btc" && o.network === "mainnet" && !ob.BTC_MAINNET_ENABLED) ||
      (o.chain === "sol" && o.network === "mainnet" && solInv.SOL_PINNED_PROGRAMS.mainnet === null));

  const origBids = Array.isArray(snapshot.bids) ? snapshot.bids : [];
  const origAsks = Array.isArray(snapshot.asks) ? snapshot.asks : [];
  const rawBids = disabledMainnetPair ? [] : origBids.filter((o) => !isDisabledMainnetOrder(o));
  const rawAsks = disabledMainnetPair ? [] : origAsks.filter((o) => !isDisabledMainnetOrder(o));
  const filteredAnyDisabled = disabledMainnetPair || rawBids.length !== origBids.length || rawAsks.length !== origAsks.length;
  const bids = rawBids.map((o) => toOrderDto(o, now, opts));
  const asks = rawAsks.map((o) => toOrderDto(o, now, opts));

  const pairKeys = new Set();
  for (const o of rawBids) pairKeys.add(`${o.chain}:${o.network}:${o.asset}`);
  for (const o of rawAsks) pairKeys.add(`${o.chain}:${o.network}:${o.asset}`);
  const singlePair = !disabledMainnetPair && (Boolean(chain && network && asset) || pairKeys.size === 1);

  const sample = rawBids[0] || rawAsks[0] || null;
  if (assetDecimals === null && singlePair && sample && Number.isInteger(sample.asset_decimals)) {
    assetDecimals = sample.asset_decimals;
  }

  const bestBid = bids.length > 0 ? bids[0] : null;
  const bestAsk = asks.length > 0 ? asks[0] : null;

  let totalBidMicro = typeof snapshot.totalBidNoidMicro === "bigint" ? snapshot.totalBidNoidMicro : 0n;
  let totalAskMicro = typeof snapshot.totalAskNoidMicro === "bigint" ? snapshot.totalAskNoidMicro : 0n;
  if (filteredAnyDisabled) {
    totalBidMicro = 0n;
    for (const o of rawBids) totalBidMicro += typeof o.noid_micro === "bigint" ? o.noid_micro : BigInt(o.noid_micro);
    totalAskMicro = 0n;
    for (const o of rawAsks) totalAskMicro += typeof o.noid_micro === "bigint" ? o.noid_micro : BigInt(o.noid_micro);
  }
  const midScaled = !filteredAnyDisabled && singlePair && typeof snapshot.midPriceScaled === "bigint" ? snapshot.midPriceScaled : null;
  const refScaled = !disabledMainnetPair && singlePair && typeof snapshot.refPriceScaled === "bigint" ? snapshot.refPriceScaled : null;
  const warnBps =
    typeof snapshot.warnDeviationBps === "number" && Number.isSafeInteger(snapshot.warnDeviationBps)
      ? snapshot.warnDeviationBps
      : ob.DEFAULT_WARN_DEVIATION_BPS;
  const offMarketCount =
    !disabledMainnetPair && typeof snapshot.staleOrOffMarketCount === "number" && Number.isSafeInteger(snapshot.staleOrOffMarketCount)
      ? snapshot.staleOrOffMarketCount
      : 0;
  const crossed = !filteredAnyDisabled && singlePair && snapshot.crossed === true;
  const spreadBps =
    !filteredAnyDisabled && singlePair && typeof snapshot.spreadBps === "number" && Number.isSafeInteger(snapshot.spreadBps)
      ? snapshot.spreadBps
      : null;

  const warnings = [];
  if (chain === "btc" && network === "mainnet" && !ob.BTC_MAINNET_ENABLED) {
    warnings.push("Bitcoin Mainnet (btc/mainnet) is disabled (fail-closed: BTC_MAINNET_ENABLED = false).");
  }
  if (crossed) {
    warnings.push("Orderbook is crossed (best bid is at or above best ask).");
  }
  if (offMarketCount > 0) {
    warnings.push(`${offMarketCount} order(s) deviate more than ${warnBps} bps from the market reference.`);
  }
  const advisory = chain && asset ? issuerAdvisoryFor(chain, asset) : null;
  if (advisory) {
    warnings.push(ob.sanitizeDisplayText(advisory, 240));
  }

  const displayAsset = asset ? ob.sanitizeDisplayText(asset, 16) : null;
  const midAsset = displayAsset || (pairKeys.size === 1 && sample && sample.asset ? ob.sanitizeDisplayText(sample.asset, 16) : null);

  return {
    pair: {
      chain,
      network,
      asset: displayAsset,
      label: netSpec ? ob.sanitizeDisplayText(netSpec.label, 80) : null,
      asset_decimals: assetDecimals,
      symbol: displayAsset ? `NOID/${displayAsset}` : null,
    },
    now,
    sides: { bids, asks },
    best_bid: bestBid,
    best_ask: bestAsk,
    mid_price_scaled: midScaled !== null ? midScaled.toString() : null,
    mid_price_display:
      midScaled !== null && assetDecimals !== null && midAsset
        ? `${formatAssetUnits(midScaled, assetDecimals, opts.maxFrac)} ${midAsset}/NOID`
        : null,
    spread_bps: spreadBps,
    crossed,
    totals: {
      bid_noid_display: formatAssetUnits(totalBidMicro, ob.NOID_DECIMALS, opts.maxFrac),
      ask_noid_display: formatAssetUnits(totalAskMicro, ob.NOID_DECIMALS, opts.maxFrac),
      bid_noid_micro: totalBidMicro.toString(),
      ask_noid_micro: totalAskMicro.toString(),
    },
    ref_price_scaled: refScaled !== null ? refScaled.toString() : null,
    ref_price_display:
      refScaled !== null && assetDecimals !== null && displayAsset
        ? `${formatAssetUnits(refScaled, assetDecimals, opts.maxFrac)} ${displayAsset}/NOID`
        : null,
    warn_deviation_bps: warnBps,
    off_market_count: offMarketCount,
    warnings,
  };
}

// ------------------------------------------------------------------ Strict Maker Quotes Reader

/**
 * Strict JSON parser for untrusted maker quote files (<= 512 KiB, no BOM, bounded depth,
 * rejects duplicate keys, escaped/raw prototype-pollution keys, and forbidden secret keys).
 */
function strictParseMakerJson(text) {
  if (typeof text !== "string") {
    return { ok: false, code: "INVALID_JSON", reason: "Maker quotes payload must be a JSON string." };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_MAKER_QUOTES_BYTES) {
    return {
      ok: false,
      code: "TOO_LARGE",
      reason: `Maker quotes file exceeds ${MAX_MAKER_QUOTES_BYTES} bytes.`,
    };
  }
  if (text.length === 0) {
    return { ok: false, code: "INVALID_JSON", reason: "Maker quotes JSON is empty." };
  }
  if (text.charCodeAt(0) === 0xfeff || text.replace(/^[ \t\r\n]+/, "").charCodeAt(0) === 0xfeff) {
    return { ok: false, code: "BOM", reason: "Maker quotes JSON must not contain a UTF-8 BOM." };
  }

  // Iterative O(1)-stack nesting-depth pre-scan BEFORE JSON.parse so deeply nested payloads
  // (e.g. "[".repeat(50000)) are rejected without consuming V8 parser stack frames.
  let preDepth = 0;
  let inString = false;
  let escaped = false;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      preDepth++;
      if (preDepth > MAX_JSON_DEPTH) {
        return { ok: false, code: "INVALID_JSON", reason: "Maker quotes JSON is nested too deeply." };
      }
    } else if (ch === "}" || ch === "]") {
      preDepth--;
      if (preDepth < 0) {
        return { ok: false, code: "INVALID_JSON", reason: "Maker quotes file is not valid JSON." };
      }
    }
  }
  if (inString || preDepth !== 0) {
    return { ok: false, code: "INVALID_JSON", reason: "Maker quotes file is not valid JSON." };
  }

  let reviverFailure = null;
  let parsed;
  try {
    parsed = JSON.parse(text, (key, value) => {
      if (key !== "") {
        if (FORBIDDEN_PROTO_KEY_SET.has(key)) {
          if (!reviverFailure) {
            reviverFailure = {
              ok: false,
              code: "PROTOTYPE_POLLUTION",
              reason: `Maker quotes JSON contains forbidden key "${key}".`,
            };
          }
          return undefined;
        }
        if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
          if (!reviverFailure) {
            reviverFailure = {
              ok: false,
              code: "FORBIDDEN_SECRET_KEY",
              reason: "Maker quotes file must never contain secret or key fields.",
            };
          }
          return undefined;
        }
      }
      return value;
    });
  } catch {
    return { ok: false, code: "INVALID_JSON", reason: "Maker quotes file is not valid JSON." };
  }
  if (reviverFailure) return reviverFailure;

  // Raw token scan catching duplicate keys, escaped prototype-pollution keys, and secret keys at any depth.
  let i = 0;
  const len = text.length;
  let failure = null;
  const fail = (code, reason) => {
    if (!failure) failure = { ok: false, code, reason };
  };
  const skipWs = () => {
    while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
  };
  const readRawStringBody = () => {
    let out = "";
    i++; // opening quote
    while (i < len && text[i] !== '"') {
      if (text[i] === "\\") {
        const step = text[i + 1] === "u" ? 6 : 2;
        out += text.slice(i, i + step);
        i += step;
      } else {
        out += text[i++];
      }
    }
    i++; // closing quote
    return out;
  };
  const scanValue = (depth) => {
    if (failure) return;
    if (depth > MAX_JSON_DEPTH) {
      fail("INVALID_JSON", "Maker quotes JSON is nested too deeply.");
      return;
    }
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const seen = new Set();
      skipWs();
      if (text[i] === "}") {
        i++;
        return;
      }
      for (;;) {
        if (failure) return;
        skipWs();
        const rawKey = readRawStringBody();
        const key = JSON.parse(`"${rawKey}"`);
        if (FORBIDDEN_PROTO_KEY_SET.has(key)) {
          fail("PROTOTYPE_POLLUTION", `Maker quotes JSON contains forbidden key "${key}".`);
          return;
        }
        if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
          fail("FORBIDDEN_SECRET_KEY", "Maker quotes file must never contain secret or key fields.");
          return;
        }
        if (seen.has(key)) {
          fail("DUPLICATE_KEY", `Maker quotes JSON contains duplicate key "${key}".`);
          return;
        }
        seen.add(key);
        skipWs();
        i++; // colon
        scanValue(depth + 1);
        if (failure) return;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // closing brace
        return;
      }
    }
    if (ch === "[") {
      i++;
      skipWs();
      if (text[i] === "]") {
        i++;
        return;
      }
      for (;;) {
        scanValue(depth + 1);
        if (failure) return;
        skipWs();
        if (text[i] === ",") {
          i++;
          continue;
        }
        i++; // closing bracket
        return;
      }
    }
    if (ch === '"') {
      readRawStringBody();
      return;
    }
    while (
      i < len &&
      text[i] !== "," &&
      text[i] !== "}" &&
      text[i] !== "]" &&
      text[i] !== " " &&
      text[i] !== "\t" &&
      text[i] !== "\r" &&
      text[i] !== "\n"
    ) {
      i++;
    }
  };

  scanValue(0);
  if (failure) return failure;
  skipWs();
  if (i !== len) {
    return { ok: false, code: "INVALID_JSON", reason: "Maker quotes JSON has trailing garbage." };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, code: "INVALID_JSON", reason: "Maker quotes root value must be a JSON object." };
  }
  return { ok: true, value: parsed };
}

function checkPlainObjectKeysSafe(obj, allowedKeySet, label) {
  if (!isPlainObject(obj)) {
    return { ok: false, code: "INVALID_SCHEMA", reason: `${label} must be a plain object.` };
  }
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    return { ok: false, code: "UNKNOWN_KEY", reason: `${label} must not contain symbol keys.` };
  }
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      return { ok: false, code: "PROTOTYPE_POLLUTION", reason: `${label} contains forbidden key "${k}".` };
    }
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      return { ok: false, code: "FORBIDDEN_SECRET_KEY", reason: `${label} must never contain secret fields.` };
    }
    if (!allowedKeySet.has(k)) {
      return { ok: false, code: "UNKNOWN_KEY", reason: `${label} contains unexpected field "${k}".` };
    }
  }
  return { ok: true };
}

function parseStrictBase10Uint(val, fieldName) {
  if (typeof val !== "string" || !POSITIVE_INT_RE.test(val)) {
    return { ok: false, code: "INVALID_AMOUNT", reason: `${fieldName} must be a positive base-10 integer string.` };
  }
  return { ok: true, value: BigInt(val) };
}

function parsePositiveIntOrString(val, fieldName) {
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val) || val <= 0) {
      return { ok: false, code: "INVALID_FIELD", reason: `${fieldName} must be a positive integer.` };
    }
    return { ok: true, value: BigInt(val) };
  }
  if (typeof val === "string" && POSITIVE_INT_RE.test(val)) {
    return { ok: true, value: BigInt(val) };
  }
  return { ok: false, code: "INVALID_FIELD", reason: `${fieldName} must be a positive integer or base-10 string.` };
}

/**
 * Parse and validate `swap-cli maker --quotes-out` JSON string (or pre-parsed plain object)
 * against strict schema rules and `orderbook.js` chain/asset/floor/cap policies.
 * Never throws on untrusted input.
 *
 * @param {string | object} rawJson
 * @param {{ pinnedPrograms?: object, maxFrac?: number }} [opts]
 * @returns {{ ok: true, data: object } | { ok: false, code: string, reason: string }}
 */
function parseMakerQuotesJson(rawJson, opts = {}) {
  const fail = (code, reason) => ({ ok: false, code, reason });
  let doc;
  if (typeof rawJson === "string") {
    const parsed = strictParseMakerJson(rawJson);
    if (!parsed.ok) return parsed;
    doc = parsed.value;
  } else if (isPlainObject(rawJson)) {
    doc = rawJson;
  } else {
    return fail("INVALID_JSON", "Maker quotes input must be a JSON string or plain object.");
  }

  const rootKeyCheck = checkPlainObjectKeysSafe(doc, MAKER_DOC_KEYS, "Maker quotes document");
  if (!rootKeyCheck.ok) return rootKeyCheck;
  for (const req of MAKER_DOC_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(doc, req)) {
      return fail("MISSING_KEY", `Maker quotes document is missing required field "${req}".`);
    }
  }

  if (doc.version !== 1) {
    return fail("UNSUPPORTED_VERSION", `Unsupported maker quotes version ${String(doc.version)} (expected 1).`);
  }
  if (typeof doc.mode !== "string" || !MAKER_MODES.has(doc.mode)) {
    return fail("INVALID_MODE", 'mode must be "dry-run" or "live".');
  }
  if (typeof doc.simulated !== "boolean") {
    return fail("INVALID_FIELD", "simulated must be a boolean.");
  }
  if (typeof doc.generated_at !== "number" || !Number.isSafeInteger(doc.generated_at) || doc.generated_at <= 0) {
    return fail("INVALID_TIME", "generated_at must be a positive integer unix timestamp.");
  }
  if (typeof doc.halted !== "boolean") {
    return fail("INVALID_FIELD", "halted must be a boolean.");
  }
  if (!Array.isArray(doc.halt_reasons) || doc.halt_reasons.length > MAX_MAKER_HALT_REASONS) {
    return fail("INVALID_FIELD", `halt_reasons must be an array of at most ${MAX_MAKER_HALT_REASONS} strings.`);
  }
  const haltReasons = [];
  for (const r of doc.halt_reasons) {
    if (typeof r !== "string" || r.length > 512) {
      return fail("INVALID_FIELD", "Each halt_reasons entry must be a short string.");
    }
    haltReasons.push(ob.sanitizeDisplayText(r, 200));
  }

  if (!Array.isArray(doc.withdraw_quote_ids) || doc.withdraw_quote_ids.length > MAX_MAKER_WITHDRAW_IDS) {
    return fail("INVALID_FIELD", `withdraw_quote_ids must be an array of at most ${MAX_MAKER_WITHDRAW_IDS} ids.`);
  }
  const withdrawIds = [];
  const seenWithdraw = new Set();
  for (const id of doc.withdraw_quote_ids) {
    if (typeof id !== "string" || !QUOTE_ID_RE.test(id)) {
      return fail("INVALID_QUOTE_ID", "Invalid quote_id in withdraw_quote_ids.");
    }
    if (!seenWithdraw.has(id)) {
      seenWithdraw.add(id);
      withdrawIds.push(id);
    }
  }

  if (!Array.isArray(doc.quotes) || doc.quotes.length > MAX_MAKER_QUOTES_COUNT) {
    return fail("INVALID_FIELD", `quotes must be an array of at most ${MAX_MAKER_QUOTES_COUNT} entries.`);
  }

  // Fail closed on contradictory mode / simulated / halted snapshot flags.
  if (doc.mode === "live" && doc.simulated === true) {
    return fail("CONTRADICTORY_STATE", 'Maker quotes cannot have mode "live" with simulated=true.');
  }
  if (doc.mode === "dry-run" && doc.simulated === false) {
    return fail("CONTRADICTORY_STATE", 'Maker quotes cannot have mode "dry-run" with simulated=false.');
  }
  if (doc.halted === true && doc.quotes.length > 0) {
    return fail("CONTRADICTORY_STATE", "Halted maker quotes snapshot must not contain active quotes.");
  }

  const specOpts = opts && opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : {};
  const seenQuoteIds = new Set();
  const normalizedQuotes = [];

  for (let idx = 0; idx < doc.quotes.length; idx++) {
    const q = doc.quotes[idx];
    const qCheck = checkPlainObjectKeysSafe(q, MAKER_QUOTE_KEYS, `quotes[${idx}]`);
    if (!qCheck.ok) return qCheck;
    for (const req of MAKER_QUOTE_REQUIRED_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(q, req)) {
        return fail("MISSING_KEY", `quotes[${idx}] is missing required field "${req}".`);
      }
    }

    if (typeof q.quote_id !== "string" || !QUOTE_ID_RE.test(q.quote_id)) {
      return fail("INVALID_QUOTE_ID", `quotes[${idx}].quote_id is invalid.`);
    }
    if (seenQuoteIds.has(q.quote_id)) {
      return fail("DUPLICATE_QUOTE_ID", `Duplicate quote_id "${q.quote_id}".`);
    }
    seenQuoteIds.add(q.quote_id);

    if (typeof q.side !== "string" || !ob.SIDES.includes(q.side)) {
      return fail("INVALID_SIDE", `quotes[${idx}].side must be buy-noid or sell-noid.`);
    }

    const normAsset = typeof q.asset === "string" && q.asset in ASSET_NORMALIZE ? ASSET_NORMALIZE[q.asset] : null;
    if (!normAsset) {
      return fail("UNSUPPORTED_ASSET", `quotes[${idx}].asset "${String(q.asset)}" is not supported.`);
    }

    // Enforce exact orderbook.js chain/network/asset policy (unconditional sol/mainnet and
    // btc/mainnet fail-closed, strict USDT refusal on sol/devnet/localnet, BTC-only on btc, and allowlisted pairs).
    const specRes = ob.resolveOrderSpec(q.chain, q.network, normAsset, specOpts);
    if (!specRes.ok) {
      return fail(specRes.code, `quotes[${idx}]: ${specRes.why}`);
    }
    const { netSpec, assetSpec } = specRes;

    // Optional Bitcoin metadata: strictly validated on `btc` quotes and rejected on ETH/SOL quotes.
    const hasBtcPubkey = Object.prototype.hasOwnProperty.call(q, "btc_pubkey");
    const hasBtcAddress = Object.prototype.hasOwnProperty.call(q, "btc_address");
    if (q.chain !== "btc" && (hasBtcPubkey || hasBtcAddress)) {
      return fail(
        "UNSUPPORTED_BTC_FIELD",
        `quotes[${idx}]: btc_pubkey and btc_address are only allowed on chain "btc" quotes.`,
      );
    }
    let btcPubkey = null;
    let btcAddress = null;
    if (q.chain === "btc") {
      if (hasBtcPubkey) {
        const pkRes = ob.validateBtcPubkey(q.btc_pubkey);
        if (!pkRes.ok) return fail(pkRes.code, `quotes[${idx}].btc_pubkey: ${pkRes.why}`);
        btcPubkey = pkRes.hex;
      }
      if (hasBtcAddress) {
        const addrRes = ob.validateBtcAddress(q.btc_address, q.network);
        if (!addrRes.ok) return fail(addrRes.code, `quotes[${idx}].btc_address: ${addrRes.why}`);
        btcAddress = addrRes.address;
      }
    }

    // Strict base-10 uint strings for monetary amounts (never IEEE-754 JSON numbers!).
    const noidRes = parseStrictBase10Uint(q.noid_micro, `quotes[${idx}].noid_micro`);
    if (!noidRes.ok) return noidRes;
    const noidMicro = noidRes.value;
    if (noidMicro < netSpec.minNoidMicro) {
      return fail(
        "BELOW_DUST_FLOOR",
        `quotes[${idx}].noid_micro is below the dust floor (${netSpec.minNoidMicro.toString()} micro-NOID).`,
      );
    }
    if (noidMicro > netSpec.maxNoidMicro) {
      return fail(
        "OVER_CAP",
        `quotes[${idx}].noid_micro exceeds the ${q.chain}/${q.network} cap (${netSpec.maxNoidMicro.toString()}).`,
      );
    }

    const quoteRes = parseStrictBase10Uint(q.quote_units, `quotes[${idx}].quote_units`);
    if (!quoteRes.ok) return quoteRes;
    const quoteUnits = quoteRes.value;
    if ((q.chain === "sol" || q.chain === "btc") && quoteUnits > MAX_U64) {
      return fail("OVER_CAP", `quotes[${idx}].quote_units exceeds u64 range.`);
    }
    if (quoteUnits < assetSpec.minQuoteUnits) {
      const code =
        q.chain === "sol" && assetSpec.isNative
          ? "BELOW_RENT_FLOOR"
          : q.chain === "btc"
            ? "BELOW_MIN_LOCK"
            : "BELOW_MIN_QUOTE";
      return fail(
        code,
        `quotes[${idx}].quote_units is below the minimum for ${q.chain}/${normAsset} (${assetSpec.minQuoteUnits.toString()}).`,
      );
    }
    if (quoteUnits > assetSpec.maxQuoteUnits) {
      return fail(
        "OVER_CAP",
        `quotes[${idx}].quote_units exceeds the ${q.chain}/${q.network} ${normAsset} cap (${assetSpec.maxQuoteUnits.toString()}).`,
      );
    }

    if (typeof q.tier_index !== "number" || !Number.isInteger(q.tier_index) || q.tier_index < 0 || q.tier_index >= 32) {
      return fail("INVALID_FIELD", `quotes[${idx}].tier_index must be an integer in 0..31.`);
    }

    const tierCentsRes = parsePositiveIntOrString(q.tier_usd_cents, `quotes[${idx}].tier_usd_cents`);
    if (!tierCentsRes.ok || tierCentsRes.value > 100_000_000n) {
      return fail("INVALID_FIELD", `quotes[${idx}].tier_usd_cents is out of range.`);
    }

    const effPriceRes = parsePositiveIntOrString(q.eff_price_e8, `quotes[${idx}].eff_price_e8`);
    if (!effPriceRes.ok) return effPriceRes;
    let gasReservedWei = null;
    if (q.gas_reserved_wei !== undefined) {
      // swap-cli reserves gas on every EVM maker chain (its is_eth(): Ethereum, Base, Arbitrum), never on Solana or Bitcoin
      if (typeof q.gas_reserved_wei !== "string" || !/^(0|[1-9][0-9]{0,29})$/.test(q.gas_reserved_wei) || !GAS_RESERVED_CHAINS.has(q.chain)) {
        return fail("INVALID_FIELD", `quotes[${idx}].gas_reserved_wei must be a decimal wei amount on an Ethereum, Base or Arbitrum quote.`);
      }
      gasReservedWei = q.gas_reserved_wei;
    }

    if (typeof q.expires_at !== "number" || !Number.isSafeInteger(q.expires_at) || q.expires_at <= doc.generated_at) {
      return fail("INVALID_EXPIRY", `quotes[${idx}].expires_at must be an integer after generated_at.`);
    }
    if (q.expires_at > doc.generated_at + ob.MAX_EXPIRY_S + ob.DEFAULT_CLOCK_SKEW_S) {
      return fail("INVALID_EXPIRY", `quotes[${idx}].expires_at exceeds maximum 24h window.`);
    }

    const priceNum = quoteUnits * ob.PRICE_SCALE_MICRO;
    const summary = formatQuoteSummary(
      {
        side: q.side,
        chain: q.chain,
        network: q.network,
        asset: normAsset,
        asset_decimals: assetSpec.decimals,
        noid_micro: noidMicro,
        quote_units: quoteUnits,
      },
      opts,
    );

    normalizedQuotes.push({
      quote_id: q.quote_id,
      side: q.side,
      side_label: summary.side_label,
      chain: q.chain,
      network: q.network,
      asset: normAsset,
      asset_decimals: assetSpec.decimals,
      noid_micro: noidMicro.toString(),
      quote_units: quoteUnits.toString(),
      noid_display: summary.noid_amount,
      quote_display: summary.quote_amount,
      price_scaled: (priceNum / noidMicro).toString(),
      price_display: summary.price_per_noid,
      summary: summary.summary,
      tier_index: q.tier_index,
      tier_usd_cents: tierCentsRes.value.toString(),
      tier_usd_display: `$${formatAssetUnits(tierCentsRes.value, 2)}`,
      eff_price_e8: effPriceRes.value.toString(),
      eff_price_usd_display: `$${formatAssetUnits(effPriceRes.value, 8)}`,
      expires_at: q.expires_at,
      ttl_secs: q.expires_at - doc.generated_at,
      ...(btcPubkey ? { btc_pubkey: btcPubkey } : {}),
      ...(btcAddress ? { btc_address: btcAddress } : {}),
      ...(gasReservedWei !== null ? { gas_reserved_wei: gasReservedWei } : {}),
    });
  }

  return {
    ok: true,
    data: {
      version: 1,
      mode: doc.mode,
      simulated: doc.simulated,
      generated_at: doc.generated_at,
      halted: doc.halted,
      halt_reasons: haltReasons,
      quotes: normalizedQuotes,
      withdraw_quote_ids: withdrawIds,
    },
  };
}

/**
 * Strictly read and validate a `swap-cli maker --quotes-out` JSON file from disk.
 * Uses `O_NOFOLLOW` + `fstatSync` regular-file check and 512 KiB size cap.
 * Never throws on untrusted or missing files.
 *
 * @param {string} filePath
 * @param {{ pinnedPrograms?: object, maxFrac?: number }} [opts]
 * @returns {{ ok: true, data: object } | { ok: false, code: string, reason: string }}
 */
function parseMakerQuotesFile(filePath, opts = {}) {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) {
    return { ok: false, code: "INVALID_PATH", reason: "Maker quotes file path must be a non-empty string." };
  }
  let fd = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW || 0) |
      (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, code: "NOT_A_FILE", reason: "Maker quotes path is not a regular file." };
    }
    if (process.platform !== "win32") {
      if (typeof process.geteuid === "function" && typeof st.uid === "number" && st.uid !== process.geteuid()) {
        return {
          ok: false,
          code: "INSECURE_OWNERSHIP",
          reason: "Maker quotes file must be owned by the current user.",
        };
      }
      if (typeof st.nlink === "number" && st.nlink !== 1) {
        return {
          ok: false,
          code: "HARDLINK_REFUSED",
          reason: "Maker quotes file must have link count 1.",
        };
      }
    }
    if (st.size > MAX_MAKER_QUOTES_BYTES) {
      return {
        ok: false,
        code: "TOO_LARGE",
        reason: `Maker quotes file exceeds ${MAX_MAKER_QUOTES_BYTES} bytes.`,
      };
    }
    const maxRead = MAX_MAKER_QUOTES_BYTES + 1;
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(65536, maxRead));
    while (total < maxRead) {
      const toRead = Math.min(scratch.length, maxRead - total);
      const n = fs.readSync(fd, scratch, 0, toRead, null);
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total > MAX_MAKER_QUOTES_BYTES) {
      return {
        ok: false,
        code: "TOO_LARGE",
        reason: `Maker quotes file exceeds ${MAX_MAKER_QUOTES_BYTES} bytes.`,
      };
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return { ok: false, code: "BOM", reason: "Maker quotes file must not start with a UTF-8 BOM." };
    }
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      return {
        ok: false,
        code: "INSECURE_PERMISSIONS",
        reason: "Maker quotes file must be owner-only (mode 0600).",
      };
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } catch {
      return { ok: false, code: "INVALID_UTF8", reason: "Maker quotes file is not valid UTF-8." };
    }
    return parseMakerQuotesJson(text, opts);
  } catch (e) {
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) {
      return { ok: false, code: "SYMLINK_REFUSED", reason: "Maker quotes file must not be a symbolic link." };
    }
    if (e && e.code === "ENOENT") {
      return { ok: false, code: "NOT_FOUND", reason: "Maker quotes file not found." };
    }
    return { ok: false, code: "READ_ERROR", reason: "Maker quotes file could not be read." };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = {
  MAX_MAKER_QUOTES_BYTES,
  MAX_MAKER_QUOTES_COUNT,
  formatAssetUnits,
  formatQuoteSummary,
  buildOrderbookView,
  parseMakerQuotesJson,
  parseMakerQuotesFile,
};
