"use strict";
// T-B3 + S2 + S3: safety digest stability, phase & record triggers, 1-minute throttle bypassed on new record (S2),
// async single-flight non-blocking refresh (S3), cannot_write and not_needed states.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const BS = require("../lib/backupset");
const { createBackupManager } = require("../lib/backupmgr");

const RUN_ID = "0123456789abcdef0123456789abcdef";
const HASHLOCK = "a".repeat(64);
const cleanup = [];
test.after(() => cleanup.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function makeSwap(phase = "created", historyLen = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-bstat-"));
  cleanup.push(dir);
  fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ run_id: RUN_ID, role: "alice", profile: "sepolia", chain_id: 11155111 }) + "\n");
  const writeSwap = (p, hLen) => {
    fs.writeFileSync(
      path.join(dir, "alice.swap.json"),
      JSON.stringify({
        role: "alice",
        phase: { phase: p },
        public: { hashlock: "0x" + HASHLOCK, params: { profile: "sepolia", eth: { chain_id: 11155111 } } },
        history: Array.from({ length: hLen }, (_, i) => ({ event: `e${i}` })),
      }) + "\n",
    );
  };
  writeSwap(phase, historyLen);
  return {
    swap: { id: RUN_ID, dir, runner: {}, readOnly: false, board: null, settingsSource: { role: () => "alice" } },
    writeSwap,
  };
}

test("T-B3: digest stays equal on a plain tick rewrite and changes on phase change or new record", () => {
  const { swap, writeSwap } = makeSwap("created", 1);
  const d1 = BS.computeSafetyDigest(swap.dir, "alice");
  // Rewrite swap file with identical phase/history/intent (e.g. a plain tick touching whitespace)
  writeSwap("created", 1);
  const d2 = BS.computeSafetyDigest(swap.dir, "alice");
  assert.equal(d1.digest, d2.digest, "plain tick must not change safety digest");

  // Phase change changes digest
  writeSwap("funded", 2);
  const d3 = BS.computeSafetyDigest(swap.dir, "alice");
  assert.notEqual(d3.digest, d1.digest);

  // New record file changes both digest and recordHash
  fs.writeFileSync(path.join(swap.dir, "alice.swap.json.reveal-sent"), '{"tx":"0x1"}\n');
  const d4 = BS.computeSafetyDigest(swap.dir, "alice");
  assert.notEqual(d4.digest, d3.digest);
  assert.notEqual(d4.recordHash, d3.recordHash);
});

