#!/usr/bin/env node
"use strict";
/*
 * startup-check.js: the two judgments of the hosted start-up test (workflow job desktop-startup).
 *
 *   selftest --file OUT [--exit-code N]
 *       Read what the installed program printed for --self-test and judge it: exit code 0, one JSON line with
 *       "selftest":"ok", the page loaded, no Parano1d node on a clean machine, the API refusing a request without its
 *       token (401), the secret window's page loaded with its script and its bridge, the Ed25519 known-answer check of the release
 *       signature primitive passed, and the window's web preferences hardened.
 *
 *   parity --electron EXE --live-js FILE [--sol-live-js FILE] [--btc-live-js FILE] [--equiv-prove BIN] [--node NODE]
 *       Run offline commands of eth/scripts/live.js (and, when given or inferred under app.asar.unpacked,
 *       sol/scripts/live.js and btc/scripts/live.js) twice, once under the installed program's own binary with ELECTRON_RUN_AS_NODE=1
 *       (the way the program runs it) and once under plain Node, and require the same answers.
 *       The key goes in through the stdin pipe, as swap-cli sends it. The Windows binary is a GUI-subsystem program, so
 *       this is also the proof that its stdin and stdout pipes work. The keys are public test vectors only.
 *
 *       With --equiv-prove BIN (or inferred as resources/bin/equiv-prove(.exe) beside the installed program) it also runs
 *       `BIN image-id`, with every RISC0_* variable removed from its environment, and requires exit 0 and exactly the pinned
 *       EQUIV_IMAGE_ID on stdout: the packed verifier of Alice's receipt is the one that checks the pinned guest.
 *
 * Offline: every command refuses to touch a network (ETH_RPC_URL, SOL_RPC_URL* and BTC_API_URL name a closed port, BTC_API_FALLBACK_URL is empty).
 * Node standard library only. The Bitcoin step answers a public test-vector HTLC script and makes throw-away Signet keys in a private
 * temporary folder (keygen --out, 0600), which are removed again; no key of any value is ever used, and no key is ever printed.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

// The public vectors of eth/test/live-sign-message.test.js. The key is Hardhat's first test account: no value, never a real key.
const FIXED_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const FIXED_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const FIXED_MESSAGE = "0x6e6f31642d737761702d763120616464726573736573"; // "no1d-swap-v1 addresses"
const FIXED_SIGNATURE = "0x8e835385bed233cfaf72b82e6e30de94989dbdd80042cfb2d4dc29681a81bf3703599532ce80875bcfde67dd87541375ff03cecd258c470b19877ccb5699ee6f1c";

// RFC 8032 section 7.1 test vector 1 (public standard vector: no value, never a real key).
const FIXED_SOL_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const FIXED_SOL_ADDRESS = "FVen3X669xLzsi6N2V91DoiyzHzg1uAgqiT8jZ9nS96Z";

// The public test vector of btc/test/htlc.test.js and btc/README.md ("Test vector"): H = sha256(32 zero bytes), alice = the public key of private
// key 1, bob = the public key of private key 2, locktime 2,500,000. No value, never a real key.
const FIXED_BTC_HASHLOCK = "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925";
const FIXED_BTC_ALICE_PUBKEY = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const FIXED_BTC_BOB_PUBKEY = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const FIXED_BTC_LOCKTIME = "2500000";
const FIXED_BTC_ADDRESS = "tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt";
const FIXED_BTC_SCRIPT_PUBKEY = "00207d1e115a83ba316f52c461368cb3a7786dda21efa6efa48bcc66806bf77f8f65";
const FIXED_BTC_WITNESS_SCRIPT =
  "6382012088a82066687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f292588210279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f817986703a02526b1752102c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee568ac";

// The pinned ImageID of the RISC Zero equivalence guest (swap-cli/src/params.rs EQUIV_IMAGE_ID, ui/app/lib/btc-ops.js EQUIV_IMAGE_ID_HEX).
const EQUIV_IMAGE_ID = "3db04660b47ca7edb887ad08561640db73aa936ab527d2ba5fd967bac1233027";

// ---- the self-test line -------------------------------------------------------------------------------------------

/** Preferences that must be present and exactly this. */
const PREFS_REQUIRED = { contextIsolation: true, sandbox: true, nodeIntegration: false };
/** Preferences that must be this when the program reports them at all. */
const PREFS_IF_PRESENT = {
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  webviewTag: false,
  devTools: false,
  navigateOnDragDrop: false,
};

