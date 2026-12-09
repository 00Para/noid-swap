"use strict";
/**
 * The "Limits and risks" card (R6) as data, and `card(el, facts)` that builds it with the page's own `el` builder (the pattern of the pure builders in program.js). The swap page's approval
 * (batch B) and the program's own screen (batch C) both call it, so the card is the same in both places. Display only: nothing here is a gate; the server never checks that the card was read.
 * Loaded by node (`require`) and by the page (`window.NoidLimits`, which needs `window.NoidLaunch` loaded first).
 *
 * `TRACK`, the track record, is a frozen constant with `as_of` and `version`. A test fails when `TRACK.version` is not the version of desktop/package.json, so every release has to update the
 * counts together with the version.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./launchfacts"));
  else root.NoidLimits = factory(root.NoidLaunch);
})(typeof self !== "undefined" ? self : this, function (L) {
  const TRACK = Object.freeze({
    version: "0.7.0",
    as_of: "2026-12-09",
    settled: 1,
    refunded: 0,
    note: "both sides run by the developer, with the terminal tools, before this program",
  });

  const HEADING = "Limits and risks";
  const READ_BUTTON = "I have read this";
  const LINK_TEXT = "Limits and risks";

  const PROFILE_LABELS = Object.freeze({
    production: "Ethereum mainnet",
    sepolia: "Ethereum Sepolia",
    rehearsal: "rehearsal chain",
    base: "Base",
    "base-sepolia": "Base Sepolia",
    optimism: "Optimism",
    "optimism-sepolia": "Optimism Sepolia",
    arbitrum: "Arbitrum One",
    "arbitrum-sepolia": "Arbitrum Sepolia",
    polygon: "Polygon PoS",
    "polygon-amoy": "Polygon Amoy",
    bsc: "BNB Smart Chain",
    "bsc-testnet": "BSC Testnet",
  });

  const numText = (n) => (typeof n === "number" && Number.isFinite(n) ? (Number.isInteger(n) ? L.groupInt(String(n)) : String(n)) : null);

  /**
   * The card's rows. `facts`: { max_noid, max_eth, max_token, asset, profile } (numbers, from `prog.form.profiles[profile]`; a row whose figure is missing is left out) and optionally { track } to override TRACK (tests).
   * When `facts.asset` is `"USDT"` or `"USDC"`, the text explicitly distinguishes the admin-free swap HTLC contract from the centralized token issuer (Tether / Circle, or Binance-Peg custodian on BSC) freeze, blacklist, upgrade and $1 depeg risks.
   * @returns {{heading:string, rows:{id:string, heading:string, verdict:string|null, text:string|null, items:string[]|null}[]}}
   */
  function rows(facts = {}) {
    const f = facts || {};
    const profile = typeof f.profile === "string" && Object.prototype.hasOwnProperty.call(L.PROFILES, f.profile) ? f.profile : "production";
    const prof = L.PROFILES[profile];
    const nativeAsset = (prof && prof.native_asset) || "ETH";
    const netLabel = PROFILE_LABELS[profile] || "Ethereum mainnet";
    const rawAsset = typeof f.asset === "string" && f.asset.trim() ? f.asset.trim().toUpperCase() : nativeAsset;
    const isErc20 = rawAsset === "USDT" || rawAsset === "USDC";
    const asset = isErc20 ? rawAsset : rawAsset === "POL" || rawAsset === "BNB" || rawAsset === "SOL" ? rawAsset : nativeAsset;
    const isBsc = profile === "bsc" || profile === "bsc-testnet";
    const isBscStable = isBsc && isErc20;
    const issuer = isBscStable ? "Binance-Peg (custodied by Binance)" : asset === "USDT" ? "Tether" : asset === "USDC" ? "Circle" : null;
    const track = f.track || TRACK;
    const usual = prof.usual_min;
    const aliceBack = L.fmtBack(L.backAfter(profile, "alice"));
    const bobBack = L.fmtBack(L.backAfter(profile, "bob"));
    const n = L.bobOnlineMin(profile);
    const out = [];
    if (isBscStable) {
      out.push({
        id: "holds",
        heading: "Who holds your coins",
        verdict: `Swap contract: nobody else. ${asset} on BSC: Binance-Peg token custodied by Binance.`,
        text: `Your coins sit in this swap's own wallet on this computer, then in one swap contract on each chain. No company, server or person can move coins out of the swap contract. However, ${asset} on BNB Smart Chain is a Binance-Peg bridged token custodied by Binance (not native Tether/Circle), which carries custodian, bridge, freeze and depeg risk.`,
        items: null,
      });
      out.push({
        id: "admin",
        heading: "Admin keys",
        verdict: `None on the swap contracts. Binance controls Binance-Peg ${asset}.`,
        text: `The swap contracts have no owner, no pause and no upgrade key, and an update of this program never changes a swap that is running. However, Binance holds custodian, bridge, freeze, blacklist and upgrade keys on Binance-Peg ${asset}, and ${asset} can lose its $1 peg.`,
        items: null,
      });
    } else if (isErc20) {
      out.push({
        id: "holds",
        heading: "Who holds your coins",
        verdict: `Swap contract: nobody else. ${asset} token: ${issuer} can freeze addresses.`,
        text: `Your coins sit in this swap's own wallet on this computer, then in one swap contract on each chain. No company, server or person can move coins out of the swap contract. However, ${asset} is issued by ${issuer}, which can freeze or blacklist ${netLabel} addresses holding ${asset}.`,
        items: null,
      });
      out.push({
        id: "admin",
        heading: "Admin keys",
        verdict: `None on the swap contracts. ${issuer} holds keys on ${asset}.`,
        text: `The swap contracts have no owner, no pause and no upgrade key, and an update of this program never changes a swap that is running. However, ${issuer} holds admin, freeze, blacklist and upgrade keys on the ${asset} token contract, and ${asset} can lose its $1 peg.`,
        items: null,
      });
    } else {
      out.push({ id: "holds", heading: "Who holds your coins", verdict: "Nobody else.", text: "Your coins sit in this swap's own wallet on this computer, then in one contract on each chain. No company, server or person can move them. Either both sides get their coins, or both get them back.", items: null });
      out.push({ id: "admin", heading: "Admin keys", verdict: "None.", text: "The two contracts have no owner, no pause and no upgrade. Nobody can change a swap's terms once it is made. An update of this program never changes a swap that is running.", items: null });
    }
    out.push({ id: "stop", heading: "What can stop a swap", verdict: null, text: "Either side can stop before locking; then only network fees are lost. After the locks, a computer that is off, a node or public RPC that cannot be reached, an L2 sequencer pause, network fees above your fee cap or one of the program's checks can stop it; then each side's coins come back after the deadline.", items: null });
    out.push({
      id: "lose",
      heading: "How you can lose",
      verdict: null,
      text: null,
      items: [
        `If you sell ${asset} and your computer is off after the other person takes the ${asset}: your program has at least about ${n} minutes to claim the NOID. If it misses that, the other person can take the NOID back and you have lost the ${asset}.`,
        `If you sell ${asset} to someone who controls most of Parano1d's mining: they can take both sides. One address has mined about three quarters of recent blocks. Sell ${asset} only to someone you have a reason to trust.`,
        "The code, and the hash function behind the NOID lock, have not been reviewed by outside experts. A flaw could cost the coins of a swap. Keep amounts small.",
        ...(isBscStable
          ? [`Binance-Peg ${asset} on BNB Smart Chain is custodied by Binance (not native Tether/Circle). Custodian insolvency, bridge failure, or freezing the HTLC contract or either payout address mid-swap can block claim, refund or sweep, and ${asset} can lose its $1 peg.`]
          : isErc20
            ? [`${issuer} holds freeze, blacklist and upgrade keys on the ${asset} contract. Freezing the HTLC contract or either payout address mid-swap can block claim, refund or sweep, and ${asset} can lose its $1 peg.`]
            : []),
      ],
    });
    const mn = numText(f.max_noid);
    const mq = isErc20 ? numText(f.max_token !== undefined ? f.max_token : f.max_eth) : numText(f.max_eth);
    if (mn !== null && mq !== null) out.push({ id: "caps", heading: "Limits per swap", verdict: null, text: `At most ${mn} NOID and ${mq} ${asset} per swap. The program refuses more.`, items: null });
    out.push({ id: "time", heading: "Time", verdict: null, text: `About ${usual} minutes when both sides are online. If the swap stops, NOID can stay locked ${aliceBack} and ${asset} ${bobBack} before they come back.`, items: null });
    out.push({ id: "track", heading: "Track record", verdict: null, text: `On Ethereum mainnet so far: ${track.settled} settled, ${track.refunded} refunded (${track.note}). Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain (where USDT/USDC are Binance-Peg custodied tokens), Solana (SOL/USDC), and Bitcoin Mainnet (BTC P2WSH HTLC) are early-mainnet deployments with limited live history. As of ${track.as_of}.`, items: null });
    return { heading: HEADING, rows: out };
  }

  /**
   * The card as a DOM node: `section.limits` with an h2 and one `div.lim-row` per row (an h3, the verdict in bold when there is one, a paragraph, or an ordered list for "How you can lose").
   * `el(tag, attrs, ...kids)` is the page's builder. `opts.headingId` sets the h2's id (the approval points `aria-labelledby` at it); `opts.level` is the heading's level (default 2).
   */
  function card(el, facts, opts = {}) {
    const d = rows(facts);
    const h = el(`h${opts.level || 2}`, { class: "lim-h", id: opts.headingId || null, text: d.heading });
    const kids = d.rows.map((r) =>
      el(
        "div",
        { class: "lim-row", dataset: { limit: r.id } },
        el("h3", { class: "lim-t", text: r.heading }),
        r.verdict ? el("p", { class: "lim-v" }, el("strong", { text: r.verdict })) : null,
        r.text ? el("p", { class: "lim-p", text: r.text }) : null,
        r.items ? el("ol", { class: "lim-list" }, r.items.map((t) => el("li", { text: t }))) : null,
      ),
    );
    return el("section", { class: "limits", "aria-label": d.heading }, h, ...kids);
  }

  return { TRACK, HEADING, READ_BUTTON, LINK_TEXT, rows, card };
});