test("S2 + S3: refresh throttles to 1 minute, bypasses immediately on new record file, is async & single-flight, and marks cannot_write on failure", async () => {
  const { swap, writeSwap } = makeSwap("created", 1);
  let clock = 1_700_000_000_000;
  let writes = 0;
  let writeResult = "saved";
  let releaseSlowWrite = null;

  const program = {
    version: "0.2.0",
    vaultReady: () => ({ ok: true }),
    sealBackup: (_id, p) => Buffer.from(JSON.stringify(p)),
    saveBackup: async () => ({ status: "saved", target: "/fake/usb/backup.no1dbackup" }),
    writeBackupTarget: async () => {
      writes++;
      if (releaseSlowWrite === "HOLD") {
        await new Promise((r) => { releaseSlowWrite = r; });
      }
      return writeResult;
    },
  };

  const mgr = createBackupManager({ program, now: () => clock, refreshMinMs: 60_000 });
  const saved = await mgr.save(swap, { keepUpdated: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.backup.state, "up_to_date");

  // Phase changes at t+10s -> first refresh runs (never refreshed before)
  clock += 10_000;
  writeSwap("funded", 2);
  await mgr.maybeRefresh(swap);
  assert.equal(writes, 1);
  assert.equal(mgr.statusOf(swap).state, "up_to_date");

  // Phase changes again 5s later (no new record) -> throttled (< 60s)
  clock += 5_000;
  writeSwap("funding_final", 3);
  assert.equal(mgr.maybeRefresh(swap), null, "throttled within 60 s");
  assert.equal(writes, 1);

  // S2: A record file (.reveal-sent) appears 1s later -> bypasses 60 s throttle IMMEDIATELY!
  clock += 1_000;
  fs.writeFileSync(path.join(swap.dir, "alice.swap.json.reveal-sent"), '{"tx":"0xaa"}\n');
  await mgr.maybeRefresh(swap);
  assert.equal(writes, 2, "record file appearance must bypass 1-minute throttle");

  // S3: Single-flight while an async write is slow — second call returns null without blocking
  clock += 70_000;
  writeSwap("revealed", 4);
  releaseSlowWrite = "HOLD";
  const slowP = mgr.maybeRefresh(swap);
  assert.equal(mgr.isRefreshing(swap.id), true);
  assert.equal(mgr.maybeRefresh(swap), null, "single-flight must skip while write in progress");
  releaseSlowWrite();
  await slowP;
  assert.equal(mgr.isRefreshing(swap.id), false);
  assert.equal(writes, 3);

  // Missing USB stick -> cannot_write, never throws
  clock += 70_000;
  writeSwap("done", 5);
  writeResult = "cannot_write";
  await mgr.maybeRefresh(swap);
  assert.equal(mgr.statusOf(swap).state, "cannot_write");

  // Ended + swept -> not_needed
  assert.equal(mgr.statusOf(swap, { endedAndSwept: true }).state, "not_needed");
});

test("F-07: 0-conf NOID sweep submission keeps backups active until confirmed final", async () => {
  const { swap, writeSwap } = makeSwap("done", 2);
  let writes = 0;
  let clock = 1_700_000_000_000;
  const program = {
    version: "0.2.1",
    vaultReady: () => ({ ok: true }),
    sealBackup: (_id, p) => Buffer.from(JSON.stringify(p)),
    saveBackup: async () => ({ status: "saved", target: "/fake/usb/backup.no1dbackup" }),
    writeBackupTarget: async () => {
      writes++;
      return "saved";
    },
  };
  const mgr = createBackupManager({ program, now: () => clock, refreshMinMs: 60_000 });
  await mgr.save(swap, { keepUpdated: true });

  // 0-conf submission marker: status submitted (NOT confirmed)
  fs.writeFileSync(path.join(swap.dir, "wallet-swept-noid.marker"), "2026-11-28T00:00:00Z\ntxid " + "ab".repeat(32) + "\nstatus submitted\n");
  assert.equal(BS.isNoidSweepConfirmed(swap.dir), false);
  assert.equal(BS.hasUnconfirmedNoidSweep(swap.dir), true);
  // Even if caller passes endedAndSwept: true, unconfirmed NOID sweep keeps backup state != not_needed and allows refresh
  assert.notEqual(mgr.statusOf(swap, { endedAndSwept: true }).state, "not_needed");
  clock += 70_000;
  writeSwap("done", 3);
  const res = await mgr.maybeRefresh(swap, { endedAndSwept: true });
  assert.equal(res, "saved");
  assert.equal(writes, 1);

  // Confirmed sweep marker: now final -> not_needed and refresh skips
  fs.writeFileSync(path.join(swap.dir, "wallet-swept-noid-confirmed.marker"), "2026-11-28T00:05:00Z\ntxid " + "ab".repeat(32) + "\n");
  assert.equal(BS.isNoidSweepConfirmed(swap.dir), true);
  assert.equal(BS.hasUnconfirmedNoidSweep(swap.dir), false);
  assert.equal(mgr.statusOf(swap, { endedAndSwept: true }).state, "not_needed");
  clock += 70_000;
  writeSwap("done", 4);
  assert.equal(mgr.maybeRefresh(swap, { endedAndSwept: true }), null);
});

test("F-35: per-swap generation counter prevents in-flight refresh/update from overwriting concurrent save(), and distinguishes refused vs cannot_write", async () => {
  const { swap, writeSwap } = makeSwap("created", 1);
  let clock = 1_700_000_000_000;
  let releaseTarget = null;
  let nextWriteResult = "saved";
  let saveTarget = "/fake/usb/old.no1dbackup";

  const program = {
    version: "0.2.1",
    vaultReady: () => ({ ok: true }),
    sealBackup: (_id, p) => Buffer.from(JSON.stringify(p)),
    saveBackup: async () => ({ status: "saved", target: saveTarget }),
    writeBackupTarget: async () => {
      if (releaseTarget === "HOLD") {
        await new Promise((r) => {
          releaseTarget = r;
        });
      }
      return nextWriteResult;
    },
  };
  const mgr = createBackupManager({ program, now: () => clock, refreshMinMs: 60_000 });
  await mgr.save(swap, { keepUpdated: true });
  assert.equal(BS.readBackupState(swap.dir).target, "/fake/usb/old.no1dbackup");

  // Start a slow background refresh against the old target
  clock += 70_000;
  writeSwap("funded", 2);
  releaseTarget = "HOLD";
  const inflightRefresh = mgr.maybeRefresh(swap);
  assert.ok(inflightRefresh);

  // While refresh is in flight, user runs save() to a NEW target
  saveTarget = "/fake/usb/new.no1dbackup";
  const savedNew = await mgr.save(swap, { keepUpdated: false });
  assert.equal(savedNew.status, 200);
  assert.equal(BS.readBackupState(swap.dir).target, "/fake/usb/new.no1dbackup");
  assert.equal(BS.readBackupState(swap.dir).keep_updated, false);

  // Now the old in-flight refresh finishes (even with failure!) -> MUST NOT overwrite new backup-state.json
  nextWriteResult = "cannot_write";
  releaseTarget();
  const refreshOutcome = await inflightRefresh;
  assert.equal(refreshOutcome, "stale");
  const after = BS.readBackupState(swap.dir);
  assert.equal(after.target, "/fake/usb/new.no1dbackup", "newer save target preserved");
  assert.equal(after.keep_updated, false, "newer keep_updated preserved");
  assert.equal(after.last_error, null, "stale refresh error did not overwrite newer save");

  // Distinguish refused vs cannot_write in update() and maybeRefresh()
  releaseTarget = null;
  nextWriteResult = "refused";
  const updRefused = await mgr.update(swap);
  assert.equal(updRefused.status, 409);
  assert.match(updRefused.body.error, /outside No1d Swap's data folder/);
  assert.equal(BS.readBackupState(swap.dir).last_error, "refused");

  nextWriteResult = "cannot_write";
  const updCant = await mgr.update(swap);
  assert.equal(updCant.status, 409);
  assert.match(updCant.body.error, /USB stick/);
  assert.equal(BS.readBackupState(swap.dir).last_error, "cannot_write");
});
