"use strict";
/*
 * Multi-EVM foundation tests for eth/scripts/evm-chains.js, eth/scripts/live.js, and eth/scripts/deploy-erc20.js:
 *   - EVM_CHAINS declarative registry invariants & token allowlists (13 profiles + 1337 alias)
 *   - OP Stack (Base / Optimism) GasPriceOracle.getL1Fee(bytes) 2x-padded reserve & sweep math
 *   - Arbitrum Nitro secret-free NodeInterface.gasEstimateL1Component() L1 gas addition + 2M sweep cap
 *   - BSC Type-0 legacy gasPrice (no baseFeePerGas), 18-dec USDT/USDC formatting & caps
 *   - Polygon 30 gwei default tip & fee/tip caps + POL native asset
 *   - Cross-chain & mainnet safety refusals
 *   - deploy-erc20.js HTLCPoseidonERC20V2 multi-chain deployment support
 */
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const live = require("../scripts/live.js");
const evmChains = require("../scripts/evm-chains.js");
const deployTool = require("../scripts/deploy-erc20.js");

const PINNED_V2_HASH = "0xf510d2a368c730339fa7cf5e023bcf2429d5732793f043e03025780bb7043ff3";
const PINNED_ERC20_HASH = "0xb9237752a1eaca85e0d07a24d9861a63522b74aceb0211268123de1f840dd624";
const PINNED_ERC20_V2_HASH = "0x3d9a5ca21933ca24ec323a6b46f5b6c5c061aa29d5addd3f518ae53326a36fb3";

const GWEI = 10n ** 9n;
const OP_ORACLE_IFACE = new ethers.Interface(["function getL1Fee(bytes memory _data) view returns (uint256)"]);
const ARB_NODE_IFACE = new ethers.Interface([
  "function gasEstimateL1Component(address to, bool contractCreation, bytes calldata data) view returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
]);

const rand32 = () => "0x" + crypto.randomBytes(32).toString("hex");
const encodeUint256 = (v) => ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [BigInt(v)]);

/**
 * Wrap a Hardhat provider to simulate another EVM chain ID, custom system predeploys
 * (OP Stack GasPriceOracle, Arbitrum NodeInterface), legacy BSC gasPrice (baseFeePerGas = null),
 * custom sweep gas estimates, and RPC traffic recording (to prove real secrets never leak).
 */
