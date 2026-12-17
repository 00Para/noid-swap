"use strict";
// v0.8.0 P0 E4 / E5: lock liveness through runlock.js procStart on every platform, and owner-only checks that use the Windows folder access
// list (desktop/lib/winacl.js) instead of POSIX mode bits. The Windows path runs here with an injected platform and fake access-list functions;
// nothing runs icacls or PowerShell.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ST = require("../lib/maker-executor-state");
const runlock = require("../lib/runlock");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "maker-platform-"));

test("E4: this process's start time is readable on this platform and matches runlock", () => {
  const mine = ST.readPidStartTime(process.pid);
  assert.equal(typeof mine, "string");
  assert.ok(mine.length > 0);
  if (process.platform !== "linux") assert.equal(mine, runlock.ownProcStart(process.pid));
  assert.equal(ST.readPidStartTime(0), null);
  assert.equal(ST.readPidStartTime(-1), null);
  if (process.platform === "darwin") assert.match(String(ST.readBootId()), /^[0-9A-Fa-f-]{8,64}$/);
});

test("E4: a live pid with another start time is a reused pid (stale), an unreadable start time keeps the lock", () => {
  const alive = () => true;
  const payload = { pid: process.pid, nonce: "0".repeat(32), pid_starttime: "old-start" };
  assert.equal(ST.isLockHolderAlive(payload, { isPidAliveFn: alive, pidStartTimeFn: () => "new-start", bootIdFn: () => null }), false);
  assert.equal(ST.isLockHolderAlive(payload, { isPidAliveFn: alive, pidStartTimeFn: () => "old-start", bootIdFn: () => null }), true);
  assert.equal(ST.isLockHolderAlive(payload, { isPidAliveFn: alive, pidStartTimeFn: () => null, bootIdFn: () => null }), true);
  assert.equal(ST.isLockHolderAlive({ ...payload, boot_id: "boot-a" }, { isPidAliveFn: alive, pidStartTimeFn: () => "old-start", bootIdFn: () => "boot-b" }), false);
  assert.equal(ST.isLockHolderAlive(payload, { isPidAliveFn: () => false }), false);
});

test("E4: the default liveness check reads the real start time (a recorded start time of this pid that differs is stale)", () => {
  const real = { pid: process.pid, nonce: "0".repeat(32), pid_starttime: ST.readPidStartTime(process.pid) };
  assert.equal(ST.isLockHolderAlive(real), true);
  assert.equal(ST.isLockHolderAlive({ ...real, pid_starttime: "not-this-process" }), false);
});

test("E4: the executor lock records the start time on this platform and a second acquire is refused", () => {
  const dir = tmp();
  try {
    const stateDir = path.join(dir, "state");
    const lock = ST.acquireExecutorLock(stateDir);
    const body = JSON.parse(fs.readFileSync(path.join(stateDir, ST.LOCK_FILENAME), "utf8"));
    assert.equal(body.pid, process.pid);
    assert.equal(typeof body.pid_starttime, "string");
    assert.throws(() => ST.acquireExecutorLock(stateDir));
    lock.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("E5: Windows path: mode bits are ignored and the folder access list decides (fail closed)", (t) => {
  t.after(() => ST.configurePlatformForTests());
  const dir = tmp();
  try {
    const loose = path.join(dir, "loose");
    fs.mkdirSync(loose, { mode: 0o755 });
    fs.chmodSync(loose, 0o755);
    const seen = [];
    ST.configurePlatformForTests({
      platform: "win32",
      acl: { checkOwnerOnly: (d) => (seen.push(d), { ok: true, why: null }), makeOwnerOnlyDir: () => {} },
    });
    assert.equal(ST.ensureSafeStateDir(loose).dir, path.resolve(loose), "0755 is fine on Windows when the access list is owner-only");
    assert.deepEqual(seen, [path.resolve(loose)]);
    assert.equal(ST.modeIsOwnerOnly({ mode: 0o100666 }), true);

    ST.configurePlatformForTests({
      platform: "win32",
      acl: { checkOwnerOnly: () => ({ ok: false, why: "another user can read the folder" }), makeOwnerOnlyDir: () => {} },
    });
    assert.throws(() => ST.ensureSafeStateDir(loose), (e) => e.code === "INSECURE_PERMISSIONS" && /another user/.test(e.message));
    ST.configurePlatformForTests({
      platform: "win32",
      acl: {
        checkOwnerOnly: () => {
          throw new Error("powershell missing");
        },
        makeOwnerOnlyDir: () => {},
      },
    });
    assert.throws(() => ST.ensureSafeStateDir(loose), (e) => e.code === "INSECURE_PERMISSIONS");

    // a new folder is made owner-only through winacl before it is checked
    const made = [];
    ST.configurePlatformForTests({
      platform: "win32",
      acl: { checkOwnerOnly: (d) => ({ ok: made.includes(d), why: "not yet" }), makeOwnerOnlyDir: (d) => made.push(d) },
    });
    const fresh = path.join(dir, "fresh");
    ST.ensureSafeStateDir(fresh);
    assert.deepEqual(made, [path.resolve(fresh)]);
    ST.configurePlatformForTests({
      platform: "win32",
      acl: {
        checkOwnerOnly: () => ({ ok: true }),
        makeOwnerOnlyDir: () => {
          throw new Error("icacls failed");
        },
      },
    });
    assert.throws(() => ST.ensureSafeStateDir(path.join(dir, "fresh2")), (e) => e.code === "INSECURE_PERMISSIONS");
  } finally {
    ST.configurePlatformForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("E5: POSIX path is unchanged: a group/world-readable state folder is refused", { skip: process.platform === "win32" }, () => {
  const dir = tmp();
  try {
    const loose = path.join(dir, "loose");
    fs.mkdirSync(loose);
    fs.chmodSync(loose, 0o755);
    assert.throws(() => ST.ensureSafeStateDir(loose), (e) => e.code === "INSECURE_PERMISSIONS");
    assert.equal(ST.modeIsOwnerOnly({ mode: 0o100600 }), true);
    assert.equal(ST.modeIsOwnerOnly({ mode: 0o100640 }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