/** @returns {{ok:boolean, problems:string[], data:object|null}} */
function parseSelfTest(text, exitCode = 0) {
  const problems = [];
  if (exitCode !== 0) problems.push(`the program exited with code ${exitCode}, not 0`);
  let data = null;
  for (const line of String(text).split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object" && "selftest" in v) {
        data = v;
        break;
      }
    } catch {
      /* not the line */
    }
  }
  if (data === null) {
    problems.push("no self-test JSON line in the output");
    return { ok: false, problems, data };
  }
  if (data.selftest !== "ok") problems.push(`selftest is ${JSON.stringify(data.selftest)}, not "ok"${typeof data.why === "string" ? ` (the program says: ${data.why.slice(0, 200)})` : ""}`);
  if (data.page !== "loaded") problems.push(`page is ${JSON.stringify(data.page)}, not "loaded"`);
  if (data.node !== "not_running") problems.push(`node is ${JSON.stringify(data.node)}, a clean machine gives "not_running"`);
  if (data.no_token !== 401) problems.push(`the API answered ${JSON.stringify(data.no_token)} to a request without a token, not 401`);
  if (data.page_script !== true) problems.push(`page_script is ${JSON.stringify(data.page_script)}, not true: the page's own scripts were not seen to run`);
  if (data.page_post !== 403) problems.push(`page_post is ${JSON.stringify(data.page_post)}, not 403: a POST from the page did not reach the token check through the private scheme`);
  if (data.secret_page !== true) problems.push(`secret_page is ${JSON.stringify(data.secret_page)}, not true: the secret window's page (recovery code, passphrase) was not seen to load with its script and its bridge`);
  if (data.ed25519 !== true) problems.push(`ed25519 is ${JSON.stringify(data.ed25519)}, not true: the runtime's known-answer check of the release signature primitive did not pass`);
  const prefs = data.prefs;
  if (prefs === null || typeof prefs !== "object") problems.push("the web preferences were not reported");
  else {
    for (const [k, want] of Object.entries(PREFS_REQUIRED)) if (prefs[k] !== want) problems.push(`web preference ${k} is ${JSON.stringify(prefs[k])}, it must be ${want}`);
    for (const [k, want] of Object.entries(PREFS_IF_PRESENT)) if (k in prefs && prefs[k] !== want) problems.push(`web preference ${k} is ${JSON.stringify(prefs[k])}, it must be ${want}`);
  }
  return { ok: problems.length === 0, problems, data };
}

// ---- parity of live.js under two runtimes -------------------------------------------------------------------------

function childEnv(runtime, parent = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(parent)) {
    if (
      k === "NODE_OPTIONS" ||
      k === "ELECTRON_RUN_AS_NODE" ||
      k === "ETH_RPC_URL" ||
      k === "SOL_RPC_URL" ||
      k === "SOL_RPC_URL_2" ||
      k === "SOL_RPC_URLS" ||
      k === "BTC_API_URL" ||
      k === "BTC_API_FALLBACK_URL" ||
      k === "BTC_NETWORK"
    ) {
      continue;
    }
    env[k] = v;
  }
  env.ETH_RPC_URL = "http://127.0.0.1:1";
  env.SOL_RPC_URL = "http://127.0.0.1:1";
  env.SOL_RPC_URL_2 = "http://127.0.0.1:1";
  // btc/scripts/live.js: a closed loopback port as the primary (it must name /signet/), no fallback, and the default network (signet)
  env.BTC_API_URL = "http://127.0.0.1:1/signet/api";
  env.BTC_API_FALLBACK_URL = "";
  if (runtime === "electron") env.ELECTRON_RUN_AS_NODE = "1";
  return env;
}

