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
 *   deploy-mock-usdt --rpc <url> [--key-stdin] [--from <EIP55>] [--artifacts <dir>] [--repo <dir>]
 *                    [--chain-id <id>] [--dry-run]
 *   repin-sepolia    [--usdt <EIP55>] [--htlc <EIP55>] [--code-hash <0x64hex>] [--code-bytes <N>]
 *                    --repo <dir> [--site-repo <dir>] [--artifacts <dir>] [--write | --dry-run]
 *   repin-mainnet    --htlc <EIP55> --repo <dir> [--site-repo <dir>] [--write | --dry-run]
 *   deploy-htlc      --rpc <url> [--key-stdin] [--from <EIP55>] [--artifacts <dir>]
 *                    [--repo <dir>] [--params <file>] [--chain-id <id>] [--dry-run] [--mainnet]
 *                    [--allow-placeholder]
 *   canary           --rpc <url> --htlc <EIP55> --token <EIP55> [--key-stdin]
 *                    [--amount <baseUnits>] [--mint] [--timelock-secs <secs>]
 *                    [--repo <dir>] [--params <file>] [--chain-id <id>]
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const poseidon2b = require("./poseidon/poseidon2b.js");
const evmChains = require("./evm-chains.js");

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
const MAINNET_NATIVE_ETH_HTLC = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";

const CANARY_CLAIM_GAS_LIMIT = 1_500_000n; // matches live.js POSEIDON_ERC20_CLAIM_GAS_LIMIT (clears EIP-8037 + MIN_CLAIM_GAS=1,050,000)
const CANARY_PREAPPROVE_NEWLOCK_GAS_EST = 1_000_000n; // clears EIP-8037 7-slot newLock (~811k measured on Sepolia)
const CANARY_APPROVE_FALLBACK_GAS_EST = 180_000n; // clears EIP-8037 cold approve (~128k measured on Sepolia)
const DEFAULT_CANARY_AMOUNT = 1_000_000n; // 1.000000 USDT/USDC (6 decimals)
const DEFAULT_CANARY_TIMELOCK_SECS = 3600;
const MIN_CANARY_TIMELOCK_SECS = 60;
const MAX_CONTRACT_CODE_BYTES = 24_576; // EIP-170 runtime bytecode size limit

const FORBIDDEN_KEY_FLAGS = Object.freeze(["--key", "--private-key", "--privkey"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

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
    let settled = false;
    const cleanup = () => {
      if (typeof stream.removeListener === "function") {
        stream.removeListener("data", onData);
        stream.removeListener("end", onEnd);
        stream.removeListener("error", onError);
      }
    };
    const finishReject = (err, destroyStream = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (destroyStream && typeof stream.destroy === "function") {
        stream.destroy();
      }
      reject(err);
    };
    const onData = (chunk) => {
      if (settled) return;
      data += chunk;
      if (data.length > 4096) {
        data = "";
        finishReject(new Error("Stdin key input exceeded 4096 bytes"), true);
      }
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(data);
    };
    const onError = (err) => finishReject(err, false);

    if (typeof stream.setEncoding === "function") {
      stream.setEncoding("utf8");
    }
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

/**
 * Load deployer private key strictly from --key-stdin or NOID_DEPLOY_PRIVATE_KEY.
 * Never reads wallet/secret stores or CLI flags. Refuses interactive TTY input.
 */
async function readPrivateKey({ keyStdin = false, env = process.env, stdin = process.stdin } = {}) {
  if (keyStdin) {
    if (stdin && stdin.isTTY === true) {
      throw new Error(
        "Refusing --key-stdin on an interactive terminal: pipe key via stdin, never type into a TTY"
      );
    }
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

/**
 * Validate RPC URL strictly:
 *  - Rejects control chars and whitespace.
 *  - Requires https:// for all non-loopback hosts.
 *  - Allows http:// ONLY for 127.0.0.1, localhost, or [::1].
 */
function validateRpcUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("Invalid RPC URL: expected non-empty URL string");
  }
  if (/[\x00-\x1f\x7f\s]/.test(raw)) {
    throw new Error("Invalid RPC URL: control characters and whitespace are forbidden");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid RPC URL: failed to parse URL");
  }
  if (!parsed.hostname) {
    throw new Error("Invalid RPC URL: missing hostname");
  }
  if (parsed.protocol === "https:") {
    return raw;
  }
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) {
      return raw;
    }
    throw new Error(
      `Refusing plaintext http:// RPC URL for non-loopback host (${host}); require https:// (http:// is allowed only for 127.0.0.1, localhost, or [::1])`
    );
  }
  throw new Error(
    `Unsupported RPC URL protocol (${parsed.protocol}): expected https:// (or http:// for loopback only)`
  );
}