function makeChainProxy(baseProvider, opts = {}) {
  const {
    chainId,
    opL1FeeWei = null, // bigint or (unsignedRlpHex) => bigint
    arbL1Gas = null, // bigint or (to, data) => { gasEstimateForL1, baseFee, l1BaseFeeEstimate }
    legacyGasPrice = null, // bigint (sets baseFeePerGas = null on latest block + answers eth_gasPrice)
    baseFeePerGas = null, // optional bigint override for latestBlock().baseFeePerGas (e.g. L2 0.01 gwei)
    sweepGasEstimate = null, // bigint override for plain transfer eth_estimateGas
    erc20SweepGasEstimate = null,
    overrideCode = {}, // lowercased addr -> bytecode hex
    overrideBalances = {}, // lowercased addr -> bigint
    erc20Balances = {}, // `${tokenLower}:${acctLower}` -> bigint
    recordedCalls = [],
  } = opts;

  const cid = BigInt(chainId);
  const cidHex = "0x" + cid.toString(16);
  const netObj = { chainId: cid, name: "mock-chain" };

  const handleCall = async (tx, blockTag) => {
    const to = tx && tx.to ? String(tx.to).toLowerCase() : "";
    const data = tx && tx.data ? String(tx.data) : "0x";
    recordedCalls.push({ method: "eth_call", to, data });

    if (to === evmChains.OP_GAS_PRICE_ORACLE_ADDR.toLowerCase() && opL1FeeWei !== null) {
      const [rlpHex] = OP_ORACLE_IFACE.decodeFunctionData("getL1Fee", data);
      const fee = typeof opL1FeeWei === "function" ? opL1FeeWei(rlpHex) : BigInt(opL1FeeWei);
      return OP_ORACLE_IFACE.encodeFunctionResult("getL1Fee", [fee]);
    }
    if (to === evmChains.ARB_NODE_INTERFACE_ADDR.toLowerCase() && arbL1Gas !== null) {
      const [targetTo, contractCreation, innerData] = ARB_NODE_IFACE.decodeFunctionData("gasEstimateL1Component", data);
      const res =
        typeof arbL1Gas === "function"
          ? arbL1Gas(targetTo, contractCreation, innerData)
          : { gasEstimateForL1: BigInt(arbL1Gas), baseFee: 100_000_000n, l1BaseFeeEstimate: 10n * GWEI };
      return ARB_NODE_IFACE.encodeFunctionResult("gasEstimateL1Component", [
        res.gasEstimateForL1,
        res.baseFee,
        res.l1BaseFeeEstimate,
      ]);
    }
    if (data.startsWith("0x70a08231") && data.length >= 74) {
      const [acct] = live.ERC20_IFACE.decodeFunctionData("balanceOf", data);
      const key = `${to}:${acct.toLowerCase()}`;
      if (Object.prototype.hasOwnProperty.call(erc20Balances, key)) {
        return encodeUint256(erc20Balances[key]);
      }
    }
    if (blockTag !== undefined) return baseProvider.call({ ...tx, blockTag });
    return baseProvider.call(tx);
  };

  return new Proxy(baseProvider, {
    get(target, prop, receiver) {
      if (prop === "getNetwork") return async () => netObj;
      if (prop === "call") return (tx) => handleCall(tx, tx && tx.blockTag);
      if (prop === "getCode") {
        return async (addr, blockTag) => {
          const k = String(addr).toLowerCase();
          if (Object.prototype.hasOwnProperty.call(overrideCode, k)) return overrideCode[k];
          return target.getCode(addr, blockTag);
        };
      }
      if (prop === "getBalance") {
        return async (addr, blockTag) => {
          const k = String(addr).toLowerCase();
          if (Object.prototype.hasOwnProperty.call(overrideBalances, k)) return BigInt(overrideBalances[k]);
          return target.getBalance(addr, blockTag);
        };
      }
      if (prop === "getBlock") {
        return async (tag) => {
          const b = await target.getBlock(tag === "finalized" ? "latest" : tag);
          if (!b) return b;
          if (legacyGasPrice !== null || baseFeePerGas !== null) {
            return new Proxy(b, {
              get(bt, bp) {
                if (bp === "baseFeePerGas") return legacyGasPrice !== null ? null : BigInt(baseFeePerGas);
                return Reflect.get(bt, bp);
              },
            });
          }
          return b;
        };
      }
      if (prop === "getFeeData") {
        return async () => {
          if (legacyGasPrice !== null) {
            return { gasPrice: BigInt(legacyGasPrice), maxFeePerGas: null, maxPriorityFeePerGas: null };
          }
          return target.getFeeData();
        };
      }
      if (prop === "send") {
        return async (method, params) => {
          recordedCalls.push({ method, params: JSON.stringify(params || []) });
          if (method === "eth_chainId") return cidHex;
          if (method === "eth_gasPrice" && legacyGasPrice !== null) {
            return "0x" + BigInt(legacyGasPrice).toString(16);
          }
          if (method === "eth_call") {
            return handleCall(params[0], params[1]);
          }
          if (method === "eth_getCode" && params && params[0]) {
            const k = String(params[0]).toLowerCase();
            if (Object.prototype.hasOwnProperty.call(overrideCode, k)) return overrideCode[k];
          }
          if (method === "eth_estimateGas" && params && params[0]) {
            const txObj = params[0];
            if (sweepGasEstimate !== null && (!txObj.data || txObj.data === "0x")) {
              return "0x" + BigInt(sweepGasEstimate).toString(16);
            }
            if (erc20SweepGasEstimate !== null && txObj.data && txObj.data.startsWith("0xa9059cbb")) {
              return "0x" + BigInt(erc20SweepGasEstimate).toString(16);
            }
          }
          return target.send(method, params);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

describe("Multi-EVM foundation (evm-chains.js, live.js, deploy-erc20.js)", function () {
  this.timeout(120000);
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-evm-multi-"));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSwap(obj) {
    const file = path.join(tmpDir, `swap-${crypto.randomBytes(6).toString("hex")}.json`);
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
    return file;
  }

  async function installPinnedHtlc(contractName, address) {
    const art = hre.artifacts.readArtifactSync(contractName);
    await ethers.provider.send("hardhat_setCode", [address, art.deployedBytecode]);
    return ethers.getContractAt(contractName, address);
  }

  describe("1. EVM_CHAINS declarative registry invariants", () => {
    it("defines all 13 chain profiles with exact chainIds, feeModels, native symbols, caps, mAS, minConfirmations, minTipGwei, and decimals", () => {
      const expected = [
        // [profile, chainId, nativeSym, feeModel, isMainnet, sweepCap, defaultTipGwei, defaultTipWei, minTipGwei, decimals, mAS, minConfirmations]
        ["production", 1n, "ETH", "eip1559", true, 300_000n, 1n, 1_000_000_000n, 0n, 6, 1800n, 0],
        ["sepolia", 11155111n, "ETH", "eip1559", false, 300_000n, 1n, 1_000_000_000n, 0n, 6, 1800n, 0],
        ["rehearsal", 31337n, "ETH", "eip1559", false, 300_000n, 1n, 1_000_000_000n, 0n, 6, 300n, 0],
        ["base", 8453n, "ETH", "op_stack_l1_fee", true, 300_000n, 0n, 100_000_000n, 0n, 6, 2100n, 0],
        ["base-sepolia", 84532n, "ETH", "op_stack_l1_fee", false, 300_000n, 0n, 100_000_000n, 0n, 6, 2100n, 0],
        ["optimism", 10n, "ETH", "op_stack_l1_fee", true, 300_000n, 0n, 100_000_000n, 0n, 6, 2100n, 0],
        ["optimism-sepolia", 11155420n, "ETH", "op_stack_l1_fee", false, 300_000n, 0n, 100_000_000n, 0n, 6, 2100n, 0],
        ["arbitrum", 42161n, "ETH", "arbitrum_l1_gas", true, 2_000_000n, 0n, 100_000_000n, 0n, 6, 2100n, 0],
        ["arbitrum-sepolia", 421614n, "ETH", "arbitrum_l1_gas", false, 2_000_000n, 0n, 100_000_000n, 0n, 6, 2100n, 0],
        ["polygon", 137n, "POL", "eip1559", true, 300_000n, 30n, 30_000_000_000n, 30n, 6, 900n, 64],
        ["polygon-amoy", 80002n, "POL", "eip1559", false, 300_000n, 30n, 30_000_000_000n, 30n, 6, 900n, 16],
        ["bsc", 56n, "BNB", "legacy_gas_price", true, 300_000n, 0n, 0n, 0n, 18, 900n, 30],
        ["bsc-testnet", 97n, "BNB", "legacy_gas_price", false, 300_000n, 0n, 0n, 0n, 18, 900n, 15],
      ];

      expect(Object.keys(evmChains.EVM_CHAINS).sort()).to.deep.equal(expected.map((e) => e[0]).sort());

      for (const [prof, cid, sym, model, isMain, sweepCap, tipGwei, tipWei, minTipGwei, dec, mAS, minConf] of expected) {
        const c = evmChains.chainByProfile(prof);
        expect(c, prof).to.not.equal(null);
        expect(c.chainId).to.equal(cid);
        expect(evmChains.chainById(cid)).to.equal(c);
        expect(c.nativeSymbol).to.equal(sym);
        expect(c.feeModel).to.equal(model);
        expect(c.isMainnet).to.equal(isMain);
        expect(c.sweepGasCap).to.equal(sweepCap);
        expect(c.defaultTipGwei).to.equal(tipGwei);
        expect(c.defaultTipWei).to.equal(tipWei);
        expect(evmChains.defaultTipWeiFor(cid)).to.equal(tipWei);
        expect(c.minTipGwei).to.equal(minTipGwei);
        expect(c.defaultErc20Decimals).to.equal(dec);
        expect(c.mAS).to.equal(mAS);
        expect(c.minConfirmations).to.equal(minConf);
        expect(evmChains.isMainnetChain(cid)).to.equal(isMain);
        expect(evmChains.isMainnetProfile(prof)).to.equal(isMain);
        if (isMain) {
          expect(live.ALLOWED_CHAIN_IDS.has(cid), `mainnet ${cid} must never be in ALLOWED_CHAIN_IDS`).to.equal(false);
        } else {
          expect(live.ALLOWED_CHAIN_IDS.has(cid), `testnet ${cid} must be in ALLOWED_CHAIN_IDS`).to.equal(true);
        }
      }

      // Local alias 1337 -> rehearsal
      expect(evmChains.chainById(1337n).profile).to.equal("rehearsal");
      expect(evmChains.EVM_CHAINS.polygon.maxTipGwei).to.equal(200n);
      expect(evmChains.EVM_CHAINS.polygon.maxFeeCapGwei).to.equal(1000n);
      expect(evmChains.EVM_CHAINS.bsc.maxFeeCapGwei).to.equal(50n);
      // MED #9: bsc-testnet maxNativeWei = 0.05 BNB and empty token allowlist
      expect(evmChains.EVM_CHAINS["bsc-testnet"].maxNativeWei).to.equal(50_000_000_000_000_000n);
      expect(live.PROFILE_MAX_ETH_WEI["bsc-testnet"]).to.equal(50_000_000_000_000_000n);
      expect(evmChains.EVM_CHAINS["bsc-testnet"].tokens).to.deep.equal({});
      expect(evmChains.ALLOWED_ERC20_TOKENS["97"]).to.equal(undefined);
      expect(live.allowedErc20Tokens(97n)).to.equal(null);
    });

    it("mirrors HTLCPoseidonERC20V2 allowlist and per-chain safety views & artifact code hashes", () => {
      expect(live.artifactCodeHash("poseidon")).to.equal(PINNED_V2_HASH);
      expect(live.artifactCodeHash("poseidon_erc20")).to.equal(PINNED_ERC20_HASH);
      expect(live.artifactCodeHash("poseidon_erc20", 1n)).to.equal(PINNED_ERC20_HASH);
      expect(live.artifactCodeHash("poseidon_erc20", 11155111n)).to.equal(PINNED_ERC20_HASH);
      expect(live.artifactCodeHash("poseidon_erc20", 31337n)).to.equal(PINNED_ERC20_HASH);
      for (const cid of [8453n, 84532n, 10n, 11155420n, 42161n, 421614n, 137n, 80002n, 56n, 97n]) {
        expect(live.artifactCodeHash("poseidon_erc20", cid), `chain ${cid}`).to.equal(PINNED_ERC20_V2_HASH);
        expect(live.acceptedArtifactCodeHashes("poseidon_erc20", cid)).to.deep.equal([PINNED_ERC20_V2_HASH]);
      }

      // Native Circle USDC requires paused() + isBlacklisted(); bridged L2 USDT / BSC tokens return null
      for (const cid of [1n, 11155111n, 8453n, 84532n, 10n, 11155420n, 42161n, 421614n, 137n, 80002n]) {
        expect(live.requiredErc20SafetyViews(cid, "usdc"), `usdc on ${cid}`).to.deep.equal({
          paused: true,
          usdc: true,
          usdt: false,
        });
      }
      expect(live.requiredErc20SafetyViews(1n, "usdt")).to.deep.equal({ paused: true, usdc: false, usdt: true });
      for (const [cid, sym] of [
        [10n, "usdt"],
        [42161n, "usdt"],
        [137n, "usdt"],
        [56n, "usdt"],
        [56n, "usdc"],
        [31337n, "usdc"],
      ]) {
        expect(live.requiredErc20SafetyViews(cid, sym), `${sym} on ${cid}`).to.equal(null);
      }

      // Cross-chain token refusal: Ethereum USDC rejected on Base, Base USDC rejected on Arbitrum, anything rejected on BSC Testnet
      expect(() => live.assertAllowedErc20Token(8453n, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")).to.throw(/not an allowlisted/);
      expect(() => live.assertAllowedErc20Token(42161n, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")).to.throw(/not an allowlisted/);
      expect(() => live.assertAllowedErc20Token(97n, "0x55d398326f99059fF775485246999027B3197955")).to.throw(/no ERC-20 tokens are allowlisted/);
    });

    it("pins exact EIP-55 HTLCPoseidonV2 & HTLCPoseidonERC20V2 addresses on all 5 deployed EVM mainnets and refuses overrides", () => {
      const MULTI_NATIVE = "0xa37960E5Fc51A90CA397c5221BFB7422EBC77733";
      const MULTI_ERC20 = "0x7a39A989e423a34Fe9f000dbad90A66Da6A7afE8";
      const L1_NATIVE = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";
      const L1_ERC20 = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
      const SEP_NATIVE = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
      const SEP_ERC20 = "0xDD5e29c87DA2465e0Ecf7cc7805a6fBFBf608B33";
      const ATTACKER = "0xDeaDbeefdEAdbeefdEadbEEFdeadbeEFdEaDbeeF";

      // Exact EIP-55 check via ethers.getAddress
      expect(ethers.getAddress(MULTI_NATIVE)).to.equal(MULTI_NATIVE);
      expect(ethers.getAddress(MULTI_ERC20)).to.equal(MULTI_ERC20);
      expect(evmChains.MULTI_EVM_HTLC_POSEIDON_V2).to.equal(MULTI_NATIVE);
      expect(evmChains.MULTI_EVM_HTLC_POSEIDON_ERC20_V2).to.equal(MULTI_ERC20);

      // Ethereum L1 & Sepolia unchanged
      expect(evmChains.EVM_CHAINS.production.pinnedNativeContract).to.equal(L1_NATIVE);
      expect(evmChains.EVM_CHAINS.production.pinnedErc20Contract).to.equal(L1_ERC20);
      expect(evmChains.EVM_CHAINS.sepolia.pinnedNativeContract).to.equal(SEP_NATIVE);
      expect(evmChains.EVM_CHAINS.sepolia.pinnedErc20Contract).to.equal(SEP_ERC20);
      expect(evmChains.pinnedContractFor("production", "eth")).to.equal(L1_NATIVE);
      expect(evmChains.pinnedContractFor(1n, "usdc")).to.equal(L1_ERC20);
      expect(evmChains.pinnedContractFor("sepolia", "eth")).to.equal(SEP_NATIVE);
      expect(evmChains.pinnedContractFor(11155111n, "usdt")).to.equal(SEP_ERC20);

      // All 5 deployed multi-EVM mainnets
      const fiveMainnets = [
        { profile: "base", chainId: 8453n, native: "eth", erc20s: ["usdc"] },
        { profile: "optimism", chainId: 10n, native: "eth", erc20s: ["usdt", "usdc"] },
        { profile: "arbitrum", chainId: 42161n, native: "eth", erc20s: ["usdt", "usdc"] },
        { profile: "polygon", chainId: 137n, native: "pol", erc20s: ["usdt", "usdc"] },
        { profile: "bsc", chainId: 56n, native: "bnb", erc20s: ["usdt", "usdc"] },
      ];
      for (const { profile, chainId, native, erc20s } of fiveMainnets) {
        const c = evmChains.chainByProfile(profile);
        expect(c.pinnedNativeContract, `${profile} native`).to.equal(MULTI_NATIVE);
        expect(c.pinnedErc20Contract, `${profile} erc20`).to.equal(MULTI_ERC20);
        expect(evmChains.PINNED_NATIVE_CONTRACTS[profile]).to.equal(MULTI_NATIVE);
        expect(evmChains.PINNED_ERC20_CONTRACTS[profile]).to.equal(MULTI_ERC20);
        expect(evmChains.pinnedContractFor(profile, "native")).to.equal(MULTI_NATIVE);
        expect(evmChains.pinnedContractFor(chainId, native)).to.equal(MULTI_NATIVE);
        expect(evmChains.pinnedContractFor(profile, "erc20")).to.equal(MULTI_ERC20);
        expect(evmChains.assertPinnedMainnetContract(profile, MULTI_NATIVE, native)).to.equal(MULTI_NATIVE);
        expect(evmChains.assertPinnedMainnetContract(chainId, MULTI_NATIVE.toLowerCase(), "native")).to.equal(MULTI_NATIVE);

        // Mainnet refuses any override, L1 contract, cross-kind contract, or zero address
        expect(() => evmChains.assertPinnedMainnetContract(profile, ATTACKER, "native")).to.throw(/mainnet overrides are refused/);
        expect(() => evmChains.assertPinnedMainnetContract(chainId, L1_NATIVE, "native")).to.throw(/mainnet overrides are refused/);
        expect(() => evmChains.assertPinnedMainnetContract(profile, MULTI_ERC20, "native")).to.throw(/mainnet overrides are refused/);
        expect(() => evmChains.assertPinnedMainnetContract(profile, ethers.ZeroAddress, "native")).to.throw(/all-zero/);

        for (const tok of erc20s) {
          expect(evmChains.pinnedContractFor(profile, tok)).to.equal(MULTI_ERC20);
          expect(evmChains.assertPinnedMainnetContract(profile, MULTI_ERC20, tok)).to.equal(MULTI_ERC20);
          expect(() => evmChains.assertPinnedMainnetContract(profile, ATTACKER, tok)).to.throw(/mainnet overrides are refused/);
          expect(() => evmChains.assertPinnedMainnetContract(profile, L1_ERC20, tok)).to.throw(/mainnet overrides are refused/);
          expect(() => evmChains.assertPinnedMainnetContract(profile, MULTI_NATIVE, tok)).to.throw(/mainnet overrides are refused/);
        }
      }

      // Base USDT is unallowlisted -> null & refused
      expect(evmChains.pinnedContractFor("base", "usdt")).to.equal(null);
      expect(() => evmChains.assertPinnedMainnetContract("base", MULTI_ERC20, "usdt")).to.throw(/no pinned mainnet HTLC/);

      // Ethereum L1 also refuses multi-EVM addresses and overrides
      expect(evmChains.assertPinnedMainnetContract("production", L1_NATIVE, "eth")).to.equal(L1_NATIVE);
      expect(evmChains.assertPinnedMainnetContract("production", L1_ERC20, "usdc")).to.equal(L1_ERC20);
      expect(() => evmChains.assertPinnedMainnetContract("production", MULTI_NATIVE, "eth")).to.throw(/mainnet overrides are refused/);
      expect(() => evmChains.assertPinnedMainnetContract("production", MULTI_ERC20, "usdc")).to.throw(/mainnet overrides are refused/);

      // All non-Sepolia testnets and rehearsal stay null and allow custom non-zero deployments
      for (const prof of ["rehearsal", "base-sepolia", "optimism-sepolia", "arbitrum-sepolia", "polygon-amoy", "bsc-testnet"]) {
        expect(evmChains.EVM_CHAINS[prof].pinnedNativeContract, prof).to.equal(null);
        expect(evmChains.EVM_CHAINS[prof].pinnedErc20Contract, prof).to.equal(null);
        expect(evmChains.assertPinnedMainnetContract(prof, ATTACKER, "native")).to.equal(ATTACKER);
        expect(() => evmChains.assertPinnedMainnetContract(prof, ethers.ZeroAddress, "native")).to.throw(/all-zero/);
      }
    });
  });

  describe("2. OP Stack (Base & Optimism) GasPriceOracle.getL1Fee reserve & sweep math", () => {
    it("readOpStackL1Fee returns 2x padded L1 fee and fails closed on oracle failure or malformed data", async () => {
      const rlp = live.buildUnsignedRlpForL1Fee({ chainId: 8453n, to: "0x1111111111111111111111111111111111111111", value: 1000n });
      expect(rlp).to.match(/^0x02[0-9a-f]+$/);

      const goodProv = makeChainProxy(ethers.provider, { chainId: 8453n, opL1FeeWei: 50_000_000_000_000n });
      const res = await live.readOpStackL1Fee(goodProv, rlp);
      expect(res.rawL1FeeWei).to.equal(50_000_000_000_000n);
      expect(res.paddedL1FeeWei).to.equal(100_000_000_000_000n); // exact 2x

      const badProv = { call: async () => "0x1234" };
      await expect(live.readOpStackL1Fee(badProv, rlp)).to.be.rejectedWith(/malformed data/);

      const errProv = { call: async () => { throw new Error("oracle reverted"); } };
      await expect(live.readOpStackL1Fee(errProv, rlp)).to.be.rejectedWith(/GasPriceOracle\.getL1Fee\(\) call failed/);
    });

    it("reserve() on Base (8453) includes 2x padded GasPriceOracle L1 data fee in reserveWei & requiredWei", async () => {
      const [alice, bob] = await ethers.getSigners();
      const rawPerTxL1 = 40_000_000_000_000n; // 0.00004 ETH per tx
      const recorded = [];
      const baseProv = makeChainProxy(ethers.provider, {
        chainId: 8453n,
        opL1FeeWei: rawPerTxL1,
        recordedCalls: recorded,
      });
      const htlcAddr = "0x2222222222222222222222222222222222222222";
      const file = writeSwap({
        role: "alice",
        public: {
          hashlock: rand32(),
          params: {
            profile: "base",
            eth: {
              chain_id: 8453,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: "100000000000000000",
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      const res = await live.reserve(baseProv, alice, { role: "alice", swap: file, mainnet: true, maxFeeGwei: "2" });
      expect(res.chainId).to.equal("8453");
      expect(res.l1DataFeeRawWei).to.equal(rawPerTxL1.toString());
      expect(res.l1DataFeePaddedWei).to.equal((rawPerTxL1 * 2n).toString());
      // L2 reserve = withMargin(1_000_000n * 2 gwei) = 2_500_000_000_000_000n; total = L2 + 2 * rawPerTxL1
      const expectedL2 = live.withMargin(live.POSEIDON_CLAIM_GAS_LIMIT * 2n * GWEI);
      expect(res.reserveWei).to.equal((expectedL2 + rawPerTxL1 * 2n).toString());
      expect(res.requiredWei).to.equal((expectedL2 + rawPerTxL1 * 2n).toString());
      expect(recorded.some((c) => c.to === evmChains.OP_GAS_PRICE_ORACLE_ADDR.toLowerCase())).to.equal(true);
    });

    it("sweep() on Base (8453) and Optimism (10) subtracts 2x padded L1 data fee from sweep valueWei and refuses dust", async () => {
      const [, bob, payout] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_V2;
      await installPinnedHtlc("HTLCPoseidonV2", htlcAddr);

      const keyWallet = ethers.Wallet.createRandom();
      const startBalance = 1_000_000_000_000_000n; // 0.001 ETH
      const rawL1Fee = 120_000_000_000_000n; // 0.00012 ETH -> 2x padded = 0.00024 ETH
      const sweepEst = 21_000n; // +20% = 25,200 gas

      const baseProv = makeChainProxy(ethers.provider, {
        chainId: 8453n,
        opL1FeeWei: rawL1Fee,
        sweepGasEstimate: sweepEst,
        overrideBalances: { [keyWallet.address.toLowerCase()]: startBalance },
      });
      const file = writeSwap({
        role: "bob",
        phase: { phase: "aborted" },
        eth_key: { address: keyWallet.address, payout: payout.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "base",
            eth: {
              chain_id: 8453,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: "10000000000000000",
              alice_receiver: bob.address,
              bob_sender: keyWallet.address,
            },
          },
        },
      });

      const dry = await live.sweep(baseProv, keyWallet.connect(baseProv), {
        swap: file,
        to: payout.address,
        mainnet: true,
        maxFeeGwei: "2",
        dryRun: true,
      });
      const expectedGasLimit = live.sweepGasLimit(sweepEst); // 25,200
      const expectedL2Fee = expectedGasLimit * 2n * GWEI;
      const expectedPaddedL1 = rawL1Fee * 2n;
      const expectedValue = startBalance - expectedL2Fee - expectedPaddedL1;
      expect(dry.l1DataFeeRawWei).to.equal(rawL1Fee.toString());
      expect(dry.l1DataFeePaddedWei).to.equal(expectedPaddedL1.toString());
      expect(dry.valueWei).to.equal(expectedValue.toString());
      expect(BigInt(dry.valueWei) + expectedL2Fee + expectedPaddedL1).to.equal(startBalance);

      // If balance covers L2 fee alone (50,400 gwei) but NOT L2 fee + 2x L1 fee, sweep MUST refuse "nothing to sweep"
      const dustProv = makeChainProxy(ethers.provider, {
        chainId: 8453n,
        opL1FeeWei: rawL1Fee,
        sweepGasEstimate: sweepEst,
        overrideBalances: { [keyWallet.address.toLowerCase()]: expectedL2Fee + expectedPaddedL1 },
      });
      await expect(
        live.sweep(dustProv, keyWallet.connect(dustProv), {
          swap: file,
          to: payout.address,
          mainnet: true,
          maxFeeGwei: "2",
          dryRun: true,
        })
      ).to.be.rejectedWith(/nothing to sweep/);
    });
  });

  describe("3. Arbitrum Nitro secret-free NodeInterface L1 gas & 2,000,000 sweep gas cap", () => {
    it("claim() on Arbitrum One (42161) adds ceil(gasEstimateForL1 * 1.25) and NEVER leaks real secret to RPC", async () => {
      const [alice, bob, carol] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_V2;
      const htlc = await installPinnedHtlc("HTLCPoseidonV2", htlcAddr);

      const secret = "0xdeadbeefcafebabe11223344556677889900aabbccddeeff0123456789abcdef";
      const secretBare = secret.slice(2);
      const lockAddr = live.localAddr(secret);
      const blk = await ethers.provider.getBlock("latest");
      const timelock = BigInt(blk.timestamp) + 7200n;
      const amount = 10_000_000_000_000_000n;
      await (await htlc.connect(bob).newLock(lockAddr, timelock, alice.address, { value: amount })).wait();
      const lockId = await htlc.computeLockId(bob.address, alice.address, amount, lockAddr, timelock);

      const recorded = [];
      const arbL1Estimate = 180_001n; // ceil(180_001 * 1.25) = (180_001 * 125 + 99) / 100 = 225_002
      const arbProv = makeChainProxy(ethers.provider, {
        chainId: 42161n,
        arbL1Gas: arbL1Estimate,
        recordedCalls: recorded,
      });

      const file = writeSwap({
        role: "alice",
        pending_intent: {
          action: "reveal_eth",
          params: {
            lock_id: lockId,
            t_reveal: timelock.toString(),
            cutoff: (timelock - 1800n).toString(),
            late_cutoff: (timelock - 120n).toString(),
          },
        },
        public: {
          hashlock: lockAddr,
          params: {
            profile: "arbitrum",
            eth: {
              chain_id: 42161,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: amount.toString(),
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });

      const dry = await live.claim(arbProv, alice.connect(arbProv), {
        swap: file,
        secret,
        mainnet: true,
        maxFeeGwei: "20",
        dryRun: true,
      });
      const expectedPaddedL1 = (arbL1Estimate * 125n + 99n) / 100n;
      expect(dry.arbitrumL1GasEstimate).to.equal(arbL1Estimate.toString());
      expect(dry.arbitrumL1GasPadded).to.equal(expectedPaddedL1.toString());
      expect(dry.gasLimit).to.equal((live.POSEIDON_CLAIM_GAS_LIMIT + expectedPaddedL1).toString());

      // Verify NodeInterface was queried with the dummy 0x11*32 secret and NEVER with the real secret!
      const nodeCalls = recorded.filter((c) => c.to === evmChains.ARB_NODE_INTERFACE_ADDR.toLowerCase());
      expect(nodeCalls.length).to.be.greaterThan(0);
      expect(nodeCalls[0].data.toLowerCase()).to.include("11".repeat(32));
      for (const c of recorded) {
        expect(JSON.stringify(c).toLowerCase(), "real secret must NEVER appear in any RPC call").to.not.include(secretBare);
      }
    });

    it("Arbitrum sweepGasCap is 2,000,000 (accepts 750,000 estimate), while L1 stays 300,000 (refuses 750,000)", async () => {
      expect(live.sweepGasCapFor(42161n)).to.equal(2_000_000n);
      expect(live.sweepGasCapFor(421614n)).to.equal(2_000_000n);
      expect(live.sweepGasCapFor(1n)).to.equal(300_000n);
      expect(live.sweepGasLimit(750_000n, live.sweepGasCapFor(42161n))).to.equal(900_000n);
      expect(live.sweepGasLimit(1_800_000n, live.sweepGasCapFor(42161n))).to.equal(2_000_000n);

      const [, bob, payout] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_V2;
      const l1HtlcAddr = evmChains.MAINNET_HTLC_POSEIDON_V2;
      await installPinnedHtlc("HTLCPoseidonV2", htlcAddr);
      await installPinnedHtlc("HTLCPoseidonV2", l1HtlcAddr);
      const keyWallet = ethers.Wallet.createRandom();
      const bal = 100_000_000_000_000_000n; // 0.1 ETH

      const arbProv = makeChainProxy(ethers.provider, {
        chainId: 42161n,
        sweepGasEstimate: 750_000n,
        overrideBalances: { [keyWallet.address.toLowerCase()]: bal },
      });
      const arbFile = writeSwap({
        role: "bob",
        phase: { phase: "aborted" },
        eth_key: { address: keyWallet.address, payout: payout.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "arbitrum",
            eth: {
              chain_id: 42161,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: "10000000000000000",
              alice_receiver: bob.address,
              bob_sender: keyWallet.address,
            },
          },
        },
      });
      const arbDry = await live.sweep(arbProv, keyWallet.connect(arbProv), {
        swap: arbFile,
        to: payout.address,
        mainnet: true,
        maxFeeGwei: "2",
        dryRun: true,
      });
      expect(arbDry.gasEstimate).to.equal("750000");
      expect(arbDry.gasLimit).to.equal("900000");

      // Same 750,000 gas estimate MUST be refused on Ethereum L1 (cap = 300,000)
      const l1Prov = makeChainProxy(ethers.provider, {
        chainId: 1n,
        sweepGasEstimate: 750_000n,
        overrideBalances: { [keyWallet.address.toLowerCase()]: bal },
      });
      const l1File = writeSwap({
        role: "bob",
        phase: { phase: "aborted" },
        eth_key: { address: keyWallet.address, payout: payout.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "production",
            eth: {
              chain_id: 1,
              contract: l1HtlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: "10000000000000000",
              alice_receiver: bob.address,
              bob_sender: keyWallet.address,
            },
          },
        },
      });
      await expect(
        live.sweep(l1Prov, keyWallet.connect(l1Prov), {
          swap: l1File,
          to: payout.address,
          mainnet: true,
          maxFeeGwei: "2",
          dryRun: true,
        })
      ).to.be.rejectedWith(/above the limit of 300000/);
    });
  });

  describe("4. BSC Legacy Type-0 gasPrice & 18-decimal ERC-20 USDT/USDC", () => {
    it("returns { type: 0, gasPrice } on BSC, enforces gasPrice <= cap without baseFeePerGas, and formats 18-dec units", async () => {
      const bsc = evmChains.chainById(56n);
      const ov = live.feeOverrides({ mainnet: true, maxFeeGwei: "5" }, bsc);
      expect(ov).to.deep.equal({ type: 0, gasPrice: 5n * GWEI });
      expect(ov.maxFeePerGas).to.equal(undefined);

      // Refuses --priority-fee-gwei on legacy BSC
      expect(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "5", priorityFeeGwei: "1" }, bsc)).to.throw(/not supported on BNB Smart Chain/);
      // Refuses --max-fee-gwei > 50 gwei BSC cap
      expect(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "51" }, bsc)).to.throw(/safety cap of 50 gwei/);

      // checkFeeCap succeeds when baseFeePerGas === null and eth_gasPrice <= capWei
      const bscProvOk = makeChainProxy(ethers.provider, { chainId: 56n, legacyGasPrice: 3n * GWEI });
      const report = await live.checkFeeCap(bscProvOk, ov, 2n, true, "test", null, bsc);
      expect(report.feeModel).to.equal("legacy_gas_price");
      expect(report.nodeGasPriceGwei).to.equal("3.0");
      expect(report.gasPriceGwei).to.equal("5.0");

      // checkFeeCap refuses when eth_gasPrice > capWei
      const bscProvHigh = makeChainProxy(ethers.provider, { chainId: 56n, legacyGasPrice: 6n * GWEI });
      await expect(live.checkFeeCap(bscProvHigh, ov, 1n, true, "test", null, bsc)).to.be.rejectedWith(/exceeds the fee cap/);

      // 18-decimal BSC USDT/USDC formatting & caps
      expect(live.erc20DecimalsFor(56n, "usdt")).to.equal(18);
      expect(live.erc20DecimalsFor(56n, "usdc")).to.equal(18);
      expect(live.erc20DecimalsFor(1n, "usdt")).to.equal(6);
      expect(live.formatErc20Units(1_500_000_000_000_000_000n, 56n, "usdt")).to.equal("1.5");
      expect(live.formatErc20Units(1_500_000n, 8453n, "usdc")).to.equal("1.5");
      expect(live.PROFILE_MAX_ERC20_UNITS.bsc).to.equal(2_500n * 10n ** 18n);
    });

    it("reserve() and sweep() succeed on BSC (56) with legacy Type-0 gasPrice and 18-dec USDT", async () => {
      const [alice, bob, payout] = await ethers.getSigners();
      const htlcV2 = await (await ethers.getContractFactory("HTLCPoseidonERC20V2")).deploy();
      await htlcV2.waitForDeployment();
      const htlcAddr = await htlcV2.getAddress();
      const bscUsdt = evmChains.EVM_CHAINS.bsc.tokens.usdt.address;
      const keyWallet = ethers.Wallet.createRandom();

      const amount18 = 1_000_000_000_000_000_000_000n; // 1,000.0 BSC USDT (18 dec, well under 2,500 cap!)
      const bscProv = makeChainProxy(ethers.provider, {
        chainId: 56n,
        legacyGasPrice: 3n * GWEI,
        sweepGasEstimate: 21_000n,
        overrideCode: { [bscUsdt.toLowerCase()]: "0x6000" },
        overrideBalances: { [keyWallet.address.toLowerCase()]: 500_000_000_000_000_000n },
        erc20Balances: { [`${bscUsdt.toLowerCase()}:${keyWallet.address.toLowerCase()}`]: amount18 },
      });

      const file = writeSwap({
        role: "bob",
        phase: { phase: "aborted" },
        eth_key: { address: keyWallet.address, payout: payout.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "bsc",
            eth: {
              chain_id: 56,
              contract: htlcAddr,
              code_hash: PINNED_ERC20_V2_HASH,
              lock_kind: "poseidon",
              asset: "usdt",
              token: bscUsdt,
              amount_wei: amount18.toString(),
              alice_receiver: alice.address,
              bob_sender: keyWallet.address,
            },
          },
        },
      });

      const res = await live.reserve(bscProv, keyWallet.connect(bscProv), {
        role: "bob",
        swap: file,
        mainnet: true,
        maxFeeGwei: "5",
      });
      expect(res.chainId).to.equal("56");
      expect(res.tokenRequired).to.equal(amount18.toString());
      expect(res.tokenCovered).to.equal(true);
      expect(res.covered).to.equal(true);

      // Over-cap BSC USDT (2,501 * 10^18) is refused with 18-decimal human formatting
      const overFile = writeSwap({
        role: "bob",
        pending_intent: {
          action: "lock_eth",
          params: {
            t_reveal: Math.floor(Date.now() / 1000) + 7200,
          },
        },
        public: {
          hashlock: rand32(),
          params: {
            profile: "bsc",
            eth: {
              chain_id: 56,
              contract: htlcAddr,
              code_hash: PINNED_ERC20_V2_HASH,
              lock_kind: "poseidon",
              asset: "usdt",
              token: bscUsdt,
              amount_wei: (2_501n * 10n ** 18n).toString(),
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      await expect(
        live.lock(bscProv, bob.connect(bscProv), { swap: overFile, mainnet: true, maxFeeGwei: "5", dryRun: true })
      ).to.be.rejectedWith(/2501\.0 USDT.*exceeds the bsc profile cap/);
    });
  });

  describe("5. Polygon 30 gwei tip & fee cap + cross-chain safety refusals", () => {
    it("applies 30 gwei default & minimum validator tip floor and 200/1000 gwei caps on Polygon PoS (137) and Polygon Amoy (80002)", async () => {
      const poly = evmChains.chainById(137n);
      const polyAmoy = evmChains.chainById(80002n);
      expect(live.feeOverrides({ mainnet: true, maxFeeGwei: "100" }, poly)).to.deep.equal({
        maxFeePerGas: 100n * GWEI,
        maxPriorityFeePerGas: 30n * GWEI,
      });
      expect(live.feeOverrides({ mainnet: true, maxFeeGwei: "30" }, poly)).to.deep.equal({
        maxFeePerGas: 30n * GWEI,
        maxPriorityFeePerGas: 30n * GWEI,
      });
      // MED #11: refuses cap < 30 gwei and tip < 30 gwei on Polygon PoS (137) and Polygon Amoy (80002)
      expect(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "20" }, poly)).to.throw(/minimum validator tip floor of 30 gwei/);
      expect(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "100", priorityFeeGwei: "29" }, poly)).to.throw(/minimum validator tip floor of 30 gwei/);
      expect(() => live.feeOverrides({ gasPriceGwei: "20" }, polyAmoy)).to.throw(/minimum validator tip floor of 30 gwei/);
      expect(() => live.feeOverrides({ gasPriceGwei: "100", priorityFeeGwei: "29.9" }, polyAmoy)).to.throw(/minimum validator tip floor of 30 gwei/);
      expect(live.feeOverrides({ gasPriceGwei: "50", priorityFeeGwei: "30" }, polyAmoy)).to.deep.equal({
        maxFeePerGas: 50n * GWEI,
        maxPriorityFeePerGas: 30n * GWEI,
      });
      expect(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "1001" }, poly)).to.throw(/safety cap of 1000 gwei/);
      expect(() => live.feeOverrides({ mainnet: true, maxFeeGwei: "300", priorityFeeGwei: "201" }, poly)).to.throw(/safety tip cap of 200 gwei/);

      // checkFeeCap also enforces the 30 gwei floor directly
      const polyProv = makeChainProxy(ethers.provider, { chainId: 137n });
      await expect(
        live.checkFeeCap(polyProv, { maxFeePerGas: 25n * GWEI, maxPriorityFeePerGas: 25n * GWEI }, 1n, true, "test", null, poly)
      ).to.be.rejectedWith(/minimum validator tip floor of 30 gwei/);
      await expect(
        live.checkFeeCap(polyProv, { maxFeePerGas: 100n * GWEI, maxPriorityFeePerGas: 10n * GWEI }, 1n, true, "test", 10n * GWEI, poly)
      ).to.be.rejectedWith(/minimum validator tip floor of 30 gwei/);
      const okReport = await live.checkFeeCap(
        polyProv,
        { maxFeePerGas: 100n * GWEI, maxPriorityFeePerGas: 30n * GWEI },
        1n,
        true,
        "test",
        30n * GWEI,
        poly
      );
      expect(okReport.minPriorityFeeGwei).to.equal("30.0");
    });

    it("refuses every mainnet without --mainnet and refuses cross-chain profile/chainId/RPC mismatches", async () => {
      const [alice, bob] = await ethers.getSigners();
      const htlc = await (await ethers.getContractFactory("HTLCPoseidonV2")).deploy();
      await htlc.waitForDeployment();
      const htlcAddr = await htlc.getAddress();

      // Without --mainnet, EVERY mainnet chain is refused (even with --allow-chain-id)
      for (const cid of [8453n, 10n, 42161n, 137n, 56n]) {
        const prov = makeChainProxy(ethers.provider, { chainId: cid });
        await expect(
          live.send(prov, alice.connect(prov), { to: bob.address, amountWei: "1", allowChainId: cid.toString(), dryRun: true })
        ).to.be.rejectedWith(new RegExp(`chainId ${cid}.*without --mainnet`));
      }

      // Cross-chain swap mismatch under --mainnet: profile "base" with chain_id 1 -> refused
      const mismatchFile1 = writeSwap({
        role: "alice",
        public: {
          hashlock: rand32(),
          params: {
            profile: "base",
            eth: {
              chain_id: 1,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: "1000000",
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      await expect(
        live.reserve(makeChainProxy(ethers.provider, { chainId: 1n }), alice, {
          role: "alice",
          swap: mismatchFile1,
          mainnet: true,
          maxFeeGwei: "5",
        })
      ).to.be.rejectedWith(/--mainnet: the swap file's profile is base, not production; refusing/);

      // Cross-chain swap mismatch: profile "base" (8453) against RPC reporting Optimism (10) -> refused
      const baseFile = writeSwap({
        role: "alice",
        public: {
          hashlock: rand32(),
          params: {
            profile: "base",
            eth: {
              chain_id: 8453,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: "1000000",
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      const opProv = makeChainProxy(ethers.provider, { chainId: 10n });
      await expect(
        live.reserve(opProv, alice, { role: "alice", swap: baseFile, mainnet: true, maxFeeGwei: "5" })
      ).to.be.rejectedWith(/node is chain 10, not Base mainnet \(chainId 8453\)/);
    });
  });

  describe("6. deploy-erc20.js multi-chain HTLCPoseidonERC20V2 deployment support", () => {
    it("parses --v2 flag, deploys HTLCPoseidonERC20V2 live on 31337 with --v2, and auto-selects V2 on L2/sidechains", async () => {
      const parsed = deployTool.parseCliArgs(["deploy-htlc", "--rpc", "http://127.0.0.1:8545", "--v2", "--dry-run"]);
      expect(parsed.command).to.equal("deploy-htlc");
      expect(parsed.flags["--v2"]).to.equal(true);

      const [deployer] = await ethers.getSigners();
      // Live deploy of HTLCPoseidonERC20V2 on local 31337 with v2: true
      const liveRes = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        v2: true,
      });
      expect(liveRes.mode).to.equal("live");
      expect(liveRes.contractName).to.equal("HTLCPoseidonERC20V2");
      expect(liveRes.codeHash).to.equal(PINNED_ERC20_V2_HASH);
      expect(liveRes.allowedTokens).to.deep.equal({
        usdt: evmChains.EVM_CHAINS.rehearsal.tokens.usdt.address,
        usdc: evmChains.EVM_CHAINS.rehearsal.tokens.usdc.address,
      });

      // Auto-selects HTLCPoseidonERC20V2 on Base (8453), Base Sepolia (84532), Arbitrum (42161), Polygon (137), BSC (56)
      for (const [cid, isMain] of [
        [8453n, true],
        [84532n, false],
        [10n, true],
        [42161n, true],
        [137n, true],
        [56n, true],
      ]) {
        const prov = makeChainProxy(ethers.provider, { chainId: cid });
        if (isMain) {
          await expect(
            deployTool.deployHtlc({ provider: prov, fromAddress: deployer.address, dryRun: true, mainnet: false })
          ).to.be.rejectedWith(/without explicit --mainnet/);
        }
        const dry = await deployTool.deployHtlc({
          provider: prov,
          fromAddress: deployer.address,
          dryRun: true,
          mainnet: isMain,
        });
        expect(dry.contractName).to.equal("HTLCPoseidonERC20V2");
        expect(dry.codeHash).to.equal(PINNED_ERC20_V2_HASH);
        expect(dry.paramsCodeHash).to.equal(PINNED_ERC20_V2_HASH);
        expect(dry.chainId).to.equal(Number(cid));
      }
    });
  });

  describe("7. Cross-Stack Adversarial Audit Regressions (CRIT #2, HIGH #3-#5, MED #9/#11, LOW #13)", () => {
    it("CRIT #2: deployHtlc V2 verifies 0x-prefixed HTLC_POSEIDON_ERC20_V2_CODE_HASH against real swap-cli/src/params.rs and fails closed when missing/mismatched", async () => {
      const [deployer] = await ethers.getSigners();
      const realParamsPath = path.resolve(__dirname, "..", "..", "swap-cli", "src", "params.rs");
      expect(fs.existsSync(realParamsPath), "real swap-cli/src/params.rs must exist").to.equal(true);
      expect(fs.readFileSync(realParamsPath, "utf8")).to.include("HTLC_POSEIDON_ERC20_V2_CODE_HASH");

      // Passes against the real swap-cli/src/params.rs (dry-run and live)
      const baseProv = makeChainProxy(ethers.provider, { chainId: 8453n });
      const dryOk = await deployTool.deployHtlc({
        provider: baseProv,
        fromAddress: deployer.address,
        paramsPath: realParamsPath,
        dryRun: true,
        mainnet: true,
      });
      expect(dryOk.contractName).to.equal("HTLCPoseidonERC20V2");
      expect(dryOk.codeHash).to.equal(PINNED_ERC20_V2_HASH);
      expect(dryOk.paramsCodeHash).to.equal(PINNED_ERC20_V2_HASH);

      const liveOk = await deployTool.deployHtlc({
        provider: ethers.provider,
        signer: deployer,
        paramsPath: realParamsPath,
        v2: true,
      });
      expect(liveOk.paramsCodeHash).to.equal(PINNED_ERC20_V2_HASH);

      // Fail closed when params.rs does not exist
      const missingPath = path.join(tmpDir, "does-not-exist-params.rs");
      await expect(
        deployTool.deployHtlc({ provider: baseProv, fromAddress: deployer.address, paramsPath: missingPath, dryRun: true, mainnet: true })
      ).to.be.rejectedWith(/params\.rs not found/);

      // Fail closed when HTLC_POSEIDON_ERC20_V2_CODE_HASH is absent from params.rs
      const noV2Path = path.join(tmpDir, "no-v2-params.rs");
      fs.writeFileSync(noV2Path, "// no V2 constant here\n", "utf8");
      await expect(
        deployTool.deployHtlc({ provider: baseProv, fromAddress: deployer.address, paramsPath: noV2Path, dryRun: true, mainnet: true })
      ).to.be.rejectedWith(/HTLC_POSEIDON_ERC20_V2_CODE_HASH not found/);

      // Fail closed when HTLC_POSEIDON_ERC20_V2_CODE_HASH mismatches artifact
      const badV2Path = path.join(tmpDir, "bad-v2-params.rs");
      const zeroBytes = Array(32).fill("0xab").join(", ");
      fs.writeFileSync(badV2Path, `pub const HTLC_POSEIDON_ERC20_V2_CODE_HASH: [u8; 32] = [${zeroBytes}];\n`, "utf8");
      await expect(
        deployTool.deployHtlc({ provider: baseProv, fromAddress: deployer.address, paramsPath: badV2Path, dryRun: true, mainnet: true })
      ).to.be.rejectedWith(/does not match HTLC_POSEIDON_ERC20_V2_CODE_HASH/);
    });

    it("HIGH #3: appendRevealFee & boundedBroadcast preserve gasPrice as max_fee_per_gas for BSC Type-0 reveals and enforce 12.5% replacement floor", async () => {
      const swapFile = writeSwap({ role: "alice", public: {} });
      const lockId = rand32();
      const txHash = rand32();

      // Type-0 legacy tx (maxFeePerGas null, gasPrice 5 gwei)
      live.appendRevealFee(swapFile, lockId, txHash, {
        type: 0,
        gasPrice: 5n * GWEI,
        maxFeePerGas: null,
        maxPriorityFeePerGas: null,
      });
      const fees = live.readRevealFees(swapFile, lockId);
      expect(fees.count).to.equal(1);
      expect(fees.maxFee).to.equal(5n * GWEI);
      expect(fees.maxTip).to.equal(null);
      expect(fees.newestHash).to.equal(txHash.toLowerCase());

      // replacePlan on BSC enforces 12.5% bump over recorded 5 gwei (5.625 gwei)
      const bsc = evmChains.chainById(56n);
      const bscProv = makeChainProxy(ethers.provider, { chainId: 56n, legacyGasPrice: 3n * GWEI });
      const [signer] = await ethers.getSigners();
      const resolved = {
        from: signer.address,
        nonce: 0,
        old: null,
        nonceZeroFreshKey: true,
        recordFloor: { maxFee: fees.maxFee, maxTip: fees.maxTip, file: fees.file },
      };
      await expect(
        live.replacePlan(bscProv, signer, { mainnet: true, maxFeeGwei: "5.5" }, { name: "claim", contractAddr: signer.address, lockId }, resolved, bsc)
      ).to.be.rejectedWith(/gasPrice must be at least 5\.625 gwei/);
      const okPlan = await live.replacePlan(
        bscProv,
        signer,
        { mainnet: true, maxFeeGwei: "6" },
        { name: "claim", contractAddr: signer.address, lockId },
        resolved,
        bsc
      );
      expect(okPlan.fees).to.deep.equal({ type: 0, gasPrice: 6n * GWEI, nonce: 0 });

      // boundedBroadcast passes txObj.gasPrice as maxFeePerGas to args.onSent for Type-0 txs
      const wallet = ethers.Wallet.createRandom();
      const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body);
          const reply = (item) => {
            if (item.method === "eth_sendRawTransaction") {
              const raw = item.params[0];
              const h = ethers.keccak256(raw);
              return { jsonrpc: "2.0", id: item.id, result: h };
            }
            if (item.method === "eth_chainId") return { jsonrpc: "2.0", id: item.id, result: "0x38" };
            if (item.method === "eth_blockNumber") return { jsonrpc: "2.0", id: item.id, result: "0x10" };
            return { jsonrpc: "2.0", id: item.id, result: "0x0" };
          };
          const out = Array.isArray(parsed) ? parsed.map(reply) : reply(parsed);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out));
        });
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = server.address().port;
        const provider = live.makeProvider(`http://127.0.0.1:${port}`);
        let sentEvent = null;
        const legacyTx = {
          type: 0,
          chainId: 56n,
          nonce: 0,
          gasLimit: 21_000n,
          gasPrice: 5n * GWEI,
          to: wallet.address,
          value: 0n,
          data: "0x",
        };
        await live.boundedBroadcast(
          provider,
          wallet,
          { onSent: (ev) => (sentEvent = ev) },
          legacyTx,
          { preSend: async () => {}, lastCheck: () => {} }
        );
        expect(sentEvent).to.not.equal(null);
        expect(sentEvent.maxFeePerGas).to.equal(5n * GWEI);
        expect(sentEvent.maxPriorityFeePerGas).to.equal(null);
        provider.destroy();
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("HIGH #4: claimChecked enforces per-chain minConfirmations on Polygon (64), Polygon Amoy (16), BSC (30), and BSC Testnet (15) even when finalized >= lockBlock", async () => {
      const [alice, bob] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_V2;
      const htlc = await installPinnedHtlc("HTLCPoseidonV2", htlcAddr);

      const secret = rand32();
      const lockAddr = live.localAddr(secret);
      const blk0 = await ethers.provider.getBlock("latest");
      const timelock = BigInt(blk0.timestamp) + 7200n;
      const amount = 10_000_000_000_000_000n;
      const lockRcpt = await (await htlc.connect(bob).newLock(lockAddr, timelock, alice.address, { value: amount })).wait();
      const lockBlock = lockRcpt.blockNumber;
      const lockId = await htlc.computeLockId(bob.address, alice.address, amount, lockAddr, timelock);

      for (const { profile, chainId, isMainnet, minConf, legacyGasPrice, maxFeeGwei } of [
        { profile: "polygon", chainId: 137n, isMainnet: true, minConf: 64, legacyGasPrice: null, maxFeeGwei: "100" },
        { profile: "polygon-amoy", chainId: 80002n, isMainnet: false, minConf: 16, legacyGasPrice: null, maxFeeGwei: null },
        { profile: "bsc", chainId: 56n, isMainnet: true, minConf: 30, legacyGasPrice: 3n * GWEI, maxFeeGwei: "5" },
        { profile: "bsc-testnet", chainId: 97n, isMainnet: false, minConf: 15, legacyGasPrice: 3n * GWEI, maxFeeGwei: null },
      ]) {
        const swapFile = writeSwap({
          role: "alice",
          pending_intent: {
            action: "reveal_eth",
            params: {
              lock_id: lockId,
              t_reveal: timelock.toString(),
              cutoff: (timelock - 900n).toString(),
              late_cutoff: (timelock - 120n).toString(),
            },
          },
          public: {
            hashlock: lockAddr,
            params: {
              profile,
              eth: {
                chain_id: Number(chainId),
                contract: htlcAddr,
                code_hash: PINNED_V2_HASH,
                lock_kind: "poseidon",
                amount_wei: amount.toString(),
                alice_receiver: alice.address,
                bob_sender: bob.address,
              },
            },
          },
        });

        const makeConfProv = (latestNum) => {
          const baseP = makeChainProxy(ethers.provider, { chainId, legacyGasPrice });
          return new Proxy(baseP, {
            get(target, prop, receiver) {
              if (prop === "getBlock") {
                return async (tag) => {
                  const b = await target.getBlock(tag);
                  if (!b) return b;
                  return new Proxy(b, {
                    get(bt, bp) {
                      if (bp === "number") return latestNum;
                      return Reflect.get(bt, bp);
                    },
                  });
                };
              }
              const v = Reflect.get(target, prop, receiver);
              return typeof v === "function" ? v.bind(target) : v;
            },
          });
        };

        const claimFlags = {
          swap: swapFile,
          secret,
          dryRun: true,
          ...(isMainnet ? { mainnet: true, maxFeeGwei } : {}),
        };

        // 1 block short of minConfirmations -> REFUSED even though finalized === latest >= lockBlock
        const belowProv = makeConfProv(lockBlock + minConf - 1);
        await expect(
          live.claim(belowProv, alice.connect(belowProv), claimFlags),
          `${profile} at ${minConf - 1} confs must refuse`
        ).to.be.rejectedWith(new RegExp(`only ${minConf - 1} confirmation\\(s\\).*below the minimum ${minConf} confirmations`));

        // Exactly minConfirmations -> SUCCEEDS
        const exactProv = makeConfProv(lockBlock + minConf);
        const ok = await live.claim(exactProv, alice.connect(exactProv), claimFlags);
        expect(ok.dryRun, `${profile} at ${minConf} confs must pass`).to.equal(true);
        expect(ok.marginS).to.equal("900");
      }
    });

    it("HIGH #5: claimChecked defaults margin to chain.mAS (2100s on Base/L2s, 900s on Polygon/BSC, 300s on rehearsal)", async () => {
      const [alice, bob] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_V2;
      const htlc = await installPinnedHtlc("HTLCPoseidonV2", htlcAddr);

      // Lock 1: timelock = now + 2000s -> inside Base 2100s margin (MUST refuse), outside Polygon/BSC 900s margin (MUST pass)
      const secret1 = rand32();
      const lockAddr1 = live.localAddr(secret1);
      const blk = await ethers.provider.getBlock("latest");
      const timelock2000 = BigInt(blk.timestamp) + 2000n;
      const amount = 10_000_000_000_000_000n;
      const rcpt1 = await (await htlc.connect(bob).newLock(lockAddr1, timelock2000, alice.address, { value: amount })).wait();
      const lockId1 = await htlc.computeLockId(bob.address, alice.address, amount, lockAddr1, timelock2000);

      // Base (8453, mAS = 2100s): refused at ttl=2000s (previously hardcoded 1800s would have allowed this!)
      const baseSwap = writeSwap({
        role: "alice",
        pending_intent: {
          action: "reveal_eth",
          params: {
            lock_id: lockId1,
            t_reveal: timelock2000.toString(),
            cutoff: (timelock2000 - 1800n).toString(), // even if intent were looser, chain mAS 2100s tightens!
            late_cutoff: (timelock2000 - 120n).toString(),
          },
        },
        public: {
          hashlock: lockAddr1,
          params: {
            profile: "base",
            eth: {
              chain_id: 8453,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: amount.toString(),
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      const baseProv = makeChainProxy(ethers.provider, { chainId: 8453n, opL1FeeWei: 10_000_000_000_000n });
      await expect(
        live.claim(baseProv, alice.connect(baseProv), { swap: baseSwap, secret: secret1, mainnet: true, maxFeeGwei: "20", dryRun: true })
      ).to.be.rejectedWith(/past the reveal cutoff.*margin 2100 s/);

      // Lock 2: timelock = now + 1200s -> PASSES on Polygon (900s mAS, previously blocked by hardcoded 1800s!)
      const secret2 = rand32();
      const lockAddr2 = live.localAddr(secret2);
      const timelock1200 = BigInt(blk.timestamp) + 1200n;
      const rcpt2 = await (await htlc.connect(bob).newLock(lockAddr2, timelock1200, alice.address, { value: amount })).wait();
      const lockId2 = await htlc.computeLockId(bob.address, alice.address, amount, lockAddr2, timelock1200);

      const polySwap = writeSwap({
        role: "alice",
        pending_intent: {
          action: "reveal_eth",
          params: {
            lock_id: lockId2,
            t_reveal: timelock1200.toString(),
            cutoff: (timelock1200 - 900n).toString(),
            late_cutoff: (timelock1200 - 120n).toString(),
          },
        },
        public: {
          hashlock: lockAddr2,
          params: {
            profile: "polygon",
            eth: {
              chain_id: 137,
              contract: htlcAddr,
              code_hash: PINNED_V2_HASH,
              lock_kind: "poseidon",
              amount_wei: amount.toString(),
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      const basePolyProv = makeChainProxy(ethers.provider, { chainId: 137n });
      const polyProv = new Proxy(basePolyProv, {
        get(target, prop, receiver) {
          if (prop === "getBlock") {
            return async (tag) => {
              const b = await target.getBlock(tag);
              return new Proxy(b, { get: (bt, bp) => (bp === "number" ? rcpt2.blockNumber + 64 : Reflect.get(bt, bp)) });
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const polyDry = await live.claim(polyProv, alice.connect(polyProv), {
        swap: polySwap,
        secret: secret2,
        mainnet: true,
        maxFeeGwei: "100",
        dryRun: true,
      });
      expect(polyDry.marginS).to.equal("900");
      expect(polyDry.revealCutoff).to.equal((timelock1200 - 900n).toString());
    });

    it("v0.8.0 L1: Base & Arbitrum --replace uses 0.1 gwei defaultTipWei and preserves explicit --priority-fee-gwei 0.25", async () => {
      const [signer] = await ethers.getSigners();
      const lockId = rand32();
      for (const l2Cid of [8453n, 42161n]) {
        const l2Spec = evmChains.chainById(l2Cid);
        const l2Prov = makeChainProxy(ethers.provider, { chainId: l2Cid, baseFeePerGas: 10_000_000n }); // 0.01 gwei base fee
        // 1) Known pending tx with oldTip = 0.1 gwei, oldCap = 0.5 gwei
        const resolvedKnown = {
          from: signer.address,
          nonce: 0,
          old: { hash: "0x" + "ab".repeat(32), maxFeePerGas: 500_000_000n, maxPriorityFeePerGas: 100_000_000n },
          nonceZeroFreshKey: false,
          recordFloor: null,
        };
        const planKnown = await live.replacePlan(
          l2Prov,
          signer,
          { mainnet: true, maxFeeGwei: "1.1", priorityFeeGwei: "0.25" },
          { name: "claim", contractAddr: signer.address, lockId },
          resolvedKnown,
          l2Spec
        );
        expect(planKnown.fees.maxFeePerGas).to.equal(1_100_000_000n);
        expect(planKnown.fees.maxPriorityFeePerGas).to.equal(250_000_000n);

        // 2) nonceZeroFreshKey with fee record (oldCap = 0.5 gwei, oldTip = 0.1 gwei)
        const resolvedFreshRec = {
          from: signer.address,
          nonce: 0,
          old: null,
          nonceZeroFreshKey: true,
          recordFloor: { maxFee: 500_000_000n, maxTip: 100_000_000n, file: "mock.reveal-fees.json" },
        };
        const planFreshRec = await live.replacePlan(
          l2Prov,
          signer,
          { mainnet: true, maxFeeGwei: "1.1", priorityFeeGwei: "0.25" },
          { name: "claim", contractAddr: signer.address, lockId },
          resolvedFreshRec,
          l2Spec
        );
        expect(planFreshRec.fees.maxFeePerGas).to.equal(1_100_000_000n);
        expect(planFreshRec.fees.maxPriorityFeePerGas).to.equal(250_000_000n);

        // 3) nonceZeroFreshKey without fee record: bumps 0.25 gwei by 12.5% -> 0.28125 gwei (not 1.1 gwei)
        const resolvedFreshNoRec = {
          from: signer.address,
          nonce: 0,
          old: null,
          nonceZeroFreshKey: true,
          recordFloor: null,
        };
        const planFreshNoRec = await live.replacePlan(
          l2Prov,
          signer,
          { mainnet: true, maxFeeGwei: "1.1", priorityFeeGwei: "0.25" },
          { name: "claim", contractAddr: signer.address, lockId },
          resolvedFreshNoRec,
          l2Spec
        );
        expect(planFreshNoRec.fees.maxFeePerGas).to.equal(1_100_000_000n);
        expect(planFreshNoRec.fees.maxPriorityFeePerGas).to.equal(281_250_000n);
      }
      // L1 Ethereum mainnet defaultTipGwei remains 1n (1 gwei)
      expect(evmChains.EVM_CHAINS.production.defaultTipGwei).to.equal(1n);
      expect(evmChains.defaultTipWeiFor(1n)).to.equal(GWEI);
    });

    it("LOW #13a: replacePlan legacy path refuses cleanly when cap === 0n instead of returning gasPrice 0n", async () => {
      const [signer] = await ethers.getSigners();
      const bscTest = evmChains.chainById(97n);
      const zeroGpProv = {
        send: async (method) => {
          if (method === "eth_gasPrice") return "0x0";
          throw new Error(`unexpected ${method}`);
        },
        getFeeData: async () => ({ gasPrice: 0n, maxFeePerGas: null, maxPriorityFeePerGas: null }),
      };
      const resolved = {
        from: signer.address,
        nonce: 1,
        old: { hash: rand32(), gasPrice: null, maxFeePerGas: null },
        nonceZeroFreshKey: false,
        recordFloor: null,
      };
      await expect(
        live.replacePlan(zeroGpProv, signer, {}, { name: "claim", contractAddr: signer.address, lockId: rand32() }, resolved, bscTest)
      ).to.be.rejectedWith(/cannot determine a positive gasPrice/);
    });

    it("LOW #13b: reserve() for Arbitrum Bob ERC-20 queries NodeInterface for 68-byte approve() calldata and adds it to arbL1GasReserve", async () => {
      const [alice, bob] = await ethers.getSigners();
      const htlcV2 = await (await ethers.getContractFactory("HTLCPoseidonERC20V2")).deploy();
      await htlcV2.waitForDeployment();
      const htlcAddr = await htlcV2.getAddress();
      const arbUsdc = evmChains.EVM_CHAINS.arbitrum.tokens.usdc.address;
      const keyWallet = ethers.Wallet.createRandom();

      const seenL1Calls = [];
      const arbProv = makeChainProxy(ethers.provider, {
        chainId: 42161n,
        overrideCode: { [arbUsdc.toLowerCase()]: "0x6000" },
        overrideBalances: { [keyWallet.address.toLowerCase()]: 100_000_000_000_000_000n },
        erc20Balances: { [`${arbUsdc.toLowerCase()}:${keyWallet.address.toLowerCase()}`]: 10_000_000n },
        arbL1Gas: (targetTo, contractCreation, innerData) => {
          seenL1Calls.push({ targetTo: targetTo.toLowerCase(), contractCreation, selector: innerData.slice(0, 10), bytes: (innerData.length - 2) / 2 });
          // Return distinct L1 gas estimates per call so we prove all 3 are summed!
          if (innerData.startsWith("0x095ea7b3")) return { gasEstimateForL1: 40_000n, baseFee: 100_000_000n, l1BaseFeeEstimate: 10n * GWEI }; // approve
          if (innerData.length > 200) return { gasEstimateForL1: 120_000n, baseFee: 100_000_000n, l1BaseFeeEstimate: 10n * GWEI }; // newLock
          return { gasEstimateForL1: 30_000n, baseFee: 100_000_000n, l1BaseFeeEstimate: 10n * GWEI }; // refund
        },
      });

      const file = writeSwap({
        role: "bob",
        eth_key: { address: keyWallet.address, payout: bob.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "arbitrum",
            eth: {
              chain_id: 42161,
              contract: htlcAddr,
              code_hash: PINNED_ERC20_V2_HASH,
              lock_kind: "poseidon",
              asset: "usdc",
              token: arbUsdc,
              amount_wei: "10000000",
              alice_receiver: alice.address,
              bob_sender: keyWallet.address,
            },
          },
        },
      });

      const res = await live.reserve(arbProv, keyWallet.connect(arbProv), {
        role: "bob",
        swap: file,
        mainnet: true,
        maxFeeGwei: "2",
      });

      expect(seenL1Calls.length).to.equal(3);
      const approveCall = seenL1Calls.find((c) => c.selector === "0x095ea7b3");
      expect(approveCall, "NodeInterface must be queried for ERC-20 approve()").to.not.equal(undefined);
      expect(approveCall.targetTo).to.equal(arbUsdc.toLowerCase());
      expect(approveCall.bytes).to.equal(68);

      const expectedRaw = 120_000n + 30_000n + 40_000n; // 190,000
      const expectedPadded =
        ((120_000n * 125n + 99n) / 100n) +
        ((30_000n * 125n + 99n) / 100n) +
        ((40_000n * 125n + 99n) / 100n); // 150,000 + 37,500 + 50,000 = 237,500
      expect(res.arbitrumL1GasEstimate).to.equal(expectedRaw.toString());
      expect(res.arbitrumL1GasPadded).to.equal(expectedPadded.toString());
      expect(res.ethSweepGasReserve).to.equal(live.sweepGasCapFor(42161n).toString());
      const baseGas =
        live.APPROVE_GAS_RESERVE +
        live.LOCK_GAS_RESERVE.poseidon_erc20 +
        live.REFUND_GAS_RESERVE.poseidon_erc20 +
        live.erc20SweepGasCapFor(42161n) +
        live.sweepGasCapFor(42161n);
      expect(res.gasTotal).to.equal((baseGas + expectedPadded).toString());
    });

    it("H1/H2: reserve() uses sweepGasCapFor (2,000,000) for Arbitrum Alice ERC-20 ETH sweep while Base keeps ETH_SWEEP_GAS_RESERVE (30,000)", async () => {
      const [alice, bob] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_ERC20_V2;
      const arbUsdc = evmChains.EVM_CHAINS.arbitrum.tokens.usdc.address;
      const baseUsdc = evmChains.EVM_CHAINS.base.tokens.usdc.address;
      const keyWallet = ethers.Wallet.createRandom();

      const arbProv = makeChainProxy(ethers.provider, {
        chainId: 42161n,
        arbL1Gas: 80_000n, // padded = 100,000
        overrideCode: { [arbUsdc.toLowerCase()]: "0x6000" },
        overrideBalances: { [keyWallet.address.toLowerCase()]: 100_000_000_000_000_000n },
      });
      const arbAliceFile = writeSwap({
        role: "alice",
        eth_key: { address: keyWallet.address, payout: alice.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "arbitrum",
            eth: {
              chain_id: 42161,
              contract: htlcAddr,
              code_hash: PINNED_ERC20_V2_HASH,
              lock_kind: "poseidon",
              asset: "usdc",
              token: arbUsdc,
              amount_wei: "10000000",
              alice_receiver: keyWallet.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      const arbAliceRes = await live.reserve(arbProv, keyWallet.connect(arbProv), {
        role: "alice",
        swap: arbAliceFile,
        mainnet: true,
        maxFeeGwei: "2",
      });
      expect(arbAliceRes.ethSweepGasReserve).to.equal("2000000");
      expect(arbAliceRes.gasTotal).to.equal(
        (live.POSEIDON_ERC20_CLAIM_GAS_LIMIT + live.erc20SweepGasCapFor(42161n) + 2_000_000n + 100_000n).toString()
      );

      const baseProv = makeChainProxy(ethers.provider, {
        chainId: 8453n,
        opL1FeeWei: 20_000_000_000_000n,
        overrideCode: { [baseUsdc.toLowerCase()]: "0x6000" },
        overrideBalances: { [keyWallet.address.toLowerCase()]: 100_000_000_000_000_000n },
      });
      const baseAliceFile = writeSwap({
        role: "alice",
        eth_key: { address: keyWallet.address, payout: alice.address },
        public: {
          hashlock: rand32(),
          params: {
            profile: "base",
            eth: {
              chain_id: 8453,
              contract: htlcAddr,
              code_hash: PINNED_ERC20_V2_HASH,
              lock_kind: "poseidon",
              asset: "usdc",
              token: baseUsdc,
              amount_wei: "10000000",
              alice_receiver: keyWallet.address,
              bob_sender: bob.address,
            },
          },
        },
      });
      const baseAliceRes = await live.reserve(baseProv, keyWallet.connect(baseProv), {
        role: "alice",
        swap: baseAliceFile,
        mainnet: true,
        maxFeeGwei: "2",
      });
      expect(baseAliceRes.ethSweepGasReserve).to.equal("30000");
      expect(baseAliceRes.gasTotal).to.equal(
        (live.POSEIDON_ERC20_CLAIM_GAS_LIMIT + live.erc20SweepGasCapFor(8453n) + live.ETH_SWEEP_GAS_RESERVE).toString()
      );
    });

    it("H1/H2: lock() checkCombinedEth on Arbitrum ERC-20 includes NodeInterface L1 gas for approve + newLock and refuses insufficient ETH", async () => {
      const [alice, bob] = await ethers.getSigners();
      const htlcAddr = evmChains.MULTI_EVM_HTLC_POSEIDON_ERC20_V2;
      await installPinnedHtlc("HTLCPoseidonERC20V2", htlcAddr);
      const arbUsdt = evmChains.EVM_CHAINS.arbitrum.tokens.usdt.address;
      const mockToken = await installPinnedHtlc("MockERC20", arbUsdt);
      const lockAmt = 10_000_000n;
      await (await mockToken.mint(bob.address, lockAmt)).wait();

      const seenL1Calls = [];
      const arbL1Fn = (targetTo, _contractCreation, innerData) => {
        seenL1Calls.push({ targetTo: targetTo.toLowerCase(), selector: innerData.slice(0, 10) });
        if (innerData.startsWith("0x095ea7b3")) {
          return { gasEstimateForL1: 60_000n, baseFee: 100_000_000n, l1BaseFeeEstimate: 10n * GWEI }; // padded = 75,000
        }
        return { gasEstimateForL1: 200_000n, baseFee: 100_000_000n, l1BaseFeeEstimate: 10n * GWEI }; // padded = 250,000
      };

      const blk = await ethers.provider.getBlock("latest");
      const tReveal = BigInt(blk.timestamp) + 7200n;
      const lockFile = writeSwap({
        role: "bob",
        pending_intent: {
          action: "lock_eth",
          params: {
            t_reveal: tReveal.toString(),
          },
        },
        public: {
          hashlock: rand32(),
          params: {
            profile: "arbitrum",
            eth: {
              chain_id: 42161,
              contract: htlcAddr,
              code_hash: PINNED_ERC20_V2_HASH,
              lock_kind: "poseidon",
              asset: "usdt",
              token: arbUsdt,
              amount_wei: lockAmt.toString(),
              alice_receiver: alice.address,
              bob_sender: bob.address,
            },
          },
        },
      });

      const richProv = makeChainProxy(ethers.provider, {
        chainId: 42161n,
        arbL1Gas: arbL1Fn,
        overrideBalances: { [bob.address.toLowerCase()]: 500_000_000_000_000_000n },
      });
      const dry = await live.lock(richProv, bob.connect(richProv), {
        swap: lockFile,
        mainnet: true,
        maxFeeGwei: "2",
        dryRun: true,
      });
      expect(seenL1Calls.length).to.equal(2);
      expect(seenL1Calls.some((c) => c.selector === "0x095ea7b3" && c.targetTo === arbUsdt.toLowerCase())).to.equal(true);
      expect(seenL1Calls.some((c) => c.targetTo === htlcAddr.toLowerCase())).to.equal(true);
      expect(dry.arbitrumL1GasEstimate).to.equal("260000");
      expect(dry.arbitrumL1GasPadded).to.equal("325000");
      const baseCombinedGas = BigInt(dry.gasEstimate);
      const expectedWorstWei = (baseCombinedGas + 325_000n) * 2n * GWEI;
      expect(dry.worstCaseFeeWei).to.equal(expectedWorstWei.toString());

      // Balance covers baseCombinedGas * 2 gwei, but NOT (baseCombinedGas + 325,000 Arbitrum L1 gas) * 2 gwei -> MUST refuse!
      const tightProv = makeChainProxy(ethers.provider, {
        chainId: 42161n,
        arbL1Gas: arbL1Fn,
        overrideBalances: { [bob.address.toLowerCase()]: baseCombinedGas * 2n * GWEI },
      });
      await expect(
        live.lock(tightProv, bob.connect(tightProv), {
          swap: lockFile,
          mainnet: true,
          maxFeeGwei: "2",
          dryRun: true,
        })
      ).to.be.rejectedWith(/does not cover|is needed/);
    });
  });

  describe("8. Adaptive binary-split getLogsChunked", () => {
    it("defaults LOG_RANGE_MAX to 5000 and auto-splits down to <=1000 blocks on invalid params", async () => {
      expect(live.LOG_RANGE_MAX).to.equal(5000);
      const attempts = [];
      const accepted = [];
      const mockProvider = {
        getLogs: async (f) => {
          const span = f.toBlock - f.fromBlock + 1;
          attempts.push([f.fromBlock, f.toBlock, span]);
          if (span > 1000) {
            const err = new Error("invalid params");
            err.code = -32602;
            throw err;
          }
          accepted.push([f.fromBlock, f.toBlock]);
          const found = [];
          for (const b of [2000, 9500]) {
            if (f.fromBlock <= b && b <= f.toBlock) found.push({ blockNumber: b });
          }
          return found;
        },
      };

      const logs = await live.getLogsChunked(mockProvider, { address: "0x0" }, 0, 10000);
      expect(logs).to.deep.equal([{ blockNumber: 2000 }, { blockNumber: 9500 }]);
      expect(attempts.slice(0, 4).map((a) => a[2])).to.deep.equal([5000, 2500, 1250, 625]);
      expect(accepted[0][0]).to.equal(0);
      expect(accepted[accepted.length - 1][1]).to.equal(10000);
      for (let i = 1; i < accepted.length; i++) {
        expect(accepted[i][0]).to.equal(accepted[i - 1][1] + 1);
      }
    });

    it("auto-splits down to 100 blocks on HTTP 400/413 or ranges-over-100 rejections", async () => {
      const attempts = [];
      const accepted = [];
      const mockProvider = {
        getLogs: async (f) => {
          const span = f.toBlock - f.fromBlock + 1;
          attempts.push([f.fromBlock, f.toBlock, span]);
          if (span > 100) {
            const err = new Error("server response 400 Bad Request");
            err.info = { responseStatus: "400 Bad Request", responseBody: "ranges over 100 blocks" };
            throw err;
          }
          accepted.push([f.fromBlock, f.toBlock]);
          return f.fromBlock <= 4950 && 4950 <= f.toBlock ? [{ blockNumber: 4950 }] : [];
        },
      };

      const logs = await live.getLogsChunked(mockProvider, { address: "0x0" }, 0, 5000);
      expect(logs).to.deep.equal([{ blockNumber: 4950 }]);
      expect(attempts.slice(0, 7).map((a) => a[2])).to.deep.equal([5000, 2500, 1250, 625, 312, 156, 78]);
      expect(accepted[0][0]).to.equal(0);
      expect(accepted[accepted.length - 1][1]).to.equal(5000);
      for (const [s, e] of accepted) {
        expect(e - s + 1).to.be.lte(100);
      }
      for (let i = 1; i < accepted.length; i++) {
        expect(accepted[i][0]).to.equal(accepted[i - 1][1] + 1);
      }
    });

    it("fails cleanly without looping when <=100 blocks still fails, on non-range errors, or when chunk cap is exceeded", async () => {
      // Permanent HTTP 413 failure even at <=10 blocks -> halts after 10 halving attempts (5000 -> 10).
      let failCalls = 0;
      const always413 = {
        getLogs: async () => {
          failCalls += 1;
          const err = new Error("Payload Too Large");
          err.status = 413;
          throw err;
        },
      };
      await expect(live.getLogsChunked(always413, { address: "0x0" }, 0, 10000)).to.be.rejectedWith(/Payload Too Large/);
      expect(failCalls).to.equal(10); // 5000, 2500, 1250, 625, 312, 156, 78, 39, 19, 10

      // Non-range transport error -> fails immediately on the first call without splitting.
      let netCalls = 0;
      const netErr = {
        getLogs: async () => {
          netCalls += 1;
          throw new Error("ECONNREFUSED 127.0.0.1:8545");
        },
      };
      await expect(live.getLogsChunked(netErr, { address: "0x0" }, 0, 10000)).to.be.rejectedWith(/ECONNREFUSED/);
      expect(netCalls).to.equal(1);

      // Scan exceeding chunk cap fails cleanly with bounded RPC count (failed split retries do NOT burn chunk budget).
      let capCalls = 0;
      let capSucceeded = 0;
      const capProv = {
        getLogs: async (f) => {
          capCalls += 1;
          if (f.toBlock - f.fromBlock + 1 > 100) {
            throw new Error("limit exceeded: ranges over 100 blocks");
          }
          capSucceeded += 1;
          return [];
        },
      };
      await expect(live.getLogsChunked(capProv, { address: "0x0" }, 0, 50000)).to.be.rejectedWith(/exceeded 200 chunks/);
      expect(capSucceeded).to.equal(200);
      expect(capCalls).to.equal(206); // 6 failed halving splits + 200 successful chunks
    });

    it("[AG EVM-M1, EVM-M2, EVM-M3] bumps claim gas limits, scales Arbitrum chunks to 2000 with 10-block floor & reverse stopOnMatch, and pads/unclamps newLock gas", async () => {
      // EVM-M1 + Claude 01:L-1, L-2
      expect(live.POSEIDON_CLAIM_GAS_LIMIT).to.equal(1_200_000n);
      expect(live.SHA256_CLAIM_GAS_LIMIT).to.equal(600_000n);

      // EVM-M2: chain-scaled max chunks & 10-block floor + reverse scan stopping at first match
      expect(live.LOG_RANGE_MIN).to.equal(10);
      expect(live.logMaxChunksForChain(42161n)).to.equal(2000);
      expect(live.logMaxChunksForChain(8453n)).to.equal(500);
      expect(live.logMaxChunksForChain(1n)).to.equal(200);

      let arbCalls = 0;
      const arbProv = {
        getLogs: async (f) => {
          arbCalls += 1;
          if (f.toBlock - f.fromBlock + 1 > 10) {
            throw new Error("ranges over 10 blocks");
          }
          return f.fromBlock <= 2995 && 2995 <= f.toBlock ? [{ blockNumber: 2995 }] : [];
        },
      };
      const revLogs = await live.getLogsChunked(arbProv, { address: "0x0" }, 0, 3000, live.LOG_RANGE_MAX, {
        chainId: 42161n,
        reverse: true,
        stopOnMatch: true,
      });
      expect(revLogs).to.deep.equal([{ blockNumber: 2995 }]);
      expect(arbCalls).to.be.lt(15); // finds tip lock in ~10 calls instead of scanning 300 chunks forward!

      // stopOnMatch predicate ignores removed/unrelated logs and keeps scanning older chunks until a valid match is found
      const predProv = {
        getLogs: async (f) => {
          if (f.fromBlock <= 2500 && 2500 <= f.toBlock) {
            return [{ blockNumber: 2500, removed: true, topics: ["0xaa", "0x11"] }];
          }
          if (f.fromBlock <= 1500 && 1500 <= f.toBlock) {
            return [{ blockNumber: 1500, removed: false, topics: ["0xaa", "0x22"] }];
          }
          if (f.fromBlock <= 500 && 500 <= f.toBlock) {
            return [{ blockNumber: 500, removed: false, topics: ["0xaa", "0x11"] }];
          }
          return [];
        },
      };
      const predLogs = await live.getLogsChunked(predProv, { address: "0x0" }, 0, 3000, 1000, {
        reverse: true,
        stopOnMatch: (part) => part.some((l) => !l.removed && l.topics[1] === "0x11"),
      });
      expect(predLogs.some((l) => l.blockNumber === 500 && !l.removed)).to.equal(true);

      // EVM-M3: native newLock +20% (min +35k) padding & Arbitrum unclamped ERC-20 newLock gas
      expect(live.nativeNewLockGasLimit(600_000n)).to.equal(720_000n);
      expect(live.nativeNewLockGasLimit(100_000n)).to.equal(135_000n);
      expect(live.erc20NewLockGasLimit(980_000n)).to.equal(1_000_000n); // non-Arbitrum keeps cap
      expect(live.erc20NewLockGasLimit(980_000n, { isArbitrum: true })).to.equal(1_176_000n); // Arbitrum lifts 1M clamp!
    });

    it("does NOT split-retry on HTTP 429 Too Many Requests or other non-400/413 HTTP errors (401/403/5xx)", async () => {
      // HTTP 429 via numeric status + rate-limit text matching generic /exceeded|too many/ -> fails immediately on call 1.
      let calls429Status = 0;
      const prov429Status = {
        getLogs: async () => {
          calls429Status += 1;
          const err = new Error("429 Too Many Requests: rate limit exceeded");
          err.status = 429;
          throw err;
        },
      };
      await expect(live.getLogsChunked(prov429Status, { address: "0x0" }, 0, 10000)).to.be.rejectedWith(/429 Too Many Requests/);
      expect(calls429Status).to.equal(1);

      // HTTP 429 via ethers-style info.responseStatus -> fails immediately on call 1.
      let calls429Resp = 0;
      const prov429Resp = {
        getLogs: async () => {
          calls429Resp += 1;
          const err = new Error("server response 429 Too Many Requests");
          err.info = { responseStatus: "429 Too Many Requests", responseBody: "Too Many Requests" };
          throw err;
        },
      };
      await expect(live.getLogsChunked(prov429Resp, { address: "0x0" }, 0, 10000)).to.be.rejectedWith(/429 Too Many Requests/);
      expect(calls429Resp).to.equal(1);

      // HTTP 401, 403, and 503 with range-like body text -> never split-retried.
      for (const code of [401, 403, 500, 503]) {
        let calls = 0;
        const prov = {
          getLogs: async () => {
            calls += 1;
            const err = new Error(`HTTP ${code}: quota exceeded`);
            err.info = { responseStatus: `${code} Error`, responseBody: "limit exceeded" };
            throw err;
          },
        };
        await expect(live.getLogsChunked(prov, { address: "0x0" }, 0, 10000)).to.be.rejectedWith(new RegExp(`HTTP ${code}`));
        expect(calls, `HTTP ${code} must fail on first attempt`).to.equal(1);
      }

      // HTTP 200 OK carrying JSON-RPC -32602 range error still auto-splits cleanly.
      let calls200 = 0;
      const prov200 = {
        getLogs: async (f) => {
          calls200 += 1;
          if (f.toBlock - f.fromBlock + 1 > 1000) {
            const err = new Error("invalid params");
            err.code = -32602;
            err.info = { responseStatus: "200 OK" };
            throw err;
          }
          return [];
        },
      };
      expect(await live.getLogsChunked(prov200, { address: "0x0" }, 0, 1500)).to.deep.equal([]);
      expect(calls200).to.be.greaterThan(1);
    });
  });
});
