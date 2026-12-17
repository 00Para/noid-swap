"use strict";
/*
 * Two-Sided Orderbook & Public Board Codec/Engine (v2, kind 32871).
 *
 * Zero external dependencies: uses only Node.js built-ins and existing modules under
 * `ui/app/lib/`. All monetary amounts, prices, midpoints, spreads, and market-reference
 * deviations use exact BigInt integer arithmetic (zero IEEE-754 float math).
 *
 * Security invariants:
 *   - Untrusted Nostr events are verified fail-closed: byte size <= 4096 B before signature
 *     check, NIP-01 id + BIP-340 Schnorr signature (`board/note.verifyEvent`), strict tag
 *     allowlist (no unknown, repeated, or prototype-pollution tags), NIP-13 PoW commitment,
 *     strict expiry bounds (<= 24 h), exact BigInt dust/rent/cap floors, strict address
 *     checks (Parano1d Bech32m `o1...`, Ethereum EIP-55 non-zero, Solana canonical 32-byte
 *     Base58 on-Ed25519-curve non-reserved, Bitcoin canonical lowercase compressed secp256k1
 *     pubkey or BIP-173/BIP-350 Bech32/Bech32m address), and full cross-check of optional `invite` tags.
 *   - Solana Mainnet fails closed unconditionally while `SOL_PINNED_PROGRAMS.mainnet === null`
 *     (matching `sol-invitation.js`: caller overrides for mainnet are forbidden).
 *   - Bitcoin Mainnet fails closed unconditionally while `BTC_MAINNET_ENABLED === false`
 *     (matching `btc-invitation.js` and `swap-cli/src/btc_params.rs`: caller overrides are forbidden).
 *   - `USDT` is strictly refused on `sol/devnet` and `sol/localnet`. `BTC` is only allowed on
 *     `chain: "btc"`, and `chain: "btc"` allows ONLY `asset: "BTC"`.
 *   - Legacy `offerpost.js` (`t = "no1d-swap-web-v1"`) events carrying v1 ETH, v3 Solana, or v4
 *     Bitcoin `no1dinv1:` invites normalize seamlessly into the two-sided book as `"buy-noid"` bids.
 *   - NIP-33 replacement by `(pubkey, d)` (highest `created_at`, tie-broken by smallest `id`)
 *     and NIP-09 `kind: 5` deletions (same-author `e`/`a` tags with `del.created_at >= target`)
 *     NEVER allow a deletion to strip a `closed` tombstone from suppressing older `open` notes.
 *   - Ephemeral posting keys are persisted owner-only (`0600`, atomic rename) in
 *     `orderbook-post.json` before publish, zeroed in `finally`, and never returned by `view()`.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const note = require("./board/note");
const { checkPow, mine, mineAsync } = require("./board/pow");
const { RelayPool } = require("./board/relay");
const invitation = require("./invitation");
const solInv = require("./sol-invitation");
const btcInv = require("./btc-invitation");
const { decodeBech32m } = require("./bech32");
const { ethAddressProblem } = require("./walletrun");
const {
  PROGRAM_PROFILES,
  ASSET_SPECS,
  PINNED_CONTRACT,
  PINNED_ERC20_CONTRACT,
  nativeAssetOf,
  erc20DecimalsOf,
} = require("./swapform");
const marketref = require("./marketref");

// ------------------------------------------------------------------ Helpers

function nullProtoMap(entries) {
  return Object.freeze(Object.assign(Object.create(null), entries));
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isAllZero32(buf) {
  let acc = 0;
  for (let i = 0; i < 32; i++) acc |= buf[i];
  return acc === 0;
}

// ------------------------------------------------------------------ Protocol Constants & Policy

const ORDERBOOK_KIND = 32871;
const ORDERBOOK_TAG = "no1d-swap-orderbook-v2";
const LEGACY_BOARD_TAG = "no1d-swap-web-v1";
const HANDOVER_CAP_KIND = 32872;
/** [v0.8.0 P1-5] the floor of kind 32872 notes processed per pubkey per minute (the default is twice the stored-caps limit), and how many pubkeys the budget remembers. */
const DEFAULT_CAP_NOTES_PER_PUBKEY_PER_MIN = 20;
const CAP_NOTE_BUDGET_KEYS = 4096;
const HANDOVER_CAP_TAG = "no1d-swap-handover-v1";
const HANDOVER_CAP_VERSION = "1";
const HANDOVER_CAP_POW_BITS = 16;
const HANDOVER_CAP_MAX_MAP = 2000;
const DELETE_KIND = 5;
const MIN_POW_BITS = 18;
const LEGACY_MIN_POW_BITS = 16;
const MAX_EXPIRY_S = 24 * 3600;
const EVENT_MAX_BYTES = 4096;
const NOTE_MAX = 120;
const LEGACY_NOTE_MAX = 140;
const NOTE_RAW_MAX = 600;
const DEFAULT_CLOCK_SKEW_S = 300;
const DEFAULT_MAX_OPEN_PER_PUBKEY = 12;
const DEFAULT_MAX_SLOTS = 2000;
const DEFAULT_MAX_SLOTS_PER_PUBKEY = 128;
const DEFAULT_MAX_DELETIONS = 4000;
const MAX_DELETE_REFS_PER_EVENT = 25;
const DEFAULT_WARN_DEVIATION_BPS = 2000; // 20%, aligned with marketref.FAR_PCT
const MARKET_REF_SKEW_MS = 300_000; // 5 minutes, aligned with marketref.js SKEW_MS
const MAX_RATIONAL_INPUT_LEN = 64;
const MAX_IDS = 20;
const ORDERBOOK_FILE = "orderbook-post.json";

const NOID_DECIMALS = 6;
const PRICE_SCALE_MICRO = 1_000_000n;
const MIN_NOID_MICRO = solInv.MIN_NOID_MICRO; // 10_000n (0.01 NOID)
const MAX_U64 = (1n << 64n) - 1n;

const RELAYS = Object.freeze([
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
]);

const SIDES = Object.freeze(["buy-noid", "sell-noid"]);
const STATUSES = Object.freeze(["open", "taken", "closed"]);
/** A plain, frozen copy of a Nostr event's five signed fields and its id/sig (nothing else a relay may have added). */
function frozenEventCopy(ev) {
  const tags = Array.isArray(ev.tags) ? ev.tags.map((t) => Object.freeze(Array.isArray(t) ? t.map(String) : [])) : [];
  return Object.freeze({ id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: Object.freeze(tags), content: ev.content, sig: ev.sig });
}

// Pinned ERC-20 token addresses for Ethereum USDT / USDC (aligned with swapform.js & params.rs).
const ETH_MAINNET_USDT_ADDR = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const ETH_MAINNET_USDC_ADDR = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const ETH_SEPOLIA_USDT_ADDR = "0x1adE36a1905c705CE492c4889c0509D4F2e64467";
const ETH_SEPOLIA_USDC_ADDR = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

const ETH_RESERVED_TOKEN_ADDRS = nullProtoMap({
  mainnet: Object.freeze([
    ETH_MAINNET_USDT_ADDR.toLowerCase(),
    ETH_MAINNET_USDC_ADDR.toLowerCase(),
  ]),
  sepolia: Object.freeze([
    ETH_SEPOLIA_USDT_ADDR.toLowerCase(),
    ETH_SEPOLIA_USDC_ADDR.toLowerCase(),
  ]),
});

const EVM_CHAINS_SET = new Set(["eth", "base", "optimism", "arbitrum", "polygon", "bsc"]);

const PROFILE_TO_EVM_CHAIN_NET = nullProtoMap({
  production: Object.freeze({ chain: "eth", network: "mainnet" }),
  sepolia: Object.freeze({ chain: "eth", network: "sepolia" }),
  base: Object.freeze({ chain: "base", network: "mainnet" }),
  "base-sepolia": Object.freeze({ chain: "base", network: "sepolia" }),
  optimism: Object.freeze({ chain: "optimism", network: "mainnet" }),
  "optimism-sepolia": Object.freeze({ chain: "optimism", network: "sepolia" }),
  arbitrum: Object.freeze({ chain: "arbitrum", network: "mainnet" }),
  "arbitrum-sepolia": Object.freeze({ chain: "arbitrum", network: "sepolia" }),
  polygon: Object.freeze({ chain: "polygon", network: "mainnet" }),
  "polygon-amoy": Object.freeze({ chain: "polygon", network: "amoy" }),
  bsc: Object.freeze({ chain: "bsc", network: "mainnet" }),
  "bsc-testnet": Object.freeze({ chain: "bsc", network: "testnet" }),
});

function buildEvmAssetsForProfile(profile) {
  const src = ASSET_SPECS[profile];
  const entries = Object.create(null);
  for (const symbol of Object.keys(src)) {
    const a = src[symbol];
    entries[symbol] = Object.freeze({
      asset: a.asset,
      symbol: a.symbol,
      decimals: a.decimals,
      isNative: !a.isErc20,
      mint: null,
      tokenAddress: a.token,
      issuer: a.issuer,
      hasFreezeAuthority: a.isErc20,
      minQuoteUnits: 1n,
      maxQuoteUnits: a.maxBaseUnits,
    });
  }
  return nullProtoMap(entries);
}

function buildEvmNetworkSpec({ chain, network, profile, label, isMainnet }) {
  const prof = PROGRAM_PROFILES[profile];
  return Object.freeze({
    chain,
    network,
    profile,
    label,
    isMainnet: Boolean(isMainnet),
    minNoidMicro: MIN_NOID_MICRO,
    maxNoidMicro: prof.max_noid_micro,
    contractVersions: Object.freeze([1, 2]),
    legacyContractVersions: Object.freeze(isMainnet ? [1] : [1, 2]),
    defaultContractVersion: 2,
    pinnedContract: PINNED_CONTRACT[profile] || null,
    pinnedErc20Contract: PINNED_ERC20_CONTRACT[profile] || null,
    pinnedProgram: null,
    assets: buildEvmAssetsForProfile(profile),
  });
}

// Null-prototype frozen lookup tables for chains, networks, and quote assets.
function buildSolAssetsForNetwork(network) {
  const src = solInv.SOL_ASSET_SPECS[network];
  const entries = Object.create(null);
  for (const symbol of Object.keys(src)) {
    const a = src[symbol];
    entries[symbol] = Object.freeze({
      asset: a.asset,
      symbol: a.symbol,
      decimals: a.decimals,
      isNative: a.isNative,
      mint: a.mint,
      tokenAddress: null,
      issuer: a.issuer,
      hasFreezeAuthority: a.hasFreezeAuthority,
      minQuoteUnits: a.minBaseUnits,
      maxQuoteUnits: a.maxBaseUnits,
    });
  }
  return nullProtoMap(entries);
}

const CHAIN_SPECS = nullProtoMap({
  eth: Object.freeze({
    chain: "eth",
    label: "Ethereum",
    networks: nullProtoMap({
      mainnet: Object.freeze({
        chain: "eth",
        network: "mainnet",
        profile: "production",
        label: "Ethereum Mainnet",
        isMainnet: true,
        minNoidMicro: MIN_NOID_MICRO,
        maxNoidMicro: 20_000_000_000n,
        contractVersions: Object.freeze([1, 2]),
        legacyContractVersions: Object.freeze([1]),
        defaultContractVersion: 2,
        pinnedContract: PINNED_CONTRACT.production,
        pinnedErc20Contract: PINNED_ERC20_CONTRACT.production,
        pinnedProgram: null,
        assets: nullProtoMap({
          ETH: Object.freeze({
            asset: "ETH",
            symbol: "ETH",
            decimals: 18,
            isNative: true,
            mint: null,
            tokenAddress: null,
            issuer: null,
            hasFreezeAuthority: false,
            minQuoteUnits: 1n,
            maxQuoteUnits: 1_000_000_000_000_000_000n,
          }),
          USDT: Object.freeze({
            asset: "USDT",
            symbol: "USDT",
            decimals: 6,
            isNative: false,
            mint: null,
            tokenAddress: ETH_MAINNET_USDT_ADDR,
            issuer: "Tether",
            hasFreezeAuthority: true,
            minQuoteUnits: 1n,
            maxQuoteUnits: 2_500_000_000n,
          }),
          USDC: Object.freeze({
            asset: "USDC",
            symbol: "USDC",
            decimals: 6,
            isNative: false,
            mint: null,
            tokenAddress: ETH_MAINNET_USDC_ADDR,
            issuer: "Circle",
            hasFreezeAuthority: true,
            minQuoteUnits: 1n,
            maxQuoteUnits: 2_500_000_000n,
          }),
        }),
      }),
      sepolia: Object.freeze({
        chain: "eth",
        network: "sepolia",
        profile: "sepolia",
        label: "Ethereum Sepolia (testnet)",
        isMainnet: false,
        minNoidMicro: MIN_NOID_MICRO,
        maxNoidMicro: 20_000_000n,
        contractVersions: Object.freeze([1, 2]),
        legacyContractVersions: Object.freeze([1, 2]),
        defaultContractVersion: 2,
        pinnedContract: PINNED_CONTRACT.sepolia,
        pinnedErc20Contract: PINNED_ERC20_CONTRACT.sepolia,
        pinnedProgram: null,
        assets: nullProtoMap({
          ETH: Object.freeze({
            asset: "ETH",
            symbol: "ETH",
            decimals: 18,
            isNative: true,
            mint: null,
            tokenAddress: null,
            issuer: null,
            hasFreezeAuthority: false,
            minQuoteUnits: 1n,
            maxQuoteUnits: 10_000_000_000_000_000n,
          }),
          USDT: Object.freeze({
            asset: "USDT",
            symbol: "USDT",
            decimals: 6,
            isNative: false,
            mint: null,
            tokenAddress: ETH_SEPOLIA_USDT_ADDR,
            issuer: "Tether",
            hasFreezeAuthority: true,
            minQuoteUnits: 1n,
            maxQuoteUnits: 25_000_000n,
          }),
          USDC: Object.freeze({
            asset: "USDC",
            symbol: "USDC",
            decimals: 6,
            isNative: false,
            mint: null,
            tokenAddress: ETH_SEPOLIA_USDC_ADDR,
            issuer: "Circle",
            hasFreezeAuthority: true,
            minQuoteUnits: 1n,
            maxQuoteUnits: 25_000_000n,
          }),
        }),
      }),
    }),
  }),
  base: Object.freeze({
    chain: "base",
    label: "Base",
    networks: nullProtoMap({
      mainnet: buildEvmNetworkSpec({ chain: "base", network: "mainnet", profile: "base", label: "Base Mainnet", isMainnet: true }),
      sepolia: buildEvmNetworkSpec({ chain: "base", network: "sepolia", profile: "base-sepolia", label: "Base Sepolia (testnet)", isMainnet: false }),
    }),
  }),
  optimism: Object.freeze({
    chain: "optimism",
    label: "Optimism",
    networks: nullProtoMap({
      mainnet: buildEvmNetworkSpec({ chain: "optimism", network: "mainnet", profile: "optimism", label: "Optimism Mainnet", isMainnet: true }),
      sepolia: buildEvmNetworkSpec({ chain: "optimism", network: "sepolia", profile: "optimism-sepolia", label: "Optimism Sepolia (testnet)", isMainnet: false }),
    }),
  }),
  arbitrum: Object.freeze({
    chain: "arbitrum",
    label: "Arbitrum One",
    networks: nullProtoMap({
      mainnet: buildEvmNetworkSpec({ chain: "arbitrum", network: "mainnet", profile: "arbitrum", label: "Arbitrum One", isMainnet: true }),
      sepolia: buildEvmNetworkSpec({ chain: "arbitrum", network: "sepolia", profile: "arbitrum-sepolia", label: "Arbitrum Sepolia (testnet)", isMainnet: false }),
    }),
  }),
  polygon: Object.freeze({
    chain: "polygon",
    label: "Polygon PoS",
    networks: nullProtoMap({
      mainnet: buildEvmNetworkSpec({ chain: "polygon", network: "mainnet", profile: "polygon", label: "Polygon PoS", isMainnet: true }),
      amoy: buildEvmNetworkSpec({ chain: "polygon", network: "amoy", profile: "polygon-amoy", label: "Polygon Amoy (testnet)", isMainnet: false }),
    }),
  }),
  bsc: Object.freeze({
    chain: "bsc",
    label: "BNB Smart Chain",
    networks: nullProtoMap({
      mainnet: buildEvmNetworkSpec({ chain: "bsc", network: "mainnet", profile: "bsc", label: "BNB Smart Chain", isMainnet: true }),
      testnet: buildEvmNetworkSpec({ chain: "bsc", network: "testnet", profile: "bsc-testnet", label: "BSC Testnet", isMainnet: false }),
    }),
  }),
  sol: Object.freeze({
    chain: "sol",
    label: "Solana",
    networks: nullProtoMap({
      mainnet: Object.freeze({
        chain: "sol",
        network: "mainnet",
        profile: solInv.SOL_NETWORK_SPECS.mainnet.profile,
        label: "Solana Mainnet",
        isMainnet: true,
        minNoidMicro: solInv.SOL_NETWORK_SPECS.mainnet.minNoidMicro,
        maxNoidMicro: solInv.SOL_NETWORK_SPECS.mainnet.maxNoidMicro,
        contractVersions: Object.freeze([2]),
        legacyContractVersions: Object.freeze([2]),
        defaultContractVersion: 2,
        pinnedContract: null,
        pinnedProgram: solInv.SOL_PINNED_PROGRAMS.mainnet,
        assets: buildSolAssetsForNetwork("mainnet"),
      }),
      devnet: Object.freeze({
        chain: "sol",
        network: "devnet",
        profile: solInv.SOL_NETWORK_SPECS.devnet.profile,
        label: "Solana Devnet (testnet)",
        isMainnet: false,
        minNoidMicro: solInv.SOL_NETWORK_SPECS.devnet.minNoidMicro,
        maxNoidMicro: solInv.SOL_NETWORK_SPECS.devnet.maxNoidMicro,
        contractVersions: Object.freeze([2]),
        legacyContractVersions: Object.freeze([2]),
        defaultContractVersion: 2,
        pinnedContract: null,
        pinnedProgram: solInv.SOL_PINNED_PROGRAMS.devnet,
        assets: buildSolAssetsForNetwork("devnet"),
      }),
      localnet: Object.freeze({
        chain: "sol",
        network: "localnet",
        profile: solInv.SOL_NETWORK_SPECS.localnet.profile,
        label: "Solana Localnet (rehearsal)",
        isMainnet: false,
        minNoidMicro: solInv.SOL_NETWORK_SPECS.localnet.minNoidMicro,
        maxNoidMicro: solInv.SOL_NETWORK_SPECS.localnet.maxNoidMicro,
        contractVersions: Object.freeze([2]),
        legacyContractVersions: Object.freeze([2]),
        defaultContractVersion: 2,
        pinnedContract: null,
        pinnedProgram: solInv.SOL_PINNED_PROGRAMS.localnet,
        assets: buildSolAssetsForNetwork("localnet"),
      }),
    }),
  }),
  btc: Object.freeze({
    chain: "btc",
    label: "Bitcoin",
    networks: nullProtoMap({
      mainnet: Object.freeze({
        chain: "btc",
        network: "mainnet",
        profile: btcInv.BTC_NETWORK_SPECS.mainnet.profile,
        label: "Bitcoin Mainnet",
        isMainnet: true,
        minNoidMicro: btcInv.BTC_NETWORK_SPECS.mainnet.minNoidMicro,
        maxNoidMicro: btcInv.BTC_NETWORK_SPECS.mainnet.maxNoidMicro,
        contractVersions: Object.freeze([1, 2]),
        legacyContractVersions: Object.freeze([1, 2]),
        defaultContractVersion: 2,
        pinnedContract: null,
        pinnedProgram: null,
        genesisHash: btcInv.BTC_NETWORK_SPECS.mainnet.genesisHash,
        bech32Hrp: btcInv.BTC_NETWORK_SPECS.mainnet.bech32Hrp,
        assets: nullProtoMap({
          BTC: Object.freeze({
            asset: "BTC",
            symbol: "BTC",
            decimals: 8,
            isNative: true,
            mint: null,
            tokenAddress: null,
            issuer: null,
            hasFreezeAuthority: false,
            minQuoteUnits: btcInv.BTC_NETWORK_SPECS.mainnet.minLockSats,
            maxQuoteUnits: btcInv.BTC_NETWORK_SPECS.mainnet.maxLockSats,
          }),
        }),
      }),
      signet: Object.freeze({
        chain: "btc",
        network: "signet",
        profile: btcInv.BTC_NETWORK_SPECS.signet.profile,
        label: "Bitcoin Signet (testnet)",
        isMainnet: false,
        minNoidMicro: btcInv.BTC_NETWORK_SPECS.signet.minNoidMicro,
        maxNoidMicro: btcInv.BTC_NETWORK_SPECS.signet.maxNoidMicro,
        contractVersions: Object.freeze([1, 2]),
        legacyContractVersions: Object.freeze([1, 2]),
        defaultContractVersion: 2,
        pinnedContract: null,
        pinnedProgram: null,
        genesisHash: btcInv.BTC_NETWORK_SPECS.signet.genesisHash,
        bech32Hrp: btcInv.BTC_NETWORK_SPECS.signet.bech32Hrp,
        assets: nullProtoMap({
          BTC: Object.freeze({
            asset: "BTC",
            symbol: "BTC",
            decimals: 8,
            isNative: true,
            mint: null,
            tokenAddress: null,
            issuer: null,
            hasFreezeAuthority: false,
            minQuoteUnits: btcInv.BTC_NETWORK_SPECS.signet.minLockSats,
            maxQuoteUnits: btcInv.BTC_NETWORK_SPECS.signet.maxLockSats,
          }),
        }),
      }),
      regtest: Object.freeze({
        chain: "btc",
        network: "regtest",
        profile: btcInv.BTC_NETWORK_SPECS.regtest.profile,
        label: "Bitcoin Regtest (rehearsal)",
        isMainnet: false,
        minNoidMicro: btcInv.BTC_NETWORK_SPECS.regtest.minNoidMicro,
        maxNoidMicro: btcInv.BTC_NETWORK_SPECS.regtest.maxNoidMicro,
        contractVersions: Object.freeze([1, 2]),
        legacyContractVersions: Object.freeze([1, 2]),
        defaultContractVersion: 2,
        pinnedContract: null,
        pinnedProgram: null,
        genesisHash: btcInv.BTC_NETWORK_SPECS.regtest.genesisHash,
        bech32Hrp: btcInv.BTC_NETWORK_SPECS.regtest.bech32Hrp,
        assets: nullProtoMap({
          BTC: Object.freeze({
            asset: "BTC",
            symbol: "BTC",
            decimals: 8,
            isNative: true,
            mint: null,
            tokenAddress: null,
            issuer: null,
            hasFreezeAuthority: false,
            minQuoteUnits: btcInv.BTC_NETWORK_SPECS.regtest.minLockSats,
            maxQuoteUnits: btcInv.BTC_NETWORK_SPECS.regtest.maxLockSats,
          }),
        }),
      }),
    }),
  }),
});

