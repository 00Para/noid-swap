/* noid-swap operator console: two-sided orderbook browser UI panel.
 *
 * Pure vanilla JavaScript, zero build, zero external dependencies. Works in both the
 * browser (exports window.NoidOrderbookPanel) and Node.js (module.exports) for DOM tests.
 *
 * Security invariants:
 *   - All untrusted strings (offers, notes, maker halt reasons, server errors) are rendered
 *     exclusively via textContent after stripping control and bidi override characters.
 *   - Zero HTML string interpolation sinks, zero dynamic code execution, zero inline layout
 *     overrides, and zero hardcoded network URLs.
 *   - All decimal-to-base-unit conversions use exact BigInt integer arithmetic (zero float math).
 *   - Every API call sends cache: "no-store" and the per-session x-swap-token header.
 *   - Never reads, stores, or displays any private key, secret, or swap file.
 *   - Taking a liquidity provider's offer (v0.8.0, lib/takeview.js `window.NoidTakeView`, program only): Take shows only on rows the server
 *     marked takeable (take_v2.ok). The page sends the offer's reference and, after the person ticks the confirmation, the reviewed terms'
 *     hash: never an address, an amount of its own or a key. The take then runs in the program; the page only shows it and can cancel it.
 *   - Offer cards (lib/offercard.js, `window.NoidOfferCard`, optional): "Copy card" only writes the card text of a listed offer to the
 *     clipboard; "Offer card" reads a pasted card into a read-only review (`state.card`) that holds no function and starts nothing. Reading
 *     a card makes no request, does not touch the post form, and never reaches take, preview, confirm, withdraw, signing or locking.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.NoidOrderbookPanel = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";

  const ASSET_DECIMALS = Object.freeze({
    NOID: 6,
    ETH: 18,
    POL: 18,
    BNB: 18,
    USDT: 6,
    USDC: 6,
    SOL: 9,
    BTC: 8,
  });

  const BTC_MAINNET_ENABLED = true;

  // Release scope (release-scope.js): Bitcoin is enabled in v0.6.0 when BTC_UI_ENABLED === true. Missing flag = hidden (fail-closed).
  function btcUiEnabled() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    return Boolean(r && r.NoidRelease && r.NoidRelease.BTC_UI_ENABLED === true);
  }

  /** Multi-EVM L2/sidechain choices (Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain) are shown when enabled by release-scope.js. */
  function evmL2UiEnabled() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    const rel = r && (r.NoidRelease || r.NO1D_RELEASE_SCOPE);
    return Boolean(rel && rel.EVM_L2_UI_ENABLED === true);
  }

  /** USDT on Solana is shown only when the release says so (v0.5.0 offers SOL and USDC there). Ethereum keeps ETH, USDT and USDC. */
  function solUsdtUiEnabled() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    return Boolean(r && r.NoidRelease && r.NoidRelease.SOL_USDT_UI_ENABLED === true);
  }

  /** The release hides the test networks (release-scope.js TEST_NETWORKS_HIDDEN): offers, filter and post form are mainnet only. A page without the flag shows all. */
  function testNetworksHidden() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    return Boolean(r && r.NoidRelease && r.NoidRelease.TEST_NETWORKS_HIDDEN === true) && !(r && r.NoidShowTestNetworks === true);
  }

  function postNetworksFor(chain) {
    return testNetworksHidden() ? ["mainnet"] : CHAIN_NETWORKS[chain] || CHAIN_NETWORKS.eth;
  }

  function isBtcRow(o) {
    return Boolean(o && typeof o === "object" && (o.chain === "btc" || String(o.asset || "").toUpperCase() === "BTC"));
  }

  const EVM_L2_CHAINS = Object.freeze(["base", "optimism", "arbitrum", "polygon", "bsc"]);
  const EVM_CHAINS = new Set(["eth", ...EVM_L2_CHAINS]);

  const CHAIN_LABELS = Object.freeze({
    eth: "Ethereum",
    base: "Base",
    optimism: "Optimism",
    arbitrum: "Arbitrum One",
    polygon: "Polygon PoS",
    bsc: "BNB Smart Chain",
    sol: "Solana",
    btc: "Bitcoin",
  });

  function chainClassSuffix(chain) {
    if (typeof chain !== "string") return "";
    const c = chain.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(CHAIN_LABELS, c) ? ` chain-${c}` : "";
  }

  const EVM_PROFILE_TO_CHAIN_NET = Object.freeze({
    production: Object.freeze({ chain: "eth", network: "mainnet", nativeAsset: "ETH" }),
    sepolia: Object.freeze({ chain: "eth", network: "sepolia", nativeAsset: "ETH" }),
    base: Object.freeze({ chain: "base", network: "mainnet", nativeAsset: "ETH" }),
    "base-sepolia": Object.freeze({ chain: "base", network: "sepolia", nativeAsset: "ETH" }),
    optimism: Object.freeze({ chain: "optimism", network: "mainnet", nativeAsset: "ETH" }),
    "optimism-sepolia": Object.freeze({ chain: "optimism", network: "sepolia", nativeAsset: "ETH" }),
    arbitrum: Object.freeze({ chain: "arbitrum", network: "mainnet", nativeAsset: "ETH" }),
    "arbitrum-sepolia": Object.freeze({ chain: "arbitrum", network: "sepolia", nativeAsset: "ETH" }),
    polygon: Object.freeze({ chain: "polygon", network: "mainnet", nativeAsset: "POL" }),
    "polygon-amoy": Object.freeze({ chain: "polygon", network: "amoy", nativeAsset: "POL" }),
    bsc: Object.freeze({ chain: "bsc", network: "mainnet", nativeAsset: "BNB" }),
    "bsc-testnet": Object.freeze({ chain: "bsc", network: "testnet", nativeAsset: "BNB" }),
  });

  function quoteDecimalsFor(chain, asset) {
    const c = String(chain || "").toLowerCase();
    const a = String(asset || "").toUpperCase();
    if (c === "bsc" && (a === "USDT" || a === "USDC")) return 18;
    if (a === "BNB" || a === "POL") return 18;
    return Object.prototype.hasOwnProperty.call(ASSET_DECIMALS, a) ? ASSET_DECIMALS[a] : null;
  }

  const CHAIN_NETWORKS = Object.freeze({
    eth: Object.freeze(["mainnet", "sepolia"]),
    base: Object.freeze(["mainnet", "sepolia"]),
    optimism: Object.freeze(["mainnet", "sepolia"]),
    arbitrum: Object.freeze(["mainnet", "sepolia"]),
    polygon: Object.freeze(["mainnet", "amoy"]),
    bsc: Object.freeze(["mainnet", "testnet"]),
    sol: Object.freeze(["mainnet", "devnet", "localnet"]),
    btc: Object.freeze(["mainnet", "signet", "regtest"]),
  });

  const ALL_NETWORKS = Object.freeze(["mainnet", "sepolia", "amoy", "testnet", "devnet", "localnet", "signet", "regtest"]);
  const ALL_ASSETS = Object.freeze(["ETH", "POL", "BNB", "USDT", "USDC", "SOL", "BTC"]);

  const NETWORK_ASSETS = Object.freeze({
    "eth:mainnet": Object.freeze(["ETH", "USDT", "USDC"]),
    "eth:sepolia": Object.freeze(["ETH", "USDT", "USDC"]),
    "base:mainnet": Object.freeze(["ETH", "USDC"]),
    "base:sepolia": Object.freeze(["ETH", "USDC"]),
    "optimism:mainnet": Object.freeze(["ETH", "USDT", "USDC"]),
    "optimism:sepolia": Object.freeze(["ETH", "USDC"]),
    "arbitrum:mainnet": Object.freeze(["ETH", "USDT", "USDC"]),
    "arbitrum:sepolia": Object.freeze(["ETH", "USDC"]),
    "polygon:mainnet": Object.freeze(["POL", "USDT", "USDC"]),
    "polygon:amoy": Object.freeze(["POL", "USDC"]),
    "bsc:mainnet": Object.freeze(["BNB", "USDT", "USDC"]),
    "bsc:testnet": Object.freeze(["BNB"]),
    "sol:mainnet": Object.freeze(["SOL", "USDT", "USDC"]),
    "sol:devnet": Object.freeze(["SOL", "USDC"]),
    "sol:localnet": Object.freeze(["SOL", "USDC"]),
    "btc:signet": Object.freeze(["BTC"]),
    "btc:regtest": Object.freeze(["BTC"]),
    "btc:mainnet": Object.freeze(["BTC"]),
  });

  const BTC_PUBKEY_HEX_RE = /^(?:02|03)[0-9a-f]{64}$/;
  const BTC_MAINNET_BECH32_RE = /^bc1[0-9a-z]{8,87}$/;
  const BTC_SIGNET_BECH32_RE = /^tb1[0-9a-z]{8,86}$/;
  const BTC_REGTEST_BECH32_RE = /^bcrt1[0-9a-z]{8,85}$/;

  const ISSUER_FREEZE_LABEL = Object.freeze({
    USDT: "Issuer freeze key (Tether)",
    USDC: "Issuer freeze key (Circle)",
  });

  const ISSUER_FREEZE_DETAIL = Object.freeze({
    USDT: "Tether controls USDT and retains blacklist/freeze authority over token balances.",
    USDC: "Circle controls USDC and retains blacklist/freeze authority over token balances.",
  });

  function isBscStablecoin(chain, asset) {
    const c = String(chain || "").toLowerCase();
    const a = String(asset || "").toUpperCase();
    return c === "bsc" && (a === "USDT" || a === "USDC");
  }

  function issuerFreezeLabelFor(chain, asset) {
    const a = String(asset || "").toUpperCase();
    if (isBscStablecoin(chain, a)) return "Binance-Peg custody risk";
    return Object.prototype.hasOwnProperty.call(ISSUER_FREEZE_LABEL, a) ? ISSUER_FREEZE_LABEL[a] : null;
  }

  function issuerFreezeDetailFor(chain, asset) {
    const a = String(asset || "").toUpperCase();
    if (isBscStablecoin(chain, a)) {
      return `${a} on BNB Smart Chain is a Binance-Peg bridged token custodied by Binance (not native Tether/Circle), carrying custodian, bridge, freeze, and depeg risk.`;
    }
    return Object.prototype.hasOwnProperty.call(ISSUER_FREEZE_DETAIL, a) ? ISSUER_FREEZE_DETAIL[a] : null;
  }

  const MAX_DEC_INT_DIGITS = 24;
  const DEC_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
  const NONNEG_INT_RE = /^(?:0|[1-9][0-9]{0,39})$/;
  const POSITIVE_INT_RE = /^[1-9][0-9]{0,39}$/;
  const HEX64_RE = /^[0-9a-f]{64}$/;
  const CHECK_LINE_HEX_RE = /^[0-9a-f]{16}$/;
  const HANDOVER_POLL_MS_DEFAULT = 2500;
  const HANDOVER_TERMINAL_STATES = new Set([
    "verified",
    "checked",
    "finished",
    "complete",
    "done",
    "cancelled",
    "canceled",
    "failed",
    "error",
    "stopped",
    "declined",
    "expired",
    "timeout",
  ]);
  // Strip ASCII C0/DEL, C1 controls, soft hyphen, Arabic letter mark, and all Unicode Format (\p{Cf}) chars.
  const UNSAFE_DISPLAY_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\p{Cf}]/gu;

  /** Validate v1 handover capability metadata attached to an orderbook row. */
  function validHandover(order) {
    if (
      order &&
      typeof order === "object" &&
      order.handover &&
      typeof order.handover === "object" &&
      !Array.isArray(order.handover) &&
      order.handover.v === 1 &&
      typeof order.handover.pub === "string" &&
      HEX64_RE.test(order.handover.pub)
    ) {
      return { v: 1, pub: order.handover.pub };
    }
    return null;
  }

  /** Format a 16-hex check line into four crisp 4-hex groups (`xxxx xxxx xxxx xxxx`), or "" if invalid. */
  function formatCheckLine(raw) {
    if (typeof raw !== "string") return "";
    const clean = raw.replace(/\s+/g, "").toLowerCase();
    if (!CHECK_LINE_HEX_RE.test(clean)) return "";
    return clean.match(/.{4}/g).join(" ");
  }

  /** Resolve canonical 64-hex offer_id for handover API calls (preferring event id over 32-hex d-tag). */
  function resolveHandoverOfferId(order) {
    if (!order || typeof order !== "object") return "";
    for (const cand of [order.offer_id, order.id, order.order_id, order.d]) {
      const s = safeText(cand || "", 64).toLowerCase();
      if (HEX64_RE.test(s)) return s;
    }
    return safeText(order.offer_id || order.id || order.order_id || order.d || "", 64);
  }

  function isHandoverTerminal(session) {
    if (!session || typeof session !== "object") return true;
    if (session.verified === true) return true;
    const st = String(session.state || "").toLowerCase().trim();
    return HANDOVER_TERMINAL_STATES.has(st);
  }

  function handoverStateTone(session) {
    if (!session || typeof session !== "object") return "cancelled";
    if (session.verified === true) return "verified";
    const st = String(session.state || "").toLowerCase().trim();
    if (st === "verified" || st === "checked" || st === "finished" || st === "complete" || st === "done") return "verified";
    if (st === "cancelled" || st === "canceled") return "cancelled";
    if (st === "failed" || st === "error" || st === "stopped" || st === "declined" || st === "expired" || st === "timeout") return "failed";
    return "active";
  }

  function handoverStepLabel(session) {
    if (!session || typeof session !== "object") return "Handshake ended";
    const custom = safeText(session.step_label || "", 120);
    if (custom) return custom;
    if (session.verified === true) return "Check line verified ✓";
    const st = String(session.state || "").toLowerCase().trim();
    const map = {
      waiting: "Waiting for maker",
      waiting_maker: "Waiting for maker",
      await_maker: "Waiting for maker",
      take_sent: "Waiting for maker",
      open: "Waiting for maker",
      verifying: "Verifying maker signature",
      verifying_maker: "Verifying maker signature",
      verifying_signature: "Verifying maker signature",
      await_sig: "Verifying maker signature",
      preparing: "Preparing swap file",
      preparing_swap: "Preparing swap file",
      await_prepare: "Preparing swap file",
      exchanging: "Exchanging bundle",
      exchanging_bundle: "Exchanging bundle",
      bundle_sent: "Exchanging bundle",
      await_checked: "Waiting for maker to approve & deposit",
      verified: "Check line verified ✓",
      checked: "Check line verified ✓",
      finished: "Check line verified ✓",
      complete: "Check line verified ✓",
      done: "Check line verified ✓",
      cancelled: "Cancelled",
      canceled: "Cancelled",
      failed: "Failed",
      error: "Failed",
      stopped: "Failed",
      declined: "Failed",
      expired: "Failed",
      timeout: "Failed",
    };
    return Object.prototype.hasOwnProperty.call(map, st) ? map[st] : "Waiting for maker";
  }

  function normalizeHandoverSession(raw, prev) {
    const s = raw && typeof raw === "object" ? raw : {};
    const p = prev && typeof prev === "object" ? prev : {};
    const chainRaw = safeText(s.chain_family || p.chain_family || "", 16).toLowerCase();
    const chainFamily = chainRaw === "sol" || chainRaw === "solana" ? "sol" : "evm";
    const checkRaw = typeof s.check_line === "string" ? s.check_line : typeof p.check_line === "string" ? p.check_line : "";
    const checkFormatted = formatCheckLine(checkRaw);
    const verified = s.verified === true || (s.verified === undefined && p.verified === true);
    return {
      offer_id: safeText(s.offer_id || p.offer_id || "", 64),
      role: safeText(s.role || p.role || "alice", 16) || "alice",
      chain_family: chainFamily,
      state: safeText(s.state || p.state || "waiting_maker", 32) || "waiting_maker",
      step_label: safeText(s.step_label || "", 120),
      check_line: checkFormatted ? checkRaw.replace(/\s+/g, "").toLowerCase() : null,
      verified: verified === true,
      swap_id: safeText(s.swap_id || p.swap_id || "", 128) || null,
      error: safeText(s.error || "", 240) || null,
      updated_at: typeof s.updated_at === "number" && Number.isFinite(s.updated_at) ? s.updated_at : p.updated_at || null,
    };
  }

  /**
   * Sanitize untrusted text for safe textContent display using Unicode codepoint slicing.
   *
   * @param {unknown} value
   * @param {number} [maxLen=240]
   * @returns {string}
   */
  function safeText(value, maxLen) {
    const cap = typeof maxLen === "number" && maxLen > 0 ? maxLen : 240;
    if (value === null || value === undefined) return "";
    const cleaned = String(value).replace(UNSAFE_DISPLAY_RE, "").replace(/\s+/g, " ").trim();
    const cps = Array.from(cleaned);
    return cps.length > cap ? cps.slice(0, cap).join("") : cleaned;
  }

  /** Pure-BigInt base-units to trimmed decimal string formatter (zero float math). */
  function formatBaseUnits(rawUnits, decimals) {
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return "—";
    const str = typeof rawUnits === "bigint" ? rawUnits.toString() : typeof rawUnits === "string" ? rawUnits.trim() : "";
    if (!NONNEG_INT_RE.test(str)) return "—";
    const n = BigInt(str);
    if (decimals === 0) return n.toString();
    const scale = 10n ** BigInt(decimals);
    const whole = n / scale;
    const frac = (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : whole.toString();
  }

  /**
   * Pure-BigInt decimal string parser (zero IEEE-754 float math).
   * Strictly refuses scientific notation, signs, leading zeros, non-numeric garbage,
   * more than `decimals` fractional digits, zero (unless allowZero: true), and overflow.
   *
   * @param {string} raw
   * @param {number} decimals integer in 0..18
   * @param {{ allowZero?: boolean, maxBaseUnits?: bigint }} [opts]
   * @returns {{ ok: true, value: bigint, units: string } | { ok: false, error: string }}
   */
  function decimalToBaseUnits(raw, decimals, opts) {
    if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      return { ok: false, error: "Invalid asset decimal precision." };
    }
    if (typeof raw !== "string") {
      return { ok: false, error: "Amount must be a decimal string." };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: "Amount is required." };
    }
    if (/[eE]/.test(trimmed)) {
      return { ok: false, error: "Scientific notation is not allowed." };
    }
    if (trimmed.startsWith("-") || trimmed.startsWith("+")) {
      return { ok: false, error: "Amount must be a positive decimal without a sign." };
    }
    const m = DEC_RE.exec(trimmed);
    if (!m) {
      return { ok: false, error: "Enter a plain positive decimal amount (digits and optional dot)." };
    }
    const wholeStr = m[1];
    const fracStr = m[2] || "";
    if (wholeStr.length > MAX_DEC_INT_DIGITS) {
      return { ok: false, error: "Amount integer part is too large." };
    }
    if (fracStr.length > decimals) {
      return {
        ok: false,
        error: `Too many decimal places (maximum ${decimals} for this asset).`,
      };
    }
    const scale = 10n ** BigInt(decimals);
    const whole = BigInt(wholeStr);
    const frac = fracStr.length > 0 ? BigInt(fracStr.padEnd(decimals, "0")) : 0n;
    const value = whole * scale + frac;
    const allowZero = Boolean(opts && opts.allowZero === true);
    if (!allowZero && value <= 0n) {
      return { ok: false, error: "Amount must be greater than zero." };
    }
    if (opts && typeof opts.maxBaseUnits === "bigint" && value > opts.maxBaseUnits) {
      return { ok: false, error: "Amount exceeds the maximum cap for this pair." };
    }
    return { ok: true, value, units: value.toString() };
  }

  /** Format remaining seconds cleanly without floating-point fractions. */
  function formatExpiry(rawSeconds) {
    if (typeof rawSeconds !== "number" || !Number.isFinite(rawSeconds)) return "—";
    const s = Math.floor(rawSeconds);
    if (s <= 0) return "expired";
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
  }

  /** Build `GET /api/orderbook/snapshot` URL with only active non-empty filters. */
  function buildSnapshotUrl(filters) {
    const f = filters && typeof filters === "object" ? filters : {};
    const qs = new URLSearchParams();
    if (f.chain && f.chain !== "all") qs.set("chain", String(f.chain));
    if (f.network && f.network !== "all") qs.set("network", String(f.network));
    if (f.asset && f.asset !== "all") qs.set("asset", String(f.asset));
    const q = qs.toString();
    return q ? `/api/orderbook/snapshot?${q}` : "/api/orderbook/snapshot";
  }

  /** Normalize server `{ ok, view, maker }` or direct snapshot DTO into one uniform structure. */
  function normalizeSnapshotPayload(raw) {
    if (!raw || typeof raw !== "object") {
      return {
        pair: null,
        bids: [],
        asks: [],
        totals: null,
        mid_price_display: null,
        spread_bps: null,
        crossed: false,
        off_market_count: 0,
        warnings: [],
        maker: null,
        active_order: null,
      };
    }
    const view = raw.view && typeof raw.view === "object" ? raw.view : raw;
    const sides = view.sides && typeof view.sides === "object" ? view.sides : view;
    const keepAllowedOrder = (o) =>
      o &&
      typeof o === "object" &&
      !(isBtcRow(o) && !btcUiEnabled()) &&
      !(isBtcMainnet(o.chain, o.network) && !BTC_MAINNET_ENABLED) &&
      !isSolMainnet(o.chain, o.network) &&
      !(testNetworksHidden() && o.network !== "mainnet");
    const bids = (Array.isArray(sides.bids) ? sides.bids : []).filter(keepAllowedOrder);
    const asks = (Array.isArray(sides.asks) ? sides.asks : []).filter(keepAllowedOrder);
    const maker =
      raw.maker && typeof raw.maker === "object"
        ? raw.maker
        : view.maker && typeof view.maker === "object"
          ? view.maker
          : null;
    const activeOrder =
      raw.active_order && typeof raw.active_order === "object"
        ? raw.active_order
        : view.active_order && typeof view.active_order === "object"
          ? view.active_order
          : null;
    return {
      pair: view.pair && typeof view.pair === "object" ? view.pair : null,
      bids,
      asks,
      totals: view.totals && typeof view.totals === "object" ? view.totals : null,
      mid_price_display: typeof view.mid_price_display === "string" ? view.mid_price_display : null,
      spread_bps: typeof view.spread_bps === "number" && Number.isSafeInteger(view.spread_bps) ? view.spread_bps : null,
      crossed: view.crossed === true,
      off_market_count:
        typeof view.off_market_count === "number" && Number.isSafeInteger(view.off_market_count)
          ? view.off_market_count
          : 0,
      warnings: Array.isArray(view.warnings) ? view.warnings : [],
      maker,
      active_order: activeOrder,
    };
  }

  function defaultEl(doc) {
    return function el(tag, attrs, ...kids) {
      const e = doc.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "class") e.className = v;
        else if (k === "text") e.textContent = String(v);
        else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
        else if (k === "dataset") Object.assign(e.dataset, v);
        else e.setAttribute(k, v === true ? "" : String(v));
      }
      for (const c of kids.flat(Infinity)) {
        if (c === null || c === undefined || c === false) continue;
        e.appendChild(typeof c === "string" || typeof c === "number" ? doc.createTextNode(String(c)) : c);
      }
      return e;
    };
  }

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function shortId(id) {
    const s = safeText(id, 64);
    if (s.length <= 16) return s || "—";
    return `${s.slice(0, 8)}…${s.slice(-6)}`;
  }

  function assetClass(asset) {
    const a = String(asset || "").toUpperCase();
    if (a === "POL") return "pol";
    if (a === "BNB") return "bnb";
    if (a === "USDT") return "usdt";
    if (a === "USDC") return "usdc";
    if (a === "SOL") return "sol";
    if (a === "BTC") return "btc";
    return "eth";
  }

  // Solana mainnet is open in 0.4.0: its program is pinned (SOL_PINNED_PROGRAMS.mainnet), and the server still refuses an order
  // or drops a row while it is not (lib/orderbook-view.js, lib/orderbook-routes.js), so this screen no longer blocks it on its own.
  // Set to true to lock the screen again for a build whose program is not pinned.
  const SOL_MAINNET_LOCKED = false;
  function isSolMainnet(chain, network) {
    return SOL_MAINNET_LOCKED && chain === "sol" && network === "mainnet";
  }

  function isBtcMainnet(chain, network) {
    return chain === "btc" && network === "mainnet";
  }

  function isUsdtDisallowed(chain, network, asset) {
    return chain === "sol" && asset === "USDT" && network !== "mainnet";
  }

  function isAssetDisallowedForChain(chain, asset) {
    const c = String(chain || "").toLowerCase();
    const a = String(asset || "").toUpperCase();
    if (c === "btc") return a !== "BTC";
    if (a === "BTC") return c !== "btc";
    if (c === "sol") return a !== "SOL" && a !== "USDT" && a !== "USDC";
    if (c === "base") return a !== "ETH" && a !== "USDC";
    if (c === "eth" || c === "optimism" || c === "arbitrum") return a !== "ETH" && a !== "USDT" && a !== "USDC";
    if (c === "polygon") return a !== "POL" && a !== "USDT" && a !== "USDC";
    if (c === "bsc") return a !== "BNB" && a !== "USDT" && a !== "USDC";
    return false;
  }

  function defaultAssetsFor(chain, network) {
    const all = rawAssetsFor(chain, network);
    return chain === "sol" && !solUsdtUiEnabled() ? all.filter((a) => a !== "USDT") : all;
  }

  function rawAssetsFor(chain, network) {
    const key = `${chain}:${network}`;
    if (Object.prototype.hasOwnProperty.call(NETWORK_ASSETS, key)) {
      return NETWORK_ASSETS[key];
    }
    if (chain === "btc") return ["BTC"];
    if (chain === "sol") return ["SOL", "USDC"];
    if (chain === "polygon") return ["POL", "USDC"];
    if (chain === "bsc") return ["BNB", "USDT", "USDC"];
    return ["ETH", "USDC"];
  }

  function filterNetworkOptionsFor(chain) {
    if (chain === "btc") {
      return [
        ["", "All"],
        ["mainnet", BTC_MAINNET_ENABLED ? "BTC (Mainnet)" : "BTC (Mainnet — disabled)", !BTC_MAINNET_ENABLED],
        ["signet", "BTC (Signet)"],
        ["regtest", "BTC (Regtest)"],
      ];
    }
    if (chain === "sol") {
      return [
        ["", "All"],
        ["devnet", "devnet"],
        ["localnet", "localnet"],
        ["mainnet", "mainnet", SOL_MAINNET_LOCKED],
      ];
    }
    if (chain === "eth" || chain === "base" || chain === "optimism" || chain === "arbitrum") {
      return [
        ["", "All"],
        ["mainnet", "mainnet"],
        ["sepolia", "sepolia"],
      ];
    }
    if (chain === "polygon") {
      return [
        ["", "All"],
        ["mainnet", "mainnet"],
        ["amoy", "amoy"],
      ];
    }
    if (chain === "bsc") {
      return [
        ["", "All"],
        ["mainnet", "mainnet"],
        ["testnet", "testnet"],
      ];
    }
    return [
      ["", "All"],
      ["mainnet", "mainnet"],
      ["sepolia", "sepolia"],
      ...(evmL2UiEnabled() ? [["amoy", "amoy"], ["testnet", "testnet"]] : []),
      ["devnet", "devnet"],
      ["localnet", "localnet"],
      ...(btcUiEnabled() ? [["signet", "BTC (Signet)"], ["regtest", "BTC (Regtest)"]] : []),
    ];
  }

  function filterAssetOptionsFor(chain) {
    if (chain === "btc") return [["", "All"], ["BTC", "BTC"]];
    // in the release the dollar coin comes first: one price in dollars is read the same on all chains
    if (chain === "eth" || chain === "optimism" || chain === "arbitrum") {
      return testNetworksHidden()
        ? [["", "All"], ["USDC", "USDC"], ["ETH", "ETH"], ["USDT", "USDT"]]
        : [["", "All"], ["ETH", "ETH"], ["USDT", "USDT"], ["USDC", "USDC"]];
    }
    if (chain === "base") {
      return testNetworksHidden()
        ? [["", "All"], ["USDC", "USDC"], ["ETH", "ETH"]]
        : [["", "All"], ["ETH", "ETH"], ["USDC", "USDC"]];
    }
    if (chain === "polygon") {
      return testNetworksHidden()
        ? [["", "All"], ["USDC", "USDC"], ["POL", "POL"], ["USDT", "USDT"]]
        : [["", "All"], ["POL", "POL"], ["USDT", "USDT"], ["USDC", "USDC"]];
    }
    if (chain === "bsc") {
      return testNetworksHidden()
        ? [["", "All"], ["USDC", "USDC"], ["BNB", "BNB"], ["USDT", "USDT"]]
        : [["", "All"], ["BNB", "BNB"], ["USDT", "USDT"], ["USDC", "USDC"]];
    }
    if (chain === "sol") {
      return testNetworksHidden()
        ? [["", "All"], ["USDC", "USDC"], ["SOL", "SOL"], ...(solUsdtUiEnabled() ? [["USDT", "USDT"]] : [])]
        : [["", "All"], ["SOL", "SOL"], ["USDC", "USDC"], ...(solUsdtUiEnabled() ? [["USDT", "USDT"]] : [])];
    }
    // all chains: in the release the dollar coin is listed first, the way it is on each chain
    const all = ALL_ASSETS.filter(
      (a) => (a !== "BTC" || btcUiEnabled()) && ((a !== "POL" && a !== "BNB") || evmL2UiEnabled()),
    );
    return [["", "All"], ...(testNetworksHidden() ? [...all.filter((a) => a === "USDC"), ...all.filter((a) => a !== "USDC")] : all).map((a) => [a, a])];
  }

  function postNetworkLabel(chain, network) {
    if (chain === "btc") {
      if (network === "signet") return "BTC (Signet)";
      if (network === "regtest") return "BTC (Regtest)";
      if (network === "mainnet") return BTC_MAINNET_ENABLED ? "BTC (Mainnet)" : "BTC (Mainnet — disabled)";
    }
    if (chain === "sol" && network === "mainnet" && SOL_MAINNET_LOCKED) {
      return "mainnet (disabled)";
    }
    return network;
  }

  /**
   * Build a strictly sanitized, fail-closed two-sided Bitcoin panel handoff payload matching
   * `btc-panel.js::fillFromInvitePayload`. Returns `null` for non-BTC, invalid side, invalid/zero
   * amounts, or disabled Mainnet quotes.
   *
   * Role mapping (zero inversion):
   * - `side === "buy-noid"`: Maker is Bob (buying NOID with BTC) -> Taker is Alice (`taker_role: "alice"`),
   *   mapping maker identifiers into `fields.bob_noid` / `fields.bob_btc_pubkey` / `bob_pubkey`.
   * - `side === "sell-noid"`: Maker is Alice (selling NOID for BTC) -> Taker is Bob (`taker_role: "bob"`),
   *   mapping maker identifiers into `fields.alice_noid` / `fields.alice_btc_pubkey` / `alice_pubkey`
   *   (never populating `bob_noid` / `bob_btc_pubkey` / `bob_pubkey`).
   *
   * @param {object} order
   * @returns {object | null}
   */
  function buildBtcHandoffPayload(order) {
    if (!order || typeof order !== "object") return null;
    const side = order.side === "buy-noid" || order.side === "sell-noid" ? order.side : null;
    if (!side) return null;
    const chain = safeText(order.chain || "", 16).toLowerCase();
    const network = safeText(order.network || "", 16).toLowerCase();
    const asset = safeText(order.asset || "", 16).toUpperCase();
    if (chain !== "btc" || asset !== "BTC") return null;
    if (network === "mainnet" && !BTC_MAINNET_ENABLED) return null;
    if (network !== "mainnet" && network !== "signet" && network !== "regtest") return null;

    const profile =
      network === "mainnet"
        ? "btc-mainnet"
        : network === "regtest"
          ? "btc-regtest"
          : "btc-signet";
    const noidMicroRaw = order.noid_micro !== undefined && order.noid_micro !== null ? String(order.noid_micro).trim() : "";
    const satsRaw = order.quote_units !== undefined && order.quote_units !== null ? String(order.quote_units).trim() : "";
    if (!POSITIVE_INT_RE.test(noidMicroRaw) || !POSITIVE_INT_RE.test(satsRaw)) return null;
    const noidMicro = noidMicroRaw;
    const btcSats = satsRaw;

    const noidAmount = formatBaseUnits(noidMicro, ASSET_DECIMALS.NOID);
    const btcAmount = formatBaseUnits(btcSats, ASSET_DECIMALS.BTC);
    if (!noidAmount || noidAmount === "—" || !btcAmount || btcAmount === "—") return null;

    const isBuyNoid = side === "buy-noid";
    const takerRole = isBuyNoid ? "alice" : "bob";

    const makerNoid = safeText(
      order.maker_noid || (isBuyNoid ? order.bob_noid : order.alice_noid) || "",
      96,
    );
    const rawPub = safeText(
      order.btc_pubkey ||
        (isBuyNoid ? order.bob_btc_pubkey : order.alice_btc_pubkey) ||
        (typeof order.maker_quote_addr === "string" && BTC_PUBKEY_HEX_RE.test(order.maker_quote_addr.trim())
          ? order.maker_quote_addr.trim()
          : ""),
      66,
    );
    const btcPubkey = BTC_PUBKEY_HEX_RE.test(rawPub) ? rawPub : "";

    const addrRe =
      network === "mainnet"
        ? BTC_MAINNET_BECH32_RE
        : network === "regtest"
          ? BTC_REGTEST_BECH32_RE
          : BTC_SIGNET_BECH32_RE;
    const rawAddr = safeText(
      order.btc_address ||
        (typeof order.maker_quote_addr === "string" && addrRe.test(order.maker_quote_addr.trim())
          ? order.maker_quote_addr.trim()
          : ""),
      90,
    );
    const btcAddress = addrRe.test(rawAddr) ? rawAddr : "";

    const inviteCode =
      typeof order.invite === "string" && order.invite.trim().startsWith("no1dinv1:")
        ? safeText(order.invite.trim(), 2048)
        : "";

    const roleFields = isBuyNoid
      ? {
          ...(makerNoid ? { bob_noid: makerNoid } : {}),
          ...(btcPubkey ? { bob_btc_pubkey: btcPubkey } : {}),
        }
      : {
          ...(makerNoid ? { alice_noid: makerNoid } : {}),
          ...(btcPubkey ? { alice_btc_pubkey: btcPubkey } : {}),
        };

    const fields = {
      profile,
      network,
      asset: "BTC",
      taker_role: takerRole,
      noid_amount: noidAmount,
      btc_amount: btcAmount,
      noid_micronoid: noidMicro,
      btc_sats: btcSats,
      ...roleFields,
      ...(btcAddress ? { btc_address: btcAddress } : {}),
      ...(inviteCode ? { code: inviteCode } : {}),
    };

    const topPubFields = btcPubkey
      ? isBuyNoid
        ? { bob_pubkey: btcPubkey, btc_pubkey: btcPubkey }
        : { alice_pubkey: btcPubkey, btc_pubkey: btcPubkey }
      : {};

    return {
      ok: true,
      chain: "bitcoin",
      network,
      profile,
      asset: "BTC",
      side,
      taker_role: takerRole,
      ...(inviteCode ? { code: inviteCode, canonicalCode: inviteCode } : {}),
      noid_amount: noidAmount,
      btc_amount: btcAmount,
      ...topPubFields,
      ...(btcAddress ? { btc_address: btcAddress } : {}),
      fields,
    };
  }

  /**
   * Create a self-contained Two-Sided Orderbook Panel controller mounted into `opts.root`.
   *
   * @param {object} opts
   * @param {Element} opts.root mount element (e.g. `#ob-root`)
   * @param {Element} [opts.toggleBtn] optional toggle button (e.g. `#orderbook-toggle`)
   * @param {Document} [opts.doc] document object (defaults to global document)
   * @param {Function} [opts.el] DOM element builder
   * @param {Function} [opts.fetchFn] fetch implementation (defaults to global fetch)
   * @param {Function} [opts.getToken] returns current x-swap-token string
   * @param {Function} [opts.getDefaultAddresses] returns optional `{ noid, eth, sol }` defaults
   * @param {Function} [opts.toast] optional confirmation toast callback
   * @param {object} [opts.clipboard] optional clipboard adapter `{ writeText(s) }`
   */
  function createPanel(opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    /** The coin's mark (a small solid shape, hidden from a screen reader) or nothing when the page has no glyph helper or the coin has none. */
    const coinMark = (coin) => (typeof o.coinGlyph === "function" ? o.coinGlyph(coin, "sm") : null);
    /** The chain's mark (guarded if absent so tests without chainGlyph still render cleanly). */
    const chainMark = (chain, size = "sm") => {
      const fn =
        (typeof o.chainGlyph === "function" && o.chainGlyph) ||
        (typeof window !== "undefined" && window.NoidActions && typeof window.NoidActions.chainGlyph === "function" && window.NoidActions.chainGlyph) ||
        (typeof globalThis !== "undefined" && globalThis.NoidActions && typeof globalThis.NoidActions.chainGlyph === "function" && globalThis.NoidActions.chainGlyph) ||
        null;
      return fn ? fn(chain, size) : null;
    };
    const doc = o.doc || (typeof document !== "undefined" ? document : null);
    if (!doc) throw new Error("createPanel requires a document");
    const root = o.root;
    if (!root) throw new Error("createPanel requires a root element");
    const rawEl = typeof o.el === "function" ? o.el : defaultEl(doc);
    const el = (tag, attrs, ...kids) => rawEl(tag, attrs, ...kids.flat(Infinity));
    const fetchFn = typeof o.fetchFn === "function" ? o.fetchFn : typeof fetch === "function" ? fetch : null;
    const getToken = typeof o.getToken === "function" ? o.getToken : () => (o.token ? String(o.token) : "");
    const getDefaultAddresses = typeof o.getDefaultAddresses === "function" ? o.getDefaultAddresses : () => ({});
    const toast = typeof o.toast === "function" ? o.toast : () => {};
    const clipboard = o.clipboard || (typeof navigator !== "undefined" && navigator.clipboard ? navigator.clipboard : null);
    // the shareable offer card: optional (the page loads lib/offercard.js before this file); without it no card control is drawn
    const offerCard =
      o.offerCard && typeof o.offerCard.formatOfferCard === "function" && typeof o.offerCard.previewOfferCard === "function"
        ? o.offerCard
        : typeof globalThis !== "undefined" && globalThis.NoidOfferCard && typeof globalThis.NoidOfferCard.previewOfferCard === "function"
          ? globalThis.NoidOfferCard
          : null;
    const handoverPollMs =
      typeof o.handoverPollMs === "number" && Number.isFinite(o.handoverPollMs) && o.handoverPollMs >= 10
        ? Math.floor(o.handoverPollMs)
        : HANDOVER_POLL_MS_DEFAULT;
    const setTimeoutFn = typeof o.setTimeoutFn === "function" ? o.setTimeoutFn : typeof setTimeout === "function" ? setTimeout : null;
    // the take's words (lib/takeview.js): optional; without it no Take control is drawn
    const TV =
      o.takeView && typeof o.takeView.takeModel === "function"
        ? o.takeView
        : typeof globalThis !== "undefined" && globalThis.NoidTakeView && typeof globalThis.NoidTakeView.takeModel === "function"
          ? globalThis.NoidTakeView
          : null;
    const nowS = typeof o.nowFn === "function" ? () => o.nowFn() : () => Math.floor(Date.now() / 1000);
    const takePollMs = typeof o.takePollMs === "number" && Number.isFinite(o.takePollMs) && o.takePollMs >= 10 ? Math.floor(o.takePollMs) : 2000;
    const clearTimeoutFn = typeof o.clearTimeoutFn === "function" ? o.clearTimeoutFn : typeof clearTimeout === "function" ? clearTimeout : null;

    const state = {
      open: !root.hidden,
      tab: "all", // "all" | "buy-noid" | "sell-noid"
      filters: { chain: "", network: "", asset: "" },
      loading: false,
      loadedOnce: false, // a snapshot came in once: later reads keep the drawn offers on screen while they run
      error: null,
      statusMsg: null,
      noticeMsg: null,
      snapshot: normalizeSnapshotPayload(null),
      drawerOpen: false,
      busy: false,
      form: {
        side: "buy-noid",
        chain: "eth",
        network: testNetworksHidden() ? "mainnet" : "sepolia",
        asset: testNetworksHidden() ? "USDC" : "ETH", // in the release the dollar coin is the one a price is read in, so it is the first choice
        noid_amount: "",
        quote_amount: "",
        maker_noid: "",
        maker_quote_addr: "",
        note: "",
      },
      formError: null,
      card: { open: false, draft: "", result: null }, // the read-only card review: { ok:true, review } | { ok:false, reason }; nothing else reads it
      preview: null, // { data, requestOrder }
      posted: [], // session posted orders: [{ order_id, pub, status, side, chain, network, asset, noid_display, quote_display }]
      handoverReview: null, // explicit pre-handshake terms confirmation state (never auto-starts!)
      handoverSession: null, // live handover session DTO from /api/orderbook/handover/*
      handoverContext: null, // { order, invite, noidDisplay, quoteDisplay, asset, chain } for manual fallback
      handoverCancelling: false,
      handoverPollError: null,
      take: null, // the v2 take dialog: { row, mode: "review"|"live", loading, review, model, refusal, confirmed, busy, fill, fillError, view }
      liveTakes: [], // takes in progress (from /api/orderbook/v2/takes), for the strip that brings the dialog back
    };

    let refreshSeq = 0;
    let reviewSeq = 0;
    let handoverSeq = 0;
    let handoverPollTimer = null;
    let handoverPollErrors = 0;
    let takeSeq = 0;
    let takePollTimer = null;
    let takeTickTimer = null;
    let takeCountdownNode = null;

    function rehydrateActiveOrder(active) {
      if (!active || typeof active !== "object" || active.expired === true) return;
      const orderId = safeText(active.d || active.order_id || "", 64);
      if (!orderId) return;
      const asset = safeText(active.asset || "", 16).toUpperCase();
      const quoteDec = quoteDecimalsFor(active.chain, asset) || 6;
      const rawStatus = safeText(active.status || "open", 24);
      let status;
      if (rawStatus === "closed" && (active.pending === true || active.published_status !== "closed")) {
        status = "withdraw-pending";
      } else if (rawStatus === "closed") {
        status = "withdrawn";
      } else if (rawStatus === "open" && (active.pending === true || active.published_status !== "open")) {
        status = "post-pending";
      } else {
        status = rawStatus || "open";
      }
      const entry = {
        order_id: orderId,
        pub: safeText(active.pub || active.pubkey || "", 64),
        status,
        side: safeText(active.side || "buy-noid", 16),
        chain: safeText(active.chain || "", 16),
        network: safeText(active.network || "", 16),
        asset,
        noid_display: active.noid_display
          ? safeText(active.noid_display, 32)
          : formatBaseUnits(active.noid_micro, ASSET_DECIMALS.NOID),
        quote_display: active.quote_display
          ? safeText(active.quote_display, 32)
          : formatBaseUnits(active.quote_units, quoteDec),
      };
      const idx = state.posted.findIndex((x) => x.order_id === orderId);
      if (idx >= 0) state.posted[idx] = { ...state.posted[idx], ...entry };
      else state.posted.unshift(entry);
    }

    function prefillAddressesIfEmpty() {
      const defaults = getDefaultAddresses() || {};
      if (!state.form.maker_noid && typeof defaults.noid === "string" && defaults.noid) {
        state.form.maker_noid = defaults.noid;
      }
      if (!state.form.maker_quote_addr) {
        if (EVM_CHAINS.has(state.form.chain) && typeof defaults.eth === "string" && defaults.eth) {
          state.form.maker_quote_addr = defaults.eth;
        } else if (state.form.chain === "sol" && typeof defaults.sol === "string" && defaults.sol) {
          state.form.maker_quote_addr = defaults.sol;
        } else if (state.form.chain === "btc" && typeof defaults.btc === "string" && defaults.btc) {
          state.form.maker_quote_addr = defaults.btc;
        }
      }
    }

    function resolveBtcPanel() {
      if (o.btcPanel && typeof o.btcPanel.openWithInvite === "function") return o.btcPanel;
      if (doc && doc.defaultView && doc.defaultView.NoidBtcPanel && typeof doc.defaultView.NoidBtcPanel.openWithInvite === "function") {
        return doc.defaultView.NoidBtcPanel;
      }
      if (typeof window !== "undefined" && window && window.NoidBtcPanel && typeof window.NoidBtcPanel.openWithInvite === "function") {
        return window.NoidBtcPanel;
      }
      if (typeof globalThis !== "undefined" && globalThis && globalThis.NoidBtcPanel && typeof globalThis.NoidBtcPanel.openWithInvite === "function") {
        return globalThis.NoidBtcPanel;
      }
      return null;
    }

    async function takeBtcQuote(order) {
      const payload = buildBtcHandoffPayload(order);
      if (!payload) {
        state.error = "Bitcoin Mainnet is disabled (fail-closed) or quote parameters are invalid.";
        render();
        return { ok: false, error: state.error };
      }
      state.error = null;
      const roleDesc =
        payload.taker_role === "bob" ? "Bob (buy NOID / lock BTC)" : "Alice (sell NOID / claim BTC)";
      if (typeof o.onTakeBtcQuote === "function") {
        await o.onTakeBtcQuote(payload, order);
        state.statusMsg = `Loaded Bitcoin quote into Bitcoin swap panel as ${roleDesc}.`;
        toast("Opened in Bitcoin panel");
        render();
        return { ok: true, payload };
      }
      const btcPanel = resolveBtcPanel();
      if (btcPanel) {
        await btcPanel.openWithInvite(payload);
        state.statusMsg = `Loaded Bitcoin quote into Bitcoin swap panel as ${roleDesc}.`;
        toast("Opened in Bitcoin panel");
        render();
        return { ok: true, payload };
      }
      state.noticeMsg = "Open the Bitcoin panel to start this BTC swap.";
      render();
      return { ok: false, error: state.noticeMsg, payload };
    }

    // "Post an offer" in the program: an offer is posted from the swap the person has prepared (its card carries the invitation, which is what lets another person take it with one click and what
    // the public offers board on the website reads), so this opens New swap on the offer side instead of a second form that would post a listing nobody can take.
    async function postViaSwap() {
      state.error = null;
      try {
        const r = await o.onPostOffer();
        if (r && r.ok === false) {
          state.error = safeText(r.error || "New swap could not be opened.", 240);
          render();
        }
        return r || { ok: true };
      } catch {
        state.error = "New swap could not be opened.";
        render();
        return { ok: false, error: state.error };
      }
    }

    // "Take this offer" (Ethereum and Solana rows): the offer already carries the poster's invitation code, so this hands that code to the New swap form, which reads it the way a pasted code is read.
    // Nothing is sent, nothing is started here: the person still checks every value on the form and confirms there.
    async function takeOffer(order, inviteCode) {
      if (order && order.side === "sell-noid") {
        state.error = "Direct one-click take is only available for Sell NOID offers (maker buying NOID). Copy the invitation or start a new swap for a Buy NOID offer.";
        render();
        return { ok: false, error: state.error };
      }
      if (order && order.chain && order.asset && isAssetDisallowedForChain(order.chain, order.asset)) {
        const cKey = safeText(order.chain, 16).toLowerCase();
        const aKey = safeText(order.asset, 16).toUpperCase();
        state.error = `${aKey} is not supported on ${CHAIN_LABELS[cKey] || cKey}.`;
        render();
        return { ok: false, error: state.error };
      }
      const code = safeText(inviteCode, 2048);
      if (!code || typeof o.onTakeOffer !== "function") {
        state.error = "Copy the invitation and paste it into New swap.";
        render();
        return { ok: false, error: state.error };
      }
      state.error = null;
      try {
        const r = await o.onTakeOffer(code, order);
        if (r && r.ok === false) {
          state.error = safeText(r.error || "The offer could not be opened. Copy the invitation and paste it into New swap.", 240);
          render();
        }
        return r || { ok: true };
      } catch {
        state.error = "The offer could not be opened. Copy the invitation and paste it into New swap.";
        render();
        return { ok: false, error: state.error };
      }
    }

    function stopHandoverPoll() {
      if (handoverPollTimer !== null && clearTimeoutFn) {
        clearTimeoutFn(handoverPollTimer);
      }
      handoverPollTimer = null;
    }

    function scheduleHandoverPoll(seq) {
      stopHandoverPoll();
      if (!setTimeoutFn || !state.open || seq !== handoverSeq) return;
      if (!state.handoverSession || isHandoverTerminal(state.handoverSession)) return;
      handoverPollTimer = setTimeoutFn(() => {
        handoverPollTimer = null;
        return pollHandoverStatus(seq);
      }, handoverPollMs);
    }

    async function pollHandoverStatus(expectedSeq) {
      const seq = expectedSeq === undefined ? handoverSeq : expectedSeq;
      if (!state.open || seq !== handoverSeq || !state.handoverSession || isHandoverTerminal(state.handoverSession)) {
        stopHandoverPoll();
        return null;
      }
      const offerId = state.handoverSession.offer_id;
      if (!offerId) {
        stopHandoverPoll();
        return null;
      }
      try {
        const res = await apiRequest(`/api/orderbook/handover/status?offer_id=${encodeURIComponent(offerId)}`, {
          method: "GET",
        });
        if (!state.open || seq !== handoverSeq || !state.handoverSession) {
          stopHandoverPoll();
          return null;
        }
        const list = Array.isArray(res && res.sessions) ? res.sessions : res && res.session ? [res.session] : [];
        const matched =
          list.find((s) => s && typeof s === "object" && safeText(s.offer_id || "", 64) === offerId) ||
          (list.length === 1 && list[0] && typeof list[0] === "object" ? list[0] : null);
        if (matched) {
          state.handoverSession = normalizeHandoverSession(matched, state.handoverSession);
        }
        handoverPollErrors = 0;
        state.handoverPollError = null;
        render();
        if (isHandoverTerminal(state.handoverSession)) {
          stopHandoverPoll();
        } else {
          scheduleHandoverPoll(seq);
        }
        return state.handoverSession;
      } catch (e) {
        if (!state.open || seq !== handoverSeq || !state.handoverSession) {
          stopHandoverPoll();
          return null;
        }
        handoverPollErrors += 1;
        state.handoverPollError = safeText((e && e.message) || "Could not refresh handshake status.", 240);
        render();
        if (handoverPollErrors >= 5) {
          stopHandoverPoll();
        } else {
          scheduleHandoverPoll(seq);
        }
        return null;
      }
    }

    /**
     * Open the explicit pre-handshake terms review panel (#ob-handover-review).
     * Never sends POST /api/orderbook/handover/take until the user clicks "Confirm & Start Handshake".
     */
    async function openHandoverReview(order, inviteCode) {
      if (!order || order.side === "sell-noid" || (order.side && order.side !== "buy-noid")) {
        state.error = "Direct one-click take is only available for Sell NOID offers (maker buying NOID). Copy the invitation or start a new swap for a Buy NOID offer.";
        render();
        return { ok: false, error: state.error };
      }
      const chain = safeText(order.chain || "", 16).toLowerCase();
      if (chain === "btc") {
        state.error = "Automatic encrypted handover is not available for Bitcoin offers.";
        render();
        return { ok: false, error: state.error };
      }
      if (order.asset && isAssetDisallowedForChain(chain, order.asset)) {
        const aKey = safeText(order.asset, 16).toUpperCase();
        state.error = `${aKey} is not supported on ${CHAIN_LABELS[chain] || chain}.`;
        render();
        return { ok: false, error: state.error };
      }
      const cap = validHandover(order);
      const code = safeText(inviteCode, 2048);
      if (!cap || !code) {
        return takeOffer(order, inviteCode);
      }

      const seq = ++reviewSeq;
      const orderIsSol = chain === "sol";
      const orderNetwork = safeText(order.network || "", 24).toLowerCase();
      const asset = safeText(order.asset || "", 16).toUpperCase();
      const quoteDecimals = quoteDecimalsFor(chain, asset);
      const noidDisplay =
        order.noid_display || order.noid_amount
          ? safeText(order.noid_display || order.noid_amount, 48)
          : order.noid_micro !== undefined && order.noid_micro !== null
            ? formatBaseUnits(String(order.noid_micro), ASSET_DECIMALS.NOID)
            : "—";
      const quoteDisplay =
        order.quote_display || order.quote_amount
          ? safeText(order.quote_display || order.quote_amount, 48)
          : order.quote_units !== undefined && order.quote_units !== null && quoteDecimals !== null
            ? formatBaseUnits(String(order.quote_units), quoteDecimals)
            : "—";
      const network = safeText(order.network || "", 24);
      const orderMakerNoid = safeText(order.maker_noid || "", 96);
      const orderMakerQuote = safeText(order.maker_quote_addr || "", 96);
      const fallbackContract = safeText(order.contract || order.program || "", 96);

      const rev = {
        seq,
        order,
        orderIsSol,
        solPayout: "",
        offerId: resolveHandoverOfferId(order),
        invite: code,
        handover: cap,
        chain,
        network,
        asset,
        noidDisplay,
        quoteDisplay,
        bobNoid: orderMakerNoid,
        bobSender: orderMakerQuote,
        programOrContract: fallbackContract,
        programLabel: orderIsSol ? "Verified program" : "Verified contract",
        freezeWarning: issuerFreezeDetailFor(chain, asset),
        verified: false,
        mainnetBlocked: false,
        loading: Boolean(fetchFn),
        busy: false,
        parseError: null,
        mismatch: null,
        submitError: null,
      };
      state.error = null;
      state.handoverReview = rev;
      render();

      if (!fetchFn) {
        rev.verified = false;
        rev.parseError = "Invitation could not be verified by the server — use manual file mode.";
        render();
        return { ok: false, error: rev.parseError, review: rev };
      }

      try {
        const res = await apiRequest("/api/invitation/parse", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code }),
        });
        if (!state.open || seq !== reviewSeq || !state.handoverReview) return { ok: false, stale: true };
        if (!res || res.ok === false) {
          rev.loading = false;
          rev.verified = false;
          rev.parseError = safeText((res && res.error) || "Invitation code could not be verified.", 240);
          render();
          return { ok: false, error: rev.parseError };
        }
        const f = res.fields && typeof res.fields === "object" ? res.fields : {};
        const invObj = res.invite && typeof res.invite === "object" ? res.invite : {};
        if (res.chain === "bitcoin" || f.v === 4) {
          rev.loading = false;
          rev.verified = false;
          rev.mismatch = "Bitcoin invitations do not support automatic encrypted handover.";
          render();
          return { ok: false, error: rev.mismatch };
        }
        const inviteIsSol = res.chain === "solana" || f.v === 3;
        if (orderIsSol !== inviteIsSol) {
          rev.mismatch = "Invitation chain does not match this offer listing — refusing automatic handshake.";
        }
        const isSol = inviteIsSol;
        let parsedNoidStr = "";
        let parsedQuoteStr = "";
        let parsedAsset = "";
        if (isSol) {
          rev.chain = "sol";
          rev.programLabel = "Verified program";
          rev.bobNoid = safeText(f.bob_noid || invObj.bob_noid || rev.bobNoid, 96);
          rev.bobSender = safeText(f.bob_sol || invObj.bob_sol || rev.bobSender, 96);
          rev.programOrContract = safeText(f.program || f.program_id || invObj.program || rev.programOrContract, 96);
          parsedNoidStr = safeText(f.noid_amount || f.noidAmount || "", 48);
          parsedQuoteStr = safeText(f.sol_amount || f.solAmount || "", 48);
          parsedAsset = safeText(res.asset || f.asset || "", 16).toUpperCase();
          if (parsedNoidStr) rev.noidDisplay = parsedNoidStr;
          if (parsedQuoteStr) rev.quoteDisplay = parsedQuoteStr;
          if (parsedAsset) rev.asset = parsedAsset;
          const parsedSolNet = safeText(res.network || f.network || "", 24).toLowerCase();
          if (parsedSolNet) rev.network = parsedSolNet;
          if (!rev.mismatch && (!parsedSolNet || !orderNetwork || parsedSolNet !== orderNetwork)) {
            rev.parseError = "Invitation network does not match this offer listing — refusing automatic handshake.";
          }
          rev.freezeWarning =
            safeText(res.freezeWarning || f.freeze_warning || "", 240) ||
            issuerFreezeDetailFor(rev.chain, rev.asset);
          rev.mainnetBlocked = res.mainnetBlocked === true;
        } else {
          const prof = safeText(f.profile || "", 32).toLowerCase();
          const evmSpec = Object.prototype.hasOwnProperty.call(EVM_PROFILE_TO_CHAIN_NET, prof)
            ? EVM_PROFILE_TO_CHAIN_NET[prof]
            : null;
          if (evmSpec) {
            rev.chain = evmSpec.chain;
            rev.network = evmSpec.network;
          }
          rev.programLabel = "Verified contract";
          rev.bobNoid = safeText(f.bob_noid || rev.bobNoid, 96);
          rev.bobSender = safeText(f.bob_eth || rev.bobSender, 96);
          rev.programOrContract = safeText(f.contract || rev.programOrContract, 96);
          parsedNoidStr = safeText(f.noid_amount || "", 48);
          parsedQuoteStr = safeText(f.token_amount || f.eth_amount || "", 48);
          parsedAsset = safeText(f.eth_asset || "", 16).toUpperCase() || (evmSpec ? evmSpec.nativeAsset : "");
          if (parsedNoidStr) rev.noidDisplay = parsedNoidStr;
          if (parsedQuoteStr) rev.quoteDisplay = parsedQuoteStr;
          if (parsedAsset) rev.asset = parsedAsset;
          if (!rev.mismatch) {
            if (!evmSpec) {
              rev.parseError = "Invitation network profile is unsupported or unrecognized — refusing automatic handshake.";
            } else if (!chain || evmSpec.chain !== chain) {
              rev.parseError = "Invitation chain does not match this offer listing — refusing automatic handshake.";
            } else if (!orderNetwork || evmSpec.network !== orderNetwork) {
              rev.parseError = "Invitation network does not match this offer listing — refusing automatic handshake.";
            }
          }
          rev.freezeWarning = issuerFreezeDetailFor(rev.chain, rev.asset);
          rev.mainnetBlocked = false;
        }
        const noidMismatch = Boolean(orderMakerNoid && rev.bobNoid && orderMakerNoid !== rev.bobNoid);
        const senderMismatch = Boolean(
          orderMakerQuote &&
            rev.bobSender &&
            (isSol ? orderMakerQuote !== rev.bobSender : orderMakerQuote.toLowerCase() !== rev.bobSender.toLowerCase()),
        );
        const assetMismatch = Boolean(asset && parsedAsset && asset !== parsedAsset);
        let amountMismatch = false;
        const parsedQuoteDecimals = quoteDecimalsFor(rev.chain, parsedAsset || asset);
        if (parsedNoidStr && order.noid_micro !== undefined && order.noid_micro !== null && POSITIVE_INT_RE.test(String(order.noid_micro).trim())) {
          const pn = decimalToBaseUnits(parsedNoidStr, ASSET_DECIMALS.NOID);
          if (!pn.ok || pn.units !== String(order.noid_micro).trim()) amountMismatch = true;
        }
        if (parsedQuoteStr && !assetMismatch && parsedQuoteDecimals !== null && order.quote_units !== undefined && order.quote_units !== null && POSITIVE_INT_RE.test(String(order.quote_units).trim())) {
          const pq = decimalToBaseUnits(parsedQuoteStr, parsedQuoteDecimals);
          if (!pq.ok || pq.units !== String(order.quote_units).trim()) amountMismatch = true;
        }
        if (!rev.mismatch && !rev.parseError && (noidMismatch || senderMismatch)) {
          rev.mismatch = "Invitation counterparty address does not match this offer listing — refusing automatic handshake.";
        } else if (!rev.mismatch && !rev.parseError && (assetMismatch || amountMismatch)) {
          rev.mismatch = "Invitation amounts or asset do not match this offer listing — refusing automatic handshake.";
        }
        rev.verified = !rev.parseError && !rev.mismatch;
        rev.loading = false;
        render();
        return { ok: rev.verified && !rev.mainnetBlocked, review: rev };
      } catch (e) {
        if (!state.open || seq !== reviewSeq || !state.handoverReview) return { ok: false, stale: true };
        const status = e && typeof e.status === "number" ? e.status : 0;
        rev.loading = false;
        rev.verified = false;
        if (status === 404 || status === 405) {
          rev.parseError = "Invitation could not be verified by the server — use manual file mode.";
          render();
          return { ok: false, error: rev.parseError, review: rev };
        }
        rev.parseError = safeText((e && e.message) || "Invitation code could not be verified.", 240);
        render();
        return { ok: false, error: rev.parseError };
      }
    }

    async function confirmHandoverTake() {
      const rev = state.handoverReview;
      if (!rev || rev.busy || rev.loading || !rev.verified || rev.parseError || rev.mismatch || rev.mainnetBlocked) {
        return { ok: false, error: (rev && (rev.mismatch || rev.parseError)) || "Review terms before starting handshake." };
      }
      if (!rev.order || rev.order.side === "sell-noid" || (rev.order.side && rev.order.side !== "buy-noid")) {
        rev.submitError = "Direct one-click take is only available for Sell NOID offers (maker buying NOID).";
        render();
        return { ok: false, error: rev.submitError };
      }
      const cap = validHandover(rev.order);
      if (!cap) {
        rev.submitError = "Offer does not advertise a valid v1 handover key.";
        render();
        return { ok: false, error: rev.submitError };
      }
      if (rev.orderIsSol) {
        const solInpEl = root && typeof root.querySelector === "function" ? root.querySelector("#ob-handover-sol-payout") : null;
        if (solInpEl && typeof solInpEl.value === "string") {
          rev.solPayout = solInpEl.value;
        }
      }
      const solPayout = rev.orderIsSol && rev.chain === "sol" ? safeText(rev.solPayout || "", 128).trim() : "";
      rev.busy = true;
      rev.submitError = null;
      render();
      try {
        const res = await apiRequest("/api/orderbook/handover/take", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            offer_id: rev.offerId,
            invite: rev.invite,
            chain: rev.chain,
            asset: rev.asset,
            handover_pub: cap.pub,
            handover_v: 1,
            role: "alice",
            ...(solPayout ? { sol_payout: solPayout } : {}),
          }),
        });
        const rawSession = res && res.session && typeof res.session === "object" ? res.session : {};
        stopHandoverPoll();
        const seq = ++handoverSeq;
        handoverPollErrors = 0;
        state.handoverPollError = null;
        state.handoverCancelling = false;
        state.handoverContext = {
          order: rev.order,
          invite: rev.invite,
          noidDisplay: rev.noidDisplay,
          quoteDisplay: rev.quoteDisplay,
          asset: rev.asset,
          chain: rev.chain,
        };
        state.handoverSession = normalizeHandoverSession(
          {
            offer_id: rev.offerId,
            role: "alice",
            chain_family: rev.chain === "sol" ? "sol" : "evm",
            state: "waiting_maker",
            ...rawSession,
          },
          null,
        );
        state.handoverReview = null;
        render();
        if (!isHandoverTerminal(state.handoverSession)) {
          scheduleHandoverPoll(seq);
        }
        return { ok: true, session: state.handoverSession };
      } catch (e) {
        const msg = safeText((e && e.message) || "Could not start automatic handshake.", 240);
        rev.busy = false;
        rev.submitError = msg;
        render();
        return { ok: false, error: msg };
      }
    }

    async function cancelHandover() {
      const session = state.handoverSession;
      if (!session || !session.offer_id || state.handoverCancelling) {
        stopHandoverPoll();
        return { ok: false, error: "No active handshake session." };
      }
      stopHandoverPoll();
      handoverSeq += 1;
      state.handoverCancelling = true;
      state.handoverPollError = null;
      render();
      try {
        const res = await apiRequest("/api/orderbook/handover/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ offer_id: session.offer_id }),
        });
        const nextRaw =
          res && res.session && typeof res.session === "object"
            ? res.session
            : { ...session, state: "cancelled", step_label: "Cancelled", verified: false };
        state.handoverSession = normalizeHandoverSession(nextRaw, session);
        stopHandoverPoll();
        return { ok: true, session: state.handoverSession };
      } catch (e) {
        const msg = safeText((e && e.message) || "Could not cancel handshake.", 240);
        state.handoverPollError = msg;
        return { ok: false, error: msg };
      } finally {
        state.handoverCancelling = false;
        stopHandoverPoll();
        render();
      }
    }

    async function openHandoverSwap() {
      const session = state.handoverSession;
      if (!session || !session.swap_id) return { ok: false, error: "Swap ID is not ready yet." };
      stopHandoverPoll();
      if (typeof o.onOpenSwap !== "function") {
        state.noticeMsg = `Swap ${safeText(session.swap_id, 64)} is ready in Your swaps.`;
        render();
        return { ok: false, error: state.noticeMsg };
      }
      try {
        const r = await o.onOpenSwap(session.swap_id, session.chain_family);
        if (r && r.ok === false) {
          state.error = safeText(r.error || "Could not open the swap.", 240);
          render();
        }
        return r || { ok: true };
      } catch {
        state.error = "Could not open the swap.";
        render();
        return { ok: false, error: state.error };
      }
    }

    // ------------------------------------------------------------------ v0.8.0: taking a liquidity provider's offer

    const offerRef = (row) => ({ maker: String(row.pubkey || ""), d: String(row.d || ""), event_id: String(row.id || "") });
    const latestRowFor = (row) => {
      if (!row || !state.snapshot) return row;
      const rows = [...(Array.isArray(state.snapshot.asks) ? state.snapshot.asks : []), ...(Array.isArray(state.snapshot.bids) ? state.snapshot.bids : [])];
      return rows.find((x) => x && x.pubkey === row.pubkey && x.d === row.d) || row;
    };
    const postJson = (url, body) => apiRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    function stopTakeTimers() {
      if (takePollTimer !== null && clearTimeoutFn) clearTimeoutFn(takePollTimer);
      if (takeTickTimer !== null && clearTimeoutFn) clearTimeoutFn(takeTickTimer);
      takePollTimer = null;
      takeTickTimer = null;
    }

    /** Opens the review of a row (or a new review of the same row, `fillRaw` a NOID amount the person typed). Nothing is taken here. */
    async function openTakeReview(row, fillRaw, opts) {
      if (!TV || !row) return;
      stopTakeTimers();
      const seq = ++takeSeq;
      let fill = null;
      if (typeof fillRaw === "string" && fillRaw.trim()) {
        const parsed = decimalToBaseUnits(fillRaw.trim(), 6);
        if (!parsed || !parsed.ok) {
          state.take = {
            ...(state.take || {}),
            row,
            mode: "review",
            fill: fillRaw,
            fillError: (parsed && parsed.error) || "Type an amount of NOID, like 12.5.",
            confirmed: false,
          };
          render();
          return;
        }
        fill = parsed.units;
      }
      let target = latestRowFor(row);
      state.take = { row: target, mode: "review", loading: true, review: null, model: null, refusal: null, confirmed: false, busy: false, fill: fillRaw || "", fillError: null, view: null };
      render();
      if (opts && opts.refreshFirst) {
        try {
          await refresh({ preserveAlert: true });
        } catch {
          /* review still tries the server directly */
        }
        if (seq !== takeSeq || !state.take) return;
        target = latestRowFor(row);
        state.take.row = target;
      }
      try {
        const r = await postJson("/api/orderbook/v2/review", { ...offerRef(target), ...(fill !== null ? { fill_noid_micro: fill } : {}) });
        if (seq !== takeSeq || !state.take) return;
        const freshId =
          (r && typeof r.event_id === "string" && r.event_id) ||
          (r && r.terms && r.terms.order && typeof r.terms.order.id === "string" ? r.terms.order.id : null);
        if (freshId && freshId !== target.id) {
          target = { ...target, id: freshId };
          state.take.row = target;
        }
        state.take.review = r;
        state.take.model = TV.reviewModel(r, target);
        if (!state.take.model) state.take.refusal = { code: "BAD_REVIEW", text: "The program's review could not be read. Try again." };
      } catch (e) {
        if (seq !== takeSeq || !state.take) return;
        state.take.refusal = TV.refusal(e);
      }
      state.take.loading = false;
      render();
      focusTake();
    }

    /** The person ticked the confirmation and pressed Take: the reviewed terms' hash goes with the offer's reference, nothing else. */
    async function confirmTake() {
      const t = state.take;
      if (!TV || !t || t.mode !== "review" || !t.model || !t.model.hash || t.confirmed !== true || t.busy) return;
      const seq = ++takeSeq;
      t.busy = true;
      t.refusal = null;
      render();
      try {
        const body = { ...offerRef(t.row), terms_hash: t.model.hash };
        if (t.review && t.review.terms && t.review.terms.whole_offer === false) body.fill_noid_micro = String(t.review.terms.fill_noid_micro);
        const r = await postJson("/api/orderbook/v2/take", body);
        if (seq !== takeSeq || state.take !== t) return;
        t.mode = "live";
        t.view = r && r.take ? r.take : null;
        t.busy = false;
        render();
        scheduleTakePoll();
        scheduleTakeTick();
      } catch (e) {
        if (seq !== takeSeq || state.take !== t) return;
        t.busy = false;
        t.refusal = TV.refusal(e);
        // the reviewed terms no longer hold (or the offer is gone): no second Take with them, only a new review
        if (["TERMS_CHANGED", "OFFER_GONE", "OFFER_EXPIRING", "OFFER_CLOSED", "LIVE_TAKE_EXISTS"].includes(t.refusal.code)) {
          t.stale = true;
          t.confirmed = false;
        }
        render();
      }
    }

    function scheduleTakePoll() {
      if (!setTimeoutFn || takePollTimer !== null) return;
      takePollTimer = setTimeoutFn(async () => {
        takePollTimer = null;
        await pollTake();
        const t = state.take;
        if (t && t.mode === "live" && t.view && !t.view.end) scheduleTakePoll();
      }, takePollMs);
    }

    /** The live countdown: only its own text changes each second (no redraw of the board, no lost focus). */
    function scheduleTakeTick() {
      if (!setTimeoutFn || takeTickTimer !== null) return;
      takeTickTimer = setTimeoutFn(() => {
        takeTickTimer = null;
        const t = state.take;
        if (!t || t.mode !== "live" || !t.view || t.view.end) return;
        const m = TV.takeModel(t.view, nowS());
        if (takeCountdownNode && m && m.countdown) {
          takeCountdownNode.textContent = m.countdown.text;
          takeCountdownNode.className = `ob-take-countdown${m.countdown.left <= 60 ? " is-short" : ""}`;
        }
        scheduleTakeTick();
      }, 1000);
    }

    async function pollTake() {
      const t = state.take;
      if (!t || !t.view || !t.view.take_id) return;
      const before = JSON.stringify([t.view, t.pollError || null]);
      try {
        const r = await apiRequest("/api/orderbook/v2/takes");
        const v = r && Array.isArray(r.takes) ? r.takes.find((x) => x && x.take_id === t.view.take_id) : null;
        if (state.take !== t) return;
        if (v) t.view = v;
        t.pollError = null;
      } catch (e) {
        if (state.take !== t) return;
        t.pollError = "The program did not answer; the take goes on in the program. Retrying…";
      }
      // redrawn only when the take changed (a redraw every poll would take the keyboard focus away)
      if (JSON.stringify([t.view, t.pollError || null]) !== before) render();
    }

    async function cancelTake() {
      const t = state.take;
      if (!t || !t.view || !t.view.take_id || t.busy) return;
      t.busy = true;
      render();
      try {
        const r = await postJson("/api/orderbook/v2/cancel", { take_id: t.view.take_id });
        if (state.take === t && r && r.take) t.view = r.take;
      } catch (e) {
        if (state.take === t) t.refusal = TV.refusal(e);
      }
      if (state.take === t) t.busy = false;
      render();
      if (state.take === t && t.view && !t.view.end) scheduleTakePoll();
    }

    async function openTakeSwap() {
      const t = state.take;
      if (!t || !t.view || !t.view.run_id) return;
      if (typeof o.onOpenSwap !== "function") {
        state.noticeMsg = "The swap is in Your swaps.";
        render();
        return;
      }
      const r = await o.onOpenSwap(t.view.run_id, t.view.chain || "eth");
      if (r && r.ok === false) {
        t.refusal = { code: "OPEN", text: safeText(r.error || "Open the swap from Your swaps.", 200) };
        render();
      }
    }

    function closeTake() {
      stopTakeTimers();
      takeSeq += 1;
      state.take = null;
      takeCountdownNode = null;
      render();
      const back = root.querySelector ? root.querySelector("[data-ob-action=\"take-v2\"]") : null;
      if (back && typeof back.focus === "function") back.focus();
    }

    function focusTake() {
      const d = root.querySelector ? root.querySelector("#ob-take-dialog") : null;
      if (d && typeof d.focus === "function") d.focus();
    }

    /** The takes in progress: a strip brings the dialog back after the board was closed or the page reloaded. */
    async function loadLiveTakes() {
      if (!TV) return false;
      const before = JSON.stringify(state.liveTakes);
      try {
        const r = await apiRequest("/api/orderbook/v2/takes");
        state.liveTakes = r && Array.isArray(r.takes) ? r.takes.filter((x) => x && x.end === null) : [];
      } catch {
        state.liveTakes = [];
      }
      return JSON.stringify(state.liveTakes) !== before;
    }

    function showLiveTake(view) {
      stopTakeTimers();
      state.take = { row: null, mode: "live", view, refusal: null, busy: false };
      render();
      focusTake();
      scheduleTakePoll();
      scheduleTakeTick();
    }

    const API_TIMEOUT_MS = 15000;

    async function apiRequest(url, init) {
      if (!fetchFn) {
        const err = new Error("Network fetch is unavailable in this environment.");
        err.status = 0;
        throw err;
      }
      const token = getToken();
      const headers = {
        ...(token ? { "x-swap-token": token } : {}),
        ...((init && init.headers) || {}),
      };
      const ctrl = typeof AbortController === "function" && !(init && init.signal) ? new AbortController() : null;
      const timer = ctrl && typeof setTimeout === "function" ? setTimeout(() => ctrl.abort(), API_TIMEOUT_MS) : null;
      let res;
      try {
        res = await fetchFn(url, {
          cache: "no-store",
          ...init,
          ...(ctrl ? { signal: ctrl.signal } : {}),
          headers,
        });
      } catch (e) {
        if (ctrl && ctrl.signal && ctrl.signal.aborted) {
          const err = new Error("Request timed out.");
          err.status = 0;
          err.code = "TIMEOUT";
          throw err;
        }
        throw e;
      } finally {
        if (timer !== null && typeof clearTimeout === "function") clearTimeout(timer);
      }
      const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      if (!res.ok) {
        const msg =
          json && typeof json.error === "string" && json.error
            ? safeText(json.error, 240)
            : `Request failed (HTTP ${res.status})`;
        const err = new Error(msg);
        err.status = res.status;
        err.code = json && typeof json.code === "string" ? json.code : null;
        throw err;
      }
      return json;
    }

    async function writeClipboard(text) {
      let ok = false;
      try {
        if (clipboard && typeof clipboard.writeText === "function") {
          await clipboard.writeText(text);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok && doc && typeof doc.execCommand === "function" && doc.body) {
        const ta = el("textarea", { class: "sr-only", "aria-hidden": "true" });
        ta.value = text;
        doc.body.appendChild(ta);
        if (typeof ta.select === "function") ta.select();
        try {
          ok = doc.execCommand("copy");
        } catch {
          ok = false;
        }
        ta.remove();
      }
      return ok;
    }

    /** "Copy card": the shareable text of one listed offer goes to the clipboard. Nothing is sent anywhere and nothing is started. */
    async function copyCard(order, btn) {
      if (!offerCard) return false;
      const made = offerCard.formatOfferCard(order);
      let ok = false;
      if (made.ok) ok = await writeClipboard(made.text);
      if (btn) {
        btn.textContent = made.ok ? (ok ? "Copied" : "Copy failed") : "Card unavailable";
        if (typeof setTimeout === "function") {
          setTimeout(() => {
            btn.textContent = "Copy card";
          }, 1500);
        }
      }
      if (ok) toast("Offer card copied");
      return ok;
    }

    /** "Review card": read the pasted text into the read-only review. It makes no request and touches no other state. */
    function reviewCard() {
      if (!offerCard) return null;
      const r = offerCard.previewOfferCard(state.card.draft);
      state.card.result = r.ok ? { ok: true, review: r.review } : { ok: false, reason: safeText(r.reason, 200) };
      render();
      return state.card.result;
    }

    function clearCard() {
      state.card.draft = "";
      state.card.result = null;
      render();
    }

    async function copyInvite(inviteCode, btn) {
      const clean = safeText(inviteCode, 2048);
      if (!clean) return false;
      const ok = await writeClipboard(clean);
      if (btn) {
        btn.textContent = ok ? "Copied" : "Copy failed";
        if (typeof setTimeout === "function") {
          setTimeout(() => {
            btn.textContent = "Copy invite";
          }, 1500);
        }
      }
      if (ok) toast("Invite copied");
      return ok;
    }

    async function refresh(refreshOpts) {
      if (TV && !(state.take && state.take.mode === "live")) {
        loadLiveTakes().then((changed) => {
          if (changed && state.open) render();
        }, () => {});
      }
      const preserveAlert = Boolean(refreshOpts && refreshOpts.preserveAlert === true);
      const seq = ++refreshSeq;
      const alertsGo = !preserveAlert && Boolean(state.error || state.noticeMsg);
      state.loading = true;
      if (!preserveAlert) {
        state.error = null;
        state.noticeMsg = null;
      }
      // the offers already on screen stay while the next read is under way: only the controls show it (the whole screen is drawn once, when the answer is in)
      if (alertsGo || !state.loadedOnce || !syncControlsInPlace()) render();
      try {
        const url = buildSnapshotUrl(state.filters);
        const data = await apiRequest(url, { method: "GET" });
        if (seq !== refreshSeq) return state.snapshot;
        state.snapshot = normalizeSnapshotPayload(data);
        state.loadedOnce = true;
        rehydrateActiveOrder(state.snapshot.active_order);
        if (!preserveAlert) state.error = null;
      } catch (e) {
        if (seq !== refreshSeq) return state.snapshot;
        state.error = safeText((e && e.message) || "Failed to load orderbook snapshot.", 240);
      } finally {
        if (seq === refreshSeq) {
          state.loading = false;
          render();
        }
      }
      return state.snapshot;
    }

    function buildValidatedOrderRequest() {
      const f = state.form;
      if (isSolMainnet(f.chain, f.network)) {
        return {
          ok: false,
          error: "Solana Mainnet is locked until a program ID is pinned.",
        };
      }
      if (isBtcMainnet(f.chain, f.network) && !BTC_MAINNET_ENABLED) {
        return {
          ok: false,
          error: "Bitcoin Mainnet is disabled (fail-closed: BTC_MAINNET_ENABLED = false).",
        };
      }
      if (isAssetDisallowedForChain(f.chain, f.asset)) {
        return {
          ok: false,
          error:
            f.chain === "btc"
              ? `Only BTC is supported on Bitcoin, not ${f.asset}.`
              : f.asset === "BTC"
                ? `BTC is only supported on chain "btc", not ${f.chain}.`
                : `${f.asset} is not supported on ${CHAIN_LABELS[f.chain] || f.chain}.`,
        };
      }
      if (isUsdtDisallowed(f.chain, f.network, f.asset)) {
        return {
          ok: false,
          error: `USDT is mainnet-only and cannot be posted on ${f.chain}/${f.network}.`,
        };
      }
      const allowedNetAssets = rawAssetsFor(f.chain, f.network);
      if (!allowedNetAssets.includes(String(f.asset || "").toUpperCase())) {
        return {
          ok: false,
          error: `${f.asset} is not supported on ${f.chain}/${f.network}.`,
        };
      }
      const noidRes = decimalToBaseUnits(f.noid_amount, ASSET_DECIMALS.NOID);
      if (!noidRes.ok) {
        return { ok: false, error: `NOID amount: ${noidRes.error}` };
      }
      const quoteDecimals = quoteDecimalsFor(f.chain, f.asset);
      if (quoteDecimals === null) {
        return { ok: false, error: "Unsupported quote asset selected." };
      }
      const quoteRes = decimalToBaseUnits(f.quote_amount, quoteDecimals);
      if (!quoteRes.ok) {
        return { ok: false, error: `${f.asset} amount: ${quoteRes.error}` };
      }
      const makerNoid = safeText(f.maker_noid, 96);
      if (!makerNoid) {
        return { ok: false, error: "Your Parano1d address (o1...) is required." };
      }
      const makerQuote = safeText(f.maker_quote_addr, 96);
      if (!makerQuote) {
        return {
          ok: false,
          error:
            f.chain === "sol"
              ? "Your Solana address (Base58) is required."
              : f.chain === "btc"
                ? "Your Bitcoin compressed pubkey (02/03...) or Bech32 address (bc1... or tb1...) is required."
                : f.chain === "eth"
                  ? "Your Ethereum address (0x...) is required."
                  : `Your ${CHAIN_LABELS[f.chain] || "EVM"} address (0x...) is required.`,
        };
      }
      const noteText = safeText(f.note, 120);
      const order = {
        side: f.side,
        chain: f.chain,
        network: f.network,
        asset: f.asset,
        noid_micro: noidRes.units,
        quote_units: quoteRes.units,
        maker_noid: makerNoid,
        maker_quote_addr: makerQuote,
      };
      if (f.chain === "btc") {
        const optPk = safeText(f.btc_pubkey || "", 66);
        const optAddr = safeText(f.btc_address || "", 90);
        if (optPk) order.btc_pubkey = optPk;
        if (optAddr) order.btc_address = optAddr;
      }
      if (noteText) order.note = noteText;
      return { ok: true, order };
    }

    async function previewOffer() {
      state.formError = null;
      state.statusMsg = null;
      const check = buildValidatedOrderRequest();
      if (!check.ok) {
        state.formError = check.error;
        state.preview = null;
        render();
        return { ok: false, error: check.error };
      }
      state.busy = true;
      render();
      try {
        const res = await apiRequest("/api/orderbook/preview", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(check.order),
        });
        const pv = res && res.preview && typeof res.preview === "object" ? res.preview : null;
        if (!pv || typeof pv.digest !== "string" || !pv.digest) {
          throw new Error("Server returned an incomplete order preview.");
        }
        state.preview = { data: pv, requestOrder: check.order };
        state.formError = null;
        return { ok: true, preview: pv };
      } catch (e) {
        const msg = safeText((e && e.message) || "Preview failed.", 240);
        state.formError = msg;
        state.preview = null;
        return { ok: false, error: msg };
      } finally {
        state.busy = false;
        render();
      }
    }

    async function confirmPost() {
      if (!state.preview || !state.preview.data || !state.preview.requestOrder) {
        state.formError = "Preview the offer before confirming.";
        render();
        return { ok: false, error: state.formError };
      }
      state.busy = true;
      state.formError = null;
      state.statusMsg = null;
      state.noticeMsg = null;
      render();
      try {
        const { data: pv, requestOrder } = state.preview;
        const res = await apiRequest("/api/orderbook/post", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            order: requestOrder,
            confirm: pv.digest,
          }),
        });
        const posted = res && res.posted && typeof res.posted === "object" ? res.posted : {};
        const orderId = safeText(posted.order_id || posted.d || posted.id || "", 64);
        const relayPending = posted.pending === true || posted.accepted === 0;
        const status = relayPending ? "post-pending" : safeText(posted.status || "open", 24) || "open";
        // Store strictly public session metadata bound to pubkey (never any private key or secret).
        if (orderId) {
          const existingIdx = state.posted.findIndex((x) => x.order_id === orderId);
          const entry = {
            order_id: orderId,
            pub: safeText(posted.pub || posted.pubkey || "", 64),
            status,
            side: safeText(posted.side || requestOrder.side, 16),
            chain: safeText(posted.chain || requestOrder.chain, 16),
            network: safeText(posted.network || requestOrder.network, 16),
            asset: safeText(posted.asset || requestOrder.asset, 16),
            noid_display: safeText(pv.noid_amount || state.form.noid_amount, 32),
            quote_display: safeText(pv.quote_amount || state.form.quote_amount, 32),
          };
          if (existingIdx >= 0) state.posted[existingIdx] = entry;
          else state.posted.unshift(entry);
        }
        state.preview = null;
        if (relayPending) {
          const errMsg = safeText(posted.error || "No relay accepted the order.", 240);
          state.error = errMsg;
          state.formError = errMsg;
          state.statusMsg = null;
          await refresh({ preserveAlert: true });
          return { ok: false, pending: true, posted, error: errMsg };
        }
        const relayNote =
          Number.isInteger(posted.accepted) && Number.isInteger(posted.total)
            ? ` (${posted.accepted}/${posted.total} relays)`
            : ` (${status})`;
        state.statusMsg = orderId
          ? `Order ${shortId(orderId)} posted${relayNote}.`
          : `Order posted${relayNote}.`;
        toast("Order posted");
        await refresh();
        return { ok: true, posted };
      } catch (e) {
        const msg = safeText((e && e.message) || "Failed to post order.", 240);
        state.formError = msg;
        state.error = msg;
        return { ok: false, error: msg };
      } finally {
        state.busy = false;
        render();
      }
    }

    async function withdrawOrder(orderId) {
      const targetId = safeText(orderId, 64);
      if (!targetId) return { ok: false, error: "Missing order_id." };
      state.busy = true;
      state.error = null;
      state.statusMsg = null;
      state.noticeMsg = null;
      render();
      try {
        const res = await apiRequest("/api/orderbook/status", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ order_id: targetId, status: "withdrawn" }),
        });
        const p = res && res.posted && typeof res.posted === "object" ? res.posted : null;
        const relayPending = Boolean(p && (p.pending === true || p.accepted === 0));
        if (relayPending) {
          for (const item of state.posted) {
            if (item.order_id === targetId) item.status = "withdraw-pending";
          }
          const errMsg = safeText((p && p.error) || "No relay accepted the withdrawal; retry.", 240);
          state.error = errMsg;
          state.statusMsg = null;
          await refresh({ preserveAlert: true });
          return { ok: false, pending: true, response: res, error: errMsg };
        }
        for (const item of state.posted) {
          if (item.order_id === targetId) item.status = "withdrawn";
        }
        const relayNote =
          p && Number.isInteger(p.accepted) && Number.isInteger(p.total)
            ? ` (${p.accepted}/${p.total} relays)`
            : "";
        state.statusMsg = `Order ${shortId(targetId)} withdrawn${relayNote}.`;
        if (p && p.delete_error && typeof p.delete_line === "string" && p.delete_line) {
          state.noticeMsg = safeText(p.delete_line, 240);
        }
        toast("Order withdrawn");
        await refresh({ preserveAlert: Boolean(state.noticeMsg) });
        return { ok: true, response: res };
      } catch (e) {
        const msg = safeText((e && e.message) || "Failed to withdraw order.", 240);
        state.error = msg;
        return { ok: false, error: msg };
      } finally {
        state.busy = false;
        render();
      }
    }

    function setSnapshot(rawSnap) {
      state.snapshot = normalizeSnapshotPayload(rawSnap);
      rehydrateActiveOrder(state.snapshot.active_order);
      state.error = null;
      render();
    }

    function syncToggleButton() {
      if (o.toggleBtn) {
        o.toggleBtn.setAttribute("aria-expanded", state.open ? "true" : "false");
        o.toggleBtn.setAttribute("aria-controls", root.getAttribute("id") || "ob-root");
      }
      const pgOb = doc && typeof doc.getElementById === "function" ? doc.getElementById("pg-ob-toggle") : null;
      if (pgOb && pgOb !== o.toggleBtn) {
        pgOb.setAttribute("aria-expanded", state.open ? "true" : "false");
      }
    }

    // The tab's title while the offers are open; the page's own title comes back when they close (the page does not write its title while a screen is over it).
    const PANEL_TITLE = "Offers, No1d Swap";
    let titleBeforeOpen = null;
    function setPanelTitle(on) {
      if (typeof document === "undefined" || !document) return;
      if (on) {
        if (titleBeforeOpen === null) titleBeforeOpen = typeof document.title === "string" ? document.title : "";
        document.title = PANEL_TITLE;
      } else if (titleBeforeOpen !== null) {
        if (document.title === PANEL_TITLE) document.title = titleBeforeOpen;
        titleBeforeOpen = null;
      }
    }

    let initialRepollTimers = [];
    function clearInitialRepoll() {
      for (const id of initialRepollTimers) clearTimeout(id);
      initialRepollTimers = [];
    }

    // refresh() draws the screen (or keeps the one already drawn): no draw here first, so opening never draws it twice
    function open() {
      state.open = true;
      root.hidden = false;
      prefillAddressesIfEmpty();
      syncToggleButton();
      setPanelTitle(true);
      clearInitialRepoll();
      const p = refresh();
      p.then((snap) => {
        if (!state.open) return;
        const count = snap && Array.isArray(snap.offers) ? snap.offers.length : 0;
        if (count > 0) return;
        // Relays often finish their first EOSE ~1-2 s after app launch; quietly re-poll so live offers appear without clicking Refresh.
        for (const delayMs of [1500, 4000]) {
          const tid = setTimeout(() => {
            if (!state.open) return;
            const cur = state.snapshot && Array.isArray(state.snapshot.offers) ? state.snapshot.offers.length : 0;
            if (cur > 0 || state.loading) return;
            refresh({ preserveAlert: true });
          }, delayMs);
          if (tid && typeof tid.unref === "function") tid.unref();
          initialRepollTimers.push(tid);
        }
      }, () => {});
      return p;
    }

    function close() {
      clearInitialRepoll();
      stopHandoverPoll();
      handoverSeq += 1;
      reviewSeq += 1;
      state.handoverReview = null;
      // a review is dropped; a take goes on in the program (the strip brings it back when the board opens again)
      stopTakeTimers();
      takeSeq += 1;
      state.take = null;
      takeCountdownNode = null;
      state.open = false;
      root.hidden = true;
      clearNode(root);
      syncToggleButton();
      setPanelTitle(false);
    }

    function toggle() {
      if (state.open) {
        close();
        return Promise.resolve(null);
      }
      return open();
    }

    // ------------------------------------------------------------ Render helpers

    function renderMakerBanner(maker) {
      if (!maker || typeof maker !== "object") return null;
      const mode = maker.mode === "live" ? "live" : "dry-run";
      const simulated = maker.simulated === true;
      const halted = maker.halted === true;
      const stale = maker.stale === true;
      const rawQuotes = halted ? [] : Array.isArray(maker.quotes) ? maker.quotes : [];
      const allowedQuotes = rawQuotes.filter((q) => {
        if (!q || typeof q !== "object") return false;
        if (isBtcRow(q) && !btcUiEnabled()) return false;
        if (isBtcMainnet(q.chain, q.network) && !BTC_MAINNET_ENABLED) return false;
        if (isSolMainnet(q.chain, q.network)) return false;
        return true;
      });
      const activeCount = halted
        ? 0
        : Array.isArray(maker.quotes)
          ? allowedQuotes.length
          : typeof maker.active_quotes === "number"
            ? maker.active_quotes
            : typeof maker.quote_count === "number"
              ? maker.quote_count
              : 0;
      const withdrawnCount = Array.isArray(maker.withdraw_quote_ids)
        ? maker.withdraw_quote_ids.length
        : typeof maker.withdrawn_count === "number"
          ? maker.withdrawn_count
          : 0;
      const reasons = Array.isArray(maker.halt_reasons)
        ? maker.halt_reasons.map((r) => safeText(r, 200)).filter(Boolean)
        : [];

      const cls = [
        "ob-maker",
        halted ? "is-halted" : simulated ? "is-simulated" : mode === "live" ? "is-live" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const badges = [
        el("span", { class: "ob-maker-title", text: "Maker daemon" }),
        el("span", {
          class: `ob-badge ${mode === "live" ? "live" : "dry-run"}`,
          text: mode === "live" ? "LIVE" : "DRY-RUN",
        }),
        simulated ? el("span", { class: "ob-badge simulated", text: "SIMULATED" }) : null,
        halted ? el("span", { class: "ob-badge halted", text: "HALTED" }) : null,
        stale ? el("span", { class: "ob-badge stale", text: "STALE" }) : null,
      ];

      const counts = el(
        "div",
        { class: "ob-maker-counts" },
        el("span", { text: `Active quotes: ${activeCount}` }),
        el("span", { text: `Withdrawn: ${withdrawnCount}` }),
      );

      let reasonList = null;
      if (reasons.length > 0) {
        reasonList = el(
          "ul",
          { class: "ob-halt-list", "aria-label": "Maker halt reasons" },
          reasons.map((reason) => el("li", { class: "ob-halt-item", text: reason })),
        );
      }

      // Render detailed maker quote rows when the snapshot carries full quote items (e.g. swap-cli --quotes-out).
      // Fail closed whenever the maker snapshot is halted or stale so operators cannot start swaps on dead quotes.
      const fullQuotes =
        halted || stale
          ? []
          : allowedQuotes.filter((q) => {
              if (q.side !== "buy-noid" && q.side !== "sell-noid") return false;
              if (typeof q.chain !== "string" || typeof q.network !== "string" || typeof q.asset !== "string") return false;
              if (isAssetDisallowedForChain(q.chain, String(q.asset).toUpperCase())) return false;
              return Boolean((q.noid_display || q.noid_micro) && (q.quote_display || q.quote_units));
            });

      let makerQuotesSection = null;
      if (fullQuotes.length > 0) {
        const rows = fullQuotes.map((q) => {
          const isBuy = q.side === "buy-noid";
          const qChain = safeText(q.chain, 16);
          const qNet = safeText(q.network, 16);
          const qAsset = safeText(q.asset, 16).toUpperCase();
          const qDec = quoteDecimalsFor(qChain, qAsset);
          const qNoidDisplay =
            q.noid_display || q.noid_amount
              ? safeText(q.noid_display || q.noid_amount, 48)
              : formatBaseUnits(String(q.noid_micro || ""), ASSET_DECIMALS.NOID);
          const qQuoteDisplay =
            q.quote_display || q.quote_amount
              ? safeText(q.quote_display || q.quote_amount, 48)
              : qDec !== null
                ? formatBaseUnits(String(q.quote_units || ""), qDec)
                : "—";
          const qPriceDisplay = safeText(q.price_display || q.price_per_noid || "—", 64);
          const qSatsRaw = q.quote_units !== undefined && q.quote_units !== null ? String(q.quote_units).trim() : "";
          const showSats = qAsset === "BTC" && NONNEG_INT_RE.test(qSatsRaw);
          const pairText = [CHAIN_LABELS[qChain] || qChain, testNetworksHidden() ? null : qNet, qAsset].filter(Boolean).join(testNetworksHidden() ? " · " : " / ");
          const canTakeBtc = !halted && !stale && buildBtcHandoffPayload(q) !== null;

          return el(
            "tr",
            { dataset: { quoteId: safeText(q.quote_id || "", 128) } },
            el("td", {}, el("span", { class: `ob-badge ${isBuy ? "buy" : "sell"}`, text: isBuy ? "Buy NOID" : "Sell NOID" })),
            el("td", {}, el("span", { class: `ob-badge asset-${assetClass(qAsset)}${chainClassSuffix(qChain)}` }, qChain ? chainMark(qChain.toLowerCase(), "sm") : null, pairText)),
            el("td", { class: "ob-cell-mono" }, el("span", { text: qNoidDisplay }), " ", coinMark("noid"), el("span", { class: "ob-c-noid", text: "NOID" })),
            el(
              "td",
              { class: "ob-cell-mono" },
              el("span", { text: qQuoteDisplay }),
              " ",
              coinMark(assetClass(qAsset)),
              el("span", { class: `ob-c-${assetClass(qAsset)}`, text: qAsset }),
              showSats ? el("span", { class: "ob-sats-hint", text: `(${qSatsRaw} sats)` }) : null,
            ),
            el("td", { class: "ob-cell-mono", text: qPriceDisplay }),
            el(
              "td",
              {},
              canTakeBtc
                ? el(
                    "button",
                    {
                      type: "button",
                      class: "btn primary sm",
                      dataset: { obAction: "take-btc" },
                      onclick: () => takeBtcQuote(q),
                    },
                    "Start swap",
                  )
                : el("span", { class: "dim", text: "—" }),
            ),
          );
        });

        makerQuotesSection = el(
          "div",
          { class: "ob-maker-quotes" },
          el(
            "div",
            { class: "ob-table-wrap" },
            el(
              "table",
              { class: "ob-table", "aria-label": "Maker daemon quotes" },
              el(
                "thead",
                {},
                el(
                  "tr",
                  {},
                  el("th", { scope: "col", text: "Side" }),
                  el("th", { scope: "col", text: "Pair" }),
                  el("th", { scope: "col", text: "NOID" }),
                  el("th", { scope: "col", text: "Other coin" }),
                  el("th", { scope: "col", text: "Price" }),
                  el("th", { scope: "col", text: "Actions" }),
                ),
              ),
              el("tbody", {}, rows),
            ),
          ),
        );
      }

      return el(
        "section",
        {
          class: cls,
          role: halted ? "alert" : "status",
          "aria-label": "Maker status",
        },
        el("div", { class: "ob-maker-top" }, el("div", { class: "ob-maker-badges" }, badges), counts),
        reasonList,
        makerQuotesSection,
      );
    }

    function renderSelect(id, labelText, options, currentVal, onChange) {
      const sel = el(
        "select",
        { id, "aria-label": labelText },
        options.map(([val, text, disabled]) =>
          el("option", {
            value: val,
            selected: val === currentVal ? true : null,
            disabled: disabled ? true : null,
            text,
          }),
        ),
      );
      sel.value = currentVal;
      sel.addEventListener("change", () => onChange(sel.value));
      return el("div", { class: "ob-filter-field" }, el("label", { for: id, text: labelText }), sel);
    }

    function renderFilterBar() {
      const snap = state.snapshot;
      const initialLoad = state.loading && !state.loadedOnce;
      const buyCount = initialLoad ? "…" : snap.bids.length;
      const sellCount = initialLoad ? "…" : snap.asks.length;
      const totalCount = initialLoad ? "…" : snap.bids.length + snap.asks.length;

      const makeTab = (id, label, count, subtext) =>
        el(
          "button",
          {
            type: "button",
            role: "tab",
            class: "ob-tab" + (subtext ? " has-sub" : ""),
            "data-ob-tab": id,
            "aria-selected": state.tab === id ? "true" : "false",
            title: subtext || label,
            onclick: () => {
              state.tab = id;
              if (!showTabInPlace()) render();
            },
          },
          el("span", { class: "ob-tab-top" }, el("span", { class: "ob-tab-label", text: label }), el("span", { class: "ob-tab-count", text: String(count) })),
          subtext ? el("span", { class: "ob-tab-sub", text: subtext }) : null,
        );

      // Taker-perspective tabs: bids (`buy-noid`, maker wants NOID) = taker sells NOID; asks (`sell-noid`, maker sells NOID) = taker buys NOID.
      const tabs = el(
        "div",
        { class: "ob-tabs", role: "tablist", "aria-label": "Offer sides" },
        makeTab("all", "All", totalCount),
        makeTab("buy-noid", "Sell NOID", buyCount, "Swap your NOID for ETH / POL / BNB / USDC / USDT / SOL"),
        makeTab("sell-noid", "Buy NOID", sellCount, "Swap ETH / POL / BNB / USDC / USDT / SOL for NOID"),
      );

      const networkOptions = filterNetworkOptionsFor(state.filters.chain);
      const assetOptions = filterAssetOptionsFor(state.filters.chain);
      const chainFilterOptions = [
        ["", "All"],
        ["eth", "Ethereum"],
        ...(evmL2UiEnabled() ? EVM_L2_CHAINS.map((c) => [c, CHAIN_LABELS[c]]) : []),
        ["sol", "Solana"],
        ...(btcUiEnabled() ? [["btc", "Bitcoin"]] : []),
      ];
      const applyChainFilter = (v) => {
        state.filters.chain = v;
        const validNets = filterNetworkOptionsFor(v)
          .filter(([, , dis]) => !dis)
          .map(([nv]) => nv);
        if (state.filters.network && !validNets.includes(state.filters.network)) {
          state.filters.network = "";
        }
        const validAssets = filterAssetOptionsFor(v).map(([av]) => av);
        if (state.filters.asset && !validAssets.includes(state.filters.asset)) {
          state.filters.asset = "";
        }
        refresh();
      };
      const chainPills = el(
        "div",
        { class: "ob-chain-pills", role: "group", "aria-label": "Filter offers by chain" },
        chainFilterOptions.map(([val, label]) =>
          el(
            "button",
            {
              type: "button",
              class: "ob-chain-pill" + (val ? ` chain-${val}` : "") + (state.filters.chain === val ? " is-active" : ""),
              dataset: { obChain: val || "all" },
              "aria-pressed": state.filters.chain === val ? "true" : "false",
              onclick: () => applyChainFilter(val),
            },
            val ? chainMark(val, "sm") : null,
            label,
          ),
        ),
      );

      const filters = el(
        "div",
        { class: "ob-filters", role: "region", "aria-label": "Offer filters" },
        renderSelect(
          "ob-filter-chain",
          "Chain",
          chainFilterOptions,
          state.filters.chain,
          applyChainFilter,
        ),
        testNetworksHidden()
          ? null
          : renderSelect(
              "ob-filter-network",
              "Network",
              networkOptions,
              state.filters.network,
              (v) => {
                state.filters.network = v;
                refresh();
              },
            ),
        renderSelect(
          "ob-filter-asset",
          "Asset",
          assetOptions,
          state.filters.asset,
          (v) => {
            state.filters.asset = v;
            refresh();
          },
        ),
        el(
          "button",
          {
            id: "ob-refresh",
            type: "button",
            class: "btn sm",
            disabled: state.loading ? true : null,
            onclick: () => refresh(),
          },
          state.loading ? "Refreshing…" : "Refresh",
        ),
      );

      return el(
        "div",
        { class: "ob-controls" },
        el("div", { class: "ob-controls-top" }, tabs),
        el("div", { class: "ob-controls-bar" }, chainPills, filters),
      );
    }

    function renderSummaryStrip(snap) {
      const items = [];
      if (snap.pair && snap.pair.symbol) {
        items.push(["Pair", safeText(snap.pair.symbol, 32)]);
      }
      if (snap.mid_price_display) {
        items.push(["Middle price", safeText(snap.mid_price_display, 64)]);
      }
      if (snap.spread_bps !== null) {
        items.push(["Gap", Number.isFinite(Number(snap.spread_bps)) ? `${(Number(snap.spread_bps) / 100).toFixed(2)}%` : `${snap.spread_bps} bps`]);
      }
      if (snap.totals) {
        if (snap.totals.bid_noid_display) items.push(["Sell NOID offers", `${safeText(snap.totals.bid_noid_display, 32)} NOID`]);
        if (snap.totals.ask_noid_display) items.push(["Buy NOID offers", `${safeText(snap.totals.ask_noid_display, 32)} NOID`]);
      }
      if (snap.crossed) {
        items.push(["Book", "Crossed"]);
      }
      if (items.length === 0) return null;
      return el(
        "div",
        { class: "ob-summary", "aria-label": "Offers summary" },
        items.map(([label, val]) =>
          el(
            "span",
            { class: "ob-summary-item" },
            el("span", { text: `${label}:` }),
            el("span", { class: "ob-summary-val", text: val }),
          ),
        ),
      );
    }

    function findSessionPosted(order) {
      const oid = safeText(order.order_id || order.d || order.id || "", 64);
      if (!oid) return null;
      const pub = safeText(order.pubkey || order.pub || "", 64);
      return (
        state.posted.find(
          (p) =>
            p.order_id === oid &&
            p.status !== "withdrawn" &&
            p.status !== "closed" &&
            (!p.pub || pub === p.pub),
        ) || null
      );
    }

    function isSessionOwned(order) {
      const oid = safeText(order.order_id || order.d || order.id || "", 64);
      if (!oid) return false;
      if (order.can_withdraw === true || order.own === true) return true;
      return findSessionPosted(order) !== null;
    }

    function renderOrderRow(order, expectedSide) {
      const side = order.side === "sell-noid" || expectedSide === "sell-noid" ? "sell-noid" : "buy-noid";
      const isBuy = side === "buy-noid";
      const chain = safeText(order.chain || "", 16);
      const network = safeText(order.network || "", 16);
      const asset = safeText(order.asset || "", 16).toUpperCase();
      const freezeNotice = issuerFreezeLabelFor(chain, asset);
      const freezeDetail = issuerFreezeDetailFor(chain, asset);
      const quoteDecimals = quoteDecimalsFor(chain, asset);
      const noidDisplay =
        order.noid_display || order.noid_amount
          ? safeText(order.noid_display || order.noid_amount, 48)
          : order.noid_micro !== undefined && order.noid_micro !== null
            ? formatBaseUnits(String(order.noid_micro), ASSET_DECIMALS.NOID)
            : "—";
      const quoteDisplay =
        order.quote_display || order.quote_amount
          ? safeText(order.quote_display || order.quote_amount, 48)
          : order.quote_units !== undefined && order.quote_units !== null && quoteDecimals !== null
            ? formatBaseUnits(String(order.quote_units), quoteDecimals)
            : "—";
      const satsRaw = order.quote_units !== undefined && order.quote_units !== null ? String(order.quote_units).trim() : "";
      const showSats = asset === "BTC" && NONNEG_INT_RE.test(satsRaw);
      const priceDisplay = safeText(order.price_display || order.price_per_noid || "—", 64);
      const sourceText = order.source === "maker" ? "Maker" : "Board";
      const expRaw =
        order.expires_in_s !== undefined && order.expires_in_s !== null
          ? order.expires_in_s
          : order.expires_in_secs;
      const expiryText = formatExpiry(expRaw);
      const noteText = safeText(order.note || "", 120);
      const inviteCode = typeof order.invite === "string" && order.invite ? order.invite : null;
      const orderId = safeText(order.order_id || order.d || order.id || "", 64);
      const canWithdraw = isSessionOwned(order);
      const rowOrder =
        order.side === undefined && (expectedSide === "buy-noid" || expectedSide === "sell-noid")
          ? { ...order, side: expectedSide }
          : order;
      const canTakeBtc = buildBtcHandoffPayload(rowOrder) !== null;
      const handoverCap = validHandover(rowOrder);
      const showHandoverBadge = isBuy && chain.toLowerCase() !== "btc" && !isBtcRow(rowOrder) && Boolean(handoverCap);

      // Test networks are hidden in the release: the row names the chain and the coin only ("Ethereum · USDC").
      const pairParts = [chain ? (CHAIN_LABELS[chain] || chain) : null, testNetworksHidden() ? null : network || null, asset || null]
        .filter(Boolean)
        .join(testNetworksHidden() ? " · " : " / ");

      const pairCell = el(
        "td",
        {},
        el(
          "div",
          { class: "ob-cell-pair" },
          el("span", { class: `ob-badge asset-${assetClass(asset)}${chainClassSuffix(chain)}` }, chain ? chainMark(chain.toLowerCase(), "sm") : null, pairParts || "—"),
          showHandoverBadge
            ? el("span", {
                class: "ob-badge handover",
                text: "Auto-handover",
                title: "Supports automatic encrypted file handover over fixed relays",
              })
            : null,
          freezeNotice ? el("span", { class: "ob-freeze-chip", text: freezeNotice, title: freezeDetail || freezeNotice }) : null,
          order.off_market === true ? el("span", { class: "ob-badge warn", text: "Off-market" }) : null,
          order.partial_fill === true ? el("span", { class: "ob-badge", text: "Partial" }) : null,
        ),
        noteText ? el("p", { class: "ob-note-line", text: noteText }) : null,
      );

      const actionButtons = [];
      if (canTakeBtc) {
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              class: "btn primary sm",
              dataset: { obAction: "take-btc" },
              onclick: () => takeBtcQuote(rowOrder),
            },
            "Start swap",
          ),
        );
      }
      const openOffer = order.status === undefined || order.status === null || order.status === "open";
      // v0.8.0: a liquidity provider's offer the program can take (the server's own verdict on this very event)
      if (!isBuy && TV && openOffer && !canWithdraw && TV.rowTakeable(rowOrder, { take: true })) {
        const buyLabel = noidDisplay !== "—" ? `Buy ${noidDisplay} NOID` : "Take";
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              class: "btn primary sm ob-take-cta",
              title: buyLabel,
              dataset: { obAction: "take-v2" },
              disabled: state.take && state.take.mode === "live" && !(state.take.view && state.take.view.end) ? true : null,
              onclick: () => openTakeReview(rowOrder),
            },
            buyLabel,
          ),
        );
      }
      if (isBuy && inviteCode && !canTakeBtc && !canWithdraw && openOffer && chain !== "btc" && typeof o.onTakeOffer === "function") {
        const hasAmounts = noidDisplay !== "—" && quoteDisplay !== "—" && Boolean(asset);
        const takeLabel = hasAmounts
          ? `Sell ${noidDisplay} NOID → Get ${quoteDisplay} ${asset}`
          : "Sell NOID";
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              class: "btn primary sm ob-take-cta",
              title: takeLabel,
              dataset: { obAction: "take-offer" },
              onclick: () => (handoverCap ? openHandoverReview(rowOrder, inviteCode) : takeOffer(rowOrder, inviteCode)),
            },
            takeLabel,
          ),
        );
      }
      if (inviteCode) {
        const cpBtn = el("button", { type: "button", class: "btn ghost sm", text: "Copy invite" });
        cpBtn.addEventListener("click", () => copyInvite(inviteCode, cpBtn));
        actionButtons.push(cpBtn);
      }
      if (offerCard && offerCard.formatOfferCard(rowOrder).ok) {
        const cardBtn = el("button", {
          type: "button",
          class: "btn ghost sm",
          text: "Copy card",
          title: "Copy a shareable text card of this offer (public terms only)",
          dataset: { obAction: "copy-card" },
        });
        cardBtn.addEventListener("click", () => copyCard(rowOrder, cardBtn));
        actionButtons.push(cardBtn);
      }
      if (canWithdraw && orderId) {
        const ownedEntry = findSessionPosted(order);
        const retryLabel = ownedEntry && ownedEntry.status === "withdraw-pending" ? "Retry withdraw" : "Withdraw";
        actionButtons.push(
          el(
            "button",
            {
              type: "button",
              class: "btn danger sm",
              disabled: state.busy ? true : null,
              onclick: () => withdrawOrder(orderId),
            },
            retryLabel,
          ),
        );
      }

      return el(
        "tr",
        { dataset: { orderId: orderId || "" } },
        el(
          "td",
          {},
          el("span", { class: `ob-badge ${isBuy ? "sell" : "buy"}`, text: isBuy ? "Sell NOID" : "Buy NOID" }),
        ),
        pairCell,
        el(
          "td",
          { class: "ob-cell-mono ob-cell-noid" },
          el("span", { class: "ob-amt-val", text: noidDisplay }),
          " ",
          coinMark("noid"),
          el("span", { class: "ob-c-noid ob-amt-tic", text: "NOID" }),
        ),
        el(
          "td",
          { class: "ob-cell-mono ob-cell-quote" },
          el("span", { class: "ob-amt-val", text: quoteDisplay }),
          asset ? " " : null,
          asset ? coinMark(assetClass(asset)) : null,
          asset ? el("span", { class: `ob-c-${assetClass(asset)} ob-amt-tic`, text: asset }) : null,
          showSats ? el("span", { class: "ob-sats-hint", text: `(${satsRaw} sats)` }) : null,
        ),
        el("td", { class: "ob-cell-mono ob-cell-price", text: priceDisplay }),
        el(
          "td",
          {},
          el("span", {
            class: `ob-badge ${sourceText === "Maker" ? "source-maker" : "source-board"}`,
            text: sourceText,
          }),
        ),
        el("td", { class: "ob-cell-mono ob-cell-exp", text: expiryText }),
        el(
          "td",
          {},
          actionButtons.length > 0
            ? el("div", { class: "ob-row-actions" }, actionButtons)
            : el("span", { class: "dim", text: "—" }),
        ),
      );
    }

    function renderSideTable(sideKey, title, rows, totalDisplay, subtext) {
      const isBuy = sideKey === "buy-noid";
      const initialLoad = !rows.length && state.loading && !state.loadedOnce;
      const header = el(
        "div",
        { class: `ob-side-head ${isBuy ? "sell" : "buy"}` },
        el(
          "div",
          { class: "ob-side-title-wrap" },
          el("h3", { text: initialLoad ? title : `${title} (${rows.length})` }),
          subtext ? el("p", { class: "ob-side-sub", text: subtext }) : null,
        ),
        totalDisplay ? el("span", { class: "ob-side-total", text: `${safeText(totalDisplay, 32)} NOID` }) : null,
      );

      if (!rows.length) {
        return el(
          "section",
          { class: "ob-side-card", "aria-label": title, dataset: { side: sideKey } },
          header,
          el("p", {
            class: "ob-empty",
            text: initialLoad ? "Loading live offers…" : `No open ${title} orders match the current filters.`,
          }),
        );
      }

      // The person who posted this wants NOID, so whoever takes it sells NOID: said once above the rows that can be taken, so nobody sells by mistake thinking the heading names their own side.
      const takeHint =
        isBuy && typeof o.onTakeOffer === "function" && rows.some((r) => r && r.invite)
          ? el("p", { class: "ob-side-hint", text: "These people want NOID. If you take one, you sell your NOID and get their coin." })
          : null;
      const table = el(
        "table",
        { class: "ob-table" },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { scope: "col", text: "Side" }),
            el("th", { scope: "col", text: "Pair" }),
            el("th", { scope: "col", text: "NOID" }),
            el("th", { scope: "col", text: "Other coin" }),
            el("th", { scope: "col", text: "Price" }),
            el("th", { scope: "col", text: "From" }),
            el("th", { scope: "col", text: "Expires" }),
            el("th", { scope: "col", text: "Actions" }),
          ),
        ),
        el(
          "tbody",
          {},
          rows.map((order) => renderOrderRow(order, sideKey)),
        ),
      );

      return el(
        "section",
        { class: "ob-side-card", "aria-label": title, dataset: { side: sideKey } },
        header,
        takeHint,
        el("div", { class: "ob-table-wrap" }, table),
      );
    }

    function renderPostDrawer() {
      if (!state.drawerOpen) return null;
      const f = state.form;
      const networks = postNetworksFor(f.chain);
      if (!networks.includes(f.network)) {
        f.network = networks[0];
      }
      const allowedAssets = defaultAssetsFor(f.chain, f.network);
      if (!allowedAssets.includes(f.asset)) {
        f.asset = allowedAssets[0];
      }

      const solLocked = isSolMainnet(f.chain, f.network);
      const btcLocked = isBtcMainnet(f.chain, f.network) && !BTC_MAINNET_ENABLED;
      const mainnetLocked = solLocked || btcLocked;
      const qDecResolved = quoteDecimalsFor(f.chain, f.asset);
      const quoteDecimals = qDecResolved !== null ? qDecResolved : 6;

      const makeFieldSelect = (id, label, options, value, onChange) => {
        const sel = el(
          "select",
          { id },
          options.map(([v, txt]) => el("option", { value: v, selected: v === value ? true : null, text: txt })),
        );
        sel.value = value;
        sel.addEventListener("change", () => {
          state.preview = null;
          state.formError = null;
          onChange(sel.value);
          render();
        });
        return el("div", { class: "ob-field" }, el("label", { for: id, text: label }), sel);
      };

      const makeInput = (id, label, value, placeholder, hint, onInput, span2) => {
        const inp = el("input", {
          id,
          type: "text",
          value,
          placeholder,
          autocomplete: "off",
          spellcheck: "false",
        });
        inp.value = value;
        inp.addEventListener("input", () => {
          onInput(inp.value);
          if (state.preview) {
            state.preview = null;
            const pvEl = root.querySelector("#ob-preview-box");
            if (pvEl && typeof pvEl.remove === "function") pvEl.remove();
          }
        });
        return el(
          "div",
          { class: span2 ? "ob-field ob-span-2" : "ob-field" },
          el("label", { for: id, text: label }),
          inp,
          hint ? el("span", { class: "ob-field-hint", text: hint }) : null,
        );
      };

      let previewBox = null;
      if (state.preview && state.preview.data) {
        const pv = state.preview.data;
        const warnings = Array.isArray(pv.warnings) ? pv.warnings.map((w) => safeText(w, 240)).filter(Boolean) : [];
        const fallbackFreeze = issuerFreezeDetailFor(pv.chain, pv.asset);
        const freezeWarning = warnings.length === 0 && fallbackFreeze ? [fallbackFreeze] : warnings;

        const dl = el(
          "dl",
          { class: "ob-preview-kv" },
          el("div", {}, el("dt", { text: "Side" }), el("dd", { text: pv.side === "buy-noid" ? "Buy NOID" : "Sell NOID" })),
          el("div", {}, el("dt", { text: "Pair" }), el("dd", { text: `${safeText(pv.chain, 16)}/${safeText(pv.network, 16)} · ${safeText(pv.asset, 16)}` })),
          el("div", {}, el("dt", { text: "NOID amount" }), el("dd", { text: `${safeText(pv.noid_amount, 32)} NOID` })),
          el("div", {}, el("dt", { text: `${safeText(pv.asset, 16)} amount` }), el("dd", { text: `${safeText(pv.quote_amount, 32)} ${safeText(pv.asset, 16)}` })),
          el("div", {}, el("dt", { text: "Price" }), el("dd", { text: `${safeText(pv.price_per_noid, 48)} ${safeText(pv.asset, 16)}/NOID` })),
        );
        const techDetails = el(
          "details",
          { class: "ob-tech-details" },
          el("summary", { text: "Technical offer details" }),
          el(
            "dl",
            { class: "ob-preview-kv ob-preview-tech" },
            el("div", {}, el("dt", { text: "NOID base units" }), el("dd", { text: `${safeText(pv.noid_micro, 32)} micro` })),
            el("div", {}, el("dt", { text: `${safeText(pv.asset, 16)} base units` }), el("dd", { text: `${safeText(pv.quote_units, 32)} base` })),
            el("div", {}, el("dt", { text: "Confirmation digest" }), el("dd", { text: safeText(pv.digest, 64) })),
            el(
              "div",
              {},
              el("dt", { text: "PoW difficulty" }),
              el("dd", { text: `${Number.isInteger(pv.pow_bits) ? pv.pow_bits : 18} leading zero bits` }),
            ),
          ),
        );

        previewBox = el(
          "div",
          { id: "ob-preview-box", class: "ob-preview", "aria-label": "Order preview" },
          el("h4", { text: "Preview verified — confirm to publish" }),
          dl,
          techDetails,
          freezeWarning.map((w) => el("p", { class: "ob-notice", role: "note", text: w })),
          el(
            "div",
            { class: "ob-form-actions" },
            el(
              "button",
              {
                id: "ob-confirm-post",
                type: "button",
                class: "btn primary due sm",
                disabled: state.busy ? true : null,
                onclick: () => confirmPost(),
              },
              state.busy ? "Posting…" : "Confirm & Post",
            ),
            el(
              "button",
              {
                type: "button",
                class: "btn ghost sm",
                disabled: state.busy ? true : null,
                onclick: () => {
                  state.preview = null;
                  render();
                },
              },
              "Cancel preview",
            ),
          ),
        );
      }

      const form = el(
        "form",
        {
          id: "ob-post-form",
          class: "ob-form-grid",
          novalidate: true,
          onsubmit: (ev) => {
            if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
            previewOffer();
          },
        },
        makeFieldSelect(
          "ob-post-side",
          "Side",
          [
            ["buy-noid", "Buy NOID"],
            ["sell-noid", "Sell NOID"],
          ],
          f.side,
          (v) => {
            f.side = v;
          },
        ),
        makeFieldSelect(
          "ob-post-chain",
          "Chain",
          [
            ["eth", "Ethereum"],
            ...(evmL2UiEnabled() ? EVM_L2_CHAINS.map((c) => [c, CHAIN_LABELS[c]]) : []),
            ["sol", "Solana"],
            ...(btcUiEnabled() ? [["btc", "Bitcoin"]] : []),
          ],
          f.chain,
          (v) => {
            f.chain = v;
            const nextNets = testNetworksHidden() ? ["mainnet"] : CHAIN_NETWORKS[v] || ["mainnet"];
            if (!nextNets.includes(f.network)) f.network = nextNets[0];
            const nextAssets = defaultAssetsFor(f.chain, f.network);
            if (!nextAssets.includes(f.asset)) f.asset = nextAssets[0];
          },
        ),
        testNetworksHidden()
          ? null
          : makeFieldSelect(
              "ob-post-network",
              "Network",
              networks.map((n) => [n, postNetworkLabel(f.chain, n)]),
              f.network,
              (v) => {
                f.network = v;
                const nextAssets = defaultAssetsFor(f.chain, f.network);
                if (!nextAssets.includes(f.asset)) f.asset = nextAssets[0];
              },
            ),
        makeFieldSelect(
          "ob-post-asset",
          "Quote asset",
          allowedAssets.map((a) => [a, a]),
          f.asset,
          (v) => {
            f.asset = v;
          },
        ),
        makeInput(
          "ob-post-noid",
          "NOID amount",
          f.noid_amount,
          "e.g. 10",
          "Up to 6 decimal places.",
          (v) => {
            f.noid_amount = v;
          },
          false,
        ),
        makeInput(
          "ob-post-quote",
          `${f.asset} amount`,
          f.quote_amount,
          f.asset === "ETH" || f.asset === "BTC" || f.asset === "BNB" ? "e.g. 0.001" : f.asset === "SOL" ? "e.g. 0.01" : "e.g. 5",
          f.asset === "BTC"
            ? "Up to 8 decimal places."
            : `Up to ${quoteDecimals} decimal places.`,
          (v) => {
            f.quote_amount = v;
          },
          false,
        ),
        makeInput(
          "ob-post-maker-noid",
          "Your Parano1d address",
          f.maker_noid,
          "o1...",
          "Where you get the NOID. This address is public; it is never a secret.",
          (v) => {
            f.maker_noid = v;
          },
          false,
        ),
        makeInput(
          "ob-post-maker-quote",
          f.chain === "sol"
            ? "Your Solana address"
            : f.chain === "btc"
              ? "Your Bitcoin pubkey or Bech32 address"
              : f.chain === "eth"
                ? "Your Ethereum address"
                : `Your ${CHAIN_LABELS[f.chain] || "EVM"} address`,
          f.maker_quote_addr,
          f.chain === "sol" ? "Base58 pubkey" : f.chain === "btc" ? "02... or bc1... / tb1..." : "0x...",
          f.chain === "sol"
            ? "Public Solana Ed25519 address (never a secret)."
            : f.chain === "btc"
              ? "66-char lowercase compressed secp256k1 pubkey or canonical lowercase Bech32/Bech32m address (bc1.../tb1.../bcrt1...; never a secret)."
              : f.chain === "eth"
                ? "Your Ethereum address. It is public; it is never a secret."
                : `Your ${CHAIN_LABELS[f.chain] || "EVM"} (0x...) address. It is public; it is never a secret.`,
          (v) => {
            f.maker_quote_addr = v;
          },
          false,
        ),
        makeInput(
          "ob-post-note",
          "Note (optional)",
          f.note,
          "Short public desk note (max 120 chars)",
          "Public text only — never include secrets or invitation codes.",
          (v) => {
            f.note = v;
          },
          true,
        ),
        solLocked
          ? el("p", {
              id: "ob-sol-mainnet-lock",
              class: "ob-notice ob-span-2",
              role: "alert",
              text: "Solana Mainnet is locked until a program ID is pinned. Posting on sol/mainnet is disabled.",
            })
          : null,
        btcLocked
          ? el("p", {
              id: "ob-btc-mainnet-lock",
              class: "ob-notice ob-span-2",
              role: "alert",
              text: "Bitcoin Mainnet is disabled (fail-closed: BTC_MAINNET_ENABLED = false). Posting on btc/mainnet is disabled.",
            })
          : null,
        issuerFreezeDetailFor(f.chain, f.asset) && !mainnetLocked
          ? el("p", {
              class: "ob-notice ob-span-2",
              role: "note",
              text: issuerFreezeDetailFor(f.chain, f.asset),
            })
          : null,
        state.formError
          ? el("p", { id: "ob-form-error", class: "ob-alert ob-span-2", role: "alert", text: state.formError })
          : null,
        el(
          "div",
          { class: "ob-form-actions ob-span-2" },
          el(
            "button",
            {
              id: "ob-preview-btn",
              type: "submit",
              class: "btn primary sm",
              disabled: state.busy || mainnetLocked ? true : null,
            },
            state.busy ? "Working…" : "Preview offer",
          ),
          el(
            "button",
            {
              type: "button",
              class: "btn ghost sm",
              onclick: () => {
                state.drawerOpen = false;
                state.preview = null;
                state.formError = null;
                render();
              },
            },
            "Close",
          ),
        ),
      );

      return el(
        "section",
        { id: "ob-drawer", class: "ob-drawer", "aria-label": "Post a public offer" },
        el(
          "div",
          { class: "ob-drawer-head" },
          el("h3", { text: "Post an offer: preview it, then confirm" }),
        ),
        form,
        previewBox,
      );
    }

    /** The read-only offer card block: a paste box, "Review card" and "Clear", and what the card says as plain text. No action is drawn here. */
    function renderCardImport() {
      if (!offerCard) return null;
      const c = state.card;
      const toggle = el(
        "button",
        {
          id: "ob-card-toggle",
          type: "button",
          class: "btn ghost sm",
          "aria-expanded": c.open ? "true" : "false",
          onclick: () => {
            c.open = !c.open;
            render();
          },
        },
        c.open ? "Hide offer card" : "Offer card",
      );
      if (!c.open) return el("div", { class: "ob-form-actions" }, toggle);

      const input = el("textarea", {
        id: "ob-card-input",
        rows: "5",
        maxlength: "4096",
        autocomplete: "off",
        spellcheck: "false",
        placeholder: "Paste an offer card or its link",
        "aria-describedby": "ob-card-hint",
      });
      input.value = c.draft;
      input.addEventListener("input", () => {
        c.draft = String(input.value);
      });

      let result = null;
      if (c.result && c.result.ok) {
        const rv = c.result.review;
        result = el(
          "div",
          { id: "ob-card-review", class: "ob-cardreview", role: "status", "aria-label": "Offer card review" },
          el("h4", { text: safeText(rv.title, 80) }),
          el("p", { class: "ob-cardreview-summary", text: safeText(rv.summary, 200) }),
          el(
            "dl",
            { class: "ob-preview-kv" },
            rv.lines.map((ln) => el("div", {}, el("dt", { text: safeText(ln.k, 40) }), el("dd", { text: safeText(ln.v, 120) }))),
          ),
          rv.warnings.map((w) => el("p", { class: "ob-notice", role: "note", text: safeText(w, 240) })),
          el("p", { class: "ob-field-hint", text: safeText(rv.notice, 240) }),
        );
      } else if (c.result) {
        result = el("p", { id: "ob-card-error", class: "ob-alert", role: "alert", text: c.result.reason });
      }

      return el(
        "div",
        { id: "ob-card-box", class: "ob-drawer" },
        el("div", { class: "ob-drawer-head" }, el("h3", { text: "Offer card" }), toggle),
        el("p", {
          id: "ob-card-hint",
          class: "ob-field-hint",
          text: "Paste a shared offer card or its link to read it here. Reading a card starts nothing: no swap, no signature, no lock. A card is unsigned text, so take an offer from the board only.",
        }),
        el("div", { class: "ob-field" }, el("label", { for: "ob-card-input", text: "Offer card or link" }), input),
        el(
          "div",
          { class: "ob-form-actions" },
          el("button", { id: "ob-card-review-btn", type: "button", class: "btn primary sm", onclick: () => reviewCard() }, "Review card"),
          el("button", { id: "ob-card-clear-btn", type: "button", class: "btn ghost sm", onclick: () => clearCard() }, "Clear"),
        ),
        result,
      );
    }

    function renderPostedSection() {
      if (!state.posted.length) return null;
      return el(
        "section",
        { id: "ob-posted", class: "ob-posted", "aria-label": "Your posted orders (this session)" },
        el("h3", { text: `Posted in this session (${state.posted.length})` }),
        el(
          "ul",
          { class: "ob-posted-list" },
          state.posted.map((item) => {
            const withdrawn = item.status === "withdrawn" || item.status === "closed";
            const isWithdrawPending = item.status === "withdraw-pending";
            const isPostPending = item.status === "post-pending";
            const badgeCls = withdrawn ? "dry-run" : isWithdrawPending || isPostPending ? "warn" : "live";
            const statusLabel = isPostPending
              ? "Pending relay"
              : isWithdrawPending
                ? "Withdrawing…"
                : withdrawn
                  ? "Withdrawn"
                  : item.status === "open"
                    ? "Open"
                    : safeText(item.status || "Open", 32);
            const btnLabel = withdrawn ? "Withdrawn" : isWithdrawPending ? "Retry withdraw" : "Withdraw";
            return el(
              "li",
              { class: "ob-posted-item", dataset: { postedId: item.order_id } },
              el(
                "div",
                { class: "ob-posted-meta" },
                el("span", {
                  class: `ob-badge ${item.side === "buy-noid" ? "buy" : "sell"}`,
                  text: item.side === "buy-noid" ? "Buy NOID" : "Sell NOID",
                }),
                el("span", { text: `${item.chain}/${item.network}/${item.asset}` }),
                el("span", { text: `${item.noid_display} NOID ⇄ ${item.quote_display} ${item.asset}` }),
                el("span", { title: item.order_id, text: shortId(item.order_id) }),
                el("span", {
                  class: `ob-badge ${badgeCls}`,
                  text: statusLabel,
                }),
              ),
              el(
                "button",
                {
                  type: "button",
                  class: "btn danger sm",
                  disabled: withdrawn || state.busy ? true : null,
                  onclick: () => withdrawOrder(item.order_id),
                },
                btnLabel,
              ),
            );
          }),
        ),
      );
    }

    function renderGroupedAddr(rawAddr) {
      const s = safeText(rawAddr, 128);
      if (!s) return el("span", { text: "—" });
      const groups = s.match(/.{1,4}/g) || [s];
      return el(
        "span",
        { class: "ob-addr-grouped", title: s },
        groups.map((g) => el("span", { class: "ob-addr-g", text: g })),
      );
    }

    function renderHandoverReview() {
      const rev = state.handoverReview;
      if (!rev) return null;
      const chainLabel = CHAIN_LABELS[rev.chain] || rev.chain || "—";
      const netPart = testNetworksHidden() ? null : rev.network || null;
      const chainText = [chainLabel, netPart, rev.asset || null].filter(Boolean).join(" · ");
      const assetCls = assetClass(rev.asset);
      const isSol = rev.chain === "sol";
      const confirmBlocked =
        rev.loading || rev.busy || !rev.verified || Boolean(rev.parseError) || Boolean(rev.mismatch) || rev.mainnetBlocked === true;

      const kvRows = [
        el(
          "div",
          {},
          el("dt", { text: "Chain & asset" }),
          el(
            "dd",
            {},
            el("span", { class: `ob-badge asset-${assetCls}${chainClassSuffix(rev.chain)}` }, rev.chain ? chainMark(rev.chain.toLowerCase(), "sm") : null, chainText),
            rev.verified
              ? el("span", {
                  class: "ob-badge live",
                  text: isSol ? "Verified program" : "Verified contract",
                })
              : null,
          ),
        ),
        el(
          "div",
          {},
          el("dt", { text: isSol ? "Verified program" : "Verified contract" }),
          el(
            "dd",
            {},
            rev.programOrContract
              ? renderGroupedAddr(rev.programOrContract)
              : el("span", { text: rev.loading ? "Verifying invitation…" : "Verified by swap engine on start" }),
          ),
        ),
        el(
          "div",
          {},
          el("dt", { text: "Counterparty Parano1d (bob_noid)" }),
          el("dd", {}, renderGroupedAddr(rev.bobNoid)),
        ),
        el(
          "div",
          {},
          el("dt", { text: isSol ? "Counterparty Solana (bob_sender)" : `Counterparty ${CHAIN_LABELS[rev.chain] || "EVM"} (bob_sender)` }),
          el("dd", {}, renderGroupedAddr(rev.bobSender)),
        ),
      ];

      let solPayoutField = null;
      if (rev.orderIsSol) {
        const solInp = el("input", {
          id: "ob-handover-sol-payout",
          type: "text",
          class: "ob-handover-input",
          value: rev.solPayout || "",
          placeholder: "Your Solana payout address (Base58)",
          autocomplete: "off",
          spellcheck: "false",
          disabled: rev.busy ? true : null,
        });
        solInp.value = rev.solPayout || "";
        const syncSolPayout = () => {
          rev.solPayout = solInp.value;
        };
        solInp.addEventListener("input", syncSolPayout);
        solInp.addEventListener("change", syncSolPayout);
        solPayoutField = el(
          "div",
          { class: "ob-field ob-handover-payout-field" },
          el("label", { for: "ob-handover-sol-payout", text: "Solana payout address (optional)" }),
          solInp,
          el("span", {
            class: "ob-field-hint",
            text: "Where your SOL/USDC will be received (saved in Settings or entered here).",
          }),
        );
      }

      return el(
        "section",
        {
          id: "ob-handover-review",
          class: "ob-handover-review",
          role: "region",
          "aria-label": "Confirm Automatic Handshake",
        },
        el(
          "div",
          { class: "ob-handover-head" },
          el("h3", { text: "Confirm Automatic Handshake" }),
          el("span", { class: "ob-badge handover", text: "Auto-handover" }),
        ),
        el(
          "p",
          { class: "ob-handover-direction" },
          "You sell ",
          el("strong", { class: "ob-cell-mono" }, rev.noidDisplay, " ", coinMark("noid"), el("span", { class: "ob-c-noid", text: "NOID" })),
          " → You receive ",
          el("strong", { class: "ob-cell-mono" }, rev.quoteDisplay, " ", coinMark(assetCls), el("span", { class: `ob-c-${assetCls}`, text: rev.asset || "" })),
        ),
        el("dl", { class: "ob-preview-kv" }, kvRows),
        solPayoutField,
        rev.freezeWarning ? el("p", { class: "ob-notice", role: "note", text: rev.freezeWarning }) : null,
        el("p", {
          class: "ob-handover-note",
          text: "Encrypted handshake exchanges swap files automatically over fixed relays — no coins move until you approve.",
        }),
        rev.mainnetBlocked
          ? el("p", {
              class: "ob-alert",
              role: "alert",
              text: "Solana Mainnet is blocked in this build until a program ID is pinned.",
            })
          : null,
        rev.parseError ? el("p", { class: "ob-alert", role: "alert", text: rev.parseError }) : null,
        rev.mismatch ? el("p", { class: "ob-alert", role: "alert", text: rev.mismatch }) : null,
        rev.submitError ? el("p", { class: "ob-alert", role: "alert", text: rev.submitError }) : null,
        el(
          "div",
          { class: "ob-form-actions" },
          el(
            "button",
            {
              id: "ob-handover-confirm-btn",
              type: "button",
              class: "btn primary sm",
              disabled: confirmBlocked ? true : null,
              onclick: () => confirmHandoverTake(),
            },
            rev.busy ? "Starting handshake…" : rev.loading ? "Verifying invite…" : "Confirm & Start Handshake",
          ),
          el(
            "button",
            {
              id: "ob-handover-manual-btn",
              type: "button",
              class: "btn ghost sm",
              disabled: rev.busy ? true : null,
              onclick: () => {
                const targetOrder = rev.order;
                const targetInvite = rev.invite;
                reviewSeq += 1;
                state.handoverReview = null;
                render();
                return takeOffer(targetOrder, targetInvite);
              },
            },
            "Use manual file mode instead",
          ),
          el(
            "button",
            {
              id: "ob-handover-review-cancel-btn",
              type: "button",
              class: "btn ghost sm",
              disabled: rev.busy ? true : null,
              onclick: () => {
                reviewSeq += 1;
                state.handoverReview = null;
                render();
              },
            },
            "Cancel",
          ),
        ),
      );
    }

    function renderHandoverCard() {
      const session = state.handoverSession;
      if (!session) return null;
      const tone = handoverStateTone(session);
      const terminal = isHandoverTerminal(session);
      const stepText = handoverStepLabel(session);
      const groupedCheckLine = session.verified === true && session.check_line ? formatCheckLine(session.check_line) : "";
      const ctx = state.handoverContext;
      const badgeCls =
        tone === "verified" ? "live" : tone === "failed" ? "danger" : tone === "cancelled" ? "dry-run" : "handover";
      const badgeText =
        tone === "verified"
          ? "Check line verified ✓"
          : tone === "failed"
            ? "Failed"
            : tone === "cancelled"
              ? "Cancelled"
              : "In progress";
      const cardCls = `ob-handover-card is-${tone}`;

      const actions = [];
      if (session.verified === true && session.swap_id) {
        actions.push(
          el(
            "button",
            {
              id: "ob-handover-open-swap-btn",
              type: "button",
              class: "btn primary sm",
              onclick: () => openHandoverSwap(),
            },
            "Open swap →",
          ),
        );
      }
      if (!terminal) {
        actions.push(
          el(
            "button",
            {
              id: "ob-handover-cancel-btn",
              type: "button",
              class: "btn ghost sm",
              disabled: state.handoverCancelling ? true : null,
              onclick: () => cancelHandover(),
            },
            state.handoverCancelling ? "Cancelling…" : "Cancel handshake",
          ),
        );
      }
      if (terminal && tone !== "verified" && ctx && ctx.order && ctx.invite && typeof o.onTakeOffer === "function") {
        actions.push(
          el(
            "button",
            {
              id: "ob-handover-fallback-manual-btn",
              type: "button",
              class: "btn ghost sm",
              onclick: () => {
                const targetOrder = ctx.order;
                const targetInvite = ctx.invite;
                stopHandoverPoll();
                state.handoverSession = null;
                state.handoverContext = null;
                render();
                return takeOffer(targetOrder, targetInvite);
              },
            },
            "Use manual file mode instead",
          ),
        );
      }
      if (terminal) {
        actions.push(
          el(
            "button",
            {
              id: "ob-handover-dismiss-btn",
              type: "button",
              class: "btn ghost sm",
              onclick: () => {
                stopHandoverPoll();
                state.handoverSession = null;
                state.handoverContext = null;
                state.handoverPollError = null;
                render();
              },
            },
            "Dismiss",
          ),
        );
      }

      return el(
        "section",
        {
          id: "ob-handover-card",
          class: cardCls,
          role: "region",
          "aria-label": "Automatic handshake progress",
        },
        el(
          "div",
          { class: "ob-handover-head" },
          el("h3", { text: "Automatic Handshake" }),
          el("span", { class: `ob-badge ${badgeCls}`, text: badgeText }),
          ctx && ctx.noidDisplay && ctx.quoteDisplay && ctx.asset
            ? el("span", {
                class: "ob-handover-pair",
                text: `${ctx.noidDisplay} NOID → ${ctx.quoteDisplay} ${ctx.asset}`,
              })
            : null,
        ),
        el("p", { id: "ob-handover-state", class: "ob-handover-step", role: "status", text: stepText }),
        groupedCheckLine
          ? el(
              "div",
              { class: "ob-handover-verified-box", role: "status" },
              el("span", { class: "ob-handover-checkline-label", text: "Verified 16-digit Check Line" }),
              el("code", { id: "ob-handover-checkline", class: "ob-handover-checkline", text: groupedCheckLine }),
              el("span", {
                class: "ob-handover-checkline-sub",
                text: "Cryptographically matched against the maker's signed swap terms.",
              }),
            )
          : null,
        session.error ? el("p", { class: "ob-alert", role: "alert", text: session.error }) : null,
        state.handoverPollError ? el("p", { class: "ob-notice", role: "note", text: state.handoverPollError }) : null,
        actions.length > 0 ? el("div", { class: "ob-form-actions" }, actions) : null,
        !terminal
          ? el("p", {
              class: "ob-handover-note",
              text: "Cancelling stops only file exchange; any swap already started stays safe.",
            })
          : null,
      );
    }

    function renderTakeStrip() {
      if (!TV || state.take || !state.liveTakes.length) return null;
      return el(
        "div",
        { class: "ob-take-strip", role: "status" },
        state.liveTakes.slice(0, 3).map((v) => {
          const m = TV.takeModel(v, nowS());
          return el(
            "div",
            { class: "ob-take-strip-row" },
            el("span", { class: "ob-take-strip-label", text: `Take in progress: ${m ? m.title : "running"}` }),
            el("button", { type: "button", class: "btn ghost sm", onclick: () => showLiveTake(v), text: "Show" }),
          );
        }),
      );
    }

    function takeHeader(title, sub) {
      return el(
        "div",
        { class: "ob-take-head" },
        el("div", {}, el("h3", { id: "ob-take-title", text: title }), sub ? el("p", { class: "ob-take-sub", text: sub }) : null),
        el("button", { type: "button", class: "btn ghost sm ob-take-x", "aria-label": "Close", onclick: () => closeTake(), text: "×" }),
      );
    }

    function renderTakeReview(t) {
      const kids = [];
      const row = t.row || {};
      const provider = typeof row.pubkey === "string" && row.pubkey.length === 64 ? `${row.pubkey.slice(0, 8)}…${row.pubkey.slice(-6)}` : null;
      kids.push(takeHeader("Take this offer", provider ? `From the liquidity provider ${provider}` : null));
      if (t.loading) {
        kids.push(el("p", { class: "ob-take-wait", role: "status", text: "Checking the offer against your settings…" }));
      } else if (t.model) {
        const m = t.model;
        if (m.mainnet) kids.push(el("p", { class: "ob-take-real", text: "Real funds on mainnet." }));
        kids.push(el("dl", { class: "ob-take-kv" }, m.rows.map(([k, v]) => el("div", {}, el("dt", { text: k }), el("dd", { text: v })))));
        const r = t.review && t.review.range;
        if (r && r.min && r.max && r.min !== r.max) {
          const inp = el("input", { id: "ob-take-fill", type: "text", inputmode: "decimal", autocomplete: "off", spellcheck: "false", class: "ob-take-fill", value: t.fill || "", placeholder: `${TV.units(r.max, 6, 6)} (the whole offer)` });
          inp.value = t.fill || "";
          inp.addEventListener("input", () => {
            t.fill = inp.value;
          });
          kids.push(
            el(
              "div",
              { class: "ob-take-fillrow" },
              el("label", { for: "ob-take-fill", text: "NOID to buy" }),
              inp,
              el("button", { type: "button", class: "btn ghost sm", disabled: t.busy ? true : null, onclick: () => openTakeReview(t.row, t.fill), text: "Check this amount" }),
            ),
          );
          if (t.fillError) kids.push(el("p", { class: "ob-alert", role: "alert", text: t.fillError }));
        }
        kids.push(el("div", { class: "ob-take-order" }, el("h4", { text: "How it goes" }), el("ol", {}, m.order.map((x) => el("li", { text: x.replace(/^\d\.\s*/, "") })))));
        const box = el("input", { id: "ob-take-confirm", type: "checkbox", disabled: t.busy || t.stale ? true : null });
        box.checked = t.confirmed === true;
        box.addEventListener("change", () => {
          t.confirmed = box.checked === true;
          const go = root.querySelector ? root.querySelector("#ob-take-go") : null;
          if (go) go.disabled = !(t.confirmed && !t.busy);
        });
        kids.push(el("label", { class: "ob-take-confirm", for: "ob-take-confirm" }, box, el("span", { text: m.confirm })));
      }
      if (t.refusal) {
        kids.push(el("p", { class: "ob-alert", role: "alert", text: t.refusal.text }));
      }
      const actions = [];
      if (t.model && !t.loading && !t.stale) {
        actions.push(el("button", { id: "ob-take-go", type: "button", class: "btn primary sm", disabled: !(t.confirmed && !t.busy) ? true : null, onclick: () => confirmTake() }, t.busy ? "Sending the take…" : "Take the offer"));
      }
      if (t.refusal && !t.loading) actions.push(el("button", { type: "button", class: "btn ghost sm", disabled: t.busy ? true : null, onclick: () => openTakeReview(t.row, t.fill, { refreshFirst: true }), text: t.refusal.code === "TERMS_CHANGED" ? "Review again" : "Try again" }));
      actions.push(el("button", { type: "button", class: "btn ghost sm", disabled: t.busy ? true : null, onclick: () => closeTake(), text: "Cancel" }));
      kids.push(el("div", { class: "ob-form-actions" }, actions));
      return kids;
    }

    function renderTakeLive(t) {
      const v = t.view || {};
      const m = TV.takeModel(v, nowS()) || { tone: "busy", title: "Working", text: "", step: 0, actions: ["close"], countdown: null };
      const kids = [takeHeader(m.ended ? "Your take" : "Your take is running", null)];
      kids.push(
        el(
          "ol",
          { class: "ob-take-steps", "aria-label": "Steps" },
          TV.STEPS.map((label, i) => {
            const done = m.step > i || (m.ended && m.reason === "settled");
            const now = !done && m.step === i && !m.ended;
            return el("li", { class: done ? "done" : now ? "now" : m.ended && i === m.step ? "stopped" : "todo", "aria-current": now ? "step" : null, text: label });
          }),
        ),
      );
      const status = el(
        "div",
        { class: `ob-take-state tone-${m.tone}`, role: "status" },
        el("strong", { text: m.title }),
        el("p", { text: m.text }),
        !m.ended && m.error
          ? el("details", { class: "ob-take-details" }, el("summary", { text: "Technical details" }), el("p", { class: "ob-take-code", text: `Error code: ${m.error}` }))
          : null,
      );
      kids.push(status);
      if (m.countdown) {
        takeCountdownNode = el("p", { class: `ob-take-countdown${m.countdown.left <= 60 ? " is-short" : ""}`, text: m.countdown.text });
        kids.push(takeCountdownNode);
      } else {
        takeCountdownNode = null;
      }
      if (t.pollError) kids.push(el("p", { class: "ob-notice", role: "note", text: t.pollError }));
      if (t.refusal) kids.push(el("p", { class: "ob-alert", role: "alert", text: t.refusal.text }));
      const btns = [];
      for (const a of m.actions) {
        if (a === "open_swap") btns.push(el("button", { type: "button", class: "btn primary sm", onclick: () => openTakeSwap(), text: "Open the swap" }));
        if (a === "cancel") btns.push(el("button", { type: "button", class: "btn ghost sm", disabled: t.busy ? true : null, onclick: () => cancelTake(), text: t.busy ? "Cancelling…" : "Cancel the take" }));
        if (a === "again" && t.row) btns.push(el("button", { type: "button", class: "btn ghost sm", onclick: () => openTakeReview(t.row, null, { refreshFirst: true }), text: "Review the offer again" }));
        if (a === "close") btns.push(el("button", { type: "button", class: "btn ghost sm", onclick: () => closeTake(), text: "Close" }));
      }
      if (!m.ended && !m.actions.includes("close")) btns.push(el("button", { type: "button", class: "btn ghost sm", onclick: () => closeTake(), text: "Hide (the take goes on)" }));
      kids.push(el("div", { class: "ob-form-actions" }, btns));
      return kids;
    }

    function renderTake() {
      const t = state.take;
      if (!TV || !t) return null;
      const body = t.mode === "live" ? renderTakeLive(t) : renderTakeReview(t);
      const dialog = el("section", { id: "ob-take-dialog", class: "ob-take-modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "ob-take-title", tabindex: "-1" }, body);
      dialog.addEventListener("keydown", (ev) => {
        if (ev && ev.key === "Escape" && !(t.busy)) closeTake();
      });
      return el("div", { class: "ob-take-backdrop" }, dialog);
    }

    /** The two tables of offers (or one, by the chosen tab): the only part a tab click changes. */
    function renderGrid(snap) {
      const showBuy = state.tab === "all" || state.tab === "buy-noid";
      const showSell = state.tab === "all" || state.tab === "sell-noid";
      return el(
        "div",
        { class: showBuy && showSell ? "ob-grid two-col" : "ob-grid" },
        showBuy
          ? renderSideTable(
              "buy-noid",
              "Sell NOID",
              snap.bids,
              snap.totals ? snap.totals.bid_noid_display : null,
              "Swap your NOID for ETH / POL / BNB / USDC / USDT / SOL",
            )
          : null,
        showSell
          ? renderSideTable(
              "sell-noid",
              "Buy NOID",
              snap.asks,
              snap.totals ? snap.totals.ask_noid_display : null,
              "Swap ETH / POL / BNB / USDC / USDT / SOL for NOID",
            )
          : null,
      );
    }

    /** A tab click: the tabs' marks and the tables change, the header, controls, take and forms stay as they are (no blink, focus kept). False: draw it all. */
    function showTabInPlace() {
      if (!state.open || typeof root.querySelector !== "function") return false;
      const oldGrid = root.querySelector(".ob-grid");
      if (!oldGrid || !oldGrid.parentNode || typeof oldGrid.parentNode.replaceChild !== "function") return false;
      for (const b of root.querySelectorAll("[data-ob-tab]")) {
        const id = b.getAttribute("data-ob-tab");
        b.setAttribute("aria-selected", id === state.tab ? "true" : "false");
      }
      oldGrid.parentNode.replaceChild(renderGrid(state.snapshot), oldGrid);
      return true;
    }

    /**
     * While a read is under way on a drawn screen: only the controls strip (tabs, chain pills, filters, Refresh) is drawn again, in place, so the new choice and
     * its own network and asset lists show at once; the header, the take, the forms and the offers stay until the answer is in. False: draw it all.
     */
    function syncControlsInPlace() {
      if (!state.open || typeof root.querySelector !== "function") return false;
      const old = root.querySelector(".ob-controls");
      if (!old || !old.parentNode || typeof old.parentNode.replaceChild !== "function") return false;
      const focusKey = focusKeyInRoot();
      old.parentNode.replaceChild(renderFilterBar(), old);
      restoreFocus(focusKey);
      return true;
    }

    /** What had the focus inside the screen, so a full draw can give it back (a click on a filter must not drop the keyboard's place). */
    function focusKeyInRoot() {
      const d = typeof document !== "undefined" ? document : null;
      const a = d ? d.activeElement : null;
      if (!a || a === root || typeof root.contains !== "function" || !root.contains(a)) return null;
      if (a.id) return `[id="${String(a.id).replace(/["\\]/g, "")}"]`;
      const tab = typeof a.getAttribute === "function" ? a.getAttribute("data-ob-tab") : null;
      if (tab) return `[data-ob-tab="${String(tab).replace(/["\\]/g, "")}"]`;
      const chain = typeof a.getAttribute === "function" ? a.getAttribute("data-ob-chain") : null;
      if (chain) return `[data-ob-chain="${String(chain).replace(/["\\]/g, "")}"]`;
      return null;
    }

    /** Gives the focus back after a redraw, only when the redraw dropped it (a take or a form that put the focus somewhere itself keeps it). */
    function restoreFocus(focusKey) {
      if (!focusKey || typeof document === "undefined" || !document) return;
      if (document.activeElement && document.activeElement !== document.body) return;
      let back = null;
      try {
        back = root.querySelector(focusKey);
      } catch {
        back = null;
      }
      if (back && typeof back.focus === "function") back.focus({ preventScroll: true });
    }

    function render() {
      syncToggleButton();
      if (!state.open) return;
      if (!btcUiEnabled()) {
        if (state.filters.chain === "btc") state.filters.chain = "";
        if (state.form.chain === "btc") state.form.chain = "eth";
      }
      if (!evmL2UiEnabled()) {
        if (EVM_L2_CHAINS.includes(state.filters.chain)) state.filters.chain = "";
        if (EVM_L2_CHAINS.includes(state.form.chain)) state.form.chain = "eth";
      }
      const focusKey = focusKeyInRoot();
      clearNode(root);
      const snap = state.snapshot;

      const head = el(
        "div",
        { class: "ob-head" },
        el(
          "div",
          { class: "ob-title-group" },
          el("button", { id: "ob-back-btn", type: "button", class: "pg-back", "aria-label": "Close the offers", onclick: () => close(), text: "← Back" }),
          el("h2", { class: "ob-title", text: "Offers" }),
          el("p", {
            class: "ob-subtitle",
            text: "Swaps that other people and market makers are offering. Only public terms are shown here; your keys never leave this computer.",
          }),
        ),
        el(
          "div",
          { class: "ob-head-actions" },
          el(
            "button",
            {
              id: "ob-post-toggle",
              type: "button",
              class: "btn primary sm",
              ...(typeof o.onPostOffer === "function" ? {} : { "aria-expanded": state.drawerOpen ? "true" : "false" }),
              onclick: () => {
                if (typeof o.onPostOffer === "function") return postViaSwap();
                state.drawerOpen = !state.drawerOpen;
                if (state.drawerOpen) prefillAddressesIfEmpty();
                state.formError = null;
                render();
              },
            },
            typeof o.onPostOffer === "function" ? "Post an offer" : state.drawerOpen ? "Hide post form" : "Post offer",
          ),
        ),
      );

      const grid = renderGrid(snap);

      const warningsBox =
        snap.warnings && snap.warnings.length > 0
          ? el(
              "div",
              { class: "ob-warnings" },
              snap.warnings.map((w) => el("p", { class: "ob-notice", role: "note", text: safeText(w, 240) })),
            )
          : null;

      const parts = [
        head,
        renderFilterBar(),
        renderMakerBanner(snap.maker),
        state.error ? el("p", { id: "ob-error", class: "ob-alert", role: "alert", text: state.error }) : null,
        state.statusMsg ? el("p", { id: "ob-status", class: "ob-status-ok", role: "status", text: state.statusMsg }) : null,
        state.noticeMsg ? el("p", { id: "ob-notice", class: "ob-notice", role: "note", text: state.noticeMsg }) : null,
        renderTakeStrip(),
        renderHandoverReview(),
        renderHandoverCard(),
        renderSummaryStrip(snap),
        warningsBox,
        renderPostDrawer(),
        renderCardImport(),
        grid,
        renderPostedSection(),
      ];
      for (const node of parts) {
        if (node) root.appendChild(node);
      }
      const take = renderTake();
      if (take) root.appendChild(take);
      restoreFocus(focusKey);
    }

    if (o.toggleBtn) {
      syncToggleButton();
      o.toggleBtn.addEventListener("click", () => {
        toggle();
      });
    }

    if (state.open) render();

    return {
      root,
      state,
      open,
      close,
      toggle,
      render,
      refresh,
      setSnapshot,
      previewOffer,
      confirmPost,
      withdrawOrder,
      takeBtcQuote,
      takeOffer,
      openHandoverReview,
      confirmHandoverTake,
      cancelHandover,
      pollHandoverStatus,
      stopHandoverPoll,
      openHandoverSwap,
      postViaSwap,
      copyCard,
      reviewCard,
      clearCard,
      openTakeReview,
      confirmTake,
      cancelTake,
      pollTake,
      closeTake,
      showLiveTake,
    };
  }

  /**
   * Convenience initializer called by `operator.js` `boot()`.
   * Mounts the panel into `#ob-root` and wires `#orderbook-toggle`.
   */
  function init(helpers) {
    const H = helpers && typeof helpers === "object" ? helpers : {};
    if (!H.root) return null;
    const panel = createPanel({
      root: H.root,
      toggleBtn: H.toggleBtn || null,
      el: H.el,
      toast: H.toast,
      coinGlyph: H.coinGlyph, // the page's coin marks; without them the screen reads as before
      chainGlyph: H.chainGlyph, // optional chain SVG marks; safely ignored when absent
      onTakeOffer: typeof H.onTakeOffer === "function" ? H.onTakeOffer : undefined, // set only in the program, where New swap exists
      onPostOffer: typeof H.onPostOffer === "function" ? H.onPostOffer : undefined, // set only in the program: an offer is posted from a prepared swap
      onOpenSwap: typeof H.onOpenSwap === "function" ? H.onOpenSwap : undefined, // opens EVM or Solana swap after automatic handover completes
      getToken: () => (H.state && H.state.token ? String(H.state.token) : ""),
      getDefaultAddresses: () => {
        const out = {};
        const payload = H.state && H.state.payload;
        if (payload && payload.program && typeof payload.program.own_noid === "string") {
          out.noid = payload.program.own_noid;
        }
        return out;
      },
    });
    return panel;
  }

  return {
    ASSET_DECIMALS,
    BTC_MAINNET_ENABLED,
    CHAIN_LABELS,
    CHAIN_NETWORKS,
    ALL_NETWORKS,
    ALL_ASSETS,
    NETWORK_ASSETS,
    ISSUER_FREEZE_LABEL,
    quoteDecimalsFor,
    issuerFreezeLabelFor,
    issuerFreezeDetailFor,
    safeText,
    validHandover,
    formatCheckLine,
    resolveHandoverOfferId,
    formatBaseUnits,
    decimalToBaseUnits,
    formatExpiry,
    buildSnapshotUrl,
    buildBtcHandoffPayload,
    normalizeSnapshotPayload,
    createPanel,
    init,
  };
});
