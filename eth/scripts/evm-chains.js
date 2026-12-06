"use strict";
/*
 * Declarative Multi-EVM chain registry for No1d Swap (eth/scripts/live.js & eth/scripts/deploy-erc20.js).
 * Zero external dependencies beyond `ethers` so desktop/scripts/stage.js requireClosure stays self-contained.
 */
const { ethers } = require("ethers");

const GWEI = 10n ** 9n;
const DEFAULT_SWEEP_GAS_CAP = 300_000n;
const ARBITRUM_SWEEP_GAS_CAP = 2_000_000n;

// System predeploy / precompile addresses for L2 L1-data-fee accounting.
const OP_GAS_PRICE_ORACLE_ADDR = "0x420000000000000000000000000000000000000F";
const ARB_NODE_INTERFACE_ADDR = "0x00000000000000000000000000000000000000C8";

const CIRCLE_USDC_SAFETY_VIEWS = Object.freeze({ paused: true, usdc: true, usdt: false });
const TETHER_USDT_SAFETY_VIEWS = Object.freeze({ paused: true, usdc: false, usdt: true });

const tok = (addr, decimals, safetyViews) =>
  Object.freeze({
    address: ethers.getAddress(addr),
    decimals,
    safetyViews,
  });

const EVM_CHAINS = Object.freeze({
  production: Object.freeze({
    profile: "production",
    chainId: 1n,
    aliasChainIds: Object.freeze([]),
    name: "Ethereum mainnet",
    nativeSymbol: "ETH",
    feeModel: "eip1559",
    isMainnet: true,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 1800n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 1_000_000_000_000_000_000n, // 1 ETH
    maxErc20Units: 2_500_000_000n, // 2,500 USDT/USDC (6 dec)
    erc20Contract: "v1",
    tokens: Object.freeze({
      usdt: tok("0xdAC17F958D2ee523a2206206994597C13D831ec7", 6, TETHER_USDT_SAFETY_VIEWS),
      usdc: tok("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  sepolia: Object.freeze({
    profile: "sepolia",
    chainId: 11155111n,
    aliasChainIds: Object.freeze([]),
    name: "Ethereum Sepolia",
    nativeSymbol: "ETH",
    feeModel: "eip1559",
    isMainnet: false,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 1800n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 10_000_000_000_000_000n, // 0.01 ETH
    maxErc20Units: 25_000_000n, // 25 USDT/USDC (6 dec)
    erc20Contract: "v1",
    tokens: Object.freeze({
      usdt: tok("0x1adE36a1905c705CE492c4889c0509D4F2e64467", 6, null),
      usdc: tok("0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  rehearsal: Object.freeze({
    profile: "rehearsal",
    chainId: 31337n,
    aliasChainIds: Object.freeze([1337n]),
    name: "Local rehearsal",
    nativeSymbol: "ETH",
    feeModel: "eip1559",
    isMainnet: false,
    deS: 60n,
    dOffsetS: 60n,
    mAS: 300n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 10_000_000_000_000_000n, // 0.01 ETH
    maxErc20Units: 25_000_000n, // 25 USDT/USDC (6 dec)
    erc20Contract: "v1",
    tokens: Object.freeze({
      usdt: tok("0x5FbDB2315678afecb367f032d93F642f64180aa3", 6, null),
      usdc: tok("0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512", 6, null),
    }),
  }),
  base: Object.freeze({
    profile: "base",
    chainId: 8453n,
    aliasChainIds: Object.freeze([]),
    name: "Base mainnet",
    nativeSymbol: "ETH",
    feeModel: "op_stack_l1_fee",
    isMainnet: true,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 2100n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 1_000_000_000_000_000_000n, // 1 ETH
    maxErc20Units: 2_500_000_000n, // 2,500 USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  "base-sepolia": Object.freeze({
    profile: "base-sepolia",
    chainId: 84532n,
    aliasChainIds: Object.freeze([]),
    name: "Base Sepolia",
    nativeSymbol: "ETH",
    feeModel: "op_stack_l1_fee",
    isMainnet: false,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 2100n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 10_000_000_000_000_000n, // 0.01 ETH
    maxErc20Units: 25_000_000n, // 25 USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x036CbD53842c5426634e7929541eC2318f3dCF7e", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  optimism: Object.freeze({
    profile: "optimism",
    chainId: 10n,
    aliasChainIds: Object.freeze([]),
    name: "Optimism mainnet",
    nativeSymbol: "ETH",
    feeModel: "op_stack_l1_fee",
    isMainnet: true,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 2100n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 1_000_000_000_000_000_000n, // 1 ETH
    maxErc20Units: 2_500_000_000n, // 2,500 USDT/USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", 6, CIRCLE_USDC_SAFETY_VIEWS),
      usdt: tok("0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", 6, null),
    }),
  }),
  "optimism-sepolia": Object.freeze({
    profile: "optimism-sepolia",
    chainId: 11155420n,
    aliasChainIds: Object.freeze([]),
    name: "Optimism Sepolia",
    nativeSymbol: "ETH",
    feeModel: "op_stack_l1_fee",
    isMainnet: false,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 2100n,
    minConfirmations: 0,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 10_000_000_000_000_000n, // 0.01 ETH
    maxErc20Units: 25_000_000n, // 25 USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x5fd84259d66Cd46123540766Be93DFE6D43130D7", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  arbitrum: Object.freeze({
    profile: "arbitrum",
    chainId: 42161n,
    aliasChainIds: Object.freeze([]),
    name: "Arbitrum One",
    nativeSymbol: "ETH",
    feeModel: "arbitrum_l1_gas",
    isMainnet: true,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 2100n,
    minConfirmations: 0,
    sweepGasCap: ARBITRUM_SWEEP_GAS_CAP,
    erc20SweepGasCap: ARBITRUM_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 1_000_000_000_000_000_000n, // 1 ETH
    maxErc20Units: 2_500_000_000n, // 2,500 USDT/USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0xaf88d065e77c8cC2239327C5EDb3A432268e5831", 6, CIRCLE_USDC_SAFETY_VIEWS),
      usdt: tok("0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", 6, null),
    }),
  }),
  "arbitrum-sepolia": Object.freeze({
    profile: "arbitrum-sepolia",
    chainId: 421614n,
    aliasChainIds: Object.freeze([]),
    name: "Arbitrum Sepolia",
    nativeSymbol: "ETH",
    feeModel: "arbitrum_l1_gas",
    isMainnet: false,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 2100n,
    minConfirmations: 0,
    sweepGasCap: ARBITRUM_SWEEP_GAS_CAP,
    erc20SweepGasCap: ARBITRUM_SWEEP_GAS_CAP,
    defaultTipGwei: 1n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: null,
    defaultErc20Decimals: 6,
    maxNativeWei: 10_000_000_000_000_000n, // 0.01 ETH
    maxErc20Units: 25_000_000n, // 25 USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  polygon: Object.freeze({
    profile: "polygon",
    chainId: 137n,
    aliasChainIds: Object.freeze([]),
    name: "Polygon PoS",
    nativeSymbol: "POL",
    feeModel: "eip1559",
    isMainnet: true,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 900n,
    minConfirmations: 64,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 30n,
    minTipGwei: 30n,
    maxTipGwei: 200n,
    maxFeeCapGwei: 1000n,
    defaultErc20Decimals: 6,
    maxNativeWei: 5_000_000_000_000_000_000_000n, // 5,000 POL
    maxErc20Units: 2_500_000_000n, // 2,500 USDT/USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", 6, CIRCLE_USDC_SAFETY_VIEWS),
      usdt: tok("0xc2132D05D31c914a87C6611C10748AEb04B58e8F", 6, null),
    }),
  }),
  "polygon-amoy": Object.freeze({
    profile: "polygon-amoy",
    chainId: 80002n,
    aliasChainIds: Object.freeze([]),
    name: "Polygon Amoy",
    nativeSymbol: "POL",
    feeModel: "eip1559",
    isMainnet: false,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 900n,
    minConfirmations: 16,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 30n,
    minTipGwei: 30n,
    maxTipGwei: 200n,
    maxFeeCapGwei: 1000n,
    defaultErc20Decimals: 6,
    maxNativeWei: 50_000_000_000_000_000_000n, // 50 POL
    maxErc20Units: 25_000_000n, // 25 USDC (6 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdc: tok("0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582", 6, CIRCLE_USDC_SAFETY_VIEWS),
    }),
  }),
  bsc: Object.freeze({
    profile: "bsc",
    chainId: 56n,
    aliasChainIds: Object.freeze([]),
    name: "BNB Smart Chain",
    nativeSymbol: "BNB",
    feeModel: "legacy_gas_price",
    isMainnet: true,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 900n,
    minConfirmations: 30,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 0n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: 50n,
    defaultErc20Decimals: 18,
    maxNativeWei: 5_000_000_000_000_000_000n, // 5 BNB
    maxErc20Units: 2_500_000_000_000_000_000_000n, // 2,500 USDT/USDC (18 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({
      usdt: tok("0x55d398326f99059fF775485246999027B3197955", 18, null),
      usdc: tok("0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18, null),
    }),
  }),
  "bsc-testnet": Object.freeze({
    profile: "bsc-testnet",
    chainId: 97n,
    aliasChainIds: Object.freeze([]),
    name: "BSC Testnet",
    nativeSymbol: "BNB",
    feeModel: "legacy_gas_price",
    isMainnet: false,
    deS: 120n,
    dOffsetS: 120n,
    mAS: 900n,
    minConfirmations: 15,
    sweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    erc20SweepGasCap: DEFAULT_SWEEP_GAS_CAP,
    defaultTipGwei: 0n,
    minTipGwei: 0n,
    maxTipGwei: null,
    maxFeeCapGwei: 50n,
    defaultErc20Decimals: 18,
    maxNativeWei: 50_000_000_000_000_000n, // 0.05 BNB
    maxErc20Units: 25_000_000_000_000_000_000n, // 25 USDT/USDC (18 dec)
    erc20Contract: "v2",
    tokens: Object.freeze({}),
  }),
});