// Strict tag allowlists
const BASE_V2_TAGS = Object.freeze([
  "d",
  "t",
  "side",
  "chain",
  "network",
  "asset",
  "status",
  "expiration",
  "contract_version",
  "nonce",
]);

const OPEN_V2_REQUIRED_TAGS = Object.freeze([
  "d",
  "t",
  "side",
  "chain",
  "network",
  "asset",
  "status",
  "expiration",
  "contract_version",
  "noid_micro",
  "quote_units",
  "maker_noid",
  "maker_quote_addr",
]);

const OPEN_V2_ALLOWED_TAG_SET = new Set([
  ...BASE_V2_TAGS,
  "noid_micro",
  "quote_units",
  "min_noid_micro",
  "maker_noid",
  "maker_quote_addr",
  "btc_pubkey",
  "btc_address",
  "invite",
  "note",
]);

const STATUS_V2_ALLOWED_TAG_SET = new Set(BASE_V2_TAGS);

const LEGACY_OPEN_ALLOWED_TAG_SET = new Set([
  "d",
  "t",
  "expiration",
  "status",
  "invite",
  "note",
  "nonce",
]);

const LEGACY_STATUS_ALLOWED_TAG_SET = new Set([
  "d",
  "t",
  "expiration",
  "status",
  "nonce",
]);

const HANDOVER_CAP_STATUSES = Object.freeze(["open", "closed"]);
const HANDOVER_CAP_REQUIRED_TAGS = Object.freeze([
  "d",
  "t",
  "e",
  "hpub",
  "hv",
  "status",
  "expiration",
]);
const HANDOVER_CAP_ALLOWED_TAG_SET = new Set([
  ...HANDOVER_CAP_REQUIRED_TAGS,
  "nonce",
]);
const HANDOVER_CAP_BUILD_KEYS = new Set([
  "privkeyHex",
  "secret",
  "d",
  "offerId",
  "hpub",
  "status",
  "expiration",
  "expiresAt",
  "expirySeconds",
  "nowSec",
  "now",
  "powBits",
]);

const FORBIDDEN_PROTO_KEY_SET = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_SECRET_KEY_RE =
  /(?:^|[_-])(?:secret|seed|preimage|mnemonic|passphrase|password|keypair|privkey|wif|xprv|nsec)(?:$|[_-])|private[_-]?key|priv[_-]?key|secret[_-]?key|signing[_-]?key|swap[_-]?key|btc[_-]?key|eth[_-]?key|sol[_-]?key|seed[_-]?hex|seedhex|revealed[_-]?secret/i;

const ORDER_PARAM_KEYS = new Set([
  "side",
  "chain",
  "network",
  "asset",
  "noid_micro",
  "quote_units",
  "min_noid_micro",
  "maker_noid",
  "maker_quote_addr",
  "btc_pubkey",
  "btc_address",
  "contract_version",
  "invite",
  "note",
  "markTaken",
  "mark_taken",
]);

const BUILD_PARAM_KEYS = new Set([
  ...ORDER_PARAM_KEYS,
  "secret",
  "d",
  "status",
  "now",
  "expiresAt",
  "expirySeconds",
  "powBits",
]);

const HEX32_RE = /^[0-9a-f]{32}$/;
const BTC_COMPRESSED_PUBKEY_LOWER_RE = /^(?:02|03)[0-9a-f]{64}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,29}$/;
const EXPIRY_RE = /^[1-9][0-9]{0,11}$/;
const ZERO_ETH_RE = /^0x0{40}$/i;

// ------------------------------------------------------------------ Error Type

class OrderbookError extends Error {
  constructor(status, message, code = "ORDERBOOK_ERROR") {
    super(message);
    this.name = "OrderbookError";
    this.status = status;
    this.code = code;
  }
}

function failErr(status, message, code) {
  throw new OrderbookError(status, message, code);
}

// ------------------------------------------------------------------ Display Sanitization

// Exact parity with offerpost.js / web crawler sanitizeDisplayText: strips format/control/bidi/zero-width chars.
const UNSAFE_DISPLAY_CHARS_RE =
  /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2066-\u2069\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\u{E0100}-\u{E01EF}\p{Cf}\p{Cc}]/gu;
const COMBINING_MARK_RE = /^\p{M}$/u;
const MAX_COMBINING_MARKS = 2;

/**
 * Strips unsafe control, bidi, zero-width, and format characters, limits consecutive
 * combining marks to 2, collapses whitespace, and caps length to `maxLen` codepoints.
 * @param {unknown} text
 * @param {number} maxLen
 * @returns {string}
 */
function sanitizeDisplayText(text, maxLen) {
  if (typeof text !== "string") return "";
  const stripped = text.replace(/[\r\n\t]+/g, " ").replace(UNSAFE_DISPLAY_CHARS_RE, "");
  const kept = [];
  let combiningRun = 0;
  let hasBase = false;
  for (const ch of stripped) {
    if (COMBINING_MARK_RE.test(ch)) {
      if (hasBase && combiningRun < MAX_COMBINING_MARKS) {
        kept.push(ch);
        combiningRun++;
      }
      continue;
    }
    kept.push(ch);
    combiningRun = 0;
    hasBase = !/\s/u.test(ch);
  }
  const collapsed = kept.join("").replace(/\s+/g, " ").trim();
  const chars = [...collapsed];
  return chars.length > maxLen ? chars.slice(0, maxLen).join("").trim() : collapsed;
}

/**
 * Validates and cleans an order note. Refuses invitation codes (even disguised with hidden
 * characters or mixed case) and notes exceeding `maxLen` codepoints after sanitization.
 * @param {unknown} raw
 * @param {number} [maxLen=NOTE_MAX]
 * @returns {string}
 */
function cleanOrderNote(raw, maxLen = NOTE_MAX) {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") failErr(400, "The note must be plain text.", "INVALID_NOTE");
  if (/no1dinv1:/i.test(raw) || /no1dinv1:/i.test(raw.replace(UNSAFE_DISPLAY_CHARS_RE, ""))) {
    failErr(
      422,
      "The note must not hold an invitation code: attach it in the invite field instead.",
      "INVITE_IN_NOTE",
    );
  }
  if (raw.length > NOTE_RAW_MAX) {
    failErr(422, `The note is too long: ${maxLen} characters at most.`, "NOTE_TOO_LONG");
  }
  const clean = sanitizeDisplayText(raw, 100000);
  if ([...clean].length > maxLen) {
    failErr(422, `The note is too long: ${maxLen} characters at most.`, "NOTE_TOO_LONG");
  }
  if (/no1dinv1:/i.test(clean)) {
    failErr(
      422,
      "The note must not hold an invitation code: attach it in the invite field instead.",
      "INVITE_IN_NOTE",
    );
  }
  return clean;
}

// ------------------------------------------------------------------ Exact BigInt Math & Formatting

function decimalToInt(text, places) {
  const [w, fr = ""] = String(text).split(".");
  return BigInt(w) * 10n ** BigInt(places) + BigInt((fr + "0".repeat(places)).slice(0, places) || "0");
}

/**
 * Format non-negative base units (`BigInt` or digit string) as an exact trimmed decimal string.
 * Zero float math.
 */
function formatUnits(units, decimals) {
  const n = typeof units === "bigint" ? units : BigInt(units);
  if (n < 0n) throw new RangeError("units must be non-negative");
  if (decimals === 0) return n.toString();
  const scale = 10n ** BigInt(decimals);
  const whole = n / scale;
  const frac = (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Signed BigInt division rounded half-away-from-zero (`den > 0n`). */
function divRoundHalfAway(num, den) {
  if (den <= 0n) throw new RangeError("denominator must be positive");
  if (num === 0n) return 0n;
  const neg = num < 0n;
  const absNum = neg ? -num : num;
  const q = (absNum * 2n + den) / (den * 2n);
  return neg ? -q : q;
}

/**
 * Format the exact price of 1 whole NOID in whole quote-asset units (e.g. "0.00001" ETH/NOID
 * or "0.05" USDC/NOID) using exact BigInt fixed-point arithmetic (zero float math).
 */
function formatPricePerNoid(quoteUnits, noidMicro, assetDecimals, precision) {
  const q = BigInt(quoteUnits);
  const n = BigInt(noidMicro);
  if (q <= 0n || n <= 0n) throw new RangeError("amounts must be positive");
  const p = Number.isInteger(precision) ? precision : Math.max(assetDecimals, 8);
  const num = q * PRICE_SCALE_MICRO * 10n ** BigInt(p);
  const den = n * 10n ** BigInt(assetDecimals);
  const scaled = divRoundHalfAway(num, den);
  return formatUnits(scaled, p);
}

/**
 * Exact rational comparison of two orders' prices (`quote_units / noid_micro`) via BigInt
 * cross-multiplication: returns `-1` if `a < b`, `0` if `a === b`, `1` if `a > b`.
 */
function compareOrderPrice(a, b) {
  const lhs = a.quote_units * b.noid_micro;
  const rhs = b.quote_units * a.noid_micro;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

/**
 * Compute exact signed basis-point deviation of an order's price (`quote_units * 10^6 / noid_micro`)
 * from `refPriceScaled` (BigInt quote units per 1 whole NOID). Zero float math.
 */
function computeDeviationBpsBig(quoteUnits, noidMicro, refPriceScaled) {
  const diffNum = quoteUnits * PRICE_SCALE_MICRO - refPriceScaled * noidMicro;
  const denom = refPriceScaled * noidMicro;
  return divRoundHalfAway(diffNum * 10_000n, denom);
}

function clampBigToSafeNumber(big) {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (big > maxSafe) return Number.MAX_SAFE_INTEGER;
  if (big < -maxSafe) return -Number.MAX_SAFE_INTEGER;
  return Number(big);
}

function numberToExactRational(val) {
  if (typeof val === "bigint") {
    return val > 0n && val <= 10n ** 36n ? { num: val, den: 1n } : null;
  }
  let s;
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val <= 0) return null;
    s = val.toString();
  } else if (typeof val === "string") {
    if (val.length > MAX_RATIONAL_INPUT_LEN) return null;
    s = val.trim();
  } else {
    return null;
  }
  if (s.length === 0 || s.length > MAX_RATIONAL_INPUT_LEN) return null;
  const m = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return null;
  const intPart = m[1];
  const fracPart = m[2] || "";
  const exp = m[3] ? Number(m[3]) : 0;
  if (!Number.isSafeInteger(exp) || exp < -30 || exp > 30) return null;
  const digits = BigInt(intPart + fracPart);
  if (digits <= 0n) return null;
  const shift = exp - fracPart.length;
  if (shift < -64 || shift > 64) return null;
  if (shift >= 0) return { num: digits * 10n ** BigInt(shift), den: 1n };
  return { num: digits, den: 10n ** BigInt(-shift) };
}

/**
 * Convert a validated `marketref.parse()` reference snapshot into an exact `BigInt`
 * `refPriceScaled` (quote base units per 1 whole NOID) with zero floating-point division.
 * Honors `marketref.EXPIRE_MS`, `marketref.STALE_MS`, `marketref.LOW_VOLUME_USD`, and
 * rejects `NaN`, non-finite numbers, and future timestamps (> 5 min skew).
 *
 * @param {object} ref from `marketref.parse()`
 * @param {{ asset: "ETH"|"USDT"|"USDC"|"SOL", nowMs?: number, solUsd?: number|string }} opts
 * @returns {{ ok: true, refPriceScaled: bigint, stale: boolean } | { ok: false, reason: string }}
 */
function refPriceFromMarketRef(ref, opts = {}) {
  if (!ref || typeof ref !== "object") return { ok: false, reason: "missing market reference" };
  let nowMs;
  if (opts.nowMs === undefined) {
    nowMs = Date.now();
  } else if (typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs)) {
    nowMs = opts.nowMs;
  } else {
    return { ok: false, reason: "invalid nowMs" };
  }
  const asset = opts.asset;
  const noidR = numberToExactRational(ref.noid_usd);
  if (!noidR) return { ok: false, reason: "missing or invalid noid_usd" };
  if (ref.noid_stale === true) return { ok: false, reason: "NOID reference price is stale at source" };
  if (typeof ref.volume !== "number" || !Number.isFinite(ref.volume) || ref.volume < marketref.LOW_VOLUME_USD) {
    return { ok: false, reason: "NOID 24h volume missing, non-finite, or below reference threshold" };
  }
  if (typeof ref.generated_ms !== "number" || !Number.isFinite(ref.generated_ms)) {
    return { ok: false, reason: "invalid generated_ms" };
  }
  if (ref.noid_ts_ms !== null && (typeof ref.noid_ts_ms !== "number" || !Number.isFinite(ref.noid_ts_ms))) {
    return { ok: false, reason: "invalid noid_ts_ms" };
  }
  if (ref.generated_ms > nowMs + MARKET_REF_SKEW_MS) {
    return { ok: false, reason: "market reference generated_ms is in the future" };
  }
  if (ref.noid_ts_ms !== null && ref.noid_ts_ms > nowMs + MARKET_REF_SKEW_MS) {
    return { ok: false, reason: "market reference noid_ts_ms is in the future" };
  }
  const age = Math.max(
    Math.max(0, nowMs - ref.generated_ms),
    ref.noid_ts_ms === null ? 0 : Math.max(0, nowMs - ref.noid_ts_ms),
  );
  if (!Number.isFinite(age) || age > marketref.EXPIRE_MS) return { ok: false, reason: "market reference expired" };
  const stale = age > marketref.STALE_MS;

  let quoteUsdR;
  let decimals;
  if (asset === "USDT" || asset === "USDC") {
    quoteUsdR = { num: 1n, den: 1n };
    if (Number.isInteger(opts.decimals) && opts.decimals >= 0 && opts.decimals <= 18) {
      decimals = opts.decimals;
    } else if (opts.assetSpec && Number.isInteger(opts.assetSpec.decimals) && opts.assetSpec.decimals >= 0 && opts.assetSpec.decimals <= 18) {
      decimals = opts.assetSpec.decimals;
    } else if (typeof opts.chain === "string" && opts.chain in CHAIN_SPECS) {
      const cSpec = CHAIN_SPECS[opts.chain];
      const netKey = typeof opts.network === "string" && opts.network in cSpec.networks ? opts.network : "mainnet";
      const aSpec = cSpec.networks[netKey] && cSpec.networks[netKey].assets && cSpec.networks[netKey].assets[asset];
      decimals = aSpec && Number.isInteger(aSpec.decimals) ? aSpec.decimals : 6;
    } else {
      decimals = 6;
    }
  } else if (asset === "ETH") {
    quoteUsdR = numberToExactRational(ref.eth_usd);
    if (!quoteUsdR) return { ok: false, reason: "missing or invalid eth_usd" };
    decimals = 18;
  } else if (asset === "POL") {
    quoteUsdR = numberToExactRational(opts.polUsd !== undefined ? opts.polUsd : ref.pol_usd);
    if (!quoteUsdR) return { ok: false, reason: "missing or invalid pol_usd" };
    decimals = 18;
  } else if (asset === "BNB") {
    quoteUsdR = numberToExactRational(opts.bnbUsd !== undefined ? opts.bnbUsd : ref.bnb_usd);
    if (!quoteUsdR) return { ok: false, reason: "missing or invalid bnb_usd" };
    decimals = 18;
  } else if (asset === "SOL") {
    quoteUsdR = numberToExactRational(opts.solUsd !== undefined ? opts.solUsd : ref.sol_usd);
    if (!quoteUsdR) return { ok: false, reason: "missing or invalid sol_usd" };
    decimals = 9;
  } else if (asset === "BTC") {
    quoteUsdR = numberToExactRational(opts.btcUsd !== undefined ? opts.btcUsd : ref.btc_usd);
    if (!quoteUsdR) return { ok: false, reason: "missing or invalid btc_usd" };
    decimals = 8;
  } else {
    return { ok: false, reason: `unsupported asset "${String(asset)}"` };
  }

  const refPriceScaled = divRoundHalfAway(
    noidR.num * quoteUsdR.den * 10n ** BigInt(decimals),
    noidR.den * quoteUsdR.num,
  );
  if (refPriceScaled <= 0n) return { ok: false, reason: "computed reference price is zero" };
  return { ok: true, refPriceScaled, stale };
}

// ------------------------------------------------------------------ Solana Program Pin & Address Validation

function validateSolProgramPubkey(program) {
  if (typeof program !== "string") {
    return { ok: false, why: "Solana HTLC program must be a canonical Base58 string." };
  }
  let bytes;
  try {
    bytes = solInv.decodePubkey(program);
  } catch {
    return { ok: false, why: "Solana HTLC program is not a valid canonical 32-byte Base58 pubkey." };
  }
  if (isAllZero32(bytes)) {
    return { ok: false, why: "Solana HTLC program must not be the all-zero System Program ID." };
  }
  if (solInv.isReservedSolanaPubkey(program)) {
    return { ok: false, why: "Solana HTLC program cannot be a reserved Solana program, sysvar, or mint ID." };
  }
  return { ok: true, bytes };
}

/**
 * Resolve the chain, network, and asset specs from null-prototype lookup tables, enforcing
 * unconditional fail-closed on Solana Mainnet (exact parity with `sol-invitation.js`: caller
 * `pinnedPrograms.mainnet` overrides are strictly forbidden; overrides apply only to devnet/localnet).
 */