function isPlainFile(filePath) {
  try {
    if (typeof filePath !== "string" || filePath.length === 0) return false;
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

/** When liveJs points inside app.asar.unpacked/eth/scripts/live.js, derive its unpacked Solana sibling. */
function inferSolLiveJs(liveJs) {
  if (typeof liveJs !== "string" || !liveJs) return null;
  const m = /^(.*[\\/])?app\.asar\.unpacked([\\/])eth\2scripts\2live\.js$/.exec(liveJs);
  if (!m) return null;
  const sep = m[2];
  return `${m[1] || ""}app.asar.unpacked${sep}sol${sep}scripts${sep}live.js`;
}

/** When liveJs points inside app.asar.unpacked/eth/scripts/live.js, derive its unpacked Bitcoin sibling. */
function inferBtcLiveJs(liveJs) {
  if (typeof liveJs !== "string" || !liveJs) return null;
  const m = /^(.*[\\/])?app\.asar\.unpacked([\\/])eth\2scripts\2live\.js$/.exec(liveJs);
  if (!m) return null;
  const sep = m[2];
  return `${m[1] || ""}app.asar.unpacked${sep}btc${sep}scripts${sep}live.js`;
}

/**
 * The packed equiv-prove beside the installed program: resources/bin/equiv-prove (macOS: <App>/Contents/MacOS/<name> -> Contents/Resources/bin)
 * or resources\\bin\\equiv-prove.exe (Windows: <dir>\\<name>.exe -> <dir>\\resources\\bin, only when that folder exists, so a plain Node binary
 * infers nothing). null for any other path.
 */
function inferEquivProve(electron, { isDir = isPlainDir } = {}) {
  if (typeof electron !== "string" || !electron) return null;
  const mac = /^(.*)\/Contents\/MacOS\/[^/]+$/.exec(electron);
  if (mac) return `${mac[1]}/Contents/Resources/bin/equiv-prove`;
  const win = /^(.*[\\/])[^\\/]+\.exe$/i.exec(electron);
  if (win) {
    const sep = win[1].endsWith("\\") ? "\\" : "/";
    const bin = `${win[1]}resources${sep}bin`;
    if (isDir(bin)) return `${bin}${sep}equiv-prove.exe`;
  }
  return null;
}

function isPlainDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/** The environment of equiv-prove: the parent's, without any RISC0_* variable (RISC0_DEV_MODE above all; image-id needs none of them). */
function equivProveEnv(parent = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(parent)) {
    if (/^RISC0_/i.test(k) || k === "NODE_OPTIONS" || k === "ELECTRON_RUN_AS_NODE") continue;
    env[k] = v;
  }
  return env;
}

/**
 * `equiv-prove image-id`, offline: exit 0 and exactly the pinned EQUIV_IMAGE_ID on stdout (one trailing newline allowed).
 * @returns {{ok:boolean, problems:string[], cases:{name:string, ok:boolean}[]}}
 */
function runEquivProveCheck({ equivProve, spawn = spawnSync, parentEnv = process.env, exists = isPlainFile }) {
  const name = "equiv-prove image-id is the pinned EQUIV_IMAGE_ID";
  const fail = (problem) => ({ ok: false, problems: [problem], cases: [{ name, ok: false }] });
  if (!exists(equivProve)) return fail(`equiv-prove is missing (${equivProve})`);
  const r = spawn(equivProve, ["image-id"], { env: equivProveEnv(parentEnv), encoding: "utf8", timeout: 60000, windowsHide: true });
  if (r.error) return fail(`equiv-prove image-id could not run: ${String(r.error.code || r.error.message)}`);
  if (r.status !== 0) return fail(`equiv-prove image-id exited with ${r.status === null || r.status === undefined ? "no code" : r.status}, it must exit 0`);
  const out = String(r.stdout || "").replace(/\r?\n$/, "");
  if (out !== EQUIV_IMAGE_ID) return fail(`equiv-prove image-id printed ${out.length > 80 ? out.slice(0, 80) + "..." : out}, the pinned EQUIV_IMAGE_ID is ${EQUIV_IMAGE_ID}`);
  return { ok: true, problems: [], cases: [{ name, ok: true }] };
}

function makeScriptRunner({ electron, script, node, spawn, parentEnv, problems, cases }) {
  const run = (runtime, args, input) => {
    const exe = runtime === "electron" ? electron : node;
    const r = spawn(exe, [script, ...args], { input, env: childEnv(runtime, parentEnv), encoding: "utf8", timeout: 60000, windowsHide: true });
    return { code: r.status, out: r.stdout || "", err: r.stderr || "", error: r.error ? String(r.error.code || r.error.message) : null };
  };
  const both = (name, args, input, expect) => {
    const e = run("electron", args, input);
    const n = run("node", args, input);
    const before = problems.length;
    for (const [label, r] of [["the program's binary", e], ["plain Node", n]]) {
      if (r.error) problems.push(`${name}: ${label} did not run (${r.error})`);
      else if (r.code !== expect.code) problems.push(`${name}: ${label} exited ${r.code}, expected ${expect.code}`);
    }
    if (!e.error && !n.error) {
      if (e.code !== n.code) problems.push(`${name}: exit codes differ (${e.code} against ${n.code})`);
      if (e.out !== n.out) problems.push(`${name}: the answers differ between the program's binary and plain Node`);
      if (expect.json !== undefined) {
        try {
          if (JSON.stringify(JSON.parse(e.out)) !== JSON.stringify(expect.json)) problems.push(`${name}: the answer is not the known one`);
        } catch {
          problems.push(`${name}: the answer is not JSON`);
        }
      }
    }
    cases.push({ name, ok: problems.length === before });
    return e;
  };
  return { run, both };
}

/**
 * Offline pipe parity for sol/scripts/live.js under ELECTRON_RUN_AS_NODE=1 vs plain Node.
 * Loading sol/scripts/live.js eagerly loads sol/src/, eth/scripts/poseidon/poseidon2b.js, and equiv/portable/src/.
 *
 * @param {object} p
 * @param {string} p.electron the installed program's binary
 * @param {string} p.solLiveJs sol/scripts/live.js inside the installed program
 * @param {string} [p.node] plain Node
 * @param {Function} [p.spawn] spawnSync, injectable
 * @param {object} [p.parentEnv] environment, injectable
 * @param {Function} [p.exists] plain-file existence check, injectable
 * @returns {{ok:boolean, problems:string[], cases:{name:string, ok:boolean}[]}}
 */
function runSolParity({ electron, solLiveJs, node = process.execPath, spawn = spawnSync, parentEnv = process.env, exists = isPlainFile }) {
  const problems = [];
  const cases = [];

  if (!exists(solLiveJs)) {
    problems.push(`sol/scripts/live.js is missing (${solLiveJs})`);
    cases.push({ name: "sol/scripts/live.js exists", ok: false });
    return { ok: false, problems, cases };
  }
  cases.push({ name: "sol/scripts/live.js exists", ok: true });

  const { run, both } = makeScriptRunner({ electron, script: solLiveJs, node, spawn, parentEnv, problems, cases });

  both("sol address of a key on the stdin pipe", ["address", "--key-stdin"], FIXED_SOL_SEED + "\n", {
    code: 0,
    json: { address: FIXED_SOL_ADDRESS, keySource: "stdin" },
  });

  // keygen --stdout under the program's binary writes JSON to a pipe; its seed goes back in through stdin to both runtimes (never logged)
  const before = problems.length;
  const gen = run("electron", ["keygen", "--stdout"], undefined);
  let parsed = null;
  if (!gen.error && gen.code === 0) {
    try {
      parsed = JSON.parse(gen.out);
    } catch {
      parsed = null;
    }
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.address !== "string" ||
    typeof parsed.seedHex !== "string" ||
    !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(parsed.address) ||
    !/^[0-9a-f]{64}$/.test(parsed.seedHex)
  ) {
    problems.push("sol keygen --stdout under the program's binary did not give a valid address and 64-hex seed on its stdout pipe");
  } else {
    both("sol a key made by keygen --stdout, read back on the stdin pipe", ["address", "--key-stdin", "--expect", parsed.address], parsed.seedHex + "\n", {
      code: 0,
      json: { address: parsed.address, keySource: "stdin", expected: parsed.address, matched: true },
    });
  }
  cases.push({ name: "sol keygen --stdout through a pipe", ok: problems.length === before });

  return { ok: problems.length === 0, problems, cases };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Is this text one Signet/testnet compressed WIF (base58check, version 0xef, 32-byte key, 0x01 flag)? Shape only: never returns or logs the key. */
function isSignetCompressedWif(text) {
  const t = String(text).trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{50,52}$/.test(t)) return false;
  let n = 0n;
  for (const c of t) n = n * 58n + BigInt(B58.indexOf(c));
  const hex = n.toString(16).padStart(76, "0");
  if (hex.length !== 76) return false;
  const bytes = Buffer.from(hex, "hex");
  if (bytes.length !== 38 || bytes[0] !== 0xef || bytes[33] !== 0x01) return false;
  const sum = crypto.createHash("sha256").update(crypto.createHash("sha256").update(bytes.subarray(0, 34)).digest()).digest().subarray(0, 4);
  return Buffer.compare(sum, bytes.subarray(34)) === 0;
}

/**
 * Offline parity for btc/scripts/live.js under ELECTRON_RUN_AS_NODE=1 vs plain Node.
 * Loading btc/scripts/live.js eagerly loads bitcoinjs-lib, ecpair and tiny-secp256k1 (a WebAssembly module: this is the proof it starts under
 * the program's binary) and btc/src/. Two checks, both without a network:
 *   - `address` of the public test-vector HTLC script gives the known address, script and public keys under both runtimes;
 *   - `keygen --out` (a random Signet key made through ecpair and the WebAssembly secp256k1) under both runtimes writes a plain 0600 file that holds
 *     one Signet WIF, answers a well-formed address and public key, and that public key gives the same `address` answer under both runtimes.
 * The keys live in a private temporary folder, are removed in `finally`, and never appear in a problem text.
 *
 * @param {object} p
 * @param {string} p.electron the installed program's binary
 * @param {string} p.btcLiveJs btc/scripts/live.js inside the installed program
 * @param {string} [p.node] plain Node
 * @param {Function} [p.spawn] spawnSync, injectable
 * @param {object} [p.parentEnv] environment, injectable
 * @param {Function} [p.exists] plain-file existence check, injectable
 * @param {string} [p.tmpRoot] where the private temporary folder is made, injectable
 * @returns {{ok:boolean, problems:string[], cases:{name:string, ok:boolean}[]}}
 */
function runBtcParity({ electron, btcLiveJs, node = process.execPath, spawn = spawnSync, parentEnv = process.env, exists = isPlainFile, tmpRoot = os.tmpdir() }) {
  const problems = [];
  const cases = [];

  if (!exists(btcLiveJs)) {
    problems.push(`btc/scripts/live.js is missing (${btcLiveJs})`);
    cases.push({ name: "btc/scripts/live.js exists", ok: false });
    return { ok: false, problems, cases };
  }
  cases.push({ name: "btc/scripts/live.js exists", ok: true });

  const { run, both } = makeScriptRunner({ electron, script: btcLiveJs, node, spawn, parentEnv, problems, cases });
  const addressArgs = (bobPubkey) => ["address", "--hashlock", FIXED_BTC_HASHLOCK, "--alice-pubkey", FIXED_BTC_ALICE_PUBKEY, "--bob-pubkey", bobPubkey, "--locktime", FIXED_BTC_LOCKTIME];

  both("btc address of the public test-vector HTLC script", addressArgs(FIXED_BTC_BOB_PUBKEY), undefined, {
    code: 0,
    json: {
      network: "signet",
      address: FIXED_BTC_ADDRESS,
      scriptPubKey: FIXED_BTC_SCRIPT_PUBKEY,
      witnessScript: FIXED_BTC_WITNESS_SCRIPT,
      hashlock: FIXED_BTC_HASHLOCK,
      alicePubkey: FIXED_BTC_ALICE_PUBKEY,
      bobPubkey: FIXED_BTC_BOB_PUBKEY,
      locktime: Number(FIXED_BTC_LOCKTIME),
      locktimeKind: "height",
    },
  });

  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(tmpRoot, "no1d-btc-parity-"));
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* Windows: the folder is private to the account already */
    }
    const pubkeys = {};
    for (const [runtime, label] of [["electron", "the program's binary"], ["node", "plain Node"]]) {
      const before = problems.length;
      const keyFile = path.join(dir, `${runtime}.wif`);
      const r = run(runtime, ["keygen", "--out", keyFile], undefined);
      let parsed = null;
      if (!r.error && r.code === 0) {
        try {
          parsed = JSON.parse(r.out);
        } catch {
          parsed = null;
        }
      }
      if (!parsed || typeof parsed.address !== "string" || typeof parsed.pubkey !== "string" || !/^tb1q[0-9a-z]{38}$/.test(parsed.address) || !/^0[23][0-9a-f]{64}$/.test(parsed.pubkey)) {
        problems.push(`btc keygen --out under ${label} did not give a Signet tb1q address and a compressed public key`);
      } else {
        pubkeys[runtime] = parsed.pubkey;
        let st = null;
        let text = "";
        try {
          st = fs.lstatSync(keyFile);
          if (st.isFile() && !st.isSymbolicLink()) text = fs.readFileSync(keyFile, "utf8");
        } catch {
          st = null;
        }
        if (!st || !st.isFile() || st.isSymbolicLink()) problems.push(`btc keygen --out under ${label} did not write a plain key file`);
        else if (process.platform !== "win32" && (st.mode & 0o077) !== 0) problems.push(`btc keygen --out under ${label} wrote a key file that group or others can read`);
        else if (!isSignetCompressedWif(text)) problems.push(`btc keygen --out under ${label} wrote a file that is not one Signet WIF`);
      }
      cases.push({ name: `btc keygen --out under ${label}`, ok: problems.length === before });
    }
    // the public key of a key made under the program's binary answers the same HTLC address under both runtimes
    if (pubkeys.electron) {
      both("btc address of a script that holds a key made by keygen", addressArgs(pubkeys.electron), undefined, { code: 0 });
    }
  } catch (e) {
    problems.push(`btc parity could not use a private temporary folder: ${e && e.code ? e.code : "error"}`);
  } finally {
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        problems.push("btc parity could not remove its temporary key folder");
      }
    }
  }

  return { ok: problems.length === 0, problems, cases };
}

