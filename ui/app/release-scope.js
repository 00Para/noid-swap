/* noid-swap release scope for the operator console UI (window.NoidRelease; module.exports in Node).
 *
 * `BTC_UI_ENABLED` decides whether the Bitcoin tab, the Bitcoin chain/asset choices of the Orderbook and the
 * Bitcoin swap panel are VISIBLE. It is a display switch only: it never enables anything. The Bitcoin
 * backend (btc/, swap-cli btc, ui/app/lib/btc-*.js) is untouched and every Bitcoin Mainnet gate stays fail-closed
 * (`BTC_MAINNET_ENABLED = false` in swap-cli/src/btc_params.rs, ui/app/lib/btc-invitation.js, btc/src/network.js).
 *
 * v0.5.0 ships Ethereum, Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain, and Solana Mainnet (Bitcoin
 * remains hidden until Bitcoin Mainnet is enabled), so `BTC_UI_ENABLED` stays `false`. A page that does not load
 * this file reads "undefined" and hides Bitcoin too (fail-closed).
 *
 * `EVM_L2_UI_ENABLED` shows the Multi-EVM L2/sidechain choices (Base, Optimism, Arbitrum One, Polygon PoS,
 * BNB Smart Chain) in the console and Orderbook for v0.5.0.
 *
 * `SOL_USDT_UI_ENABLED` is the same kind of switch for USDT on Solana: v0.5.0 offers SOL and USDC (SPL) on Solana, so
 * it is `false` and the Solana panel and the Orderbook do not offer USDT there. Ethereum keeps ETH, USDT and USDC.
 * `TEST_NETWORKS_HIDDEN` hides Sepolia, Amoy, BSC Testnet, devnet and localnet offers and choices from the Orderbook (the offers list, its Network filter and
 * the Post offer form), so a release build shows mainnet only. A display switch only: nothing in the backend changes, and a page that
 * does not load this file shows every network as before.
 * `SOL_START_ON_MAINNET` makes the Solana panel open on mainnet with the release's two default endpoints, so a person
 * is never asked for a network or a web address. Neither switch enables anything the backend does not already allow.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else if (root && typeof root === "object") root.NoidRelease = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";
  return Object.freeze({
    BTC_UI_ENABLED: false,
    EVM_L2_UI_ENABLED: true,
    SOL_USDT_UI_ENABLED: false,
    SOL_START_ON_MAINNET: true,
    TEST_NETWORKS_HIDDEN: true,
  });
});
