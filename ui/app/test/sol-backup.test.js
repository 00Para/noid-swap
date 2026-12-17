"use strict";
// End-to-end & security tests for ui/app/lib/sol-backup.js with real desktop vault + program sealBackup/openBackupFile.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const solBackup = require("../lib/sol-backup");
const solOffer = require("../lib/soloffer");
const backupfile = require("../../../desktop/lib/backupfile");
const { createVault, VaultError } = require("../../../desktop/lib/vault");
const { createProgram } = require("../../../desktop/lib/program");

const CANARY_KEY = "SOL_SEALED_KEY_CANARY_DO_NOT_LEAK_9876543210";
const CANARY_SECRET = "SOL_SWAP_SEALED_SECRET_CANARY_1234567890";
const OFFER_ID = "aabbccdd00112233445566778899aabb";
const SWAP_ID = "alice-sol-mainnet-42";
const HEX_SWAP_ID = "0123456789abcdef0123456789abcdef";

const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function mkDir(prefix = "no1d-sol-bk-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(d);
  return d;
}

function fakeKeyStore() {
  return {
    kind: "fake",
    available: () => true,
    seal: (b) => Buffer.concat([Buffer.from("SEAL:"), b]),
    open: (b) => {
      if (!b.subarray(0, 5).equals(Buffer.from("SEAL:"))) throw new Error("bad seal");
      return Buffer.from(b.subarray(5));
    },
  };
}

async function makeDesktopEnv(overrides = {}) {
  const dataDir = mkDir("no1d-sol-data-");
  const rootDir = mkDir("no1d-sol-root-");
  fs.mkdirSync(path.join(rootDir, "ui", "app", "lib", "steps"), { recursive: true });
  let groups = null;
  const vault = createVault({
    dataDir,
    keyStore: fakeKeyStore(),
    secretUi: {
      async show(a) {
        if (a.kind === "recovery-code") groups = a.groups.slice();
      },
      async askGroups({ positions }) {
        return positions.map((p) => groups[p - 1]);
      },
      async askText(arg) {
        if (typeof overrides.askText === "function") return overrides.askText(arg);
        return null;
      },
      async askConfirm(arg) {
        if (typeof overrides.askConfirm === "function") return overrides.askConfirm(arg);
        return true;
      },
      async say() {},
    },
  });
  await vault.open();
  const recoveryCode = groups.join("-");

  let lastPlainBuf = null;
  const spyVault = Object.create(vault);
  spyVault.openBackup = async (...args) => {
    const r = await vault.openBackup(...args);
    lastPlainBuf = r.plain;
    return r;
  };

  const program = createProgram({
    version: "0.5.0",
    dataDir,
    platform: process.platform,
    env: process.env,
    execPath: process.execPath,
    resourcesPath: rootDir,
    rootDir,
    isPackaged: false,
    homedir: os.homedir(),
    vault: spyVault,
    folderGuard: () => ({ ok: true, why: null }),
    makeOwnerOnlyDir: (d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 }),
    programsettings: { load: () => ({}) },
    nodeCheck: { status: () => ({}) },
    notify: () => {},
    onAtStake: () => {},
    chooseFile: async () => null,
    openHandlers: { help: async () => {}, import: async () => {}, "update-check": async () => {} },
  });

  return { dataDir, vault, program, recoveryCode, getLastPlainBuf: () => lastPlainBuf };
}

function writeSampleSolSwap(solDir, swapId = SWAP_ID, { profile = "sol-mainnet", role = "alice", phase = "noid_funded", includeAutopilot = false } = {}) {
  const swapBody = JSON.stringify({
    version: 1,
    chain: "solana",
    role,
    phase,
    public: {
      sol: {
        profile,
        asset: "sol",
        amount_units: "500000000",
        program_id: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
      },
      amount_micronoid: "10000000",
      hashlock: "a".repeat(64),
    },
    sealed_secret: { ct: CANARY_SECRET },
    sol_key: { pubkey: "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w", sealed: { ct: CANARY_KEY } },
  }, null, 2) + "\n";

  const keyBody = JSON.stringify({
    version: 1,
    pubkey: "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w",
    sealed: { ct: CANARY_KEY },
  }) + "\n";

  const bundleBody = JSON.stringify({
    version: 1,
    chain: "solana",
    hashlock: "a".repeat(64),
    profile,
  }) + "\n";

  const autopilotBody = JSON.stringify({ v: 1, auto_claim: true }) + "\n";

  fs.writeFileSync(path.join(solDir, `${swapId}.sol.json`), swapBody, { mode: 0o600 });
  fs.writeFileSync(path.join(solDir, `${swapId}.sol.json.solkey.json`), keyBody, { mode: 0o600 });
  fs.writeFileSync(path.join(solDir, `${swapId}.bundle.json`), bundleBody, { mode: 0o600 });
  if (includeAutopilot) {
    fs.writeFileSync(path.join(solDir, `${swapId}.sol.autopilot.json`), autopilotBody, { mode: 0o600 });
  }

  return { swapBody, keyBody, bundleBody, autopilotBody };
}

