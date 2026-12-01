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
