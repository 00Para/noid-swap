"use strict";
/*
 * Remote Parano1d mode: "Two public HTTPS nodes (no local sync required)". An explicit opt-in next to the default, "Local node (recommended)".
 *
 * The rules live here once, with no dependency, so the program settings (ui/app/lib/programsettings.js), run.json's create-time rules (runsettings.js), the swap form (swapset.js) and the
 * desktop node check (desktop/lib/nodecheck.js) all apply the same ones:
 *
 *   - TWO https:// endpoints, never one: no http:// (loopback is the local mode), no user name or password, no fragment, no IP literal, no name that stays on a machine or a LAN,
 *     and two DIFFERENT normalized host names (the same host on another port is the same operator). There is no single-node switch in this mode.
 *   - Every message names the key and the rule, never the address: a node address may carry an API key in its path.
 *   - The caps: while the chain is read through two public nodes (whose agreement is only as good as their independence) every supported asset across all 8 chains is explicitly
 *     bounded; an unknown asset or unexpected decimal precision fails closed (0n) and never bypasses remote caps.
 *
 * Nothing here talks to a network.
 */

const MAX_URL = 2048;
const URL_CHARS = /^[A-Za-z0-9\-._~:/?@&=+%[\]]+$/;

const BSC_PROFILES = new Set(["bsc", "bsc-testnet"]);

/**
 * Per-swap caps across all 8 chains while the Parano1d chain is read through two public nodes (aligned with the 2,000 NOID / 0.1 ETH / 250 USDC-USDT baseline).
 * The lower cap of the profile still applies on a test network. Run your own local node to swap up to the full limits.
 */
const REMOTE_ASSETS = Object.freeze(
  Object.assign(Object.create(null), {
    NOID: Object.freeze({ cap: 2_000_000_000n, decimals: 6, text: "2,000 NOID" }),
    ETH: Object.freeze({ cap: 10n ** 17n, decimals: 18, text: "0.1 ETH" }),
    POL: Object.freeze({ cap: 500n * 10n ** 18n, decimals: 18, text: "500 POL" }),
    BNB: Object.freeze({ cap: 4n * 10n ** 17n, decimals: 18, text: "0.4 BNB" }),
    SOL: Object.freeze({ cap: 1_500_000_000n, decimals: 9, text: "1.5 SOL" }),
    BTC: Object.freeze({ cap: 500_000n, decimals: 8, text: "0.005 BTC" }),
    USDC: Object.freeze({ cap: 250_000_000n, decimals: 6, cap18: 250n * 10n ** 18n, text: "250 USDC" }),
    USDT: Object.freeze({ cap: 250_000_000n, decimals: 6, cap18: 250n * 10n ** 18n, text: "250 USDT" }),
  }),
);

const REMOTE_CAPS = Object.freeze({
  noid_micro: REMOTE_ASSETS.NOID.cap, // 2,000 NOID (6 decimals)
  eth_wei: REMOTE_ASSETS.ETH.cap, // 0.1 ETH (18 decimals: Ethereum, Base, Optimism, Arbitrum)
  pol_wei: REMOTE_ASSETS.POL.cap, // 500 POL (18 decimals: Polygon PoS)
  bnb_wei: REMOTE_ASSETS.BNB.cap, // 0.4 BNB (18 decimals: BNB Smart Chain)
  sol_lamports: REMOTE_ASSETS.SOL.cap, // 1.5 SOL (9 decimals: Solana)
  btc_sats: REMOTE_ASSETS.BTC.cap, // 0.005 BTC (8 decimals: Bitcoin)
  erc20_base_units: REMOTE_ASSETS.USDC.cap, // 250 USDT or USDC (6 decimals: Ethereum, Base, Optimism, Arbitrum, Polygon, Solana)
  erc20_base_units_18: REMOTE_ASSETS.USDC.cap18, // 250 USDT or USDC (18 decimals: BNB Smart Chain Binance-Peg)
  assets: REMOTE_ASSETS,
  text: Object.freeze({
    noid: "2,000 NOID",
    eth: "0.1 ETH",
    pol: "500 POL",
    bnb: "0.4 BNB",
    sol: "1.5 SOL",
    btc: "0.005 BTC",
    erc20: "250",
    usdc: "250 USDC",
    usdt: "250 USDT",
  }),
});

