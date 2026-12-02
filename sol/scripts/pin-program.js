#!/usr/bin/env node
/**
 * Fail-closed Solana HTLC Deployment Pin & On-Chain ELF Verifier (zero npm dependencies).
 *
 * Read-only verification tool that fetches dual-RPC consensus `Program` + `ProgramData` state,
 * checks immutability, compares the exact on-chain sBPF ELF payload byte-for-byte against the
 * locally compiled `.so` artifact (requiring strictly `0x00` padding on any trailing ProgramData
 * slot bytes), verifies SHA-256 digests, and prints structured JSON + copy-ready pin snippets.
 *
 * Usage:
 *   node sol/scripts/pin-program.js \
 *     --program-id BASE58 \
 *     --so PATH \
 *     --cluster mainnet-beta|devnet \
 *     --rpc URL [--rpc URL2] \
 *     [--genesis-hash BASE58 (devnet only)] \
 *     [--allow-single-rpc (devnet only)] \
 *     [--allow-mutable (devnet only)] \
 *     [--commitment finalized|confirmed]
 */

"use strict";

const crypto = require("node:crypto");
const nodeFs = require("node:fs");
const path = require("node:path");

const {
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  DEVNET_USDC_MINT_B58,
  MAINNET_GENESIS_HASH,
  MAINNET_USDC_MINT_B58,
  MAINNET_USDT_MINT_B58,
  NATIVE_SOL_MINT_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SYSTEM_PROGRAM_ID_B58,
  UPGRADEABLE_PROGRAMDATA_HEADER_SIZE,
  createSolanaRpcClient,
  decodePubkey,
  encodePubkey,
  isLocalhostHostname,
  parseUpgradeableLoaderProgramData,
  redactEndpointUrl,
  scrubUrlText,
  validateCommitment,
} = require("../src/index");

const MAX_SO_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap for local `.so` reads
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

const RESERVED_PROGRAM_IDS_B58 = Object.freeze([
  SYSTEM_PROGRAM_ID_B58,
  SPL_TOKEN_PROGRAM_ID_B58,
  SPL_TOKEN_2022_PROGRAM_ID_B58,
  ASSOCIATED_TOKEN_PROGRAM_ID_B58,
  COMPUTE_BUDGET_PROGRAM_ID_B58,
  BPF_LOADER_UPGRADEABLE_ID_B58,
  NATIVE_SOL_MINT_B58,
  MAINNET_USDT_MINT_B58,
  MAINNET_USDC_MINT_B58,
  DEVNET_USDC_MINT_B58,
  "So11111111111111111111111111111111111111112", // Wrapped SOL mint
  "BPFLoader1111111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "LoaderV411111111111111111111111111111111111",
  "NativeLoader1111111111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "KeccakSecp256k11111111111111111111111111111",
  "Sysvar1111111111111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "Sysvar1nstructions1111111111111111111111111",
  "SysvarRecentB1ockHashes11111111111111111111",
  "SysvarS1otHashes111111111111111111111111111",
  "SysvarS1otHistory11111111111111111111111111",
  "SysvarStakeHistory1111111111111111111111111",
  "SysvarEpochSchedu1e111111111111111111111111",
  "SysvarFees111111111111111111111111111111111",
  "SysvarRewards111111111111111111111111111111",
  "SysvarEpochRewards1111111111111111111111111",
  "SysvarLastRestartS1ot1111111111111111111111",
]);

const RESERVED_PROGRAM_ID_SET = new Set(RESERVED_PROGRAM_IDS_B58);

class PinProgramError extends Error {
  constructor(message) {
    super(message);
    this.name = "PinProgramError";
  }
}

const PIN_FLAGS = Object.assign(Object.create(null), {
  "program-id": "v",
  so: "v",
  cluster: "v",
  rpc: "m",
  "rpc-2": "v",
  "genesis-hash": "v",
  "allow-single-rpc": "b",
  "allow-mutable": "b",
  commitment: "v",
});