/**
 * @param {object} p
 * @param {string} p.electron the installed program's binary
 * @param {string} p.liveJs eth/scripts/live.js inside the installed program (the same file is run under both runtimes)
 * @param {string|null} [p.solLiveJs] optional sol/scripts/live.js inside the installed program
 * @param {string|null} [p.btcLiveJs] optional btc/scripts/live.js inside the installed program
 * @param {string|null} [p.equivProve] optional equiv-prove inside the installed program (resources/bin): `image-id` must print the pinned ImageID
 * @param {string} [p.node] plain Node
 * @param {Function} [p.spawn] spawnSync, injectable
 * @param {object} [p.parentEnv] environment, injectable
 * @param {Function} [p.exists] plain-file existence check for solLiveJs, injectable
 * @returns {{ok:boolean, problems:string[], cases:{name:string, ok:boolean}[]}}
 */
function runParity({ electron, liveJs, solLiveJs = null, btcLiveJs = null, equivProve = null, node = process.execPath, spawn = spawnSync, parentEnv = process.env, exists = isPlainFile, tmpRoot }) {
  const problems = [];
  const cases = [];
  const { run, both } = makeScriptRunner({ electron, script: liveJs, node, spawn, parentEnv, problems, cases });

  both("address of a key on the stdin pipe", ["address", "--key-stdin"], FIXED_KEY + "\n", { code: 0, json: { address: FIXED_ADDRESS, matchesExpected: null } });
  both("sign-message with a key on the stdin pipe", ["sign-message", "--key-stdin", "--message-hex", FIXED_MESSAGE], FIXED_KEY + "\n", {
    code: 0,
    json: { address: FIXED_ADDRESS, signature: FIXED_SIGNATURE },
  });
  both("verify-message of a fixed vector", ["verify-message", "--address", FIXED_ADDRESS, "--message-hex", FIXED_MESSAGE, "--signature", FIXED_SIGNATURE], undefined, {
    code: 0,
    json: { valid: true, recovered: FIXED_ADDRESS },
  });

  // keygen --stdout under the program's binary writes to a pipe; its two lines go back in through another pipe, to both runtimes
  const before = problems.length;
  const gen = run("electron", ["keygen", "--stdout"], undefined);
  const lines = gen.out.split(/\r?\n/).filter((l) => l.length > 0);
  if (gen.error || gen.code !== 0 || lines.length !== 2 || !/^0x[0-9a-fA-F]{40}$/.test(lines[0]) || !/^0x[0-9a-fA-F]{64}$/.test(lines[1])) {
    problems.push("keygen --stdout under the program's binary did not give an address line and a key line on its stdout pipe");
  } else {
    both("a key made by keygen --stdout, read back on the stdin pipe", ["address", "--key-stdin", "--expect", lines[0]], lines[1] + "\n", { code: 0 });
  }
  cases.push({ name: "keygen --stdout through a pipe", ok: problems.length === before });

  if (solLiveJs) {
    const sol = runSolParity({ electron, solLiveJs, node, spawn, parentEnv, exists });
    problems.push(...sol.problems);
    cases.push(...sol.cases);
  }

  if (btcLiveJs) {
    const btc = runBtcParity({ electron, btcLiveJs, node, spawn, parentEnv, exists, ...(tmpRoot ? { tmpRoot } : {}) });
    problems.push(...btc.problems);
    cases.push(...btc.cases);
  }

  if (equivProve) {
    const eq = runEquivProveCheck({ equivProve, spawn, parentEnv, exists });
    problems.push(...eq.problems);
    cases.push(...eq.cases);
  }

  return { ok: problems.length === 0, problems, cases };
}

