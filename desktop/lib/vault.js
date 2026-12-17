"use strict";
/*
 * The vault (piece 4, step 4.6; spec 6.1 to 6.6, interface I5): the install secret S, sealed by the system key store behind a small port, and everything
 * derived from it (derive.js): each swap's passphrase, the board's sealing keys, the invite secret's key.
 *
 *   createVault({ dataDir, keyStore, secretUi, fs?, randomBytes?, randomInt?, now? }) -> Vault
 *
 *   keyStore  I5 port { kind: "dpapi"|"keychain"|"fake", available(): boolean, seal(Buffer): Buffer, open(Buffer): Buffer }. One that is not available is
 *             never used: the vault goes to the passphrase fallback (6.6). Nothing is ever stored in clear.
 *   secretUi  I6 port { show, askGroups, askText, askFolder, say }: the only place a recovery code, a restore input, the fallback passphrase or the invite
 *             secret is shown or typed. Positions given to askGroups are 1-based group numbers (1 to 14).
 *
 * Files (I8), all inside <dataDir>/vault/ (mode 0600):
 *   install-secret.v1       S sealed by the key store (binary)            written with the exclusive flag at the first start
 *   install-secret.pw.v1    S sealed under scrypt(passphrase) (JSON)       the fallback when there is no usable key store
 *   key-check.json          {"v":1,"check":"<16 hex>"}                    tells one installation from another (derive.keyCheck)
 *   recovery.json           {"v":1,"confirmed_at":"<ISO time>"|null}      set only after the person typed groups of the code back
 *   board-invite.sealed     the board's invite secret (sealed.js, label "board-invite")
 *
 * S is opened from its file each time it is used and zero-filled right after; it is not kept in a variable of this module (the fallback keeps the scrypt key
 * of the session, not S). The vault has no function that returns S or the recovery code: the code goes to secretUi.show only.
 * Errors are VaultError with fixed texts that carry no secret.
 */

const crypto = require("crypto");
const nodeFs = require("fs");
const path = require("path");
const derive = require("./derive");
const sealed = require("./sealed");
const rc = require("./recoverycode");

const F_SECRET = "install-secret.v1";
const F_SECRET_PW = "install-secret.pw.v1";
const F_CHECK = "key-check.json";
const F_RECOVERY = "recovery.json";
const F_INVITE = "board-invite.sealed";
const F_MIGRATED = "passphrase.sealed";
const F_RUN_CHECK = "vault-check.json";
const SCRYPT = Object.freeze({ N: 131072, r: 8, p: 1 });
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
const MIN_PASSPHRASE = 12;
const PW_AAD = Buffer.from("no1d-swap install-secret.pw v1", "utf8");
const HEX16 = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const RUN_CHECK_SHAPE = (j) => !!j && j.v === 1 && Object.keys(j).length === 2 && typeof j.check === "string" && HEX16.test(j.check);
const KEY_CHECK_SHAPE = RUN_CHECK_SHAPE;

class VaultError extends Error {}

function scryptKey(passphrase, salt) {
  return new Promise((resolve, reject) => {
    const pwBuf = Buffer.from(String(passphrase).normalize("NFC"), "utf8");
    try {
      crypto.scrypt(pwBuf, salt, 32, { ...SCRYPT, maxmem: SCRYPT_MAXMEM }, (e, k) => {
        pwBuf.fill(0);
        if (e) reject(e);
        else resolve(k);
      });
    } catch (e) {
      pwBuf.fill(0);
      reject(e);
    }
  });
}

function sealPw(key, S, salt) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  c.setAAD(PW_AAD);
  const ct = Buffer.concat([c.update(S), c.final()]);
  return { v: 1, kdf: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("hex"), nonce: nonce.toString("hex"), ct: ct.toString("hex"), tag: c.getAuthTag().toString("hex") };
}

/** The pieces of a fallback file, checked; throws VaultError. The parameters must be exactly ours (no downgrade, no huge cost set by a file). */
function parsePw(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    throw new VaultError("the passphrase-sealed install secret is not readable");
  }
  const keys = ["v", "kdf", "N", "r", "p", "salt", "nonce", "ct", "tag"];
  if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).length !== keys.length || !keys.every((k) => Object.prototype.hasOwnProperty.call(o, k))) throw new VaultError("the passphrase-sealed install secret is not readable");
  if (o.v !== 1 || o.kdf !== "scrypt" || o.N !== SCRYPT.N || o.r !== SCRYPT.r || o.p !== SCRYPT.p) throw new VaultError("the passphrase-sealed install secret is of a kind this program does not know");
  if (!/^[0-9a-f]{32}$/.test(o.salt) || !/^[0-9a-f]{24}$/.test(o.nonce) || !/^[0-9a-f]{64}$/.test(o.ct) || !/^[0-9a-f]{32}$/.test(o.tag)) throw new VaultError("the passphrase-sealed install secret is not readable");
  return { salt: Buffer.from(o.salt, "hex"), nonce: Buffer.from(o.nonce, "hex"), ct: Buffer.from(o.ct, "hex"), tag: Buffer.from(o.tag, "hex") };
}

