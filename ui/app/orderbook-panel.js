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
    USDT: 6,
    USDC: 6,
    SOL: 9,
    BTC: 8,
  });

  const BTC_MAINNET_ENABLED = false;

  // Release scope (release-scope.js): v0.4.0 hides Bitcoin from the Orderbook. Missing flag = hidden (fail-closed).
  function btcUiEnabled() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    return Boolean(r && r.NoidRelease && r.NoidRelease.BTC_UI_ENABLED === true);
  }

  /** USDT on Solana is shown only when the release says so (v0.4.0 offers SOL and USDC there). Ethereum keeps ETH, USDT and USDC. */
  function solUsdtUiEnabled() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    return Boolean(r && r.NoidRelease && r.NoidRelease.SOL_USDT_UI_ENABLED === true);
  }

  /** The release hides the test networks (release-scope.js TEST_NETWORKS_HIDDEN): offers, filter and post form are mainnet only. A page without the flag shows all. */
  function testNetworksHidden() {
    const r = typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : null;
    return Boolean(r && r.NoidRelease && r.NoidRelease.TEST_NETWORKS_HIDDEN === true);
  }

  function postNetworksFor(chain) {
    return testNetworksHidden() ? ["mainnet"] : CHAIN_NETWORKS[chain] || CHAIN_NETWORKS.eth;
  }

  function isBtcRow(o) {
    return Boolean(o && typeof o === "object" && (o.chain === "btc" || String(o.asset || "").toUpperCase() === "BTC"));
  }

  const CHAIN_LABELS = Object.freeze({
    eth: "Ethereum",
    sol: "Solana",
    btc: "Bitcoin",
  });

  const CHAIN_NETWORKS = Object.freeze({
    eth: Object.freeze(["mainnet", "sepolia"]),
    sol: Object.freeze(["mainnet", "devnet", "localnet"]),
    btc: Object.freeze(["signet", "regtest", "mainnet"]),
  });

  const ALL_NETWORKS = Object.freeze(["mainnet", "sepolia", "devnet", "localnet", "signet", "regtest"]);
  const ALL_ASSETS = Object.freeze(["ETH", "USDT", "USDC", "SOL", "BTC"]);

  const NETWORK_ASSETS = Object.freeze({
    "eth:mainnet": Object.freeze(["ETH", "USDT", "USDC"]),
    "eth:sepolia": Object.freeze(["ETH", "USDT", "USDC"]),
    "sol:mainnet": Object.freeze(["SOL", "USDT", "USDC"]),
    "sol:devnet": Object.freeze(["SOL", "USDC"]),
    "sol:localnet": Object.freeze(["SOL", "USDC"]),
    "btc:signet": Object.freeze(["BTC"]),
    "btc:regtest": Object.freeze(["BTC"]),
    "btc:mainnet": Object.freeze(["BTC"]),
  });

  const BTC_PUBKEY_HEX_RE = /^(?:02|03)[0-9a-f]{64}$/;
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

  const MAX_DEC_INT_DIGITS = 24;
  const DEC_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
  const NONNEG_INT_RE = /^(?:0|[1-9][0-9]{0,39})$/;
  const POSITIVE_INT_RE = /^[1-9][0-9]{0,39}$/;
  // Strip ASCII C0/DEL, C1 controls, soft hyphen, Arabic letter mark, and all Unicode Format (\p{Cf}) chars.
  const UNSAFE_DISPLAY_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\p{Cf}]/gu;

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
    if (chain === "btc") return asset !== "BTC";
    if (asset === "BTC") return chain !== "btc";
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
    return chain === "sol" ? ["SOL", "USDC"] : ["ETH", "USDC"];
  }

  function filterNetworkOptionsFor(chain) {
    if (chain === "btc") {
      return [
        ["", "All"],
        ["signet", "BTC (Signet)"],
        ["regtest", "BTC (Regtest)"],
        ["mainnet", "BTC (Mainnet — disabled)", !BTC_MAINNET_ENABLED],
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
    if (chain === "eth") {
      return [
        ["", "All"],
        ["mainnet", "mainnet"],
        ["sepolia", "sepolia"],
      ];
    }
    return [
      ["", "All"],
      ["mainnet", "mainnet"],
      ["sepolia", "sepolia"],
      ["devnet", "devnet"],
      ["localnet", "localnet"],
      ...(btcUiEnabled() ? [["signet", "BTC (Signet)"], ["regtest", "BTC (Regtest)"]] : []),
    ];
  }

  function filterAssetOptionsFor(chain) {
    if (chain === "btc") return [["", "All"], ["BTC", "BTC"]];
    // in the release the dollar coin comes first: one price in dollars is read the same on both chains
    if (chain === "eth") return testNetworksHidden() ? [["", "All"], ["USDC", "USDC"], ["ETH", "ETH"], ["USDT", "USDT"]] : [["", "All"], ["ETH", "ETH"], ["USDT", "USDT"], ["USDC", "USDC"]];
    if (chain === "sol") return testNetworksHidden() ? [["", "All"], ["USDC", "USDC"], ["SOL", "SOL"], ...(solUsdtUiEnabled() ? [["USDT", "USDT"]] : [])] : [["", "All"], ["SOL", "SOL"], ["USDC", "USDC"], ...(solUsdtUiEnabled() ? [["USDT", "USDT"]] : [])];
    // all chains: in the release the dollar coin is listed first, the way it is on each chain
    const all = ALL_ASSETS.filter((a) => a !== "BTC" || btcUiEnabled());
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
    if (network !== "signet" && network !== "regtest") return null;

    const profile = network === "regtest" ? "btc-regtest" : "btc-signet";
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

    const addrRe = network === "regtest" ? BTC_REGTEST_BECH32_RE : BTC_SIGNET_BECH32_RE;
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

    const state = {
      open: !root.hidden,
      tab: "all", // "all" | "buy-noid" | "sell-noid"
      filters: { chain: "", network: "", asset: "" },
      loading: false,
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
      preview: null, // { data, requestOrder }
      posted: [], // session posted orders: [{ order_id, pub, status, side, chain, network, asset, noid_display, quote_display }]
    };

    let refreshSeq = 0;

    function rehydrateActiveOrder(active) {
      if (!active || typeof active !== "object" || active.expired === true) return;
      const orderId = safeText(active.d || active.order_id || "", 64);
      if (!orderId) return;
      const asset = safeText(active.asset || "", 16).toUpperCase();
      const quoteDec = Object.prototype.hasOwnProperty.call(ASSET_DECIMALS, asset) ? ASSET_DECIMALS[asset] : 6;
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
        if (state.form.chain === "eth" && typeof defaults.eth === "string" && defaults.eth) {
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
      const res = await fetchFn(url, {
        cache: "no-store",
        ...init,
        headers,
      });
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

    async function copyInvite(inviteCode, btn) {
      const clean = safeText(inviteCode, 2048);
      if (!clean) return false;
      let ok = false;
      try {
        if (clipboard && typeof clipboard.writeText === "function") {
          await clipboard.writeText(clean);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (!ok && doc && typeof doc.execCommand === "function" && doc.body) {
        const ta = el("textarea", { class: "sr-only", "aria-hidden": "true" });
        ta.value = clean;
        doc.body.appendChild(ta);
        if (typeof ta.select === "function") ta.select();
        try {
          ok = doc.execCommand("copy");
        } catch {
          ok = false;
        }
        ta.remove();
      }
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
      const preserveAlert = Boolean(refreshOpts && refreshOpts.preserveAlert === true);
      const seq = ++refreshSeq;
      state.loading = true;
      if (!preserveAlert) {
        state.error = null;
        state.noticeMsg = null;
      }
      render();
      try {
        const url = buildSnapshotUrl(state.filters);
        const data = await apiRequest(url, { method: "GET" });
        if (seq !== refreshSeq) return state.snapshot;
        state.snapshot = normalizeSnapshotPayload(data);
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
              : `BTC is only supported on chain "btc", not ${f.chain}.`,
        };
      }
      if (isUsdtDisallowed(f.chain, f.network, f.asset)) {
        return {
          ok: false,
          error: `USDT is mainnet-only and cannot be posted on ${f.chain}/${f.network}.`,
        };
      }
      const noidRes = decimalToBaseUnits(f.noid_amount, ASSET_DECIMALS.NOID);
      if (!noidRes.ok) {
        return { ok: false, error: `NOID amount: ${noidRes.error}` };
      }
      const quoteDecimals = ASSET_DECIMALS[f.asset];
      if (quoteDecimals === undefined) {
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
                ? "Your Bitcoin compressed pubkey (02/03...) or Bech32 address (tb1...) is required."
                : "Your Ethereum address (0x...) is required.",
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
    }

    function open() {
      state.open = true;
      root.hidden = false;
      prefillAddressesIfEmpty();
      syncToggleButton();
      render();
      return refresh();
    }

    function close() {
      state.open = false;
      root.hidden = true;
      clearNode(root);
      syncToggleButton();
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
          const qDec = Object.prototype.hasOwnProperty.call(ASSET_DECIMALS, qAsset) ? ASSET_DECIMALS[qAsset] : null;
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
            el("td", {}, el("span", { class: `ob-badge asset-${assetClass(qAsset)}`, text: pairText })),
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
      const buyCount = snap.bids.length;
      const sellCount = snap.asks.length;
      const totalCount = buyCount + sellCount;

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
              render();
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
        makeTab("buy-noid", "Sell NOID", buyCount, "Swap your NOID for ETH / USDC / SOL"),
        makeTab("sell-noid", "Buy NOID", sellCount, "Swap ETH / USDC / SOL for NOID"),
      );

      const networkOptions = filterNetworkOptionsFor(state.filters.chain);
      const assetOptions = filterAssetOptionsFor(state.filters.chain);

      const filters = el(
        "div",
        { class: "ob-filters", role: "region", "aria-label": "Offer filters" },
        renderSelect(
          "ob-filter-chain",
          "Chain",
          [
            ["", "All"],
            ["eth", "Ethereum"],
            ["sol", "Solana"],
            ...(btcUiEnabled() ? [["btc", "Bitcoin"]] : []),
          ],
          state.filters.chain,
          (v) => {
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
          },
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

      return el("div", { class: "ob-controls" }, tabs, filters);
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
      const freezeNotice = Object.prototype.hasOwnProperty.call(ISSUER_FREEZE_LABEL, asset)
        ? ISSUER_FREEZE_LABEL[asset]
        : null;
      const quoteDecimals = Object.prototype.hasOwnProperty.call(ASSET_DECIMALS, asset) ? ASSET_DECIMALS[asset] : null;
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
          el("span", { class: `ob-badge asset-${assetClass(asset)}`, text: pairParts || "—" }),
          freezeNotice ? el("span", { class: "ob-freeze-chip", text: freezeNotice, title: ISSUER_FREEZE_DETAIL[asset] }) : null,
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
              dataset: { obAction: "take-offer" },
              onclick: () => takeOffer(rowOrder, inviteCode),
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
          { class: "ob-cell-mono" },
          el("span", { text: noidDisplay }),
          " ",
          coinMark("noid"),
          el("span", { class: "ob-c-noid", text: "NOID" }),
        ),
        el(
          "td",
          { class: "ob-cell-mono" },
          el("span", { text: quoteDisplay }),
          asset ? " " : null,
          asset ? coinMark(assetClass(asset)) : null,
          asset ? el("span", { class: `ob-c-${assetClass(asset)}`, text: asset }) : null,
          showSats ? el("span", { class: "ob-sats-hint", text: `(${satsRaw} sats)` }) : null,
        ),
        el("td", { class: "ob-cell-mono", text: priceDisplay }),
        el(
          "td",
          {},
          el("span", {
            class: `ob-badge ${sourceText === "Maker" ? "source-maker" : "source-board"}`,
            text: sourceText,
          }),
        ),
        el("td", { class: "ob-cell-mono", text: expiryText }),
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
      const header = el(
        "div",
        { class: `ob-side-head ${isBuy ? "sell" : "buy"}` },
        el("div", { class: "ob-side-title-wrap" }, el("h3", { text: `${title} (${rows.length})` }), subtext ? el("p", { class: "ob-side-sub", text: subtext }) : null),
        totalDisplay ? el("span", { class: "ob-side-total", text: `${safeText(totalDisplay, 32)} NOID` }) : null,
      );

      if (!rows.length) {
        return el(
          "section",
          { class: "ob-side-card", "aria-label": title, dataset: { side: sideKey } },
          header,
          el("p", { class: "ob-empty", text: `No open ${title} orders match the current filters.` }),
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
      const quoteDecimals = ASSET_DECIMALS[f.asset] || 6;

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
        const freezeWarning =
          warnings.length === 0 && Object.prototype.hasOwnProperty.call(ISSUER_FREEZE_DETAIL, pv.asset)
            ? [ISSUER_FREEZE_DETAIL[pv.asset]]
            : warnings;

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
          f.asset === "ETH" || f.asset === "BTC" ? "e.g. 0.001" : f.asset === "SOL" ? "e.g. 0.01" : "e.g. 5",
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
              : "Your Ethereum address",
          f.maker_quote_addr,
          f.chain === "sol" ? "Base58 pubkey" : f.chain === "btc" ? "02... or tb1..." : "0x...",
          f.chain === "sol"
            ? "Public Solana Ed25519 address (never a secret)."
            : f.chain === "btc"
              ? "66-char lowercase compressed secp256k1 pubkey or canonical lowercase Bech32/Bech32m address (tb1.../bcrt1...; never a secret)."
              : "Your Ethereum address. It is public; it is never a secret.",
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
        Object.prototype.hasOwnProperty.call(ISSUER_FREEZE_DETAIL, f.asset) && !mainnetLocked
          ? el("p", {
              class: "ob-notice ob-span-2",
              role: "note",
              text: ISSUER_FREEZE_DETAIL[f.asset],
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
                  text: item.status,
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

    function render() {
      syncToggleButton();
      if (!state.open) return;
      if (!btcUiEnabled()) {
        if (state.filters.chain === "btc") state.filters.chain = "";
        if (state.form.chain === "btc") state.form.chain = "eth";
      }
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

      const showBuy = state.tab === "all" || state.tab === "buy-noid";
      const showSell = state.tab === "all" || state.tab === "sell-noid";
      const grid = el(
        "div",
        { class: showBuy && showSell ? "ob-grid two-col" : "ob-grid" },
        showBuy
          ? renderSideTable(
              "buy-noid",
              "Sell NOID",
              snap.bids,
              snap.totals ? snap.totals.bid_noid_display : null,
              "Swap your NOID for ETH / USDC / SOL",
            )
          : null,
        showSell
          ? renderSideTable(
              "sell-noid",
              "Buy NOID",
              snap.asks,
              snap.totals ? snap.totals.ask_noid_display : null,
              "Swap ETH / USDC / SOL for NOID",
            )
          : null,
      );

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
        renderSummaryStrip(snap),
        warningsBox,
        renderPostDrawer(),
        grid,
        renderPostedSection(),
      ];
      for (const node of parts) {
        if (node) root.appendChild(node);
      }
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
      postViaSwap,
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
      onTakeOffer: typeof H.onTakeOffer === "function" ? H.onTakeOffer : undefined, // set only in the program, where New swap exists
      onPostOffer: typeof H.onPostOffer === "function" ? H.onPostOffer : undefined, // set only in the program: an offer is posted from a prepared swap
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
    CHAIN_NETWORKS,
    NETWORK_ASSETS,
    ISSUER_FREEZE_LABEL,
    safeText,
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
