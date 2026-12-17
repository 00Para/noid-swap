"use strict";
// T-D2: pure backup file format (outer wrapper, canonical sha256, inner allowlist, L5 home entries, L6 envelope hash).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const sealed = require("../lib/sealed");
const bf = require("../lib/backupfile");

const KEY = crypto.randomBytes(32);
const RUN_ID = "0123456789abcdef0123456789abcdef";
const HASHLOCK = "a".repeat(64);
const DIGEST = "b".repeat(64);
const SENDER = "11223344556677889900aabbccddeeff11223344";

function sampleInner(overrides = {}) {
  const role = overrides.role || "alice";
  const profile = overrides.profile || "sepolia";
  const chainId = overrides.chainId !== undefined ? overrides.chainId : profile === "production" ? 1 : 11155111;
  const runJson = Buffer.from(JSON.stringify({ run_id: RUN_ID, role, profile, chain_id: chainId }) + "\n");
  const swapPath = role === "alice" ? "alice.swap.json" : "bob/bob.swap.json";
  const swapBytes = Buffer.from(JSON.stringify({ phase: "created" }) + "\n");
  return {
    madeBy: "0.1.8",
    madeAt: "2026-11-25T12:00:00Z",
    seq: 1,
    runId: RUN_ID,
    role,
    profile,
    chainId,
    phase: "created",
    safetyDigest: DIGEST,
    registry: { hashlock: HASHLOCK, role },
    files: [
      { path: "run.json", bytes: runJson },
      { path: swapPath, bytes: swapBytes },
      { path: "pub/ui-audit.jsonl", bytes: Buffer.from('{"v":1}\n') },
    ],
    home: role === "bob" ? [{ path: `lock-sent/${chainId}-${SENDER}-${HASHLOCK}.json`, bytes: Buffer.from('{"ok":true}\n') }] : [],
    ...overrides,
  };
}

test("outer + inner round trip succeeds, and a renamed copy keeps opening", () => {
  assert.equal(bf.defaultBackupName(RUN_ID), "no1d-swap-backup-01234567.no1dbackup");
  const plain = bf.buildPlain(sampleInner({ role: "bob" }));
  const env = sealed.seal({ key: KEY, label: "swap-backup", runId: RUN_ID, fileName: "swap-backup", plain });
  const outerText = bf.formatOuter({ runId: RUN_ID, sealedEnvelope: env });

  const outer = bf.parseOuter(outerText);
  assert.equal(outer.runId, RUN_ID);
  const opened = sealed.open({ key: KEY, label: "swap-backup", runId: RUN_ID, fileName: "swap-backup", envelope: outer.sealed });
  const parsed = bf.parsePlain(opened, { expectedRunId: RUN_ID, currentVersion: "0.1.8", bobSender: "0x" + SENDER });
  assert.equal(parsed.run_id, RUN_ID);
  assert.equal(parsed.role, "bob");
  assert.equal(parsed.files.length, 3);
  assert.equal(parsed.home.length, 1);
  assert.equal(parsed.files[0].bytes.toString("utf8").includes(RUN_ID), true);
});