function formatHelp() {
  return [
    "No1d Swap Solana Deployment Pin & ELF Verifier (read-only)",
    "",
    "Usage:",
    "  node sol/scripts/pin-program.js \\",
    "    --program-id BASE58 \\",
    "    --so PATH \\",
    "    --cluster mainnet-beta|devnet \\",
    "    --rpc URL [--rpc URL2 | --rpc-2 URL2] \\",
    "    [--genesis-hash BASE58] \\",
    "    [--allow-single-rpc] \\",
    "    [--allow-mutable] \\",
    "    [--commitment finalized|confirmed]",
    "",
    "Fail-closed rules:",
    "  - mainnet-beta forbids --genesis-hash, --allow-single-rpc, --allow-mutable, --commitment processed,",
    "    pins verification commitment to finalized, and refuses mutable programs.",
    "  - devnet forbids setting --genesis-hash to MAINNET_GENESIS_HASH and refuses mutable programs",
    "    unless --allow-mutable is explicitly specified.",
    "  - Verifies exact byte-for-byte ELF match and strict 0x00 trailing ProgramData padding.",
  ].join("\n");
}

function camel(s) {
  return s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

function scrubSensitiveToken(tok) {
  const s = String(tok);
  if (!s.includes("://") && !s.includes("?") && !s.includes("@")) {
    return s;
  }
  if (s.includes(",")) {
    return s
      .split(",")
      .map((part) => scrubSensitiveToken(part.trim()))
      .join(",");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/\S/i.test(s)) {
    return redactEndpointUrl(s);
  }
  if (s.includes("://")) {
    const scrubbed = scrubUrlText(s);
    if (!scrubbed.includes("?") && !scrubbed.includes("@")) {
      return scrubbed;
    }
    return "<redacted-url>";
  }
  try {
    const u = new URL(`https://${s}`);
    if (u.host && !u.host.includes("?") && !u.host.includes("@")) {
      return `${u.host}/<redacted>`;
    }
  } catch {
    // Fall through to generic redaction.
  }
  return "<redacted-url>";
}

function extractCandidateUrls(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  const addValue = (val) => {
    if (typeof val !== "string") return;
    for (const part of val.split(",")) {
      const item = part.trim();
      if (!item) continue;
      if (item.includes("://") || item.includes("?") || item.includes("@")) {
        out.push(item);
      }
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== "string") continue;
    if (tok.startsWith("--rpc=")) {
      addValue(tok.slice("--rpc=".length));
    } else if (tok.startsWith("--rpc-2=")) {
      addValue(tok.slice("--rpc-2=".length));
    } else if (tok === "--rpc" || tok === "--rpc-2") {
      if (i + 1 < argv.length && typeof argv[i + 1] === "string") {
        addValue(argv[i + 1]);
      }
    } else {
      if (tok.startsWith("--")) {
        const eq = tok.indexOf("=");
        if (eq >= 0) {
          addValue(tok.slice(eq + 1));
        }
      }
      addValue(tok);
    }
  }
  return out;
}

function scrubErrorText(msg, rawUrls = []) {
  let out = scrubUrlText(msg, rawUrls);
  if (Array.isArray(rawUrls) && rawUrls.length > 0) {
    const schemeless = Array.from(
      new Set(
        rawUrls.filter(
          (raw) =>
            typeof raw === "string" &&
            raw.length >= 4 &&
            !raw.includes("://") &&
            (raw.includes("?") || raw.includes("@"))
        )
      )
    ).sort((a, b) => b.length - a.length);
    for (const raw of schemeless) {
      out = out.split(raw).join(scrubSensitiveToken(raw));
    }
  }
  return out;
}

function parsePinArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new PinProgramError("argv must be an array");
  }
  const args = Object.assign(Object.create(null), { rpcList: [] });
  const seen = new Set();

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== "string") {
      throw new PinProgramError("argv entries must be strings");
    }
    if (tok === "-h" || tok === "--help") {
      return { help: true, args };
    }
    if (!tok.startsWith("--")) {
      const safeTok = scrubSensitiveToken(tok);
      throw new PinProgramError(`unexpected argument "${safeTok}"`);
    }
    const body = tok.slice(2);
    const eq = body.indexOf("=");
    const name = eq >= 0 ? body.slice(0, eq) : body;
    const inlineVal = eq >= 0 ? body.slice(eq + 1) : undefined;

    if (!Object.prototype.hasOwnProperty.call(PIN_FLAGS, name)) {
      throw new PinProgramError(`unknown flag --${scrubSensitiveToken(name)}`);
    }
    const kind = PIN_FLAGS[name];
    if (kind !== "m") {
      if (seen.has(name)) {
        throw new PinProgramError(`duplicate flag --${name}`);
      }
      seen.add(name);
    }

    if (kind === "b") {
      if (inlineVal !== undefined) {
        throw new PinProgramError(`boolean flag --${name} does not take a value`);
      }
      args[camel(name)] = true;
    } else {
      let val = inlineVal;
      if (val === undefined) {
        val = argv[++i];
        if (val === undefined || typeof val !== "string" || val.startsWith("--")) {
          throw new PinProgramError(`--${name} requires a value`);
        }
      }
      if (val.trim().length === 0) {
        throw new PinProgramError(`--${name} requires a non-empty value`);
      }
      if (kind === "m") {
        const items = val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (items.length === 0) {
          throw new PinProgramError(`--${name} requires a non-empty value`);
        }
        args.rpcList.push(...items);
      } else {
        args[camel(name)] = val.trim();
      }
    }
  }

  if (args.rpc2 !== undefined) {
    args.rpcList.push(args.rpc2);
  }
  return { help: false, args };
}