function resolveOrderSpec(chain, network, asset, opts = {}) {
  if (typeof chain !== "string" || !(chain in CHAIN_SPECS)) {
    return { ok: false, code: "UNSUPPORTED_CHAIN", why: `Unsupported chain "${String(chain)}".` };
  }
  const chainSpec = CHAIN_SPECS[chain];
  if (typeof network !== "string" || !(network in chainSpec.networks)) {
    return {
      ok: false,
      code: "UNSUPPORTED_NETWORK",
      why: `Unsupported network "${String(network)}" for chain "${chain}".`,
    };
  }
  const netSpec = chainSpec.networks[network];

  // Resolve Solana pinned program: exact parity with sol-invitation.js.
  // Mainnet ALWAYS fails closed while SOL_PINNED_PROGRAMS.mainnet is null, and caller overrides
  // for mainnet are unconditionally forbidden even once mainnet is hardcoded.
  let pinnedProgram = netSpec.pinnedProgram;
  if (chain === "sol") {
    const overrides = opts && typeof opts === "object" ? opts.pinnedPrograms : undefined;
    if (overrides !== undefined && overrides !== null) {
      if (typeof overrides !== "object" || Array.isArray(overrides)) {
        return { ok: false, code: "INVALID_OPTIONS", why: "pinnedPrograms must be an object." };
      }
      if (
        network === "mainnet" &&
        Object.prototype.hasOwnProperty.call(overrides, "mainnet") &&
        overrides.mainnet !== null &&
        overrides.mainnet !== undefined
      ) {
        return {
          ok: false,
          code:
            solInv.SOL_PINNED_PROGRAMS.mainnet === null
              ? "MAINNET_NOT_DEPLOYED"
              : "MAINNET_PIN_OVERRIDE_FORBIDDEN",
          why:
            solInv.SOL_PINNED_PROGRAMS.mainnet === null
              ? "Solana Mainnet is disabled (fail-closed: Solana mainnet HTLC program is not yet deployed and caller overrides are forbidden)."
              : "Caller pinnedPrograms.mainnet overrides are forbidden on Solana Mainnet.",
        };
      }
    }
    if (network === "mainnet") {
      if (solInv.SOL_PINNED_PROGRAMS.mainnet === null) {
        return {
          ok: false,
          code: "MAINNET_NOT_DEPLOYED",
          why: "Solana Mainnet is disabled (fail-closed: Solana mainnet HTLC program is not yet deployed).",
        };
      }
      pinnedProgram = solInv.SOL_PINNED_PROGRAMS.mainnet;
    } else if (overrides && Object.prototype.hasOwnProperty.call(overrides, network)) {
      const override = overrides[network];
      if (override !== null && override !== undefined) {
        const check = validateSolProgramPubkey(override);
        if (!check.ok) {
          return {
            ok: false,
            code: "INVALID_PROGRAM",
            why: `Invalid pinnedPrograms.${network}: ${check.why}`,
          };
        }
        pinnedProgram = override;
      }
    }
  }

  // Bitcoin Mainnet ALWAYS fails closed unconditionally while BTC_MAINNET_ENABLED === false
  // (exact parity with btc-invitation.js and swap-cli/src/btc_params.rs; caller opts cannot bypass).
  if (chain === "btc" && network === "mainnet" && !btcInv.BTC_MAINNET_ENABLED) {
    return {
      ok: false,
      code: "MAINNET_DISABLED",
      why: "Bitcoin Mainnet (btc/mainnet) is disabled (fail-closed: BTC_MAINNET_ENABLED = false).",
    };
  }

  if (typeof asset !== "string" || !(asset in netSpec.assets)) {
    if (asset === "USDT" && chain === "sol" && network !== "mainnet") {
      return {
        ok: false,
        code: "UNSUPPORTED_ASSET",
        why: `USDT is mainnet-only and strictly refused on ${chain}/${network}.`,
      };
    }
    return {
      ok: false,
      code: "UNSUPPORTED_ASSET",
      why: `Asset "${String(asset)}" is not supported on ${chain}/${network}.`,
    };
  }
  const assetSpec = netSpec.assets[asset];
  // New EVM mainnets (Base, Optimism, Arbitrum, Polygon, BSC) ALWAYS fail closed until contracts are deployed & pinned.
  if (EVM_CHAINS_SET.has(chain) && chain !== "eth" && network === "mainnet") {
    const requiredPin = assetSpec.isNative ? netSpec.pinnedContract : netSpec.pinnedErc20Contract;
    if (typeof requiredPin !== "string" || requiredPin.length === 0) {
      return {
        ok: false,
        code: "MAINNET_NOT_DEPLOYED",
        why: `${netSpec.label} ${assetSpec.isNative ? "HTLC" : "ERC-20 HTLC"} is disabled (fail-closed: mainnet contract is not yet deployed and pinned).`,
      };
    }
  }
  return { ok: true, chainSpec, netSpec, assetSpec, pinnedProgram };
}

/**
 * Validate Parano1d `o1...` Bech32m address (HRP "o", 32-byte non-zero payload — exact parity
 * with `bech32.js` and `sol-invitation.js`).
 */
function validateNoidAddress(addr) {
  if (typeof addr !== "string") {
    return { ok: false, why: "maker_noid must be an o1... Parano1d Bech32m address." };
  }
  const decoded = decodeBech32m(addr, "o", 32);
  if (!decoded.ok) {
    return { ok: false, why: `Invalid Parano1d address (o1...): ${decoded.reason}.` };
  }
  if (isAllZero32(decoded.bytes)) {
    return { ok: false, why: "Parano1d address must not be the all-zero address." };
  }
  return { ok: true, bytes: decoded.bytes };
}

/**
 * Validate `maker_quote_addr` on Ethereum (`0x` + 40 hex, EIP-55 checked when mixed-case,
 * non-zero, distinct from pinned HTLC and ERC-20 token contracts) or Solana (canonical
 * 32-byte Base58, non-zero, non-reserved, on-Ed25519-curve, distinct from program and mint).
 */
function validateQuoteAddress(chain, network, asset, addr, opts = {}) {
  const specRes = resolveOrderSpec(chain, network, asset, opts);
  if (!specRes.ok) return { ok: false, code: specRes.code, why: specRes.why };
  const { netSpec, assetSpec, pinnedProgram } = specRes;

  if (EVM_CHAINS_SET.has(chain)) {
    const problem = ethAddressProblem(addr);
    if (problem) {
      return { ok: false, code: "INVALID_QUOTE_ADDR", why: `Invalid Ethereum address: ${problem}.` };
    }
    if (ZERO_ETH_RE.test(addr)) {
      return { ok: false, code: "INVALID_QUOTE_ADDR", why: "Ethereum address must not be the zero address." };
    }
    const lower = addr.toLowerCase();
    if (netSpec.pinnedContract && lower === netSpec.pinnedContract.toLowerCase()) {
      return {
        ok: false,
        code: "ADDRESS_COLLISION",
        why: "maker_quote_addr must not equal the pinned HTLC contract.",
      };
    }
    if (netSpec.pinnedErc20Contract && lower === netSpec.pinnedErc20Contract.toLowerCase()) {
      return {
        ok: false,
        code: "ADDRESS_COLLISION",
        why: "maker_quote_addr must not equal the pinned ERC-20 HTLC contract.",
      };
    }
    const reservedTokens = chain === "eth" ? ETH_RESERVED_TOKEN_ADDRS[network] || [] : [];
    const netTokens = Object.values(netSpec.assets)
      .map((a) => (typeof a.tokenAddress === "string" ? a.tokenAddress.toLowerCase() : null))
      .filter(Boolean);
    if (reservedTokens.includes(lower) || netTokens.includes(lower)) {
      return {
        ok: false,
        code: "ADDRESS_COLLISION",
        why: "maker_quote_addr must not equal an ERC-20 token contract address.",
      };
    }
    return { ok: true };
  }

  if (chain === "sol") {
    if (typeof addr !== "string") {
      return { ok: false, code: "INVALID_QUOTE_ADDR", why: "Solana address must be a canonical Base58 string." };
    }
    let bytes;
    try {
      bytes = solInv.decodePubkey(addr);
    } catch {
      return {
        ok: false,
        code: "INVALID_QUOTE_ADDR",
        why: "Solana address is not a valid canonical 32-byte Base58 pubkey.",
      };
    }
    if (isAllZero32(bytes)) {
      return { ok: false, code: "INVALID_QUOTE_ADDR", why: "Solana address must not be the all-zero System Program ID." };
    }
    if (pinnedProgram && addr === pinnedProgram) {
      return { ok: false, code: "ADDRESS_COLLISION", why: "maker_quote_addr must not equal the Solana HTLC program ID." };
    }
    if (assetSpec.mint && addr === assetSpec.mint) {
      return { ok: false, code: "ADDRESS_COLLISION", why: "maker_quote_addr must not equal the SPL token mint." };
    }
    if (solInv.isReservedSolanaPubkey(addr)) {
      return {
        ok: false,
        code: "INVALID_QUOTE_ADDR",
        why: "maker_quote_addr cannot be a reserved Solana program, sysvar, or mint ID.",
      };
    }
    if (!solInv.isOnEd25519Curve(bytes)) {
      return {
        ok: false,
        code: "OFF_CURVE_QUOTE_ADDR",
        why: "maker_quote_addr is off the Ed25519 curve (PDAs cannot sign Solana transactions).",
      };
    }
    return { ok: true, bytes };
  }

  if (chain === "btc") {
    if (typeof addr !== "string" || addr.length === 0) {
      return {
        ok: false,
        code: "INVALID_QUOTE_ADDR",
        why: "Bitcoin maker_quote_addr must be a 66-char lowercase compressed secp256k1 pubkey or canonical lowercase Bech32/Bech32m address.",
      };
    }
    if (BTC_COMPRESSED_PUBKEY_LOWER_RE.test(addr)) {
      const pkCheck = validateBtcPubkey(addr);
      if (!pkCheck.ok) return pkCheck;
      return { ok: true, kind: "pubkey", hex: pkCheck.hex, bytes: pkCheck.bytes };
    }
    if (/^(?:0x)?[0-9a-fA-F]{64,132}$/.test(addr)) {
      return {
        ok: false,
        code: "INVALID_BTC_PUBKEY",
        why: "Invalid Bitcoin compressed pubkey: must be 66 lowercase hex chars starting with 02 or 03 on secp256k1.",
      };
    }
    const addrCheck = validateBtcAddress(addr, network);
    if (!addrCheck.ok) return addrCheck;
    return { ok: true, kind: "address", address: addrCheck.address, addressKind: addrCheck.kind };
  }

  return { ok: false, code: "UNSUPPORTED_CHAIN", why: `Unsupported chain "${chain}".` };
}

/**
 * Strictly validate an optional Bitcoin 33-byte compressed secp256k1 pubkey (66 lowercase hex,
 * starting with 02/03, verified on secp256k1 via `btc-invitation.js::validateCompressedPubkey`).
 */
function validateBtcPubkey(val) {
  if (typeof val !== "string" || val.length === 0) {
    return {
      ok: false,
      code: "INVALID_BTC_PUBKEY",
      why: "btc_pubkey must be a 66-character lowercase hex compressed secp256k1 pubkey.",
    };
  }
  const res = btcInv.validateCompressedPubkey(val, { requireCanonicalLowerHex: true });
  if (!res.ok) {
    return { ok: false, code: "INVALID_BTC_PUBKEY", why: `Invalid btc_pubkey: ${res.reason}` };
  }
  return { ok: true, hex: res.hex, bytes: res.bytes };
}

/**
 * Strictly validate a canonical lowercase Bitcoin SegWit Bech32/Bech32m address (`tb1...`/`bcrt1...`)
 * for `network`, refusing `bc1...` fail-closed while `BTC_MAINNET_ENABLED === false`.
 */
function validateBtcAddress(val, network) {
  if (typeof val !== "string" || val.length === 0) {
    return {
      ok: false,
      code: "INVALID_BTC_ADDRESS",
      why: "btc_address must be a canonical lowercase Bitcoin SegWit Bech32/Bech32m address.",
    };
  }
  const res = btcInv.validateBtcAddress(val, network);
  if (!res.ok) {
    return { ok: false, code: res.code || "INVALID_BTC_ADDRESS", why: `Invalid btc_address: ${res.reason}` };
  }
  if (val !== res.address) {
    return {
      ok: false,
      code: "INVALID_BTC_ADDRESS",
      why: "btc_address must be canonical lowercase Bech32/Bech32m.",
    };
  }
  return { ok: true, address: res.address, kind: res.kind, network: res.network };
}

// ------------------------------------------------------------------ Invite Cross-Check

const DECIMAL_STR_RE = /^(?:0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

function eqAddr(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

function isValidDecimalString(s, maxPlaces) {
  if (typeof s !== "string" || s.length === 0 || s.length > 64) return false;
  const m = DECIMAL_STR_RE.exec(s);
  if (!m) return false;
  if (m[1] !== undefined && m[1].length > maxPlaces) return false;
  return true;
}

/**
 * Normalize parsed Ethereum invitation fields returned by `invitation.parseCode` into a unified
 * v1 (native ETH, 18 decimals) or v2 (ERC-20 USDT/USDC, 6 decimals) descriptor.
 * Always fails closed (`{ ok: false, code: "INVITE_MALFORMED", why }`) and never throws.
 */
function classifyEthInviteFields(f) {
  const bad = (why) => ({ ok: false, code: "INVITE_MALFORMED", why });
  if (!f || typeof f !== "object" || Array.isArray(f)) {
    return bad("Parsed Ethereum invitation fields must be an object.");
  }
  if (typeof f.profile !== "string" || !(f.profile in PROFILE_TO_EVM_CHAIN_NET)) {
    return bad("Parsed Ethereum invitation has missing or invalid profile.");
  }
  if (typeof f.contract !== "string" || f.contract.length === 0) {
    return bad("Parsed Ethereum invitation is missing contract address.");
  }
  if (typeof f.bob_noid !== "string" || f.bob_noid.length === 0) {
    return bad("Parsed Ethereum invitation is missing bob_noid.");
  }
  if (typeof f.bob_eth !== "string" || f.bob_eth.length === 0) {
    return bad("Parsed Ethereum invitation is missing bob_eth.");
  }
  if (!isValidDecimalString(f.noid_amount, NOID_DECIMALS) || decimalToInt(f.noid_amount, NOID_DECIMALS) <= 0n) {
    return bad("Parsed Ethereum invitation has missing, zero, or malformed noid_amount.");
  }
  if (f.contract_version !== "1" && f.contract_version !== "2" && f.contract_version !== 1 && f.contract_version !== 2) {
    return bad("Parsed Ethereum invitation has invalid contract_version.");
  }

  const nativeAsset = nativeAssetOf(f.profile);
  const isErc20 = Object.prototype.hasOwnProperty.call(f, "eth_asset") && f.eth_asset !== undefined && (f.eth_asset === "USDT" || f.eth_asset === "USDC");
  if (isErc20) {
    const decimals = erc20DecimalsOf(f.profile);
    if (typeof f.token_amount !== "string" || !isValidDecimalString(f.token_amount, decimals) || decimalToInt(f.token_amount, decimals) <= 0n) {
      return bad("Parsed v2 Ethereum ERC-20 invitation has missing, zero, or malformed token_amount.");
    }
    if (typeof f.eth_token !== "string" || f.eth_token.length === 0) {
      return bad("Parsed v2 Ethereum ERC-20 invitation is missing eth_token.");
    }
    if (f.eth_amount !== undefined) {
      return bad("Parsed v2 Ethereum ERC-20 invitation must not carry eth_amount.");
    }
    return {
      ok: true,
      v: 2,
      asset: f.eth_asset,
      decimals,
      amountDec: f.token_amount,
      token: f.eth_token,
      isErc20: true,
    };
  }
  if (Object.prototype.hasOwnProperty.call(f, "eth_asset") && f.eth_asset !== undefined && f.eth_asset !== nativeAsset) {
    return bad(`Unsupported Ethereum invitation asset "${String(f.eth_asset)}".`);
  }

  if (typeof f.eth_amount !== "string" || !isValidDecimalString(f.eth_amount, 18) || decimalToInt(f.eth_amount, 18) <= 0n) {
    return bad("Parsed v1 Ethereum invitation has missing, zero, or malformed eth_amount.");
  }
  if (f.token_amount !== undefined || f.eth_token !== undefined) {
    return bad("Parsed v1 Ethereum invitation must not carry ERC-20 token fields.");
  }
  return {
    ok: true,
    v: 1,
    asset: nativeAsset,
    decimals: 18,
    amountDec: f.eth_amount,
    token: null,
    isErc20: false,
  };
}

function crossCheckOrderInvite(inviteCode, order, opts = {}) {
  if (typeof inviteCode !== "string") {
    return { ok: false, code: "INVALID_INVITE", why: "invite must be a no1dinv1: string." };
  }
  if (!isPlainObject(order)) {
    return { ok: false, code: "INVALID_ORDER", why: "order must be a plain object." };
  }
  const orderNoidRes = parsePositiveBigIntField(order.noid_micro, "order.noid_micro");
  if (!orderNoidRes.ok) {
    return { ok: false, code: "INVALID_ORDER", why: orderNoidRes.why };
  }
  const orderQuoteRes = parsePositiveBigIntField(order.quote_units, "order.quote_units");
  if (!orderQuoteRes.ok) {
    return { ok: false, code: "INVALID_ORDER", why: orderQuoteRes.why };
  }
  if (typeof order.maker_noid !== "string" || typeof order.maker_quote_addr !== "string") {
    return { ok: false, code: "INVALID_ORDER", why: "order maker_noid and maker_quote_addr must be strings." };
  }
  const orderNoidMicro = orderNoidRes.value;
  const orderQuoteUnits = orderQuoteRes.value;

  const trimmed = inviteCode.trim();
  if (trimmed !== inviteCode || !trimmed.startsWith("no1dinv1:")) {
    return { ok: false, code: "INVALID_INVITE", why: "invite tag must be a canonical no1dinv1: code." };
  }
  // v1/v2 ETH, v3 SOL, and v4 BTC invitations encode Bob's terms (Bob gives quote, gets NOID -> buy-noid).
  if (order.side !== "buy-noid") {
    return {
      ok: false,
      code: "INVITE_SIDE_MISMATCH",
      why: "Attached no1dinv1: invitation encodes Bob's terms and is only valid on buy-noid orders.",
    };
  }

  if (EVM_CHAINS_SET.has(order.chain)) {
    const dec = invitation.parseCode(inviteCode);
    if (!dec.ok) return { ok: false, code: "INVALID_INVITE", why: `Invalid ETH invitation: ${dec.why}` };
    const f = dec.fields;
    const info = classifyEthInviteFields(f);
    if (!info.ok) return { ok: false, code: info.code, why: info.why };
    if (info.asset !== order.asset) {
      return {
        ok: false,
        code: "INVITE_ASSET_MISMATCH",
        why: `Ethereum invitation asset (${info.asset}) does not match order asset (${order.asset}).`,
      };
    }
    const mapped = PROFILE_TO_EVM_CHAIN_NET[f.profile];
    if (!mapped || mapped.chain !== order.chain || mapped.network !== order.network) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite network does not match order network." };
    }
    const specRes = resolveOrderSpec(order.chain, order.network, order.asset, opts);
    if (!specRes.ok) return { ok: false, code: specRes.code, why: specRes.why };
    const { netSpec, assetSpec } = specRes;
    if (info.isErc20) {
      if (typeof netSpec.pinnedErc20Contract === "string") {
        if (!eqAddr(f.contract, netSpec.pinnedErc20Contract)) {
          return {
            ok: false,
            code: "INVITE_UNPINNED",
            why: "Invite does not use the pinned Ethereum ERC-20 HTLC contract.",
          };
        }
      } else if (order.network === "mainnet" || order.chain === "eth") {
        return {
          ok: false,
          code: "INVITE_UNPINNED",
          why: "Invite does not use the pinned Ethereum ERC-20 HTLC contract.",
        };
      }
      if (typeof assetSpec.tokenAddress === "string" && !eqAddr(info.token, assetSpec.tokenAddress)) {
        return {
          ok: false,
          code: "INVITE_TOKEN_MISMATCH",
          why: `Invite ERC-20 token address does not match pinned ${order.asset} token on ${order.network}.`,
        };
      }
      if (order.network === "mainnet" && String(f.contract_version) !== "1") {
        return {
          ok: false,
          code: "INVITE_MISMATCH",
          why: "Mainnet ERC-20 invitation requires contract_version 1.",
        };
      }
    } else {
      const pin = netSpec.pinnedContract;
      if (typeof pin === "string") {
        if (!eqAddr(f.contract, pin)) {
          return { ok: false, code: "INVITE_UNPINNED", why: "Invite does not use the pinned Ethereum HTLC contract." };
        }
      } else if (order.network === "mainnet" || order.chain === "eth") {
        return { ok: false, code: "INVITE_UNPINNED", why: "Invite does not use the pinned Ethereum HTLC contract." };
      }
    }
    if (Number(f.contract_version) !== order.contract_version) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite contract_version does not match order." };
    }
    const invNoidMicro = decimalToInt(f.noid_amount, NOID_DECIMALS);
    const invQuoteUnits = decimalToInt(info.amountDec, assetSpec.decimals);
    if (invNoidMicro !== orderNoidMicro) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite noid_micro does not match order." };
    }
    if (invQuoteUnits !== orderQuoteUnits) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite quote_units does not match order." };
    }
    if (f.bob_noid !== order.maker_noid) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite bob_noid does not match order maker_noid." };
    }
    if (!eqAddr(f.bob_eth, order.maker_quote_addr)) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite bob_eth does not match order maker_quote_addr." };
    }
    return { ok: true };
  }

  if (order.chain === "sol") {
    const solOpts = opts && opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : undefined;
    const dec = solInv.decodeSolInvite(inviteCode, solOpts);
    if (!dec.ok) return { ok: false, code: dec.code || "INVALID_INVITE", why: `Invalid Solana invitation: ${dec.why}` };
    const inv = dec.invite;
    if (inv.chain !== "solana") {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite chain does not match sol." };
    }
    if (inv.network !== order.network) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite network does not match order network." };
    }
    if (inv.asset !== order.asset) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite asset does not match order asset." };
    }
    if (inv.contract_version !== order.contract_version) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite contract_version does not match order." };
    }
    if (BigInt(inv.noid_micronoid) !== orderNoidMicro) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite noid_micronoid does not match order noid_micro." };
    }
    if (BigInt(inv.sol_amount_units) !== orderQuoteUnits) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite sol_amount_units does not match order quote_units." };
    }
    if (inv.bob_noid !== order.maker_noid) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite bob_noid does not match order maker_noid." };
    }
    if (inv.bob_sol !== order.maker_quote_addr) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite bob_sol does not match order maker_quote_addr." };
    }
    return { ok: true };
  }

  if (order.chain === "btc") {
    if (order.asset !== "BTC") {
      return {
        ok: false,
        code: "INVITE_ASSET_MISMATCH",
        why: `v4 Bitcoin invitation only supports BTC, not ${order.asset}.`,
      };
    }
    const dec = btcInv.decodeBtcInvite(inviteCode);
    if (!dec.ok) return { ok: false, code: dec.code || "INVALID_INVITE", why: `Invalid Bitcoin invitation: ${dec.why}` };
    const inv = dec.invite;
    if (inv.chain !== "bitcoin") {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite chain does not match btc." };
    }
    if (inv.network !== order.network) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite network does not match order network." };
    }
    if (inv.contract_version !== order.contract_version) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite contract_version does not match order." };
    }
    if (BigInt(inv.noid_micronoid) !== orderNoidMicro) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite noid_micronoid does not match order noid_micro." };
    }
    if (BigInt(inv.btc_sats) !== orderQuoteUnits) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite btc_sats does not match order quote_units." };
    }
    if (inv.bob_noid !== order.maker_noid) {
      return { ok: false, code: "INVITE_MISMATCH", why: "Invite bob_noid does not match order maker_noid." };
    }
    const orderPub = order.btc_pubkey || (BTC_COMPRESSED_PUBKEY_LOWER_RE.test(order.maker_quote_addr) ? order.maker_quote_addr : null);
    if (!orderPub || inv.bob_btc_pubkey !== orderPub) {
      return {
        ok: false,
        code: "INVITE_MISMATCH",
        why: "Invite bob_btc_pubkey does not match order btc_pubkey / maker_quote_addr.",
      };
    }
    return { ok: true };
  }

  return { ok: false, code: "INVALID_INVITE", why: "Unsupported chain for invite cross-check." };
}