// ---- command line -------------------------------------------------------------------------------------------------

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function main(argv) {
  const [sub, ...rest] = argv;
  if (sub === "selftest") {
    const file = flag(rest, "--file");
    if (!file) {
      process.stderr.write("usage: startup-check.js selftest --file OUT [--exit-code N]\n");
      return 2;
    }
    const code = Number(flag(rest, "--exit-code") || 0);
    const r = parseSelfTest(fs.readFileSync(file, "utf8"), code);
    if (r.ok) process.stdout.write(`self-test ok: ${JSON.stringify(r.data)}\n`);
    else r.problems.forEach((p) => process.stderr.write(`error: ${p}\n`));
    return r.ok ? 0 : 1;
  }
  if (sub === "parity") {
    const electron = flag(rest, "--electron");
    const liveJs = flag(rest, "--live-js");
    const solLiveJs = flag(rest, "--sol-live-js") || inferSolLiveJs(liveJs);
    const btcLiveJs = flag(rest, "--btc-live-js") || inferBtcLiveJs(liveJs);
    const equivProve = flag(rest, "--equiv-prove") || inferEquivProve(electron);
    if (!electron || !liveJs) {
      process.stderr.write("usage: startup-check.js parity --electron EXE --live-js FILE [--sol-live-js FILE] [--btc-live-js FILE] [--equiv-prove BIN] [--node NODE]\n");
      return 2;
    }
    const r = runParity({ electron, liveJs, solLiveJs, btcLiveJs, equivProve, node: flag(rest, "--node") || process.execPath });
    for (const c of r.cases) process.stdout.write(`${c.ok ? "same" : "DIFFERENT"}: ${c.name}\n`);
    r.problems.forEach((p) => process.stderr.write(`error: ${p}\n`));
    return r.ok ? 0 : 1;
  }
  process.stderr.write("usage: startup-check.js selftest|parity ...\n");
  return 2;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  parseSelfTest,
  runParity,
  runSolParity,
  runBtcParity,
  inferSolLiveJs,
  inferBtcLiveJs,
  inferEquivProve,
  equivProveEnv,
  runEquivProveCheck,
  EQUIV_IMAGE_ID,
  isSignetCompressedWif,
  childEnv,
  FIXED_KEY,
  FIXED_ADDRESS,
  FIXED_MESSAGE,
  FIXED_SIGNATURE,
  FIXED_SOL_SEED,
  FIXED_SOL_ADDRESS,
  FIXED_BTC_HASHLOCK,
  FIXED_BTC_ALICE_PUBKEY,
  FIXED_BTC_BOB_PUBKEY,
  FIXED_BTC_LOCKTIME,
  FIXED_BTC_ADDRESS,
  FIXED_BTC_SCRIPT_PUBKEY,
  FIXED_BTC_WITNESS_SCRIPT,
};
