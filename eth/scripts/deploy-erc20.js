#!/usr/bin/env node
"use strict";
/*
 * deploy-erc20.js — Turnkey Sepolia (and local/mainnet-guarded) ERC-20 deployment,
 * cross-repo constant re-pinning, and on-chain canary self-test toolkit for
 * SepoliaMockUSDT + HTLCPoseidonERC20.
 *
 * Zero extra npm dependencies: uses Node built-ins, eth's `ethers`, and `./poseidon/poseidon2b.js`.
 *
 * STRICT KEY HYGIENE:
 *   - Deployer private key is accepted ONLY via `--key-stdin` (preferred) or the
 *     `NOID_DEPLOY_PRIVATE_KEY` environment variable.
 *   - `--key`, `--private-key`, `--privkey` CLI flags are unconditionally rejected.
 *   - Never logs private keys and never reads wallet/secret stores.
 *
 * Subcommands:
 *   deploy-mock-usdt --rpc <url> [--key-stdin] [--from <EIP55>] [--artifacts <dir>] [--dry-run]
 *   repin-sepolia    [--usdt <EIP55>] [--htlc <EIP55>] [--code-hash <0x64hex>]
 *                    --repo <dir> [--site-repo <dir>] [--write]
 *   deploy-htlc      --rpc <url> [--key-stdin] [--from <EIP55>] [--artifacts <dir>]
 *                    [--repo <dir>] [--params <file>] [--dry-run] [--mainnet] [--allow-placeholder]
 *   canary           --rpc <url> --htlc <EIP55> --token <EIP55> [--key-stdin]
 *                    [--amount <baseUnits>] [--mint] [--timelock-secs <secs>]
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const poseidon2b = require("./poseidon/poseidon2b.js");

const CHAIN_MAINNET = 1n;
const CHAIN_SEPOLIA = 11155111n;
const CHAIN_HARDHAT = 31337n;
const CHAIN_LOCAL_ALT = 1337n;

const PLACEHOLDER_SEPOLIA_USDT = "0x5E9011a000000000000000000000000000005D70";
const PLACEHOLDER_SEPOLIA_ERC20_HTLC = "0x5E9011A00000000000000000000000000000E2C0";
const PLACEHOLDER_SEPOLIA_USDT_BYTES = "5e9011a000000000000000000000000000005d70";
const PLACEHOLDER_SEPOLIA_HTLC_BYTES = "5e9011a00000000000000000000000000000e2c0";

const CANONICAL_TOKENS = Object.freeze({
  MAINNET_USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  MAINNET_USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  SEPOLIA_USDC: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
  LOCAL_USDT: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  LOCAL_USDC: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
});

const CANARY_CLAIM_GAS_LIMIT = 800_000n;
const DEFAULT_CANARY_AMOUNT = 1_000_000n; // 1.000000 USDT/USDC (6 decimals)
const DEFAULT_CANARY_TIMELOCK_SECS = 3600;
const MIN_CANARY_TIMELOCK_SECS = 60;

const FORBIDDEN_KEY_FLAGS = Object.freeze(["--key", "--private-key", "--privkey"]);

const DEFAULT_REPO_DIR = path.resolve(__dirname, "..", "..");
const DEFAULT_ARTIFACTS_DIR = path.resolve(__dirname, "..", "artifacts");

// Minimal void-return-compatible ERC-20 ABI (matches mainnet USDT + USDC + SepoliaMockUSDT).
const ERC20_MINIMAL_ABI = Object.freeze([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function owner() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value)",
  "function transfer(address to, uint256 value)",
  "function transferFrom(address from, address to, uint256 value)",
  "function mint(address to, uint256 amount)",
]);

const HTLC_ERC20_MINIMAL_ABI = Object.freeze([
  "function MAINNET_USDT() view returns (address)",
  "function MAINNET_USDC() view returns (address)",
  "function SEPOLIA_USDT() view returns (address)",
  "function SEPOLIA_USDC() view returns (address)",
  "function LOCAL_USDT() view returns (address)",
  "function LOCAL_USDC() view returns (address)",
  "function RECOMMENDED_CLAIM_GAS_LIMIT() view returns (uint256)",
  "function isAllowedToken(address token) view returns (bool)",
  "function computeLockId(address sender, address receiver, address token, uint256 amount, bytes32 lockAddr, uint256 timelock) pure returns (bytes32)",
  "function newLock(bytes32 lockAddr, uint256 timelock, address receiver, address token, uint256 amount) returns (bytes32)",
  "function claim(bytes32 lockId, bytes32 preimage)",
  "function refund(bytes32 lockId)",
  "function getLock(bytes32 lockId) view returns (tuple(address sender, address receiver, address token, uint256 amount, bytes32 lockAddr, uint256 timelock, bool claimed, bool refunded, bytes32 preimage))",
  "event Locked(bytes32 indexed lockId, address indexed sender, address indexed receiver, address token, uint256 amount, bytes32 lockAddr, uint256 timelock)",
  "event Claimed(bytes32 indexed lockId, bytes32 preimage)",
  "event Refunded(bytes32 indexed lockId)",
]);

// =================================================================================================
// Strict validation & key hygiene helpers
// =================================================================================================

/** Reject any CLI argument attempting to pass a private key via argv. */
function assertNoForbiddenKeyFlags(argv) {
  for (const raw of argv) {
    if (typeof raw !== "string") continue;
    for (const forbidden of FORBIDDEN_KEY_FLAGS) {
      if (raw === forbidden || raw.startsWith(`${forbidden}=`)) {
        throw new Error(
          `Refusing private key flag ${forbidden} on the command line (argv leaks into shell history and ps). Use --key-stdin or the NOID_DEPLOY_PRIVATE_KEY environment variable instead.`
        );
      }
    }
  }
}

/** Validate a 32-byte secp256k1 private key without ever echoing its value in errors. */
function validatePrivateKeyHex(raw) {
  if (typeof raw !== "string") {
    throw new Error("Invalid deployer private key: expected hex string");
  }
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("Invalid deployer private key: expected exactly 32 bytes of hex");
  }
  if (/^0+$/.test(hex)) {
    throw new Error("Invalid deployer private key: all-zero key is forbidden");
  }
  const normalized = `0x${hex.toLowerCase()}`;
  try {
    new ethers.SigningKey(normalized);
  } catch {
    throw new Error("Invalid deployer private key: out of secp256k1 scalar range");
  }
  return normalized;
}

/** Read the first non-empty line from a readable stream (used for --key-stdin). */
function readStreamText(stream) {
  return new Promise((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4096) {
        reject(new Error("Stdin key input exceeded 4096 bytes"));
      }
    });
    stream.on("end", () => resolve(data));
    stream.on("error", (err) => reject(err));
  });
}

/**
 * Load deployer private key strictly from --key-stdin or NOID_DEPLOY_PRIVATE_KEY.
 * Never reads wallet/secret stores or CLI flags.
 */
async function readPrivateKey({ keyStdin = false, env = process.env, stdin = process.stdin } = {}) {
  if (keyStdin) {
    const raw = await readStreamText(stdin);
    const firstLine = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (!firstLine) {
      throw new Error("--key-stdin specified, but stdin contained no private key");
    }
    return validatePrivateKeyHex(firstLine);
  }
  const envVal = env && typeof env.NOID_DEPLOY_PRIVATE_KEY === "string" ? env.NOID_DEPLOY_PRIVATE_KEY : "";
  if (envVal.trim().length > 0) {
    return validatePrivateKeyHex(envVal);
  }
  throw new Error(
    "Missing deployer private key: pass --key-stdin (preferred) or set NOID_DEPLOY_PRIVATE_KEY"
  );
}