function openPw(key, parts) {
  const d = crypto.createDecipheriv("aes-256-gcm", key, parts.nonce, { authTagLength: 16 });
  d.setAAD(PW_AAD);
  d.setAuthTag(parts.tag);
  return Buffer.concat([d.update(parts.ct), d.final()]);
}

function createVault(deps) {
  const { dataDir, keyStore, secretUi } = deps;
  if (typeof dataDir !== "string" || !path.isAbsolute(dataDir)) throw new Error("the vault needs an absolute data folder");
  if (!secretUi) throw new Error("the vault needs a secret window");
  const fs = deps.fs || nodeFs;
  const now = deps.now || Date.now;
  const randomBytes = deps.randomBytes || crypto.randomBytes;
  const randomInt = deps.randomInt || crypto.randomInt;
  const dir = path.join(dataDir, "vault");
  const runsDir = path.join(dataDir, "runs");
  const solDir = path.join(dataDir, "sol");
  const btcDir = path.join(dataDir, "btc");
  const file = (n) => path.join(dir, n);

  const st = { mode: null, ready: false, why: "the vault is not open yet", confirmed: false, check: null, sessionKey: null, opening: null };

  // ---- small file helpers (every one fails closed with a fixed text)
  const exists = (p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch (e) {
      if (e && e.code === "ENOENT") return false;
      throw new VaultError("a vault file cannot be examined");
    }
  };
  const readSmall = (p, max = 4096) => {
    let s;
    try {
      s = fs.lstatSync(p);
    } catch {
      return null;
    }
    if ((typeof s.isSymbolicLink === "function" && s.isSymbolicLink()) || !s.isFile() || s.size > max) {
      throw new VaultError("a vault file is not a plain small file");
    }
    return fs.readFileSync(p);
  };
  const jsonFile = (p, shape) => {
    const b = readSmall(p);
    if (b === null) return null;
    try {
      const o = JSON.parse(b.toString("utf8"));
      return shape(o) ? o : undefined;
    } catch {
      return undefined; // present but not valid
    }
  };
  const writeJson = (p, o) => sealed.writeAtomic(p, Buffer.from(`${JSON.stringify(o)}\n`, "utf8"), fs);

  const ksUsable = () => {
    try {
      return !!keyStore && keyStore.available() === true;
    } catch {
      return false;
    }
  };

  // ---- S, opened per use
  function loadSecret() {
    if (!st.ready) throw new VaultError(st.why || "the vault is not open");
    try {
      if (st.mode === "keystore") {
        const raw = readSmall(file(F_SECRET), 65536);
        if (raw === null) throw new Error("missing");
        const got = keyStore.open(raw);
        let S;
        try {
          S = Buffer.from(got);
        } finally {
          if (Buffer.isBuffer(got)) got.fill(0);
        }
        if (S.length !== 32) {
          S.fill(0);
          throw new Error("length");
        }
        return S;
      }
      const rawPw = readSmall(file(F_SECRET_PW), 65536);
      if (rawPw === null) throw new Error("missing");
      const parts = parsePw(rawPw.toString("utf8"));
      const S = openPw(st.sessionKey, parts);
      if (S.length !== 32) {
        S.fill(0);
        throw new Error("length");
      }
      return S;
    } catch {
      throw new VaultError("the install secret could not be opened");
    }
  }
  function withSecret(fn) {
    const S = loadSecret();
    try {
      return fn(S);
    } finally {
      S.fill(0);
    }
  }

  // ---- the secret window, never allowed to break the vault
  async function ask(fnName, arg) {
    try {
      const f = secretUi[fnName];
      if (typeof f !== "function") return null;
      const v = await f.call(secretUi, arg);
      return v === undefined ? null : v;
    } catch {
      return null;
    }
  }
  /** `show` and `say` give no value: true when the window did it. */
  async function tell(fnName, arg) {
    try {
      const f = secretUi[fnName];
      if (typeof f !== "function") return false;
      await f.call(secretUi, arg);
      return true;
    } catch {
      return false;
    }
  }

  function writeRecovery(confirmedAt) {
    writeJson(file(F_RECOVERY), { v: 1, confirmed_at: confirmedAt });
  }
  /** The record, null when there is none, undefined when it is not valid (the caller treats that as "not confirmed" and writes it again). */
  function readRecovery() {
    return jsonFile(file(F_RECOVERY), (j) => j && j.v === 1 && Object.keys(j).length === 2 && (j.confirmed_at === null || (typeof j.confirmed_at === "string" && j.confirmed_at.length <= 40)));
  }

  // ---- an old secret file is never overwritten or deleted by a restore: it is renamed aside (install-secret.v1.<ms>.old), and put back when the new one fails
  function setAside(name) {
    const p = file(name);
    if (!exists(p)) return null;
    const a = `${p}.${now()}.old`;
    try {
      fs.renameSync(p, a);
    } catch {
      throw new VaultError("the old install secret could not be moved aside");
    }
    return { from: a, to: p };
  }
  function putBack(aside, newFile) {
    try {
      fs.unlinkSync(newFile);
    } catch {
      /* not there */
    }
    if (aside) {
      try {
        fs.renameSync(aside.from, aside.to);
      } catch {
        /* the .old file is still there */
      }
    }
  }

  // ---- storing a secret (first start and restore)
  async function askNewPassphrase() {
    for (let tries = 0; tries < 3; tries++) {
      const a = await ask("askText", { kind: "fallback-new" });
      if (a === null || typeof a !== "string") return null;
      if (a.length < MIN_PASSPHRASE) {
        await tell("say", { kind: "wrong-passphrase", reason: "short" });
        continue;
      }
      const b = await ask("askText", { kind: "fallback-new", again: true });
      if (b === null || typeof b !== "string") return null;
      if (a !== b) {
        await tell("say", { kind: "wrong-passphrase", reason: "mismatch" });
        continue;
      }
      return a;
    }
    return null;
  }

  /**
   * Seals S in the current mode and makes the session use it. `exclusive`: the first start (the file must not exist, the exclusive flag); else a restore
   * (replaced through a temporary file and a rename; the other mode's file, now useless, is removed). Throws VaultError.
   */
  async function storeSecret(S, exclusive) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (ksUsable()) {
      let blob;
      const copy = Buffer.from(S);
      try {
        blob = Buffer.from(keyStore.seal(copy));
      } catch {
        throw new VaultError("the key store refused to seal the install secret");
      } finally {
        copy.fill(0);
      }
      const aside = exclusive ? null : setAside(F_SECRET);
      try {
        if (exclusive) fs.writeFileSync(file(F_SECRET), blob, { flag: "wx", mode: 0o600 });
        else sealed.writeAtomic(file(F_SECRET), blob, fs);
      } catch (e) {
        // a file that was already there (EEXIST on the exclusive write) is not this call's: it is never deleted
        if (!(exclusive && e && e.code === "EEXIST")) putBack(aside, file(F_SECRET));
        throw new VaultError("the install secret could not be written");
      }
      // read back and open it once (6.2)
      let got = null;
      let back = null;
      try {
        const raw = readSmall(file(F_SECRET), 65536);
        if (raw === null) throw new Error("missing");
        got = keyStore.open(raw);
        back = Buffer.from(got);
        if (back.length !== 32 || !crypto.timingSafeEqual(back, S)) throw new Error("differs");
      } catch {
        putBack(aside, file(F_SECRET));
        throw new VaultError("the install secret did not read back from the key store");
      } finally {
        if (Buffer.isBuffer(got)) got.fill(0);
        if (back) back.fill(0);
      }
      if (!exclusive) {
        try {
          setAside(F_SECRET_PW); // the other mode's file is useless now, but it is kept aside, not deleted
        } catch {
          /* it stays where it is: the next start says "two install secrets" */
        }
      }
      if (st.sessionKey) st.sessionKey.fill(0);
      st.mode = "keystore";
      st.sessionKey = null;
      return;
    }
    // no usable key store: the passphrase fallback (6.6)
    const pass = await askNewPassphrase();
    if (pass === null) throw new VaultError("no passphrase was chosen: there is no usable key store, so a passphrase is needed");
    const salt = randomBytes(16);
    const key = await scryptKey(pass, salt);
    let body;
    try {
      body = Buffer.from(`${JSON.stringify(sealPw(key, S, salt))}\n`, "utf8");
    } catch {
      key.fill(0);
      throw new VaultError("the install secret could not be sealed");
    }
    let aside = null;
    try {
      aside = exclusive ? null : setAside(F_SECRET_PW); // a failed move throws here and leaves the old file where it is
    } catch (e) {
      key.fill(0);
      throw e instanceof VaultError ? e : new VaultError("the old install secret could not be moved aside");
    }
    try {
      if (exclusive) fs.writeFileSync(file(F_SECRET_PW), body, { flag: "wx", mode: 0o600 });
      else sealed.writeAtomic(file(F_SECRET_PW), body, fs);
    } catch (e) {
      key.fill(0);
      // a file that was already there (EEXIST on the exclusive write) is not this call's: it is never deleted
      if (!(exclusive && e && e.code === "EEXIST")) putBack(aside, file(F_SECRET_PW));
      throw new VaultError("the install secret could not be written");
    }
    let back = null;
    try {
      const rawPw = readSmall(file(F_SECRET_PW), 65536);
      if (rawPw === null) throw new Error("missing");
      back = openPw(key, parsePw(rawPw.toString("utf8")));
      if (back.length !== 32 || !crypto.timingSafeEqual(back, S)) throw new Error("differs");
    } catch {
      key.fill(0);
      putBack(aside, file(F_SECRET_PW));
      throw new VaultError("the install secret did not read back");
    } finally {
      if (back) back.fill(0);
    }
    if (!exclusive) {
      try {
        setAside(F_SECRET); // the key-store file is useless now (no usable key store), but it is kept aside, not deleted
      } catch {
        /* it stays where it is */
      }
    }
    if (st.sessionKey) st.sessionKey.fill(0);
    st.mode = "fallback";
    st.sessionKey = key;
  }

  function becomeReady(check) {
    st.ready = true;
    st.why = null;
    st.check = check;
  }

  // ---- the recovery code: show, then type back
  function codeGroups() {
    return withSecret((S) => rc.groupsOf(rc.encodeRaw(S)));
  }
  /** Shows the code and asks for three groups back; true when they matched and recovery.json was written. */
  async function showAndConfirm() {
    const groups = codeGroups();
    if (!(await tell("show", { kind: "recovery-code", groups }))) return false; // the person never saw the code
    let positions = rc.pickPositions(randomInt);
    let wrong = 0;
    for (;;) {
      const typed = await ask("askGroups", { positions });
      if (typed === null) return false;
      const ok = Array.isArray(typed) && typed.length === positions.length && typed.every((t, i) => rc.normaliseGroup(t) === groups[positions[i] - 1]);
      if (ok) {
        writeRecovery(new Date(now()).toISOString());
        st.confirmed = true;
        return true;
      }
      await tell("say", { kind: "wrong-code" });
      wrong++;
      if (wrong >= 3) {
        await tell("show", { kind: "recovery-code", groups });
        positions = rc.pickPositions(randomInt);
        wrong = 0;
      }
    }
  }

  function states() {
    return { state: st.ready ? (st.confirmed ? "ready" : "needs_confirm") : "locked" };
  }

  // ---- open()
  async function doOpen() {
    try {
      return await doOpenInner();
    } catch (e) {
      st.ready = false;
      st.why = e instanceof VaultError ? e.message : "the vault could not be opened";
      return states();
    }
  }
  async function doOpenInner() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const hasKs = exists(file(F_SECRET));
    const hasPw = exists(file(F_SECRET_PW));
    const lock = (why) => {
      st.ready = false;
      st.why = why;
      return states();
    };
    if (hasKs && hasPw) return lock("the vault holds two install secrets: remove the stale one or restore with the recovery code");
    if (hasKs) {
      if (!ksUsable()) return lock("the key store is not available, and the install secret is sealed by it");
      st.mode = "keystore";
      st.ready = true; // so that loadSecret may run; undone on failure
      let check;
      try {
        check = withSecret((S) => derive.keyCheck(S));
      } catch {
        st.ready = false;
        return lock("the key store cannot open the install secret: restore it with the recovery code");
      }
      try {
        return await afterOpen(check);
      } catch (e) {
        st.ready = false;
        return lock(e instanceof VaultError ? e.message : "the vault could not be read");
      }
    }
    if (hasPw) {
      for (let i = 0; i < 3; i++) {
        const pass = await ask("askText", { kind: "fallback" });
        if (pass === null || typeof pass !== "string") return lock("no passphrase was given");
        let parts;
        try {
          const rawPw = readSmall(file(F_SECRET_PW), 65536);
          if (rawPw === null) throw new Error("missing");
          parts = parsePw(rawPw.toString("utf8"));
        } catch {
          return lock("the passphrase-sealed install secret is not readable");
        }
        const key = await scryptKey(pass, parts.salt);
        let S = null;
        let check;
        try {
          S = openPw(key, parts);
          if (S.length !== 32) throw new Error("length");
          check = derive.keyCheck(S);
        } catch {
          key.fill(0);
          await tell("say", { kind: "wrong-passphrase" });
          continue;
        } finally {
          if (S) S.fill(0);
        }
        if (st.sessionKey) st.sessionKey.fill(0);
        st.mode = "fallback";
        st.sessionKey = key;
        st.ready = true;
        try {
          return await afterOpen(check);
        } catch (e) {
          st.ready = false;
          if (st.sessionKey) {
            st.sessionKey.fill(0);
            st.sessionKey = null;
          }
          st.mode = null;
          return lock(e instanceof VaultError ? e.message : "the vault could not be read");
        }
      }
      return lock("the passphrase was wrong three times");
    }
    // run folders of an installation whose secret is missing (the vault folder was lost, or the folders were copied in before the first start on a new machine):
    // no new secret is made, because swaps under a new one would make these folders unrestorable. The person restores with the recovery code.
    if (runChecks().size > 0) return lock("this computer has run folders of an installation whose secret is missing: restore with your recovery code");
    // the first start: make S, seal it, write the check and the recovery record, show the code
    const S = Buffer.from(randomBytes(32));
    try {
      await storeSecret(S, true);
      const check = derive.keyCheck(S);
      st.ready = true;
      writeJson(file(F_CHECK), { v: 1, check });
      writeRecovery(null);
      st.check = check;
      st.confirmed = false;
      st.why = null;
    } catch (e) {
      st.ready = false;
      return lock(e instanceof VaultError ? e.message : "the vault could not be made");
    } finally {
      S.fill(0);
    }
    await showAndConfirm();
    return states();
  }

  /** After S opened: the check file and the recovery record are read (or repaired when missing); a check that disagrees locks the vault. */
  async function afterOpen(check) {
    const kc = jsonFile(file(F_CHECK), (j) => j && j.v === 1 && Object.keys(j).length === 2 && typeof j.check === "string" && HEX16.test(j.check));
    if (kc && kc.check !== check) throw new VaultError("the vault's key-check.json is not the one of its install secret: restore with the recovery code");
    if (!kc) writeJson(file(F_CHECK), { v: 1, check }); // missing or damaged: made again from the secret the key store authenticated
    let rec = readRecovery();
    if (!rec) {
      writeRecovery(null); // missing or damaged: not confirmed, to be done again
      rec = { confirmed_at: null };
    }
    becomeReady(check);
    st.confirmed = rec.confirmed_at !== null;
    return states();
  }

  // ---- restore from a recovery code
  function runChecks() {
    const out = new Set();
    // the run folders, the ended ones (runs/.ended/*) and the half-made imports (runs/.importing/*): the key check of every one protects its secret
    for (const base of [runsDir, path.join(runsDir, ".ended"), path.join(runsDir, ".importing")]) {
      let names;
      try {
        names = fs.readdirSync(base);
      } catch {
        continue;
      }
      for (const n of names) {
        try {
          const d = path.join(base, n);
          if (!fs.lstatSync(d).isDirectory()) continue;
          const o = jsonFile(path.join(d, F_RUN_CHECK), RUN_CHECK_SHAPE);
          if (o) out.add(o.check);
        } catch {
          /* an unreadable folder is skipped */
        }
      }
    }
    // Solana swaps share `<dataDir>/sol/vault-check.json`: protect its install secret too.
    try {
      const stSol = fs.lstatSync(solDir);
      if (!stSol.isSymbolicLink() && stSol.isDirectory()) {
        const o = jsonFile(path.join(solDir, F_RUN_CHECK), RUN_CHECK_SHAPE);
        if (o) out.add(o.check);
      }
    } catch {
      /* missing or unreadable sol folder is skipped */
    }
    // Bitcoin swaps share `<dataDir>/btc/vault-check.json`: protect its install secret too.
    try {
      const stBtc = fs.lstatSync(btcDir);
      if (!stBtc.isSymbolicLink() && stBtc.isDirectory()) {
        const o = jsonFile(path.join(btcDir, F_RUN_CHECK), RUN_CHECK_SHAPE);
        if (o) out.add(o.check);
      }
    } catch {
      /* missing or unreadable btc folder is skipped */
    }
    return out;
  }

  /** The key check written beside the sealed secret, or null when there is none or it is not valid. */
  function diskCheck() {
    try {
      const o = jsonFile(file(F_CHECK), KEY_CHECK_SHAPE);
      return o ? o.check : null;
    } catch {
      return null;
    }
  }
  function secretFileExists() {
    try {
      return exists(file(F_SECRET)) || exists(file(F_SECRET_PW));
    } catch {
      return true; // cannot tell: assume there is one
    }
  }

  /** Shared adoption routine: stores S, writes key-check.json and recovery.json, and marks the vault ready and confirmed. */
  async function adoptSecret(S) {
    const check = derive.keyCheck(S);
    await storeSecret(S, false);
    writeJson(file(F_CHECK), { v: 1, check });
    writeRecovery(new Date(now()).toISOString()); // the whole code was typed: it is confirmed
    becomeReady(check);
    st.confirmed = true;
    return check;
  }

  /** Shared adoption eligibility check: refuses when this install holds run folders of another secret. */
  function canAdoptCheck(check) {
    const refs = runChecks();
    const cur = st.ready ? st.check : diskCheck();
    if (st.ready && cur === check) return { ok: true, same: true, why: null };
    if (cur && cur !== check && refs.has(cur)) {
      return { ok: false, same: false, why: "this installation already has swaps under its own secret: it cannot be replaced" };
    }
    if (!cur && secretFileExists() && refs.size > 1) {
      return { ok: false, same: false, why: "the vault's key check is missing and run folders of more than one installation are here: it cannot be told which secret is in use" };
    }
    if (refs.size > 0 && !refs.has(check)) {
      return { ok: false, same: false, why: "this code is not the one of these run folders" };
    }
    return { ok: true, same: false, why: null };
  }

  async function restore() {
    const text = await ask("askText", { kind: "restore" });
    if (text === null || typeof text !== "string") return { ok: false, why: "cancelled" };
    let S;
    try {
      S = rc.decode(text.replace(/[\r\n\t]+/g, " ")); // a pasted code may carry line ends; the reading rules themselves know only spaces and hyphens
    } catch {
      await tell("say", { kind: "wrong-code" });
      return { ok: false, why: "the code is not right" };
    }
    try {
      const check = derive.keyCheck(S);
      const elig = canAdoptCheck(check);
      if (elig.same) {
        if (!st.confirmed) {
          writeRecovery(new Date(now()).toISOString()); // the whole code was typed
          st.confirmed = true;
        }
        return { ok: true, why: null }; // the same installation: nothing else to do
      }
      if (!elig.ok) {
        await tell("say", { kind: "other-install" });
        return { ok: false, why: elig.why };
      }
      try {
        await adoptSecret(S);
      } catch (e) {
        return { ok: false, why: e instanceof VaultError ? e.message : "the secret could not be stored" };
      }
      return { ok: true, why: null };
    } finally {
      S.fill(0);
    }
  }

  // ---- reading a run folder's vault check
  function runCheckOf(runDir) {
    const o = jsonFile(path.join(runDir, F_RUN_CHECK), RUN_CHECK_SHAPE);
    if (o === null) throw new VaultError("this run folder has no vault-check.json: it was not made by this program (import it)");
    if (o === undefined) throw new VaultError("this run folder's vault-check.json is damaged");
    return o.check;
  }

  const vault = {
    async open() {
      if (!st.opening) st.opening = doOpen(); // the work is done once; a later call answers with the state as it is now
      await st.opening;
      return states();
    },
    /** The state now, as open() answers it: "ready", "needs_confirm" or "locked" (it changes after a restore or a confirmation). */
    state() {
      return states();
    },
    ready() {
      return st.ready ? { ok: true, why: null } : { ok: false, why: st.why };
    },
    recoveryConfirmed() {
      return st.ready && st.confirmed;
    },
    newSwapAllowed() {
      if (!st.ready) return { ok: false, why: st.why || "the vault is not open" };
      if (!st.confirmed) return { ok: false, why: "write down your recovery code and type part of it back first" };
      return { ok: true, why: null };
    },
    /** "keystore", "fallback" or null. The fallback cannot restart by itself: the swap page says so. */
    mode() {
      return st.mode;
    },
    keyCheck() {
      if (!st.ready || !st.check) throw new VaultError(st.why || "the vault is not open");
      return st.check;
    },
    passphraseFor(runDir, runId) {
      if (!st.ready) throw new VaultError(st.why || "the vault is not open");
      if (!derive.isRunId(runId)) throw new VaultError("the run id is not valid");
      if (typeof runDir !== "string" || !runDir) throw new VaultError("no run folder");
      if (runCheckOf(runDir) !== st.check) throw new VaultError("this run folder was made by another installation: restore its recovery code");
      const sp = path.join(runDir, F_MIGRATED);
      if (!exists(sp)) return withSecret((S) => derive.passphrase(S, runId));
      return withSecret((S) => {
        const key = derive.migratedKey(S, runId);
        let plain = null;
        try {
          plain = sealed.readSealedFile(sp, { key, label: "migrated-passphrase", runId }, fs);
          return plain.toString("utf8");
        } catch {
          throw new VaultError("passphrase.sealed cannot be opened with this installation's secret");
        } finally {
          key.fill(0);
          if (plain) plain.fill(0);
        }
      });
    },
    /** Seals an old passphrase (a string) into `<runDir>/passphrase.sealed` for the import (migrate.js). Returns nothing. */
    writeMigratedPassphrase(runDir, runId, passphrase) {
      if (!st.ready) throw new VaultError(st.why || "the vault is not open");
      if (!derive.isRunId(runId)) throw new VaultError("the run id is not valid");
      if (typeof passphrase !== "string" || !passphrase) throw new VaultError("no passphrase to seal");
      withSecret((S) => {
        const key = derive.migratedKey(S, runId);
        const plain = Buffer.from(passphrase, "utf8");
        try {
          sealed.writeSealedFile(path.join(runDir, F_MIGRATED), { key, label: "migrated-passphrase", runId, plain }, fs);
        } finally {
          key.fill(0);
          plain.fill(0);
        }
      });
    },
    boardSealer(runId) {
      if (!derive.isRunId(runId)) throw new VaultError("the run id is not valid");
      return {
        seal(plain, fileName) {
          return withSecret((S) => {
            const key = derive.boardKey(S, runId);
            try {
              return Buffer.from(sealed.sealToText({ key, label: "board", runId, fileName, plain }), "utf8");
            } finally {
              key.fill(0);
            }
          });
        },
        open(blob, fileName) {
          return withSecret((S) => {
            const key = derive.boardKey(S, runId);
            try {
              return sealed.open({ key, label: "board", runId, fileName, envelope: blob });
            } finally {
              key.fill(0);
            }
          });
        },
      };
    },
    /**
     * The sealer of the history of payout addresses (label "payout-history", run id "install", key K(S, "payout-history", "install")). Same shape as
     * boardSealer: seal(plain, fileName) gives the file's text as a Buffer, open(blob, fileName) gives the plain Buffer. A locked vault throws VaultError
     * from either call; a file that does not open throws SealedError. The caller (program.js) tells the two apart.
     */
    historySealer() {
      return {
        seal(plain, fileName) {
          return withSecret((S) => {
            const key = derive.historyKey(S);
            try {
              return Buffer.from(sealed.sealToText({ key, label: "payout-history", runId: "install", fileName, plain }), "utf8");
            } finally {
              key.fill(0);
            }
          });
        },
        open(blob, fileName) {
          return withSecret((S) => {
            const key = derive.historyKey(S);
            try {
              return sealed.open({ key, label: "payout-history", runId: "install", fileName, envelope: blob });
            } finally {
              key.fill(0);
            }
          });
        },
      };
    },
    /**
     * The in-app liquidity provider's keys (v0.8.0): derive.makerSecrets(S) = { eth, sol, btc, nostr, vaultPass }, five fresh 32-byte buffers that
     * the caller (desktop/lib/makercontrol.js) pipes to the maker-host child on its stdin and zero-fills. S itself is zeroed here as always.
     * Throws VaultError when the vault is locked.
     */
    makerSecrets() {
      return withSecret((S) => derive.makerSecrets(S));
    },
    /**
     * Sealer for a per-swap backup file (label "swap-backup", run id R, fixed AAD fileName "swap-backup" so a renamed copy still opens).
     * Throws VaultError when the vault is locked; open() throws SealedError on tag/shape failure.
     */
    backupSealer(runId) {
      if (!derive.isRunId(runId)) throw new VaultError("the run id is not valid");
      return {
        seal(plain) {
          return withSecret((S) => {
            const key = derive.backupKey(S, runId);
            try {
              return sealed.sealToText({ key, label: "swap-backup", runId, fileName: "swap-backup", plain });
            } finally {
              key.fill(0);
            }
          });
        },
        open(envelopeText) {
          return withSecret((S) => {
            const key = derive.backupKey(S, runId);
            try {
              return sealed.open({ key, label: "swap-backup", runId, fileName: "swap-backup", envelope: envelopeText });
            } finally {
              key.fill(0);
            }
          });
        },
      };
    },
    /**
     * Opens a sealed swap backup envelope.
     * Tries the current install secret first (no prompt when it matches). Otherwise prompts the secret window for the recovery code,
     * verifies the GCM tag before touching the vault, optionally runs `validatePlain(plain)` before adoption, asks confirmation
     * (`backup-adopt`), and adopts via the shared `adoptSecret(S)` routine (or defers adoption via `pendingAdopt` when `opts.deferAdopt === true`).
     * Returns `{ plain: Buffer, adopted: boolean }` (or `{ ok: true, plain: Buffer, adopted: false, pendingAdopt }` when `deferAdopt: true`).
     * Throws VaultError with `code` on refusal.
     */
    async openBackup(envelopeText, runId, opts = {}) {
      const deferAdopt = !!(opts && opts.deferAdopt === true);
      const fail = (msg, code) => {
        const e = new VaultError(msg);
        e.code = code;
        throw e;
      };
      if (!derive.isRunId(runId)) fail("the run id is not valid", "invalid");
      if (typeof envelopeText !== "string" && (!envelopeText || typeof envelopeText !== "object")) {
        fail("This file is damaged. Try another copy.", "damaged");
      }
      if (opts.requireOpen && !st.ready) fail(st.why || "the vault is not open", "locked");

      // 1. Try current install secret when the vault is open (same install: no code asked)
      if (st.ready) {
        let samePlain = null;
        try {
          samePlain = withSecret((S) => {
            const key = derive.backupKey(S, runId);
            try {
              return sealed.open({ key, label: "swap-backup", runId, fileName: "swap-backup", envelope: envelopeText });
            } finally {
              key.fill(0);
            }
          });
        } catch (e) {
          if (!(e instanceof sealed.SealedError)) throw e;
          samePlain = null;
        }
        if (samePlain !== null) {
          if (typeof opts.validatePlain === "function") {
            try {
              await opts.validatePlain(samePlain);
            } catch (e) {
              samePlain.fill(0);
              throw e;
            }
          }
          if (deferAdopt) return { ok: true, plain: samePlain, adopted: false, pendingAdopt: null };
          return { plain: samePlain, adopted: false };
        }
      }

      // 2. Other install (or locked vault recovering its own code): ask the secret window
      const text = await ask("askText", { kind: "backup-code" });
      if (text === null || typeof text !== "string") fail("cancelled", "cancelled");
      let S = null;
      let keepS = false;
      let plain = null;
      let returnedPlain = false;
      try {
        try {
          S = rc.decode(text.replace(/[\r\n\t]+/g, " "));
        } catch {
          await tell("say", { kind: "backup-wrong-code" });
          fail("This code does not open this backup. Check each group and try again.", "wrong-code");
        }
        const key = derive.backupKey(S, runId);
        try {
          plain = sealed.open({ key, label: "swap-backup", runId, fileName: "swap-backup", envelope: envelopeText });
        } catch {
          await tell("say", { kind: "backup-wrong-code" });
          fail("This code does not open this backup. Check each group and try again.", "wrong-code");
        } finally {
          key.fill(0);
        }

        // Validate decrypted payload (offline checks) BEFORE touching the vault
        if (typeof opts.validatePlain === "function") await opts.validatePlain(plain);

        // Reuse vault.restore's adoption eligibility check
        const check = derive.keyCheck(S);
        const elig = canAdoptCheck(check);
        if (elig.same) {
          if (!st.confirmed) {
            writeRecovery(new Date(now()).toISOString());
            st.confirmed = true;
          }
          returnedPlain = true;
          if (deferAdopt) return { ok: true, plain, adopted: false, pendingAdopt: null };
          return { plain, adopted: false };
        }
        if (!elig.ok) {
          await tell("say", { kind: "backup-other-install" });
          fail("This computer already has swaps under another recovery code (finished ones count too), so it cannot switch codes. Restore in a fresh user account on this computer, on another computer, or with the recovery tool.", "other-install");
        }

        // Confirm code switch in the secret window before adopting
        if (typeof secretUi.askConfirm === "function") {
          const ok = await ask("askConfirm", { kind: "backup-adopt" });
          if (ok !== true) fail("cancelled", "cancelled");
        }

        if (deferAdopt) {
          let held = S;
          let state = "pending"; // "pending" | "committed" | "discarded"
          const pendingAdopt = {
            keyCheck() {
              if (state !== "pending" || !held) throw new VaultError("pending adoption is no longer active");
              return derive.keyCheck(held);
            },
            passphraseFor(a, b) {
              if (state !== "pending" || !held) throw new VaultError("pending adoption is no longer active");
              let rId = a;
              let runDir = b;
              if (!derive.isRunId(rId) && derive.isRunId(b)) {
                runDir = a;
                rId = b;
              }
              if (!derive.isRunId(rId)) throw new VaultError("the run id is not valid");
              if (typeof runDir === "string" && runDir) {
                const sp = path.join(runDir, F_MIGRATED);
                if (exists(sp)) {
                  const mkey = derive.migratedKey(held, rId);
                  let mplain = null;
                  try {
                    mplain = sealed.readSealedFile(sp, { key: mkey, label: "migrated-passphrase", runId: rId }, fs);
                    return mplain.toString("utf8");
                  } catch {
                    throw new VaultError("passphrase.sealed cannot be opened with this installation's secret");
                  } finally {
                    mkey.fill(0);
                    if (mplain) mplain.fill(0);
                  }
                }
              }
              return derive.passphrase(held, rId);
            },
            async commit() {
              if (state !== "pending" || !held) throw new VaultError("pending adoption is no longer active");
              const secretBuf = held;
              held = null;
              state = "committed";
              try {
                const recheck = canAdoptCheck(derive.keyCheck(secretBuf));
                if (!recheck.ok) {
                  await tell("say", { kind: "backup-other-install" });
                  fail("This computer already has swaps under another recovery code (finished ones count too), so it cannot switch codes. Restore in a fresh user account on this computer, on another computer, or with the recovery tool.", "other-install");
                }
                if (!recheck.same) {
                  await adoptSecret(secretBuf);
                } else if (!st.confirmed) {
                  writeRecovery(new Date(now()).toISOString());
                  st.confirmed = true;
                }
              } catch (e) {
                if (e instanceof VaultError && e.code) throw e;
                fail(e instanceof VaultError ? e.message : "the secret could not be stored", "store-failed");
              } finally {
                secretBuf.fill(0);
              }
            },
            discard() {
              if (held) {
                held.fill(0);
                held = null;
              }
              if (state === "pending") state = "discarded";
            },
          };
          keepS = true;
          returnedPlain = true;
          return { ok: true, plain, adopted: false, pendingAdopt };
        }

        // Adopt through the shared adoptSecret(S) routine
        try {
          await adoptSecret(S);
        } catch (e) {
          fail(e instanceof VaultError ? e.message : "the secret could not be stored", "store-failed");
        }
        returnedPlain = true;
        return { plain, adopted: true };
      } finally {
        if (S && !keepS) S.fill(0);
        if (plain && !returnedPlain) plain.fill(0);
      }
    },
    inviteSecret() {
      if (!st.ready) throw new VaultError(st.why || "the vault is not open");
      const p = file(F_INVITE);
      if (!exists(p)) return null;
      return withSecret((S) => {
        const key = derive.inviteKey(S);
        let plain = null;
        try {
          plain = sealed.readSealedFile(p, { key, label: "board-invite", runId: "install" }, fs);
          const t = plain.toString("utf8");
          if (!HEX64.test(t)) throw new Error("shape");
          return t;
        } catch {
          throw new VaultError("the invite secret cannot be opened with this installation's secret");
        } finally {
          key.fill(0);
          if (plain) plain.fill(0);
        }
      });
    },
    async setInviteSecret() {
      if (!st.ready) throw new VaultError(st.why || "the vault is not open");
      const text = await ask("askText", { kind: "invite" });
      if (text === null || typeof text !== "string") return;
      const v = text.trim().toLowerCase();
      if (!HEX64.test(v)) {
        await tell("say", { kind: "wrong-code" });
        return;
      }
      withSecret((S) => {
        const key = derive.inviteKey(S);
        const plain = Buffer.from(v, "utf8");
        try {
          sealed.writeSealedFile(file(F_INVITE), { key, label: "board-invite", runId: "install", plain }, fs);
        } finally {
          key.fill(0);
          plain.fill(0);
        }
      });
    },
    async showRecoveryCode() {
      if (!st.ready) throw new VaultError(st.why || "the vault is not open");
      if (st.confirmed) {
        await tell("show", { kind: "recovery-code", groups: codeGroups() });
        return;
      }
      await showAndConfirm();
    },
    restore,
  };
  return vault;
}

module.exports = { createVault, VaultError, SCRYPT };