const CHAINS_BY_ID = new Map();
const MAINNET_CHAIN_IDS = new Set();
const TESTNET_CHAIN_IDS = new Set([17000n]); // Holesky preserved for backward compatibility
const ALLOWED_ERC20_TOKENS = {};

for (const chain of Object.values(EVM_CHAINS)) {
  const ids = [chain.chainId, ...chain.aliasChainIds];
  for (const cid of ids) {
    CHAINS_BY_ID.set(cid, chain);
    if (chain.isMainnet) MAINNET_CHAIN_IDS.add(cid);
    else TESTNET_CHAIN_IDS.add(cid);
    const tokenEntries = Object.entries(chain.tokens);
    if (tokenEntries.length > 0) {
      const map = {};
      for (const [sym, info] of tokenEntries) map[sym] = info.address;
      ALLOWED_ERC20_TOKENS[cid.toString()] = Object.freeze(map);
    }
  }
}
Object.freeze(ALLOWED_ERC20_TOKENS);

function toBigIntChainId(chainId) {
  if (chainId === null || chainId === undefined || chainId === "") return null;
  if (typeof chainId === "bigint") return chainId;
  if (typeof chainId === "number" && Number.isSafeInteger(chainId) && chainId >= 0) return BigInt(chainId);
  if (typeof chainId === "string" && /^\d+$/.test(chainId)) return BigInt(chainId);
  return null;
}