// ------------------------------------------------------------------ Order Term Validation

function parsePositiveBigIntField(val, name) {
  if (typeof val === "bigint") {
    if (val <= 0n) return { ok: false, why: `${name} must be positive.` };
    return { ok: true, value: val };
  }
  if (typeof val === "string" && POSITIVE_INT_RE.test(val)) {
    return { ok: true, value: BigInt(val) };
  }
  return { ok: false, why: `${name} must be a positive base-10 integer string or BigInt.` };
}

function parseContractVersion(raw, netSpec) {
  let cv;
  if (raw === undefined || raw === null || raw === "") {
    cv = netSpec.defaultContractVersion;
  } else if (typeof raw === "number" && Number.isInteger(raw)) {
    cv = raw;
  } else if (typeof raw === "string" && /^[1-9][0-9]{0,2}$/.test(raw)) {
    cv = Number(raw);
  } else {
    return { ok: false, code: "INVALID_CONTRACT_VERSION", why: "contract_version must be an integer." };
  }
  if (!netSpec.contractVersions.includes(cv)) {
    return {
      ok: false,
      code: "INVALID_CONTRACT_VERSION",
      why: `contract_version ${cv} is not allowed for ${netSpec.chain}/${netSpec.network} (allowed: ${netSpec.contractVersions.join(", ")}).`,
    };
  }
  return { ok: true, value: cv };
}

/**
 * Validate complete open order terms fail-closed.
 * Returns `{ ok: true, terms, spec }` or `{ ok: false, status, code, why }`.
 */
function validateOrderTerms(params, opts = {}) {
  const fail = (status, code, why) => ({ ok: false, status, code, why });

  if (!isPlainObject(params)) {
    return fail(400, "INVALID_PARAMS", "Order parameters must be a plain object.");
  }
  if (Object.getOwnPropertySymbols(params).length > 0) {
    return fail(400, "UNKNOWN_KEY", "Order parameters must not contain symbol keys.");
  }
  for (const k of Object.getOwnPropertyNames(params)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      return fail(400, "PROTOTYPE_POLLUTION", `Forbidden key "${k}".`);
    }
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      return fail(400, "FORBIDDEN_SECRET_KEY", "Order parameters must never carry secret or key material.");
    }
    if (!ORDER_PARAM_KEYS.has(k)) {
      return fail(400, "UNKNOWN_KEY", `Unexpected order parameter "${k}".`);
    }
  }

  if (typeof params.side !== "string" || !SIDES.includes(params.side)) {
    return fail(400, "INVALID_SIDE", `side must be one of: ${SIDES.join(", ")}.`);
  }

  const specRes = resolveOrderSpec(params.chain, params.network, params.asset, opts);
  if (!specRes.ok) {
    return fail(409, specRes.code, specRes.why);
  }
  const { netSpec, assetSpec, pinnedProgram } = specRes;

  const cvRes = parseContractVersion(params.contract_version, netSpec);
  if (!cvRes.ok) return fail(409, cvRes.code, cvRes.why);

  const noidRes = parsePositiveBigIntField(params.noid_micro, "noid_micro");
  if (!noidRes.ok) return fail(400, "INVALID_AMOUNT", noidRes.why);
  const noidMicro = noidRes.value;
  if (noidMicro < netSpec.minNoidMicro) {
    return fail(
      409,
      "BELOW_DUST_FLOOR",
      `noid_micro is below the dust floor (${netSpec.minNoidMicro.toString()} micro-NOID).`,
    );
  }
  if (noidMicro > netSpec.maxNoidMicro) {
    return fail(
      409,
      "OVER_CAP",
      `noid_micro exceeds the ${params.chain}/${params.network} cap (${netSpec.maxNoidMicro.toString()}).`,
    );
  }

  const quoteRes = parsePositiveBigIntField(params.quote_units, "quote_units");
  if (!quoteRes.ok) return fail(400, "INVALID_AMOUNT", quoteRes.why);
  const quoteUnits = quoteRes.value;
  if ((params.chain === "sol" || params.chain === "btc") && quoteUnits > MAX_U64) {
    return fail(409, "OVER_CAP", "quote_units exceeds u64 range.");
  }
  if (quoteUnits < assetSpec.minQuoteUnits) {
    const code =
      params.chain === "sol" && assetSpec.isNative
        ? "BELOW_RENT_FLOOR"
        : params.chain === "btc"
          ? "BELOW_MIN_LOCK"
          : "BELOW_MIN_QUOTE";
    return fail(
      409,
      code,
      `quote_units is below the minimum for ${params.chain}/${params.asset} (${assetSpec.minQuoteUnits.toString()}).`,
    );
  }
  if (quoteUnits > assetSpec.maxQuoteUnits) {
    return fail(
      409,
      "OVER_CAP",
      `quote_units exceeds the ${params.chain}/${params.network} ${params.asset} cap (${assetSpec.maxQuoteUnits.toString()}).`,
    );
  }

  let minNoidMicro = null;
  if (params.min_noid_micro !== undefined && params.min_noid_micro !== null && params.min_noid_micro !== "") {
    const minRes = parsePositiveBigIntField(params.min_noid_micro, "min_noid_micro");
    if (!minRes.ok) return fail(400, "INVALID_AMOUNT", minRes.why);
    minNoidMicro = minRes.value;
    if (minNoidMicro < MIN_NOID_MICRO) {
      return fail(
        409,
        "BELOW_DUST_FLOOR",
        `min_noid_micro must be at least ${MIN_NOID_MICRO.toString()} micro-NOID.`,
      );
    }
    if (minNoidMicro > noidMicro) {
      return fail(409, "INVALID_MIN_FILL", "min_noid_micro cannot exceed noid_micro.");
    }
  }

  const noidAddrRes = validateNoidAddress(params.maker_noid);
  if (!noidAddrRes.ok) return fail(400, "INVALID_MAKER_NOID", noidAddrRes.why);

  const quoteAddrRes = validateQuoteAddress(params.chain, params.network, params.asset, params.maker_quote_addr, opts);
  if (!quoteAddrRes.ok) {
    return fail(quoteAddrRes.code === "MAINNET_DISABLED" ? 409 : 400, quoteAddrRes.code, quoteAddrRes.why);
  }

  const hasBtcPubkeyProp = Object.prototype.hasOwnProperty.call(params, "btc_pubkey") && params.btc_pubkey !== undefined;
  const hasBtcAddressProp = Object.prototype.hasOwnProperty.call(params, "btc_address") && params.btc_address !== undefined;
  if (params.chain !== "btc" && (hasBtcPubkeyProp || hasBtcAddressProp)) {
    return fail(
      400,
      "UNSUPPORTED_BTC_FIELD",
      `btc_pubkey and btc_address are only allowed on chain "btc", not "${params.chain}".`,
    );
  }
  const hasBtcPubkey = params.btc_pubkey !== undefined && params.btc_pubkey !== null;
  const hasBtcAddress = params.btc_address !== undefined && params.btc_address !== null;

  let btcPubkey = null;
  let btcAddress = null;
  if (params.chain === "btc") {
    if (hasBtcPubkey && params.btc_pubkey !== "") {
      const pkRes = validateBtcPubkey(params.btc_pubkey);
      if (!pkRes.ok) return fail(400, pkRes.code, pkRes.why);
      if (quoteAddrRes.kind === "pubkey" && pkRes.hex !== params.maker_quote_addr) {
        return fail(
          400,
          "BTC_PUBKEY_MISMATCH",
          "btc_pubkey does not match maker_quote_addr.",
        );
      }
      btcPubkey = pkRes.hex;
    } else if (hasBtcPubkey && params.btc_pubkey === "") {
      return fail(400, "INVALID_BTC_PUBKEY", "btc_pubkey must not be empty when provided.");
    }
    if (hasBtcAddress && params.btc_address !== "") {
      const addrRes = validateBtcAddress(params.btc_address, params.network);
      if (!addrRes.ok) {
        return fail(addrRes.code === "MAINNET_DISABLED" ? 409 : 400, addrRes.code, addrRes.why);
      }
      if (quoteAddrRes.kind === "address" && addrRes.address !== params.maker_quote_addr) {
        return fail(
          400,
          "BTC_ADDRESS_MISMATCH",
          "btc_address does not match maker_quote_addr.",
        );
      }
      btcAddress = addrRes.address;
    } else if (hasBtcAddress && params.btc_address === "") {
      return fail(400, "INVALID_BTC_ADDRESS", "btc_address must not be empty when provided.");
    }
  }

  let cleanNoteText = "";
  try {
    cleanNoteText = cleanOrderNote(params.note, NOTE_MAX);
  } catch (e) {
    return fail(e.status || 422, e.code || "INVALID_NOTE", e.message);
  }

  const canonical = {
    side: params.side,
    chain: params.chain,
    network: params.network,
    asset: params.asset,
    contract_version: cvRes.value,
    noid_micro: noidMicro,
    quote_units: quoteUnits,
    min_noid_micro: minNoidMicro,
    maker_noid: params.maker_noid,
    maker_quote_addr: params.maker_quote_addr,
    btc_pubkey: btcPubkey,
    btc_address: btcAddress,
    invite: params.invite !== undefined && params.invite !== null && params.invite !== "" ? params.invite : null,
    note: cleanNoteText,
    mark_taken: params.markTaken === true || params.mark_taken === true,
  };

  if (canonical.invite !== null) {
    if (canonical.min_noid_micro !== null && canonical.min_noid_micro < canonical.noid_micro) {
      return fail(
        409,
        "PARTIAL_FILL_WITH_FIXED_INVITE",
        "Partial fills (min_noid_micro < noid_micro) are not allowed when a fixed-amount invite is attached.",
      );
    }
    const invCheck = crossCheckOrderInvite(canonical.invite, canonical, opts);
    if (!invCheck.ok) return fail(409, invCheck.code, invCheck.why);
  }

  return { ok: true, terms: canonical, spec: { netSpec, assetSpec, pinnedProgram } };
}

// ------------------------------------------------------------------ Order Event Codec

const newOrderId = () => crypto.randomBytes(16).toString("hex");

function resolveNow(nowArg, fallbackFn) {
  if (typeof nowArg === "number") {
    if (!Number.isSafeInteger(nowArg) || nowArg <= 0) {
      failErr(400, "now must be a positive integer unix timestamp.", "INVALID_TIME");
    }
    return nowArg;
  }
  if (typeof nowArg === "function") return nowArg();
  if (typeof fallbackFn === "function") return fallbackFn();
  return Math.floor(Date.now() / 1000);
}

function buildOrderTemplate(params, opts = {}) {
  if (!isPlainObject(params)) failErr(400, "Order build parameters must be a plain object.", "INVALID_PARAMS");
  if (Object.getOwnPropertySymbols(params).length > 0) {
    failErr(400, "Order build parameters must not contain symbol keys.", "UNKNOWN_KEY");
  }
  for (const k of Object.getOwnPropertyNames(params)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      failErr(400, `Forbidden key "${k}".`, "PROTOTYPE_POLLUTION");
    }
    if (!BUILD_PARAM_KEYS.has(k)) {
      failErr(400, `Unexpected order build parameter "${k}".`, "UNKNOWN_KEY");
    }
  }
  if (opts !== undefined && opts !== null && !isPlainObject(opts)) {
    failErr(400, "Order build options must be a plain object.", "INVALID_OPTIONS");
  }
  const status = params.status === undefined ? "open" : params.status;
  if (typeof status !== "string" || !STATUSES.includes(status)) {
    failErr(400, `status must be one of: ${STATUSES.join(", ")}.`, "INVALID_STATUS");
  }
  const d = params.d !== undefined ? params.d : status === "open" ? newOrderId() : null;
  if (typeof d !== "string" || !HEX32_RE.test(d)) {
    failErr(400, "d must be 32 lower-case hex characters.", "INVALID_D");
  }

  const now = resolveNow(params.now);
  let expiresAt;
  if (params.expiresAt !== undefined) {
    expiresAt = params.expiresAt;
  } else if (params.expirySeconds !== undefined) {
    if (!Number.isSafeInteger(params.expirySeconds) || params.expirySeconds <= 0 || params.expirySeconds > MAX_EXPIRY_S) {
      failErr(400, `expirySeconds must be between 1 and ${MAX_EXPIRY_S}.`, "INVALID_EXPIRY");
    }
    expiresAt = now + params.expirySeconds;
  } else {
    expiresAt = now + MAX_EXPIRY_S;
  }
  if (!(Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + MAX_EXPIRY_S)) {
    failErr(400, `expiresAt must be in (now, now + ${MAX_EXPIRY_S}].`, "INVALID_EXPIRY");
  }

  const powBits = params.powBits === undefined ? MIN_POW_BITS : params.powBits;
  if (!Number.isInteger(powBits) || powBits < 0 || powBits > 40) {
    failErr(400, "powBits must be an integer between 0 and 40.", "INVALID_POW");
  }

  const policyOpts = opts && opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : {};
  let tags;

  if (status === "open") {
    const orderInput = {};
    for (const k of ORDER_PARAM_KEYS) {
      if (Object.prototype.hasOwnProperty.call(params, k)) orderInput[k] = params[k];
    }
    const v = validateOrderTerms(orderInput, policyOpts);
    if (!v.ok) failErr(v.status, v.why, v.code);
    const t = v.terms;
    tags = [
      ["d", d],
      ["t", ORDERBOOK_TAG],
      ["side", t.side],
      ["chain", t.chain],
      ["network", t.network],
      ["asset", t.asset],
      ["status", "open"],
      ["expiration", String(expiresAt)],
      ["contract_version", String(t.contract_version)],
      ["noid_micro", t.noid_micro.toString()],
      ["quote_units", t.quote_units.toString()],
    ];
    if (t.min_noid_micro !== null) tags.push(["min_noid_micro", t.min_noid_micro.toString()]);
    tags.push(["maker_noid", t.maker_noid]);
    tags.push(["maker_quote_addr", t.maker_quote_addr]);
    if (t.btc_pubkey !== null) tags.push(["btc_pubkey", t.btc_pubkey]);
    if (t.btc_address !== null) tags.push(["btc_address", t.btc_address]);
    if (t.invite !== null) tags.push(["invite", t.invite]);
    if (t.note) tags.push(["note", t.note]);
  } else {
    if (typeof params.side !== "string" || !SIDES.includes(params.side)) {
      failErr(400, `side must be one of: ${SIDES.join(", ")}.`, "INVALID_SIDE");
    }
    const specRes = resolveOrderSpec(params.chain, params.network, params.asset, policyOpts);
    if (!specRes.ok) failErr(409, specRes.why, specRes.code);
    const cvRes = parseContractVersion(params.contract_version, specRes.netSpec);
    if (!cvRes.ok) failErr(409, cvRes.why, cvRes.code);
    tags = [
      ["d", d],
      ["t", ORDERBOOK_TAG],
      ["side", params.side],
      ["chain", params.chain],
      ["network", params.network],
      ["asset", params.asset],
      ["status", status],
      ["expiration", String(expiresAt)],
      ["contract_version", String(cvRes.value)],
    ];
  }

  return { template: { kind: ORDERBOOK_KIND, created_at: now, tags, content: "" }, powBits };
}

/**
 * Synchronously build, mine (NIP-13), and sign a v2 addressable `kind: 32871` order event.
 * Trusted policy options (e.g. devnet/localnet `pinnedPrograms`) are passed via `opts` only.
 */
function buildOrderEvent(params, opts = {}) {
  const { template, powBits } = buildOrderTemplate(params, opts);
  const pub = note.getPublicKey(params.secret);
  const mined = mine(template, pub, powBits, { maxIterations: 2 ** 26 });
  const ev = note.finalizeEvent(mined, params.secret);
  if (Buffer.byteLength(JSON.stringify(ev), "utf8") > EVENT_MAX_BYTES) {
    failErr(500, `Order event exceeds ${EVENT_MAX_BYTES} bytes.`, "EVENT_TOO_LARGE");
  }
  return ev;
}

/**
 * Non-blocking async variant of `buildOrderEvent` using chunked NIP-13 proof-of-work mining.
 * Trusted policy options (e.g. devnet/localnet `pinnedPrograms`) are passed via `opts` only.
 */
async function buildOrderEventAsync(params, opts = {}) {
  const { template, powBits } = buildOrderTemplate(params, opts);
  const pub = note.getPublicKey(params.secret);
  const mined = await mineAsync(template, pub, powBits, { maxIterations: 2 ** 26 });
  const ev = note.finalizeEvent(mined, params.secret);
  if (Buffer.byteLength(JSON.stringify(ev), "utf8") > EVENT_MAX_BYTES) {
    failErr(500, `Order event exceeds ${EVENT_MAX_BYTES} bytes.`, "EVENT_TOO_LARGE");
  }
  return ev;
}

/**
 * Check whether `hex` is a valid BIP-340 x-only secp256k1 public key (64 lower-case hex,
 * 0 < x < p, and x^3 + 7 is a quadratic residue mod p).
 */
function isValidXOnlyPubkey(hex) {
  if (!note.isHex64(hex)) return false;
  return btcInv.validateCompressedPubkey("02" + hex, { requireCanonicalLowerHex: true }).ok === true;
}

function buildHandoverCapTemplate(params) {
  if (!isPlainObject(params)) {
    failErr(400, "Handover capability parameters must be a plain object.", "INVALID_PARAMS");
  }
  if (Object.getOwnPropertySymbols(params).length > 0) {
    failErr(400, "Handover capability parameters must not contain symbol keys.", "UNKNOWN_KEY");
  }
  for (const k of Object.getOwnPropertyNames(params)) {
    if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
      failErr(400, `Forbidden key "${k}".`, "PROTOTYPE_POLLUTION");
    }
    if (!HANDOVER_CAP_BUILD_KEYS.has(k)) {
      failErr(400, `Unexpected handover capability parameter "${k}".`, "UNKNOWN_KEY");
    }
  }
  const hasPriv = params.privkeyHex !== undefined && params.privkeyHex !== null;
  const hasSec = params.secret !== undefined && params.secret !== null;
  if (!hasPriv && !hasSec) {
    failErr(400, "privkeyHex (or secret) is required.", "INVALID_KEY");
  }
  let secretBuf;
  try {
    secretBuf = note.secretBytes(hasPriv ? params.privkeyHex : params.secret);
    if (hasPriv && hasSec) {
      const otherBuf = note.secretBytes(params.secret);
      try {
        if (!crypto.timingSafeEqual(secretBuf, otherBuf)) {
          failErr(400, "privkeyHex and secret do not match.", "INVALID_KEY");
        }
      } finally {
        otherBuf.fill(0);
      }
    }
  } catch (e) {
    if (secretBuf) secretBuf.fill(0);
    if (e instanceof OrderbookError) throw e;
    failErr(400, "Invalid signing key for handover capability note.", "INVALID_KEY");
  }

  try {
    const d = params.d;
    if (typeof d !== "string" || !HEX32_RE.test(d)) {
      failErr(400, "d must be 32 lower-case hex characters.", "INVALID_D");
    }
    const offerId = params.offerId;
    if (!note.isHex64(offerId)) {
      failErr(400, "offerId must be 64 lower-case hex characters.", "INVALID_OFFER_ID");
    }
    const hpub = params.hpub;
    if (!isValidXOnlyPubkey(hpub)) {
      failErr(400, "hpub must be a valid 64 lower-case hex x-only secp256k1 public key.", "INVALID_HPUB");
    }
    const status = params.status === undefined ? "open" : params.status;
    if (typeof status !== "string" || !HANDOVER_CAP_STATUSES.includes(status)) {
      failErr(400, 'status must be "open" or "closed".', "INVALID_STATUS");
    }
    const ts = resolveNow(params.nowSec !== undefined ? params.nowSec : params.now);
    let exp;
    if (params.expiration !== undefined) {
      exp = params.expiration;
    } else if (params.expiresAt !== undefined) {
      exp = params.expiresAt;
    } else if (params.expirySeconds !== undefined) {
      if (!Number.isSafeInteger(params.expirySeconds) || params.expirySeconds <= 0 || params.expirySeconds > MAX_EXPIRY_S) {
        failErr(400, `expirySeconds must be between 1 and ${MAX_EXPIRY_S}.`, "INVALID_EXPIRY");
      }
      exp = ts + params.expirySeconds;
    } else {
      exp = ts + MAX_EXPIRY_S;
    }
    if (!(Number.isSafeInteger(exp) && exp > ts && exp <= ts + MAX_EXPIRY_S)) {
      failErr(400, `expiration must be in (nowSec, nowSec + ${MAX_EXPIRY_S}].`, "INVALID_EXPIRY");
    }
    const powBits = params.powBits === undefined ? HANDOVER_CAP_POW_BITS : params.powBits;
    if (!Number.isInteger(powBits) || powBits < 0 || powBits > 40) {
      failErr(400, "powBits must be an integer between 0 and 40.", "INVALID_POW");
    }
    const tags = [
      ["d", d],
      ["t", HANDOVER_CAP_TAG],
      ["e", offerId],
      ["hpub", hpub],
      ["hv", HANDOVER_CAP_VERSION],
      ["status", status],
      ["expiration", String(exp)],
    ];
    return {
      secretBuf,
      pub: note.getPublicKey(secretBuf),
      powBits,
      template: { kind: HANDOVER_CAP_KIND, created_at: ts, tags, content: "" },
    };
  } catch (e) {
    secretBuf.fill(0);
    throw e;
  }
}