function writeSampleSolOffer(solOffersDir, offerId = OFFER_ID, { includePost = true } = {}) {
  const offerDir = path.join(solOffersDir, offerId);
  fs.mkdirSync(offerDir, { recursive: true, mode: 0o700 });

  const offerBody = JSON.stringify({
    v: 1,
    id: offerId,
    code: "no1dinv1:sample-solana-offer-code",
    created_at: 1796550000,
  }) + "\n";

  const keyBody = JSON.stringify({
    version: 1,
    pubkey: "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w",
    sealed: { ct: CANARY_KEY },
  }) + "\n";

  const postBody = JSON.stringify({
    v: 1,
    status: "open",
    d: "offer-event-1",
    expires_at: 1796636400,
  }) + "\n";

  fs.writeFileSync(path.join(offerDir, "offer.json"), offerBody, { mode: 0o600 });
  fs.writeFileSync(path.join(offerDir, "sol-key.json"), keyBody, { mode: 0o600 });
  if (includePost) {
    fs.writeFileSync(path.join(offerDir, "offer-post.json"), postBody, { mode: 0o600 });
  }

  return { offerDir, offerBody, keyBody, postBody };
}

test("parity: solBackupRunId, swapNameOfOffer, and filenames match desktop/lib/backupfile, soloffer, and server.js byte-for-byte", () => {
  assert.equal(solBackup.OFFER_FILE, solOffer.OFFER_FILE);
  assert.equal(solBackup.KEY_FILE, solOffer.KEY_FILE);
  assert.equal(solBackup.swapNameOfOffer(OFFER_ID), solOffer.swapNameOf(OFFER_ID));

  const offerSwapName = solOffer.swapNameOf(OFFER_ID);
  const serverFormula = (id) => {
    const stem = id.endsWith(".sol.json") ? id.slice(0, -".sol.json".length) : id;
    if (/^[0-9a-f]{32}$/.test(stem)) return stem;
    return crypto.createHash("sha256").update(`no1d-swap/sol/v1\0${stem}`).digest("hex").slice(0, 32);
  };

  for (const name of [SWAP_ID, `${SWAP_ID}.sol.json`, offerSwapName, HEX_SWAP_ID, `${HEX_SWAP_ID}.sol.json`]) {
    const expected = serverFormula(name);
    assert.equal(solBackup.solBackupRunId(name), expected);
    assert.equal(backupfile.solBackupRunId(name), expected);
  }
});