/** Strict EIP-55 checksum validator. Rejects ZeroAddress and optionally Sepolia placeholders. */
function assertStrictEip55Address(value, label, { rejectPlaceholders = false, rejectSepoliaUsdc = false } = {}) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${label}: invalid Ethereum address format (expected 0x + 40 hex chars)`);
  }
  let checksummed;
  try {
    checksummed = ethers.getAddress(value);
  } catch {
    throw new Error(`${label}: invalid EIP-55 checksum`);
  }
  if (checksummed !== value) {
    throw new Error(`${label}: address must be EIP-55 checksummed (expected ${checksummed})`);
  }
  if (checksummed === ethers.ZeroAddress) {
    throw new Error(`${label}: zero address (${ethers.ZeroAddress}) is forbidden`);
  }
  if (rejectPlaceholders) {
    const lower = checksummed.toLowerCase();
    if (lower === PLACEHOLDER_SEPOLIA_USDT.toLowerCase() || lower === PLACEHOLDER_SEPOLIA_ERC20_HTLC.toLowerCase()) {
      throw new Error(`${label}: refuses known Sepolia placeholder address ${checksummed}`);
    }
  }
  if (rejectSepoliaUsdc && checksummed.toLowerCase() === CANONICAL_TOKENS.SEPOLIA_USDC.toLowerCase()) {
    throw new Error(`${label}: refuses canonical SEPOLIA_USDC address ${checksummed}`);
  }
  return checksummed;
}

/** Validate 32-byte 0x-prefixed hex code hash (rejects zero hash). */
function assertCodeHash32(value, label) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label}: invalid 32-byte code hash (expected 0x + 64 hex chars)`);
  }
  const lower = value.toLowerCase();
  if (lower === `0x${"00".repeat(32)}`) {
    throw new Error(`${label}: all-zero code hash is forbidden`);
  }
  return lower;
}

function parsePositiveBigInt(value, label) {
  if (typeof value === "bigint") {
    if (value <= 0n) throw new Error(`${label}: must be > 0`);
    return value;
  }
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value.trim())) {
    throw new Error(`${label}: expected positive integer`);
  }
  return BigInt(value.trim());
}

function parsePositiveInt(value, label, min = 1) {
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`${label}: expected integer >= ${min}`);
  }
  return n;
}

// =================================================================================================
// Artifact & params.rs inspection helpers
// =================================================================================================

function loadArtifact(artifactsDir, relPath) {
  const artifactPath = path.join(artifactsDir, relPath);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Compiled artifact missing: ${artifactPath} (run 'npx hardhat compile' in eth/)`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse artifact JSON at ${artifactPath}: ${err.message}`);
  }
  if (!Array.isArray(parsed.abi)) {
    throw new Error(`Artifact ${artifactPath} is missing abi array`);
  }
  for (const field of ["bytecode", "deployedBytecode"]) {
    const val = parsed[field];
    if (typeof val !== "string" || !/^0x[0-9a-fA-F]+$/.test(val) || val.length <= 2 || val.length % 2 !== 0) {
      throw new Error(`Artifact ${artifactPath} has empty or invalid ${field}`);
    }
  }
  return {
    artifactPath,
    abi: parsed.abi,
    bytecode: parsed.bytecode,
    deployedBytecode: parsed.deployedBytecode,
    runtimeCodeHash: ethers.keccak256(parsed.deployedBytecode).toLowerCase(),
  };
}

