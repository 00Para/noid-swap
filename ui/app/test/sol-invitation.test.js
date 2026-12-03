"use strict";

/**
 * Exhaustive offline tests for `ui/app/lib/sol-invitation.js` (`no1dinv1:` v: 3 Solana codec).
 *
 * Verifies:
 *  1. Byte-for-byte parity of constants, Base58, and `isOnEd25519Curve` against
 *     `sol/src/{base58,ed25519,codec}.js`, `sol/htlc/src/constants.rs`, and `swap-cli/src/sol_params.rs`.
 *  2. Zero-dep self-containment (no imports outside `ui/app/lib/` or Node built-ins).
 *  3. Round-trip `buildSolInvitation` -> `encodeSolInvite` -> `decodeSolInvite` -> `parseSolInvitationJson`
 *     across `devnet` & `localnet` (`SOL`, `USDC`), plus `canonicalCode` invariance.
 *  4. Every fail-closed security rejection (mainnet unpinned, devnet/localnet USDT, 890,880 SOL floor,
 *     caps/dust, off-curve PDAs, reserved program/sysvar/mint IDs, address collisions, mint mismatches,
 *     checksum/truncation/base64url/BOM/size/duplicate-key/unknown-key/cross-version/secret-key/prototype-pollution,
 *     and v:1/v:2 rejection).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const solInv = require("../lib/sol-invitation");
const ethInv = require("../lib/invitation");
const { makeSettings, noidAddress, BOB_NOID, ALICE_NOID, BOB_ETH } = require("./steps-fixtures/settings");

const REPO = path.resolve(__dirname, "..", "..", "..");
const solBase58 = require(path.join(REPO, "sol", "src", "base58.js"));
const solEd25519 = require(path.join(REPO, "sol", "src", "ed25519.js"));
const solCodec = require(path.join(REPO, "sol", "src", "codec.js"));

// Deterministic valid non-reserved Solana program ID and on-curve Ed25519 Bob pubkey.
const TEST_PROGRAM_KP = solEd25519.keypairFromSeed(Buffer.alloc(32, 0x31));
const TEST_PROGRAM_ID = solBase58.encodePubkey(TEST_PROGRAM_KP.publicKey32);
const OTHER_PROGRAM_ID = solBase58.encodePubkey(solEd25519.keypairFromSeed(Buffer.alloc(32, 0x32)).publicKey32);
const TEST_BOB_KP = solEd25519.keypairFromSeed(Buffer.alloc(32, 0x55));
const TEST_BOB_SOL = solBase58.encodePubkey(TEST_BOB_KP.publicKey32);

function wrapEnvelope(payloadTextOrBuf) {
  const payload = Buffer.isBuffer(payloadTextOrBuf)
    ? payloadTextOrBuf
    : Buffer.from(payloadTextOrBuf, "utf8");
  const csum = crypto.createHash("sha256").update(payload).digest().subarray(0, solInv.CHECKSUM_BYTES);
  return solInv.CODE_PREFIX + Buffer.concat([payload, csum]).toString("base64url");
}

function makeRawInvite(overrides = {}) {
  return {
    kind: solInv.KIND,
    v: 3,
    chain: "solana",
    network: "devnet",
    asset: "SOL",
    mint: null,
    program: TEST_PROGRAM_ID,
    contract_version: 2,
    noid_micronoid: "10000000",
    sol_amount_units: "100000000",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
    ...overrides,
  };
}

function parseRustStructFieldU64(rsSource, constName, fieldName) {
  const blockRe = new RegExp(`pub const ${constName}:\\s*SolGates\\s*=\\s*SolGates\\s*\\{([\\s\\S]*?)\\n\\};`);
  const block = blockRe.exec(rsSource);
  assert.ok(block, `Could not find ${constName} in swap-cli/src/sol_params.rs`);
  const fieldRe = new RegExp(`\\b${fieldName}:\\s*([0-9_A-Z]+)\\s*,`);
  const m = fieldRe.exec(block[1]);
  assert.ok(m, `Could not find ${constName}.${fieldName} in swap-cli/src/sol_params.rs`);
  return m[1];
}

function parseRustConstStr(rsSource, constName) {
  const re = new RegExp(`pub const ${constName}:\\s*&str\\s*=\\s*"([^"]+)"\\s*;`);
  const m = re.exec(rsSource);
  assert.ok(m, `Could not find const ${constName} in Rust source`);
  return m[1];
}

function parseRustConstU64(rsSource, constName) {
  const re = new RegExp(`pub const ${constName}:\\s*u64\\s*=\\s*([0-9_]+)\\s*;`);
  const m = re.exec(rsSource);
  assert.ok(m, `Could not find u64 const ${constName} in Rust source`);
  return BigInt(m[1].replace(/_/g, ""));
}

function parseRustDecodePubkeyConst(rsSource, constName) {
  const re = new RegExp(`pub const ${constName}:\\s*Pubkey\\s*=\\s*decode_pubkey_const\\("([^"]+)"\\);`);
  const m = re.exec(rsSource);
  assert.ok(m, `Could not find decode_pubkey_const for ${constName}`);
  return m[1];
}

// ------------------------------------------------------------------ 1. Parity & Quarantine Tests

test("1. Self-containment: sol-invitation.js requires ONLY Node built-ins and ./bech32", () => {
  const src = fs.readFileSync(path.join(REPO, "ui", "app", "lib", "sol-invitation.js"), "utf8");
  const requires = [...src.matchAll(/\brequire\(\s*(["'])([^"'\n]+)\1\s*\)/g)].map((m) => m[2]);
  assert.deepEqual(requires.sort(), ["./bech32", "node:crypto"]);
});

test("2. Exact constant parity with swap-cli/src/sol_params.rs, sol/htlc/src/constants.rs, and sol/src/codec.js", () => {
  const solParamsRs = fs.readFileSync(path.join(REPO, "swap-cli", "src", "sol_params.rs"), "utf8");
  const htlcConstantsRs = fs.readFileSync(path.join(REPO, "sol", "htlc", "src", "constants.rs"), "utf8");

  // Genesis hashes
  const rsMainnetGenesis = parseRustConstStr(solParamsRs, "MAINNET_GENESIS_HASH");
  const rsDevnetGenesis = parseRustConstStr(solParamsRs, "DEVNET_GENESIS_HASH");
  assert.equal(solInv.MAINNET_GENESIS_HASH, rsMainnetGenesis);
  assert.equal(solInv.DEVNET_GENESIS_HASH, rsDevnetGenesis);
  assert.equal(solInv.SOL_GENESIS_HASHES.mainnet, solCodec.MAINNET_GENESIS_HASH);
  assert.equal(solInv.SOL_GENESIS_HASHES.devnet, solCodec.DEVNET_GENESIS_HASH);
  assert.equal(solInv.SOL_GENESIS_HASHES.localnet, null);

  // Rent-exemption zero-byte floor
  const rsRentFloor = parseRustConstU64(solParamsRs, "SOLANA_RENT_EXEMPT_ZERO_BYTES");
  assert.equal(rsRentFloor, 890_880n);
  assert.equal(solInv.SOLANA_RENT_EXEMPT_ZERO_BYTES, rsRentFloor);
  assert.equal(solInv.MIN_NATIVE_SOL_LAMPORTS, solCodec.SOLANA_RENT_EXEMPT_ZERO_BYTES);

  // Exact profile caps from SOL_MAINNET, SOL_DEVNET, SOL_REHEARSAL in sol_params.rs
  const profiles = [
    ["mainnet", "SOL_MAINNET"],
    ["devnet", "SOL_DEVNET"],
    ["localnet", "SOL_REHEARSAL"],
  ];
  for (const [net, rsStruct] of profiles) {
    const rsMaxNoid = BigInt(parseRustStructFieldU64(solParamsRs, rsStruct, "max_noid_micro").replace(/_/g, ""));
    const rsMaxSol = BigInt(parseRustStructFieldU64(solParamsRs, rsStruct, "max_sol_lamports").replace(/_/g, ""));
    const rsMaxSpl = BigInt(parseRustStructFieldU64(solParamsRs, rsStruct, "max_spl_units").replace(/_/g, ""));
    const rsMinSolSym = parseRustStructFieldU64(solParamsRs, rsStruct, "min_native_sol_lamports");
    assert.equal(rsMinSolSym, "SOLANA_RENT_EXEMPT_ZERO_BYTES");

    assert.equal(solInv.SOL_NETWORK_SPECS[net].maxNoidMicro, rsMaxNoid, `${net}.maxNoidMicro`);
    assert.equal(solInv.SOL_NETWORK_SPECS[net].maxSolLamports, rsMaxSol, `${net}.maxSolLamports`);
    assert.equal(solInv.SOL_NETWORK_SPECS[net].maxSplUnits, rsMaxSpl, `${net}.maxSplUnits`);
    assert.equal(solInv.SOL_NETWORK_SPECS[net].minNativeSolLamports, rsRentFloor, `${net}.minNativeSolLamports`);

    assert.equal(solInv.SOL_ASSET_SPECS[net].SOL.minBaseUnits, rsRentFloor);
    assert.equal(solInv.SOL_ASSET_SPECS[net].SOL.maxBaseUnits, rsMaxSol);
    assert.equal(solInv.SOL_ASSET_SPECS[net].SOL.decimals, 9);
    assert.equal(solInv.SOL_ASSET_SPECS[net].SOL.mint, null);
    assert.equal(solInv.SOL_ASSET_SPECS[net].USDC.minBaseUnits, 1n);
    assert.equal(solInv.SOL_ASSET_SPECS[net].USDC.maxBaseUnits, rsMaxSpl);
    assert.equal(solInv.SOL_ASSET_SPECS[net].USDC.decimals, 6);
  }

  // Mainnet pinned_program_id in sol_params.rs matches SOL_PINNED_PROGRAMS.mainnet and sol/src/codec.js
  assert.match(solParamsRs, /pub const SOL_MAINNET:[\s\S]*?pinned_program_id:\s*Some\(\[/);
  assert.equal(solInv.SOL_PINNED_PROGRAMS.mainnet, "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW");
  assert.equal(solInv.SOL_PINNED_PROGRAMS.mainnet, solCodec.MAINNET_HTLC_PROGRAM_ID_B58);
  assert.equal(solInv.SOL_PINNED_PROGRAMS.devnet, null);
  assert.equal(solInv.SOL_PINNED_PROGRAMS.localnet, null);

  // Asset ordering: USDT strictly listed before USDC on mainnet; devnet/localnet refuse USDT
  assert.deepEqual(Object.keys(solInv.SOL_ASSET_SPECS.mainnet), ["SOL", "USDT", "USDC"]);
  assert.deepEqual(Object.keys(solInv.SOL_ASSET_SPECS.devnet), ["SOL", "USDC"]);
  assert.deepEqual(Object.keys(solInv.SOL_ASSET_SPECS.localnet), ["SOL", "USDC"]);
  assert.equal(solInv.SOL_ASSET_SPECS.mainnet.USDT.issuer, "Tether");
  assert.equal(solInv.SOL_ASSET_SPECS.mainnet.USDC.issuer, "Circle");
  assert.equal(solInv.SOL_ASSET_SPECS.mainnet.USDT.maxBaseUnits, solInv.SOL_NETWORK_SPECS.mainnet.maxSplUnits);

  // Exact pinned program & mint IDs across sol/htlc/src/constants.rs, sol/src/codec.js, and sol-invitation.js
  assert.equal(solInv.SYSTEM_PROGRAM_ID_B58, solCodec.SYSTEM_PROGRAM_ID_B58);
  assert.equal(solInv.SPL_TOKEN_PROGRAM_ID_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "SPL_TOKEN_PROGRAM_ID"));
  assert.equal(solInv.SPL_TOKEN_PROGRAM_ID_B58, solCodec.SPL_TOKEN_PROGRAM_ID_B58);
  assert.equal(solInv.SPL_TOKEN_2022_PROGRAM_ID_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "SPL_TOKEN_2022_PROGRAM_ID"));
  assert.equal(solInv.SPL_TOKEN_2022_PROGRAM_ID_B58, solCodec.SPL_TOKEN_2022_PROGRAM_ID_B58);
  assert.equal(solInv.ASSOCIATED_TOKEN_PROGRAM_ID_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "ASSOCIATED_TOKEN_PROGRAM_ID"));
  assert.equal(solInv.ASSOCIATED_TOKEN_PROGRAM_ID_B58, solCodec.ASSOCIATED_TOKEN_PROGRAM_ID_B58);
  assert.equal(solInv.COMPUTE_BUDGET_PROGRAM_ID_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "COMPUTE_BUDGET_PROGRAM_ID"));
  assert.equal(solInv.COMPUTE_BUDGET_PROGRAM_ID_B58, solCodec.COMPUTE_BUDGET_PROGRAM_ID_B58);
  assert.equal(solInv.BPF_LOADER_UPGRADEABLE_ID_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "BPF_LOADER_UPGRADEABLE_ID"));
  assert.equal(solInv.BPF_LOADER_UPGRADEABLE_ID_B58, solCodec.BPF_LOADER_UPGRADEABLE_ID_B58);
  assert.equal(solInv.MAINNET_USDT_MINT_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "MAINNET_USDT_MINT"));
  assert.equal(solInv.MAINNET_USDT_MINT_B58, solCodec.MAINNET_USDT_MINT_B58);
  assert.equal(solInv.MAINNET_USDC_MINT_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "MAINNET_USDC_MINT"));
  assert.equal(solInv.MAINNET_USDC_MINT_B58, solCodec.MAINNET_USDC_MINT_B58);
  assert.equal(solInv.DEVNET_USDC_MINT_B58, parseRustDecodePubkeyConst(htlcConstantsRs, "DEVNET_USDC_MINT"));
  assert.equal(solInv.DEVNET_USDC_MINT_B58, solCodec.DEVNET_USDC_MINT_B58);
});

test("3. Base58 codec matches sol/src/base58.js byte-for-byte on valid and invalid inputs", () => {
  assert.equal(solInv.BASE58_ALPHABET, solBase58.BASE58_ALPHABET);
  assert.equal(solInv.BASE58_PUBKEY_MAX_LEN, solBase58.BASE58_PUBKEY_MAX_LEN);

  // Edge buffers + 100 deterministic 32-byte vectors + all reserved Solana IDs
  const samples = [
    Buffer.alloc(32, 0x00),
    Buffer.alloc(32, 0xff),
    Buffer.from([0x00, ...Array(31).fill(0xff)]),
    Buffer.from([...Array(31).fill(0x00), 0x01]),
    Buffer.from([0x01, ...Array(31).fill(0x00)]),
  ];
  for (let i = 0; i < 100; i++) {
    samples.push(crypto.createHash("sha256").update(`b58-parity-${i}`).digest());
  }
  for (const buf of samples) {
    const a = solInv.encodePubkey(buf);
    const b = solBase58.encodePubkey(buf);
    assert.equal(a, b);
    assert.deepEqual(solInv.decodePubkey(a), buf);
    assert.deepEqual(solInv.decodePubkey(a), solBase58.decodePubkey(a));
    assert.deepEqual(solInv.decodeBase58(a), solBase58.decodeBase58(a));
  }

  for (const reserved of solInv.SOL_RESERVED_PUBKEYS) {
    const decA = solInv.decodePubkey(reserved);
    const decB = solBase58.decodePubkey(reserved);
    assert.deepEqual(decA, decB);
    assert.equal(solInv.encodePubkey(decA), reserved);
    assert.equal(solInv.isReservedSolanaPubkey(reserved), true);
    assert.equal(solInv.isReservedSolanaPubkey(decA), true);
  }

  // Exact 2^256 - 1 boundary succeeds, while 2^256 (+1 -> trailing 'H') overflows and throws
  assert.deepEqual(
    solInv.decodePubkey("JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG"),
    Buffer.alloc(32, 0xff)
  );

  // Malformed Base58 inputs must throw identically in both implementations
  const badPubkeys = [
    "",
    "0".repeat(32),
    "O".repeat(32),
    "I".repeat(32),
    "l".repeat(32),
    "1".repeat(31),
    "1".repeat(33),
    " " + TEST_BOB_SOL,
    TEST_BOB_SOL + " ",
    TEST_BOB_SOL.slice(0, -1) + "\u00e9",
    "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFH", // 2^256 (overflows 32 bytes by 1)
    "z".repeat(44),
    "z".repeat(45),
    "11" + TEST_BOB_SOL.slice(0, 30), // wrong decoded byte length
  ];
  for (const bad of badPubkeys) {
    assert.throws(() => solInv.decodePubkey(bad), `solInv should reject ${JSON.stringify(bad)}`);
    assert.throws(() => solBase58.decodePubkey(bad), `solBase58 should reject ${JSON.stringify(bad)}`);
  }
});

test("4. isOnEd25519Curve matches sol/src/ed25519.js identically across edge cases, keypairs, digests, and PDAs", () => {
  assert.equal(solInv.ED25519_P, solEd25519.ED25519_P);
  assert.equal(solInv.ED25519_D, solEd25519.ED25519_D);

  // Special Edwards points
  const id0 = Buffer.alloc(32, 0);
  id0[0] = 1;
  const id1 = Buffer.from(id0);
  id1[31] = 0x80;
  const ord2 = Buffer.alloc(32, 0xff);
  ord2[0] = 0xec;
  ord2[31] = 0x7f;
  const yEqP = Buffer.alloc(32, 0xff);
  yEqP[0] = 0xed;
  yEqP[31] = 0x7f;
  const basePoint = Buffer.from("5866666666666666666666666666666666666666666666666666666666666666", "hex");
  const off2 = Buffer.alloc(32, 0);
  off2[0] = 2;

  for (const [vec, expected] of [
    [id0, true],
    [id1, true],
    [ord2, true],
    [Buffer.alloc(32, 0), true],
    [yEqP, true],
    [basePoint, true],
    [off2, false],
  ]) {
    assert.equal(solInv.isOnEd25519Curve(vec), expected);
    assert.equal(solInv.isOnEd25519Curve(vec), solEd25519.isOnEd25519Curve(vec));
  }

  // 30 fresh Ed25519 keypairs
  for (let i = 0; i < 30; i++) {
    const kp = solEd25519.generateKeypair();
    assert.equal(solInv.isOnEd25519Curve(kp.publicKey32), true);
    assert.equal(solInv.isOnEd25519Curve(kp.publicKey32), solEd25519.isOnEd25519Curve(kp.publicKey32));
  }

  // 200 deterministic SHA-256 digests
  let on = 0;
  let off = 0;
  for (let i = 0; i < 200; i++) {
    const d = crypto.createHash("sha256").update(`ed25519-parity-${i}`).digest();
    const a = solInv.isOnEd25519Curve(d);
    const b = solEd25519.isOnEd25519Curve(d);
    assert.equal(a, b, `mismatch on digest ${i}`);
    if (a) on++;
    else off++;
  }
  assert.ok(on > 60 && off > 60, `expected balanced split, got on=${on} off=${off}`);

  // 20 PDAs + ATAs must all be off-curve in both implementations
  for (let i = 0; i < 20; i++) {
    const pda = solEd25519.findProgramAddressSync([Buffer.from("htlc_v1"), Buffer.alloc(32, i + 1)], TEST_PROGRAM_ID);
    assert.equal(solInv.isOnEd25519Curve(pda.pubkey), false);
    assert.equal(solEd25519.isOnEd25519Curve(pda.pubkey), false);
  }
  const ata = solEd25519.findAssociatedTokenAddressSync(TEST_BOB_SOL, solInv.DEVNET_USDC_MINT_B58);
  assert.equal(solInv.isOnEd25519Curve(ata.pubkey), false);

  assert.throws(() => solInv.isOnEd25519Curve(Buffer.alloc(31)), TypeError);
  assert.throws(() => solInv.isOnEd25519Curve(Buffer.alloc(33)), TypeError);
});

// ------------------------------------------------------------------ 2. Round-Trip & Canonical Invariance

test("5. Round-trip buildSolInvitation -> encodeSolInvite -> decodeSolInvite -> parseSolInvitationJson for devnet and localnet (SOL & USDC)", () => {
  const cases = [
    {
      network: "devnet",
      asset: "SOL",
      expectedMint: null,
      expectedProfile: "sol-devnet",
      expectedCluster: "devnet",
      expectedGenesis: solInv.DEVNET_GENESIS_HASH,
      contract_version: 2,
      noid_micronoid: 10_000n, // exact dust floor
      sol_amount_units: 890_880n, // exact rent-exemption floor
      expectedNoidAmount: "0.01",
      expectedSolAmount: "0.00089088",
      expectedDecimals: 9,
      expectWarning: false,
    },
    {
      network: "devnet",
      asset: "SOL",
      expectedMint: null,
      expectedProfile: "sol-devnet",
      expectedCluster: "devnet",
      expectedGenesis: solInv.DEVNET_GENESIS_HASH,
      contract_version: 2,
      noid_micronoid: "20000000", // exact devnet NOID cap
      sol_amount_units: "500000000", // exact devnet SOL cap (0.5 SOL)
      expectedNoidAmount: "20",
      expectedSolAmount: "0.5",
      expectedDecimals: 9,
      expectWarning: false,
    },
    {
      network: "devnet",
      asset: "USDC",
      expectedMint: solInv.DEVNET_USDC_MINT_B58,
      expectedProfile: "sol-devnet",
      expectedCluster: "devnet",
      expectedGenesis: solInv.DEVNET_GENESIS_HASH,
      contract_version: 2,
      noid_micronoid: "10000000",
      sol_amount_units: "25000000", // exact devnet USDC cap (25 USDC)
      expectedNoidAmount: "10",
      expectedSolAmount: "25",
      expectedDecimals: 6,
      expectWarning: true,
    },
    {
      network: "localnet",
      asset: "SOL",
      expectedMint: null,
      expectedProfile: "sol-rehearsal",
      expectedCluster: "localnet",
      expectedGenesis: null,
      contract_version: 2,
      noid_micronoid: "5000000",
      sol_amount_units: "100000000",
      expectedNoidAmount: "5",
      expectedSolAmount: "0.1",
      expectedDecimals: 9,
      expectWarning: false,
    },
    {
      network: "localnet",
      asset: "USDC",
      expectedMint: solInv.DEVNET_USDC_MINT_B58,
      expectedProfile: "sol-rehearsal",
      expectedCluster: "localnet",
      expectedGenesis: null,
      contract_version: 2,
      noid_micronoid: "10000000",
      sol_amount_units: "1", // exact min SPL base unit (0.000001 USDC)
      expectedNoidAmount: "10",
      expectedSolAmount: "0.000001",
      expectedDecimals: 6,
      expectWarning: true,
    },
  ];

  for (const c of cases) {
    const built = solInv.buildSolInvitation({
      network: c.network,
      asset: c.asset,
      program: TEST_PROGRAM_ID,
      contract_version: c.contract_version,
      noid_micronoid: c.noid_micronoid,
      sol_amount_units: c.sol_amount_units,
      bob_noid: BOB_NOID,
      bob_sol: TEST_BOB_SOL,
    });
    assert.deepEqual(Object.keys(built), [...solInv.SOL_INVITE_KEYS]);
    assert.equal(built.kind, solInv.KIND);
    assert.equal(built.v, 3);
    assert.equal(built.chain, "solana");
    assert.equal(built.mint, c.expectedMint);
    assert.equal(built.noid_micronoid, String(c.noid_micronoid));
    assert.equal(built.sol_amount_units, String(c.sol_amount_units));

    const code = solInv.encodeSolInvite(built);
    assert.ok(code.startsWith("no1dinv1:"));
    assert.ok(/^[A-Za-z0-9_-]+$/.test(code.slice(solInv.CODE_PREFIX.length)));
    assert.ok(Buffer.byteLength(code, "utf8") <= solInv.MAX_CODE_BYTES);

    const decoded = solInv.decodeSolInvite(`  \t${code}\r\n`);
    assert.equal(decoded.ok, true, `${c.network}/${c.asset}: ${decoded.why}`);
    assert.deepEqual(decoded.invite, built);
    assert.equal(decoded.canonicalCode, code);
    assert.equal(decoded.canonicalJson, JSON.stringify(built));
    assert.equal(decoded.fields.role, "alice");
    assert.equal(decoded.fields.chain, "solana");
    assert.equal(decoded.fields.network, c.network);
    assert.equal(decoded.fields.profile, c.expectedProfile);
    assert.equal(decoded.fields.cluster, c.expectedCluster);
    assert.equal(decoded.fields.genesis_hash, c.expectedGenesis);
    assert.equal(decoded.fields.asset, c.asset);
    assert.equal(decoded.fields.mint, c.expectedMint);
    assert.equal(decoded.fields.decimals, c.expectedDecimals);
    assert.equal(decoded.fields.contract_version, String(c.contract_version));
    assert.equal(decoded.fields.noid_amount, c.expectedNoidAmount);
    assert.equal(decoded.fields.sol_amount, c.expectedSolAmount);
    assert.equal(decoded.fields.bob_noid, BOB_NOID);
    assert.equal(decoded.fields.bob_sol, TEST_BOB_SOL);
    if (c.expectWarning) {
      assert.match(decoded.fields.freeze_warning, /Circle[\s\S]*freeze/i);
    } else {
      assert.equal(decoded.fields.freeze_warning, null);
    }

    const reparsed = solInv.parseSolInvitationJson(decoded.canonicalJson);
    assert.equal(reparsed.ok, true);
    assert.deepEqual(reparsed.invite, built);
    assert.equal(reparsed.canonicalCode, code);

    // Convenience parseSolInvite accepts both code and JSON
    assert.equal(solInv.parseSolInvite(code).canonicalCode, code);
    assert.equal(solInv.parseSolInvite(decoded.canonicalJson).canonicalCode, code);
  }
});

test("6. canonicalCode invariance across reordered JSON keys, pretty whitespace, and non-canonical envelopes", () => {
  const built = solInv.buildSolInvitation({
    network: "devnet",
    asset: "USDC",
    program: TEST_PROGRAM_ID,
    contract_version: 2,
    noid_micronoid: "12345678",
    sol_amount_units: "15000000",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  const expectedCode = solInv.encodeSolInvite(built);
  const expectedJson = JSON.stringify(built);

  // Reverse key order + heavy indentation + CRLF
  const reversedObj = {};
  for (const k of [...solInv.SOL_INVITE_KEYS].reverse()) {
    reversedObj[k] = built[k];
  }
  const prettyReversed = JSON.stringify(reversedObj, null, 4).replace(/\n/g, "\r\n") + "\r\n   ";

  const fromPrettyJson = solInv.parseSolInvitationJson(prettyReversed);
  assert.equal(fromPrettyJson.ok, true);
  assert.equal(fromPrettyJson.canonicalCode, expectedCode);
  assert.equal(fromPrettyJson.canonicalJson, expectedJson);
  assert.deepEqual(Object.keys(fromPrettyJson.invite), [...solInv.SOL_INVITE_KEYS]);

  // Wrapped in a valid checksummed no1dinv1: envelope with reordered pretty JSON
  const nonCanonicalWireCode = wrapEnvelope(prettyReversed);
  assert.notEqual(nonCanonicalWireCode, expectedCode);
  const fromNonCanonicalWire = solInv.decodeSolInvite(nonCanonicalWireCode);
  assert.equal(fromNonCanonicalWire.ok, true);
  assert.equal(fromNonCanonicalWire.canonicalCode, expectedCode);
  assert.equal(fromNonCanonicalWire.canonicalJson, expectedJson);

  // encodeSolInvite on reordered object or pretty JSON produces identical canonicalCode
  assert.equal(solInv.encodeSolInvite(reversedObj), expectedCode);
  assert.equal(solInv.encodeSolInvite(prettyReversed), expectedCode);
});

test("7. pinnedPrograms override enforces exact devnet/localnet pin and rejects mismatched or reserved pins", () => {
  const opts = { pinnedPrograms: { devnet: TEST_PROGRAM_ID } };
  const built = solInv.buildSolInvitation(
    {
      network: "devnet",
      asset: "SOL",
      noid_micronoid: "5000000",
      sol_amount_units: "10000000",
      bob_noid: BOB_NOID,
      bob_sol: TEST_BOB_SOL,
    },
    opts
  );
  assert.equal(built.program, TEST_PROGRAM_ID);
  const code = solInv.encodeSolInvite(built, opts);
  assert.equal(solInv.decodeSolInvite(code, opts).ok, true);

  // Mismatched pin rejected
  const mismatch = solInv.decodeSolInvite(code, { pinnedPrograms: { devnet: OTHER_PROGRAM_ID } });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, "PROGRAM_PIN_MISMATCH");

  // Reserved or malformed override itself rejected
  const badPin = solInv.decodeSolInvite(code, {
    pinnedPrograms: { devnet: solInv.SPL_TOKEN_PROGRAM_ID_B58 },
  });
  assert.equal(badPin.ok, false);
  assert.equal(badPin.code, "INVALID_PROGRAM");

  const corruptPin = solInv.decodeSolInvite(code, { pinnedPrograms: { devnet: "not-base58-0OIl" } });
  assert.equal(corruptPin.ok, false);
  assert.equal(corruptPin.code, "INVALID_PROGRAM");
});

test("8. Display helpers: formatSolUnits, impliedNoidPerSolAsset, and issuerFreezeWarning", () => {
  assert.equal(solInv.formatSolUnits(890_880n, 9), "0.00089088");
  assert.equal(solInv.formatSolUnits(1_000_000_000n, 9), "1");
  assert.equal(solInv.formatSolUnits(500_000_000n, 9), "0.5");
  assert.equal(solInv.formatSolUnits(1n, 9), "0.000000001");
  assert.equal(solInv.formatSolUnits("25000000", 6), "25");
  assert.equal(solInv.formatSolUnits("1500000", 6), "1.5");
  assert.equal(solInv.formatSolUnits("1", 6), "0.000001");
  assert.equal(solInv.formatSolUnits(0n, 9), "0");
  assert.equal(solInv.formatSolUnits(42n, 0), "42");
  assert.throws(() => solInv.formatSolUnits(-1n, 9), RangeError);
  assert.throws(() => solInv.formatSolUnits(1n, 19), RangeError);
  assert.throws(() => solInv.formatSolUnits(1.5, 9), TypeError);

  // Implied NOID per 1 whole SOL/USDT/USDC
  assert.equal(solInv.impliedNoidPerSolAsset(10_000_000n, 500_000_000n, 9), "20"); // 10 NOID / 0.5 SOL
  assert.equal(solInv.impliedNoidPerSolAsset("10000000", "25000000", 6), "0.4"); // 10 NOID / 25 USDC
  assert.equal(solInv.impliedNoidPerSolAsset(10_000_000n, 3_000_000_000n, 9), "3.333333"); // 10 / 3
  assert.equal(solInv.impliedNoidPerSolAsset(20_000_000n, 3_000_000_000n, 9), "6.666667"); // half-up rounding
  assert.equal(solInv.impliedNoidPerSolAsset(10_000n, 2_500_000_000n, 6), "0.000004"); // min NOID / max mainnet USDC
  assert.equal(solInv.impliedNoidPerSolAsset(0n, 1_000_000n, 6), null);
  assert.equal(solInv.impliedNoidPerSolAsset(1_000_000n, 0n, 6), null);
  assert.equal(solInv.impliedNoidPerSolAsset("bad", "100", 6), null);

  // Freeze warnings
  assert.equal(solInv.issuerFreezeWarning("SOL"), null);
  assert.match(solInv.issuerFreezeWarning("USDT"), /Tether[\s\S]*freeze authority/i);
  assert.match(solInv.issuerFreezeWarning("USDC"), /Circle[\s\S]*freeze authority/i);
  assert.equal(solInv.issuerFreezeWarning("UNKNOWN"), null);
  assert.equal(solInv.issuerFreezeWarning(null), null);
});

// ------------------------------------------------------------------ 3. Fail-Closed Security Rejections

test("9. Mainnet v:3 (SOL, USDT, USDC) refused unconditionally while pinnedProgram === null (even with custom program or override)", () => {
  const mainnetCases = [
    { asset: "SOL", mint: null, sol_amount_units: "1000000000" },
    { asset: "USDT", mint: solInv.MAINNET_USDT_MINT_B58, sol_amount_units: "10000000" },
    { asset: "USDC", mint: solInv.MAINNET_USDC_MINT_B58, sol_amount_units: "10000000" },
  ];
  const hostileOpts = { pinnedPrograms: { mainnet: TEST_PROGRAM_ID } };

  for (const c of mainnetCases) {
    // Wrong program ID on mainnet MUST be rejected even with hostile pinnedPrograms override.
    const rawWrong = makeRawInvite({ network: "mainnet", ...c });
    const jsonWrong = JSON.stringify(rawWrong);
    const codeWrong = wrapEnvelope(jsonWrong);

    assert.throws(
      () => solInv.buildSolInvitation({ network: "mainnet", program: TEST_PROGRAM_ID, noid_micronoid: "10000000", bob_noid: BOB_NOID, bob_sol: TEST_BOB_SOL, ...c }),
      /does not match the pinned mainnet program ID/i
    );
    assert.throws(
      () => solInv.buildSolInvitation({ network: "mainnet", program: TEST_PROGRAM_ID, noid_micronoid: "10000000", bob_noid: BOB_NOID, bob_sol: TEST_BOB_SOL, ...c }, hostileOpts),
      /does not match the pinned mainnet program ID/i
    );
    assert.throws(() => solInv.encodeSolInvite(rawWrong), /does not match the pinned mainnet program ID/i);
    assert.throws(() => solInv.encodeSolInvite(rawWrong, hostileOpts), /does not match the pinned mainnet program ID/i);

    for (const opts of [undefined, hostileOpts]) {
      const rJson = solInv.parseSolInvitationJson(jsonWrong, opts);
      assert.equal(rJson.ok, false);
      assert.equal(rJson.code, "PROGRAM_PIN_MISMATCH");

      const rCode = solInv.decodeSolInvite(codeWrong, opts);
      assert.equal(rCode.ok, false);
      assert.equal(rCode.code, "PROGRAM_PIN_MISMATCH");
    }

    // Exact pinned mainnet program ID encodes & decodes cleanly.
    const built = solInv.buildSolInvitation({
      network: "mainnet",
      program: solInv.SOL_PINNED_PROGRAMS.mainnet,
      noid_micronoid: "10000000",
      bob_noid: BOB_NOID,
      bob_sol: TEST_BOB_SOL,
      ...c,
    });
    const encoded = solInv.encodeSolInvite(built);
    const decoded = solInv.decodeSolInvite(encoded);
    assert.equal(decoded.ok, true, decoded.why);
    assert.equal(decoded.fields.program, solInv.SOL_PINNED_PROGRAMS.mainnet);
  }
});

test("10. Devnet and localnet strictly refuse USDT (exact SolAsset::mint_for_cluster parity)", () => {
  for (const network of ["devnet", "localnet"]) {
    for (const mint of [solInv.MAINNET_USDT_MINT_B58, solInv.DEVNET_USDC_MINT_B58, null]) {
      const raw = makeRawInvite({ network, asset: "USDT", mint, sol_amount_units: "1000000" });
      const r = solInv.decodeSolInvite(wrapEnvelope(JSON.stringify(raw)));
      assert.equal(r.ok, false, `${network} USDT with mint=${mint} must fail`);
      assert.equal(r.code, "UNSUPPORTED_ASSET");
      assert.match(r.why, /USDT is not allowlisted/i);
      assert.throws(() => solInv.buildSolInvitation({ network, asset: "USDT", mint, program: TEST_PROGRAM_ID, noid_micronoid: "1000000", sol_amount_units: "1000000", bob_noid: BOB_NOID, bob_sol: TEST_BOB_SOL }));
    }
  }
});

test("11. Native SOL 890,880 rent-exemption floor, NOID 10,000 dust floor, caps, and malformed numeric strings", () => {
  // Exact boundary: 890,879 refused, 890,880 accepted
  const belowRent = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ sol_amount_units: "890879" })));
  assert.equal(belowRent.ok, false);
  assert.equal(belowRent.code, "BELOW_RENT_FLOOR");
  assert.equal(solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ sol_amount_units: "890880" }))).ok, true);

  // NOID dust floor: 9,999 refused, 10,000 accepted
  const belowDust = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ noid_micronoid: "9999" })));
  assert.equal(belowDust.ok, false);
  assert.equal(belowDust.code, "BELOW_DUST_FLOOR");
  assert.equal(solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ noid_micronoid: "10000" }))).ok, true);

  // Over-cap rejections (devnet & localnet)
  for (const network of ["devnet", "localnet"]) {
    const overNoid = solInv.parseSolInvitationJson(
      JSON.stringify(makeRawInvite({ network, noid_micronoid: "20000001" }))
    );
    assert.equal(overNoid.ok, false);
    assert.equal(overNoid.code, "OVER_CAP");

    const overSol = solInv.parseSolInvitationJson(
      JSON.stringify(makeRawInvite({ network, asset: "SOL", mint: null, sol_amount_units: "500000001" }))
    );
    assert.equal(overSol.ok, false);
    assert.equal(overSol.code, "OVER_CAP");

    const overUsdc = solInv.parseSolInvitationJson(
      JSON.stringify(
        makeRawInvite({
          network,
          asset: "USDC",
          mint: solInv.DEVNET_USDC_MINT_B58,
          sol_amount_units: "25000001",
        })
      )
    );
    assert.equal(overUsdc.ok, false);
    assert.equal(overUsdc.code, "OVER_CAP");
  }

  // Malformed amount strings & non-string amounts
  const badAmounts = ["0", "-1", "+1", "01", "0890880", "1.5", "1e6", "0x10", " 10000", "10000 ", "", 1000000, null, true, "9".repeat(31)];
  for (const bad of badAmounts) {
    const rNoid = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ noid_micronoid: bad })));
    assert.equal(rNoid.ok, false, `noid_micronoid=${JSON.stringify(bad)}`);
    assert.equal(rNoid.code, "INVALID_AMOUNT");

    const rSol = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ sol_amount_units: bad })));
    assert.equal(rSol.ok, false, `sol_amount_units=${JSON.stringify(bad)}`);
    assert.equal(rSol.code, "INVALID_AMOUNT");
  }
});

test("12. Off-curve PDA pubkeys passed as bob_sol are strictly refused", () => {
  const escrowPda = solEd25519.findProgramAddressSync(
    [Buffer.from("htlc_v1"), crypto.createHash("sha256").update("lock-1").digest()],
    TEST_PROGRAM_ID
  );
  const vaultPda = solEd25519.findProgramAddressSync(
    [Buffer.from("vault_v1"), crypto.createHash("sha256").update("lock-1").digest()],
    TEST_PROGRAM_ID
  );
  const ataPda = solEd25519.findAssociatedTokenAddressSync(TEST_BOB_SOL, solInv.DEVNET_USDC_MINT_B58);

  const offCurvePubkeys = [
    solBase58.encodePubkey(escrowPda.pubkey),
    solBase58.encodePubkey(vaultPda.pubkey),
    solBase58.encodePubkey(ataPda.pubkey),
    "3gF2KMe9KiC6FNVBmfg9i267aMPvK37FewCip4eGBFcT", // official solana-sdk off-curve PDA vector
    "HwRVBufQ4haG5XSgpspwKtNd3PC9GM9m1196uJW36vds", // official solana-sdk off-curve PDA vector
  ];

  for (const pdaB58 of offCurvePubkeys) {
    assert.equal(solInv.isOnEd25519Curve(solInv.decodePubkey(pdaB58)), false);
    const r = solInv.decodeSolInvite(wrapEnvelope(JSON.stringify(makeRawInvite({ bob_sol: pdaB58 }))));
    assert.equal(r.ok, false, `PDA ${pdaB58} must be refused as bob_sol`);
    assert.equal(r.code, "OFF_CURVE_BOB_SOL");
    assert.match(r.why, /off the Ed25519 curve/i);
  }
});

test("13. Every reserved Solana program, built-in, sysvar, and mint ID is refused as bob_sol AND as program", () => {
  assert.ok(solInv.SOL_RESERVED_PUBKEYS.length >= 25);

  for (const reserved of solInv.SOL_RESERVED_PUBKEYS) {
    const rBob = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ bob_sol: reserved })));
    assert.equal(rBob.ok, false, `reserved ${reserved} must be refused as bob_sol`);
    assert.equal(rBob.code, "INVALID_BOB_SOL");

    const rProg = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ program: reserved })));
    assert.equal(rProg.ok, false, `reserved ${reserved} must be refused as program`);
    assert.equal(rProg.code, "INVALID_PROGRAM");
  }
});

test("14. Address collisions (bob_sol === program, bob_sol === mint) and SPL vs Native mint mismatches are refused", () => {
  // bob_sol === program
  const selfProg = solInv.parseSolInvitationJson(
    JSON.stringify(makeRawInvite({ bob_sol: TEST_PROGRAM_ID }))
  );
  assert.equal(selfProg.ok, false);
  assert.equal(selfProg.code, "ADDRESS_COLLISION");

  // bob_sol === mint (devnet USDC)
  const selfMint = solInv.parseSolInvitationJson(
    JSON.stringify(
      makeRawInvite({
        asset: "USDC",
        mint: solInv.DEVNET_USDC_MINT_B58,
        sol_amount_units: "1000000",
        bob_sol: solInv.DEVNET_USDC_MINT_B58,
      })
    )
  );
  assert.equal(selfMint.ok, false);
  assert.equal(selfMint.code, "ADDRESS_COLLISION");

  // program === mint (devnet USDC)
  const progMint = solInv.parseSolInvitationJson(
    JSON.stringify(
      makeRawInvite({
        asset: "USDC",
        mint: solInv.DEVNET_USDC_MINT_B58,
        sol_amount_units: "1000000",
        program: solInv.DEVNET_USDC_MINT_B58,
      })
    )
  );
  assert.equal(progMint.ok, false);
  assert.equal(progMint.code, "INVALID_PROGRAM");

  // Native SOL with any non-null mint refused
  for (const badSolMint of [
    solInv.SYSTEM_PROGRAM_ID_B58,
    solInv.WRAPPED_SOL_MINT_B58,
    solInv.DEVNET_USDC_MINT_B58,
    "",
    0,
    false,
  ]) {
    const r = solInv.parseSolInvitationJson(
      JSON.stringify(makeRawInvite({ asset: "SOL", mint: badSolMint }))
    );
    assert.equal(r.ok, false, `SOL with mint=${JSON.stringify(badSolMint)} must fail`);
    assert.equal(r.code, "INVALID_MINT");
  }

  // Devnet / localnet USDC with null, mainnet USDC, mainnet USDT, Token-2022, arbitrary pubkey, or bad base58 refused
  for (const network of ["devnet", "localnet"]) {
    for (const badUsdcMint of [
      null,
      solInv.MAINNET_USDC_MINT_B58,
      solInv.MAINNET_USDT_MINT_B58,
      solInv.SPL_TOKEN_2022_PROGRAM_ID_B58,
      OTHER_PROGRAM_ID,
      "not-valid-base58-0OIl",
      "",
    ]) {
      const r = solInv.parseSolInvitationJson(
        JSON.stringify(makeRawInvite({ network, asset: "USDC", mint: badUsdcMint, sol_amount_units: "1000000" }))
      );
      assert.equal(r.ok, false, `${network} USDC with mint=${JSON.stringify(badUsdcMint)} must fail`);
      assert.equal(r.code, "INVALID_MINT");
    }
  }
});

test("15. Parano1d bob_noid, contract_version, chain, network, and asset strict checks", () => {
  const flippedNoid = ALICE_NOID.slice(0, -1) + (ALICE_NOID.endsWith("q") ? "p" : "q");
  for (const badNoid of [flippedNoid, BOB_NOID.toUpperCase(), "o1xyz", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", noidAddress(0x00), "", null, 42]) {
    const r = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ bob_noid: badNoid })));
    assert.equal(r.ok, false, `bad bob_noid=${String(badNoid)}`);
    assert.equal(r.code, "INVALID_BOB_NOID");
  }

  // buildSolInvitation defaults contract_version to 2 when omitted
  const defaulted = solInv.buildSolInvitation({
    network: "devnet",
    asset: "SOL",
    program: TEST_PROGRAM_ID,
    noid_micronoid: "10000000",
    sol_amount_units: "100000000",
    bob_noid: BOB_NOID,
    bob_sol: TEST_BOB_SOL,
  });
  assert.equal(defaulted.contract_version, 2);

  for (const badVer of [0, 1, 3, -1, 1.5, "1", "2", null, true]) {
    const r = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ contract_version: badVer })));
    assert.equal(r.ok, false, `bad contract_version=${JSON.stringify(badVer)}`);
    assert.equal(r.code, "INVALID_CONTRACT_VERSION");
  }

  for (const badChain of ["ethereum", "Solana", "sol", "", null]) {
    const r = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ chain: badChain })));
    assert.equal(r.ok, false);
    assert.equal(r.code, "INVALID_CHAIN");
  }

  for (const badNet of ["mainnet-beta", "testnet", "sol-devnet", "sepolia", "Devnet", "", null]) {
    const r = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ network: badNet })));
    assert.equal(r.ok, false);
    assert.equal(r.code, "INVALID_NETWORK");
  }

  for (const badAsset of ["sol", "usdc", "ETH", "WBTC", "", null]) {
    const r = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ asset: badAsset })));
    assert.equal(r.ok, false);
    assert.equal(r.code, "UNSUPPORTED_ASSET");
  }
});

test("16. Wire envelope hardening: checksum bit-flips, truncation, non-canonical base64url, UTF-8 BOM, invalid UTF-8, and > 2048 B oversize", () => {
  const validObj = makeRawInvite();
  const validJson = JSON.stringify(validObj);
  const validCode = solInv.encodeSolInvite(validObj);
  const body = validCode.slice(solInv.CODE_PREFIX.length);
  const rawBytes = Buffer.from(body, "base64url");

  // Flip a bit in the payload and in EVERY byte of the 4-byte checksum
  for (const idx of [0, Math.floor(rawBytes.length / 2), rawBytes.length - 4, rawBytes.length - 3, rawBytes.length - 2, rawBytes.length - 1]) {
    const mutated = Buffer.from(rawBytes);
    mutated[idx] ^= 0x01;
    const r = solInv.decodeSolInvite(solInv.CODE_PREFIX + mutated.toString("base64url"));
    assert.equal(r.ok, false, `bit-flip at byte ${idx} must fail`);
    assert.equal(r.code, "BAD_CHECKSUM");
  }

  // Truncation & empty body & wrong prefix
  assert.equal(solInv.decodeSolInvite(validCode.slice(0, -1)).ok, false);
  assert.equal(solInv.decodeSolInvite(validCode.slice(0, -5)).ok, false);
  assert.equal(solInv.decodeSolInvite(solInv.CODE_PREFIX).code, "INVALID_BASE64URL");
  assert.equal(solInv.decodeSolInvite(solInv.CODE_PREFIX + Buffer.alloc(4).toString("base64url")).code, "BAD_CHECKSUM");
  assert.equal(solInv.decodeSolInvite("NO1DINV1:" + body).code, "INVALID_PREFIX");
  assert.equal(solInv.decodeSolInvite("no1dinv2:" + body).code, "INVALID_PREFIX");
  assert.equal(solInv.decodeSolInvite(validJson).code, "INVALID_PREFIX"); // decodeSolInvite requires no1dinv1: prefix

  // Non-canonical base64url: trailing `=`, standard `+`/`/`, len % 4 === 1, non-zero trailing pad bits, trailing junk
  assert.equal(solInv.decodeSolInvite(validCode + "=").code, "INVALID_BASE64URL");
  assert.equal(solInv.decodeSolInvite(validCode + " trailing").code, "INVALID_BASE64URL");
  assert.equal(solInv.decodeSolInvite(solInv.CODE_PREFIX + "A").code, "INVALID_BASE64URL");
  assert.equal(solInv.decodeSolInvite(solInv.CODE_PREFIX + "a+b/c").code, "INVALID_BASE64URL");

  // Construct an exact non-canonical base64url with non-zero unused low bits (for length % 3 === 1 -> 4 trailing zero bits required)
  const payload1 = Buffer.from(validJson + (rawBytes.length % 3 === 1 ? "" : rawBytes.length % 3 === 2 ? "  " : " "), "utf8");
  const csum1 = crypto.createHash("sha256").update(payload1).digest().subarray(0, 4);
  const combined1 = Buffer.concat([payload1, csum1]);
  assert.equal(combined1.length % 3, 1);
  const canon1 = combined1.toString("base64url");
  const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastIdx = B64URL.indexOf(canon1[canon1.length - 1]);
  // Set LSB (one of the 4 unused pad bits) so Buffer.from decodes identical bytes, but round-trip differs!
  const nonCanon1 = canon1.slice(0, -1) + B64URL[lastIdx ^ 1];
  assert.deepEqual(Buffer.from(nonCanon1, "base64url"), combined1);
  const nonCanonRes = solInv.decodeSolInvite(solInv.CODE_PREFIX + nonCanon1);
  assert.equal(nonCanonRes.ok, false);
  assert.equal(nonCanonRes.code, "INVALID_BASE64URL");

  // Invalid UTF-8 inside valid checksummed envelope
  const badUtf8Code = wrapEnvelope(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
  const badUtf8Res = solInv.decodeSolInvite(badUtf8Code);
  assert.equal(badUtf8Res.ok, false);
  assert.equal(badUtf8Res.code, "INVALID_UTF8");

  // UTF-8 BOM refused everywhere: outside code, after space, in raw JSON, AND inside checksummed base64url payload!
  assert.equal(solInv.decodeSolInvite("\uFEFF" + validCode).code, "BOM");
  assert.equal(solInv.decodeSolInvite("  \uFEFF" + validCode).code, "BOM");
  assert.equal(solInv.parseSolInvitationJson("\uFEFF" + validJson).code, "BOM");
  assert.equal(solInv.parseSolInvitationJson(" \uFEFF" + validJson).code, "BOM");
  const bomPayloadCode = wrapEnvelope(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validJson, "utf8")]));
  assert.equal(solInv.decodeSolInvite(bomPayloadCode).code, "BOM");

  // Oversize > 2048 bytes (byte length, not char length!)
  const exactMaxJson = validJson + " ".repeat(solInv.MAX_CODE_BYTES - Buffer.byteLength(validJson, "utf8"));
  assert.equal(Buffer.byteLength(exactMaxJson, "utf8"), solInv.MAX_CODE_BYTES);
  assert.equal(solInv.parseSolInvitationJson(exactMaxJson).ok, true);
  assert.equal(solInv.parseSolInvitationJson(exactMaxJson + " ").code, "TOO_LARGE");
  assert.equal(solInv.parseSolInvitationJson("\u00e9".repeat(1025)).code, "TOO_LARGE"); // 2050 UTF-8 bytes
  assert.equal(solInv.decodeSolInvite(validCode + " ".repeat(solInv.MAX_CODE_BYTES)).code, "TOO_LARGE");
});

test("17. Strict JSON security: duplicate keys, unknown keys, cross-version bleed, forbidden secret keys, and prototype pollution", () => {
  const validObj = makeRawInvite();
  const validJson = JSON.stringify(validObj);

  // Duplicate JSON keys (literal and Unicode-escaped)
  const dupLiteral = validJson.replace('"v":3,', '"v":3,"v":3,');
  assert.equal(solInv.parseSolInvitationJson(dupLiteral).code, "DUPLICATE_KEY");
  assert.equal(solInv.decodeSolInvite(wrapEnvelope(dupLiteral)).code, "DUPLICATE_KEY");

  const dupEscaped = validJson.replace('"v":3,', '"v":3,"\\u0076":3,');
  assert.equal(solInv.parseSolInvitationJson(dupEscaped).code, "DUPLICATE_KEY");

  const dupNetwork = validJson.replace('"network":"devnet",', '"network":"mainnet","network":"devnet",');
  assert.equal(solInv.parseSolInvitationJson(dupNetwork).code, "DUPLICATE_KEY");

  // Unknown keys & cross-version ETH / ERC-20 bleed
  for (const extraKey of ["eth_wei", "token_amount", "contract", "bob_eth", "token", "chain_id", "extra"]) {
    const bleed = JSON.stringify({ ...validObj, [extraKey]: "123" });
    const r = solInv.decodeSolInvite(wrapEnvelope(bleed));
    assert.equal(r.ok, false, `extra key ${extraKey} must fail`);
    assert.equal(r.code, "UNKNOWN_KEY");
  }

  // Missing each of the 12 required keys
  for (const k of solInv.SOL_INVITE_KEYS) {
    if (k === "kind" || k === "v") continue;
    const missing = { ...validObj };
    delete missing[k];
    const r = solInv.parseSolInvitationJson(JSON.stringify(missing));
    assert.equal(r.ok, false, `missing key ${k} must fail`);
    assert.equal(r.code, "MISSING_KEY");
  }
  const missingKind = { ...validObj };
  delete missingKind.kind;
  assert.equal(solInv.parseSolInvitationJson(JSON.stringify(missingKind)).code, "INVALID_KIND");

  // Forbidden secret keys (never accepted, never echoed in error message!)
  const secretMarker = "deadbeefcafe0123456789abcdef0123456789abcdef0123456789abcdef0011";
  for (const secretKey of [
    "secret",
    "SECRET",
    "seed",
    "seedHex",
    "seed_hex",
    "private_key",
    "privateKey",
    "privkey",
    "mnemonic",
    "preimage",
    "revealed_secret",
    "sealed_secret",
    "passphrase",
    "keypair",
    "sol_key",
  ]) {
    const withSecret = JSON.stringify({ ...validObj, [secretKey]: secretMarker });
    const r = solInv.decodeSolInvite(wrapEnvelope(withSecret));
    assert.equal(r.ok, false, `secret key ${secretKey} must fail`);
    assert.equal(r.code, "FORBIDDEN_SECRET_KEY");
    assert.ok(!r.why.includes(secretMarker), "secret value must never be echoed");
    assert.throws(() => solInv.buildSolInvitation({ ...validObj, [secretKey]: secretMarker }));
  }

  // Unicode-escaped secret key
  const escapedSecret = validJson.slice(0, -1) + `,"\\u0073ecret":"${secretMarker}"}`;
  const rEscSecret = solInv.parseSolInvitationJson(escapedSecret);
  assert.equal(rEscSecret.ok, false);
  assert.equal(rEscSecret.code, "FORBIDDEN_SECRET_KEY");
  assert.ok(!rEscSecret.why.includes(secretMarker));

  // Prototype pollution (__proto__, escaped \u005f_proto__, constructor, prototype)
  const protoPayloads = [
    validJson.slice(0, -1) + ',"__proto__":{"polluted":true}}',
    validJson.slice(0, -1) + ',"\\u005f_proto__":{"polluted":true}}',
    validJson.slice(0, -1) + ',"constructor":{"prototype":{"polluted":true}}}',
    validJson.slice(0, -1) + ',"prototype":{"polluted":true}}',
  ];
  for (const payload of protoPayloads) {
    const rJson = solInv.parseSolInvitationJson(payload);
    assert.equal(rJson.ok, false);
    assert.equal(rJson.code, "PROTOTYPE_POLLUTION");

    const rCode = solInv.decodeSolInvite(wrapEnvelope(payload));
    assert.equal(rCode.ok, false);
    assert.equal(rCode.code, "PROTOTYPE_POLLUTION");
  }
  assert.equal(({}).polluted, undefined, "Object.prototype must remain clean");

  // Non-plain JSON roots & trailing junk
  for (const badJson of ["[]", "null", '"hello"', "123", "true", "{", validJson + " {}", ""]) {
    const r = solInv.parseSolInvitationJson(badJson);
    assert.equal(r.ok, false, `badJson=${badJson}`);
    assert.equal(r.code, "INVALID_JSON");
  }
});

test("18. v:1 and v:2 invite codes and non-string inputs are rejected cleanly without crashing", () => {
  // Real v:1 Ethereum invite code produced by ui/app/lib/invitation.js
  const ethSettings = makeSettings({
    role: "bob",
    contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF",
    alice_noid: null,
    alice_eth: null,
    bob_eth: null,
  });
  const v1Code = ethInv.encodeCode(ethSettings, BOB_ETH);
  const rV1 = solInv.decodeSolInvite(v1Code);
  assert.equal(rV1.ok, false);
  assert.equal(rV1.code, "UNSUPPORTED_VERSION");
  assert.match(rV1.why, /v=1[\s\S]*v=3/i);

  // Realistic v:2 ERC-20 invite code with valid checksum
  const v2Obj = {
    kind: "no1d-swap-invitation",
    v: 2,
    network: "sepolia",
    asset: "USDC",
    token: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    contract: "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF",
    contract_version: 1,
    noid_micronoid: "10000000",
    token_amount: "5000000",
    bob_noid: BOB_NOID,
    bob_eth: BOB_ETH,
  };
  const v2Code = wrapEnvelope(JSON.stringify(v2Obj));
  const rV2 = solInv.decodeSolInvite(v2Code);
  assert.equal(rV2.ok, false);
  assert.equal(rV2.code, "UNSUPPORTED_VERSION");
  assert.match(rV2.why, /v=2[\s\S]*v=3/i);

  // Other invalid versions (string "3", float 3.5, v: 4)
  for (const badV of ["3", 3.5, 4, 0, null]) {
    const r = solInv.parseSolInvitationJson(JSON.stringify(makeRawInvite({ v: badV })));
    assert.equal(r.ok, false);
    assert.equal(r.code, "UNSUPPORTED_VERSION");
  }

  // Non-string untrusted inputs never throw
  for (const nonStr of [null, undefined, 0, 123, true, {}, [], Symbol("x"), () => {}]) {
    assert.equal(solInv.decodeSolInvite(nonStr).ok, false);
    assert.equal(solInv.parseSolInvitationJson(nonStr).ok, false);
    assert.equal(solInv.parseSolInvite(nonStr).ok, false);
  }
});

test("19. Reserved pubkey denylist exact parity with swap-cli/src/solkey.rs and swap-cli/src/sol_params.rs", () => {
  const solkeyRs = fs.readFileSync(path.join(REPO, "swap-cli", "src", "solkey.rs"), "utf8");
  const solParamsRs = fs.readFileSync(path.join(REPO, "swap-cli", "src", "sol_params.rs"), "utf8");

  const extractReservedNames = (src, fnName) => {
    const fnRe = new RegExp(`pub fn ${fnName}\\([^)]*\\) -> bool \\{([\\s\\S]*?)\\n\\}`);
    const m = fnRe.exec(src);
    assert.ok(m, `Could not locate ${fnName}`);
    return [...m[1].matchAll(/\*pk == ([A-Z0-9_]+)/g)].map((x) => x[1]).sort();
  };

  const solkeyNames = extractReservedNames(solkeyRs, "is_reserved_pubkey");
  const solParamsNames = extractReservedNames(solParamsRs, "is_reserved_program_id");
  assert.deepEqual(solkeyNames, solParamsNames);
  assert.equal(solkeyNames.length, 9);

  const mapToB58 = {
    SYSTEM_PROGRAM_ID: solInv.SYSTEM_PROGRAM_ID_B58,
    SPL_TOKEN_PROGRAM_ID: solInv.SPL_TOKEN_PROGRAM_ID_B58,
    SPL_TOKEN_2022_PROGRAM_ID: solInv.SPL_TOKEN_2022_PROGRAM_ID_B58,
    ASSOCIATED_TOKEN_PROGRAM_ID: solInv.ASSOCIATED_TOKEN_PROGRAM_ID_B58,
    COMPUTE_BUDGET_PROGRAM_ID: solInv.COMPUTE_BUDGET_PROGRAM_ID_B58,
    BPF_LOADER_UPGRADEABLE_ID: solInv.BPF_LOADER_UPGRADEABLE_ID_B58,
    MAINNET_USDT_MINT: solInv.MAINNET_USDT_MINT_B58,
    MAINNET_USDC_MINT: solInv.MAINNET_USDC_MINT_B58,
    DEVNET_USDC_MINT: solInv.DEVNET_USDC_MINT_B58,
  };
  for (const name of solkeyNames) {
    const id = mapToB58[name];
    assert.ok(id, `Unmapped Rust reserved symbol ${name}`);
    assert.ok(solInv.SOL_RESERVED_CORE_IDS.includes(id), `SOL_RESERVED_CORE_IDS missing ${name}`);
    assert.equal(solInv.isReservedSolanaPubkey(id), true);
  }
});

test("20. Direct JS object defense-in-depth on buildSolInvitation and encodeSolInvite", () => {
  assert.throws(() => solInv.buildSolInvitation(null));
  assert.throws(() => solInv.buildSolInvitation([]));
  assert.throws(() => solInv.buildSolInvitation(Object.create(null)));
  assert.throws(() => solInv.encodeSolInvite(null));
  assert.throws(() => solInv.encodeSolInvite([]));

  const withSym = makeRawInvite();
  withSym[Symbol("extra")] = 1;
  assert.throws(() => solInv.buildSolInvitation(withSym), /symbol/i);
  assert.throws(() => solInv.encodeSolInvite(withSym), /symbol/i);

  const withHiddenProto = makeRawInvite();
  Object.defineProperty(withHiddenProto, "__proto__", { value: {}, enumerable: false });
  assert.throws(() => solInv.buildSolInvitation(withHiddenProto), /prototype/i);
  assert.throws(() => solInv.encodeSolInvite(withHiddenProto), /prototype/i);

  const withHiddenSecret = makeRawInvite();
  Object.defineProperty(withHiddenSecret, "private_key", { value: "abcd", enumerable: false });
  assert.throws(() => solInv.buildSolInvitation(withHiddenSecret), /secret|private key/i);
  assert.throws(() => solInv.encodeSolInvite(withHiddenSecret), /secret|private key/i);

  // Explicit bad mint in buildSolInvitation is NOT silently overwritten
  assert.throws(
    () =>
      solInv.buildSolInvitation({
        network: "devnet",
        asset: "SOL",
        mint: solInv.DEVNET_USDC_MINT_B58,
        program: TEST_PROGRAM_ID,
        noid_micronoid: "1000000",
        sol_amount_units: "1000000",
        bob_noid: BOB_NOID,
        bob_sol: TEST_BOB_SOL,
      }),
    /mint to null/i
  );
  assert.throws(
    () =>
      solInv.buildSolInvitation({
        network: "devnet",
        asset: "USDC",
        mint: null,
        program: TEST_PROGRAM_ID,
        noid_micronoid: "1000000",
        sol_amount_units: "1000000",
        bob_noid: BOB_NOID,
        bob_sol: TEST_BOB_SOL,
      }),
    /pinned mint/i
  );
});
