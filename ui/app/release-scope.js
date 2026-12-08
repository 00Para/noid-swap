/* noid-swap release scope for the operator console UI (window.NoidRelease; module.exports in Node).
 *
 * `BTC_UI_ENABLED` decides whether the Bitcoin tab, the Bitcoin chain/asset choices of the Orderbook and the
 * Bitcoin swap panel are VISIBLE. It is a display switch only: it never enables anything the backend does not
 * already allow.
 *
 * v0.6.0 ships 8 live mainnets: Ethereum, Base, Optimism, Arbitrum One, Polygon PoS, BNB Smart Chain,
 * Solana, and Bitcoin Mainnet, so `BTC_UI_ENABLED` and `BTC_START_ON_MAINNET` are `true`. A page that does not
 * load this file reads "undefined" and hides Bitcoin (fail-closed).
 *
 * `EVM_L2_UI_ENABLED` shows the Multi-EVM L2/sidechain choices (Base, Optimism, Arbitrum One, Polygon PoS,
 * BNB Smart Chain) in the console and Orderbook.
 *
 * `SOL_USDT_UI_ENABLED` is the same kind of switch for USDT on Solana: offers SOL and USDC (SPL) on Solana, so
 * it is `false` and the Solana panel and the Orderbook do not offer USDT there. Ethereum keeps ETH, USDT and USDC.
 * `TEST_NETWORKS_HIDDEN` hides Sepolia, Amoy, BSC Testnet, devnet, localnet, Signet, and Regtest offers and choices
 * from the Orderbook and swap panels, so a release build shows mainnet only. A display switch only: nothing in the
 * backend changes, and a page that does not load this file shows every network as before.
 * `SOL_START_ON_MAINNET` and `BTC_START_ON_MAINNET` make the Solana and Bitcoin panels open on mainnet with the
 * release's two default independent endpoints. Neither switch enables anything the backend does not already allow.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else if (root && typeof root === "object") root.NoidRelease = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";
  return Object.freeze({
    BTC_UI_ENABLED: true,
    BTC_START_ON_MAINNET: true,
    EVM_L2_UI_ENABLED: true,
    SOL_USDT_UI_ENABLED: false,
    SOL_START_ON_MAINNET: true,
    TEST_NETWORKS_HIDDEN: true,
  });
});
