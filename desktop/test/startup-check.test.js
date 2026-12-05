"use strict";
// The judgments of the hosted start-up test (step 4.8, build spec 8.5): the --self-test line, and live.js under two runtimes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const C = require("../scripts/startup-check.js");

const REPO = path.join(__dirname, "..", "..");
const LIVE_JS = path.join(REPO, "eth", "scripts", "live.js");
const SOL_LIVE_JS = path.join(REPO, "sol", "scripts", "live.js");
const BTC_LIVE_JS = path.join(REPO, "btc", "scripts", "live.js");
const GOOD = { selftest: "ok", node: "not_running", page: "loaded", prefs: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, devTools: false }, no_token: 401, page_script: true, page_post: 403, secret_page: true, ed25519: true };
const line = (o) => JSON.stringify(o);

test("a good self-test line passes, among other output and with a CRLF ending", () => {
  const r = C.parseSelfTest(`Some chromium noise\n${line(GOOD)}\r\ntrailing\n`, 0);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.data.page, "loaded");
});

test("each failing field of the line is named", () => {
  const cases = [
    [{ selftest: "fail" }, /selftest is "fail"/],
    [{ selftest: "failed", why: "the window preferences are not the expected ones" }, /the program says: the window preferences/],
    [{ page: "blank" }, /page is "blank"/],
    [{ node: "ok" }, /node is "ok"/],
    [{ no_token: 200 }, /answered 200 to a request without a token/],
    [{ no_token: undefined }, /answered undefined|not 401/],
    [{ prefs: { ...GOOD.prefs, contextIsolation: false } }, /contextIsolation is false/],
    [{ prefs: { ...GOOD.prefs, sandbox: undefined } }, /sandbox is undefined/],
    [{ prefs: { ...GOOD.prefs, nodeIntegration: true } }, /nodeIntegration is true/],
    [{ prefs: { ...GOOD.prefs, webSecurity: false } }, /webSecurity is false/],
    [{ prefs: { ...GOOD.prefs, devTools: true } }, /devTools is true/],
    [{ prefs: null }, /preferences were not reported/],
    [{ page_script: false }, /page_script is false/],
    [{ page_script: undefined }, /page_script is undefined/],
    [{ page_post: 401 }, /page_post is 401, not 403/],
    [{ page_post: undefined }, /page_post is undefined/],
    [{ secret_page: false }, /secret_page is false, not true: the secret window's page/],
    [{ secret_page: undefined }, /secret_page is undefined/],
    [{ ed25519: undefined }, /ed25519 is undefined/],
    [{ ed25519: false }, /ed25519 is false, not true/],
  ];
  for (const [patch, re] of cases) {
    const r = C.parseSelfTest(line({ ...GOOD, ...patch }), 0);
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.match(r.problems.join(" | "), re);
  }
});

test("a preference the program does not report is not an error, except the three that must be there", () => {
  const r = C.parseSelfTest(line({ ...GOOD, prefs: { contextIsolation: true, sandbox: true, nodeIntegration: false } }), 0);
  assert.equal(r.ok, true);
});

test("a non-zero exit code, no JSON line and a line without selftest fail", () => {
  assert.match(C.parseSelfTest(line(GOOD), 1).problems[0], /exited with code 1/);
  assert.deepEqual(C.parseSelfTest("", 0).problems, ["no self-test JSON line in the output"]);
  assert.deepEqual(C.parseSelfTest('{"other":1}\nnot json\n', 0).problems, ["no self-test JSON line in the output"]);
  assert.equal(C.parseSelfTest("{broken\n" + line(GOOD), 0).ok, true, "an earlier broken line is skipped");
});

test("childEnv: NODE_OPTIONS never passes, ELECTRON_RUN_AS_NODE only for the program's binary, the nodes are closed ports", () => {
  const parent = {
    PATH: "/bin",
    NODE_OPTIONS: "--require x",
    ELECTRON_RUN_AS_NODE: "1",
    ETH_RPC_URL: "http://real.example",
    SOL_RPC_URL: "https://api.mainnet-beta.solana.com",
    SOL_RPC_URL_2: "https://rpc2.example",
    SOL_RPC_URLS: "https://a.example,https://b.example",
    BTC_API_URL: "https://mempool.space/signet/api",
    BTC_API_FALLBACK_URL: "https://blockstream.info/signet/api",
    BTC_NETWORK: "mainnet",
  };
  const e = C.childEnv("electron", parent);
  const n = C.childEnv("node", parent);
  assert.equal(e.ELECTRON_RUN_AS_NODE, "1");
  assert.ok(!("ELECTRON_RUN_AS_NODE" in n));
  for (const env of [e, n]) {
    assert.ok(!("NODE_OPTIONS" in env));
    assert.ok(!("SOL_RPC_URLS" in env));
    assert.equal(env.ETH_RPC_URL, "http://127.0.0.1:1");
    assert.equal(env.SOL_RPC_URL, "http://127.0.0.1:1");
    assert.equal(env.SOL_RPC_URL_2, "http://127.0.0.1:1");
    // Bitcoin: offline by force (a closed loopback port that still names /signet/, no fallback), and BTC_NETWORK never reaches the child
    assert.equal(env.BTC_API_URL, "http://127.0.0.1:1/signet/api");
    assert.equal(env.BTC_API_FALLBACK_URL, "");
    assert.ok(!("BTC_NETWORK" in env));
    assert.equal(env.PATH, "/bin");
  }
  // with no BTC variable in the parent the same closed values are still set
  const bare = C.childEnv("node", { PATH: "/bin" });
  assert.equal(bare.BTC_API_URL, "http://127.0.0.1:1/signet/api");
  assert.equal(bare.BTC_API_FALLBACK_URL, "");
});

test("inferSolLiveJs: derives unpacked sol/scripts/live.js sibling for macOS and Windows layouts only", () => {
  assert.equal(
    C.inferSolLiveJs("/tmp/No1d Swap.app/Contents/Resources/app.asar.unpacked/eth/scripts/live.js"),
    "/tmp/No1d Swap.app/Contents/Resources/app.asar.unpacked/sol/scripts/live.js",
  );
  assert.equal(
    C.inferSolLiveJs("C:\\Users\\x\\AppData\\Local\\Programs\\no1d-swap\\resources\\app.asar.unpacked\\eth\\scripts\\live.js"),
    "C:\\Users\\x\\AppData\\Local\\Programs\\no1d-swap\\resources\\app.asar.unpacked\\sol\\scripts\\live.js",
  );
  assert.equal(C.inferSolLiveJs("eth/scripts/live.js"), null);
  assert.equal(C.inferSolLiveJs("live.js"), null);
  assert.equal(C.inferSolLiveJs(null), null);
});

test("inferBtcLiveJs: derives unpacked btc/scripts/live.js sibling for macOS and Windows layouts only", () => {
  assert.equal(
    C.inferBtcLiveJs("/tmp/No1d Swap.app/Contents/Resources/app.asar.unpacked/eth/scripts/live.js"),
    "/tmp/No1d Swap.app/Contents/Resources/app.asar.unpacked/btc/scripts/live.js",
  );
  assert.equal(
    C.inferBtcLiveJs("C:\\Users\\x\\AppData\\Local\\Programs\\no1d-swap\\resources\\app.asar.unpacked\\eth\\scripts\\live.js"),
    "C:\\Users\\x\\AppData\\Local\\Programs\\no1d-swap\\resources\\app.asar.unpacked\\btc\\scripts\\live.js",
  );
  assert.equal(C.inferBtcLiveJs("eth/scripts/live.js"), null);
  assert.equal(C.inferBtcLiveJs("live.js"), null);
  assert.equal(C.inferBtcLiveJs(""), null);
  assert.equal(C.inferBtcLiveJs(null), null);
});

// ---- parity ----

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A syntactically valid WIF (base58check) of a throw-away key made of one repeated byte; never a real key. */
function makeWif(byte, { version = 0xef, compressed = true, badSum = false } = {}) {
  const body = Buffer.concat([Buffer.from([version]), Buffer.alloc(32, byte), compressed ? Buffer.from([1]) : Buffer.alloc(0)]);
  const sum = crypto.createHash("sha256").update(crypto.createHash("sha256").update(body).digest()).digest().subarray(0, 4);
  if (badSum) sum[0] ^= 1;
  let n = BigInt("0x" + Buffer.concat([body, sum]).toString("hex"));
  let out = "";
  while (n > 0n) {
    out = B58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return out;
}

/** A fake spawnSync that answers like live.js, with `tweak` able to alter one answer. */
function fakeSpawn(tweak = () => null) {
  const calls = [];
  const spawn = (exe, args, o) => {
    calls.push({ exe, args, input: o.input, env: o.env });
    const t = tweak(exe, args);
    if (t) return t;
    const script = args[0];
    const cmd = args[1];
    if (script.includes("btc")) {
      if (cmd === "address") {
        const bob = args[args.indexOf("--bob-pubkey") + 1];
        if (bob === C.FIXED_BTC_BOB_PUBKEY) {
          return {
            status: 0,
            stdout: JSON.stringify({ network: "signet", address: C.FIXED_BTC_ADDRESS, scriptPubKey: C.FIXED_BTC_SCRIPT_PUBKEY, witnessScript: C.FIXED_BTC_WITNESS_SCRIPT, hashlock: C.FIXED_BTC_HASHLOCK, alicePubkey: C.FIXED_BTC_ALICE_PUBKEY, bobPubkey: C.FIXED_BTC_BOB_PUBKEY, locktime: Number(C.FIXED_BTC_LOCKTIME), locktimeKind: "height" }, null, 2) + "\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: JSON.stringify({ network: "signet", address: "tb1q" + "0".repeat(38), bobPubkey: bob }, null, 2) + "\n", stderr: "" };
      }
      if (cmd === "keygen") {
        const file = args[args.indexOf("--out") + 1];
        const byte = exe === "ELECTRON.exe" ? 0x11 : 0x22;
        fs.writeFileSync(file, makeWif(byte) + "\n", { mode: 0o600 });
        return { status: 0, stdout: JSON.stringify({ network: "signet", address: "tb1q" + "a".repeat(38), pubkey: "02" + String(byte.toString(16)).repeat(32), keyFile: file }, null, 2) + "\n", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unknown btc" };
    }
    if (script.includes("sol")) {
      if (cmd === "address") {
        if (args.includes("--expect")) {
          const exp = args[args.indexOf("--expect") + 1];
          return { status: 0, stdout: JSON.stringify({ address: exp, keySource: "stdin", expected: exp, matched: true }, null, 2) + "\n", stderr: "" };
        }
        return { status: 0, stdout: JSON.stringify({ address: C.FIXED_SOL_ADDRESS, keySource: "stdin" }, null, 2) + "\n", stderr: "" };
      }
      if (cmd === "keygen") {
        return { status: 0, stdout: JSON.stringify({ address: "11111111111111111111111111111111", seedHex: "11".repeat(32) }, null, 2) + "\n", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unknown sol" };
    }
    if (cmd === "address") {
      if (args.includes("--expect")) return { status: 0, stdout: JSON.stringify({ address: args[args.indexOf("--expect") + 1], matchesExpected: true }, null, 2) + "\n", stderr: "" };
      return { status: 0, stdout: JSON.stringify({ address: C.FIXED_ADDRESS, matchesExpected: null }, null, 2) + "\n", stderr: "" };
    }
    if (cmd === "sign-message") return { status: 0, stdout: JSON.stringify({ address: C.FIXED_ADDRESS, signature: C.FIXED_SIGNATURE }, null, 2) + "\n", stderr: "" };
    if (cmd === "verify-message") return { status: 0, stdout: JSON.stringify({ valid: true, recovered: C.FIXED_ADDRESS }, null, 2) + "\n", stderr: "" };
    if (cmd === "keygen") return { status: 0, stdout: `0x${"ab".repeat(20)}\n0x${"cd".repeat(32)}\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: "unknown" };
  };
  spawn.calls = calls;
  return spawn;
}

test("parity passes when both runtimes give the known answers, the key goes in on the stdin pipe, and only the program's binary has ELECTRON_RUN_AS_NODE", () => {
  const spawn = fakeSpawn();
  const r = C.runParity({ electron: "ELECTRON.exe", liveJs: "live.js", node: "NODE.exe", spawn, parentEnv: { PATH: "p", NODE_OPTIONS: "--x" } });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.cases.length, 5);
  assert.ok(r.cases.every((c) => c.ok));
  const key = spawn.calls.filter((c) => c.input && c.input.startsWith(C.FIXED_KEY));
  assert.equal(key.length, 4, "address and sign-message, once for each runtime");
  for (const c of spawn.calls) {
    assert.ok(!c.args.join(" ").includes(C.FIXED_KEY), "the key is never an argument");
    assert.equal(c.env.ELECTRON_RUN_AS_NODE, c.exe === "ELECTRON.exe" ? "1" : undefined);
    assert.ok(!("NODE_OPTIONS" in c.env));
  }
});

test("parity fails when the answers differ between the runtimes, and names the case", () => {
  const spawn = fakeSpawn((exe, args) => (exe === "ELECTRON.exe" && args[1] === "sign-message" ? { status: 0, stdout: JSON.stringify({ address: C.FIXED_ADDRESS, signature: "0x" + "00".repeat(65) }) + "\n", stderr: "" } : null));
  const r = C.runParity({ electron: "ELECTRON.exe", liveJs: "live.js", node: "NODE.exe", spawn, parentEnv: {} });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => /^sign-message with a key on the stdin pipe: the answers differ/.test(p)));
  assert.ok(r.problems.some((p) => /^sign-message with a key on the stdin pipe: the answer is not the known one/.test(p)));
  assert.equal(r.cases.find((c) => /sign-message/.test(c.name)).ok, false);
});

test("parity fails when the program's binary does not run, exits differently, or keygen gives no usable pipe output", () => {
  const dead = fakeSpawn((exe) => (exe === "ELECTRON.exe" ? { error: Object.assign(new Error("x"), { code: "ENOENT" }) } : null));
  assert.match(C.runParity({ electron: "ELECTRON.exe", liveJs: "l", node: "NODE.exe", spawn: dead, parentEnv: {} }).problems.join(" | "), /the program's binary did not run \(ENOENT\)/);
  const exit = fakeSpawn((exe, args) => (exe === "ELECTRON.exe" && args[1] === "verify-message" ? { status: 3, stdout: "", stderr: "" } : null));
  assert.match(C.runParity({ electron: "ELECTRON.exe", liveJs: "l", node: "NODE.exe", spawn: exit, parentEnv: {} }).problems.join(" | "), /exited 3, expected 0/);
  const nogen = fakeSpawn((exe, args) => (args[1] === "keygen" ? { status: 0, stdout: "only one line\n", stderr: "" } : null));
  const r = C.runParity({ electron: "ELECTRON.exe", liveJs: "l", node: "NODE.exe", spawn: nogen, parentEnv: {} });
  assert.match(r.problems.join(" | "), /keygen --stdout under the program's binary did not give/);
  assert.equal(r.ok, false);
});

test("sol parity passes when both runtimes agree on RFC 8032 vector 1 and piped keygen, with seed only on stdin and closed RPC ports", () => {
  const spawn = fakeSpawn();
  const r = C.runSolParity({
    electron: "ELECTRON.exe",
    solLiveJs: "app.asar.unpacked/sol/scripts/live.js",
    node: "NODE.exe",
    spawn,
    parentEnv: { PATH: "p", NODE_OPTIONS: "--x", SOL_RPC_URL: "https://real.example" },
    exists: () => true,
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.cases.length, 4);
  assert.ok(r.cases.every((c) => c.ok));
  const fixedCalls = spawn.calls.filter((c) => c.input === C.FIXED_SOL_SEED + "\n");
  assert.equal(fixedCalls.length, 2, "address --key-stdin runs once per runtime");
  for (const c of spawn.calls) {
    assert.ok(!c.args.join(" ").includes(C.FIXED_SOL_SEED), "the seed is never an argument");
    assert.equal(c.env.ELECTRON_RUN_AS_NODE, c.exe === "ELECTRON.exe" ? "1" : undefined);
    assert.ok(!("NODE_OPTIONS" in c.env));
    assert.equal(c.env.SOL_RPC_URL, "http://127.0.0.1:1");
    assert.equal(c.env.SOL_RPC_URL_2, "http://127.0.0.1:1");
  }
});

test("sol parity fails cleanly when sol/scripts/live.js is missing, answers differ, or keygen output is invalid (never leaking seed)", () => {
  const spawnNever = fakeSpawn();
  const missing = C.runSolParity({
    electron: "ELECTRON.exe",
    solLiveJs: "/nonexistent/app.asar.unpacked/sol/scripts/live.js",
    node: "NODE.exe",
    spawn: spawnNever,
    exists: () => false,
  });
  assert.equal(missing.ok, false);
  assert.equal(spawnNever.calls.length, 0);
  assert.match(missing.problems.join(" | "), /sol\/scripts\/live\.js is missing/);

  const wrongAddr = fakeSpawn((exe, args) =>
    exe === "ELECTRON.exe" && args[0].includes("sol") && args[1] === "address"
      ? { status: 0, stdout: JSON.stringify({ address: "11111111111111111111111111111111", keySource: "stdin" }) + "\n", stderr: "" }
      : null,
  );
  const diff = C.runSolParity({ electron: "ELECTRON.exe", solLiveJs: "sol/scripts/live.js", node: "NODE.exe", spawn: wrongAddr, parentEnv: {}, exists: () => true });
  assert.equal(diff.ok, false);
  assert.ok(diff.problems.some((p) => /^sol address of a key on the stdin pipe: the answers differ/.test(p)));
  assert.ok(diff.problems.some((p) => /^sol address of a key on the stdin pipe: the answer is not the known one/.test(p)));

  const secretSeed = "ab".repeat(32);
  const badKeygen = fakeSpawn((exe, args) =>
    args[0].includes("sol") && args[1] === "keygen" ? { status: 0, stdout: JSON.stringify({ address: "bad!", seedHex: secretSeed }) + "\n", stderr: "" } : null,
  );
  const badRes = C.runSolParity({ electron: "ELECTRON.exe", solLiveJs: "sol/scripts/live.js", node: "NODE.exe", spawn: badKeygen, parentEnv: {}, exists: () => true });
  assert.equal(badRes.ok, false);
  assert.match(badRes.problems.join(" | "), /sol keygen --stdout under the program's binary did not give/);
  assert.ok(!badRes.problems.join(" | ").includes(secretSeed), "no seed bytes leak into diagnostics");
});

test("sol parity refuses a symbolic link at solLiveJs without spawning", (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-startup-sym-"));
  try {
    const linkPath = path.join(dir, "live.js");
    try {
      fs.symlinkSync(SOL_LIVE_JS, linkPath);
    } catch (e) {
      if (e && (e.code === "EPERM" || e.code === "EACCES")) {
        ctx.skip("platform refused symlink creation");
        return;
      }
      throw e;
    }
    const spawnNever = fakeSpawn();
    const r = C.runSolParity({
      electron: "ELECTRON.exe",
      solLiveJs: linkPath,
      node: "NODE.exe",
      spawn: spawnNever,
      parentEnv: {},
    });
    assert.equal(r.ok, false);
    assert.equal(spawnNever.calls.length, 0);
    assert.match(r.problems.join(" | "), /sol\/scripts\/live\.js is missing/);
    assert.equal(r.cases[0].ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runParity runs both ETH and Solana checks when solLiveJs is provided", () => {
  const spawn = fakeSpawn();
  const r = C.runParity({
    electron: "ELECTRON.exe",
    liveJs: "eth/scripts/live.js",
    solLiveJs: "sol/scripts/live.js",
    node: "NODE.exe",
    spawn,
    parentEnv: {},
    exists: () => true,
  });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.cases.length, 9);
  assert.ok(r.cases.every((c) => c.ok));
});

// ---- Bitcoin parity ----

const listTmp = (root) => fs.readdirSync(root).filter((n) => n.startsWith("no1d-btc-parity-"));

test("isSignetCompressedWif accepts one Signet compressed WIF and nothing else", () => {
  assert.equal(C.isSignetCompressedWif(makeWif(0x11)), true);
  assert.equal(C.isSignetCompressedWif(makeWif(0x11) + "\n"), true);
  assert.equal(C.isSignetCompressedWif(makeWif(0x11, { version: 0x80 })), false, "a mainnet WIF");
  assert.equal(C.isSignetCompressedWif(makeWif(0x11, { compressed: false })), false, "uncompressed");
  assert.equal(C.isSignetCompressedWif(makeWif(0x11, { badSum: true })), false, "bad checksum");
  for (const bad of ["", "x", "0".repeat(52), "cVt4o7BGAig1UXywgGSmARhxMdzP5qvQsxKkSsc1XEkw3tDTQFpyy", "not a wif at all"]) assert.equal(C.isSignetCompressedWif(bad), false, bad);
});

test("btc parity passes when both runtimes give the known HTLC answers and well-formed keygen files, offline, and removes its key folder", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-btc-root-"));
  try {
    const spawn = fakeSpawn();
    const r = C.runBtcParity({
      electron: "ELECTRON.exe",
      btcLiveJs: "app.asar.unpacked/btc/scripts/live.js",
      node: "NODE.exe",
      spawn,
      parentEnv: { PATH: "p", NODE_OPTIONS: "--x", BTC_API_URL: "https://mempool.space/signet/api", BTC_API_FALLBACK_URL: "https://blockstream.info/signet/api", BTC_NETWORK: "mainnet" },
      exists: () => true,
      tmpRoot: root,
    });
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
    assert.equal(r.cases.length, 5);
    assert.ok(r.cases.every((c) => c.ok));
    assert.deepEqual(listTmp(root), [], "the temporary key folder is gone");
    // address (known vector) x2, keygen x2, address of the generated key x2
    assert.equal(spawn.calls.length, 6);
    for (const c of spawn.calls) {
      assert.equal(c.env.ELECTRON_RUN_AS_NODE, c.exe === "ELECTRON.exe" ? "1" : undefined);
      assert.ok(!("NODE_OPTIONS" in c.env));
      assert.ok(!("BTC_NETWORK" in c.env), "BTC_NETWORK never reaches the child");
      assert.equal(c.env.BTC_API_URL, "http://127.0.0.1:1/signet/api");
      assert.equal(c.env.BTC_API_FALLBACK_URL, "");
      assert.equal(c.input, undefined, "no key on stdin: nothing in this check needs one");
    }
    // the throw-away keys never appear in a command line
    for (const c of spawn.calls) for (const w of [makeWif(0x11), makeWif(0x22)]) assert.ok(!c.args.join(" ").includes(w));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("btc parity names a missing live.js without spawning, and refuses a symbolic link there", (ctx) => {
  const never = fakeSpawn();
  const missing = C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: "/nonexistent/app.asar.unpacked/btc/scripts/live.js", node: "NODE.exe", spawn: never, exists: () => false });
  assert.equal(missing.ok, false);
  assert.equal(never.calls.length, 0);
  assert.match(missing.problems.join(" | "), /btc\/scripts\/live\.js is missing/);
  assert.deepEqual(missing.cases, [{ name: "btc/scripts/live.js exists", ok: false }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-startup-btc-sym-"));
  try {
    const link = path.join(dir, "live.js");
    try {
      fs.symlinkSync(BTC_LIVE_JS, link);
    } catch (e) {
      if (e && (e.code === "EPERM" || e.code === "EACCES")) {
        ctx.skip("platform refused symlink creation");
        return;
      }
      throw e;
    }
    const spawnNever = fakeSpawn();
    const r = C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: link, node: "NODE.exe", spawn: spawnNever, parentEnv: {} });
    assert.equal(r.ok, false);
    assert.equal(spawnNever.calls.length, 0);
    assert.match(r.problems.join(" | "), /btc\/scripts\/live\.js is missing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("btc parity fails, naming the case, when the HTLC answer differs or is not the known one, or the program's binary does not run", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-btc-root-"));
  try {
    const wrong = fakeSpawn((exe, args) =>
      exe === "ELECTRON.exe" && args[1] === "address" && args[args.indexOf("--bob-pubkey") + 1] === C.FIXED_BTC_BOB_PUBKEY
        ? { status: 0, stdout: JSON.stringify({ network: "signet", address: "tb1q" + "9".repeat(38) }) + "\n", stderr: "" }
        : null,
    );
    const r = C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: "btc/scripts/live.js", node: "NODE.exe", spawn: wrong, parentEnv: {}, exists: () => true, tmpRoot: root });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /^btc address of the public test-vector HTLC script: the answers differ/.test(p)));
    assert.ok(r.problems.some((p) => /^btc address of the public test-vector HTLC script: the answer is not the known one/.test(p)));
    assert.equal(r.cases.find((c) => /test-vector HTLC script/.test(c.name)).ok, false);
    const dead = fakeSpawn((exe) => (exe === "ELECTRON.exe" ? { error: Object.assign(new Error("x"), { code: "ENOENT" }) } : null));
    const d = C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: "btc/scripts/live.js", node: "NODE.exe", spawn: dead, parentEnv: {}, exists: () => true, tmpRoot: root });
    assert.match(d.problems.join(" | "), /the program's binary did not run \(ENOENT\)/);
    assert.match(d.problems.join(" | "), /btc keygen --out under the program's binary did not give a Signet tb1q address/);
    assert.equal(d.ok, false);
    assert.deepEqual(listTmp(root), [], "the key folder is removed on failure too");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("btc parity fails on a keygen that writes a group-readable file, a non-WIF file, a mainnet WIF or a symlink, never leaking the key, and always cleans up", (ctx) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-btc-root-"));
  try {
    const keygenOut = (exe, file) => ({ status: 0, stdout: JSON.stringify({ network: "signet", address: "tb1q" + "a".repeat(38), pubkey: "02" + "11".repeat(32), keyFile: file }) + "\n", stderr: "" });
    const run = (writeFile) => {
      const spawn = fakeSpawn((exe, args) => {
        if (args[1] !== "keygen") return null;
        const file = args[args.indexOf("--out") + 1];
        writeFile(file);
        return keygenOut(exe, file);
      });
      return C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: "btc/scripts/live.js", node: "NODE.exe", spawn, parentEnv: {}, exists: () => true, tmpRoot: root });
    };
    const secret = makeWif(0x33);
    if (process.platform !== "win32") {
      const open = run((f) => {
        fs.writeFileSync(f, secret + "\n", { mode: 0o644 });
        fs.chmodSync(f, 0o644);
      });
      assert.equal(open.ok, false);
      assert.match(open.problems.join(" | "), /wrote a key file that group or others can read/);
      assert.ok(!open.problems.join(" | ").includes(secret), "the key is not in the diagnostics");
    }
    const notWif = run((f) => fs.writeFileSync(f, "this is not a key\n", { mode: 0o600 }));
    assert.match(notWif.problems.join(" | "), /wrote a file that is not one Signet WIF/);
    const mainnet = run((f) => fs.writeFileSync(f, makeWif(0x33, { version: 0x80 }) + "\n", { mode: 0o600 }));
    assert.match(mainnet.problems.join(" | "), /wrote a file that is not one Signet WIF/);
    const empty = run((f) => fs.writeFileSync(f, "", { mode: 0o600 }));
    assert.match(empty.problems.join(" | "), /wrote a file that is not one Signet WIF/);
    const absent = run(() => {});
    assert.match(absent.problems.join(" | "), /did not write a plain key file/);
    try {
      const sym = run((f) => {
        const real = f + ".real";
        fs.writeFileSync(real, secret + "\n", { mode: 0o600 });
        fs.symlinkSync(real, f);
      });
      assert.match(sym.problems.join(" | "), /did not write a plain key file/);
      assert.ok(!sym.problems.join(" | ").includes(secret));
    } catch (e) {
      if (!e || (e.code !== "EPERM" && e.code !== "EACCES")) throw e;
    }
    assert.deepEqual(listTmp(root), [], "every run removed its key folder");
    void ctx;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("btc parity fails when the key made under the program's binary gives different HTLC answers per runtime, or the private folder cannot be made", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-btc-root-"));
  try {
    const gen = "02" + "11".repeat(32);
    const diverge = fakeSpawn((exe, args) =>
      args[1] === "address" && args[args.indexOf("--bob-pubkey") + 1] === gen && exe === "NODE.exe"
        ? { status: 0, stdout: JSON.stringify({ network: "signet", address: "tb1q" + "1".repeat(38) }) + "\n", stderr: "" }
        : null,
    );
    const r = C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: "btc/scripts/live.js", node: "NODE.exe", spawn: diverge, parentEnv: {}, exists: () => true, tmpRoot: root });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /^btc address of a script that holds a key made by keygen: the answers differ/.test(p)));
    const none = C.runBtcParity({ electron: "ELECTRON.exe", btcLiveJs: "btc/scripts/live.js", node: "NODE.exe", spawn: fakeSpawn(), parentEnv: {}, exists: () => true, tmpRoot: path.join(root, "does", "not", "exist") });
    assert.equal(none.ok, false);
    assert.match(none.problems.join(" | "), /btc parity could not use a private temporary folder: ENOENT/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runParity runs the ETH, Solana and Bitcoin checks when all three live.js files are given", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-btc-root-"));
  try {
    const spawn = fakeSpawn();
    const r = C.runParity({
      electron: "ELECTRON.exe",
      liveJs: "eth/scripts/live.js",
      solLiveJs: "sol/scripts/live.js",
      btcLiveJs: "btc/scripts/live.js",
      node: "NODE.exe",
      spawn,
      parentEnv: {},
      exists: () => true,
      tmpRoot: root,
    });
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
    assert.equal(r.cases.length, 14);
    assert.ok(r.cases.every((c) => c.ok));
    // with no btcLiveJs the Bitcoin step is not run
    const without = C.runParity({ electron: "ELECTRON.exe", liveJs: "eth/scripts/live.js", solLiveJs: "sol/scripts/live.js", node: "NODE.exe", spawn: fakeSpawn(), parentEnv: {}, exists: () => true });
    assert.equal(without.cases.length, 9);
    assert.ok(without.cases.every((c) => !/btc/.test(c.name)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("btc parity with the real btc/scripts/live.js, run under Node twice, offline (skipped when btc/ has no node_modules installed)", (ctx) => {
  if (!fs.existsSync(path.join(REPO, "btc", "node_modules", "tiny-secp256k1", "lib", "secp256k1.wasm"))) {
    ctx.skip("btc/node_modules (tiny-secp256k1 and its WebAssembly file) is not installed");
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-btc-root-"));
  try {
    // the parent environment names real explorers and mainnet: none of it may reach the child
    const parentEnv = { ...process.env, BTC_API_URL: "https://mempool.space/signet/api", BTC_API_FALLBACK_URL: "https://blockstream.info/signet/api", BTC_NETWORK: "mainnet" };
    const r = C.runBtcParity({ electron: process.execPath, btcLiveJs: BTC_LIVE_JS, node: process.execPath, parentEnv, tmpRoot: root });
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
    assert.equal(r.cases.length, 5);
    assert.ok(r.cases.every((c) => c.ok));
    assert.deepEqual(listTmp(root), [], "the real run removed its throw-away keys");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the public test-vector constants match btc/src (README and htlc.test.js vector), offline", (ctx) => {
  if (!fs.existsSync(path.join(REPO, "btc", "node_modules", "bitcoinjs-lib", "package.json"))) {
    ctx.skip("btc/node_modules is not installed");
    return;
  }
  const htlc = require(path.join(REPO, "btc", "src", "htlc.js"));
  const built = htlc.buildRedeemScript({ hashlock: Buffer.from(C.FIXED_BTC_HASHLOCK, "hex"), alicePubkey: Buffer.from(C.FIXED_BTC_ALICE_PUBKEY, "hex"), bobPubkey: Buffer.from(C.FIXED_BTC_BOB_PUBKEY, "hex"), locktime: Number(C.FIXED_BTC_LOCKTIME) });
  assert.equal(Buffer.from(built).toString("hex"), C.FIXED_BTC_WITNESS_SCRIPT);
  assert.equal(C.FIXED_BTC_HASHLOCK, crypto.createHash("sha256").update(Buffer.alloc(32)).digest("hex"), "H = sha256(32 zero bytes)");
});

test("sol parity with the real sol/scripts/live.js (zero npm deps: verifies sol/src, poseidon2b.js, equiv/portable/src, and RFC 8032 vector 1)", () => {
  const { keypairFromSeed } = require(path.join(REPO, "sol", "src", "ed25519.js"));
  const { encodePubkey } = require(path.join(REPO, "sol", "src", "base58.js"));
  const derived = encodePubkey(keypairFromSeed(Buffer.from(C.FIXED_SOL_SEED, "hex")).publicKey32);
  assert.equal(derived, C.FIXED_SOL_ADDRESS, "FIXED_SOL_ADDRESS matches sol/src/ed25519.js on RFC 8032 vector 1");

  const r = C.runSolParity({ electron: process.execPath, solLiveJs: SOL_LIVE_JS, node: process.execPath });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.cases.length, 4);
  assert.ok(r.cases.every((c) => c.ok));
});

test("parity with the real live.js and sol/scripts/live.js, run under Node twice (skipped when eth/ has no ethers installed)", (ctx) => {
  if (!fs.existsSync(path.join(REPO, "eth", "node_modules", "ethers", "package.json"))) {
    ctx.skip("eth/node_modules/ethers is not installed");
    return;
  }
  const r = C.runParity({ electron: process.execPath, liveJs: LIVE_JS, solLiveJs: SOL_LIVE_JS, node: process.execPath });
  assert.deepEqual(r.problems, []);
  assert.equal(r.cases.length, 9);
});

test("command line: selftest reads a file and judges it; parity needs both flags and checks --sol-live-js and --btc-live-js", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-startup-"));
  try {
    const script = path.join(__dirname, "..", "scripts", "startup-check.js");
    const good = path.join(dir, "good.txt");
    const bad = path.join(dir, "bad.txt");
    fs.writeFileSync(good, line(GOOD) + "\n");
    fs.writeFileSync(bad, line({ ...GOOD, page: "blank" }) + "\n");
    const cli = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });
    assert.equal(cli("selftest", "--file", good, "--exit-code", "0").status, 0);
    assert.equal(cli("selftest", "--file", good, "--exit-code", "1").status, 1);
    const no = cli("selftest", "--file", bad);
    assert.equal(no.status, 1);
    assert.match(no.stderr, /page is "blank"/);
    assert.equal(cli("selftest").status, 2);
    assert.equal(cli("parity", "--electron", "x").status, 2);
    assert.equal(cli("nonsense").status, 2);
    if (fs.existsSync(path.join(REPO, "eth", "node_modules", "ethers", "package.json"))) {
      const okBoth = cli("parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--sol-live-js", SOL_LIVE_JS);
      assert.equal(okBoth.status, 0, okBoth.stderr);
      assert.match(okBoth.stdout, /same: sol address of a key on the stdin pipe/);
      assert.ok(!/btc/.test(okBoth.stdout), "no --btc-live-js and a live.js outside app.asar.unpacked: no Bitcoin step");
      if (fs.existsSync(path.join(REPO, "btc", "node_modules", "tiny-secp256k1", "lib", "secp256k1.wasm"))) {
        const okBtc = cli("parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--sol-live-js", SOL_LIVE_JS, "--btc-live-js", BTC_LIVE_JS);
        assert.equal(okBtc.status, 0, okBtc.stderr);
        assert.match(okBtc.stdout, /same: btc address of the public test-vector HTLC script/);
        assert.match(okBtc.stdout, /same: btc keygen --out under the program's binary/);
      }
      const missBtc = cli("parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--sol-live-js", SOL_LIVE_JS, "--btc-live-js", path.join(dir, "missing-btc-live.js"));
      assert.equal(missBtc.status, 1);
      assert.match(missBtc.stderr, /btc\/scripts\/live\.js is missing/);
      const missSol = cli("parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--sol-live-js", path.join(dir, "missing-sol-live.js"));
      assert.equal(missSol.status, 1);
      assert.match(missSol.stderr, /sol\/scripts\/live\.js is missing/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- equiv-prove: the packed verifier of Alice's receipt ----------------------------------------------------------------

const EQUIV_ID = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";
const equivSpawn = (over = {}) => {
  const calls = [];
  const spawn = (exe, args, o) => {
    calls.push({ exe, args, env: o.env });
    return { status: 0, stdout: EQUIV_ID + "\n", stderr: "", ...over };
  };
  return { spawn, calls };
};

test("EQUIV_IMAGE_ID is the one pinned in swap-cli, btc-ops.js and the guest build script", () => {
  assert.equal(C.EQUIV_IMAGE_ID, EQUIV_ID);
  const params = fs.readFileSync(path.join(REPO, "swap-cli", "src", "params.rs"), "utf8");
  const m = /pub const EQUIV_IMAGE_ID: \[u8; 32\] = \[([^\]]*)\];/.exec(params);
  assert.ok(m, "params.rs holds EQUIV_IMAGE_ID");
  const bytes = m[1].split(",").map((x) => x.trim()).filter(Boolean).map((x) => Number(x));
  assert.equal(bytes.length, 32);
  assert.equal(Buffer.from(bytes).toString("hex"), EQUIV_ID);
  assert.match(fs.readFileSync(path.join(REPO, "ui", "app", "lib", "btc-ops.js"), "utf8"), new RegExp(`EQUIV_IMAGE_ID_HEX = "${EQUIV_ID}"`));
  assert.match(fs.readFileSync(path.join(REPO, "equiv", "zkvm", "methods", "build.rs"), "utf8"), new RegExp(`PINNED_IMAGE_ID_HEX: &str = "${EQUIV_ID}"`));
});

test("inferEquivProve: the sibling under resources/bin for the macOS and Windows layouts; nothing for a plain Node binary", () => {
  assert.equal(C.inferEquivProve("/Applications/No1d Swap.app/Contents/MacOS/No1d Swap"), "/Applications/No1d Swap.app/Contents/Resources/bin/equiv-prove");
  assert.equal(C.inferEquivProve("C:\\Users\\x\\AppData\\Local\\Programs\\no1d-swap\\No1d Swap.exe", { isDir: () => true }), "C:\\Users\\x\\AppData\\Local\\Programs\\no1d-swap\\resources\\bin\\equiv-prove.exe");
  assert.equal(C.inferEquivProve("C:\\hostedtoolcache\\node\\node.exe", { isDir: () => false }), null, "no resources\\bin folder: not an installed program");
  assert.equal(C.inferEquivProve("/usr/local/bin/node"), null);
  assert.equal(C.inferEquivProve(""), null);
  assert.equal(C.inferEquivProve(null), null);
});

test("equivProveEnv removes every RISC0_* variable (RISC0_DEV_MODE above all) and the Node switches, and keeps the rest", () => {
  const env = C.equivProveEnv({ PATH: "/bin", HOME: "/h", RISC0_DEV_MODE: "1", risc0_dev_mode: "1", RISC0_PROVER: "bonsai", NODE_OPTIONS: "--x", ELECTRON_RUN_AS_NODE: "1" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h" });
});

test("equiv-prove check: exit 0 and exactly the pinned ImageID on stdout passes; the command is `image-id` with no RISC0_DEV_MODE", () => {
  const { spawn, calls } = equivSpawn();
  const r = C.runEquivProveCheck({ equivProve: "EQUIV", spawn, parentEnv: { PATH: "/bin", RISC0_DEV_MODE: "1" }, exists: () => true });
  assert.deepEqual(r, { ok: true, problems: [], cases: [{ name: "equiv-prove image-id is the pinned EQUIV_IMAGE_ID", ok: true }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, "EQUIV");
  assert.deepEqual(calls[0].args, ["image-id"]);
  assert.deepEqual(calls[0].env, { PATH: "/bin" });
  // CRLF ending (Windows) is one trailing newline too
  assert.equal(C.runEquivProveCheck({ equivProve: "E", spawn: equivSpawn({ stdout: EQUIV_ID + "\r\n" }).spawn, parentEnv: {}, exists: () => true }).ok, true);
});

test("equiv-prove check fails closed: missing file, will not start, non-zero exit, another ImageID, extra output, upper case, empty", () => {
  const run = (over, exists = () => true) => C.runEquivProveCheck({ equivProve: "/x/equiv-prove", spawn: equivSpawn(over).spawn, parentEnv: {}, exists });
  const missing = run({}, () => false);
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0], /equiv-prove is missing \(\/x\/equiv-prove\)/);
  assert.match(run({ error: Object.assign(new Error("x"), { code: "ENOENT" }) }).problems[0], /could not run: ENOENT/);
  assert.match(run({ status: 1 }).problems[0], /exited with 1/);
  assert.match(run({ status: null }).problems[0], /exited with no code/);
  assert.match(run({ status: 1, stdout: EQUIV_ID + "\n" }).problems[0], /exited with 1/, "the right id with a failing exit is still a failure");
  for (const stdout of ["00".repeat(32) + "\n", "", EQUIV_ID.toUpperCase() + "\n", EQUIV_ID + "\nextra\n", " " + EQUIV_ID + "\n", EQUIV_ID.slice(0, 62) + "\n", "7e9d8477" + EQUIV_ID.slice(8) + "\n"]) {
    const r = run({ stdout });
    assert.equal(r.ok, false, JSON.stringify(stdout));
    assert.match(r.problems[0], /the pinned EQUIV_IMAGE_ID is 3db04660/, JSON.stringify(stdout));
  }
});

test("runParity runs the equiv-prove check only when equivProve is given, and a failing one fails the parity", () => {
  const base = { electron: "ELECTRON.exe", liveJs: "eth/scripts/live.js", node: "NODE.exe", parentEnv: {}, exists: () => true };
  const eq = equivSpawn();
  const inner = fakeSpawn();
  const spawn = (exe, args, o) => (exe === "EQUIV" ? eq.spawn(exe, args, o) : inner(exe, args, o));
  const without = C.runParity({ ...base, spawn: fakeSpawn() });
  assert.ok(without.cases.every((c) => !/equiv/.test(c.name)));
  const withEq = C.runParity({ ...base, spawn, equivProve: "EQUIV" });
  assert.deepEqual(withEq.problems, []);
  assert.equal(withEq.cases.length, without.cases.length + 1);
  assert.equal(withEq.cases[withEq.cases.length - 1].name, "equiv-prove image-id is the pinned EQUIV_IMAGE_ID");
  const wrong = equivSpawn({ stdout: "ab".repeat(32) + "\n" });
  const bad = C.runParity({ ...base, spawn: (exe, args, o) => (exe === "EQUIV" ? wrong.spawn(exe, args, o) : fakeSpawn()(exe, args, o)), equivProve: "EQUIV" });
  assert.equal(bad.ok, false);
  assert.equal(bad.cases[bad.cases.length - 1].ok, false);
});

test("equiv-prove check with the real local equiv/zkvm/target/release/equiv-prove (skipped when it is not built), RISC0_DEV_MODE set in the parent", (ctx) => {
  const real = path.join(REPO, "equiv", "zkvm", "target", "release", process.platform === "win32" ? "equiv-prove.exe" : "equiv-prove");
  if (!fs.existsSync(real)) {
    ctx.skip("equiv/zkvm/target/release/equiv-prove is not built");
    return;
  }
  const r = C.runEquivProveCheck({ equivProve: real, parentEnv: { ...process.env, RISC0_DEV_MODE: "1" } });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
});

test("command line: parity --equiv-prove names a missing, wrong or good verifier", (ctx) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-equiv-cli-"));
  try {
    const script = path.join(__dirname, "..", "scripts", "startup-check.js");
    const cli = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });
    const missing = cli("parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--equiv-prove", path.join(dir, "no-such-equiv-prove"));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /equiv-prove is missing/);
    if (process.platform === "win32") return;
    const fake = (name, body) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return f;
    };
    const wrong = cli("parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--equiv-prove", fake("wrong", `echo ${"ab".repeat(32)}`));
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /the pinned EQUIV_IMAGE_ID is 3db04660/);
    // the prover is run without RISC0_DEV_MODE: this fake refuses to answer when it sees it
    const guarded = fake("guarded", `[ -z "$RISC0_DEV_MODE" ] || exit 9\necho ${EQUIV_ID}`);
    if (fs.existsSync(path.join(REPO, "eth", "node_modules", "ethers", "package.json"))) {
      const ok = spawnSync(process.execPath, [script, "parity", "--electron", process.execPath, "--live-js", LIVE_JS, "--equiv-prove", guarded], { encoding: "utf8", env: { ...process.env, RISC0_DEV_MODE: "1" } });
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /same: equiv-prove image-id is the pinned EQUIV_IMAGE_ID/);
    } else {
      const r = C.runEquivProveCheck({ equivProve: guarded, parentEnv: { ...process.env, RISC0_DEV_MODE: "1" } });
      assert.equal(r.ok, true, r.problems.join("; "));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