/** Parse a fixed-length Rust byte array constant `[u8; N]` from swap-cli/src/params.rs. */
function parseRustByteArray(text, constantName, byteLen) {
  const re = new RegExp(`pub const ${constantName}\\s*:\\s*\\[u8;\\s*${byteLen}\\]\\s*=\\s*\\[([^\\]]*)\\]\\s*;`);
  const m = re.exec(text);
  if (!m) {
    throw new Error(`params.rs: ${constantName} not found as a [u8; ${byteLen}] constant`);
  }
  const tokens = m[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (tokens.length !== byteLen || !tokens.every((b) => /^0x[0-9a-fA-F]{2}$/.test(b))) {
    throw new Error(`params.rs: ${constantName} is not ${byteLen} bytes written as 0x..`);
  }
  return tokens.map((b) => b.slice(2).toLowerCase()).join("");
}

/** Parse HTLC_POSEIDON_ERC20_CODE_HASH and SEPOLIA_USDT from swap-cli/src/params.rs. */
function parseParamsRsConstants(paramsText) {
  const codeHashHex = parseRustByteArray(paramsText, "HTLC_POSEIDON_ERC20_CODE_HASH", 32);
  const sepoliaUsdtHex = parseRustByteArray(paramsText, "SEPOLIA_USDT", 20);
  return {
    codeHash: `0x${codeHashHex}`,
    codeHashHex,
    sepoliaUsdt: ethers.getAddress(`0x${sepoliaUsdtHex}`),
  };
}

function formatRustByteArray20(addr) {
  const hex = addr.slice(2).toLowerCase();
  const bytes = hex.match(/../g).map((b) => `0x${b}`);
  return `${bytes.join(", ")},`;
}

function formatRustByteArray32Rows(bareHex64) {
  const bytes = bareHex64.toLowerCase().match(/../g).map((b) => `0x${b}`);
  return [`${bytes.slice(0, 16).join(", ")},`, `${bytes.slice(16, 32).join(", ")},`];
}

/**
 * Inspect compiled HTLCPoseidonERC20 artifact (and optional source file) for the
 * SEPOLIA_USDT placeholder bytes (`5e9011a000000000000000000000000000005d70`).
 */
function detectSepoliaPlaceholder({ artifact, contractSourcePath = null }) {
  const inDeployedBytecode =
    typeof artifact?.deployedBytecode === "string" &&
    artifact.deployedBytecode.toLowerCase().includes(PLACEHOLDER_SEPOLIA_USDT_BYTES);
  const inCreationBytecode =
    typeof artifact?.bytecode === "string" &&
    artifact.bytecode.toLowerCase().includes(PLACEHOLDER_SEPOLIA_USDT_BYTES);
  let inSource = false;
  if (contractSourcePath && fs.existsSync(contractSourcePath)) {
    const src = fs.readFileSync(contractSourcePath, "utf8").toLowerCase();
    inSource = src.includes(PLACEHOLDER_SEPOLIA_USDT_BYTES);
  }
  const locations = [];
  if (inDeployedBytecode) locations.push("artifact.deployedBytecode");
  if (inCreationBytecode) locations.push("artifact.bytecode");
  if (inSource) locations.push(path.basename(contractSourcePath));
  return {
    hasPlaceholder: inDeployedBytecode || inCreationBytecode || inSource,
    inDeployedBytecode,
    inCreationBytecode,
    inSource,
    locations,
  };
}

function isLocalChain(chainId) {
  return chainId === CHAIN_HARDHAT || chainId === CHAIN_LOCAL_ALT;
}

// =================================================================================================
// Subcommand 1: deploy-mock-usdt
// =================================================================================================

async function deployMockUsdt({
  provider,
  signer = null,
  fromAddress = null,
  artifactsDir = DEFAULT_ARTIFACTS_DIR,
  dryRun = false,
}) {
  if (!provider) throw new Error("deploy-mock-usdt requires a provider (--rpc)");
  const network = await provider.getNetwork();
  const chainId = BigInt(network.chainId);

  // Unconditionally refuse Ethereum Mainnet even if --mainnet is passed.
  if (chainId === CHAIN_MAINNET) {
    throw new Error(
      "SepoliaMockUSDT is TESTNET ONLY and unconditionally refuses Ethereum mainnet (chainId 1)"
    );
  }
  if (chainId !== CHAIN_SEPOLIA && !isLocalChain(chainId)) {
    throw new Error(
      `deploy-mock-usdt supports only Sepolia (11155111) or local Hardhat (31337/1337); got chainId ${chainId}`
    );
  }

  const artifact = loadArtifact(
    artifactsDir,
    path.join("contracts", "test", "SepoliaMockUSDT.sol", "SepoliaMockUSDT.json")
  );

  const deployer = signer
    ? ethers.getAddress(await signer.getAddress())
    : assertStrictEip55Address(fromAddress, "--from");

  if (dryRun) {
    const nonce = await provider.getTransactionCount(deployer);
    const predictedContract = ethers.getCreateAddress({ from: deployer, nonce });
    const gasEstimate = await provider.estimateGas({ from: deployer, data: artifact.bytecode });
    return {
      mode: "dry-run",
      contractName: "SepoliaMockUSDT",
      contract: predictedContract,
      predictedContract,
      chainId: Number(chainId),
      deployer,
      nonce,
      gasEstimate: gasEstimate.toString(),
      nextStep: `node eth/scripts/deploy-erc20.js repin-sepolia --usdt ${predictedContract} --repo . --write`,
    };
  }

  if (!signer) {
    throw new Error("deploy-mock-usdt live deploy requires a signer (--key-stdin or NOID_DEPLOY_PRIVATE_KEY)");
  }

  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const contract = await factory.deploy();
  const deployTx = contract.deploymentTransaction();
  if (!deployTx) {
    throw new Error("SepoliaMockUSDT deployment returned no transaction handle");
  }
  const receipt = await deployTx.wait();
  const address = ethers.getAddress(await contract.getAddress());

  // Fail-closed post-deploy verification.
  const code = await provider.getCode(address);
  if (!code || code === "0x" || code.length <= 2) {
    throw new Error(`Post-deploy check failed: no runtime code at ${address}`);
  }
  const verifyContract = new ethers.Contract(address, ERC20_MINIMAL_ABI, provider);
  const decimals = await verifyContract.decimals();
  if (decimals !== 6n) {
    throw new Error(`Post-deploy check failed: expected decimals() === 6, got ${decimals}`);
  }
  const symbol = await verifyContract.symbol();
  if (symbol !== "USDT") {
    throw new Error(`Post-deploy check failed: expected symbol() === "USDT", got ${JSON.stringify(symbol)}`);
  }
  const owner = ethers.getAddress(await verifyContract.owner());
  if (owner !== deployer) {
    throw new Error(`Post-deploy check failed: expected owner() === ${deployer}, got ${owner}`);
  }

  return {
    mode: "live",
    contractName: "SepoliaMockUSDT",
    contract: address,
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    chainId: Number(chainId),
    deployer,
    symbol,
    decimals: Number(decimals),
    owner,
    gasUsed: receipt.gasUsed.toString(),
    nextStep: `node eth/scripts/deploy-erc20.js repin-sepolia --usdt ${address} --repo . --write`,
  };
}

// =================================================================================================
// Subcommand 2: repin-sepolia
// =================================================================================================

function replaceExact(text, regex, replacer, expectedCount, description) {
  if (!regex.global) {
    throw new Error(`Internal error: regex for ${description} must have global flag`);
  }
  if (typeof replacer !== "function") {
    throw new Error(`Internal error: replacer for ${description} must be a function`);
  }
  let count = 0;
  const next = text.replace(regex, (...args) => {
    count += 1;
    return replacer(...args);
  });
  if (count !== expectedCount) {
    throw new Error(
      `Fail-closed repin mismatch for ${description}: expected ${expectedCount} match(es), found ${count}`
    );
  }
  return next;
}

const wrapReplace = (val) => (_, pre, post) => `${pre}${val}${post}`;

function planRepoEdits({ repoDir, siteRepoDir, usdt, htlc, codeHash }) {
  // Ordered map: absolutePath -> { absPath, relPath, repoLabel, original, current, edits, checkUsdtResidual, checkHtlcResidual }
  const files = new Map();

  function openTarget(baseDir, relPath, repoLabel) {
    const absPath = path.join(baseDir, relPath);
    if (files.has(absPath)) return files.get(absPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Expected target file not found (${repoLabel}): ${absPath}`);
    }
    const original = fs.readFileSync(absPath, "utf8");
    const entry = {
      absPath,
      relPath,
      repo: repoLabel,
      original,
      current: original,
      edits: [],
      checkUsdtResidual: false,
      checkHtlcResidual: false,
    };
    files.set(absPath, entry);
    return entry;
  }

  if (usdt) {
    // 1. eth/contracts/HTLCPoseidonERC20.sol
    {
      const f = openTarget(repoDir, path.join("eth", "contracts", "HTLCPoseidonERC20.sol"), "repo");
      f.current = f.current.replace(
        /^([ \t]*)\/\/ TODO\(sepolia-deploy\):[^\r\n]*(\r?\n)(?=[ \t]*address public constant SEPOLIA_USDT\s*=)/m,
        (_, indent, eol) => `${indent}/// @notice Deployed Sepolia Mock Tether USD (USDT, 6 decimals, void-return ERC-20).${eol}`
      );
      f.current = replaceExact(
        f.current,
        /(address public constant SEPOLIA_USDT\s*=\s*)0x[0-9a-fA-F]{40}(;)/g,
        wrapReplace(usdt),
        1,
        "eth/contracts/HTLCPoseidonERC20.sol SEPOLIA_USDT"
      );
      f.edits.push(`SEPOLIA_USDT -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 2. swap-cli/src/params.rs
    {
      const f = openTarget(repoDir, path.join("swap-cli", "src", "params.rs"), "repo");
      f.current = f.current.replace(
        /^\/\/ TODO\(sepolia-deploy\):[^\r\n]*\r?\n(?=\/\/\/ Sepolia Tether USD)/m,
        ""
      );
      f.current = replaceExact(
        f.current,
        /(\/\/\/ Sepolia Tether USD \(USDT, 6 decimals\): `)0x[0-9a-fA-F]{40}(`\.)/g,
        wrapReplace(usdt),
        1,
        "swap-cli/src/params.rs SEPOLIA_USDT doc comment"
      );
      const usdtRustBytes = formatRustByteArray20(usdt);
      f.current = replaceExact(
        f.current,
        /(pub const SEPOLIA_USDT:\s*\[u8;\s*20\]\s*=\s*\[)([^\]]*)(\];)/g,
        (m, pre, body, post) => {
          const tokens = body
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          if (tokens.length !== 20 || !tokens.every((b) => /^0x[0-9a-fA-F]{2}$/.test(b))) {
            throw new Error("swap-cli/src/params.rs: SEPOLIA_USDT body is not 20 0x.. bytes");
          }
          const eol = body.includes("\r\n") ? "\r\n" : "\n";
          return `${pre}${eol}    ${usdtRustBytes}${eol}${post}`;
        },
        1,
        "swap-cli/src/params.rs SEPOLIA_USDT [u8; 20]"
      );
      f.current = replaceExact(
        f.current,
        /(assert_eq!\(\s*SEPOLIA_USDT,\s*hex20\(")0x[0-9a-fA-F]{40}("\)\s*\);)/g,
        wrapReplace(usdt),
        1,
        "swap-cli/src/params.rs SEPOLIA_USDT unit test"
      );
      f.edits.push(`SEPOLIA_USDT ([u8; 20] + doc + test) -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 3. eth/scripts/live.js
    {
      const f = openTarget(repoDir, path.join("eth", "scripts", "live.js"), "repo");
      f.current = replaceExact(
        f.current,
        /("11155111":\s*\{\r?\n[ \t]*usdt:\s*ethers\.getAddress\(")0x[0-9a-fA-F]{40}("\),)/g,
        wrapReplace(usdt),
        1,
        "eth/scripts/live.js ALLOWED_ERC20_TOKENS[11155111].usdt"
      );
      f.edits.push(`ALLOWED_ERC20_TOKENS[11155111].usdt -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 4. ui/app/lib/swapform.js
    {
      const f = openTarget(repoDir, path.join("ui", "app", "lib", "swapform.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(USDT: Object\.freeze\(\{ asset: "USDT", symbol: "USDT", decimals: 6, isErc20: true, token: ")0x[0-9a-fA-F]{40}(", issuer: "Tether", pinnedContract: PINNED_ERC20_CONTRACT\.sepolia,[^\r\n]*?\}\)),(?:[ \t]*\/\/[ \t]*TODO\(sepolia-deploy\))?/g,
        (_, pre, post) => `${pre}${usdt}${post},`,
        1,
        "ui/app/lib/swapform.js ASSET_SPECS.sepolia.USDT.token"
      );
      f.edits.push(`ASSET_SPECS.sepolia.USDT.token -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 5. ui/app/test/erc20-backend.test.js
    {
      const f = openTarget(repoDir, path.join("ui", "app", "test", "erc20-backend.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const SEPOLIA_USDT\s*=\s*")0x[0-9a-fA-F]{40}(";)/g,
        wrapReplace(usdt),
        1,
        "ui/app/test/erc20-backend.test.js SEPOLIA_USDT"
      );
      f.edits.push(`SEPOLIA_USDT -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 6. eth/test/live-erc20.test.js
    {
      const f = openTarget(repoDir, path.join("eth", "test", "live-erc20.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(expect\(live\.allowedErc20Tokens\(11155111\)\)\.to\.deep\.equal\(\{\r?\n[ \t]*usdt:\s*")0x[0-9a-fA-F]{40}(",)/g,
        wrapReplace(usdt),
        1,
        "eth/test/live-erc20.test.js allowedErc20Tokens(11155111).usdt"
      );
      f.edits.push(`allowedErc20Tokens(11155111).usdt -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 7. eth/test/HTLCPoseidonERC20.test.js
    {
      const f = openTarget(repoDir, path.join("eth", "test", "HTLCPoseidonERC20.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /([ \t]*SEPOLIA_USDT:\s*")0x[0-9a-fA-F]{40}(",)/g,
        wrapReplace(usdt),
        1,
        "eth/test/HTLCPoseidonERC20.test.js EXPECTED_CONSTANTS.SEPOLIA_USDT"
      );
      f.edits.push(`EXPECTED_CONSTANTS.SEPOLIA_USDT -> ${usdt}`);
      f.checkUsdtResidual = true;
    }

    // 8. Optional --site-repo
    if (siteRepoDir) {
      const codec = openTarget(siteRepoDir, path.join("js", "invite-codec.js"), "site-repo");
      codec.current = codec.current.replace(
        /^[ \t]*\/\/ TODO\(sepolia-deploy\):[^\r\n]*\r?\n(?=[ \t]*token:\s*"0x[0-9a-fA-F]{40}",)/m,
        ""
      );
      codec.current = replaceExact(
        codec.current,
        /(network:\s*"sepolia",\r?\n[ \t]*asset:\s*"USDT",[\s\S]{0,300}?[ \t]*token:\s*")0x[0-9a-fA-F]{40}(",)/g,
        wrapReplace(usdt),
        1,
        "site-repo js/invite-codec.js ASSET_SPECS.sepolia.USDT.token"
      );
      codec.edits.push(`ASSET_SPECS.sepolia.USDT.token -> ${usdt}`);
      codec.checkUsdtResidual = true;

      const codecTest = openTarget(siteRepoDir, path.join("test", "invite-codec.test.js"), "site-repo");
      codecTest.current = replaceExact(
        codecTest.current,
        /(assert\.equal\(ASSET_SPECS\.sepolia\.USDT\.token,\s*")0x[0-9a-fA-F]{40}("\);)/g,
        wrapReplace(usdt),
        1,
        "site-repo test/invite-codec.test.js ASSET_SPECS.sepolia.USDT.token"
      );
      codecTest.edits.push(`ASSET_SPECS.sepolia.USDT.token -> ${usdt}`);
      codecTest.checkUsdtResidual = true;
    }
  }

  if (codeHash) {
    const bareHex = codeHash.slice(2);
    const shortPrefix = `0x${bareHex.slice(0, 8)}`;
    const shortSuffix5 = bareHex.slice(-5);
    const shortSuffix6 = bareHex.slice(-6);

    // 1. swap-cli/src/params.rs
    {
      const f = openTarget(repoDir, path.join("swap-cli", "src", "params.rs"), "repo");
      f.current = replaceExact(
        f.current,
        /(solc 0\.8\.24, optimizer 200, `cancun`\), `)0x[0-9a-fA-F]{8}\.\.[0-9a-fA-F]{5}(`\. The code hash for ERC-20)/g,
        wrapReplace(`${shortPrefix}..${shortSuffix5}`),
        1,
        "swap-cli/src/params.rs HTLC_POSEIDON_ERC20_CODE_HASH doc short hash"
      );
      const [row1, row2] = formatRustByteArray32Rows(bareHex);
      f.current = replaceExact(
        f.current,
        /(pub const HTLC_POSEIDON_ERC20_CODE_HASH:\s*\[u8;\s*32\]\s*=\s*\[)([^\]]*)(\];)/g,
        (m, pre, body, post) => {
          const tokens = body
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          if (tokens.length !== 32 || !tokens.every((b) => /^0x[0-9a-fA-F]{2}$/.test(b))) {
            throw new Error("swap-cli/src/params.rs: HTLC_POSEIDON_ERC20_CODE_HASH body is not 32 0x.. bytes");
          }
          const eol = body.includes("\r\n") ? "\r\n" : "\n";
          return `${pre}${eol}    ${row1}${eol}    ${row2}${eol}${post}`;
        },
        1,
        "swap-cli/src/params.rs HTLC_POSEIDON_ERC20_CODE_HASH [u8; 32]"
      );
      f.current = replaceExact(
        f.current,
        /(assert_eq!\(\s*hex::encode\(HTLC_POSEIDON_ERC20_CODE_HASH\),\s*")[0-9a-fA-F]{64}("\s*\);)/g,
        wrapReplace(bareHex),
        1,
        "swap-cli/src/params.rs HTLC_POSEIDON_ERC20_CODE_HASH unit test"
      );
      f.edits.push(`HTLC_POSEIDON_ERC20_CODE_HASH ([u8; 32] + doc + test) -> ${codeHash}`);
    }

    // 2. desktop/scripts/codehash-check.js
    {
      const f = openTarget(repoDir, path.join("desktop", "scripts", "codehash-check.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const POSEIDON_ERC20_PIN\s*=\s*")[0-9a-fA-F]{64}(";)/g,
        wrapReplace(bareHex),
        1,
        "desktop/scripts/codehash-check.js POSEIDON_ERC20_PIN"
      );
      f.edits.push(`POSEIDON_ERC20_PIN -> ${bareHex}`);
    }

    // 3. desktop/test/codehash.test.js
    {
      const f = openTarget(repoDir, path.join("desktop", "test", "codehash.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(assert\.equal\(POSEIDON_ERC20_PIN,\s*")[0-9a-fA-F]{64}("\);)/g,
        wrapReplace(bareHex),
        1,
        "desktop/test/codehash.test.js POSEIDON_ERC20_PIN"
      );
      f.edits.push(`POSEIDON_ERC20_PIN assertion -> ${bareHex}`);
    }

    // 4. ui/app/lib/swapform.js
    {
      const f = openTarget(repoDir, path.join("ui", "app", "lib", "swapform.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const HTLC_POSEIDON_ERC20_CODE_HASH_HEX\s*=\s*")[0-9a-fA-F]{64}(";)/g,
        wrapReplace(bareHex),
        1,
        "ui/app/lib/swapform.js HTLC_POSEIDON_ERC20_CODE_HASH_HEX"
      );
      f.edits.push(`HTLC_POSEIDON_ERC20_CODE_HASH_HEX -> ${bareHex}`);
    }

    // 5. ui/app/test/erc20-backend.test.js
    {
      const f = openTarget(repoDir, path.join("ui", "app", "test", "erc20-backend.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const ERC20_CODE_HASH\s*=\s*")0x[0-9a-fA-F]{64}(";)/g,
        wrapReplace(codeHash),
        1,
        "ui/app/test/erc20-backend.test.js ERC20_CODE_HASH"
      );
      f.edits.push(`ERC20_CODE_HASH -> ${codeHash}`);
    }

    // 6. eth/test/live-erc20.test.js
    {
      const f = openTarget(repoDir, path.join("eth", "test", "live-erc20.test.js"), "repo");
      f.current = f.current.replace(
        /(HTLCPoseidonERC20 \(codeHash )0x[0-9a-fA-F]{8}\.\.\.[0-9a-fA-F]{6}(\))/,
        (_, pre, post) => `${pre}${shortPrefix}...${shortSuffix6}${post}`
      );
      f.current = replaceExact(
        f.current,
        /(const PINNED_ERC20_HASH\s*=\s*")0x[0-9a-fA-F]{64}(";)/g,
        wrapReplace(codeHash),
        1,
        "eth/test/live-erc20.test.js PINNED_ERC20_HASH"
      );
      f.edits.push(`PINNED_ERC20_HASH -> ${codeHash}`);
    }

    // 7. eth/test/HTLCPoseidonERC20.test.js
    {
      const f = openTarget(repoDir, path.join("eth", "test", "HTLCPoseidonERC20.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const PINNED_ERC20_CODE_HASH\s*=\s*")0x[0-9a-fA-F]{64}(";)/g,
        wrapReplace(codeHash),
        1,
        "eth/test/HTLCPoseidonERC20.test.js PINNED_ERC20_CODE_HASH"
      );
      f.edits.push(`PINNED_ERC20_CODE_HASH -> ${codeHash}`);
    }

    // 8. Optional --site-repo
    if (siteRepoDir) {
      const codec = openTarget(siteRepoDir, path.join("js", "invite-codec.js"), "site-repo");
      codec.current = replaceExact(
        codec.current,
        /(export const ERC20_HTLC_CODE_HASH\s*=\s*")0x[0-9a-fA-F]{64}(";)/g,
        wrapReplace(codeHash),
        1,
        "site-repo js/invite-codec.js ERC20_HTLC_CODE_HASH"
      );
      codec.edits.push(`ERC20_HTLC_CODE_HASH -> ${codeHash}`);

      const codecTest = openTarget(siteRepoDir, path.join("test", "invite-codec.test.js"), "site-repo");
      codecTest.current = replaceExact(
        codecTest.current,
        /(assert\.equal\(\s*ERC20_HTLC_CODE_HASH,\s*")0x[0-9a-fA-F]{64}(",?\s*\);)/g,
        wrapReplace(codeHash),
        1,
        "site-repo test/invite-codec.test.js ERC20_HTLC_CODE_HASH"
      );
      codecTest.edits.push(`ERC20_HTLC_CODE_HASH assertion -> ${codeHash}`);
    }
  }

  if (htlc) {
    // 1. ui/app/lib/swapform.js
    {
      const f = openTarget(repoDir, path.join("ui", "app", "lib", "swapform.js"), "repo");
      f.current = f.current.replace(
        /; sepolia placeholder TODO\(sepolia-deploy\);/,
        "; sepolia is pinned to the deployed Sepolia HTLCPoseidonERC20;"
      );
      f.current = replaceExact(
        f.current,
        /(const PINNED_ERC20_CONTRACT = Object\.freeze\(\{\r?\n[ \t]*sepolia:\s*")0x[0-9a-fA-F]{40}(",)(?:[ \t]*\/\/[ \t]*TODO\(sepolia-deploy\))?/g,
        wrapReplace(htlc),
        1,
        "ui/app/lib/swapform.js PINNED_ERC20_CONTRACT.sepolia"
      );
      f.edits.push(`PINNED_ERC20_CONTRACT.sepolia -> ${htlc}`);
      f.checkHtlcResidual = true;
    }

    // 2. ui/app/test/erc20-backend.test.js
    {
      const f = openTarget(repoDir, path.join("ui", "app", "test", "erc20-backend.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const SEPOLIA_ERC20_HTLC\s*=\s*")0x[0-9a-fA-F]{40}(";)/g,
        wrapReplace(htlc),
        1,
        "ui/app/test/erc20-backend.test.js SEPOLIA_ERC20_HTLC"
      );
      f.edits.push(`SEPOLIA_ERC20_HTLC -> ${htlc}`);
      f.checkHtlcResidual = true;
    }

    // 3. Optional --site-repo
    if (siteRepoDir) {
      const codec = openTarget(siteRepoDir, path.join("js", "invite-codec.js"), "site-repo");
      codec.current = codec.current.replace(
        /^[ \t]*\/\/ TODO\(sepolia-deploy\):[^\r\n]*\r?\n(?=[ \t]*pinnedErc20Contract:\s*"0x[0-9a-fA-F]{40}",)/m,
        ""
      );
      codec.current = replaceExact(
        codec.current,
        /([ \t]*pinnedErc20Contract:\s*")0x[0-9a-fA-F]{40}(",)/g,
        wrapReplace(htlc),
        1,
        "site-repo js/invite-codec.js NETWORK_SPECS.sepolia.pinnedErc20Contract"
      );
      codec.edits.push(`NETWORK_SPECS.sepolia.pinnedErc20Contract -> ${htlc}`);
      codec.checkHtlcResidual = true;

      const codecTest = openTarget(siteRepoDir, path.join("test", "invite-codec.test.js"), "site-repo");
      codecTest.current = replaceExact(
        codecTest.current,
        /(assert\.equal\(ASSET_SPECS\.sepolia\.USDT\.pinnedContract,\s*")0x[0-9a-fA-F]{40}("\);)/g,
        wrapReplace(htlc),
        1,
        "site-repo test/invite-codec.test.js ASSET_SPECS.sepolia.USDT.pinnedContract"
      );
      codecTest.current = replaceExact(
        codecTest.current,
        /(assert\.equal\(ASSET_SPECS\.sepolia\.USDC\.pinnedContract,\s*")0x[0-9a-fA-F]{40}("\);)/g,
        wrapReplace(htlc),
        1,
        "site-repo test/invite-codec.test.js ASSET_SPECS.sepolia.USDC.pinnedContract"
      );
      codecTest.edits.push(`ASSET_SPECS.sepolia.{USDT,USDC}.pinnedContract -> ${htlc}`);
      codecTest.checkHtlcResidual = true;
    }
  }

  // Post-plan residual placeholder guard (fail-closed before writing anything).
  for (const entry of files.values()) {
    const lower = entry.current.toLowerCase();
    if (entry.checkUsdtResidual) {
      if (lower.includes(PLACEHOLDER_SEPOLIA_USDT_BYTES) || lower.includes("0x5e, 0x90, 0x11, 0xa0")) {
        throw new Error(`Residual SEPOLIA_USDT placeholder still present in ${entry.relPath} after repin`);
      }
    }
    if (entry.checkHtlcResidual) {
      if (lower.includes(PLACEHOLDER_SEPOLIA_HTLC_BYTES)) {
        throw new Error(`Residual SEPOLIA_ERC20_HTLC placeholder still present in ${entry.relPath} after repin`);
      }
    }
  }

  return [...files.values()];
}

function repinSepolia({
  usdt = null,
  htlc = null,
  codeHash = null,
  repoDir = DEFAULT_REPO_DIR,
  siteRepoDir = null,
  write = false,
}) {
  if (!usdt && !htlc && !codeHash) {
    throw new Error("repin-sepolia requires at least one of --usdt, --htlc, or --code-hash");
  }
  const validUsdt = usdt
    ? assertStrictEip55Address(usdt, "--usdt", { rejectPlaceholders: true, rejectSepoliaUsdc: true })
    : null;
  const validHtlc = htlc
    ? assertStrictEip55Address(htlc, "--htlc", { rejectPlaceholders: true, rejectSepoliaUsdc: true })
    : null;
  if (validUsdt && validHtlc && validUsdt === validHtlc) {
    throw new Error("--usdt and --htlc must not be the same address");
  }
  const validCodeHash = codeHash ? assertCodeHash32(codeHash, "--code-hash") : null;

  const resolvedRepo = path.resolve(repoDir);
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    throw new Error(`--repo directory does not exist: ${resolvedRepo}`);
  }
  const resolvedSiteRepo = siteRepoDir ? path.resolve(siteRepoDir) : null;
  if (resolvedSiteRepo && (!fs.existsSync(resolvedSiteRepo) || !fs.statSync(resolvedSiteRepo).isDirectory())) {
    throw new Error(`--site-repo directory does not exist: ${resolvedSiteRepo}`);
  }

  const planned = planRepoEdits({
    repoDir: resolvedRepo,
    siteRepoDir: resolvedSiteRepo,
    usdt: validUsdt,
    htlc: validHtlc,
    codeHash: validCodeHash,
  });

  const summaryFiles = [];
  let updatedCount = 0;
  let unchangedCount = 0;

  for (const entry of planned) {
    const changed = entry.current !== entry.original;
    if (changed) {
      updatedCount += 1;
      if (write) {
        fs.writeFileSync(entry.absPath, entry.current, "utf8");
      }
    } else {
      unchangedCount += 1;
    }
    summaryFiles.push({
      repo: entry.repo,
      path: entry.relPath,
      changed,
      edits: entry.edits,
    });
  }

  return {
    mode: write ? "write" : "dry-run",
    usdt: validUsdt,
    htlc: validHtlc,
    codeHash: validCodeHash,
    repoDir: resolvedRepo,
    siteRepoDir: resolvedSiteRepo,
    updatedCount,
    unchangedCount,
    files: summaryFiles,
  };
}

// =================================================================================================
// Subcommand 3: deploy-htlc
// =================================================================================================

async function deployHtlc({
  provider,
  signer = null,
  fromAddress = null,
  artifactsDir = DEFAULT_ARTIFACTS_DIR,
  repoDir = DEFAULT_REPO_DIR,
  paramsPath = null,
  dryRun = false,
  mainnet = false,
  allowPlaceholder = false,
}) {
  if (!provider) throw new Error("deploy-htlc requires a provider (--rpc)");
  const network = await provider.getNetwork();
  const chainId = BigInt(network.chainId);

  if (chainId === CHAIN_MAINNET && !mainnet) {
    throw new Error("Refusing Ethereum mainnet (chainId 1) HTLCPoseidonERC20 deploy without explicit --mainnet");
  }
  if (chainId !== CHAIN_MAINNET && chainId !== CHAIN_SEPOLIA && !isLocalChain(chainId)) {
    throw new Error(
      `Unsupported chainId ${chainId}: HTLCPoseidonERC20 allowlist supports only mainnet (1), Sepolia (11155111), and local Hardhat (31337/1337)`
    );
  }

  const artifact = loadArtifact(
    artifactsDir,
    path.join("contracts", "HTLCPoseidonERC20.sol", "HTLCPoseidonERC20.json")
  );

  const contractSourcePath = path.join(repoDir, "eth", "contracts", "HTLCPoseidonERC20.sol");
  const placeholder = detectSepoliaPlaceholder({ artifact, contractSourcePath });

  if ((chainId === CHAIN_SEPOLIA || chainId === CHAIN_MAINNET) && placeholder.hasPlaceholder && !allowPlaceholder) {
    throw new Error(
      `Refusing HTLCPoseidonERC20 deploy on chainId ${chainId}: SEPOLIA_USDT is still the placeholder ${PLACEHOLDER_SEPOLIA_USDT} (detected in ${placeholder.locations.join(", ")}). Deploy SepoliaMockUSDT, run repin-sepolia --usdt <addr> --write, recompile, and repin --code-hash first (or pass --allow-placeholder to override).`
    );
  }

  const resolvedParamsPath = paramsPath || path.join(repoDir, "swap-cli", "src", "params.rs");
  if (!fs.existsSync(resolvedParamsPath)) {
    throw new Error(`params.rs not found at ${resolvedParamsPath}`);
  }
  const params = parseParamsRsConstants(fs.readFileSync(resolvedParamsPath, "utf8"));

  if (artifact.runtimeCodeHash !== params.codeHash) {
    throw new Error(
      `HTLCPoseidonERC20 artifact runtime code hash (${artifact.runtimeCodeHash}) does not match HTLC_POSEIDON_ERC20_CODE_HASH in params.rs (${params.codeHash}). Re-pin params.rs before deploying.`
    );
  }

  const deployer = signer
    ? ethers.getAddress(await signer.getAddress())
    : assertStrictEip55Address(fromAddress, "--from");

  if (dryRun) {
    const nonce = await provider.getTransactionCount(deployer);
    const predictedContract = ethers.getCreateAddress({ from: deployer, nonce });
    const gasEstimate = await provider.estimateGas({ from: deployer, data: artifact.bytecode });
    return {
      mode: "dry-run",
      contractName: "HTLCPoseidonERC20",
      contract: predictedContract,
      predictedContract,
      chainId: Number(chainId),
      deployer,
      nonce,
      gasEstimate: gasEstimate.toString(),
      codeHash: artifact.runtimeCodeHash,
      paramsCodeHash: params.codeHash,
      placeholderDetected: placeholder.hasPlaceholder,
    };
  }

  if (!signer) {
    throw new Error("deploy-htlc live deploy requires a signer (--key-stdin or NOID_DEPLOY_PRIVATE_KEY)");
  }

  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const contract = await factory.deploy();
  const deployTx = contract.deploymentTransaction();
  if (!deployTx) {
    throw new Error("HTLCPoseidonERC20 deployment returned no transaction handle");
  }
  const receipt = await deployTx.wait();
  const address = ethers.getAddress(await contract.getAddress());

  // Post-deploy verification 1: runtime bytecode hash matches compiled artifact.
  const onchainCode = await provider.getCode(address);
  if (!onchainCode || onchainCode === "0x" || onchainCode.length <= 2) {
    throw new Error(`Post-deploy check failed: no runtime code at ${address}`);
  }
  const onchainCodeHash = ethers.keccak256(onchainCode).toLowerCase();
  if (onchainCodeHash !== artifact.runtimeCodeHash) {
    throw new Error(
      `Post-deploy check failed: keccak256(eth_getCode(${address})) = ${onchainCodeHash} !== artifact deployedBytecode hash ${artifact.runtimeCodeHash}`
    );
  }

  // Post-deploy verification 2: matches HTLC_POSEIDON_ERC20_CODE_HASH in swap-cli/src/params.rs.
  if (onchainCodeHash !== params.codeHash) {
    throw new Error(
      `Post-deploy check failed: on-chain code hash ${onchainCodeHash} !== params.rs HTLC_POSEIDON_ERC20_CODE_HASH ${params.codeHash}`
    );
  }

  // Post-deploy verification 3: on-chain isAllowedToken(usdt), isAllowedToken(usdc), isAllowedToken(0).
  const verifyContract = new ethers.Contract(address, HTLC_ERC20_MINIMAL_ABI, provider);
  let expectedUsdt;
  let expectedUsdc;
  if (chainId === CHAIN_MAINNET) {
    expectedUsdt = CANONICAL_TOKENS.MAINNET_USDT;
    expectedUsdc = CANONICAL_TOKENS.MAINNET_USDC;
  } else if (chainId === CHAIN_SEPOLIA) {
    expectedUsdt = params.sepoliaUsdt;
    expectedUsdc = CANONICAL_TOKENS.SEPOLIA_USDC;
    const onchainSepoliaUsdt = ethers.getAddress(await verifyContract.SEPOLIA_USDT());
    if (onchainSepoliaUsdt !== expectedUsdt) {
      throw new Error(
        `Post-deploy check failed: on-chain SEPOLIA_USDT() (${onchainSepoliaUsdt}) !== params.rs SEPOLIA_USDT (${expectedUsdt})`
      );
    }
  } else {
    expectedUsdt = CANONICAL_TOKENS.LOCAL_USDT;
    expectedUsdc = CANONICAL_TOKENS.LOCAL_USDC;
  }

  const usdtAllowed = await verifyContract.isAllowedToken(expectedUsdt);
  const usdcAllowed = await verifyContract.isAllowedToken(expectedUsdc);
  const zeroAllowed = await verifyContract.isAllowedToken(ethers.ZeroAddress);

  if (usdtAllowed !== true) {
    throw new Error(`Post-deploy check failed: isAllowedToken(${expectedUsdt}) returned ${usdtAllowed}`);
  }
  if (usdcAllowed !== true) {
    throw new Error(`Post-deploy check failed: isAllowedToken(${expectedUsdc}) returned ${usdcAllowed}`);
  }
  if (zeroAllowed !== false) {
    throw new Error(`Post-deploy check failed: isAllowedToken(ZeroAddress) returned ${zeroAllowed}`);
  }

  return {
    mode: "live",
    contractName: "HTLCPoseidonERC20",
    contract: address,
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    chainId: Number(chainId),
    deployer,
    codeHash: onchainCodeHash,
    paramsCodeHash: params.codeHash,
    gasUsed: receipt.gasUsed.toString(),
    allowedTokens: {
      usdt: expectedUsdt,
      usdc: expectedUsdc,
    },
    nextStep:
      chainId === CHAIN_SEPOLIA
        ? `node eth/scripts/deploy-erc20.js repin-sepolia --htlc ${address} --repo . --write`
        : null,
  };
}

// =================================================================================================
// Subcommand 4: canary
// =================================================================================================

async function runCanary({
  provider,
  signer,
  htlc,
  token,
  amount = DEFAULT_CANARY_AMOUNT,
  mint = false,
  timelockSecs = DEFAULT_CANARY_TIMELOCK_SECS,
}) {
  if (!provider) throw new Error("canary requires a provider (--rpc)");
  if (!signer) throw new Error("canary requires a signer (--key-stdin or NOID_DEPLOY_PRIVATE_KEY)");

  const network = await provider.getNetwork();
  const chainId = BigInt(network.chainId);

  // Unconditionally refuse Ethereum Mainnet even if --mainnet is passed.
  if (chainId === CHAIN_MAINNET) {
    throw new Error("canary self-test is TESTNET/LOCAL ONLY and unconditionally refuses Ethereum mainnet (chainId 1)");
  }
  if (chainId !== CHAIN_SEPOLIA && !isLocalChain(chainId)) {
    throw new Error(
      `canary supports only Sepolia (11155111) or local Hardhat (31337/1337); got chainId ${chainId}`
    );
  }

  const htlcAddr = assertStrictEip55Address(htlc, "--htlc");
  const tokenAddr = assertStrictEip55Address(token, "--token");
  if (htlcAddr === tokenAddr) {
    throw new Error("--htlc and --token must not be the same address");
  }
  const amountBig = parsePositiveBigInt(amount, "--amount");
  const timelockSecsInt = parsePositiveInt(timelockSecs, "--timelock-secs", MIN_CANARY_TIMELOCK_SECS);

  const [htlcCode, tokenCode] = await Promise.all([provider.getCode(htlcAddr), provider.getCode(tokenAddr)]);
  if (!htlcCode || htlcCode === "0x") {
    throw new Error(`No contract code found at --htlc ${htlcAddr}`);
  }
  if (!tokenCode || tokenCode === "0x") {
    throw new Error(`No contract code found at --token ${tokenAddr}`);
  }

  const deployer = ethers.getAddress(await signer.getAddress());
  const htlcContract = new ethers.Contract(htlcAddr, HTLC_ERC20_MINIMAL_ABI, signer);
  const tokenContract = new ethers.Contract(tokenAddr, ERC20_MINIMAL_ABI, signer);

  const allowed = await htlcContract.isAllowedToken(tokenAddr);
  if (allowed !== true) {
    throw new Error(`Token ${tokenAddr} is NOT allowlisted on HTLC ${htlcAddr} (chainId ${chainId})`);
  }

  // Fresh ephemeral 32-byte secret and its Parano1d Poseidon2b address lockAddr = Addr(secret).
  const secretBuf = crypto.randomBytes(32);
  const secretHex = `0x${secretBuf.toString("hex")}`;
  const lockAddrBuf = poseidon2b.addr(secretBuf);
  const lockAddrHex = `0x${lockAddrBuf.toString("hex")}`;

  let mintTxHash = null;
  if (mint) {
    const mintTx = await tokenContract.mint(deployer, amountBig);
    const mintReceipt = await mintTx.wait();
    mintTxHash = mintReceipt.hash;
  }

  const balanceBefore = await tokenContract.balanceOf(deployer);
  if (balanceBefore < amountBig) {
    throw new Error(
      `Insufficient token balance for canary: have ${balanceBefore}, need ${amountBig} (pass --mint on MockUSDT if owner)`
    );
  }

  // Mainnet-USDT-safe approve: reset non-zero allowance to 0 first, then approve exact amount.
  const existingAllowance = await tokenContract.allowance(deployer, htlcAddr);
  let resetApproveTxHash = null;
  if (existingAllowance > 0n) {
    const resetTx = await tokenContract.approve(htlcAddr, 0n);
    const resetReceipt = await resetTx.wait();
    resetApproveTxHash = resetReceipt.hash;
  }
  const approveTx = await tokenContract.approve(htlcAddr, amountBig);
  const approveReceipt = await approveTx.wait();

  const latestBlock = await provider.getBlock("latest");
  const timelock = BigInt(latestBlock.timestamp) + BigInt(timelockSecsInt);
  const lockId = await htlcContract.computeLockId(deployer, deployer, tokenAddr, amountBig, lockAddrHex, timelock);

  const lockTx = await htlcContract.newLock(lockAddrHex, timelock, deployer, tokenAddr, amountBig);
  const lockReceipt = await lockTx.wait();

  // Verify lock state on-chain before claiming.
  const lockState = await htlcContract.getLock(lockId);
  if (
    ethers.getAddress(lockState.sender) !== deployer ||
    ethers.getAddress(lockState.receiver) !== deployer ||
    ethers.getAddress(lockState.token) !== tokenAddr ||
    lockState.amount !== amountBig ||
    lockState.lockAddr.toLowerCase() !== lockAddrHex.toLowerCase() ||
    lockState.timelock !== timelock ||
    lockState.claimed !== false ||
    lockState.refunded !== false
  ) {
    throw new Error(`getLock(${lockId}) state mismatch after newLock`);
  }

  const balanceAfterLock = await tokenContract.balanceOf(deployer);
  if (balanceAfterLock !== balanceBefore - amountBig) {
    throw new Error(
      `Unexpected deployer token balance after newLock: expected ${balanceBefore - amountBig}, got ${balanceAfterLock}`
    );
  }

  // Claim with explicit gasLimit = 800,000n (RECOMMENDED_CLAIM_GAS_LIMIT).
  const claimTx = await htlcContract.claim(lockId, secretHex, { gasLimit: CANARY_CLAIM_GAS_LIMIT });
  const claimReceipt = await claimTx.wait();

  // Verify Claimed event with matching lockId and preimage === secret.
  let claimedEvent = null;
  for (const log of claimReceipt.logs) {
    if (log.address && ethers.getAddress(log.address) !== htlcAddr) continue;
    try {
      const parsed = htlcContract.interface.parseLog(log);
      if (parsed && parsed.name === "Claimed") {
        claimedEvent = parsed;
        break;
      }
    } catch {
      // Ignore non-HTLC logs (e.g. ERC-20 Transfer event).
    }
  }
  if (!claimedEvent) {
    throw new Error(`Claimed event missing in claim tx ${claimReceipt.hash}`);
  }
  if (claimedEvent.args.lockId.toLowerCase() !== lockId.toLowerCase()) {
    throw new Error(`Claimed event lockId mismatch: got ${claimedEvent.args.lockId}, expected ${lockId}`);
  }
  if (claimedEvent.args.preimage.toLowerCase() !== secretHex.toLowerCase()) {
    throw new Error("Claimed event preimage does not match ephemeral canary secret");
  }

  if (claimReceipt.gasUsed >= CANARY_CLAIM_GAS_LIMIT) {
    throw new Error(
      `Canary claim gasUsed (${claimReceipt.gasUsed}) was not strictly below ${CANARY_CLAIM_GAS_LIMIT}`
    );
  }

  const postLockState = await htlcContract.getLock(lockId);
  if (postLockState.claimed !== true || postLockState.preimage.toLowerCase() !== secretHex.toLowerCase()) {
    throw new Error(`getLock(${lockId}) did not record claimed=true and preimage after claim`);
  }

  const balanceAfterClaim = await tokenContract.balanceOf(deployer);
  if (balanceAfterClaim !== balanceBefore) {
    throw new Error(
      `Balance conservation failed for self-swap canary: before=${balanceBefore}, after=${balanceAfterClaim}`
    );
  }

  return {
    ok: true,
    chainId: Number(chainId),
    htlc: htlcAddr,
    token: tokenAddr,
    deployer,
    amount: amountBig.toString(),
    lockId,
    lockAddr: lockAddrHex,
    timelock: timelock.toString(),
    mintTxHash,
    existingAllowanceBefore: existingAllowance.toString(),
    resetApproveTxHash,
    approveTxHash: approveReceipt.hash,
    lockTxHash: lockReceipt.hash,
    claimTxHash: claimReceipt.hash,
    claimGasUsed: claimReceipt.gasUsed.toString(),
    claimGasLimit: CANARY_CLAIM_GAS_LIMIT.toString(),
    balanceBefore: balanceBefore.toString(),
    balanceAfter: balanceAfterClaim.toString(),
    netDelta: (balanceAfterClaim - balanceBefore).toString(),
  };
}

// =================================================================================================
// CLI argument parser & entrypoint
// =================================================================================================

const VALUE_FLAGS = new Set([
  "--rpc",
  "--from",
  "--artifacts",
  "--repo",
  "--site-repo",
  "--params",
  "--usdt",
  "--htlc",
  "--code-hash",
  "--token",
  "--amount",
  "--timelock-secs",
]);

const BOOL_FLAGS = new Set(["--key-stdin", "--dry-run", "--write", "--mainnet", "--allow-placeholder", "--mint", "--help", "-h"]);

function parseCliArgs(argv) {
  assertNoForbiddenKeyFlags(argv);

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { command: "help", flags: {} };
  }

  const command = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (BOOL_FLAGS.has(arg)) {
      flags[arg] = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flagName = arg.slice(0, eqIdx);
      const flagVal = arg.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flagName)) {
        if (!flagVal) throw new Error(`Missing value for ${flagName}`);
        flags[flagName] = flagVal;
        continue;
      }
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      flags[arg] = argv[++i];
      continue;
    }
    throw new Error(`Unknown or unexpected argument: ${arg}`);
  }
  return { command, flags };
}

function usageText() {
  return [
    "Usage: node eth/scripts/deploy-erc20.js <subcommand> [options]",
    "",
    "Subcommands:",
    "  deploy-mock-usdt   Deploy SepoliaMockUSDT (testnet/local only; refuses mainnet unconditionally)",
    "  repin-sepolia      Preview or update pinned SEPOLIA_USDT, HTLC_POSEIDON_ERC20_CODE_HASH, SEPOLIA_ERC20_HTLC",
    "  deploy-htlc        Deploy HTLCPoseidonERC20 with placeholder guard and post-deploy verification",
    "  canary             Run an on-chain micro self-swap (approve + newLock + claim) on testnet/local",
    "",
    "Key hygiene:",
    "  Pass private keys ONLY via --key-stdin or NOID_DEPLOY_PRIVATE_KEY env var.",
    "  --key, --private-key, and --privkey CLI flags are unconditionally rejected.",
    "",
  ].join("\n");
}

async function resolveProviderAndSigner(flags, { requireSigner, env, stdin }) {
  const rpcUrl = flags["--rpc"] || (env && env.NOID_DEPLOY_RPC) || null;
  if (!rpcUrl) {
    throw new Error("Missing RPC URL: pass --rpc <url> or set NOID_DEPLOY_RPC");
  }
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  let signer = null;
  let fromAddress = flags["--from"] || null;
  const hasKeyInput = Boolean(flags["--key-stdin"] || (env && env.NOID_DEPLOY_PRIVATE_KEY && env.NOID_DEPLOY_PRIVATE_KEY.trim()));

  if (requireSigner || hasKeyInput) {
    const privateKey = await readPrivateKey({ keyStdin: Boolean(flags["--key-stdin"]), env, stdin });
    signer = new ethers.Wallet(privateKey, provider);
  } else if (!fromAddress) {
    throw new Error("Dry-run requires either --from <EIP55>, --key-stdin, or NOID_DEPLOY_PRIVATE_KEY");
  }

  return { provider, signer, fromAddress };
}

async function runCli(argv, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  let activeProvider = null;
  try {
    const { command, flags } = parseCliArgs(argv);
    if (command === "help" || flags["--help"] || flags["-h"]) {
      stdout.write(usageText());
      return 0;
    }

    let result;
    if (command === "repin-sepolia") {
      result = repinSepolia({
        usdt: flags["--usdt"] || null,
        htlc: flags["--htlc"] || null,
        codeHash: flags["--code-hash"] || null,
        repoDir: flags["--repo"] || DEFAULT_REPO_DIR,
        siteRepoDir: flags["--site-repo"] || null,
        write: Boolean(flags["--write"]),
      });
    } else if (command === "deploy-mock-usdt") {
      const dryRun = Boolean(flags["--dry-run"]);
      const { provider, signer, fromAddress } = await resolveProviderAndSigner(flags, {
        requireSigner: !dryRun,
        env,
        stdin,
      });
      activeProvider = provider;
      result = await deployMockUsdt({
        provider,
        signer,
        fromAddress,
        artifactsDir: flags["--artifacts"] || DEFAULT_ARTIFACTS_DIR,
        dryRun,
      });
    } else if (command === "deploy-htlc") {
      const dryRun = Boolean(flags["--dry-run"]);
      const { provider, signer, fromAddress } = await resolveProviderAndSigner(flags, {
        requireSigner: !dryRun,
        env,
        stdin,
      });
      activeProvider = provider;
      result = await deployHtlc({
        provider,
        signer,
        fromAddress,
        artifactsDir: flags["--artifacts"] || DEFAULT_ARTIFACTS_DIR,
        repoDir: flags["--repo"] || DEFAULT_REPO_DIR,
        paramsPath: flags["--params"] || null,
        dryRun,
        mainnet: Boolean(flags["--mainnet"]),
        allowPlaceholder: Boolean(flags["--allow-placeholder"]),
      });
    } else if (command === "canary") {
      const { provider, signer } = await resolveProviderAndSigner(flags, {
        requireSigner: true,
        env,
        stdin,
      });
      activeProvider = provider;
      result = await runCanary({
        provider,
        signer,
        htlc: flags["--htlc"],
        token: flags["--token"],
        amount: flags["--amount"] ? parsePositiveBigInt(flags["--amount"], "--amount") : DEFAULT_CANARY_AMOUNT,
        mint: Boolean(flags["--mint"]),
        timelockSecs: flags["--timelock-secs"]
          ? parsePositiveInt(flags["--timelock-secs"], "--timelock-secs", MIN_CANARY_TIMELOCK_SECS)
          : DEFAULT_CANARY_TIMELOCK_SECS,
      });
    } else {
      throw new Error(`Unknown subcommand: ${command}`);
    }

    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (err) {
    stderr.write(`error: ${err.message}\n`);
    return 1;
  } finally {
    if (activeProvider && typeof activeProvider.destroy === "function") {
      activeProvider.destroy();
    }
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  CHAIN_MAINNET,
  CHAIN_SEPOLIA,
  CHAIN_HARDHAT,
  CHAIN_LOCAL_ALT,
  PLACEHOLDER_SEPOLIA_USDT,
  PLACEHOLDER_SEPOLIA_ERC20_HTLC,
  PLACEHOLDER_SEPOLIA_USDT_BYTES,
  PLACEHOLDER_SEPOLIA_HTLC_BYTES,
  CANONICAL_TOKENS,
  CANARY_CLAIM_GAS_LIMIT,
  FORBIDDEN_KEY_FLAGS,
  ERC20_MINIMAL_ABI,
  HTLC_ERC20_MINIMAL_ABI,
  assertNoForbiddenKeyFlags,
  validatePrivateKeyHex,
  readPrivateKey,
  assertStrictEip55Address,
  assertCodeHash32,
  loadArtifact,
  parseRustByteArray,
  parseParamsRsConstants,
  formatRustByteArray20,
  formatRustByteArray32Rows,
  detectSepoliaPlaceholder,
  deployMockUsdt,
  repinSepolia,
  deployHtlc,
  runCanary,
  parseCliArgs,
  runCli,
};
