/* noid-swap release scope for the operator console UI (window.NoidRelease; module.exports in Node).
 *
 * `BTC_UI_ENABLED` decides whether the Bitcoin tab, the Bitcoin chain/asset choices of the Orderbook and the
 * Bitcoin swap panel are VISIBLE. It is a display switch only: it never enables anything. The Bitcoin
 * backend (btc/, swap-cli btc, ui/app/lib/btc-*.js) is untouched and every Bitcoin Mainnet gate stays fail-closed
 * (`BTC_MAINNET_ENABLED = false` in swap-cli/src/btc_params.rs, ui/app/lib/btc-invitation.js, btc/src/network.js).
 *
 * v0.4.0 ships Solana Mainnet + Ethereum only, so this is `false`. To show Bitcoin again (v0.5.0) change this one
 * value to `true`. A page that does not load this file reads "undefined" and hides Bitcoin too (fail-closed).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && typeof root === "object") root.NoidRelease = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";
  return Object.freeze({
    BTC_UI_ENABLED: false,
  });
});