test("E2E Solana swap backup & restore with real vault + program: byte-for-byte restore, zero plaintext leaks, mode 0600", async () => {
  const env = await makeDesktopEnv();
  const srcSolDir = mkDir("no1d-sol-src-");
  const dstSolDir = path.join(mkDir("no1d-sol-dst-parent-"), "sol");
  const outDir = mkDir("no1d-sol-bk-out-");

  const orig = writeSampleSolSwap(srcSolDir, SWAP_ID, { includeAutopilot: true });
  // Unrelated file in solDir must NOT be included in backup
  fs.writeFileSync(path.join(srcSolDir, "unrelated.sol.json"), '{"other":true}\n');
  fs.writeFileSync(path.join(srcSolDir, "vault-check.json"), '{"v":1,"check":"0123456789abcdef"}\n');

  const built = solBackup.buildSolSwapBackupPayload({
    solDir: srcSolDir,
    swapId: SWAP_ID,
    version: "0.5.0",
    now: () => Date.parse("2026-12-06T12:00:00Z"),
  });

  assert.equal(built.runId, backupfile.solBackupRunId(SWAP_ID));
  assert.equal(built.payload.kind, backupfile.SOL_SWAP_KIND);
  assert.equal(built.payload.swapName, SWAP_ID);
  assert.equal(built.payload.role, "alice");
  assert.equal(built.payload.profile, "sol-mainnet");
  assert.equal(built.payload.phase, "noid_funded");
  assert.equal(built.payload.chainId, 0);
  // C-3: even when <id>.sol.autopilot.json exists on disk, it MUST be skipped (never backed up)
  assert.deepEqual(
    built.payload.files.map((f) => f.path),
    [`${SWAP_ID}.sol.json`, `${SWAP_ID}.sol.json.solkey.json`, `${SWAP_ID}.bundle.json`],
  );

  // Deterministic safety_digest across repeated calls
  const built2 = solBackup.buildSolSwapBackupPayload({
    solDir: srcSolDir,
    swapId: SWAP_ID,
    version: "0.5.0",
    now: () => Date.parse("2026-12-06T12:00:00Z"),
  });
  assert.equal(built2.payload.safetyDigest, built.payload.safetyDigest);

  // Seal with real program.sealBackup -> AES-256-GCM vault envelope
  const backupBytes = env.program.sealBackup(built.runId, built.payload);
  const backupText = backupBytes.toString("utf8");
  assert.ok(!backupText.includes(CANARY_KEY), "sealed .no1dbackup must never contain key material in clear");
  assert.ok(!backupText.includes(CANARY_SECRET), "sealed .no1dbackup must never contain swap secret in clear");

  const backupPath = path.join(outDir, backupfile.defaultBackupName(built.runId));
  fs.writeFileSync(backupPath, backupBytes);

  // Open via real program.openBackupFile (and verify res.plain is zeroed!)
  const opened = await env.program.openBackupFile(backupPath);
  assert.equal(opened.runId, built.runId);
  assert.equal(opened.parsed.kind, backupfile.SOL_SWAP_KIND);
  assert.equal(opened.parsed.swap_name, SWAP_ID);
  const plainBuf = env.getLastPlainBuf();
  assert.ok(plainBuf && plainBuf.every((b) => b === 0), "program.openBackupFile must zero plain buffer");

  // Restore into fresh solDir using custom makeOwnerOnlyDir
  let madeDirArg = null;
  const restored = solBackup.restoreSolBackup({
    parsed: opened.parsed,
    solDir: dstSolDir,
    makeOwnerOnlyDir: (d) => {
      madeDirArg = d;
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    },
  });

  assert.equal(madeDirArg, path.resolve(dstSolDir));
  assert.deepEqual(restored, {
    ok: true,
    kind: backupfile.SOL_SWAP_KIND,
    swap_name: SWAP_ID,
    offer_id: null,
    files: [`${SWAP_ID}.sol.json`, `${SWAP_ID}.sol.json.solkey.json`, `${SWAP_ID}.bundle.json`],
  });
  const returnStr = JSON.stringify(restored);
  assert.ok(!returnStr.includes(CANARY_KEY) && !returnStr.includes(CANARY_SECRET) && !returnStr.includes(dstSolDir));

  // Verify byte-for-byte restoration, no leftover .tmp files, no autopilot file restored, and mode 0600 on POSIX
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json`), "utf8"), orig.swapBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.solkey.json`), "utf8"), orig.keyBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.bundle.json`), "utf8"), orig.bundleBody);
  assert.equal(fs.existsSync(path.join(dstSolDir, `${SWAP_ID}.sol.autopilot.json`)), false, "autopilot approval must never be restored");
  assert.deepEqual(fs.readdirSync(dstSolDir).filter((n) => n.includes(".tmp.")), []);
  if (process.platform !== "win32") {
    for (const f of restored.files) {
      const mode = fs.lstatSync(path.join(dstSolDir, f)).mode & 0o777;
      assert.equal(mode, 0o600, `${f} must have mode 0600`);
    }
  }

  // Zero parsed buffers cleanly via helper
  solBackup.zeroParsedBackup(opened.parsed);
  for (const ent of opened.parsed.files) {
    assert.ok(ent.bytes.every((b) => b === 0));
  }
});

test("E2E Solana offer backup & restore with real vault + program: byte-for-byte restore of offer.json, sol-key.json, offer-post.json", async () => {
  const env = await makeDesktopEnv();
  const srcOffersDir = mkDir("no1d-sol-offers-src-");
  const dstOffersDir = path.join(mkDir("no1d-sol-offers-dst-"), "sol-offers");
  const outDir = mkDir("no1d-sol-offer-bk-out-");

  const orig = writeSampleSolOffer(srcOffersDir, OFFER_ID, { includePost: true });
  const built = solBackup.buildSolOfferBackupPayload({
    solOffersDir: srcOffersDir,
    offerId: OFFER_ID,
    version: "0.5.0",
    now: "2026-12-06T12:30:00Z",
  });

  const expectedSwapName = `offer-${OFFER_ID.slice(0, 12)}`;
  assert.equal(built.payload.kind, backupfile.SOL_OFFER_KIND);
  assert.equal(built.payload.offerId, OFFER_ID);
  assert.equal(built.payload.swapName, expectedSwapName);
  assert.equal(built.runId, backupfile.solBackupRunId(expectedSwapName));

  const backupBytes = env.program.sealBackup(built.runId, built.payload);
  assert.ok(!backupBytes.toString("utf8").includes(CANARY_KEY), "sealed offer backup must not leak key material");
  const backupPath = path.join(outDir, "offer.no1dbackup");
  fs.writeFileSync(backupPath, backupBytes);

  const opened = await env.program.openBackupFile(backupPath);
  assert.equal(opened.parsed.kind, backupfile.SOL_OFFER_KIND);
  assert.equal(opened.parsed.offer_id, OFFER_ID);
  assert.equal(opened.parsed.swap_name, expectedSwapName);

  const restored = solBackup.restoreSolBackup({
    parsed: opened.parsed,
    solOffersDir: dstOffersDir,
  });

  assert.deepEqual(restored, {
    ok: true,
    kind: backupfile.SOL_OFFER_KIND,
    swap_name: expectedSwapName,
    offer_id: OFFER_ID,
    files: ["offer.json", "sol-key.json", "offer-post.json"],
  });

  const restoredDir = path.join(dstOffersDir, OFFER_ID);
  assert.equal(fs.readFileSync(path.join(restoredDir, "offer.json"), "utf8"), orig.offerBody);
  assert.equal(fs.readFileSync(path.join(restoredDir, "sol-key.json"), "utf8"), orig.keyBody);
  assert.equal(fs.readFileSync(path.join(restoredDir, "offer-post.json"), "utf8"), orig.postBody);
  if (process.platform !== "win32") {
    assert.equal(fs.lstatSync(path.join(restoredDir, "sol-key.json")).mode & 0o777, 0o600);
  }
});

test("existing-file non-clobber refusal: if ANY target file exists, restoreSolBackup refuses with already_exists and writes ZERO files", async () => {
  const env = await makeDesktopEnv();
  const srcSolDir = mkDir("no1d-sol-nocl-src-");
  const dstSolDir = mkDir("no1d-sol-nocl-dst-");
  const outDir = mkDir("no1d-sol-nocl-out-");

  writeSampleSolSwap(srcSolDir, SWAP_ID);
  const built = solBackup.buildSolSwapBackupPayload({ solDir: srcSolDir, swapId: SWAP_ID, version: "0.5.0" });
  const backupPath = path.join(outDir, "swap.no1dbackup");
  fs.writeFileSync(backupPath, env.program.sealBackup(built.runId, built.payload));
  const { parsed } = await env.program.openBackupFile(backupPath);

  // Pre-seed ONLY the 2nd file (.solkey.json); 1st file (.sol.json) and 3rd (.bundle.json) do NOT exist yet!
  const existingKeyPath = path.join(dstSolDir, `${SWAP_ID}.sol.json.solkey.json`);
  fs.writeFileSync(existingKeyPath, "EXISTING-DO-NOT-CLOBBER\n", { mode: 0o600 });

  const res = solBackup.restoreSolBackup({ parsed, solDir: dstSolDir });
  assert.equal(res.ok, false);
  assert.equal(res.code, "already_exists");
  assert.equal(fs.readFileSync(existingKeyPath, "utf8"), "EXISTING-DO-NOT-CLOBBER\n");
  assert.equal(fs.existsSync(path.join(dstSolDir, `${SWAP_ID}.sol.json`)), false, "must NOT partially write .sol.json");
  assert.equal(fs.existsSync(path.join(dstSolDir, `${SWAP_ID}.bundle.json`)), false, "must NOT partially write .bundle.json");

  // Same non-clobber guarantee for Solana offers when sol-key.json already exists
  const srcOffersDir = mkDir("no1d-offer-nocl-src-");
  const dstOffersDir = mkDir("no1d-offer-nocl-dst-");
  writeSampleSolOffer(srcOffersDir, OFFER_ID, { includePost: false });
  const offerBuilt = solBackup.buildSolOfferBackupPayload({ solOffersDir: srcOffersDir, offerId: OFFER_ID, version: "0.5.0" });
  const offerBkPath = path.join(outDir, "offer.no1dbackup");
  fs.writeFileSync(offerBkPath, env.program.sealBackup(offerBuilt.runId, offerBuilt.payload));
  const { parsed: offerParsed } = await env.program.openBackupFile(offerBkPath);

  const dstOfferDir = path.join(dstOffersDir, OFFER_ID);
  fs.mkdirSync(dstOfferDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dstOfferDir, "sol-key.json"), "EXISTING-OFFER-KEY\n", { mode: 0o600 });

  const offerRes = solBackup.restoreSolBackup({ parsed: offerParsed, solOffersDir: dstOffersDir });
  assert.equal(offerRes.ok, false);
  assert.equal(offerRes.code, "already_exists");
  assert.equal(fs.readFileSync(path.join(dstOfferDir, "sol-key.json"), "utf8"), "EXISTING-OFFER-KEY\n");
  assert.equal(fs.existsSync(path.join(dstOfferDir, "offer.json")), false, "must NOT partially write offer.json");
});

test("symlink refusals on build and restore (dirs, files, and dangling symlinks)", async (t) => {
  const env = await makeDesktopEnv();
  const realSolDir = mkDir("no1d-sym-real-");
  const outsideDir = mkDir("no1d-sym-out-");
  const symDir = path.join(outsideDir, "sym-sol");
  try {
    fs.symlinkSync(realSolDir, symDir);
  } catch {
    t.skip("symlinks not permitted in this environment");
    return;
  }

  writeSampleSolSwap(realSolDir, SWAP_ID);

  // 1. buildSolSwapBackupPayload refuses symlinked solDir
  assert.throws(
    () => solBackup.buildSolSwapBackupPayload({ solDir: symDir, swapId: SWAP_ID, version: "0.5.0" }),
    /non-symlink directory/i,
  );

  // 2. buildSolSwapBackupPayload refuses symlinked optional .bundle.json
  const outsideFile = path.join(outsideDir, "outside.json");
  fs.writeFileSync(outsideFile, '{"outside":true}\n');
  const solDirSymFile = mkDir("no1d-sym-file-");
  writeSampleSolSwap(solDirSymFile, SWAP_ID);
  fs.unlinkSync(path.join(solDirSymFile, `${SWAP_ID}.bundle.json`));
  fs.symlinkSync(outsideFile, path.join(solDirSymFile, `${SWAP_ID}.bundle.json`));
  assert.throws(
    () => solBackup.buildSolSwapBackupPayload({ solDir: solDirSymFile, swapId: SWAP_ID, version: "0.5.0" }),
    /symlink/i,
  );

  // 3. buildSolOfferBackupPayload refuses symlinked offerDir and symlinked sol-key.json
  const offersRoot = mkDir("no1d-offers-sym-");
  const realOfferDir = mkDir("no1d-real-offer-");
  fs.writeFileSync(path.join(realOfferDir, "offer.json"), JSON.stringify({ v: 1, id: OFFER_ID }) + "\n");
  fs.writeFileSync(path.join(realOfferDir, "sol-key.json"), JSON.stringify({ version: 1 }) + "\n");
  fs.symlinkSync(realOfferDir, path.join(offersRoot, OFFER_ID));
  assert.throws(
    () => solBackup.buildSolOfferBackupPayload({ solOffersDir: offersRoot, offerId: OFFER_ID, version: "0.5.0" }),
    /non-symlink directory/i,
  );

  const offersRoot2 = mkDir("no1d-offers-symkey-");
  writeSampleSolOffer(offersRoot2, OFFER_ID, { includePost: false });
  fs.unlinkSync(path.join(offersRoot2, OFFER_ID, "sol-key.json"));
  fs.symlinkSync(outsideFile, path.join(offersRoot2, OFFER_ID, "sol-key.json"));
  assert.throws(
    () => solBackup.buildSolOfferBackupPayload({ solOffersDir: offersRoot2, offerId: OFFER_ID, version: "0.5.0" }),
    /symlink/i,
  );

  // 4. restoreSolBackup refuses symlinked target directory and dangling symlink at target file
  const built = solBackup.buildSolSwapBackupPayload({ solDir: realSolDir, swapId: SWAP_ID, version: "0.5.0" });
  const bkPath = path.join(outsideDir, "sym-test.no1dbackup");
  fs.writeFileSync(bkPath, env.program.sealBackup(built.runId, built.payload));
  const { parsed } = await env.program.openBackupFile(bkPath);

  const symDst = path.join(outsideDir, "sym-dst");
  const realDst = mkDir("no1d-real-dst-");
  fs.symlinkSync(realDst, symDst);
  const resSymDir = solBackup.restoreSolBackup({ parsed, solDir: symDst });
  assert.equal(resSymDir.ok, false);
  assert.equal(resSymDir.code, "symlink_refused");

  // Dangling symlink at target file inside realDst
  const danglingTarget = path.join(outsideDir, "should-never-be-created.json");
  fs.symlinkSync(danglingTarget, path.join(realDst, `${SWAP_ID}.sol.json`));
  const resDangling = solBackup.restoreSolBackup({ parsed, solDir: realDst });
  assert.equal(resDangling.ok, false);
  assert.equal(resDangling.code, "already_exists");
  assert.equal(fs.existsSync(danglingTarget), false, "dangling symlink target must never be created");
});

test("cross-vault rejection, cross-vault recovery-code adoption, and tampered envelope rejection", async () => {
  const envA = await makeDesktopEnv();
  const srcSolDir = mkDir("no1d-cv-src-");
  const outDir = mkDir("no1d-cv-out-");
  const orig = writeSampleSolSwap(srcSolDir, SWAP_ID, { profile: "sol-devnet", role: "bob", phase: "sol_locked" });

  const built = solBackup.buildSolSwapBackupPayload({ solDir: srcSolDir, swapId: SWAP_ID, version: "0.5.0" });
  const backupBytes = envA.program.sealBackup(built.runId, built.payload);
  const backupPath = path.join(outDir, "cross.no1dbackup");
  fs.writeFileSync(backupPath, backupBytes);

  // 1. Tampered ciphertext in outer envelope -> BackupFileError("damaged") before decryption
  const tamperedOuter = JSON.parse(backupBytes.toString("utf8"));
  tamperedOuter.sealed.ct = (tamperedOuter.sealed.ct[0] === "0" ? "1" : "0") + tamperedOuter.sealed.ct.slice(1);
  const tamperedPath = path.join(outDir, "tampered.no1dbackup");
  fs.writeFileSync(tamperedPath, JSON.stringify(tamperedOuter) + "\n");
  await assert.rejects(
    () => envA.program.openBackupFile(tamperedPath),
    (e) => e instanceof backupfile.BackupFileError && e.code === "damaged",
  );

  // 2. Tampered GCM tag with recomputed outer sha256 -> VaultError("wrong-code") because AES-GCM auth tag fails!
  const tamperedTag = JSON.parse(backupBytes.toString("utf8"));
  tamperedTag.sealed.tag = (tamperedTag.sealed.tag[0] === "0" ? "1" : "0") + tamperedTag.sealed.tag.slice(1);
  const canonicalTampered = backupfile.canonicalSealedJson(tamperedTag.sealed);
  tamperedTag.sha256 = backupfile.sha256Hex(Buffer.from(canonicalTampered, "utf8"));
  const tamperedTagPath = path.join(outDir, "tampered-tag.no1dbackup");
  fs.writeFileSync(tamperedTagPath, JSON.stringify(tamperedTag) + "\n");
  const envBadTag = await makeDesktopEnv({ askText: () => envA.recoveryCode });
  await assert.rejects(
    () => envBadTag.program.openBackupFile(tamperedTagPath),
    (e) => e instanceof VaultError && e.code === "wrong-code",
  );

  // 3. Different vault with wrong recovery code -> rejected
  const envWrong = await makeDesktopEnv({ askText: () => "AAAA-BBBB-CCCC-DDDD" });
  await assert.rejects(
    () => envWrong.program.openBackupFile(backupPath),
    (e) => e instanceof VaultError && e.code === "wrong-code",
  );

  // 4. Fresh Install B with Install A's recovery code -> opens, adopts, restores byte-for-byte
  const envB = await makeDesktopEnv({ askText: () => envA.recoveryCode, askConfirm: () => true });
  const openedB = await envB.program.openBackupFile(backupPath, { deferAdopt: true });
  assert.equal(openedB.ok, true);
  assert.ok(openedB.pendingAdopt);
  const dstSolDir = mkDir("no1d-cv-dst-");
  const restored = solBackup.restoreSolBackup({ parsed: openedB.parsed, solDir: dstSolDir });
  assert.equal(restored.ok, true);
  await openedB.pendingAdopt.commit();
  assert.equal(envB.vault.keyCheck(), envA.vault.keyCheck());
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json`), "utf8"), orig.swapBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.solkey.json`), "utf8"), orig.keyBody);
});

test("defensive checks: oversized file refusal, invalid swapId/offerId, tampered parsed SHA-256, and ETH backup kind refusal", () => {
  const solDir = mkDir("no1d-def-sol-");
  writeSampleSolSwap(solDir, SWAP_ID);

  // Oversized file (> 512 KiB) refused
  fs.writeFileSync(path.join(solDir, `${SWAP_ID}.bundle.json`), "x".repeat(solBackup.MAX_FILE_BYTES + 1));
  assert.throws(
    () => solBackup.buildSolSwapBackupPayload({ solDir, swapId: SWAP_ID, version: "0.5.0" }),
    /exceeds maximum allowed backup size/i,
  );

  // Invalid swapIds refused
  for (const badId of ["", "../evil", "a/b", "a..b", `${SWAP_ID}.sol.json`, "bad name"]) {
    assert.throws(() => solBackup.buildSolSwapBackupPayload({ solDir, swapId: badId, version: "0.5.0" }));
  }

  // restoreSolBackup refuses ETH kind, run_id mismatch, tampered sha256, disallowed path
  const dst = mkDir("no1d-def-dst-");
  assert.equal(solBackup.restoreSolBackup({ parsed: { kind: backupfile.INNER_KIND }, solDir: dst }).code, "invalid_kind");

  const validParsed = {
    kind: solBackup.SOL_SWAP_KIND,
    swap_name: SWAP_ID,
    run_id: solBackup.solBackupRunId(SWAP_ID),
    role: "alice",
    profile: "sol-mainnet",
    chain_id: 0,
    safety_digest: "b".repeat(64),
    files: [
      {
        path: `${SWAP_ID}.sol.json`,
        sha256: "f".repeat(64), // wrong sha256!
        bytes: Buffer.from('{"version":1}\n'),
      },
    ],
  };
  assert.equal(solBackup.restoreSolBackup({ parsed: validParsed, solDir: dst }).code, "sha256_mismatch");

  const badRunId = { ...validParsed, run_id: "0".repeat(32) };
  assert.equal(solBackup.restoreSolBackup({ parsed: badRunId, solDir: dst }).code, "run_id_mismatch");

  const badPath = {
    ...validParsed,
    files: [{ path: "../evil.sol.json", sha256: backupfile.sha256Hex(Buffer.from("{}")), bytes: Buffer.from("{}") }],
  };
  assert.equal(solBackup.restoreSolBackup({ parsed: badPath, solDir: dst }).code, "disallowed_path");
  assert.deepEqual(fs.readdirSync(dst), [], "refused restores must write nothing");
});

test("C-3: .sol.autopilot.json and .sol.json.wallet-deposit.json are NEVER packed into backups and are strictly rejected by parsePlain & restoreSolBackup if injected", () => {
  const expectedAll = [
    ".sol.json",
    ".sol.json.solkey.json",
    ".sol.handover.json",
    ".bundle.json",
    ".sol.json.wallet-fund.json",
    ".sol.json.wallet-recover.json",
    ".sol.json.wallet-sweep.json",
  ];
  const expectedAliceOnly = [
    ".sol.json.wallet-fund.json",
    ".sol.json.wallet-recover.json",
    ".sol.json.wallet-sweep.json",
  ];
  assert.deepEqual(solBackup.SOL_SWAP_CANDIDATE_SUFFIXES, expectedAll);
  assert.deepEqual(backupfile.SOL_SWAP_ALLOWED_SUFFIXES, expectedAll);
  assert.deepEqual(solBackup.SOL_SWAP_ALICE_ONLY_SUFFIXES, expectedAliceOnly);
  assert.deepEqual(backupfile.SOL_SWAP_ALICE_ONLY_SUFFIXES, expectedAliceOnly);
  assert.deepEqual(solBackup.solSwapCandidateSuffixesForRole("alice"), expectedAll);
  assert.deepEqual(solBackup.solSwapCandidateSuffixesForRole("bob"), [".sol.json", ".sol.json.solkey.json", ".sol.handover.json", ".bundle.json"]);

  const srcSolDir = mkDir("no1d-c3-src-");
  const dstSolDir = mkDir("no1d-c3-dst-");
  writeSampleSolSwap(srcSolDir, SWAP_ID, { includeAutopilot: true });
  // Write a realistic armed autopilot file AND a wallet-deposit sighting cache on disk
  const armedApBody = JSON.stringify({ v: 1, swap_id: SWAP_ID, armed: true, auto_sweep: true }) + "\n";
  const depositBody = JSON.stringify({ v: 1, seen_at: 1796550000, amount_micronoid: "10000000" }) + "\n";
  fs.writeFileSync(path.join(srcSolDir, `${SWAP_ID}.sol.autopilot.json`), armedApBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${SWAP_ID}.sol.json.wallet-deposit.json`), depositBody, { mode: 0o600 });

  // 1. Backup builder skips both .sol.autopilot.json and .sol.json.wallet-deposit.json completely
  const built = solBackup.buildSolSwapBackupPayload({ solDir: srcSolDir, swapId: SWAP_ID, version: "0.5.0" });
  assert.equal(
    built.payload.files.some((f) => f.path.endsWith(".sol.autopilot.json") || f.path.endsWith(".sol.json.wallet-deposit.json")),
    false,
    "buildSolSwapBackupPayload must skip .sol.autopilot.json and .sol.json.wallet-deposit.json",
  );

  // 2. Injecting .sol.autopilot.json or .sol.json.wallet-deposit.json is rejected by BOTH parsePlain and restoreSolBackup (zero writes!)
  for (const [suffix, body] of [
    [".sol.autopilot.json", armedApBody],
    [".sol.json.wallet-deposit.json", depositBody],
  ]) {
    const plainBuf = backupfile.buildPlain(built.payload);
    const injectedInner = JSON.parse(plainBuf.toString("utf8"));
    plainBuf.fill(0);
    const bytes = Buffer.from(body, "utf8");
    injectedInner.files.push({
      path: `${SWAP_ID}${suffix}`,
      sha256: backupfile.sha256Hex(bytes),
      b64: bytes.toString("base64"),
    });
    assert.throws(
      () => backupfile.parsePlain(JSON.stringify(injectedInner)),
      (e) => e instanceof backupfile.BackupFileError && e.code === "damaged",
      `parsePlain must reject injected ${suffix}`,
    );

    const parsedClean = backupfile.parsePlain(backupfile.buildPlain(built.payload));
    parsedClean.files.push({
      path: `${SWAP_ID}${suffix}`,
      sha256: backupfile.sha256Hex(bytes),
      b64: bytes.toString("base64"),
      bytes: Buffer.from(bytes),
    });
    const res = solBackup.restoreSolBackup({ parsed: parsedClean, solDir: dstSolDir });
    solBackup.zeroParsedBackup(parsedClean);
    assert.equal(res.ok, false, `restoreSolBackup must reject injected ${suffix}`);
    assert.equal(res.code, "disallowed_path");
    assert.deepEqual(fs.readdirSync(dstSolDir), [], `injected ${suffix} must write zero files on restore`);
  }
});