/** What the person is shown beside the setting and in the approval (one text, so the words never drift between places). */
const REMOTE_NODES_NOTE =
  "Two public nodes will see this computer's IP address and which swap queries you make. If the two nodes work together they can lie about the Parano1d chain, and the program cannot tell. Run your own local Parano1d node for higher security.";

const REMOTE_STATEMENT =
  "I understand that this swap reads the Parano1d chain through two public nodes, not my own. Both see my IP address and my swap's queries, and if the two work together they can lie about the chain. A local Parano1d node is safer.";

/** Optional 1-click public Parano1d HTTPS preset for zero-sync onboarding (both 00-operated on separate European providers; uptime redundancy, not independent-operator trust). */
const PUBLIC_PRESET = Object.freeze({
  first: "https://rpc1.no1dwallet.tech",
  second: "https://rpc2.no1dwallet.tech",
});

const PRIVATE_SUFFIX = /\.(?:localhost|local|localdomain|internal|intranet|lan|home|home\.arpa|corp|private)$/;

/** The host name of an https address as the URL parser reads it, lower case, no trailing dot; null for anything that is not a parseable address. */
function hostKey(url) {
  if (typeof url !== "string") return null;
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return h || null;
  } catch {
    return null;
  }
}

/** Is the host name a plain public-looking DNS name (at least two labels, letters, digits and hyphens; no IP literal, no machine-local or LAN name)? */
function publicHostProblem(h) {
  if (h === null) return "not a valid address";
  if (h.includes(":") || h.startsWith("[")) return "a host name, not an IP address";
  if (/^[0-9.]+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return "a host name, not an IP address";
  if (h === "localhost" || PRIVATE_SUFFIX.test(h)) return "a public host name, not a name on this machine or a local network";
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h)) return "not a plain host name";
  return null;
}

/**
 * Problem text (never the address) of ONE remote Parano1d endpoint, or null. https:// only; at most 2048 characters; no whitespace, control or non-ASCII character; no user name or
 * password part; no fragment; a plain public host name; a port from 1 to 65535. A path or a query is allowed (a provider's API key often sits there) and never shown by the page.
 */