function normalizeClusterStrict(raw) {
  if (raw === undefined || String(raw).trim().length === 0) {
    throw new PinProgramError("missing required --cluster (mainnet-beta|devnet)");
  }
  const c = String(raw).trim().toLowerCase();
  if (c === "mainnet-beta" || c === "mainnet") return "mainnet-beta";
  if (c === "devnet") return "devnet";
  throw new PinProgramError(
    `unsupported --cluster "${scrubSensitiveToken(raw)}": expected mainnet-beta or devnet`
  );
}

function parseProgramIdStrict(raw) {
  if (raw === undefined || String(raw).trim().length === 0) {
    throw new PinProgramError("missing required --program-id BASE58");
  }
  let buf;
  try {
    buf = decodePubkey(String(raw).trim());
  } catch (err) {
    throw new PinProgramError(`invalid --program-id: ${err.message}`);
  }
  const b58 = encodePubkey(buf);
  if (RESERVED_PROGRAM_ID_SET.has(b58)) {
    throw new PinProgramError(`refusing reserved Solana ID as --program-id: ${b58}`);
  }
  return { buf, b58 };
}

/**
 * Safely read a local `.so` ELF binary without following symlinks and enforcing non-empty / <= 4 MiB / `\x7fELF`.
 */
function readVerifiedLocalSo(soPath, fsMod = nodeFs) {
  if (soPath === undefined || String(soPath).trim().length === 0) {
    throw new PinProgramError("missing required --so PATH");
  }
  const resolved = path.resolve(String(soPath).trim());
  let lst;
  try {
    lst = fsMod.lstatSync(resolved);
  } catch (err) {
    throw new PinProgramError(`cannot stat --so ${resolved}: ${err.message}`);
  }
  if (lst.isSymbolicLink()) {
    throw new PinProgramError(`refusing symlink --so ${resolved}`);
  }
  if (!lst.isFile()) {
    throw new PinProgramError(`refusing non-regular file --so ${resolved}`);
  }
  if (lst.size <= 0) {
    throw new PinProgramError(`empty --so file: ${resolved}`);
  }
  if (lst.size > MAX_SO_BYTES) {
    throw new PinProgramError(
      `--so ${resolved} exceeds ${MAX_SO_BYTES} byte limit (${lst.size} bytes)`
    );
  }

  let data;
  if (
    typeof fsMod.openSync === "function" &&
    typeof fsMod.fstatSync === "function" &&
    typeof fsMod.readSync === "function" &&
    typeof fsMod.closeSync === "function" &&
    fsMod.constants
  ) {
    const flags =
      fsMod.constants.O_RDONLY |
      (fsMod.constants.O_NOFOLLOW || 0) |
      (fsMod.constants.O_NONBLOCK || 0);
    let fd;
    try {
      fd = fsMod.openSync(resolved, flags);
    } catch (err) {
      if (err && err.code === "ELOOP") {
        throw new PinProgramError(`refusing symlink --so ${resolved}`);
      }
      throw new PinProgramError(`cannot open --so ${resolved}: ${err && err.message ? err.message : String(err)}`);
    }
    try {
      let fst;
      try {
        fst = fsMod.fstatSync(fd);
      } catch (err) {
        throw new PinProgramError(`cannot fstat --so ${resolved}: ${err && err.message ? err.message : String(err)}`);
      }
      if (!fst.isFile()) {
        throw new PinProgramError(`refusing non-regular file --so ${resolved}`);
      }
      if (
        process.platform !== "win32" &&
        lst.dev !== undefined &&
        fst.dev !== undefined &&
        lst.ino !== undefined &&
        fst.ino !== undefined &&
        (fst.dev !== lst.dev || fst.ino !== lst.ino)
      ) {
        throw new PinProgramError(`--so ${resolved} changed on disk while opening (TOCTOU mismatch)`);
      }
      if (fst.size <= 0) {
        throw new PinProgramError(`empty --so file: ${resolved}`);
      }
      if (fst.size > MAX_SO_BYTES) {
        throw new PinProgramError(
          `--so ${resolved} exceeds ${MAX_SO_BYTES} byte limit (${fst.size} bytes)`
        );
      }
      const chunks = [];
      let total = 0;
      const chunkBuf = Buffer.alloc(64 * 1024);
      while (true) {
        let n;
        try {
          n = fsMod.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
        } catch (err) {
          throw new PinProgramError(`cannot read --so ${resolved}: ${err && err.message ? err.message : String(err)}`);
        }
        if (n === 0) break;
        total += n;
        if (total > MAX_SO_BYTES) {
          throw new PinProgramError(`--so ${resolved} exceeded ${MAX_SO_BYTES} bytes while reading`);
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      }
      data = Buffer.concat(chunks, total);
    } finally {
      try {
        fsMod.closeSync(fd);
      } catch {
        // Ignore close error on unwind.
      }
    }
  } else {
    try {
      data = fsMod.readFileSync(resolved);
    } catch (err) {
      throw new PinProgramError(`cannot read --so ${resolved}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  if (data.length === 0) {
    throw new PinProgramError(`empty --so file: ${resolved}`);
  }
  if (data.length > MAX_SO_BYTES) {
    throw new PinProgramError(
      `--so ${resolved} exceeds ${MAX_SO_BYTES} byte limit (${data.length} bytes)`
    );
  }
  if (data.length < ELF_MAGIC.length || !data.subarray(0, ELF_MAGIC.length).equals(ELF_MAGIC)) {
    throw new PinProgramError(`--so ${resolved} is not a valid ELF binary (missing \\x7fELF header)`);
  }

  return { resolvedPath: resolved, bytes: data };
}

function formatRustByteArray(pubkey32) {
  if (!(pubkey32 instanceof Uint8Array) || pubkey32.length !== 32) {
    throw new PinProgramError("expected 32-byte pubkey");
  }
  const lines = [];
  for (let i = 0; i < 32; i += 8) {
    const row = Array.from(pubkey32.subarray(i, i + 8))
      .map((b) => `0x${b.toString(16).padStart(2, "0")}`)
      .join(", ");
    lines.push(`    ${row},`);
  }
  return `[\n${lines.join("\n")}\n]`;
}

function buildPinSnippets(programIdBuf, programIdB58) {
  return {
    swapCliSolParamsRs: `pinned_program_id: Some(${formatRustByteArray(programIdBuf)}),`,
    uiSolInvitationJs: `mainnet: "${programIdB58}",`,
    solCodecJs: [
      `const MAINNET_HTLC_PROGRAM_ID_B58 = "${programIdB58}";`,
      "const MAINNET_HTLC_PROGRAM_ID = decodePubkey(MAINNET_HTLC_PROGRAM_ID_B58);",
    ].join("\n"),
    programIdBytesHex: Buffer.from(programIdBuf).toString("hex"),
  };
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function findFirstMismatchOffset(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return i;
  }
  return len;
}

/**
 * Verify a deployed upgradeable Solana program's immutability & exact on-chain ELF against `--so`.
 */
async function runPinProgram(rawArgv, opts = {}) {
  const fsMod = opts.fs || nodeFs;
  const stdout = opts.stdout || process.stdout;
  const candidateUrls = extractCandidateUrls(rawArgv);
  let parsedRpcList = [];

  try {
    const { help, args } = parsePinArgs(rawArgv);
    parsedRpcList = Array.isArray(args.rpcList) ? args.rpcList : [];

    if (help) {
      const text = formatHelp();
      stdout.write(text + "\n");
      return { help: true, text };
    }

    const cluster = normalizeClusterStrict(args.cluster);
    const warnings = [];
    // Enforce strict mainnet vs devnet policy gates BEFORE reading files or calling RPCs.
    if (args.genesisHash !== undefined && cluster === "mainnet-beta") {
      throw new PinProgramError(
        "--genesis-hash is forbidden on mainnet-beta: Mainnet genesis hash is strictly pinned"
      );
    }
    if (args.allowSingleRpc && cluster === "mainnet-beta") {
      throw new PinProgramError(
        "--allow-single-rpc is forbidden on mainnet-beta: dual-RPC consensus (>= 2 distinct endpoints) is mandatory"
      );
    }
    if (args.allowMutable && cluster === "mainnet-beta") {
      throw new PinProgramError(
        "--allow-mutable is forbidden on mainnet-beta: Mainnet HTLC program must be strictly immutable"
      );
    }

    let commitment = args.commitment !== undefined ? args.commitment : "finalized";
    try {
      validateCommitment(commitment);
    } catch (err) {
      throw new PinProgramError(err.message);
    }
    if (commitment === "processed") {
      throw new PinProgramError(
        cluster === "mainnet-beta"
          ? '--commitment processed is forbidden on mainnet-beta; verification is pinned to "finalized"'
          : '--commitment processed is forbidden; use "finalized" or "confirmed"'
      );
    }
    if (cluster === "mainnet-beta" && commitment !== "finalized") {
      warnings.push(
        `WARNING: mainnet-beta verification pins commitment to "finalized" (requested "${commitment}")`
      );
      commitment = "finalized";
    }

    let expectedGenesisHash;
    if (args.genesisHash !== undefined) {
      let genBuf;
      try {
        genBuf = decodePubkey(args.genesisHash);
      } catch (err) {
        throw new PinProgramError(`invalid --genesis-hash: ${err.message}`);
      }
      expectedGenesisHash = encodePubkey(genBuf);
      if (expectedGenesisHash === MAINNET_GENESIS_HASH) {
        throw new PinProgramError(
          "--genesis-hash cannot be set to MAINNET_GENESIS_HASH on devnet; use --cluster mainnet-beta"
        );
      }
      warnings.push(
        `WARNING: overriding expected devnet genesis hash with ${expectedGenesisHash} (devnet/local validator only)`
      );
    }

    const { buf: programIdBuf, b58: programIdB58 } = parseProgramIdStrict(args.programId);
    const localSo = readVerifiedLocalSo(args.so, fsMod);

    if (!opts.rpcClient && args.rpcList.length === 0) {
      throw new PinProgramError("missing required --rpc URL (dual-RPC requires >= 2 distinct endpoints)");
    }

    if (cluster === "mainnet-beta") {
      for (const rawEp of args.rpcList) {
        let parsedEp;
        try {
          parsedEp = new URL(rawEp);
        } catch {
          throw new PinProgramError(`invalid RPC URL on mainnet-beta: ${redactEndpointUrl(rawEp)}`);
        }
        if (parsedEp.protocol === "http:" && !isLocalhostHostname(parsedEp.hostname)) {
          throw new PinProgramError(
            `refusing plain http:// RPC endpoint ${redactEndpointUrl(rawEp)} on mainnet-beta (https:// required)`
          );
        }
      }
    }

    let client;
    if (opts.rpcClient) {
      client = opts.rpcClient;
    } else {
      client = createSolanaRpcClient({
        endpoints: args.rpcList,
        cluster,
        expectedGenesisHash,
        allowSingleRpc: Boolean(args.allowSingleRpc),
        fetchFn: opts.fetchFn || globalThis.fetch,
      });
    }

    const clusterInfo = await client.verifyCluster();
    if (!clusterInfo || clusterInfo.verified !== true || clusterInfo.cluster !== cluster) {
      throw new PinProgramError(
        `Cluster verification mismatch: expected "${cluster}", got "${clusterInfo ? clusterInfo.cluster : "unknown"}"`
      );
    }
    if (cluster === "mainnet-beta" && clusterInfo.genesisHash !== MAINNET_GENESIS_HASH) {
      throw new PinProgramError(
        `Mainnet genesis hash mismatch: expected ${MAINNET_GENESIS_HASH}, got ${clusterInfo.genesisHash}`
      );
    }

    // Fetch Program + ProgramData in one dual-RPC consensus step (zero second-fetch TOCTOU).
    const programInfo = await client.verifyProgramImmutable(programIdB58, {
      commitment,
      includeProgramData: true,
    });

    if (!programInfo.immutable) {
      if (cluster === "mainnet-beta") {
        throw new PinProgramError(
          `Refusing mutable HTLC program ${programIdB58} on mainnet-beta (upgradeAuthority=${programInfo.upgradeAuthorityB58})`
        );
      }
      if (!args.allowMutable) {
        throw new PinProgramError(
          `Refusing mutable HTLC program ${programIdB58} on devnet (upgradeAuthority=${programInfo.upgradeAuthorityB58}); pass --allow-mutable only for pre-finalization devnet checks`
        );
      }
      warnings.push(
        `WARNING [--allow-mutable]: program ${programIdB58} is STILL upgradeable (upgradeAuthority=${programInfo.upgradeAuthorityB58}); NEVER pin a mutable program for Mainnet`
      );
    }

    const pdInfo = programInfo.programData;
    if (!pdInfo || !(pdInfo.data instanceof Uint8Array)) {
      throw new PinProgramError(
        `Missing consensus ProgramData payload for ${programInfo.programDataAddressB58}`
      );
    }
    if (pdInfo.owner !== BPF_LOADER_UPGRADEABLE_ID_B58) {
      throw new PinProgramError(
        `ProgramData ${programInfo.programDataAddressB58} owner is ${pdInfo.owner}, expected ${BPF_LOADER_UPGRADEABLE_ID_B58}`
      );
    }
    if (pdInfo.executable) {
      throw new PinProgramError(
        `ProgramData ${programInfo.programDataAddressB58} must not be marked executable`
      );
    }
    if (pdInfo.data.length < UPGRADEABLE_PROGRAMDATA_HEADER_SIZE) {
      throw new PinProgramError(
        `ProgramData ${programInfo.programDataAddressB58} too short (${pdInfo.data.length} < ${UPGRADEABLE_PROGRAMDATA_HEADER_SIZE})`
      );
    }

    const pdParsed = parseUpgradeableLoaderProgramData(pdInfo.data);
    if (
      pdParsed.slot !== programInfo.slot ||
      pdParsed.upgradeAuthorityB58 !== programInfo.upgradeAuthorityB58
    ) {
      throw new PinProgramError(
        `ProgramData state changed between parses (slot ${programInfo.slot}->${pdParsed.slot}, authority ${programInfo.upgradeAuthorityB58}->${pdParsed.upgradeAuthorityB58})`
      );
    }

    const onChainElf = pdInfo.data.subarray(UPGRADEABLE_PROGRAMDATA_HEADER_SIZE);
    if (onChainElf.length < localSo.bytes.length) {
      throw new PinProgramError(
        `On-chain ELF truncated vs local .so: on-chain=${onChainElf.length} bytes < local=${localSo.bytes.length} bytes`
      );
    }

    const onChainTrimmed = onChainElf.subarray(0, localSo.bytes.length);
    if (!onChainTrimmed.equals(localSo.bytes)) {
      const mismatchAt = findFirstMismatchOffset(onChainTrimmed, localSo.bytes);
      throw new PinProgramError(
        `On-chain ELF mismatch vs local ${localSo.resolvedPath} at byte offset ${mismatchAt} (local=0x${localSo.bytes[mismatchAt].toString(16).padStart(2, "0")} vs onChain=0x${onChainTrimmed[mismatchAt].toString(16).padStart(2, "0")})`
      );
    }

    for (let i = localSo.bytes.length; i < onChainElf.length; i++) {
      if (onChainElf[i] !== 0) {
        throw new PinProgramError(
          `Non-zero trailing byte in on-chain ProgramData at ELF offset ${i}: 0x${onChainElf[i].toString(16).padStart(2, "0")} (expected strict 0x00 padding)`
        );
      }
    }

    const localSha256 = sha256Hex(localSo.bytes);
    const onChainSha256 = sha256Hex(onChainTrimmed);
    if (localSha256 !== onChainSha256) {
      throw new PinProgramError(
        `SHA-256 mismatch between local (${localSha256}) and on-chain ELF (${onChainSha256})`
      );
    }

    const trailingZeroPaddingBytes = onChainElf.length - localSo.bytes.length;
    const pinSnippets =
      cluster === "mainnet-beta" && programInfo.immutable === true
        ? buildPinSnippets(programIdBuf, programIdB58)
        : null;

    const result = {
      ok: true,
      cluster: clusterInfo.cluster,
      genesisHash: clusterInfo.genesisHash,
      endpoints: (clusterInfo.endpoints || []).map(redactEndpointUrl),
      programId: programIdB58,
      programDataAddress: programInfo.programDataAddressB58,
      slot: programInfo.slot.toString(),
      immutable: programInfo.immutable,
      upgradeAuthority: programInfo.upgradeAuthorityB58,
      commitment,
      localSoPath: localSo.resolvedPath,
      localSoBytes: localSo.bytes.length,
      onChainElfSlotBytes: onChainElf.length,
      trailingZeroPaddingBytes,
      elfSha256: localSha256,
      elfVerified: true,
      warnings,
      pinSnippets,
    };

    stdout.write(JSON.stringify(result, null, 2) + "\n");
    return result;
  } catch (err) {
    const clean = scrubErrorText(
      err && err.message ? err.message : String(err),
      [...candidateUrls, ...parsedRpcList]
    );
    throw new PinProgramError(clean);
  }
}

if (require.main === module) {
  runPinProgram(process.argv.slice(2)).catch((err) => {
    const rawRpcTokens = extractCandidateUrls(process.argv.slice(2));
    const clean = scrubErrorText(
      err && err.message ? err.message : String(err),
      rawRpcTokens
    );
    process.stderr.write(`Error: ${clean}\n`);
    process.exit(1);
  });
}

module.exports = {
  ELF_MAGIC,
  MAX_SO_BYTES,
  PinProgramError,
  RESERVED_PROGRAM_IDS_B58,
  RESERVED_PROGRAM_ID_SET,
  buildPinSnippets,
  extractCandidateUrls,
  formatHelp,
  formatRustByteArray,
  parsePinArgs,
  readVerifiedLocalSo,
  runPinProgram,
  scrubErrorText,
  scrubSensitiveToken,
};