test("Alice Solana swap backup & restore round-trip WITH wallet-fund, wallet-recover, and wallet-sweep SendRecord sidecars + read-order invariant", async () => {
  const env = await makeDesktopEnv();
  const srcSolDir = mkDir("no1d-alice-sidecars-src-");
  const dstSolDir = path.join(mkDir("no1d-alice-sidecars-dst-"), "sol");
  const outDir = mkDir("no1d-alice-sidecars-out-");

  const orig = writeSampleSolSwap(srcSolDir, SWAP_ID, { role: "alice", profile: "sol-mainnet", phase: "noid_funded", includeAutopilot: true });
  const fundBody = JSON.stringify({ v: 1, kind: "wallet-fund", txid: "11".repeat(32), amount: "10000000" }) + "\n";
  const recoverBody = JSON.stringify({ v: 1, kind: "wallet-recover", txid: "22".repeat(32) }) + "\n";
  const sweepBody = JSON.stringify({ v: 1, kind: "wallet-sweep", txid: "33".repeat(32) }) + "\n";
  const depositBody = JSON.stringify({ v: 1, kind: "wallet-deposit", seen: true }) + "\n";

  fs.writeFileSync(path.join(srcSolDir, `${SWAP_ID}.sol.json.wallet-fund.json`), fundBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${SWAP_ID}.sol.json.wallet-recover.json`), recoverBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${SWAP_ID}.sol.json.wallet-sweep.json`), sweepBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${SWAP_ID}.sol.json.wallet-deposit.json`), depositBody, { mode: 0o600 });

  // Spy on fs.readFileSync to verify exact read order: SendRecord sidecars FIRST, <id>.sol.json LAST!
  const readOrder = [];
  const spyFs = Object.create(fs);
  spyFs.readFileSync = (p, ...rest) => {
    readOrder.push(path.basename(String(p)));
    return fs.readFileSync(p, ...rest);
  };

  const built = solBackup.buildSolSwapBackupPayload({
    solDir: srcSolDir,
    swapId: SWAP_ID,
    version: "0.5.0",
    now: "2026-12-06T13:00:00Z",
    fs: spyFs,
  });

  // Verify read-order invariant: SendRecord sidecars read FIRST, <id>.sol.json read VERY LAST
  assert.deepEqual(readOrder.slice(0, 3), [
    `${SWAP_ID}.sol.json.wallet-fund.json`,
    `${SWAP_ID}.sol.json.wallet-recover.json`,
    `${SWAP_ID}.sol.json.wallet-sweep.json`,
  ]);
  assert.equal(readOrder[readOrder.length - 1], `${SWAP_ID}.sol.json`, "<id>.sol.json must be read LAST");

  assert.deepEqual(
    built.payload.files.map((f) => f.path),
    [
      `${SWAP_ID}.sol.json`,
      `${SWAP_ID}.sol.json.solkey.json`,
      `${SWAP_ID}.bundle.json`,
      `${SWAP_ID}.sol.json.wallet-fund.json`,
      `${SWAP_ID}.sol.json.wallet-recover.json`,
      `${SWAP_ID}.sol.json.wallet-sweep.json`,
    ],
  );

  // Full seal -> open -> restore round-trip
  const backupBytes = env.program.sealBackup(built.runId, built.payload);
  const backupPath = path.join(outDir, backupfile.defaultBackupName(built.runId));
  fs.writeFileSync(backupPath, backupBytes);

  const opened = await env.program.openBackupFile(backupPath);
  const restored = solBackup.restoreSolBackup({ parsed: opened.parsed, solDir: dstSolDir });
  solBackup.zeroParsedBackup(opened.parsed);

  assert.equal(restored.ok, true);
  assert.deepEqual(restored.files, [
    `${SWAP_ID}.sol.json`,
    `${SWAP_ID}.sol.json.solkey.json`,
    `${SWAP_ID}.bundle.json`,
    `${SWAP_ID}.sol.json.wallet-fund.json`,
    `${SWAP_ID}.sol.json.wallet-recover.json`,
    `${SWAP_ID}.sol.json.wallet-sweep.json`,
  ]);

  // Byte-for-byte verification + mode 0600 on every restored file
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json`), "utf8"), orig.swapBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.solkey.json`), "utf8"), orig.keyBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.bundle.json`), "utf8"), orig.bundleBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.wallet-fund.json`), "utf8"), fundBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.wallet-recover.json`), "utf8"), recoverBody);
  assert.equal(fs.readFileSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.wallet-sweep.json`), "utf8"), sweepBody);
  assert.equal(fs.existsSync(path.join(dstSolDir, `${SWAP_ID}.sol.json.wallet-deposit.json`)), false);
  assert.equal(fs.existsSync(path.join(dstSolDir, `${SWAP_ID}.sol.autopilot.json`)), false);

  if (process.platform !== "win32") {
    for (const f of restored.files) {
      assert.equal(fs.lstatSync(path.join(dstSolDir, f)).mode & 0o777, 0o600, `${f} must have mode 0600`);
    }
  }
});

test("Bob Solana swap skips Alice-only wallet sidecars during snapshot and strictly refuses them on parsePlain & restoreSolBackup", async () => {
  const bobSwapId = "bob-sol-mainnet-99";
  const srcSolDir = mkDir("no1d-bob-sidecars-src-");
  const dstSolDir = mkDir("no1d-bob-sidecars-dst-");

  writeSampleSolSwap(srcSolDir, bobSwapId, { role: "bob", profile: "sol-mainnet", phase: "sol_locked", includeAutopilot: true });
  const fundBody = JSON.stringify({ v: 1, kind: "wallet-fund", txid: "aa".repeat(32) }) + "\n";
  const recoverBody = JSON.stringify({ v: 1, kind: "wallet-recover", txid: "bb".repeat(32) }) + "\n";
  const sweepBody = JSON.stringify({ v: 1, kind: "wallet-sweep", txid: "cc".repeat(32) }) + "\n";
  const depositBody = JSON.stringify({ v: 1, kind: "wallet-deposit", seen: true }) + "\n";

  // Drop stray Alice-only sidecars + deposit sighting cache on disk next to Bob swap
  fs.writeFileSync(path.join(srcSolDir, `${bobSwapId}.sol.json.wallet-fund.json`), fundBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${bobSwapId}.sol.json.wallet-recover.json`), recoverBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${bobSwapId}.sol.json.wallet-sweep.json`), sweepBody, { mode: 0o600 });
  fs.writeFileSync(path.join(srcSolDir, `${bobSwapId}.sol.json.wallet-deposit.json`), depositBody, { mode: 0o600 });

  // 1. Snapshot skips all 3 Alice-only sidecars (and wallet-deposit + autopilot) for Bob!
  const built = solBackup.buildSolSwapBackupPayload({
    solDir: srcSolDir,
    swapId: bobSwapId,
    version: "0.5.0",
    now: "2026-12-06T13:15:00Z",
  });
  assert.equal(built.payload.role, "bob");
  assert.deepEqual(
    built.payload.files.map((f) => f.path),
    [`${bobSwapId}.sol.json`, `${bobSwapId}.sol.json.solkey.json`, `${bobSwapId}.bundle.json`],
  );

  // 2. Injecting ANY of the 3 Alice-only sidecars into Bob backup is strictly rejected by buildPlain, parsePlain, AND restoreSolBackup
  const cleanPlainBuf = backupfile.buildPlain(built.payload);
  const cleanInnerObj = JSON.parse(cleanPlainBuf.toString("utf8"));
  cleanPlainBuf.fill(0);

  for (const [suffix, body] of [
    [".sol.json.wallet-fund.json", fundBody],
    [".sol.json.wallet-recover.json", recoverBody],
    [".sol.json.wallet-sweep.json", sweepBody],
  ]) {
    const bytes = Buffer.from(body, "utf8");
    const injectedInner = structuredClone(cleanInnerObj);
    injectedInner.files.push({
      path: `${bobSwapId}${suffix}`,
      sha256: backupfile.sha256Hex(bytes),
      b64: bytes.toString("base64"),
    });
    assert.throws(
      () => backupfile.parsePlain(JSON.stringify(injectedInner)),
      (e) => e instanceof backupfile.BackupFileError && e.code === "mismatch",
      `parsePlain must reject Bob backup with ${suffix}`,
    );

    const parsedClean = backupfile.parsePlain(backupfile.buildPlain(built.payload));
    parsedClean.files.push({
      path: `${bobSwapId}${suffix}`,
      sha256: backupfile.sha256Hex(bytes),
      b64: bytes.toString("base64"),
      bytes: Buffer.from(bytes),
    });
    const res = solBackup.restoreSolBackup({ parsed: parsedClean, solDir: dstSolDir });
    solBackup.zeroParsedBackup(parsedClean);
    assert.equal(res.ok, false, `restoreSolBackup must reject Bob backup with ${suffix}`);
    assert.equal(res.code, "disallowed_path");
    assert.deepEqual(fs.readdirSync(dstSolDir), [], `rejected Bob ${suffix} must write zero files`);
  }
});

test("symlinked Alice SendRecord sidecar fails closed on buildSolSwapBackupPayload", (t) => {
  const solDir = mkDir("no1d-alice-sym-sidecar-");
  const outsideDir = mkDir("no1d-alice-sym-outside-");
  const outsideFile = path.join(outsideDir, "outside.json");
  fs.writeFileSync(outsideFile, '{"outside":true}\n');
  writeSampleSolSwap(solDir, SWAP_ID, { role: "alice" });
  try {
    fs.symlinkSync(outsideFile, path.join(solDir, `${SWAP_ID}.sol.json.wallet-fund.json`));
  } catch {
    t.skip("symlinks not permitted in this environment");
    return;
  }
  assert.throws(
    () => solBackup.buildSolSwapBackupPayload({ solDir, swapId: SWAP_ID, version: "0.5.0" }),
    /symlink/i,
  );
});