/**
 * Synchronously build, mine (NIP-13), and sign a companion handover capability note
 * (`kind: 32872`, `t = "no1d-swap-handover-v1"`). Uses a dedicated addressable kind so it
 * never collides with or overwrites the main `kind: 32871` offer event on NIP-33 relays.
 */
function buildHandoverCapEvent(params) {
  const { secretBuf, pub, powBits, template } = buildHandoverCapTemplate(params);
  try {
    const mined = mine(template, pub, powBits, { maxIterations: 2 ** 26 });
    const ev = note.finalizeEvent(mined, secretBuf);
    if (Buffer.byteLength(JSON.stringify(ev), "utf8") > EVENT_MAX_BYTES) {
      failErr(500, `Handover capability event exceeds ${EVENT_MAX_BYTES} bytes.`, "EVENT_TOO_LARGE");
    }
    return ev;
  } finally {
    secretBuf.fill(0);
  }
}

/**
 * Non-blocking async builder for a companion handover capability note (`kind: 32872`,
 * `t = "no1d-swap-handover-v1"`, signed by the same offer pubkey and bound via `d` + `e`).
 */
async function buildHandoverCapEventAsync(params) {
  const { secretBuf, pub, powBits, template } = buildHandoverCapTemplate(params);
  try {
    const mined = await mineAsync(template, pub, powBits, { maxIterations: 2 ** 26 });
    const ev = note.finalizeEvent(mined, secretBuf);
    if (Buffer.byteLength(JSON.stringify(ev), "utf8") > EVENT_MAX_BYTES) {
      failErr(500, `Handover capability event exceeds ${EVENT_MAX_BYTES} bytes.`, "EVENT_TOO_LARGE");
    }
    return ev;
  } finally {
    secretBuf.fill(0);
  }
}

/**
 * Build and sign a NIP-09 `kind: 5` deletion request for prior non-closed order events.
 */
function buildOrderDeleteEvent({ secret, pub, d, ids = [], now, reason = "withdrawn" }) {
  if (typeof d !== "string" || !HEX32_RE.test(d)) {
    failErr(400, "d must be 32 lower-case hex characters.", "INVALID_D");
  }
  const derivedPub = note.getPublicKey(secret);
  if (pub !== undefined && pub !== derivedPub) {
    failErr(400, "pub does not match secret key.", "PUBKEY_MISMATCH");
  }
  const ts = resolveNow(now);
  const uniqueIds = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (note.isHex64(id) && !seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }
  const tags = [
    ...uniqueIds.slice(-MAX_IDS).map((x) => ["e", x]),
    ["a", `${ORDERBOOK_KIND}:${derivedPub}:${d}`],
    ["k", String(ORDERBOOK_KIND)],
  ];
  const content = typeof reason === "string" ? sanitizeDisplayText(reason, 120) : "withdrawn";
  const ev = note.finalizeEvent({ kind: DELETE_KIND, created_at: ts, tags, content }, secret);
  if (Buffer.byteLength(JSON.stringify(ev), "utf8") > EVENT_MAX_BYTES) {
    failErr(500, `Deletion event exceeds ${EVENT_MAX_BYTES} bytes.`, "EVENT_TOO_LARGE");
  }
  return ev;
}

// ------------------------------------------------------------------ Event Verification & Parsing

function checkRawEventEnvelope(ev, { preVerified = false } = {}) {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
    return { ok: false, reason: "event is not an object" };
  }
  let serialized;
  try {
    serialized = JSON.stringify(ev);
  } catch {
    return { ok: false, reason: "event is not JSON-serializable" };
  }
  if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > EVENT_MAX_BYTES) {
    return { ok: false, reason: `event exceeds ${EVENT_MAX_BYTES} bytes` };
  }
  if (preVerified === true) {
    // Only passed by RelayPool's verified-event listener after RelayPool.onEvent already ran verifyEvent(ev).
    if (
      typeof ev.id !== "string" ||
      typeof ev.pubkey !== "string" ||
      typeof ev.sig !== "string" ||
      !Array.isArray(ev.tags)
    ) {
      return { ok: false, reason: "invalid event id or Schnorr signature" };
    }
    return { ok: true };
  }
  if (!note.verifyEvent(ev)) {
    return { ok: false, reason: "invalid event id or Schnorr signature" };
  }
  return { ok: true };
}

function collectStrictTags(ev, allowedSet) {
  const map = Object.create(null);
  for (const t of ev.tags) {
    if (!Array.isArray(t) || t.length < 2) {
      return { ok: false, reason: "malformed tag entry" };
    }
    const name = t[0];
    if (typeof name !== "string" || FORBIDDEN_PROTO_KEY_SET.has(name) || !allowedSet.has(name)) {
      return { ok: false, reason: `disallowed tag "${String(name).slice(0, 24)}"` };
    }
    if (name in map) {
      return { ok: false, reason: `duplicate tag "${name}"` };
    }
    if (name === "nonce") {
      if (t.length !== 3) return { ok: false, reason: "nonce tag must have 3 elements" };
      map[name] = t.slice(1);
    } else {
      if (t.length !== 2) return { ok: false, reason: `tag "${name}" must have exactly 2 elements` };
      map[name] = t[1];
    }
  }
  return { ok: true, map };
}

function validateEventTimingAndPow(ev, expStr, { now, clockSkewS, minPowBits }) {
  if (!(Number.isSafeInteger(ev.created_at) && ev.created_at > 0)) {
    return { ok: false, reason: "created_at must be a positive unix timestamp" };
  }
  if (ev.created_at > now + clockSkewS) {
    return { ok: false, reason: "created_at is in the future" };
  }
  if (typeof expStr !== "string" || !EXPIRY_RE.test(expStr)) {
    return { ok: false, reason: "invalid expiration tag" };
  }
  const exp = Number(expStr);
  if (!Number.isSafeInteger(exp)) return { ok: false, reason: "expiration out of range" };
  if (exp <= ev.created_at) return { ok: false, reason: "expiration is not after created_at" };
  if (exp > ev.created_at + MAX_EXPIRY_S + clockSkewS) {
    return { ok: false, reason: "expiration exceeds maximum 24h window" };
  }
  if (exp <= now) return { ok: false, reason: "expired" };

  const pow = checkPow(ev, minPowBits);
  if (!pow.ok) return { ok: false, reason: `insufficient proof of work: ${pow.reason}` };
  return { ok: true, exp, powBits: pow.bits };
}

function parseNoteTag(rawNote, maxLen) {
  if (rawNote === undefined) return { ok: true, note: "" };
  if (typeof rawNote !== "string") return { ok: false, reason: "note must be a string" };
  if (rawNote.length > NOTE_RAW_MAX) return { ok: false, reason: "note exceeds raw length limit" };
  if (/no1dinv1:/i.test(rawNote) || /no1dinv1:/i.test(rawNote.replace(UNSAFE_DISPLAY_CHARS_RE, ""))) {
    return { ok: false, reason: "note must not contain an invitation code" };
  }
  const clean = sanitizeDisplayText(rawNote, 100000);
  if ([...clean].length > maxLen) {
    return { ok: false, reason: `note exceeds ${maxLen} characters` };
  }
  if (/no1dinv1:/i.test(clean)) {
    return { ok: false, reason: "note must not contain an invitation code" };
  }
  return { ok: true, note: clean };
}

/**
 * Fail-closed verifier and normalizer for v2 two-sided orderbook events (`t = "no1d-swap-orderbook-v2"`).
 * Never throws on untrusted input.
 *
 * @param {object} ev
 * @param {{ now?: number|(()=>number), minPowBits?: number, clockSkewS?: number, pinnedPrograms?: object }} [ctx]
 * @returns {{ ok: true, order: object } | { ok: false, reason: string }}
 */
function parseOrderEvent(ev, ctx = {}) {
  const bad = (reason) => ({ ok: false, reason });
  const envCheck = checkRawEventEnvelope(ev, { preVerified: ctx && ctx.preVerified === true });
  if (!envCheck.ok) return bad(envCheck.reason);
  if (ev.kind !== ORDERBOOK_KIND) return bad(`unexpected kind ${ev.kind}`);
  if (ev.content !== "") return bad("order event content must be empty");

  // Pre-scan status without trusting arbitrary tags.
  const statusTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "status");
  if (statusTags.length !== 1 || statusTags[0].length !== 2 || !STATUSES.includes(statusTags[0][1])) {
    return bad("missing, duplicate, or invalid status tag");
  }
  const status = statusTags[0][1];

  const allowedSet = status === "open" ? OPEN_V2_ALLOWED_TAG_SET : STATUS_V2_ALLOWED_TAG_SET;
  const collected = collectStrictTags(ev, allowedSet);
  if (!collected.ok) return bad(collected.reason);
  const tags = collected.map;

  if (tags.t !== ORDERBOOK_TAG) return bad("wrong board topic tag");
  if (typeof tags.d !== "string" || !HEX32_RE.test(tags.d)) return bad("invalid d tag");

  let now;
  try {
    now = resolveNow(ctx.now);
  } catch (e) {
    return bad(e.message);
  }
  const clockSkewS =
    typeof ctx.clockSkewS === "number" && Number.isSafeInteger(ctx.clockSkewS) && ctx.clockSkewS >= 0
      ? ctx.clockSkewS
      : DEFAULT_CLOCK_SKEW_S;
  const minPowBits =
    typeof ctx.minPowBits === "number" && Number.isInteger(ctx.minPowBits) && ctx.minPowBits >= 0
      ? ctx.minPowBits
      : MIN_POW_BITS;

  const timing = validateEventTimingAndPow(ev, tags.expiration, { now, clockSkewS, minPowBits });
  if (!timing.ok) return bad(timing.reason);

  if (typeof tags.side !== "string" || !SIDES.includes(tags.side)) return bad("invalid side");

  const opts = ctx.pinnedPrograms ? { pinnedPrograms: ctx.pinnedPrograms } : {};
  const specRes = resolveOrderSpec(tags.chain, tags.network, tags.asset, opts);
  if (!specRes.ok) return bad(specRes.why);
  const { netSpec, assetSpec } = specRes;

  if (typeof tags.contract_version !== "string" || !/^[1-9][0-9]{0,2}$/.test(tags.contract_version)) {
    return bad("missing or invalid contract_version tag");
  }
  const cvRes = parseContractVersion(tags.contract_version, netSpec);
  if (!cvRes.ok) return bad(cvRes.why);

  if (status !== "open") {
    return {
      ok: true,
      order: {
        id: ev.id,
        pubkey: ev.pubkey,
        d: tags.d,
        created_at: ev.created_at,
        expiration: timing.exp,
        pow_bits: timing.powBits,
        side: tags.side,
        chain: tags.chain,
        network: tags.network,
        asset: tags.asset,
        asset_decimals: assetSpec.decimals,
        status,
        contract_version: cvRes.value,
        noid_micro: null,
        quote_units: null,
        min_noid_micro: null,
        maker_noid: null,
        maker_quote_addr: null,
        btc_pubkey: null,
        btc_address: null,
        invite: null,
        note: "",
        priceQuoteUnitsPerNoidScaled: null,
        priceRemainder: null,
        legacy: false,
        tag: ORDERBOOK_TAG,
      },
    };
  }

  for (const reqKey of OPEN_V2_REQUIRED_TAGS) {
    if (!(reqKey in tags)) return bad(`missing required tag "${reqKey}"`);
  }
  if ("min_noid_micro" in tags && !POSITIVE_INT_RE.test(tags.min_noid_micro)) {
    return bad("invalid min_noid_micro tag");
  }
  if ("invite" in tags && (typeof tags.invite !== "string" || !tags.invite.startsWith("no1dinv1:"))) {
    return bad("invalid invite tag");
  }
  if (tags.chain !== "btc" && ("btc_pubkey" in tags || "btc_address" in tags)) {
    return bad(`btc_pubkey and btc_address tags are only allowed on chain "btc", not "${tags.chain}"`);
  }
  if ("btc_pubkey" in tags && (typeof tags.btc_pubkey !== "string" || tags.btc_pubkey.length === 0)) {
    return bad("invalid btc_pubkey tag");
  }
  if ("btc_address" in tags && (typeof tags.btc_address !== "string" || tags.btc_address.length === 0)) {
    return bad("invalid btc_address tag");
  }

  const noteCheck = parseNoteTag(tags.note, NOTE_MAX);
  if (!noteCheck.ok) return bad(noteCheck.reason);

  const termRes = validateOrderTerms(
    {
      side: tags.side,
      chain: tags.chain,
      network: tags.network,
      asset: tags.asset,
      contract_version: tags.contract_version,
      noid_micro: tags.noid_micro,
      quote_units: tags.quote_units,
      min_noid_micro: tags.min_noid_micro,
      maker_noid: tags.maker_noid,
      maker_quote_addr: tags.maker_quote_addr,
      ...(tags.btc_pubkey !== undefined ? { btc_pubkey: tags.btc_pubkey } : {}),
      ...(tags.btc_address !== undefined ? { btc_address: tags.btc_address } : {}),
      invite: tags.invite,
      note: noteCheck.note,
    },
    opts,
  );
  if (!termRes.ok) return bad(termRes.why);
  const t = termRes.terms;

  const priceNum = t.quote_units * PRICE_SCALE_MICRO;
  return {
    ok: true,
    order: {
      id: ev.id,
      pubkey: ev.pubkey,
      d: tags.d,
      created_at: ev.created_at,
      expiration: timing.exp,
      pow_bits: timing.powBits,
      side: t.side,
      chain: t.chain,
      network: t.network,
      asset: t.asset,
      asset_decimals: assetSpec.decimals,
      status: "open",
      contract_version: t.contract_version,
      noid_micro: t.noid_micro,
      quote_units: t.quote_units,
      min_noid_micro: t.min_noid_micro,
      maker_noid: t.maker_noid,
      maker_quote_addr: t.maker_quote_addr,
      btc_pubkey: t.btc_pubkey,
      btc_address: t.btc_address,
      invite: t.invite,
      note: noteCheck.note,
      priceQuoteUnitsPerNoidScaled: priceNum / t.noid_micro,
      priceRemainder: priceNum % t.noid_micro,
      legacy: false,
      tag: ORDERBOOK_TAG,
    },
  };
}

/**
 * Parse a legacy `offerpost.js` (`t = "no1d-swap-web-v1"`) event carrying a v1 ETH
 * `no1dinv1:` invite or v3 Solana `no1dinv1:` invite into the normalized two-sided `Order`
 * record (`side: "buy-noid"`, `legacy: true`). Never throws on untrusted input.
 *
 * @param {object} ev
 * @param {{ now?: number|(()=>number), minPowBits?: number, legacyMinPowBits?: number, clockSkewS?: number, pinnedPrograms?: object }} [ctx]
 * @returns {{ ok: true, order: object } | { ok: false, reason: string }}
 */
function parseLegacyOfferEvent(ev, ctx = {}) {
  const bad = (reason) => ({ ok: false, reason });
  const envCheck = checkRawEventEnvelope(ev, { preVerified: ctx && ctx.preVerified === true });
  if (!envCheck.ok) return bad(envCheck.reason);
  if (ev.kind !== ORDERBOOK_KIND) return bad(`unexpected kind ${ev.kind}`);
  if (ev.content !== "") return bad("legacy offer event content must be empty");

  const statusTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "status");
  if (statusTags.length > 1) return bad("duplicate status tag");
  let status = "open";
  if (statusTags.length === 1) {
    if (statusTags[0].length !== 2 || !STATUSES.includes(statusTags[0][1])) {
      return bad("invalid status tag");
    }
    status = statusTags[0][1];
  }

  const allowedSet = status === "open" ? LEGACY_OPEN_ALLOWED_TAG_SET : LEGACY_STATUS_ALLOWED_TAG_SET;
  const collected = collectStrictTags(ev, allowedSet);
  if (!collected.ok) return bad(collected.reason);
  const tags = collected.map;

  if (tags.t !== LEGACY_BOARD_TAG) return bad("wrong legacy board topic tag");
  if (typeof tags.d !== "string" || !HEX32_RE.test(tags.d)) return bad("invalid d tag");

  let now;
  try {
    now = resolveNow(ctx.now);
  } catch (e) {
    return bad(e.message);
  }
  const clockSkewS =
    typeof ctx.clockSkewS === "number" && Number.isSafeInteger(ctx.clockSkewS) && ctx.clockSkewS >= 0
      ? ctx.clockSkewS
      : DEFAULT_CLOCK_SKEW_S;
  const minPowBits =
    typeof ctx.legacyMinPowBits === "number" && Number.isInteger(ctx.legacyMinPowBits) && ctx.legacyMinPowBits >= 0
      ? ctx.legacyMinPowBits
      : typeof ctx.minPowBits === "number" && Number.isInteger(ctx.minPowBits) && ctx.minPowBits >= 0
        ? ctx.minPowBits
        : LEGACY_MIN_POW_BITS;

  const timing = validateEventTimingAndPow(ev, tags.expiration, { now, clockSkewS, minPowBits });
  if (!timing.ok) return bad(timing.reason);

  if (status !== "open") {
    return {
      ok: true,
      order: {
        id: ev.id,
        pubkey: ev.pubkey,
        d: tags.d,
        created_at: ev.created_at,
        expiration: timing.exp,
        pow_bits: timing.powBits,
        side: null,
        chain: null,
        network: null,
        asset: null,
        asset_decimals: null,
        status,
        contract_version: null,
        noid_micro: null,
        quote_units: null,
        min_noid_micro: null,
        maker_noid: null,
        maker_quote_addr: null,
        btc_pubkey: null,
        btc_address: null,
        invite: null,
        note: "",
        priceQuoteUnitsPerNoidScaled: null,
        priceRemainder: null,
        legacy: true,
        tag: LEGACY_BOARD_TAG,
      },
    };
  }

  if (typeof tags.invite !== "string" || !tags.invite.trim().startsWith("no1dinv1:")) {
    return bad("legacy open offer requires a no1dinv1: invite tag");
  }
  const inviteCode = tags.invite.trim();
  const noteCheck = parseNoteTag(tags.note, LEGACY_NOTE_MAX);
  if (!noteCheck.ok) return bad(noteCheck.reason);

  const opts = ctx.pinnedPrograms ? { pinnedPrograms: ctx.pinnedPrograms } : {};

  // Attempt v1/v2 EVM invite first, then v3 Solana invite, then v4 Bitcoin invite.
  const ethDec = invitation.parseCode(inviteCode);
  if (ethDec.ok) {
    const f = ethDec.fields;
    const mapped = typeof f.profile === "string" && f.profile in PROFILE_TO_EVM_CHAIN_NET ? PROFILE_TO_EVM_CHAIN_NET[f.profile] : null;
    if (!mapped) return bad(`legacy invite profile ${String(f.profile)} is not supported`);
    const { chain, network } = mapped;
    // An invitation for USDT or USDC (v: 2) names the token; every other one is the profile's native asset (ETH/POL/BNB).
    const native = nativeAssetOf(f.profile);
    const asset = typeof f.eth_asset === "string" && f.eth_asset ? f.eth_asset : native;
    const isErc20 = asset === "USDT" || asset === "USDC";
    const kind = isErc20 ? "ERC-20" : asset;
    const specRes = resolveOrderSpec(chain, network, asset, opts);
    if (!specRes.ok) return bad(specRes.why);
    const { netSpec, assetSpec } = specRes;
    const cv = Number(f.contract_version);
    if (!netSpec.legacyContractVersions.includes(cv)) {
      return bad(`legacy ${kind} invite contract_version ${cv} is not allowed on ${network}`);
    }
    const pinned = isErc20 ? netSpec.pinnedErc20Contract : netSpec.pinnedContract;
    if (typeof pinned !== "string" || pinned.toLowerCase() !== f.contract.toLowerCase()) {
      return bad(`legacy ${kind} invite does not use the pinned ${isErc20 ? "ERC-20 " : ""}HTLC contract`);
    }
    if (isErc20 && (typeof assetSpec.tokenAddress !== "string" || typeof f.eth_token !== "string" || f.eth_token.toLowerCase() !== assetSpec.tokenAddress.toLowerCase())) {
      return bad(`legacy ERC-20 invite token is not the allowlisted ${asset} token`);
    }
    const quoteText = isErc20 ? f.token_amount : f.eth_amount;
    if (typeof quoteText !== "string") return bad(`legacy ${kind} invite has no ${isErc20 ? "token" : "eth"} amount`);
    const noidMicro = decimalToInt(f.noid_amount, NOID_DECIMALS);
    const quoteUnits = decimalToInt(quoteText, assetSpec.decimals);
    if (noidMicro < netSpec.minNoidMicro || noidMicro > netSpec.maxNoidMicro) {
      return bad(`legacy ${kind} invite noid amount out of bounds`);
    }
    if (quoteUnits < assetSpec.minQuoteUnits || quoteUnits > assetSpec.maxQuoteUnits) {
      return bad(`legacy ${kind} invite ${isErc20 ? "token" : "eth"} amount out of bounds`);
    }
    const noidCheck = validateNoidAddress(f.bob_noid);
    if (!noidCheck.ok) return bad(noidCheck.why);
    const quoteCheck = validateQuoteAddress(chain, network, asset, f.bob_eth, opts);
    if (!quoteCheck.ok) return bad(quoteCheck.why);

    const priceNum = quoteUnits * PRICE_SCALE_MICRO;
    return {
      ok: true,
      order: {
        id: ev.id,
        pubkey: ev.pubkey,
        d: tags.d,
        created_at: ev.created_at,
        expiration: timing.exp,
        pow_bits: timing.powBits,
        side: "buy-noid",
        chain,
        network,
        asset,
        asset_decimals: assetSpec.decimals,
        status: "open",
        contract_version: cv,
        noid_micro: noidMicro,
        quote_units: quoteUnits,
        min_noid_micro: null,
        maker_noid: f.bob_noid,
        maker_quote_addr: f.bob_eth,
        btc_pubkey: null,
        btc_address: null,
        invite: inviteCode,
        note: noteCheck.note,
        priceQuoteUnitsPerNoidScaled: priceNum / noidMicro,
        priceRemainder: priceNum % noidMicro,
        legacy: true,
        tag: LEGACY_BOARD_TAG,
      },
    };
  }

  const solDec = solInv.decodeSolInvite(inviteCode, opts.pinnedPrograms ? { pinnedPrograms: opts.pinnedPrograms } : undefined);
  if (solDec.ok) {
    const inv = solDec.invite;
    const specRes = resolveOrderSpec("sol", inv.network, inv.asset, opts);
    if (!specRes.ok) return bad(specRes.why);
    const noidMicro = BigInt(inv.noid_micronoid);
    const quoteUnits = BigInt(inv.sol_amount_units);
    const priceNum = quoteUnits * PRICE_SCALE_MICRO;
    return {
      ok: true,
      order: {
        id: ev.id,
        pubkey: ev.pubkey,
        d: tags.d,
        created_at: ev.created_at,
        expiration: timing.exp,
        pow_bits: timing.powBits,
        side: "buy-noid",
        chain: "sol",
        network: inv.network,
        asset: inv.asset,
        asset_decimals: solDec.fields.decimals,
        status: "open",
        contract_version: inv.contract_version,
        noid_micro: noidMicro,
        quote_units: quoteUnits,
        min_noid_micro: null,
        maker_noid: inv.bob_noid,
        maker_quote_addr: inv.bob_sol,
        btc_pubkey: null,
        btc_address: null,
        invite: inviteCode,
        note: noteCheck.note,
        priceQuoteUnitsPerNoidScaled: priceNum / noidMicro,
        priceRemainder: priceNum % noidMicro,
        legacy: true,
        tag: LEGACY_BOARD_TAG,
      },
    };
  }

  const btcDec = btcInv.decodeBtcInvite(inviteCode);
  if (btcDec.ok) {
    const inv = btcDec.invite;
    const specRes = resolveOrderSpec("btc", inv.network, "BTC", opts);
    if (!specRes.ok) return bad(specRes.why);
    const noidMicro = BigInt(inv.noid_micronoid);
    const quoteUnits = BigInt(inv.btc_sats);
    const priceNum = quoteUnits * PRICE_SCALE_MICRO;
    return {
      ok: true,
      order: {
        id: ev.id,
        pubkey: ev.pubkey,
        d: tags.d,
        created_at: ev.created_at,
        expiration: timing.exp,
        pow_bits: timing.powBits,
        side: "buy-noid",
        chain: "btc",
        network: inv.network,
        asset: "BTC",
        asset_decimals: 8,
        status: "open",
        contract_version: inv.contract_version,
        noid_micro: noidMicro,
        quote_units: quoteUnits,
        min_noid_micro: null,
        maker_noid: inv.bob_noid,
        maker_quote_addr: inv.bob_btc_pubkey,
        btc_pubkey: inv.bob_btc_pubkey,
        btc_address: null,
        invite: inviteCode,
        note: noteCheck.note,
        priceQuoteUnitsPerNoidScaled: priceNum / noidMicro,
        priceRemainder: priceNum % noidMicro,
        legacy: true,
        tag: LEGACY_BOARD_TAG,
      },
    };
  }

  return bad("legacy invite failed v1 ETH, v3 Solana, and v4 Bitcoin decoders");
}

