'use strict';
/*
 * Network selection.
 *
 * bitcoinjs-lib ships three network objects: `bitcoin` (mainnet), `testnet`
 * and `regtest`. There is NO separate `signet` object: signet (and testnet4)
 * use the same address/WIF parameters as testnet (bech32 hrp "tb", WIF 0xef),
 * so "signet" here is an alias of `testnet`. Regtest has its own hrp ("bcrt").
 *
 * Default is testnet/signet. Override per call (`network: 'mainnet'`), or
 * process-wide with the BTC_NETWORK environment variable. Mainnet is never
 * selected implicitly.
 *
 * Live (Esplora) tooling: `signet` is the default and `mainnet` is explicit (`--network mainnet` or
 * `BTC_NETWORK=mainnet`), gated by BTC_MAINNET_ENABLED (true as of v0.6.0). The flag is a source constant,
 * mirroring swap-cli/src/btc_params.rs and ui/app/lib/btc-invitation.js; it is NEVER read from the environment
 * or a CLI flag. If switched back to false, only a programmatic caller that passes `allowMainnetForTest: true`
 * explicitly gets past it; scripts/live.js `main()` never does.
 */
const bitcoin = require('bitcoinjs-lib');

/** Bitcoin mainnet is ENABLED for v0.6.0 (swap-cli/src/btc_params.rs and ui/app/lib/btc-invitation.js carry the same pin). */
const BTC_MAINNET_ENABLED = true;

// Pinned genesis hashes (swap-cli/src/btc_params.rs).
const BTC_MAINNET_GENESIS = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const BTC_SIGNET_GENESIS = '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6';
const BTC_REGTEST_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';

/** Per-network parameters of the live tooling, matching swap-cli/src/btc_params.rs. */
const NETWORK_PROFILES = Object.freeze({
  signet: Object.freeze({
    profile: 'btc-signet',
    bech32Hrp: 'tb',
    wifVersion: 0xef,
    genesis: BTC_SIGNET_GENESIS,
    defaultPrimaryApi: 'https://mempool.space/signet/api',
    defaultFallbackApi: 'https://blockstream.info/signet/api',
    minLockSats: 5_000,
    maxLockSats: 2_000_000,
    defaultMaxFeeRate: 50,
    minConfirmations: 3,
    claimCutoffBlocks: 6,
    minLockBlocks: 12,
    requireDualDefault: false,
  }),
  mainnet: Object.freeze({
    profile: 'btc-mainnet',
    bech32Hrp: 'bc',
    wifVersion: 0x80,
    genesis: BTC_MAINNET_GENESIS,
    defaultPrimaryApi: 'https://mempool.space/api',
    defaultFallbackApi: 'https://blockstream.info/api',
    minLockSats: 10_000,
    maxLockSats: 25_000_000,
    defaultMaxFeeRate: 200,
    minConfirmations: 3,
    claimCutoffBlocks: 6,
    minLockBlocks: 12,
    requireDualDefault: true,
  }),
});

const NAMES = {
  testnet: bitcoin.networks.testnet,
  signet: bitcoin.networks.testnet,
  testnet4: bitcoin.networks.testnet,
  regtest: bitcoin.networks.regtest,
  mainnet: bitcoin.networks.bitcoin,
  bitcoin: bitcoin.networks.bitcoin,
};

function resolveNetwork(network) {
  if (network === undefined || network === null) {
    network = process.env.BTC_NETWORK || 'testnet';
  }
  if (typeof network === 'string') {
    const n = NAMES[network.toLowerCase()];
    if (!n) {
      throw new Error(
        `unknown network "${network}" (use one of: ${Object.keys(NAMES).join(', ')})`
      );
    }
    return n;
  }
  if (typeof network === 'object' && typeof network.bech32 === 'string') return network;
  throw new Error('network must be a name or a bitcoinjs-lib network object');
}

/**
 * The networks the live Esplora tooling serves are exactly `signet` and `mainnet`. When BTC_MAINNET_ENABLED is true
 * (v0.6.0+), both are allowed; if BTC_MAINNET_ENABLED is switched back to false, `mainnet` is refused (an Error that
 * contains MAINNET_DISABLED and "BTC_MAINNET_ENABLED = false", with code 'MAINNET_DISABLED') unless the caller passes
 * the explicit boolean `allowMainnetForTest: true`. Returns the canonical name.
 */
function assertNetworkAllowed(networkName, { allowMainnetForTest = false } = {}) {
  const name = typeof networkName === 'string' ? networkName.trim().toLowerCase() : networkName;
  if (name !== 'signet' && name !== 'mainnet') {
    throw new Error(`unsupported network ${JSON.stringify(typeof networkName === 'string' ? networkName.slice(0, 40) : String(networkName))} for the live Esplora tooling (use signet or mainnet)`);
  }
  if (name === 'mainnet' && !BTC_MAINNET_ENABLED && allowMainnetForTest !== true) {
    const e = new Error('MAINNET_DISABLED: Bitcoin mainnet is disabled (BTC_MAINNET_ENABLED = false); refusing fail-closed. Use signet.');
    e.code = 'MAINNET_DISABLED';
    throw e;
  }
  return name;
}

module.exports = {
  resolveNetwork,
  NETWORK_NAMES: Object.keys(NAMES),
  BTC_MAINNET_ENABLED,
  BTC_MAINNET_GENESIS,
  BTC_SIGNET_GENESIS,
  BTC_REGTEST_GENESIS,
  NETWORK_PROFILES,
  assertNetworkAllowed,
};