function chainById(chainId) {
  const cid = toBigIntChainId(chainId);
  if (cid === null) return null;
  return CHAINS_BY_ID.get(cid) || null;
}

function chainByProfile(profile) {
  if (typeof profile !== "string" || !Object.prototype.hasOwnProperty.call(EVM_CHAINS, profile)) return null;
  return EVM_CHAINS[profile];
}

function isMainnetChain(chainId) {
  const cid = toBigIntChainId(chainId);
  return cid !== null && MAINNET_CHAIN_IDS.has(cid);
}

function isMainnetProfile(profile) {
  const c = chainByProfile(profile);
  return c !== null && c.isMainnet === true;
}

function erc20DecimalsFor(chainId, asset = null) {
  const c = chainById(chainId);
  if (!c) return 6;
  if (asset !== null && asset !== undefined) {
    const sym = String(asset).toLowerCase();
    if (c.tokens && Object.prototype.hasOwnProperty.call(c.tokens, sym)) {
      return c.tokens[sym].decimals;
    }
  }
  return c.defaultErc20Decimals;
}

function safetyViewsFor(chainId, asset) {
  if (chainId === null || chainId === undefined || !asset) return null;
  const c = chainById(chainId);
  if (!c || !c.tokens) return null;
  const sym = String(asset).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(c.tokens, sym)) return null;
  return c.tokens[sym].safetyViews ? { ...c.tokens[sym].safetyViews } : null;
}

function sweepGasCapFor(chainId) {
  const c = chainById(chainId);
  return c ? c.sweepGasCap : DEFAULT_SWEEP_GAS_CAP;
}

function erc20SweepGasCapFor(chainId) {
  const c = chainById(chainId);
  return c ? c.erc20SweepGasCap : DEFAULT_SWEEP_GAS_CAP;
}

function defaultTipWeiFor(chainId) {
  const c = chainById(chainId);
  return c ? c.defaultTipGwei * GWEI : GWEI;
}

function nativeSymbolFor(chainId) {
  const c = chainById(chainId);
  return c ? c.nativeSymbol : "ETH";
}

function usesErc20V2(chainId) {
  const c = chainById(chainId);
  return c !== null && c.erc20Contract === "v2";
}

module.exports = {
  EVM_CHAINS,
  CHAINS_BY_ID,
  MAINNET_CHAIN_IDS,
  TESTNET_CHAIN_IDS,
  ALLOWED_ERC20_TOKENS,
  OP_GAS_PRICE_ORACLE_ADDR,
  ARB_NODE_INTERFACE_ADDR,
  DEFAULT_SWEEP_GAS_CAP,
  ARBITRUM_SWEEP_GAS_CAP,
  CIRCLE_USDC_SAFETY_VIEWS,
  TETHER_USDT_SAFETY_VIEWS,
  chainById,
  chainByProfile,
  isMainnetChain,
  isMainnetProfile,
  erc20DecimalsFor,
  safetyViewsFor,
  sweepGasCapFor,
  erc20SweepGasCapFor,
  defaultTipWeiFor,
  nativeSymbolFor,
  usesErc20V2,
};