/**
 * Fail-closed verifier and parser for companion handover capability notes
 * (`kind: 32872`, `t = "no1d-swap-handover-v1"`). Never throws on untrusted input.
 *
 * @param {object} ev
 * @param {{ now?: number|(()=>number), nowSec?: number, minPowBits?: number, clockSkewS?: number }} [opts]
 * @returns {{ ok: true, cap: object } | { ok: false, reason: string }}
 */
function parseHandoverCapEvent(ev, opts = {}) {
  const bad = (reason) => ({ ok: false, reason });
  const envCheck = checkRawEventEnvelope(ev, { preVerified: opts && opts.preVerified === true });
  if (!envCheck.ok) return bad(envCheck.reason);
  if (ev.kind !== HANDOVER_CAP_KIND) return bad(`unexpected kind ${ev.kind}`);
  if (ev.content !== "") return bad("handover capability event content must be empty");

  const collected = collectStrictTags(ev, HANDOVER_CAP_ALLOWED_TAG_SET);
  if (!collected.ok) return bad(collected.reason);
  const tags = collected.map;

  for (const reqKey of HANDOVER_CAP_REQUIRED_TAGS) {
    if (!(reqKey in tags)) return bad(`missing required tag "${reqKey}"`);
  }
  if (tags.t !== HANDOVER_CAP_TAG) return bad("wrong handover capability topic tag");
  if (typeof tags.d !== "string" || !HEX32_RE.test(tags.d)) return bad("invalid d tag");
  if (!note.isHex64(tags.e)) return bad("invalid e tag");
  if (!isValidXOnlyPubkey(tags.hpub)) return bad("invalid hpub tag");
  if (tags.hv !== HANDOVER_CAP_VERSION) return bad("unsupported handover version");
  if (!HANDOVER_CAP_STATUSES.includes(tags.status)) return bad("invalid status tag");

  let now;
  try {
    now = resolveNow(opts && opts.nowSec !== undefined ? opts.nowSec : opts && opts.now);
  } catch (e) {
    return bad(e.message);
  }
  const clockSkewS =
    opts && typeof opts.clockSkewS === "number" && Number.isSafeInteger(opts.clockSkewS) && opts.clockSkewS >= 0
      ? opts.clockSkewS
      : DEFAULT_CLOCK_SKEW_S;
  const minPowBits =
    opts && typeof opts.minPowBits === "number" && Number.isInteger(opts.minPowBits) && opts.minPowBits >= 0
      ? opts.minPowBits
      : HANDOVER_CAP_POW_BITS;

  const timing = validateEventTimingAndPow(ev, tags.expiration, { now, clockSkewS, minPowBits });
  if (!timing.ok) return bad(timing.reason);

  return {
    ok: true,
    cap: {
      id: ev.id,
      pubkey: ev.pubkey,
      d: tags.d,
      offerId: tags.e,
      hpub: tags.hpub,
      hv: 1,
      status: tags.status,
      created_at: ev.created_at,
      expiration: timing.exp,
      pow_bits: timing.powBits,
      tag: HANDOVER_CAP_TAG,
    },
  };
}

/**
 * Dispatch a raw Nostr board event cleanly between `ORDERBOOK_TAG` (v2 two-sided) and
 * `LEGACY_BOARD_TAG` (v1 Bob offer), returning `{ ok: true, order }` or `{ ok: false, reason }`.
 */
function parseAnyBoardEvent(ev, ctx = {}) {
  if (!ev || typeof ev !== "object" || !Array.isArray(ev.tags)) {
    return { ok: false, reason: "event missing tags" };
  }
  const tTags = ev.tags.filter((t) => Array.isArray(t) && t[0] === "t");
  if (tTags.length !== 1 || tTags[0].length !== 2) {
    return { ok: false, reason: "missing or duplicate board topic tag" };
  }
  const topic = tTags[0][1];
  if (topic === ORDERBOOK_TAG) return parseOrderEvent(ev, ctx);
  if (topic === LEGACY_BOARD_TAG) return parseLegacyOfferEvent(ev, ctx);
  return { ok: false, reason: `unsupported board topic "${String(topic).slice(0, 32)}"` };
}

const DEFAULT_FILTER_LIMIT = 200;

/** Subscription filter for pulling companion handover capability notes (`kind: 32872`). */
function orderbookCapFilter({ now, since, limit = DEFAULT_FILTER_LIMIT } = {}) {
  const ts = resolveNow(now);
  const floor = Number.isSafeInteger(since) ? since : ts - MAX_EXPIRY_S - DEFAULT_CLOCK_SKEW_S;
  const lim = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_FILTER_LIMIT;
  return { kinds: [HANDOVER_CAP_KIND], "#t": [HANDOVER_CAP_TAG], since: floor, limit: lim };
}

/** Subscription filters for pulling orderbook + legacy + deletion (+ optional handover capability) events from relays. */
function orderbookFilters({ now, includeLegacy = true, includeDeletions = true, includeHandoverCaps = false, since, limit = DEFAULT_FILTER_LIMIT } = {}) {
  const ts = resolveNow(now);
  const floor = Number.isSafeInteger(since) ? since : ts - MAX_EXPIRY_S - DEFAULT_CLOCK_SKEW_S;
  const lim = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_FILTER_LIMIT;
  const topics = includeLegacy ? [ORDERBOOK_TAG, LEGACY_BOARD_TAG] : [ORDERBOOK_TAG];
  const filters = [{ kinds: [ORDERBOOK_KIND], "#t": topics, since: floor, limit: lim }];
  if (includeDeletions) {
    filters.push({ kinds: [DELETE_KIND], "#k": [String(ORDERBOOK_KIND)], since: floor, limit: lim });
  }
  if (includeHandoverCaps) {
    filters.push(orderbookCapFilter({ now: ts, since: floor, limit: lim }));
  }
  return filters;
}

// ------------------------------------------------------------------ Two-Sided Orderbook Aggregator

const A_COORDINATE_RE = /^32871:([0-9a-f]{64}):([0-9a-f]{32})$/;

function parseDeleteEvent(ev, { now, clockSkewS, preVerified = false }) {
  const envCheck = checkRawEventEnvelope(ev, { preVerified: preVerified === true });
  if (!envCheck.ok) return { ok: false, reason: envCheck.reason };
  if (ev.kind !== DELETE_KIND) return { ok: false, reason: `unexpected kind ${ev.kind}` };
  if (!(Number.isSafeInteger(ev.created_at) && ev.created_at > 0)) {
    return { ok: false, reason: "deletion created_at must be positive" };
  }
  if (ev.created_at > now + clockSkewS) {
    return { ok: false, reason: "deletion created_at is in the future" };
  }
  // Reject deletions already past the maximum lifetime window (any order with created_at <= del.created_at is expired).
  if (ev.created_at + MAX_EXPIRY_S + clockSkewS <= now) {
    return { ok: false, reason: "deletion event is expired" };
  }

  const wantKind = String(ORDERBOOK_KIND);
  let hasKindTag = false;
  let refTagCount = 0;
  const eIds = [];
  const seenE = new Set();
  const aCoords = [];
  const seenA = new Set();

  for (const t of ev.tags) {
    if (!Array.isArray(t) || t.length < 2) continue;
    if (t[0] === "k" && t.length === 2 && t[1] === wantKind) {
      hasKindTag = true;
    } else if (t[0] === "e") {
      refTagCount++;
      if (refTagCount > MAX_DELETE_REFS_PER_EVENT) {
        return { ok: false, reason: `deletion exceeds maximum ${MAX_DELETE_REFS_PER_EVENT} e/a tag references` };
      }
      if (t.length >= 2 && note.isHex64(t[1]) && !seenE.has(t[1])) {
        seenE.add(t[1]);
        eIds.push(t[1]);
      }
    } else if (t[0] === "a") {
      refTagCount++;
      if (refTagCount > MAX_DELETE_REFS_PER_EVENT) {
        return { ok: false, reason: `deletion exceeds maximum ${MAX_DELETE_REFS_PER_EVENT} e/a tag references` };
      }
      if (typeof t[1] === "string") {
        const m = A_COORDINATE_RE.exec(t[1]);
        // Only honor `a` deletions authored by the exact owner pubkey.
        if (m && m[1] === ev.pubkey && !seenA.has(t[1])) {
          seenA.add(t[1]);
          aCoords.push({ pubkey: m[1], d: m[2] });
        }
      }
    }
  }
  if (!hasKindTag) {
    return { ok: false, reason: `deletion missing required ["k", "${wantKind}"] tag` };
  }
  if (eIds.length === 0 && aCoords.length === 0) {
    return { ok: false, reason: "deletion references no valid owned e or a tags" };
  }
  return { ok: true, deletion: { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, eIds, aCoords } };
}

function isNewerAddressable(candidate, current) {
  if (!current) return true;
  if (candidate.created_at > current.created_at) return true;
  if (candidate.created_at < current.created_at) return false;
  // NIP-01/NIP-33 tie-break: lexicographically smallest event id wins.
  return candidate.id < current.id;
}

/**
 * Create a stateful two-sided orderbook aggregator ingesting raw Nostr `kind: 32871`
 * (v2 orderbook + v1 legacy) and `kind: 5` (NIP-09 deletion) events with bounded memory.
 */