function remoteUrlProblem(s) {
  if (typeof s !== "string") return "text expected";
  if (s.length === 0 || s.length > MAX_URL) return `1 to ${MAX_URL} characters`;
  if (/[\x00-\x20\x7f-\uffff\\]/.test(s)) return "no whitespace, control, non-ASCII or backslash characters";
  if (!URL_CHARS.test(s)) return "contains a character that is not allowed in a node address";
  if (/^http:/i.test(s)) return "an https:// address: public Parano1d nodes are never reached over plain http://";
  const m = /^https:\/\/([^/?#]*)([^#]*)$/.exec(s);
  if (!m) return "an https:// address";
  const authority = m[1];
  if (authority.includes("@")) return "no user name or password part";
  const a = /^([^:]*)(?::(\d{1,5}))?$/.exec(authority);
  if (!a) return "not a plain host name";
  if (a[2] !== undefined && (Number(a[2]) < 1 || Number(a[2]) > 65535)) return "port out of range";
  const host = hostKey(s);
  if (host === null || host !== a[1].toLowerCase().replace(/\.$/, "")) return "not a plain host name";
  return publicHostProblem(host);
}

/** True for an address that names a remote node: https and not a name or literal of this machine. (https to 127.0.0.1 is a local TLS front, left as it was.) */
function isRemoteNoidUrl(s) {
  if (typeof s !== "string" || !/^https:\/\//i.test(s)) return false;
  const h = hostKey(s);
  if (h === null) return false;
  return !(h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1" || h.endsWith(".localhost"));
}

/**
 * The pair rule: two endpoints, each valid, on two different normalized host names. Returns null, or `{ key: "first"|"second"|"pair", why }` (the first problem; no address in `why`).
 * A missing second node is a problem of the pair: there is no single-node mode.
 */
function pairProblem(first, second) {
  if (first === null || first === undefined || first === "") return { key: "first", why: "required: remote mode needs two public https:// nodes" };
  if (second === null || second === undefined || second === "") return { key: "second", why: "required: remote mode needs two public https:// nodes, never one" };
  const w1 = remoteUrlProblem(first);
  if (w1) return { key: "first", why: w1 };
  const w2 = remoteUrlProblem(second);
  if (w2) return { key: "second", why: w2 };
  if (hostKey(first) === hostKey(second)) return { key: "second", why: "must be a different node from the first (a different host name)" };
  return null;
}

/**
 * The remote cap (BigInt base units) for one asset/kind, or null when the asset or decimal precision is unknown.
 * Accepts legacy kinds (`"noid"`, `"eth"`, `"erc20"`) and explicit tickers across all 8 chains (`"NOID"`, `"ETH"`, `"POL"`, `"BNB"`, `"SOL"`, `"BTC"`, `"USDC"`, `"USDT"`).
 * For stablecoins (`"erc20"`, `"USDC"`, `"USDT"`), honors `opts.decimals` (6 or 18) or `opts.profile`/`opts.chain` (`"bsc"`/`"bsc-testnet"` -> 18 decimals, else 6 decimals).
 */
function capFor(kind, opts = {}) {
  if (typeof kind !== "string") return null;
  const k = kind.trim().toUpperCase();
  if (!k) return null;
  const o = opts && typeof opts === "object" ? opts : {};
  const hasDec = o.decimals !== undefined && o.decimals !== null;
  if (k === "ERC20" || k === "USDC" || k === "USDT") {
    const hasProfile = typeof o.profile === "string" && o.profile.trim() !== "";
    const hasChain = typeof o.chain === "string" && o.chain.trim() !== "";
    const profileIsBsc = hasProfile ? BSC_PROFILES.has(o.profile.trim()) : null;
    const chainIsBsc = hasChain ? o.chain.trim().toLowerCase() === "bsc" : null;
    const nonBscExplicit = profileIsBsc === false || chainIsBsc === false;
    const isBsc = !nonBscExplicit && (profileIsBsc === true || chainIsBsc === true);
    if (hasDec) {
      if (o.decimals === 6) return REMOTE_CAPS.erc20_base_units;
      if (o.decimals === 18) {
        if (nonBscExplicit) return null;
        return REMOTE_CAPS.erc20_base_units_18;
      }
      return null;
    }
    return isBsc ? REMOTE_CAPS.erc20_base_units_18 : REMOTE_CAPS.erc20_base_units;
  }
  const spec = REMOTE_ASSETS[k];
  if (!spec) return null;
  if (hasDec && o.decimals !== spec.decimals) return null;
  return spec.cap;
}

/** Human-readable remote cap text for an asset/kind, or null when unknown. */
function capTextFor(kind) {
  if (typeof kind !== "string") return null;
  const k = kind.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(REMOTE_CAPS.text, k) ? REMOTE_CAPS.text[k] : null;
}

/**
 * The lower of a profile's own cap and the remote cap.
 * Fails closed (`0n`) on any unknown asset, unexpected decimal precision, or invalid profileCap so an unknown asset can never bypass remote caps.
 */
function capped(profileCap, kind, opts) {
  if (typeof profileCap !== "bigint" || profileCap < 0n) return 0n;
  const c = capFor(kind, opts);
  if (c === null) return 0n;
  return c < profileCap ? c : profileCap;
}

module.exports = { MAX_URL, REMOTE_CAPS, REMOTE_NODES_NOTE, REMOTE_STATEMENT, PUBLIC_PRESET, hostKey, remoteUrlProblem, isRemoteNoidUrl, pairProblem, capFor, capTextFor, capped };