/** Redact URL credentials/API paths/queries and >=64-hex substrings before printing to stderr. */
function redactSensitiveText(text) {
  let out = String(text === undefined || text === null ? "" : text);
  // 1. Redact URL credentials, non-root paths (Infura/Alchemy/QuickNode keys), queries, and fragments.
  out = out.replace(
    /\b(https?|wss?):\/\/([^\s/@]+@)?([^\s/?#:]+(?::\d+)?)((?:\/[^\s?#"'`)]*)?)(\?[^\s#"'`)]*)?(#[^\s"'`)]*)?/gi,
    (_, scheme, userinfo, hostPort, pathname, query, hash) => {
      const userPart = userinfo ? "<redacted>@" : "";
      const hasPath = pathname && pathname !== "/";
      const pathPart = hasPath ? "/<redacted>" : pathname || "";
      const queryPart = query ? "?<redacted>" : "";
      const hashPart = hash ? "#<redacted>" : "";
      return `${scheme}://${userPart}${hostPort}${pathPart}${queryPart}${hashPart}`;
    }
  );
  // 2. Redact 64+ hex substrings (private keys, secrets, claim calldata containing preimages).
  out = out.replace(/(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64,}(?![0-9a-fA-F])/g, "<redacted-hex>");
  return out;
}

/** Redact unknown/unexpected CLI arguments containing '=' or >=32 hex chars. */
function sanitizeUnknownArg(arg) {
  const s = String(arg);
  const eqIdx = s.indexOf("=");
  if (eqIdx >= 0) {
    const name = s.slice(0, eqIdx);
    if (/[0-9a-fA-F]{32,}/.test(name)) return "<redacted>";
    return `${name}=<redacted>`;
  }
  if (/[0-9a-fA-F]{32,}/.test(s)) {
    return "<redacted>";
  }
  return s;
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

function formatCommaInt(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatRustInt(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "_");
}

function assertArtifactFresh(artifactPath, sourcePaths) {
  const artStat = fs.statSync(artifactPath);
  for (const srcPath of sourcePaths) {
    if (!srcPath || !fs.existsSync(srcPath)) continue;
    const srcStat = fs.statSync(srcPath);
    if (srcStat.mtimeMs > artStat.mtimeMs) {
      throw new Error(
        `Stale compiled artifact: ${path.basename(srcPath)} is newer than ${path.basename(artifactPath)}. Run 'npx hardhat compile' in eth/ before deploying.`
      );
    }
  }
}

function assertTxReceipt(receipt, label) {
  if (!receipt || receipt.status !== 1) {
    const statusDesc = receipt ? String(receipt.status) : "null";
    const hashDesc = receipt && receipt.hash ? ` (tx ${receipt.hash})` : "";
    throw new Error(`${label} failed on-chain: expected receipt.status === 1, got ${statusDesc}${hashDesc}`);
  }
  return receipt;
}

function assertExpectedChainId(actualChainId, expectedChainId) {
  if (expectedChainId === null || expectedChainId === undefined) return;
  const expected = parsePositiveBigInt(expectedChainId, "--chain-id");
  if (actualChainId !== expected) {
    throw new Error(`Chain ID mismatch: --chain-id expected ${expected}, but RPC returned ${actualChainId}`);
  }
}

async function resolveDeployerAddress(signer, fromAddress) {
  if (signer && fromAddress) {
    const signerAddr = ethers.getAddress(await signer.getAddress());
    const expectedFrom = assertStrictEip55Address(fromAddress, "--from");
    if (signerAddr !== expectedFrom) {
      throw new Error(`--from (${expectedFrom}) does not match signer address (${signerAddr})`);
    }
    return signerAddr;
  }
  if (signer) {
    return ethers.getAddress(await signer.getAddress());
  }
  return assertStrictEip55Address(fromAddress, "--from");
}

function writeFileStagedTemp(targetPath, content) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const suffix = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${base}.repin-${process.pid}-${suffix}.tmp`);
  let mode = 0o644;
  try {
    mode = fs.statSync(targetPath).mode & 0o777;
  } catch {
    // default mode
  }
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    return tmpPath;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error on failure path
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error if temp file was never created
    }
    throw err;
  }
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
  repoDir = DEFAULT_REPO_DIR,
  expectedChainId = null,
  mainnet = false,
  dryRun = false,
}) {
  if (!provider) throw new Error("deploy-mock-usdt requires a provider (--rpc)");
  if (mainnet) {
    throw new Error(
      "SepoliaMockUSDT is TESTNET ONLY and unconditionally refuses Ethereum mainnet (--mainnet is forbidden)"
    );
  }
  const network = await provider.getNetwork();
  const chainId = BigInt(network.chainId);
  assertExpectedChainId(chainId, expectedChainId);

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
  assertArtifactFresh(artifact.artifactPath, [
    path.join(repoDir, "eth", "contracts", "test", "SepoliaMockUSDT.sol"),
  ]);

  const deployer = await resolveDeployerAddress(signer, fromAddress);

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
  const receipt = assertTxReceipt(await deployTx.wait(), "SepoliaMockUSDT deployment");
  const address = ethers.getAddress(await contract.getAddress());
  if (!receipt.contractAddress || ethers.getAddress(receipt.contractAddress) !== address) {
    throw new Error(
      `Post-deploy check failed: receipt.contractAddress (${receipt.contractAddress || "null"}) does not match contract address (${address})`
    );
  }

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

function planRepoEdits({ repoDir, siteRepoDir, usdt, htlc, codeHash, codeBytes = null }) {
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

    // 3. eth/scripts/evm-chains.js
    {
      const f = openTarget(repoDir, path.join("eth", "scripts", "evm-chains.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(sepolia:\s*Object\.freeze\(\{[\s\S]*?tokens:\s*Object\.freeze\(\{\r?\n[ \t]*usdt:\s*tok\(")0x[0-9a-fA-F]{40}(",\s*6,\s*null\),)/g,
        wrapReplace(usdt),
        1,
        "eth/scripts/evm-chains.js EVM_CHAINS.sepolia.tokens.usdt"
      );
      f.edits.push(`EVM_CHAINS.sepolia.tokens.usdt -> ${usdt}`);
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
      if (codeBytes !== null) {
        f.current = replaceExact(
          f.current,
          /(HTLCPoseidonERC20\.sol` \(the artifact's `deployedBytecode`, )[0-9,]+( bytes, Hardhat with)/g,
          wrapReplace(formatCommaInt(codeBytes)),
          1,
          "swap-cli/src/params.rs HTLC_POSEIDON_ERC20_CODE_HASH doc byte length"
        );
      }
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
      if (codeBytes !== null) {
        f.current = replaceExact(
          f.current,
          /(assert_eq!\(bytes\.len\(\),\s*)[0-9_]+(\);\r?\n[ \t]*assert_eq!\(\r?\n[ \t]*crate::watch::eth::keccak256\(&bytes\),\r?\n[ \t]*HTLC_POSEIDON_ERC20_CODE_HASH,)/g,
          wrapReplace(formatRustInt(codeBytes)),
          1,
          "swap-cli/src/params.rs HTLC_POSEIDON_ERC20_CODE_HASH unit test byte length"
        );
      }
      f.current = replaceExact(
        f.current,
        /(assert_eq!\(\s*hex::encode\(HTLC_POSEIDON_ERC20_CODE_HASH\),\s*")[0-9a-fA-F]{64}("\s*\);)/g,
        wrapReplace(bareHex),
        1,
        "swap-cli/src/params.rs HTLC_POSEIDON_ERC20_CODE_HASH unit test"
      );
      f.edits.push(
        codeBytes !== null
          ? `HTLC_POSEIDON_ERC20_CODE_HASH ([u8; 32] + doc + test + ${codeBytes} bytes) -> ${codeHash}`
          : `HTLC_POSEIDON_ERC20_CODE_HASH ([u8; 32] + doc + test) -> ${codeHash}`
      );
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

    // 8. eth/test/deploy-erc20.test.js
    {
      const f = openTarget(repoDir, path.join("eth", "test", "deploy-erc20.test.js"), "repo");
      f.current = replaceExact(
        f.current,
        /(const PINNED_ERC20_CODE_HASH\s*=\s*")0x[0-9a-fA-F]{64}(";)/g,
        wrapReplace(codeHash),
        1,
        "eth/test/deploy-erc20.test.js PINNED_ERC20_CODE_HASH"
      );
      f.edits.push(`PINNED_ERC20_CODE_HASH -> ${codeHash}`);
    }

    // 9. Optional --site-repo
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
        /(sepolia:\s*Object\.freeze\(\{[\s\S]{0,400}?)[ \t]*\/\/ TODO\(sepolia-deploy\):[^\r\n]*\r?\n(?=[ \t]*pinnedErc20Contract:\s*"0x[0-9a-fA-F]{40}",)/,
        "$1"
      );
      codec.current = replaceExact(
        codec.current,
        /(sepolia:\s*Object\.freeze\(\{[\s\S]{0,400}?pinnedErc20Contract:\s*")0x[0-9a-fA-F]{40}(",)/g,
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
  codeBytes = null,
  repoDir = DEFAULT_REPO_DIR,
  siteRepoDir = null,
  artifactsDir = null,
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

  let effectiveCodeBytes = null;
  if (codeBytes !== null && codeBytes !== undefined) {
    if (!validCodeHash) {
      throw new Error("--code-bytes requires --code-hash");
    }
    effectiveCodeBytes = parsePositiveInt(codeBytes, "--code-bytes", 1);
    if (effectiveCodeBytes > MAX_CONTRACT_CODE_BYTES) {
      throw new Error(
        `--code-bytes (${effectiveCodeBytes}) exceeds EIP-170 max runtime bytecode size (${MAX_CONTRACT_CODE_BYTES})`
      );
    }
  }

  const resolvedRepo = path.resolve(repoDir);
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    throw new Error(`--repo directory does not exist: ${resolvedRepo}`);
  }
  const resolvedSiteRepo = siteRepoDir ? path.resolve(siteRepoDir) : null;
  if (resolvedSiteRepo && (!fs.existsSync(resolvedSiteRepo) || !fs.statSync(resolvedSiteRepo).isDirectory())) {
    throw new Error(`--site-repo directory does not exist: ${resolvedSiteRepo}`);
  }

  if (validCodeHash) {
    const resolvedArtifacts = artifactsDir ? path.resolve(artifactsDir) : path.join(resolvedRepo, "eth", "artifacts");
    const htlcArtifactRel = path.join("contracts", "HTLCPoseidonERC20.sol", "HTLCPoseidonERC20.json");
    const htlcArtifactAbs = path.join(resolvedArtifacts, htlcArtifactRel);
    if (fs.existsSync(htlcArtifactAbs)) {
      const art = loadArtifact(resolvedArtifacts, htlcArtifactRel);
      if (art.runtimeCodeHash === validCodeHash) {
        const artByteLen = (art.deployedBytecode.length - 2) / 2;
        if (effectiveCodeBytes !== null && effectiveCodeBytes !== artByteLen) {
          throw new Error(
            `--code-bytes (${effectiveCodeBytes}) does not match compiled artifact deployedBytecode length (${artByteLen}) for ${validCodeHash}`
          );
        }
        effectiveCodeBytes = artByteLen;
      }
    }
  }

  const planned = planRepoEdits({
    repoDir: resolvedRepo,
    siteRepoDir: resolvedSiteRepo,
    usdt: validUsdt,
    htlc: validHtlc,
    codeHash: validCodeHash,
    codeBytes: effectiveCodeBytes,
  });

  const summaryFiles = [];
  const toWrite = [];
  let updatedCount = 0;
  let unchangedCount = 0;

  for (const entry of planned) {
    const changed = entry.current !== entry.original;
    if (changed) {
      updatedCount += 1;
      toWrite.push(entry);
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

  if (write && toWrite.length > 0) {
    // Stage and fsync all same-directory temp files BEFORE renaming any target file (H-4).
    const staged = [];
    try {
      for (const entry of toWrite) {
        const tmpPath = writeFileStagedTemp(entry.absPath, entry.current);
        staged.push({ tmpPath, targetPath: entry.absPath, renamed: false });
      }
      for (const item of staged) {
        fs.renameSync(item.tmpPath, item.targetPath);
        item.renamed = true;
      }
    } catch (err) {
      for (const item of staged) {
        if (!item.renamed) {
          try {
            fs.unlinkSync(item.tmpPath);
          } catch {
            // best-effort cleanup of temp file
          }
        }
      }
      throw err;
    }
  }

  return {
    mode: write ? "write" : "dry-run",
    usdt: validUsdt,
    htlc: validHtlc,
    codeHash: validCodeHash,
    codeBytes: effectiveCodeBytes,
    repoDir: resolvedRepo,
    siteRepoDir: resolvedSiteRepo,
    updatedCount,
    unchangedCount,
    files: summaryFiles,
  };
}

// =================================================================================================
// Subcommand 2b: repin-mainnet
// =================================================================================================

function repinMainnet({ htlc = null, repoDir = DEFAULT_REPO_DIR, siteRepoDir = null, write = false }) {
  if (!htlc) {
    throw new Error("repin-mainnet requires --htlc <EIP55>");
  }
  const validHtlc = assertStrictEip55Address(htlc, "--htlc", {
    rejectPlaceholders: true,
    rejectSepoliaUsdc: true,
  });
  const forbiddenMainnetHtlc = new Set([
    CANONICAL_TOKENS.MAINNET_USDT.toLowerCase(),
    CANONICAL_TOKENS.MAINNET_USDC.toLowerCase(),
    CANONICAL_TOKENS.LOCAL_USDT.toLowerCase(),
    CANONICAL_TOKENS.LOCAL_USDC.toLowerCase(),
    MAINNET_NATIVE_ETH_HTLC.toLowerCase(),
  ]);
  if (forbiddenMainnetHtlc.has(validHtlc.toLowerCase())) {
    throw new Error(`--htlc: refuses canonical token or native ETH HTLC address ${validHtlc}`);
  }

  const resolvedRepo = path.resolve(repoDir);
  if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
    throw new Error(`--repo directory does not exist: ${resolvedRepo}`);
  }
  const resolvedSiteRepo = siteRepoDir ? path.resolve(siteRepoDir) : null;
  if (resolvedSiteRepo && (!fs.existsSync(resolvedSiteRepo) || !fs.statSync(resolvedSiteRepo).isDirectory())) {
    throw new Error(`--site-repo directory does not exist: ${resolvedSiteRepo}`);
  }

  const planned = [];
  const openOne = (root, relPath, repoLabel) => {
    const absPath = path.join(root, relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Expected ${repoLabel} file not found: ${absPath}`);
    }
    const original = fs.readFileSync(absPath, "utf8");
    const entry = { repo: repoLabel, relPath, absPath, original, current: original, edits: [] };
    planned.push(entry);
    return entry;
  };

  // 1. ui/app/lib/swapform.js
  {
    const f = openOne(resolvedRepo, path.join("ui", "app", "lib", "swapform.js"), "repo");
    const sepoliaMatch = /const PINNED_ERC20_CONTRACT = Object\.freeze\(\{\r?\n[ \t]*sepolia:\s*"(0x[0-9a-fA-F]{40})",/.exec(
      f.current
    );
    if (sepoliaMatch && sepoliaMatch[1].toLowerCase() === validHtlc.toLowerCase()) {
      throw new Error(`--htlc: refuses Sepolia ERC-20 HTLC address (${validHtlc}) as Ethereum mainnet pin`);
    }
    f.current = f.current.replace(
      /production stays null \(fail-closed\) until mainnet deployment;/,
      "production is pinned to the deployed Ethereum mainnet HTLCPoseidonERC20;"
    );
    f.current = replaceExact(
      f.current,
      /(const PINNED_ERC20_CONTRACT = Object\.freeze\(\{[\s\S]{0,200}?production:\s*)(?:null|"0x[0-9a-fA-F]{40}")(,)/g,
      (_, p1, p2) => `${p1}"${validHtlc}"${p2}`,
      1,
      "ui/app/lib/swapform.js PINNED_ERC20_CONTRACT.production"
    );
    f.edits.push(`PINNED_ERC20_CONTRACT.production -> ${validHtlc}`);
  }

  // 2. Optional --site-repo js/invite-codec.js
  if (resolvedSiteRepo) {
    const codec = openOne(resolvedSiteRepo, path.join("js", "invite-codec.js"), "site-repo");
    codec.current = codec.current.replace(
      /[ \t]*\/\/ Mainnet HTLCPoseidonERC20 is not deployed yet[^\r\n]*\r?\n(?=[ \t]*pinnedErc20Contract:)/,
      ""
    );
    codec.current = replaceExact(
      codec.current,
      /(mainnet:\s*Object\.freeze\(\{[\s\S]{0,400}?pinnedErc20Contract:\s*)(?:null|"0x[0-9a-fA-F]{40}")(,)/g,
      (_, p1, p2) => `${p1}"${validHtlc}"${p2}`,
      1,
      "site-repo js/invite-codec.js NETWORK_SPECS.mainnet.pinnedErc20Contract"
    );
    codec.edits.push(`NETWORK_SPECS.mainnet.pinnedErc20Contract -> ${validHtlc}`);
  }

  const summaryFiles = [];
  const toWrite = [];
  let updatedCount = 0;
  let unchangedCount = 0;
  for (const entry of planned) {
    const changed = entry.current !== entry.original;
    if (changed) {
      updatedCount += 1;
      toWrite.push(entry);
    } else {
      unchangedCount += 1;
    }
    summaryFiles.push({ repo: entry.repo, path: entry.relPath, changed, edits: entry.edits });
  }

  if (write && toWrite.length > 0) {
    const staged = [];
    try {
      for (const entry of toWrite) {
        const tmpPath = writeFileStagedTemp(entry.absPath, entry.current);
        staged.push({ tmpPath, targetPath: entry.absPath, renamed: false });
      }
      for (const item of staged) {
        fs.renameSync(item.tmpPath, item.targetPath);
        item.renamed = true;
      }
    } catch (err) {
      for (const item of staged) {
        if (!item.renamed) {
          try {
            fs.unlinkSync(item.tmpPath);
          } catch {
            // best-effort cleanup
          }
        }
      }
      throw err;
    }
  }

  return {
    mode: write ? "write" : "dry-run",
    htlc: validHtlc,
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
  expectedChainId = null,
  dryRun = false,
  mainnet = false,
  allowPlaceholder = false,
  v2 = false,
}) {
  if (!provider) throw new Error("deploy-htlc requires a provider (--rpc)");
  const network = await provider.getNetwork();
  const chainId = BigInt(network.chainId);
  assertExpectedChainId(chainId, expectedChainId);

  const chainSpec = evmChains.chainById(chainId);
  const isV1Chain = chainId === CHAIN_MAINNET || chainId === CHAIN_SEPOLIA || isLocalChain(chainId);
  const useV2 = Boolean(v2) || (chainSpec !== null && !isV1Chain);

  if (mainnet && (!chainSpec || !chainSpec.isMainnet)) {
    throw new Error(
      `--mainnet was specified, but RPC returned chainId ${chainId} (not a supported mainnet chain)`
    );
  }
  if (chainSpec && chainSpec.isMainnet && !mainnet) {
    throw new Error(
      `Refusing ${chainSpec.name} (chainId ${chainId}) ${useV2 ? "HTLCPoseidonERC20V2" : "HTLCPoseidonERC20"} deploy without explicit --mainnet`
    );
  }
  if (!chainSpec) {
    throw new Error(
      `Unsupported chainId ${chainId}: not in the supported EVM chain registry`
    );
  }

  const contractName = useV2 ? "HTLCPoseidonERC20V2" : "HTLCPoseidonERC20";
  const artifact = loadArtifact(
    artifactsDir,
    path.join("contracts", `${contractName}.sol`, `${contractName}.json`)
  );

  const contractSourcePath = path.join(repoDir, "eth", "contracts", `${contractName}.sol`);
  assertArtifactFresh(artifact.artifactPath, [
    contractSourcePath,
    path.join(repoDir, "eth", "contracts", "Poseidon2b.sol"),
  ]);

  let params = null;
  let paramsCodeHash = null;
  let placeholder = { hasPlaceholder: false, locations: [] };
  const resolvedParamsPath = paramsPath || path.join(repoDir, "swap-cli", "src", "params.rs");

  if (!useV2) {
    placeholder = detectSepoliaPlaceholder({ artifact, contractSourcePath });
    if ((chainId === CHAIN_SEPOLIA || chainId === CHAIN_MAINNET) && placeholder.hasPlaceholder && !allowPlaceholder) {
      throw new Error(
        `Refusing HTLCPoseidonERC20 deploy on chainId ${chainId}: SEPOLIA_USDT is still the placeholder ${PLACEHOLDER_SEPOLIA_USDT} (detected in ${placeholder.locations.join(", ")}). Deploy SepoliaMockUSDT, run repin-sepolia --usdt <addr> --write, recompile, and repin --code-hash first (or pass --allow-placeholder to override).`
      );
    }
    if (!fs.existsSync(resolvedParamsPath)) {
      throw new Error(`params.rs not found at ${resolvedParamsPath}`);
    }
    params = parseParamsRsConstants(fs.readFileSync(resolvedParamsPath, "utf8"));
    paramsCodeHash = params.codeHash;
    if (artifact.runtimeCodeHash !== params.codeHash) {
      throw new Error(
        `HTLCPoseidonERC20 artifact runtime code hash (${artifact.runtimeCodeHash}) does not match HTLC_POSEIDON_ERC20_CODE_HASH in params.rs (${params.codeHash}). Re-pin params.rs before deploying.`
      );
    }
    // Pre-deploy Sepolia bytecode check (M-7): confirm compiled bytecode actually contains params.sepoliaUsdt.
    if (chainId === CHAIN_SEPOLIA && !allowPlaceholder) {
      const deployedLower = artifact.deployedBytecode.toLowerCase();
      const expectedUsdtHex = params.sepoliaUsdt.slice(2).toLowerCase();
      const compactUsdtHex = expectedUsdtHex.replace(/^(?:00)+/, "");
      const foundInBytecode =
        deployedLower.includes(expectedUsdtHex) ||
        (compactUsdtHex.length >= 32 && deployedLower.includes(compactUsdtHex));
      if (!foundInBytecode) {
        throw new Error(
          `Pre-deploy check failed: compiled HTLCPoseidonERC20 deployedBytecode does not embed params.rs SEPOLIA_USDT (${params.sepoliaUsdt}). Re-pin and recompile before deploying to Sepolia.`
        );
      }
    }
  } else {
    if (!fs.existsSync(resolvedParamsPath)) {
      throw new Error(`params.rs not found at ${resolvedParamsPath}`);
    }
    const paramsText = fs.readFileSync(resolvedParamsPath, "utf8");
    paramsCodeHash = `0x${parseRustByteArray(paramsText, "HTLC_POSEIDON_ERC20_V2_CODE_HASH", 32).toLowerCase()}`;
    if (artifact.runtimeCodeHash !== paramsCodeHash) {
      throw new Error(
        `HTLCPoseidonERC20V2 artifact runtime code hash (${artifact.runtimeCodeHash}) does not match HTLC_POSEIDON_ERC20_V2_CODE_HASH in params.rs (${paramsCodeHash}). Re-pin params.rs before deploying.`
      );
    }
  }

  const deployer = await resolveDeployerAddress(signer, fromAddress);

  if (dryRun) {
    const nonce = await provider.getTransactionCount(deployer);
    const predictedContract = ethers.getCreateAddress({ from: deployer, nonce });
    const gasEstimate = await provider.estimateGas({ from: deployer, data: artifact.bytecode });
    return {
      mode: "dry-run",
      contractName,
      contract: predictedContract,
      predictedContract,
      chainId: Number(chainId),
      profile: chainSpec.profile,
      deployer,
      nonce,
      gasEstimate: gasEstimate.toString(),
      codeHash: artifact.runtimeCodeHash,
      paramsCodeHash,
      placeholderDetected: placeholder.hasPlaceholder,
    };
  }

  if (!signer) {
    throw new Error("deploy-htlc live deploy requires a signer (--key-stdin or NOID_DEPLOY_PRIVATE_KEY)");
  }

  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const deployOverrides = chainSpec.feeModel === "legacy_gas_price" ? { type: 0 } : {};
  const contract = await factory.deploy(deployOverrides);
  const deployTx = contract.deploymentTransaction();
  if (!deployTx) {
    throw new Error(`${contractName} deployment returned no transaction handle`);
  }
  const receipt = assertTxReceipt(await deployTx.wait(), `${contractName} deployment`);
  const address = ethers.getAddress(await contract.getAddress());
  if (!receipt.contractAddress || ethers.getAddress(receipt.contractAddress) !== address) {
    throw new Error(
      `Post-deploy check failed: receipt.contractAddress (${receipt.contractAddress || "null"}) does not match contract address (${address})`
    );
  }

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

  // Post-deploy verification 2: matches pinned code hash in params.rs when present.
  if (paramsCodeHash !== null && onchainCodeHash !== paramsCodeHash) {
    throw new Error(
      `Post-deploy check failed: on-chain code hash ${onchainCodeHash} !== params.rs code hash ${paramsCodeHash}`
    );
  }

  // Post-deploy verification 3: on-chain isAllowedToken() for every allowlisted token on this chain, plus ZeroAddress === false.
  const verifyContract = new ethers.Contract(address, HTLC_ERC20_MINIMAL_ABI, provider);
  const expectedTokens = {};
  if (!useV2) {
    if (chainId === CHAIN_MAINNET) {
      expectedTokens.usdt = CANONICAL_TOKENS.MAINNET_USDT;
      expectedTokens.usdc = CANONICAL_TOKENS.MAINNET_USDC;
    } else if (chainId === CHAIN_SEPOLIA) {
      expectedTokens.usdt = params.sepoliaUsdt;
      expectedTokens.usdc = CANONICAL_TOKENS.SEPOLIA_USDC;
      const onchainSepoliaUsdt = ethers.getAddress(await verifyContract.SEPOLIA_USDT());
      if (onchainSepoliaUsdt !== expectedTokens.usdt) {
        throw new Error(
          `Post-deploy check failed: on-chain SEPOLIA_USDT() (${onchainSepoliaUsdt}) !== params.rs SEPOLIA_USDT (${expectedTokens.usdt})`
        );
      }
    } else {
      expectedTokens.usdt = CANONICAL_TOKENS.LOCAL_USDT;
      expectedTokens.usdc = CANONICAL_TOKENS.LOCAL_USDC;
    }
  } else {
    for (const [sym, info] of Object.entries(chainSpec.tokens)) {
      expectedTokens[sym] = info.address;
    }
  }

  for (const [, tokAddr] of Object.entries(expectedTokens)) {
    const allowed = await verifyContract.isAllowedToken(tokAddr);
    if (allowed !== true) {
      throw new Error(`Post-deploy check failed: isAllowedToken(${tokAddr}) returned ${allowed}`);
    }
  }
  const zeroAllowed = await verifyContract.isAllowedToken(ethers.ZeroAddress);
  if (zeroAllowed !== false) {
    throw new Error(`Post-deploy check failed: isAllowedToken(ZeroAddress) returned ${zeroAllowed}`);
  }

  return {
    mode: "live",
    contractName,
    contract: address,
    txHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    chainId: Number(chainId),
    profile: chainSpec.profile,
    deployer,
    codeHash: onchainCodeHash,
    paramsCodeHash,
    gasUsed: receipt.gasUsed.toString(),
    allowedTokens: expectedTokens,
    nextStep:
      !useV2 && chainId === CHAIN_SEPOLIA
        ? `node eth/scripts/deploy-erc20.js repin-sepolia --htlc ${address} --repo . --write`
        : !useV2 && chainId === CHAIN_MAINNET
          ? `node eth/scripts/deploy-erc20.js repin-mainnet --htlc ${address} --repo . --write`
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
  expectedChainId = null,
  mainnet = false,
  repoDir = DEFAULT_REPO_DIR,
  paramsPath = null,
  skipCodeHashCheck = false,
  stderr = process.stderr,
}) {
  if (!provider) throw new Error("canary requires a provider (--rpc)");
  if (!signer) throw new Error("canary requires a signer (--key-stdin or NOID_DEPLOY_PRIVATE_KEY)");
  if (mainnet) {
    throw new Error(
      "canary self-test is TESTNET/LOCAL ONLY and unconditionally refuses Ethereum mainnet (--mainnet is forbidden)"
    );
  }

  const network = await provider.getNetwork();
  const chainId = BigInt(network.chainId);
  assertExpectedChainId(chainId, expectedChainId);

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

  if (!skipCodeHashCheck) {
    const resolvedParamsPath = paramsPath || path.join(repoDir, "swap-cli", "src", "params.rs");
    if (!fs.existsSync(resolvedParamsPath)) {
      throw new Error(`canary pre-check failed: params.rs not found at ${resolvedParamsPath}`);
    }
    const params = parseParamsRsConstants(fs.readFileSync(resolvedParamsPath, "utf8"));
    const onchainHtlcCodeHash = ethers.keccak256(htlcCode).toLowerCase();
    if (onchainHtlcCodeHash !== params.codeHash) {
      throw new Error(
        `canary pre-check failed: keccak256(eth_getCode(${htlcAddr})) (${onchainHtlcCodeHash}) does not match HTLC_POSEIDON_ERC20_CODE_HASH in params.rs (${params.codeHash})`
      );
    }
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

  // Wait briefly on load-balanced public RPCs until "latest" reaches a mined receipt's blockNumber.
  const isRemoteChain = !isLocalChain(chainId);
  const waitForBlockVisible = async (targetBlock) => {
    if (!isRemoteChain || typeof targetBlock !== "number" || targetBlock <= 0) return;
    if (typeof provider.getBlockNumber !== "function") return;
    for (let i = 0; i < 12; i++) {
      try {
        const cur = await provider.getBlockNumber();
        if (cur >= targetBlock) return;
      } catch {
        // retry on transient RPC error
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
  const pollUntil = async (fn, maxAttempts = 12, delayMs = 1500) => {
    const attempts = isRemoteChain ? maxAttempts : 1;
    let lastVal;
    let lastErr = null;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fn();
        lastErr = null;
        lastVal = res;
        if (res.ok) return res.value;
      } catch (err) {
        lastErr = err;
      }
      if (i + 1 < attempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    if (lastErr) throw lastErr;
    return lastVal ? lastVal.value : undefined;
  };

  let mintTxHash = null;
  if (mint) {
    const mintTx = await tokenContract.mint(deployer, amountBig);
    const mintReceipt = assertTxReceipt(await mintTx.wait(), "canary mint()");
    mintTxHash = mintReceipt.hash;
    await waitForBlockVisible(mintReceipt.blockNumber);
  }

  const balanceBefore = await pollUntil(async () => {
    const bal = await tokenContract.balanceOf(deployer);
    return { ok: bal >= amountBig, value: bal };
  });
  if (balanceBefore < amountBig) {
    throw new Error(
      `Insufficient token balance for canary: have ${balanceBefore}, need ${amountBig} (pass --mint on MockUSDT if owner)`
    );
  }

  // Mainnet-USDT-safe approve: reset non-zero allowance to 0 first, then approve exact amount.
  const existingAllowance = await tokenContract.allowance(deployer, htlcAddr);

  // H-3 ETH pre-check (stage 1, before approve): fail closed before spending gas if clearly short of ETH.
  {
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
    if (gasPrice > 0n) {
      let approveTotalGas;
      if (existingAllowance > 0n) {
        const resetGas = await tokenContract.approve.estimateGas(htlcAddr, 0n);
        approveTotalGas = resetGas + CANARY_APPROVE_FALLBACK_GAS_EST;
      } else {
        approveTotalGas = await tokenContract.approve.estimateGas(htlcAddr, amountBig);
      }
      const estimatedTotalGas = approveTotalGas + CANARY_PREAPPROVE_NEWLOCK_GAS_EST + CANARY_CLAIM_GAS_LIMIT;
      const requiredWei = estimatedTotalGas * gasPrice;
      const ethBalance = await provider.getBalance(deployer);
      if (ethBalance < requiredWei) {
        throw new Error(
          `Insufficient ETH balance for canary (pre-approve check): have ${ethBalance} wei, need at least ${requiredWei} wei for approve + newLock + ${CANARY_CLAIM_GAS_LIMIT} claim gas at ${gasPrice} wei/gas`
        );
      }
    }
  }

  let resetApproveTxHash = null;
  if (existingAllowance > 0n) {
    const resetTx = await tokenContract.approve(htlcAddr, 0n);
    const resetReceipt = assertTxReceipt(await resetTx.wait(), "canary approve(0)");
    resetApproveTxHash = resetReceipt.hash;
    await waitForBlockVisible(resetReceipt.blockNumber);
    await pollUntil(async () => {
      const a = await tokenContract.allowance(deployer, htlcAddr);
      return { ok: a === 0n, value: a };
    });
  }
  const approveGasEst = await pollUntil(async () => {
    const est = await tokenContract.approve.estimateGas(htlcAddr, amountBig);
    return { ok: true, value: est };
  });
  const approveTx = await tokenContract.approve(htlcAddr, amountBig, {
    gasLimit: approveGasEst + approveGasEst / 5n + 30_000n,
  });
  const approveReceipt = assertTxReceipt(await approveTx.wait(), "canary approve()");
  await waitForBlockVisible(approveReceipt.blockNumber);
  await pollUntil(async () => {
    const a = await tokenContract.allowance(deployer, htlcAddr);
    return { ok: a >= amountBig, value: a };
  });

  const latestBlock = await provider.getBlock("latest");
  const timelock = BigInt(latestBlock.timestamp) + BigInt(timelockSecsInt);
  const lockId = await htlcContract.computeLockId(deployer, deployer, tokenAddr, amountBig, lockAddrHex, timelock);

  // H-3 ETH pre-check (stage 2, right before newLock with live allowance): exact newLock.estimateGas + claim gas.
  let newLockGasEst;
  {
    newLockGasEst = await pollUntil(async () => {
      const est = await htlcContract.newLock.estimateGas(lockAddrHex, timelock, deployer, tokenAddr, amountBig);
      return { ok: true, value: est };
    });
    const [feeData, ethBalance] = await Promise.all([provider.getFeeData(), provider.getBalance(deployer)]);
    const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
    if (gasPrice > 0n) {
      const requiredWei = (newLockGasEst + CANARY_CLAIM_GAS_LIMIT) * gasPrice;
      if (ethBalance < requiredWei) {
        throw new Error(
          `Insufficient ETH balance for canary before newLock: have ${ethBalance} wei, need at least ${requiredWei} wei for newLock (${newLockGasEst} gas) + claim (${CANARY_CLAIM_GAS_LIMIT} gas) at ${gasPrice} wei/gas`
        );
      }
    }
  }

  // Pass explicit gasLimit from newLockGasEst (+20% + 50k headroom) to avoid redundant estimateGas on lagging replicas.
  const newLockGasLimit = newLockGasEst + newLockGasEst / 5n + 50_000n;
  const lockTx = await htlcContract.newLock(lockAddrHex, timelock, deployer, tokenAddr, amountBig, {
    gasLimit: newLockGasLimit,
  });
  const lockReceipt = assertTxReceipt(await lockTx.wait(), "canary newLock()");
  await waitForBlockVisible(lockReceipt.blockNumber);

  // H-3: Any failure after newLock emits structured JSON recovery info (NEVER secretHex) before rethrowing.
  try {
    // Verify lock state on-chain before claiming (poll on public RPCs for replica convergence).
    const lockState = await pollUntil(async () => {
      const st = await htlcContract.getLock(lockId);
      return { ok: st.amount === amountBig, value: st };
    });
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

    const balanceAfterLock = await pollUntil(async () => {
      const bal = await tokenContract.balanceOf(deployer);
      return { ok: bal === balanceBefore - amountBig, value: bal };
    });
    if (balanceAfterLock !== balanceBefore - amountBig) {
      throw new Error(
        `Unexpected deployer token balance after newLock: expected ${balanceBefore - amountBig}, got ${balanceAfterLock}`
      );
    }

    // Claim with explicit gasLimit = 1,500,000n (matches live.js POSEIDON_ERC20_CLAIM_GAS_LIMIT).
    const claimTx = await htlcContract.claim(lockId, secretHex, { gasLimit: CANARY_CLAIM_GAS_LIMIT });
    const claimReceipt = assertTxReceipt(await claimTx.wait(), "canary claim()");
    await waitForBlockVisible(claimReceipt.blockNumber);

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

    const postLockState = await pollUntil(async () => {
      const st = await htlcContract.getLock(lockId);
      return { ok: st.claimed === true, value: st };
    });
    if (postLockState.claimed !== true || postLockState.preimage.toLowerCase() !== secretHex.toLowerCase()) {
      throw new Error(`getLock(${lockId}) did not record claimed=true and preimage after claim`);
    }

    const balanceAfterClaim = await pollUntil(async () => {
      const bal = await tokenContract.balanceOf(deployer);
      return { ok: bal === balanceBefore, value: bal };
    });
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
  } catch (err) {
    const recovery = {
      lockId,
      lockTxHash: lockReceipt.hash,
      htlc: htlcAddr,
      token: tokenAddr,
      timelock: timelock.toString(),
      refundHint: `After unix timestamp ${timelock.toString()}, call refund(${lockId}) on ${htlcAddr} from ${deployer}`,
    };
    if (stderr && typeof stderr.write === "function") {
      stderr.write(`${JSON.stringify({ recovery })}\n`);
    }
    const bareSecret = secretHex.slice(2);
    if (err && typeof err.message === "string") {
      err.message = err.message
        .replace(new RegExp(secretHex, "gi"), "<redacted-secret>")
        .replace(new RegExp(bareSecret, "gi"), "<redacted-secret>");
    }
    if (err && typeof err === "object") {
      err.recovery = recovery;
    }
    throw err;
  }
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
  "--code-bytes",
  "--token",
  "--amount",
  "--timelock-secs",
  "--chain-id",
]);

const BOOL_FLAGS = new Set(["--key-stdin", "--dry-run", "--write", "--mainnet", "--allow-placeholder", "--mint", "--v2", "--help", "-h"]);

const SUBCOMMAND_FLAGS = Object.freeze({
  "deploy-mock-usdt": new Set(["--rpc", "--key-stdin", "--from", "--artifacts", "--repo", "--dry-run", "--chain-id", "--help", "-h"]),
  "repin-sepolia": new Set([
    "--usdt",
    "--htlc",
    "--code-hash",
    "--code-bytes",
    "--repo",
    "--site-repo",
    "--artifacts",
    "--write",
    "--dry-run",
    "--help",
    "-h",
  ]),
  "repin-mainnet": new Set(["--htlc", "--repo", "--site-repo", "--write", "--dry-run", "--help", "-h"]),
  "deploy-htlc": new Set([
    "--rpc",
    "--key-stdin",
    "--from",
    "--artifacts",
    "--repo",
    "--params",
    "--dry-run",
    "--mainnet",
    "--allow-placeholder",
    "--v2",
    "--chain-id",
    "--help",
    "-h",
  ]),
  canary: new Set([
    "--rpc",
    "--htlc",
    "--token",
    "--key-stdin",
    "--amount",
    "--mint",
    "--timelock-secs",
    "--repo",
    "--params",
    "--chain-id",
    "--help",
    "-h",
  ]),
});

function validateSubcommandFlags(command, flags) {
  const allowed = SUBCOMMAND_FLAGS[command];
  if (!allowed) {
    throw new Error(`Unknown subcommand: ${sanitizeUnknownArg(command)}`);
  }
  for (const flag of Object.keys(flags)) {
    if (!allowed.has(flag)) {
      if (flag === "--mainnet" && (command === "deploy-mock-usdt" || command === "canary")) {
        throw new Error(`Refusing --mainnet on '${command}': this subcommand is TESTNET/LOCAL ONLY`);
      }
      if (flag === "--dry-run" && command === "canary") {
        throw new Error("Flag --dry-run is not supported for 'canary'");
      }
      throw new Error(`Flag ${flag} is not valid for subcommand '${command}'`);
    }
  }
  if ((command === "repin-sepolia" || command === "repin-mainnet") && flags["--dry-run"] && flags["--write"]) {
    throw new Error(`Conflicting flags on '${command}': cannot combine --dry-run and --write`);
  }
  if (command === "repin-sepolia" && flags["--code-bytes"] && !flags["--code-hash"]) {
    throw new Error("--code-bytes requires --code-hash");
  }
}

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
      if (Object.prototype.hasOwnProperty.call(flags, arg)) {
        throw new Error(`Duplicate flag: ${arg}`);
      }
      flags[arg] = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0) {
      const flagName = arg.slice(0, eqIdx);
      const flagVal = arg.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flagName)) {
        if (!flagVal) throw new Error(`Missing value for ${flagName}`);
        if (Object.prototype.hasOwnProperty.call(flags, flagName)) {
          throw new Error(`Duplicate flag: ${flagName}`);
        }
        flags[flagName] = flagVal;
        continue;
      }
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      if (Object.prototype.hasOwnProperty.call(flags, arg)) {
        throw new Error(`Duplicate flag: ${arg}`);
      }
      flags[arg] = argv[++i];
      continue;
    }
    throw new Error(`Unknown or unexpected argument: ${sanitizeUnknownArg(arg)}`);
  }

  if (command === "help" || flags["--help"] || flags["-h"]) {
    return { command: "help", flags };
  }
  validateSubcommandFlags(command, flags);
  return { command, flags };
}

function usageText() {
  return [
    "Usage: node eth/scripts/deploy-erc20.js <subcommand> [options]",
    "",
    "Subcommands:",
    "  deploy-mock-usdt   Deploy SepoliaMockUSDT (testnet/local only; refuses mainnet unconditionally)",
    "  repin-sepolia      Preview or update pinned SEPOLIA_USDT, HTLC_POSEIDON_ERC20_CODE_HASH, SEPOLIA_ERC20_HTLC",
    "  repin-mainnet      Preview or update pinned Ethereum mainnet HTLCPoseidonERC20 address",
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
  validateRpcUrl(rpcUrl);

  let fromAddress = flags["--from"] ? assertStrictEip55Address(flags["--from"], "--from") : null;
  const hasKeyStdin = Boolean(flags["--key-stdin"]);
  const hasEnvKey = Boolean(env && typeof env.NOID_DEPLOY_PRIVATE_KEY === "string" && env.NOID_DEPLOY_PRIVATE_KEY.trim());

  // M-8: When !requireSigner && fromAddress (and no explicit --key-stdin), never load NOID_DEPLOY_PRIVATE_KEY.
  let shouldLoadSigner;
  if (requireSigner) {
    shouldLoadSigner = true;
  } else if (fromAddress && !hasKeyStdin) {
    shouldLoadSigner = false;
  } else if (hasKeyStdin || hasEnvKey) {
    shouldLoadSigner = true;
  } else {
    throw new Error("Dry-run requires either --from <EIP55>, --key-stdin, or NOID_DEPLOY_PRIVATE_KEY");
  }

  let privateKey = null;
  if (shouldLoadSigner) {
    privateKey = await readPrivateKey({ keyStdin: hasKeyStdin, env, stdin });
  }

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  let signer = null;
  try {
    if (privateKey) {
      signer = new ethers.Wallet(privateKey, provider);
      if (fromAddress) {
        const signerAddr = ethers.getAddress(await signer.getAddress());
        if (signerAddr !== fromAddress) {
          throw new Error(`--from (${fromAddress}) does not match signer address (${signerAddr})`);
        }
      }
    }
    return { provider, signer, fromAddress };
  } catch (err) {
    if (typeof provider.destroy === "function") {
      provider.destroy();
    }
    throw err;
  }
}

async function runCli(argv, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  let activeProvider = null;
  try {
    const { command, flags } = parseCliArgs(argv);
    if (command === "help" || flags["--help"] || flags["-h"]) {
      stdout.write(usageText());
      return 0;
    }

    const expectedChainId = flags["--chain-id"] ? parsePositiveBigInt(flags["--chain-id"], "--chain-id") : null;

    let result;
    if (command === "repin-sepolia") {
      result = repinSepolia({
        usdt: flags["--usdt"] || null,
        htlc: flags["--htlc"] || null,
        codeHash: flags["--code-hash"] || null,
        codeBytes: flags["--code-bytes"] !== undefined ? flags["--code-bytes"] : null,
        repoDir: flags["--repo"] || DEFAULT_REPO_DIR,
        siteRepoDir: flags["--site-repo"] || null,
        artifactsDir: flags["--artifacts"] || null,
        write: Boolean(flags["--write"]),
      });
    } else if (command === "repin-mainnet") {
      result = repinMainnet({
        htlc: flags["--htlc"] || null,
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
        repoDir: flags["--repo"] || DEFAULT_REPO_DIR,
        expectedChainId,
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
        expectedChainId,
        dryRun,
        mainnet: Boolean(flags["--mainnet"]),
        allowPlaceholder: Boolean(flags["--allow-placeholder"]),
        v2: Boolean(flags["--v2"]),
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
        expectedChainId,
        repoDir: flags["--repo"] || DEFAULT_REPO_DIR,
        paramsPath: flags["--params"] || null,
        stderr,
      });
    } else {
      throw new Error(`Unknown subcommand: ${sanitizeUnknownArg(command)}`);
    }

    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (err) {
    const msg = redactSensitiveText(err && err.message ? err.message : err);
    stderr.write(`error: ${msg}\n`);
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
  MAX_CONTRACT_CODE_BYTES,
  FORBIDDEN_KEY_FLAGS,
  SUBCOMMAND_FLAGS,
  ERC20_MINIMAL_ABI,
  HTLC_ERC20_MINIMAL_ABI,
  assertNoForbiddenKeyFlags,
  validatePrivateKeyHex,
  readPrivateKey,
  validateRpcUrl,
  redactSensitiveText,
  sanitizeUnknownArg,
  assertStrictEip55Address,
  assertCodeHash32,
  assertArtifactFresh,
  assertTxReceipt,
  formatCommaInt,
  formatRustInt,
  loadArtifact,
  parseRustByteArray,
  parseParamsRsConstants,
  formatRustByteArray20,
  formatRustByteArray32Rows,
  detectSepoliaPlaceholder,
  deployMockUsdt,
  repinSepolia,
  repinMainnet,
  deployHtlc,
  runCanary,
  parseCliArgs,
  resolveProviderAndSigner,
  runCli,
};