function createOrderbook(opts = {}) {
  const clockFn = typeof opts.now === "function" ? opts.now : () => (typeof opts.now === "number" ? opts.now : Math.floor(Date.now() / 1000));
  const clockSkewS =
    typeof opts.clockSkewS === "number" && Number.isSafeInteger(opts.clockSkewS) && opts.clockSkewS >= 0
      ? opts.clockSkewS
      : DEFAULT_CLOCK_SKEW_S;
  const maxOpenPerPubkey =
    typeof opts.maxOpenPerPubkey === "number" && Number.isInteger(opts.maxOpenPerPubkey) && opts.maxOpenPerPubkey > 0
      ? opts.maxOpenPerPubkey
      : DEFAULT_MAX_OPEN_PER_PUBKEY;
  const maxSlots =
    typeof opts.maxSlots === "number" && Number.isInteger(opts.maxSlots) && opts.maxSlots > 0
      ? opts.maxSlots
      : DEFAULT_MAX_SLOTS;
  const maxSlotsPerPubkey =
    typeof opts.maxSlotsPerPubkey === "number" && Number.isInteger(opts.maxSlotsPerPubkey) && opts.maxSlotsPerPubkey > 0
      ? opts.maxSlotsPerPubkey
      : Math.max(DEFAULT_MAX_SLOTS_PER_PUBKEY, maxOpenPerPubkey);
  const maxDeletions =
    typeof opts.maxDeletions === "number" && Number.isInteger(opts.maxDeletions) && opts.maxDeletions > 0
      ? opts.maxDeletions
      : DEFAULT_MAX_DELETIONS;
  const maxHandoverCaps =
    typeof opts.maxHandoverCaps === "number" && Number.isInteger(opts.maxHandoverCaps) && opts.maxHandoverCaps > 0
      ? opts.maxHandoverCaps
      : HANDOVER_CAP_MAX_MAP;
  const maxCapsPerPubkey =
    typeof opts.maxCapsPerPubkey === "number" && Number.isInteger(opts.maxCapsPerPubkey) && opts.maxCapsPerPubkey > 0
      ? opts.maxCapsPerPubkey
      : Math.min(maxHandoverCaps, Math.max(maxSlotsPerPubkey * 2, 48));
  // [v0.8.0 P1-5] kind 32872 notes PROCESSED per pubkey per minute (signature and PoW checks are paid before the storage caps above
  // apply, and a pubkey can replace its own note without limit): over budget, a note is dropped unparsed.
  const maxCapNotesPerPubkeyPerMin =
    typeof opts.maxCapNotesPerPubkeyPerMin === "number" && Number.isInteger(opts.maxCapNotesPerPubkeyPerMin) && opts.maxCapNotesPerPubkeyPerMin > 0
      ? opts.maxCapNotesPerPubkeyPerMin
      : // a relay backfill of one maker's stored notes (up to maxCapsPerPubkey, from two relays) is never dropped
        Math.max(DEFAULT_CAP_NOTES_PER_PUBKEY_PER_MIN, 2 * maxCapsPerPubkey);
  const capNoteBudget = new Map(); // pubkey -> { start, count }, at most CAP_NOTE_BUDGET_KEYS entries
  const capNoteAllowed = (pubkey, now) => {
    if (typeof pubkey !== "string" || !/^[0-9a-f]{64}$/.test(pubkey)) return true; // the parser refuses it anyway
    let b = capNoteBudget.get(pubkey);
    if (!b || now - b.start >= 60) {
      if (!b && capNoteBudget.size >= CAP_NOTE_BUDGET_KEYS) {
        for (const [k, v] of capNoteBudget) if (now - v.start >= 60) capNoteBudget.delete(k);
        if (capNoteBudget.size >= CAP_NOTE_BUDGET_KEYS) capNoteBudget.delete(capNoteBudget.keys().next().value);
      }
      b = { start: now, count: 0 };
      capNoteBudget.delete(pubkey);
      capNoteBudget.set(pubkey, b);
    }
    b.count += 1;
    return b.count <= maxCapNotesPerPubkeyPerMin;
  };
  const capMinPowBits =
    typeof opts.capMinPowBits === "number" && Number.isInteger(opts.capMinPowBits) && opts.capMinPowBits >= 0
      ? opts.capMinPowBits
      : typeof opts.minPowBits === "number" && Number.isInteger(opts.minPowBits) && opts.minPowBits >= 0
        ? Math.min(opts.minPowBits, HANDOVER_CAP_POW_BITS)
        : HANDOVER_CAP_POW_BITS;
  const parseCtxBase = {
    clockSkewS,
    ...(opts.minPowBits !== undefined ? { minPowBits: opts.minPowBits } : {}),
    ...(opts.legacyMinPowBits !== undefined ? { legacyMinPowBits: opts.legacyMinPowBits } : {}),
    ...(opts.pinnedPrograms !== undefined ? { pinnedPrograms: opts.pinnedPrograms } : {}),
  };

  // Addressable slots keyed by `${pubkey}:${d}` -> latest parsed Order (open, taken, or closed).
  // Closed/taken tombstones stay in `slots` and are NEVER evicted by NIP-09 deletions so
  // replayed older `open` events can never resurrect a closed or taken offer.
  const slots = new Map();
  // O(1) per-pubkey slot counter synchronized with `slots`.
  const pubkeySlotCounts = new Map();
  // NIP-09 `a` deletions keyed by `${pubkey}:${d}` -> max del.created_at (same pubkey only).
  const aDeletions = new Map();
  // NIP-09 `e` deletions keyed by `${pubkey}:${eventId}` -> max del.created_at (same pubkey only).
  const eDeletions = new Map();
  // Companion handover capability notes keyed by `${pubkey}:${d}:${offerId}` -> latest parsed cap.
  const handoverCaps = new Map();
  const pubkeyCapCounts = new Map();

  // The signed event each slot's order was parsed from (a frozen copy), kept apart from the orders so that no snapshot or view ever carries it: the in-app
  // taker binds its terms to the very event it signs its take against (getOrderEvent).
  const rawEvents = new Map();

  function setSlot(slotKey, order, ev) {
    if (!slots.has(slotKey)) {
      pubkeySlotCounts.set(order.pubkey, (pubkeySlotCounts.get(order.pubkey) || 0) + 1);
    }
    slots.set(slotKey, order);
    if (ev && typeof ev === "object" && ev.id === order.id) rawEvents.set(slotKey, frozenEventCopy(ev));
    else rawEvents.delete(slotKey);
  }

  function deleteSlot(slotKey) {
    const existing = slots.get(slotKey);
    if (!existing) return false;
    slots.delete(slotKey);
    rawEvents.delete(slotKey);
    const n = (pubkeySlotCounts.get(existing.pubkey) || 1) - 1;
    if (n <= 0) pubkeySlotCounts.delete(existing.pubkey);
    else pubkeySlotCounts.set(existing.pubkey, n);
    return true;
  }

  function setCap(capKey, cap) {
    if (!handoverCaps.has(capKey)) {
      pubkeyCapCounts.set(cap.pubkey, (pubkeyCapCounts.get(cap.pubkey) || 0) + 1);
    }
    handoverCaps.set(capKey, cap);
  }

  function deleteCap(capKey) {
    const existing = handoverCaps.get(capKey);
    if (!existing) return false;
    handoverCaps.delete(capKey);
    const n = (pubkeyCapCounts.get(existing.pubkey) || 1) - 1;
    if (n <= 0) pubkeyCapCounts.delete(existing.pubkey);
    else pubkeyCapCounts.set(existing.pubkey, n);
    return true;
  }

  function handoverForOrder(order, now) {
    if (!order || order.status !== "open") return null;
    const cap = handoverCaps.get(`${order.pubkey}:${order.d}:${order.id}`);
    if (!cap || cap.status !== "open" || cap.expiration <= now) return null;
    return { v: cap.hv, pub: cap.hpub };
  }

  function isCapBoundToLiveOrder(cap, now) {
    if (!cap) return false;
    const order = slots.get(`${cap.pubkey}:${cap.d}`);
    return Boolean(
      order &&
      order.id === cap.offerId &&
      order.status === "open" &&
      order.expiration > now &&
      !isOrderDeleted(order)
    );
  }

  function evictOldestOrphanCap(now, restrictPubkey = null) {
    for (const [k, existingCap] of handoverCaps.entries()) {
      if (restrictPubkey !== null && existingCap.pubkey !== restrictPubkey) continue;
      if (!isCapBoundToLiveOrder(existingCap, now)) {
        deleteCap(k);
        return true;
      }
    }
    return false;
  }

  function isOrderDeleted(order) {
    // Closed tombstones are immune to NIP-09 deletion suppressing older open notes.
    if (order.status === "closed") return false;
    const slotKey = `${order.pubkey}:${order.d}`;
    const aDel = aDeletions.get(slotKey);
    if (aDel !== undefined && aDel >= order.created_at) return true;
    const eDel = eDeletions.get(`${order.pubkey}:${order.id}`);
    if (eDel !== undefined && eDel >= order.created_at) return true;
    return false;
  }

  function prune(nowArg) {
    const now = resolveNow(nowArg, clockFn);
    let pruned = 0;
    for (const [key, order] of slots.entries()) {
      // Closed AND taken tombstones remain until every older open note (created_at <= tombstone.created_at)
      // is mathematically guaranteed to be expired (> created_at + MAX_EXPIRY_S + clockSkewS).
      if (order.status === "closed" || order.status === "taken") {
        if (order.created_at + MAX_EXPIRY_S + clockSkewS <= now && order.expiration <= now) {
          deleteSlot(key);
          pruned++;
        }
        continue;
      }
      if (order.expiration <= now) {
        deleteSlot(key);
        pruned++;
      }
    }
    // Prune NIP-09 deletions whose suppression window has completely expired (any target with
    // created_at <= delCreatedAt is guaranteed expired by `now`).
    for (const [key, delCreatedAt] of aDeletions.entries()) {
      if (delCreatedAt + MAX_EXPIRY_S + clockSkewS <= now) {
        aDeletions.delete(key);
        pruned++;
      }
    }
    for (const [key, delCreatedAt] of eDeletions.entries()) {
      if (delCreatedAt + MAX_EXPIRY_S + clockSkewS <= now) {
        eDeletions.delete(key);
        pruned++;
      }
    }
    for (const [key, cap] of handoverCaps.entries()) {
      if (cap.status === "closed") {
        if (cap.created_at + MAX_EXPIRY_S + clockSkewS <= now && cap.expiration <= now) {
          deleteCap(key);
          pruned++;
        }
        continue;
      }
      if (cap.expiration <= now) {
        deleteCap(key);
        pruned++;
      }
    }
    return pruned;
  }

  function ingest(ev, callOpts = {}) {
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      return { ok: false, reason: "event is not an object" };
    }
    const now = resolveNow(callOpts.now, clockFn);
    const preVerified = callOpts.preVerified === true;

    if (ev.kind === DELETE_KIND) {
      const parsedDel = parseDeleteEvent(ev, { now, clockSkewS, preVerified });
      if (!parsedDel.ok) return { ok: false, reason: parsedDel.reason };
      const del = parsedDel.deletion;

      const countNewDeletionKeys = () => {
        let added = 0;
        for (const { pubkey, d } of del.aCoords) {
          if (!aDeletions.has(`${pubkey}:${d}`)) added++;
        }
        for (const targetId of del.eIds) {
          if (!eDeletions.has(`${del.pubkey}:${targetId}`)) added++;
        }
        return added;
      };

      let added = countNewDeletionKeys();
      if (added > 0 && aDeletions.size + eDeletions.size + added > maxDeletions) {
        prune(now);
        added = countNewDeletionKeys();
        if (aDeletions.size + eDeletions.size + added > maxDeletions) {
          return { ok: false, reason: "orderbook deletion capacity reached" };
        }
      }

      for (const { pubkey, d } of del.aCoords) {
        const k = `${pubkey}:${d}`;
        const prev = aDeletions.get(k);
        if (prev === undefined || del.created_at > prev) aDeletions.set(k, del.created_at);
      }
      for (const targetId of del.eIds) {
        const k = `${del.pubkey}:${targetId}`;
        const prev = eDeletions.get(k);
        if (prev === undefined || del.created_at > prev) eDeletions.set(k, del.created_at);
      }
      return { ok: true, kind: DELETE_KIND, action: "deleted", id: del.id };
    }

    if (ev.kind === ORDERBOOK_KIND) {
      const parsed = parseAnyBoardEvent(ev, { ...parseCtxBase, now, preVerified });
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      const order = parsed.order;
      const slotKey = `${order.pubkey}:${order.d}`;
      const existing = slots.get(slotKey);

      if (existing) {
        // Replacement of an existing slot (including open -> taken/closed tombstones) never grows memory.
        if (isNewerAddressable(order, existing)) {
          setSlot(slotKey, order, ev);
          return {
            ok: true,
            kind: ORDERBOOK_KIND,
            action: "replaced",
            id: order.id,
            status: order.status,
          };
        }
        return { ok: true, kind: ORDERBOOK_KIND, action: "superseded", id: order.id, status: order.status };
      }

      // Brand-new (pubkey, d) slot: prune expired entries when near capacity, then enforce hard caps fail-closed.
      const pubCount = pubkeySlotCounts.get(order.pubkey) || 0;
      if (slots.size >= maxSlots || pubCount >= maxSlotsPerPubkey) {
        prune(now);
      }
      const postPubCount = pubkeySlotCounts.get(order.pubkey) || 0;
      if (postPubCount >= maxSlotsPerPubkey) {
        return { ok: false, reason: "per-pubkey slot capacity reached" };
      }
      if (slots.size >= maxSlots) {
        return { ok: false, reason: "orderbook slot capacity reached" };
      }
      setSlot(slotKey, order, ev);
      return {
        ok: true,
        kind: ORDERBOOK_KIND,
        action: "inserted",
        id: order.id,
        status: order.status,
      };
    }

    if (ev.kind === HANDOVER_CAP_KIND) {
      if (!capNoteAllowed(ev.pubkey, now)) return { ok: false, reason: "per-pubkey handover note rate exceeded" };
      const parsed = parseHandoverCapEvent(ev, { now, clockSkewS, minPowBits: capMinPowBits, preVerified });
      if (!parsed.ok) return { ok: false, reason: parsed.reason };
      const cap = parsed.cap;
      const capKey = `${cap.pubkey}:${cap.d}:${cap.offerId}`;
      const existing = handoverCaps.get(capKey);

      if (existing) {
        if (isNewerAddressable(cap, existing)) {
          setCap(capKey, cap);
          return {
            ok: true,
            kind: HANDOVER_CAP_KIND,
            action: "replaced",
            id: cap.id,
            status: cap.status,
          };
        }
        return {
          ok: true,
          kind: HANDOVER_CAP_KIND,
          action: "superseded",
          id: cap.id,
          status: cap.status,
        };
      }

      const pubCount = pubkeyCapCounts.get(cap.pubkey) || 0;
      if (handoverCaps.size >= maxHandoverCaps || pubCount >= maxCapsPerPubkey) {
        prune(now);
      }
      const matchesLiveOrder = isCapBoundToLiveOrder(cap, now);
      if (matchesLiveOrder) {
        while ((pubkeyCapCounts.get(cap.pubkey) || 0) >= maxCapsPerPubkey) {
          if (!evictOldestOrphanCap(now, cap.pubkey)) break;
        }
      }
      const postPubCount = pubkeyCapCounts.get(cap.pubkey) || 0;
      if (postPubCount >= maxCapsPerPubkey) {
        return { ok: false, reason: "per-pubkey handover capability capacity reached" };
      }
      if (handoverCaps.size >= maxHandoverCaps && matchesLiveOrder) {
        while (handoverCaps.size >= maxHandoverCaps) {
          if (!evictOldestOrphanCap(now)) break;
        }
      }
      if (handoverCaps.size >= maxHandoverCaps) {
        return { ok: false, reason: "orderbook handover capability capacity reached" };
      }
      setCap(capKey, cap);
      return {
        ok: true,
        kind: HANDOVER_CAP_KIND,
        action: "inserted",
        id: cap.id,
        status: cap.status,
      };
    }

    return { ok: false, reason: `unsupported event kind ${String(ev.kind)}` };
  }

  function ingestMany(events, callOpts = {}) {
    const accepted = [];
    const rejected = [];
    // Process newest created_at first so fresh open offers are never crowded out by older tombstones
    // while newer closed/taken tombstones and NIP-09 deletions still supersede older open notes.
    const ordered = Array.isArray(events)
      ? events.slice().sort((a, b) => (b && typeof b.created_at === "number" ? b.created_at : 0) - (a && typeof a.created_at === "number" ? a.created_at : 0))
      : [];
    for (const ev of ordered) {
      const res = ingest(ev, callOpts);
      if (res.ok) accepted.push(res);
      else rejected.push({ id: ev && typeof ev.id === "string" ? ev.id : "?", reason: res.reason });
    }
    return { accepted, rejected };
  }

  function snapshot(query = {}) {
    const now = resolveNow(query.now, clockFn);
    const { chain, network, asset } = query;
    const warnDeviationBps =
      typeof query.warnDeviationBps === "number" && Number.isInteger(query.warnDeviationBps) && query.warnDeviationBps >= 0
        ? query.warnDeviationBps
        : DEFAULT_WARN_DEVIATION_BPS;
    const staleAfterS =
      typeof query.staleAfterS === "number" && Number.isInteger(query.staleAfterS) && query.staleAfterS > 0
        ? query.staleAfterS
        : null;

    let refPriceScaled = null;
    if (query.refPriceScaled !== undefined && query.refPriceScaled !== null) {
      if (typeof query.refPriceScaled !== "bigint" || query.refPriceScaled <= 0n) {
        failErr(400, "refPriceScaled must be a positive BigInt.", "INVALID_REF_PRICE");
      }
      refPriceScaled = query.refPriceScaled;
    }

    // Step 1: Collect all live, open, non-expired, non-deleted orders grouped by pubkey
    // so the per-pubkey Sybil cap is enforced deterministically independent of relay order.
    const byPubkey = new Map();
    for (const order of slots.values()) {
      if (order.status !== "open") continue;
      if (order.expiration <= now) continue;
      if (isOrderDeleted(order)) continue;
      let list = byPubkey.get(order.pubkey);
      if (!list) {
        list = [];
        byPubkey.set(order.pubkey, list);
      }
      list.push(order);
    }

    const cappedLive = [];
    for (const list of byPubkey.values()) {
      if (list.length > maxOpenPerPubkey) {
        // Deterministic ordering: newest first, tie-broken by lexicographically smallest id.
        list.sort((a, b) => (b.created_at - a.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      const limit = Math.min(list.length, maxOpenPerPubkey);
      for (let i = 0; i < limit; i++) cappedLive.push(list[i]);
    }

    // Step 2: Filter to requested pair (chain / network / asset) and annotate with ref deviation.
    const bids = [];
    const asks = [];
    let staleOrOffMarketCount = 0;
    const warnBpsBig = BigInt(warnDeviationBps);

    for (const order of cappedLive) {
      if (chain !== undefined && order.chain !== chain) continue;
      if (network !== undefined && order.network !== network) continue;
      if (asset !== undefined && order.asset !== asset) continue;

      let deviationBps = null;
      let offMarket = false;
      if (refPriceScaled !== null) {
        const devBig = computeDeviationBpsBig(order.quote_units, order.noid_micro, refPriceScaled);
        const absDevBig = devBig < 0n ? -devBig : devBig;
        deviationBps = clampBigToSafeNumber(devBig);
        offMarket = absDevBig > warnBpsBig;
      }
      const stale = staleAfterS !== null && now - order.created_at > staleAfterS;
      if (offMarket || stale) staleOrOffMarketCount++;

      const entry = {
        ...order,
        handover: handoverForOrder(order, now),
        deviationBps,
        offMarket,
        stale,
      };
      if (order.side === "buy-noid") bids.push(entry);
      else if (order.side === "sell-noid") asks.push(entry);
    }

    // Step 3: Exact BigInt sorting (bids highest price first, asks lowest price first),
    // grouped by (chain, network, asset) on multi-pair queries so raw 18-dec wei is never
    // compared against 6-dec micro-USDC, tie-broken by largest noid_micro, earliest created_at, then id.
    const cmpPair = (a, b) => {
      if (a.chain !== b.chain) return a.chain < b.chain ? -1 : 1;
      if (a.network !== b.network) return a.network < b.network ? -1 : 1;
      if (a.asset !== b.asset) return a.asset < b.asset ? -1 : 1;
      return 0;
    };
    const multiPairQuery = chain === undefined || network === undefined || asset === undefined;
    const tieBreak = (a, b) => {
      if (a.noid_micro !== b.noid_micro) return a.noid_micro > b.noid_micro ? -1 : 1;
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    };

    bids.sort((a, b) => {
      if (multiPairQuery) {
        const g = cmpPair(a, b);
        if (g !== 0) return g;
      }
      const p = compareOrderPrice(b, a); // highest price first
      return p !== 0 ? p : tieBreak(a, b);
    });
    asks.sort((a, b) => {
      if (multiPairQuery) {
        const g = cmpPair(a, b);
        if (g !== 0) return g;
      }
      const p = compareOrderPrice(a, b); // lowest price first
      return p !== 0 ? p : tieBreak(a, b);
    });

    const bestBid = bids.length > 0 ? bids[0] : null;
    const bestAsk = asks.length > 0 ? asks[0] : null;

    let totalBidNoidMicro = 0n;
    for (const b of bids) totalBidNoidMicro += b.noid_micro;
    let totalAskNoidMicro = 0n;
    for (const a of asks) totalAskNoidMicro += a.noid_micro;

    let midPriceScaled = null;
    let spreadBps = null;
    let crossed = false;

    const pairKeys = new Set();
    for (const b of bids) pairKeys.add(`${b.chain}:${b.network}:${b.asset}`);
    for (const a of asks) pairKeys.add(`${a.chain}:${a.network}:${a.asset}`);
    const singlePair = !multiPairQuery || pairKeys.size === 1;

    const comparableTop =
      singlePair &&
      bestBid !== null &&
      bestAsk !== null &&
      bestBid.chain === bestAsk.chain &&
      bestBid.network === bestAsk.network &&
      bestBid.asset === bestAsk.asset;

    if (comparableTop) {
      const bidCross = bestBid.quote_units * bestAsk.noid_micro;
      const askCross = bestAsk.quote_units * bestBid.noid_micro;
      crossed = bidCross >= askCross;

      const sumCross = askCross + bidCross;
      const midNum = sumCross * PRICE_SCALE_MICRO;
      const midDen = 2n * bestAsk.noid_micro * bestBid.noid_micro;
      midPriceScaled = divRoundHalfAway(midNum, midDen);

      const spreadNum = 2n * (askCross - bidCross) * 10_000n;
      spreadBps = clampBigToSafeNumber(divRoundHalfAway(spreadNum, sumCross));
    }

    return {
      chain: chain ?? null,
      network: network ?? null,
      asset: asset ?? null,
      now,
      bids,
      asks,
      bestBid,
      bestAsk,
      midPriceScaled,
      spreadBps,
      crossed,
      totalBidNoidMicro,
      totalAskNoidMicro,
      staleOrOffMarketCount,
      refPriceScaled,
      warnDeviationBps,
    };
  }

  return {
    ingest,
    ingestMany,
    prune,
    snapshot,
    /**
     * The signed event of slot (pubkey, d) when it is still that slot's current, open order with this event id: a copy, or null. Anything older, replaced,
     * taken, closed or deleted gives null, so a take is never bound to an offer the maker has moved on from.
     */
    getOrderEvent: (pubkey, d, eventId) => {
      const key = `${pubkey}:${d}`;
      const order = slots.get(key);
      const ev = rawEvents.get(key);
      if (!order || !ev || order.status !== "open" || order.id !== eventId || ev.id !== eventId) return null;
      return JSON.parse(JSON.stringify(ev));
    },
    /**
     * The current open signed event of slot (pubkey, d), regardless of whether the maker republished it with a newer event_id.
     * Used by /api/orderbook/v2/review ONLY (never /v2/take, which strictly binds to exact event_id + terms_hash).
     */
    getOpenOrderEvent: (pubkey, d) => {
      const key = `${pubkey}:${d}`;
      const order = slots.get(key);
      const ev = rawEvents.get(key);
      if (!order || !ev || order.status !== "open" || order.id !== ev.id) return null;
      return JSON.parse(JSON.stringify(ev));
    },
    getOrder: (pubkey, d, nowArg) => {
      const order = slots.get(`${pubkey}:${d}`) || null;
      if (!order) return null;
      const now = resolveNow(nowArg, clockFn);
      return { ...order, handover: handoverForOrder(order, now) };
    },
    stats: () => ({
      slots: slots.size,
      aDeletions: aDeletions.size,
      eDeletions: eDeletions.size,
      handoverCaps: handoverCaps.size,
      maxOpenPerPubkey,
      maxSlots,
      maxSlotsPerPubkey,
      maxDeletions,
      maxHandoverCaps,
    }),
  };
}

/**
 * Pure one-shot aggregator: ingests `events` into a fresh orderbook and returns its snapshot
 * along with `rejected` diagnostics.
 */
function aggregateOrderbook(events, opts = {}) {
  const book = createOrderbook(opts);
  const { rejected } = book.ingestMany(events, { now: opts.now });
  const snap = book.snapshot(opts);
  return { ...snap, rejected };
}

// ------------------------------------------------------------------ Two-Sided Preview & Digest

/**
 * SHA-256 confirmation digest binding every canonical order field.
 */
function digestOrder(c) {
  const parts = [
    "no1d-orderbook-post-v2",
    c.side,
    c.chain,
    c.network,
    c.asset,
    String(c.contract_version),
    c.noid_micro.toString(),
    c.quote_units.toString(),
    c.min_noid_micro !== null && c.min_noid_micro !== undefined ? c.min_noid_micro.toString() : "",
    c.maker_noid,
    c.maker_quote_addr,
    c.invite || "",
    c.note || "",
    c.mark_taken === true ? "1" : "0",
  ];
  if (c.chain === "btc" || c.btc_pubkey || c.btc_address) {
    parts.push(c.btc_pubkey || "", c.btc_address || "");
  }
  return crypto
    .createHash("sha256")
    .update(parts.join("\n"))
    .digest("hex")
    .slice(0, 32);
}

function issuerWarningFor(chain, asset) {
  if (chain === "sol") return solInv.issuerFreezeWarning(asset);
  if (chain === "bsc" && (asset === "USDT" || asset === "USDC")) {
    return `${asset} on BNB Smart Chain is a Binance-Peg bridged token custodied by Binance (not native Tether/Circle), carrying custodian, bridge, freeze, and depeg risk.`;
  }
  if (EVM_CHAINS_SET.has(chain) && asset === "USDT") {
    return `USDT on ${CHAIN_SPECS[chain].label} is issued by Tether, which retains blacklist/freeze authority over token balances.`;
  }
  if (EVM_CHAINS_SET.has(chain) && asset === "USDC") {
    return `USDC on ${CHAIN_SPECS[chain].label} is issued by Circle, which retains blacklist/freeze authority over token balances.`;
  }
  return null;
}

/**
 * Generate a human-readable preview and SHA-256 confirmation digest for a two-sided order.
 * Throws `OrderbookError` on any invalid or out-of-policy parameter.
 */
function previewOrder(params, opts = {}) {
  const v = validateOrderTerms(params, opts);
  if (!v.ok) failErr(v.status, v.why, v.code);
  const c = v.terms;
  const { netSpec, assetSpec } = v.spec;

  const noidFormatted = formatUnits(c.noid_micro, NOID_DECIMALS);
  const quoteFormatted = formatUnits(c.quote_units, assetSpec.decimals);
  const priceFormatted = formatPricePerNoid(c.quote_units, c.noid_micro, assetSpec.decimals);
  const sideLabel = c.side === "buy-noid" ? "Buy NOID" : "Sell NOID";
  const giveText = c.side === "buy-noid" ? `${quoteFormatted} ${c.asset}` : `${noidFormatted} NOID`;
  const getText = c.side === "buy-noid" ? `${noidFormatted} NOID` : `${quoteFormatted} ${c.asset}`;

  const lines = [
    { k: "Side", v: sideLabel },
    { k: "Network", v: netSpec.label },
    { k: "You give", v: giveText },
    { k: "You get", v: getText },
  ];
  if (c.min_noid_micro !== null) {
    lines.push({ k: "Minimum fill", v: `${formatUnits(c.min_noid_micro, NOID_DECIMALS)} NOID` });
  }
  lines.push(
    { k: "Price", v: `${priceFormatted} ${c.asset} per NOID` },
    { k: "Contract version", v: `v${c.contract_version}` },
    { k: "Your NOID address", v: c.maker_noid },
    { k: `Your ${c.asset} address`, v: c.maker_quote_addr },
  );
  if (c.btc_pubkey) {
    lines.push({ k: "Your BTC pubkey", v: c.btc_pubkey });
  }
  if (c.btc_address) {
    lines.push({ k: "Your BTC address", v: c.btc_address });
  }
  lines.push(
    { k: "Note", v: c.note || "(none)" },
    { k: "Marked taken", v: c.mark_taken ? "automatically when funding is seen" : "manually" },
    { k: "Stays up", v: "24h" },
  );

  const warnings = [];
  const freezeWarn = issuerWarningFor(c.chain, c.asset);
  if (freezeWarn) warnings.push(freezeWarn);

  const digest = digestOrder(c);
  const priceNum = c.quote_units * PRICE_SCALE_MICRO;

  return {
    lines,
    side: c.side,
    chain: c.chain,
    network: c.network,
    asset: c.asset,
    label: netSpec.label,
    contract_version: c.contract_version,
    noid_micro: c.noid_micro.toString(),
    quote_units: c.quote_units.toString(),
    min_noid_micro: c.min_noid_micro !== null ? c.min_noid_micro.toString() : null,
    noid_amount: noidFormatted,
    quote_amount: quoteFormatted,
    price_per_noid: priceFormatted,
    priceQuoteUnitsPerNoidScaled: priceNum / c.noid_micro,
    maker_noid: c.maker_noid,
    maker_quote_addr: c.maker_quote_addr,
    ...(c.btc_pubkey ? { btc_pubkey: c.btc_pubkey } : {}),
    ...(c.btc_address ? { btc_address: c.btc_address } : {}),
    invite: c.invite,
    note: c.note,
    mark_taken: c.mark_taken,
    relays: [...RELAYS],
    expiry_hours: 24,
    warnings,
    digest,
  };
}

// ------------------------------------------------------------------ Sidecar & Publisher

function stateFileOf(dir) {
  return path.join(dir, ORDERBOOK_FILE);
}

/**
 * Read persisted orderbook posting sidecar (`orderbook-post.json`), or `null` if absent/damaged.
 * Never throws; uses `O_NOFOLLOW` + `fstatSync(fd)` to prevent symlink TOCTOU, caps size <= 8192 B,
 * and verifies schema, pubkey consistency, and timestamp invariants.
 */
function readOrderbookState(dir) {
  if (typeof dir !== "string" || !dir || dir.includes("\0")) return null;
  let fd = null;
  try {
    const file = stateFileOf(dir);
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(file, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 8192) return null;
    const raw = fs.readFileSync(fd, "utf8");
    const j = JSON.parse(raw);
    if (
      !isPlainObject(j) ||
      j.v !== 2 ||
      typeof j.d !== "string" ||
      !HEX32_RE.test(j.d) ||
      !note.isHex64(j.secret) ||
      !STATUSES.includes(j.status) ||
      (j.published_status !== null && !STATUSES.includes(j.published_status)) ||
      !SIDES.includes(j.side) ||
      typeof j.chain !== "string" ||
      typeof j.network !== "string" ||
      typeof j.asset !== "string" ||
      !(Number.isSafeInteger(j.created_at) && j.created_at > 0) ||
      !(Number.isSafeInteger(j.expires_at) && j.expires_at > j.created_at) ||
      !(j.last_created_at === 0 || (Number.isSafeInteger(j.last_created_at) && j.last_created_at >= j.created_at))
    ) {
      return null;
    }
    if (note.getPublicKey(j.secret) !== j.pub) return null;
    return j;
  } catch {
    return null;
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

function writeOrderbookState(dir, st) {
  const tmp = path.join(dir, `.${ORDERBOOK_FILE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    fs.writeFileSync(fd, JSON.stringify(st) + "\n", "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, stateFileOf(dir));
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    failErr(500, "The order's state could not be saved. Nothing was posted.", "STATE_WRITE_FAILED");
  }
}

function deleteSummaryLine(st) {
  if (st.delete_accepted > 0) {
    return `The relays were asked to delete the order (${st.delete_accepted} of ${RELAYS.length} took the request). They may keep copies.`;
  }
  if (st.delete_error) {
    return "The request to delete the order was not accepted by any relay. The order is still marked withdrawn.";
  }
  return null;
}

/** Public view of a persisted orderbook sidecar: NEVER exposes the private key. */
function viewOrderbookState(st, now) {
  if (!st) return null;
  return {
    d: st.d,
    pub: st.pub,
    side: st.side,
    chain: st.chain,
    network: st.network,
    asset: st.asset,
    contract_version: st.contract_version,
    noid_micro: st.noid_micro,
    quote_units: st.quote_units,
    min_noid_micro: st.min_noid_micro ?? null,
    maker_noid: st.maker_noid,
    maker_quote_addr: st.maker_quote_addr,
    ...(st.btc_pubkey ? { btc_pubkey: st.btc_pubkey } : {}),
    ...(st.btc_address ? { btc_address: st.btc_address } : {}),
    status: st.status,
    published_status: st.published_status || null,
    accepted: st.accepted || 0,
    total: RELAYS.length,
    posted_at: st.created_at,
    expires_at: st.expires_at,
    expired: st.expires_at <= now,
    mark_taken: st.mark_taken === true,
    error: st.error || null,
    note: st.note || "",
    pending: st.status !== (st.published_status || null),
    withdraw_requested: st.withdraw_requested === true,
    delete_error: st.status === "closed" ? st.delete_error || null : null,
    delete_line: st.status === "closed" ? deleteSummaryLine(st) : null,
  };
}

function digestsEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Stateful publisher for two-sided orderbook orders mirroring `offerpost.js`'s safety discipline:
 *   - Requires exact `confirm === preview.digest` before touching disk or network.
 *   - Writes atomic `0600` sidecar (`orderbook-post.json`) BEFORE publishing.
 *   - Uses a fresh ephemeral Nostr key per order and zeroes the key buffer in `finally`.
 *   - Supports `post`, `setStatus("taken"|"closed", { withdraw })`, `republish`, and `view`.
 */
function createOrderbookPoster({ publish, now, powBits = MIN_POW_BITS, pinnedPrograms, allowReplaceClosed = false } = {}) {
  const nowS = typeof now === "function" ? now : () => Math.floor(Date.now() / 1000);
  const busy = new Set();
  const policyOpts = pinnedPrograms ? { pinnedPrograms } : {};

  async function send(dir, st, ev) {
    let res = null;
    let err = null;
    try {
      res = await publish(ev);
    } catch (e) {
      err = (e && e.message ? String(e.message) : "the relays could not be reached").slice(0, 120);
    }
    const accepted = res && Number.isInteger(res.accepted) ? res.accepted : 0;
    // Closed tombstones are NEVER added to `ids` so NIP-09 deletion never targets the closed tombstone itself.
    const priorIds = (Array.isArray(st.ids) ? st.ids : []).filter((x) => typeof x === "string");
    const ids = (st.status !== "closed" && typeof ev.id === "string" ? [...priorIds, ev.id] : priorIds)
      .filter((x, i, arr) => arr.indexOf(x) === i)
      .slice(-MAX_IDS);
    const next = {
      ...st,
      ids,
      last_created_at: ev.created_at,
      accepted,
      error: accepted > 0 ? null : err || "No relay accepted the order.",
      attempted_at: nowS(),
    };
    if (accepted > 0) next.published_status = st.status;
    writeOrderbookState(dir, next);
    return next;
  }

  async function guard(dir, fn) {
    if (typeof dir !== "string" || !dir || dir.includes("\0")) {
      failErr(400, "dir must be a non-empty path without null bytes.", "INVALID_DIR");
    }
    const resolvedDir = path.resolve(dir);
    if (busy.has(resolvedDir)) {
      failErr(409, "An orderbook step is already running for this directory.", "BUSY");
    }
    busy.add(resolvedDir);
    try {
      return await fn(resolvedDir);
    } finally {
      busy.delete(resolvedDir);
    }
  }

  /**
   * Publish an open two-sided order. Accepts either `{ dir, order: {...}, confirm }`
   * or flat `{ dir, side, chain, network, asset, ..., confirm }`.
   */
  async function post(arg) {
    if (!isPlainObject(arg)) {
      failErr(400, "post requires a plain options object.", "INVALID_PARAMS");
    }
    if (Object.getOwnPropertySymbols(arg).length > 0) {
      failErr(400, "post options must not contain symbol keys.", "UNKNOWN_KEY");
    }
    const ownKeys = Object.getOwnPropertyNames(arg);
    for (const k of ownKeys) {
      if (FORBIDDEN_PROTO_KEY_SET.has(k)) {
        failErr(400, `Forbidden key "${k}".`, "PROTOTYPE_POLLUTION");
      }
    }
    const hasNestedOrder = Object.prototype.hasOwnProperty.call(arg, "order") && arg.order !== undefined;
    if (hasNestedOrder) {
      for (const k of ownKeys) {
        if (k !== "dir" && k !== "confirm" && k !== "order") {
          failErr(400, `Unexpected post option "${k}" when "order" is provided.`, "UNKNOWN_KEY");
        }
      }
    }
    const { dir, confirm, order } = arg;
    return guard(dir, async (resolvedDir) => {
      let orderParams;
      if (hasNestedOrder) {
        orderParams = order;
      } else {
        orderParams = {};
        for (const k of ownKeys) {
          if (k === "dir" || k === "confirm" || k === "order") continue;
          Object.defineProperty(orderParams, k, {
            value: arg[k],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      const prev = previewOrder(orderParams, policyOpts);
      if (!digestsEqual(confirm, prev.digest)) {
        failErr(409, "Nothing was posted: review the preview again and confirm its digest.", "CONFIRM_MISMATCH");
      }
      const ts = nowS();
      const old = readOrderbookState(resolvedDir);
      if (old && old.status === "open" && old.expires_at > ts) {
        failErr(409, "An open order is already active in this folder. Withdraw it first.", "ALREADY_OPEN");
      }
      const canReplaceClosed =
        allowReplaceClosed === true &&
        old &&
        old.status === "closed" &&
        old.published_status === "closed";
      if (old && old.status !== "open" && old.expires_at > ts && !canReplaceClosed) {
        failErr(409, "This folder's order was already taken or withdrawn.", "ALREADY_CLOSED");
      }

      const secret = note.generateSecretKey();
      try {
        const pub = note.getPublicKey(secret);
        const st = {
          v: 2,
          d: newOrderId(),
          secret: secret.toString("hex"),
          pub,
          side: prev.side,
          chain: prev.chain,
          network: prev.network,
          asset: prev.asset,
          contract_version: prev.contract_version,
          noid_micro: prev.noid_micro,
          quote_units: prev.quote_units,
          min_noid_micro: prev.min_noid_micro,
          maker_noid: prev.maker_noid,
          maker_quote_addr: prev.maker_quote_addr,
          btc_pubkey: prev.btc_pubkey || null,
          btc_address: prev.btc_address || null,
          invite: prev.invite,
          note: prev.note,
          mark_taken: prev.mark_taken,
          status: "open",
          published_status: null,
          created_at: ts,
          expires_at: ts + MAX_EXPIRY_S,
          last_created_at: 0,
          ids: [],
          accepted: 0,
          error: null,
        };
        // Persist owner-only key sidecar BEFORE publishing so status updates remain possible on crash.
        writeOrderbookState(resolvedDir, st);
        const ev = await buildOrderEventAsync(
          {
            secret,
            d: st.d,
            side: st.side,
            chain: st.chain,
            network: st.network,
            asset: st.asset,
            contract_version: st.contract_version,
            status: "open",
            noid_micro: st.noid_micro,
            quote_units: st.quote_units,
            min_noid_micro: st.min_noid_micro,
            maker_noid: st.maker_noid,
            maker_quote_addr: st.maker_quote_addr,
            ...(st.btc_pubkey ? { btc_pubkey: st.btc_pubkey } : {}),
            ...(st.btc_address ? { btc_address: st.btc_address } : {}),
            invite: st.invite,
            note: st.note,
            now: ts,
            expiresAt: st.expires_at,
            powBits,
          },
          policyOpts,
        );
        const out = await send(resolvedDir, st, ev);
        return viewOrderbookState(out, nowS());
      } finally {
        secret.fill(0);
      }
    });
  }

  /** Publish a `"taken"` or `"closed"` replacement note (plus optional NIP-09 deletion on withdraw). */
  async function setStatus(arg) {
    if (!isPlainObject(arg)) {
      failErr(400, "setStatus requires a plain options object.", "INVALID_PARAMS");
    }
    if (Object.getOwnPropertySymbols(arg).length > 0) {
      failErr(400, "setStatus options must not contain symbol keys.", "UNKNOWN_KEY");
    }
    for (const k of Object.getOwnPropertyNames(arg)) {
      if (FORBIDDEN_PROTO_KEY_SET.has(k)) failErr(400, `Forbidden key "${k}".`, "PROTOTYPE_POLLUTION");
      if (k !== "dir" && k !== "status" && k !== "withdraw" && k !== "expectedD") {
        failErr(400, `Unexpected setStatus option "${k}".`, "UNKNOWN_KEY");
      }
    }
    const { dir, status, withdraw, expectedD } = arg;
    return guard(dir, async (resolvedDir) => {
      if (status !== "taken" && status !== "closed") {
        failErr(400, "status must be taken or closed.", "INVALID_STATUS");
      }
      const old = readOrderbookState(resolvedDir);
      if (expectedD !== undefined && expectedD !== null) {
        if (typeof expectedD !== "string" || !HEX32_RE.test(expectedD) || !old || old.d !== expectedD) {
          failErr(409, "This order is no longer the active order for this directory.", "ORDER_MISMATCH");
        }
      }
      if (!old) failErr(409, "There is no order in this folder to update.", "NO_ORDER");
      if (old.status === "closed" && status === "taken") {
        failErr(409, "This order is already withdrawn.", "ALREADY_CLOSED");
      }
      const ts = nowS();
      const createdAt = Math.max(ts, (old.last_created_at || old.created_at) + 1);
      const expiresAt = Math.min(Math.max(old.expires_at, createdAt + 600), createdAt + MAX_EXPIRY_S);
      const withdrawRequested = status === "closed" && (withdraw === true || old.withdraw_requested === true);
      const st = { ...old, status, ...(withdrawRequested ? { withdraw_requested: true } : {}) };
      const secret = Buffer.from(old.secret, "hex");
      try {
        const ev = await buildOrderEventAsync(
          {
            secret,
            d: old.d,
            side: old.side,
            chain: old.chain,
            network: old.network,
            asset: old.asset,
            contract_version: old.contract_version,
            status,
            now: createdAt,
            expiresAt,
            powBits,
          },
          policyOpts,
        );
        let out = await send(resolvedDir, st, ev);
        if (status === "closed" && withdraw === true) {
          try {
            const del = buildOrderDeleteEvent({
              secret,
              pub: old.pub,
              d: old.d,
              ids: Array.isArray(old.ids) ? old.ids : [],
              now: Math.max(nowS(), createdAt),
            });
            let res = null;
            let derr = null;
            try {
              res = await publish(del);
            } catch (e) {
              derr = (e && e.message ? String(e.message) : "the relays could not be reached").slice(0, 120);
            }
            const dacc = res && Number.isInteger(res.accepted) ? res.accepted : 0;
            const next = {
              ...out,
              delete_accepted: dacc,
              delete_error: dacc > 0 ? null : derr || "No relay accepted the deletion.",
            };
            writeOrderbookState(resolvedDir, next);
            out = next;
          } catch {
            /* deletion is a courtesy; the closed tombstone stands */
          }
        }
        return viewOrderbookState(out, nowS());
      } finally {
        secret.fill(0);
      }
    });
  }

  /** Re-publish an active open order with the same key and `d` at a newer timestamp. */
  async function republish(arg) {
    if (!isPlainObject(arg)) {
      failErr(400, "republish requires a plain options object.", "INVALID_PARAMS");
    }
    if (Object.getOwnPropertySymbols(arg).length > 0) {
      failErr(400, "republish options must not contain symbol keys.", "UNKNOWN_KEY");
    }
    for (const k of Object.getOwnPropertyNames(arg)) {
      if (FORBIDDEN_PROTO_KEY_SET.has(k)) failErr(400, `Forbidden key "${k}".`, "PROTOTYPE_POLLUTION");
      if (k !== "dir") failErr(400, `Unexpected republish option "${k}".`, "UNKNOWN_KEY");
    }
    const { dir } = arg;
    return guard(dir, async (resolvedDir) => {
      const old = readOrderbookState(resolvedDir);
      if (!old || old.status !== "open") {
        failErr(409, "There is no open order in this folder to republish.", "NO_OPEN_ORDER");
      }
      const ts = nowS();
      if (old.expires_at <= ts) {
        failErr(409, "This order has expired. Post a new one.", "EXPIRED");
      }
      const createdAt = Math.max(ts, (old.last_created_at || old.created_at) + 1);
      if (old.expires_at <= createdAt) {
        failErr(409, "This order has expired. Post a new one.", "EXPIRED");
      }
      const secret = Buffer.from(old.secret, "hex");
      try {
        const ev = await buildOrderEventAsync(
          {
            secret,
            d: old.d,
            side: old.side,
            chain: old.chain,
            network: old.network,
            asset: old.asset,
            contract_version: old.contract_version,
            status: "open",
            noid_micro: old.noid_micro,
            quote_units: old.quote_units,
            min_noid_micro: old.min_noid_micro,
            maker_noid: old.maker_noid,
            maker_quote_addr: old.maker_quote_addr,
            ...(old.btc_pubkey ? { btc_pubkey: old.btc_pubkey } : {}),
            ...(old.btc_address ? { btc_address: old.btc_address } : {}),
            invite: old.invite,
            note: old.note || "",
            now: createdAt,
            expiresAt: Math.min(old.expires_at, createdAt + MAX_EXPIRY_S),
            powBits,
          },
          policyOpts,
        );
        return viewOrderbookState(await send(resolvedDir, old, ev), nowS());
      } finally {
        secret.fill(0);
      }
    });
  }

  return {
    post,
    setStatus,
    republish,
    view: (dir) => viewOrderbookState(readOrderbookState(dir), nowS()),
    state: readOrderbookState,
  };
}

/** Real relay publisher over the fixed wss:// relay list using `lib/board/relay.js`. */
function relayPublisher(deps = {}) {
  return async (ev) => {
    const pool = new RelayPool({
      urls: [...RELAYS],
      fetchInfo: null,
      WebSocket: deps.WebSocket,
      connectTimeoutMs: 8000,
      publishTimeoutMs: 10000,
      maxViolations: 3,
    });
    pool.start();
    try {
      const r = await pool.publish(ev, { timeoutMs: 10000 });
      return { accepted: r.accepted, total: RELAYS.length };
    } finally {
      pool.stop();
    }
  };
}

module.exports = {
  // Constants & policy
  ORDERBOOK_KIND,
  ORDERBOOK_TAG,
  LEGACY_BOARD_TAG,
  HANDOVER_CAP_KIND,
  HANDOVER_CAP_TAG,
  HANDOVER_CAP_VERSION,
  HANDOVER_CAP_POW_BITS,
  HANDOVER_CAP_MAX_MAP,
  DELETE_KIND,
  MIN_POW_BITS,
  LEGACY_MIN_POW_BITS,
  MAX_EXPIRY_S,
  EVENT_MAX_BYTES,
  NOTE_MAX,
  LEGACY_NOTE_MAX,
  NOTE_RAW_MAX,
  DEFAULT_CLOCK_SKEW_S,
  DEFAULT_MAX_OPEN_PER_PUBKEY,
  DEFAULT_MAX_SLOTS,
  DEFAULT_MAX_SLOTS_PER_PUBKEY,
  DEFAULT_MAX_DELETIONS,
  MAX_DELETE_REFS_PER_EVENT,
  DEFAULT_WARN_DEVIATION_BPS,
  NOID_DECIMALS,
  PRICE_SCALE_MICRO,
  MIN_NOID_MICRO,
  ORDERBOOK_FILE,
  RELAYS,
  SIDES,
  STATUSES,
  CHAIN_SPECS,
  BTC_MAINNET_ENABLED: btcInv.BTC_MAINNET_ENABLED,
  UNSAFE_DISPLAY_CHARS_RE,
  OrderbookError,

  // Sanitization, BigInt math & validation
  sanitizeDisplayText,
  cleanOrderNote,
  formatUnits,
  formatPricePerNoid,
  compareOrderPrice,
  computeDeviationBpsBig,
  refPriceFromMarketRef,
  resolveOrderSpec,
  validateNoidAddress,
  validateQuoteAddress,
  validateBtcPubkey,
  validateBtcAddress,
  classifyEthInviteFields,
  crossCheckOrderInvite,
  validateOrderTerms,

  // Event codec
  newOrderId,
  buildOrderEvent,
  buildOrderEventAsync,
  buildHandoverCapEvent,
  buildHandoverCapEventAsync,
  buildOrderDeleteEvent,
  parseOrderEvent,
  parseLegacyOfferEvent,
  parseHandoverCapEvent,
  parseAnyBoardEvent,
  orderbookCapFilter,
  orderbookFilters,

  // Aggregator
  createOrderbook,
  aggregateOrderbook,

  // Preview, digest & publisher
  digestOrder,
  previewOrder,
  readOrderbookState,
  viewOrderbookState,
  createOrderbookPoster,
  relayPublisher,
};