test("outer refusals: non-JSON, non-backup JSON, wrong version, bad sha256, extra key, duplicate key, bad envelope", () => {
  const plain = bf.buildPlain(sampleInner());
  const env = sealed.seal({ key: KEY, label: "swap-backup", runId: RUN_ID, fileName: "swap-backup", plain });
  const outerObj = JSON.parse(bf.formatOuter({ runId: RUN_ID, sealedEnvelope: env }));

  assert.throws(() => bf.parseOuter("not json"), (e) => e instanceof bf.BackupFileError && e.code === "not_backup");
  assert.throws(() => bf.parseOuter('{"hello":1}'), (e) => e instanceof bf.BackupFileError && e.code === "not_backup");
  assert.throws(() => bf.parseOuter(JSON.stringify({ ...outerObj, no1d_swap_backup: 2 })), (e) => e instanceof bf.BackupFileError && e.code === "not_backup");
  assert.throws(() => bf.parseOuter(JSON.stringify({ ...outerObj, extra: 1 })), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const flipSha = (outerObj.sha256[0] === "0" ? "1" : "0") + outerObj.sha256.slice(1);
  assert.throws(() => bf.parseOuter(JSON.stringify({ ...outerObj, sha256: flipSha })), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const badCt = { ...outerObj, sealed: { ...outerObj.sealed, ct: (outerObj.sealed.ct[0] === "0" ? "1" : "0") + outerObj.sealed.ct.slice(1) } };
  assert.throws(() => bf.parseOuter(JSON.stringify(badCt)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const dupText = bf.formatOuter({ runId: RUN_ID, sealedEnvelope: env }).replace('"no1d_swap_backup":1', '"no1d_swap_backup":1,"no1d_swap_backup":1');
  assert.throws(() => bf.parseOuter(dupText), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
});

test("inner refusals: unknown path, traversal, absolute path, duplicate path, extra key, bad sha, run id mismatch, newer made_by, oversize", () => {
  const validObj = JSON.parse(bf.buildPlain(sampleInner()).toString("utf8"));

  // unknown path, traversal, absolute, drive letter, duplicate
  for (const badPath of ["autopilot-alice.json", "../escape.txt", "/etc/passwd", "C:\\x", "bob\\bob.swap.json", "vault-check.json"]) {
    const o = structuredClone(validObj);
    o.files.push({ path: badPath, sha256: bf.sha256Hex(Buffer.from("x")), b64: Buffer.from("x").toString("base64") });
    assert.throws(() => bf.parsePlain(JSON.stringify(o)), bf.BackupFileError, badPath);
  }
  const dupFile = structuredClone(validObj);
  dupFile.files.push(dupFile.files[0]);
  assert.throws(() => bf.parsePlain(JSON.stringify(dupFile)), bf.BackupFileError, "duplicate file");

  // extra key
  const extraKey = { ...validObj, extra: true };
  assert.throws(() => bf.parsePlain(JSON.stringify(extraKey)), bf.BackupFileError, "extra key");

  // bad file sha256
  const badSha = structuredClone(validObj);
  badSha.files[0].sha256 = "f".repeat(64);
  assert.throws(() => bf.parsePlain(JSON.stringify(badSha)), bf.BackupFileError, "bad sha");

  // run id mismatch
  assert.throws(
    () => bf.parsePlain(JSON.stringify(validObj), { expectedRunId: "fedcba9876543210fedcba9876543210" }),
    (e) => e instanceof bf.BackupFileError && e.code === "mismatch",
  );

  // newer made_by
  const newer = { ...validObj, made_by: "0.2.0" };
  assert.throws(
    () => bf.parsePlain(JSON.stringify(newer), { currentVersion: "0.1.8" }),
    (e) => e instanceof bf.BackupFileError && e.code === "newer_version" && /newer version/.test(e.message),
  );

  // oversize > 1 MiB
  const huge = Buffer.alloc(bf.MAX_PLAIN_BYTES + 10, 0x20);
  assert.throws(() => bf.parsePlain(huge), (e) => e instanceof bf.BackupFileError && e.code === "too_large");

  // L5: home entry wrong chain, wrong hashlock, wrong sender, leading-zero chain, or Alice with home entry
  const validBobObj = JSON.parse(bf.buildPlain(sampleInner({ role: "bob" })).toString("utf8"));
  const badHomeChain = structuredClone(validBobObj);
  badHomeChain.home = [{ path: `lock-sent/1-${SENDER}-${HASHLOCK}.json`, sha256: bf.sha256Hex(Buffer.from("{}")), b64: Buffer.from("{}").toString("base64") }];
  assert.throws(() => bf.parsePlain(JSON.stringify(badHomeChain)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  const badHomeHash = structuredClone(validBobObj);
  badHomeHash.home = [{ path: `lock-sent/11155111-${SENDER}-${"c".repeat(64)}.json`, sha256: bf.sha256Hex(Buffer.from("{}")), b64: Buffer.from("{}").toString("base64") }];
  assert.throws(() => bf.parsePlain(JSON.stringify(badHomeHash)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  assert.throws(
    () => bf.parsePlain(JSON.stringify(validBobObj), { bobSender: "0x" + "9".repeat(40) }),
    (e) => e instanceof bf.BackupFileError && e.code === "mismatch",
  );

  // F-29: leading-zero chain_id in home entry rejected (both sepolia 011155111 and mainnet 01)
  const leadingZeroSep = structuredClone(validBobObj);
  leadingZeroSep.home = [{ path: `lock-sent/011155111-${SENDER}-${HASHLOCK}.json`, sha256: bf.sha256Hex(Buffer.from("{}")), b64: Buffer.from("{}").toString("base64") }];
  assert.throws(() => bf.parsePlain(JSON.stringify(leadingZeroSep)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  const validBobMainnet = JSON.parse(bf.buildPlain(sampleInner({ role: "bob", profile: "production", chainId: 1 })).toString("utf8"));
  validBobMainnet.home = [{ path: `lock-sent/01-${SENDER}-${HASHLOCK}.json`, sha256: bf.sha256Hex(Buffer.from("{}")), b64: Buffer.from("{}").toString("base64") }];
  assert.throws(() => bf.parsePlain(JSON.stringify(validBobMainnet)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // F-29: Alice backups must not contain any home lock-sent entries
  const aliceWithHome = structuredClone(validObj);
  aliceWithHome.home = [{ path: `lock-sent/11155111-${SENDER}-${HASHLOCK}.json`, sha256: bf.sha256Hex(Buffer.from("{}")), b64: Buffer.from("{}").toString("base64") }];
  assert.throws(() => bf.parsePlain(JSON.stringify(aliceWithHome)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // profile vs chain_id mismatch
  const badChain = structuredClone(validObj);
  badChain.profile = "production";
  assert.throws(() => bf.parsePlain(JSON.stringify(badChain)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");
});

test("F-29: parsePlain forbids opposite-role files/sidecars while keeping offer-post.json allowed for Bob compatibility", () => {
  const mkEnt = (p) => ({ path: p, sha256: bf.sha256Hex(Buffer.from("{}")), b64: Buffer.from("{}").toString("base64") });
  const aliceObj = JSON.parse(bf.buildPlain(sampleInner({ role: "alice" })).toString("utf8"));
  for (const bobPath of [
    "bob/bob.swap.json",
    "bob/bob.swap.json.lock-sent",
    "bob/bob.swap.json.producer-differs",
    "bob/bob.swap.json.wallet-fund.json",
    "bob/bob.swap.json.wallet-recover.json",
    "bob/bob.swap.json.wallet-sweep.json",
    "join-new-bob.out",
    "wallet-swept-token-bob.marker",
    "wallet-swept-eth-bob.marker",
    "offer-post.json",
  ]) {
    const o = structuredClone(aliceObj);
    o.files.push(mkEnt(bobPath));
    assert.throws(() => bf.parsePlain(JSON.stringify(o)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch", `alice must reject ${bobPath}`);
  }

  const bobObj = JSON.parse(bf.buildPlain(sampleInner({ role: "bob" })).toString("utf8"));
  for (const alicePath of [
    "alice.swap.json",
    "alice.swap.json.reveal-sent",
    "alice.swap.json.reveal-fees",
    "alice.swap.json.wallet-fund.json",
    "alice.swap.json.wallet-recover.json",
    "alice.swap.json.wallet-sweep.json",
    "new-alice.err",
    "wallet-funded.marker",
    "wallet-swept-noid.marker",
    "wallet-swept-noid-confirmed.marker",
    "wallet-swept-token-alice.marker",
    "wallet-swept-eth-alice.marker",
  ]) {
    const o = structuredClone(bobObj);
    o.files.push(mkEnt(alicePath));
    assert.throws(() => bf.parsePlain(JSON.stringify(o)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch", `bob must reject ${alicePath}`);
  }

  // Bob backup with offer-post.json remains accepted for backward compatibility with older backups
  const bobWithOfferPost = structuredClone(bobObj);
  bobWithOfferPost.files.push(mkEnt("offer-post.json"));
  const parsed = bf.parsePlain(JSON.stringify(bobWithOfferPost));
  assert.ok(parsed.files.some((f) => f.path === "offer-post.json"));
});

test("every file the console backs up is allowed by the desktop backup file (reveal-fees included)", () => {
  const BS = require("../../ui/app/lib/backupset");
  const allowed = new Set(bf.ALLOWED_BACKUP_PATHS);
  const missing = BS.INCLUDED_FILES.filter((p) => !allowed.has(p));
  assert.deepEqual(missing, []);
  assert.ok(allowed.has("alice.swap.json.reveal-fees"));
});

test("offer-post.json stays in ALLOWED_BACKUP_PATHS for backward compatibility with existing Bob backups", () => {
  assert.ok(bf.ALLOWED_BACKUP_PATHS.includes("offer-post.json"));
});

// ---- Solana swap & offer backup format tests ----

const SOL_SWAP_NAME = "sol-alice-demo-01";
const SOL_OFFER_ID = "0123456789abcdef0123456789abcdef";
const SOL_OFFER_SWAP_NAME = `offer-${SOL_OFFER_ID.slice(0, 12)}`;

function sampleSolSwapInner(overrides = {}) {
  const swapName = overrides.swapName || SOL_SWAP_NAME;
  const runId = overrides.runId || bf.solBackupRunId(swapName);
  const role = overrides.role || "alice";
  const profile = overrides.profile || "sol-mainnet";
  const phase = overrides.phase || "noid_funded";
  const swapJson = Buffer.from(
    JSON.stringify({
      version: 1,
      chain: "solana",
      role,
      phase,
      public: { sol: { profile, asset: "sol", amount_units: "100000000" } },
      sol_key: { pubkey: "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w", sealed: { ct: "SEALED_BLOB" } },
    }) + "\n",
  );
  const solKeyJson = Buffer.from(JSON.stringify({ version: 1, pubkey: "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w", sealed: { ct: "SEALED_KEY" } }) + "\n");
  const bundleJson = Buffer.from(JSON.stringify({ v: 1, chain: "solana", hashlock: HASHLOCK }) + "\n");
  return {
    kind: bf.SOL_SWAP_KIND,
    madeBy: "0.5.0",
    madeAt: "2026-12-06T12:00:00Z",
    seq: 1,
    runId,
    swapName,
    role,
    profile,
    chainId: 0,
    phase,
    safetyDigest: DIGEST,
    files: [
      { path: `${swapName}.sol.json`, bytes: swapJson },
      { path: `${swapName}.sol.json.solkey.json`, bytes: solKeyJson },
      { path: `${swapName}.bundle.json`, bytes: bundleJson },
    ],
    ...overrides,
  };
}

function sampleSolOfferInner(overrides = {}) {
  const offerId = overrides.offerId || SOL_OFFER_ID;
  const swapName = overrides.swapName || `offer-${offerId.slice(0, 12)}`;
  const runId = overrides.runId || bf.solBackupRunId(swapName);
  const offerJson = Buffer.from(JSON.stringify({ v: 1, id: offerId, code: "no1dinv1:dummy", created_at: 1796550000 }) + "\n");
  const keyJson = Buffer.from(JSON.stringify({ version: 1, pubkey: "EMtq5F54UxgEwYx1bmZpRJXNodBPPqjFekwQZNjpzH3w", sealed: { ct: "SEALED_OFFER_KEY" } }) + "\n");
  const postJson = Buffer.from(JSON.stringify({ v: 1, status: "open" }) + "\n");
  return {
    kind: bf.SOL_OFFER_KIND,
    madeBy: "0.5.0",
    madeAt: "2026-12-06T12:00:00Z",
    seq: 1,
    runId,
    offerId,
    swapName,
    profile: "sol-mainnet",
    chainId: 0,
    safetyDigest: DIGEST,
    files: [
      { path: "offer.json", bytes: offerJson },
      { path: "sol-key.json", bytes: keyJson },
      { path: "offer-post.json", bytes: postJson },
    ],
    ...overrides,
  };
}

test("solBackupRunId matches ui/app/server.js solVaultRunId byte-for-byte and refuses bad names", () => {
  assert.equal(bf.SOL_SWAP_KIND, "no1d-sol-swap-backup");
  assert.equal(bf.SOL_OFFER_KIND, "no1d-sol-offer-backup");
  assert.deepEqual(bf.SOL_PROFILES, ["sol-mainnet", "sol-devnet", "sol-rehearsal"]);

  const expectedOfferRunId = crypto.createHash("sha256").update(`no1d-swap/sol/v1\0${SOL_OFFER_SWAP_NAME}`).digest("hex").slice(0, 32);
  assert.equal(bf.solBackupRunId(SOL_OFFER_SWAP_NAME), expectedOfferRunId);
  assert.equal(bf.solBackupRunId(`${SOL_OFFER_SWAP_NAME}.sol.json`), expectedOfferRunId);

  const expectedSwapRunId = crypto.createHash("sha256").update(`no1d-swap/sol/v1\0${SOL_SWAP_NAME}`).digest("hex").slice(0, 32);
  assert.equal(bf.solBackupRunId(SOL_SWAP_NAME), expectedSwapRunId);
  assert.equal(bf.solBackupRunId(`${SOL_SWAP_NAME}.sol.json`), expectedSwapRunId);

  // 32-hex swap name passes through directly (matches server.js solVaultRunId & recovery.js)
  assert.equal(bf.solBackupRunId(RUN_ID), RUN_ID);
  assert.equal(bf.solBackupRunId(`${RUN_ID}.sol.json`), RUN_ID);

  for (const bad of ["", ".", "..", "a..b", "../escape", "a/b", "a\\b", "bad name", "foo.json", "a".repeat(65), "foo.sol.json.sol.json"]) {
    assert.throws(() => bf.solBackupRunId(bad), (e) => e instanceof bf.BackupFileError && e.code === "not_backup", `must refuse ${JSON.stringify(bad)}`);
  }
});

test("Solana swap backup full buildPlain -> seal -> formatOuter -> parseOuter -> open -> parsePlain round-trip across profiles", () => {
  for (const profile of bf.SOL_PROFILES) {
    for (const swapName of [SOL_SWAP_NAME, RUN_ID]) {
      const runId = bf.solBackupRunId(swapName);
      const plain = bf.buildPlain(sampleSolSwapInner({ swapName, runId, profile, role: profile === "sol-devnet" ? "bob" : "alice" }));
      const env = sealed.seal({ key: KEY, label: bf.SEALED_LABEL, runId, fileName: bf.SEALED_NAME, plain });
      const outerText = bf.formatOuter({ runId, sealedEnvelope: env });

      const outer = bf.parseOuter(outerText);
      assert.equal(outer.runId, runId);
      const opened = sealed.open({ key: KEY, label: bf.SEALED_LABEL, runId, fileName: bf.SEALED_NAME, envelope: outer.sealed });
      const parsed = bf.parsePlain(opened, { expectedRunId: runId, currentVersion: "0.5.0" });

      assert.equal(parsed.kind, bf.SOL_SWAP_KIND);
      assert.equal(parsed.swap_name, swapName);
      assert.equal(parsed.run_id, runId);
      assert.equal(parsed.profile, profile);
      assert.equal(parsed.chain_id, 0);
      assert.equal(parsed.files.length, 3);
      assert.deepEqual(
        parsed.files.map((f) => f.path),
        [`${swapName}.sol.json`, `${swapName}.sol.json.solkey.json`, `${swapName}.bundle.json`],
      );
      plain.fill(0);
      opened.fill(0);
    }
  }
});

test("Solana offer backup full buildPlain -> seal -> formatOuter -> parseOuter -> open -> parsePlain round-trip", () => {
  const runId = bf.solBackupRunId(SOL_OFFER_SWAP_NAME);
  const plain = bf.buildPlain(sampleSolOfferInner());
  const env = sealed.seal({ key: KEY, label: bf.SEALED_LABEL, runId, fileName: bf.SEALED_NAME, plain });
  const outerText = bf.formatOuter({ runId, sealedEnvelope: env });

  const outer = bf.parseOuter(outerText);
  assert.equal(outer.runId, runId);
  const opened = sealed.open({ key: KEY, label: bf.SEALED_LABEL, runId, fileName: bf.SEALED_NAME, envelope: outer.sealed });
  const parsed = bf.parsePlain(opened, { expectedRunId: runId, currentVersion: "0.5.0" });

  assert.equal(parsed.kind, bf.SOL_OFFER_KIND);
  assert.equal(parsed.offer_id, SOL_OFFER_ID);
  assert.equal(parsed.swap_name, SOL_OFFER_SWAP_NAME);
  assert.equal(parsed.run_id, runId);
  assert.equal(parsed.profile, "sol-mainnet");
  assert.equal(parsed.chain_id, 0);
  assert.deepEqual(parsed.files.map((f) => f.path), ["offer.json", "sol-key.json", "offer-post.json"]);
  plain.fill(0);
  opened.fill(0);
});

test("Solana swap backup refusals: run_id mismatch, disallowed paths, traversal, wrong prefix, missing .sol.json, bad profile/chain, extra/dup keys, bad sha256, newer version", () => {
  const validText = bf.buildPlain(sampleSolSwapInner()).toString("utf8");
  const validObj = JSON.parse(validText);
  const mkEnt = (p, body = '{"ok":true}\n') => ({
    path: p,
    sha256: bf.sha256Hex(Buffer.from(body)),
    b64: Buffer.from(body).toString("base64"),
  });

  // Cross-swap run_id mismatch (swap_name vs run_id binding)
  const wrongRunId = structuredClone(validObj);
  wrongRunId.run_id = bf.solBackupRunId("other-swap-name");
  assert.throws(() => bf.parsePlain(JSON.stringify(wrongRunId)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // expectedRunId mismatch
  assert.throws(
    () => bf.parsePlain(validText, { expectedRunId: bf.solBackupRunId("other-swap-name") }),
    (e) => e instanceof bf.BackupFileError && e.code === "mismatch",
  );

  // C-3: .sol.autopilot.json and .sol.json.wallet-deposit.json must NEVER be allowed in Solana swap backups
  assert.deepEqual(bf.SOL_SWAP_ALICE_ONLY_SUFFIXES, [
    ".sol.json.wallet-fund.json",
    ".sol.json.wallet-recover.json",
    ".sol.json.wallet-sweep.json",
  ]);
  assert.deepEqual(bf.SOL_SWAP_ALLOWED_SUFFIXES, [
    ".sol.json",
    ".sol.json.solkey.json",
    ".sol.handover.json",
    ".bundle.json",
    ".sol.json.wallet-fund.json",
    ".sol.json.wallet-recover.json",
    ".sol.json.wallet-sweep.json",
  ]);
  assert.equal(bf.isAllowedSolSwapPath(`${SOL_SWAP_NAME}.sol.autopilot.json`, SOL_SWAP_NAME), false);
  assert.equal(bf.isAllowedSolSwapPath(`${SOL_SWAP_NAME}.sol.json.wallet-deposit.json`, SOL_SWAP_NAME), false);
  const withAutopilotInput = sampleSolSwapInner();
  withAutopilotInput.files.push({
    path: `${SOL_SWAP_NAME}.sol.autopilot.json`,
    bytes: Buffer.from(JSON.stringify({ v: 1, armed: true }) + "\n"),
  });
  assert.throws(
    () => bf.buildPlain(withAutopilotInput),
    (e) => e instanceof bf.BackupFileError && e.code === "damaged",
    "buildPlain must reject .sol.autopilot.json",
  );

  // Disallowed filenames, traversal, subdirectories, wrong swap-name prefix
  for (const badPath of [
    `${SOL_SWAP_NAME}.sol.autopilot.json`,
    `${SOL_SWAP_NAME}.sol.json.wallet-deposit.json`,
    "other-swap.sol.json",
    "other-swap.sol.json.wallet-fund.json",
    "other-swap.bundle.json",
    "../escape.sol.json",
    `sub/${SOL_SWAP_NAME}.sol.json`,
    `/${SOL_SWAP_NAME}.sol.json`,
    `C:\\${SOL_SWAP_NAME}.sol.json`,
    `${SOL_SWAP_NAME}.sol.json.tmp`,
    "offer.json",
    "sol-key.json",
    "vault-check.json",
  ]) {
    const o = structuredClone(validObj);
    o.files.push(mkEnt(badPath));
    assert.throws(() => bf.parsePlain(JSON.stringify(o)), (e) => e instanceof bf.BackupFileError && e.code === "damaged", `must reject ${badPath}`);
  }

  // Missing required <swap_name>.sol.json
  const missingSwap = structuredClone(validObj);
  missingSwap.files = missingSwap.files.filter((f) => f.path !== `${SOL_SWAP_NAME}.sol.json`);
  assert.throws(() => bf.parsePlain(JSON.stringify(missingSwap)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  // Duplicate file entry in files[]
  const dupEntry = structuredClone(validObj);
  dupEntry.files.push(structuredClone(dupEntry.files[0]));
  assert.throws(() => bf.parsePlain(JSON.stringify(dupEntry)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  // Wrong profile (ETH profile or unknown) & non-zero chain_id
  for (const badProfile of ["sepolia", "production", "sol-testnet", ""]) {
    const o = structuredClone(validObj);
    o.profile = badProfile;
    assert.throws(() => bf.parsePlain(JSON.stringify(o)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  }
  const badChain = structuredClone(validObj);
  badChain.chain_id = 1;
  assert.throws(() => bf.parsePlain(JSON.stringify(badChain)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // Inner .sol.json disagrees with header profile/role/phase
  const badInnerRole = structuredClone(validObj);
  badInnerRole.role = "bob";
  assert.throws(() => bf.parsePlain(JSON.stringify(badInnerRole)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // Extra top-level key & extra entry key
  assert.throws(() => bf.parsePlain(JSON.stringify({ ...validObj, extra: 1 })), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const extraEntryKey = structuredClone(validObj);
  extraEntryKey.files[0].extra = true;
  assert.throws(() => bf.parsePlain(JSON.stringify(extraEntryKey)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  // Duplicate JSON key in raw text
  const dupKeyText = validText.replace('"chain_id":0', '"chain_id":0,"chain_id":0');
  assert.throws(() => bf.parsePlain(dupKeyText), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  // Tampered file SHA-256
  const badSha = structuredClone(validObj);
  badSha.files[1].sha256 = "0".repeat(64);
  assert.throws(() => bf.parsePlain(JSON.stringify(badSha)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  // Newer made_by version refusal
  const newer = { ...validObj, made_by: "0.6.0" };
  assert.throws(
    () => bf.parsePlain(JSON.stringify(newer), { currentVersion: "0.5.0" }),
    (e) => e instanceof bf.BackupFileError && e.code === "newer_version" && /newer version/.test(e.message),
  );

  // Unknown kind refusal -> not_backup
  const badKind = { ...validObj, kind: "no1d-unknown-backup" };
  assert.throws(() => bf.parsePlain(JSON.stringify(badKind)), (e) => e instanceof bf.BackupFileError && e.code === "not_backup");
  assert.throws(() => bf.buildPlain({ kind: "no1d-unknown-backup" }), (e) => e instanceof bf.BackupFileError && e.code === "not_backup");
});

test("Solana swap Alice-only wallet sidecars: Alice round-trips byte-for-byte; Bob strictly refuses with mismatch; wallet-deposit stays excluded", () => {
  const fundBytes = Buffer.from(JSON.stringify({ v: 1, action: "wallet-fund", txid: "a".repeat(64) }) + "\n");
  const recoverBytes = Buffer.from(JSON.stringify({ v: 1, action: "wallet-recover", txid: "b".repeat(64) }) + "\n");
  const sweepBytes = Buffer.from(JSON.stringify({ v: 1, action: "wallet-sweep", txid: "c".repeat(64) }) + "\n");

  // Helper checks
  assert.equal(bf.solSwapAllowedPaths(SOL_SWAP_NAME, "alice").length, 7);
  assert.deepEqual(bf.solSwapAllowedPaths(SOL_SWAP_NAME, "bob"), [
    `${SOL_SWAP_NAME}.sol.json`,
    `${SOL_SWAP_NAME}.sol.json.solkey.json`,
    `${SOL_SWAP_NAME}.sol.handover.json`,
    `${SOL_SWAP_NAME}.bundle.json`,
  ]);
  for (const suffix of bf.SOL_SWAP_ALICE_ONLY_SUFFIXES) {
    assert.equal(bf.isAllowedSolSwapPath(`${SOL_SWAP_NAME}${suffix}`, SOL_SWAP_NAME, "alice"), true);
    assert.equal(bf.isAllowedSolSwapPath(`${SOL_SWAP_NAME}${suffix}`, SOL_SWAP_NAME, "bob"), false);
  }

  // 1. Alice full round-trip WITH all 3 SendRecord sidecars
  const runId = bf.solBackupRunId(SOL_SWAP_NAME);
  const aliceInput = sampleSolSwapInner({ swapName: SOL_SWAP_NAME, runId, role: "alice" });
  aliceInput.files.push(
    { path: `${SOL_SWAP_NAME}.sol.json.wallet-fund.json`, bytes: fundBytes },
    { path: `${SOL_SWAP_NAME}.sol.json.wallet-recover.json`, bytes: recoverBytes },
    { path: `${SOL_SWAP_NAME}.sol.json.wallet-sweep.json`, bytes: sweepBytes },
  );
  const plain = bf.buildPlain(aliceInput);
  const env = sealed.seal({ key: KEY, label: bf.SEALED_LABEL, runId, fileName: bf.SEALED_NAME, plain });
  const outer = bf.parseOuter(bf.formatOuter({ runId, sealedEnvelope: env }));
  const opened = sealed.open({ key: KEY, label: bf.SEALED_LABEL, runId, fileName: bf.SEALED_NAME, envelope: outer.sealed });
  const parsed = bf.parsePlain(opened, { expectedRunId: runId, currentVersion: "0.5.0" });

  assert.equal(parsed.role, "alice");
  assert.equal(parsed.files.length, 6);
  const byPath = new Map(parsed.files.map((f) => [f.path, f.bytes]));
  assert.deepEqual(byPath.get(`${SOL_SWAP_NAME}.sol.json.wallet-fund.json`), fundBytes);
  assert.deepEqual(byPath.get(`${SOL_SWAP_NAME}.sol.json.wallet-recover.json`), recoverBytes);
  assert.deepEqual(byPath.get(`${SOL_SWAP_NAME}.sol.json.wallet-sweep.json`), sweepBytes);
  plain.fill(0);
  opened.fill(0);

  // 2. Bob strictly refuses EVERY Alice-only wallet sidecar in BOTH buildPlain and parsePlain with code "mismatch"
  const validBobPlain = bf.buildPlain(sampleSolSwapInner({ swapName: SOL_SWAP_NAME, runId, role: "bob" }));
  const validBobObj = JSON.parse(validBobPlain.toString("utf8"));
  validBobPlain.fill(0);

  for (const [suffix, bytes] of [
    [".sol.json.wallet-fund.json", fundBytes],
    [".sol.json.wallet-recover.json", recoverBytes],
    [".sol.json.wallet-sweep.json", sweepBytes],
  ]) {
    const bobBuildInput = sampleSolSwapInner({ swapName: SOL_SWAP_NAME, runId, role: "bob" });
    bobBuildInput.files.push({ path: `${SOL_SWAP_NAME}${suffix}`, bytes });
    assert.throws(
      () => bf.buildPlain(bobBuildInput),
      (e) => e instanceof bf.BackupFileError && e.code === "mismatch",
      `buildPlain must reject Bob backup with ${suffix}`,
    );

    const bobParseObj = structuredClone(validBobObj);
    bobParseObj.files.push({
      path: `${SOL_SWAP_NAME}${suffix}`,
      sha256: bf.sha256Hex(bytes),
      b64: bytes.toString("base64"),
    });
    assert.throws(
      () => bf.parsePlain(JSON.stringify(bobParseObj)),
      (e) => e instanceof bf.BackupFileError && e.code === "mismatch",
      `parsePlain must reject Bob backup with ${suffix}`,
    );
  }

  // 3. .sol.json.wallet-deposit.json is intentionally excluded for BOTH Alice and Bob
  const depositBytes = Buffer.from(JSON.stringify({ v: 1, seen: true }) + "\n");
  for (const role of ["alice", "bob"]) {
    const depositInput = sampleSolSwapInner({ swapName: SOL_SWAP_NAME, runId, role });
    depositInput.files.push({ path: `${SOL_SWAP_NAME}.sol.json.wallet-deposit.json`, bytes: depositBytes });
    assert.throws(
      () => bf.buildPlain(depositInput),
      (e) => e instanceof bf.BackupFileError && e.code === "damaged",
      `buildPlain must reject ${role} .sol.json.wallet-deposit.json`,
    );
  }
});

test("Solana offer backup refusals: offer_id/swap_name/run_id mismatch, missing sol-key.json or offer.json, disallowed path, wrong profile, extra/dup keys, bad sha256, newer version", () => {
  const validText = bf.buildPlain(sampleSolOfferInner()).toString("utf8");
  const validObj = JSON.parse(validText);
  const mkEnt = (p, body = '{"ok":true}\n') => ({
    path: p,
    sha256: bf.sha256Hex(Buffer.from(body)),
    b64: Buffer.from(body).toString("base64"),
  });

  // swap_name does not match "offer-" + offer_id.slice(0, 12)
  const wrongSwapName = structuredClone(validObj);
  wrongSwapName.swap_name = "offer-ffffffffffff";
  wrongSwapName.run_id = bf.solBackupRunId(wrongSwapName.swap_name);
  assert.throws(() => bf.parsePlain(JSON.stringify(wrongSwapName)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // run_id does not match solBackupRunId(swap_name)
  const wrongRunId = structuredClone(validObj);
  wrongRunId.run_id = "f".repeat(32);
  assert.throws(() => bf.parsePlain(JSON.stringify(wrongRunId)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // offer.json id disagrees with header offer_id
  const mismatchedOfferBody = JSON.stringify({ v: 1, id: "f".repeat(32), code: "no1dinv1:dummy", created_at: 1796550000 }) + "\n";
  const mismatchedOffer = structuredClone(validObj);
  mismatchedOffer.files[0] = mkEnt("offer.json", mismatchedOfferBody);
  assert.throws(() => bf.parsePlain(JSON.stringify(mismatchedOffer)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // Missing sol-key.json or missing offer.json
  const missingKey = structuredClone(validObj);
  missingKey.files = missingKey.files.filter((f) => f.path !== "sol-key.json");
  assert.throws(() => bf.parsePlain(JSON.stringify(missingKey)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  const missingOffer = structuredClone(validObj);
  missingOffer.files = missingOffer.files.filter((f) => f.path !== "offer.json");
  assert.throws(() => bf.parsePlain(JSON.stringify(missingOffer)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");

  // Non-mainnet profile refused
  const devnetOffer = structuredClone(validObj);
  devnetOffer.profile = "sol-devnet";
  assert.throws(() => bf.parsePlain(JSON.stringify(devnetOffer)), (e) => e instanceof bf.BackupFileError && e.code === "mismatch");

  // Disallowed file paths / traversal
  for (const badPath of ["../sol-key.json", "sub/offer.json", "extra.json", `${SOL_OFFER_SWAP_NAME}.sol.json`, "C:\\offer.json"]) {
    const o = structuredClone(validObj);
    o.files.push(mkEnt(badPath));
    assert.throws(() => bf.parsePlain(JSON.stringify(o)), (e) => e instanceof bf.BackupFileError && e.code === "damaged", `offer must reject ${badPath}`);
  }

  // Extra key, duplicate key, bad sha256, newer version
  assert.throws(() => bf.parsePlain(JSON.stringify({ ...validObj, extra: 1 })), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const dupKeyText = validText.replace('"offer_id":', '"offer_id":"0123456789abcdef0123456789abcdef","offer_id":');
  assert.throws(() => bf.parsePlain(dupKeyText), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const badSha = structuredClone(validObj);
  badSha.files[1].sha256 = "e".repeat(64);
  assert.throws(() => bf.parsePlain(JSON.stringify(badSha)), (e) => e instanceof bf.BackupFileError && e.code === "damaged");
  const newer = { ...validObj, made_by: "1.0.0" };
  assert.throws(
    () => bf.parsePlain(JSON.stringify(newer), { currentVersion: "0.5.0" }),
    (e) => e instanceof bf.BackupFileError && e.code === "newer_version",
  );
});
