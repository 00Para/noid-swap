"use strict";
// The stage script (step 4.8, build spec 8.2): the layout of what ships, the require closure of live.js, the checks after npm ci,
// and the runtime manifest. All on small fixture trees under the temp folder; no package manager, no network.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const S = require("../scripts/stage.js");

const SCRIPT = path.join(__dirname, "..", "scripts", "stage.js");
const COMMIT = "c".repeat(40);

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-stage-"));
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
function put(root, rel, text = "x\n") {
  const file = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const LIVE_JS = `const fs = require("fs");\nconst { ethers } = require("ethers");\nconst bsend = require("./bounded-send.js");\nfunction f() { return require("./poseidon/poseidon2b.js"); }\n`;
const POSEIDON_JS = `const path = require("path");\nconst SPEC_DIR = path.resolve(__dirname, "../../../equiv/portable/src");\n`;
const SOL_LIVE_JS = `const fs = require("node:fs");\nconst sol = require("../src/index");\n`;
const SOL_INDEX_JS = `const codec = require("./codec");\nmodule.exports = { codec };\n`;
const SOL_CODEC_JS = `const crypto = require("node:crypto");\nconst poseidon2b = require("../../eth/scripts/poseidon/poseidon2b.js");\n`;
const BTC_LIVE_JS = `const fs = require("fs");\nconst bitcoin = require("bitcoinjs-lib");\nbitcoin.initEccLib(require("tiny-secp256k1"));\nconst htlc = require("../src/htlc");\nconst esplora = require("../src/esplora.js");\n`;
const BTC_HTLC_JS = `const crypto = require("crypto");\nconst { ECPairFactory } = require("ecpair");\nconst { resolveNetwork } = require("./network");\n`;
const BTC_NETWORK_JS = `const bitcoin = require("bitcoinjs-lib");\nmodule.exports = { resolveNetwork: () => bitcoin.networks.testnet };\n`;
const BTC_DEPS = { "bitcoinjs-lib": "^7.0.5", ecpair: "^3.0.2", "tiny-secp256k1": "^2.2.5" };
const BTC_PKG = { name: "noid-swap-btc", version: "0.1.0", private: true, dependencies: BTC_DEPS };
const BTC_LOCK = {
  name: "noid-swap-btc",
  version: "0.1.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "noid-swap-btc", version: "0.1.0", dependencies: BTC_DEPS },
    "node_modules/bitcoinjs-lib": { version: "7.0.5" },
    "node_modules/ecpair": { version: "3.0.2" },
    "node_modules/tiny-secp256k1": { version: "2.2.5" },
    "node_modules/uint8array-tools": { version: "0.0.9" },
  },
};
const RUNTIME_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/ethers": { version: "6.17.0" }, "node_modules/aes-js": { version: "4.0.0-beta.5" } } });

/** A small repository with everything stage() needs. `swap` is the swap-cli artifact folder. */
function makeRepo(root, { liveJs = LIVE_JS, poseidonJs = POSEIDON_JS, solLiveJs = SOL_LIVE_JS, solCodecJs = SOL_CODEC_JS, btcLiveJs = BTC_LIVE_JS, btcHtlcJs = BTC_HTLC_JS, btcPkg = BTC_PKG, btcLock = BTC_LOCK, pkg } = {}) {
  const swap = path.join(root, "swap-dist");
  const repo = path.join(root, "repo");
  put(repo, "desktop/package.json", JSON.stringify(pkg || { name: "no1d-swap", productName: "No1d Swap", version: "0.1.0", main: "main.js", scripts: { test: "x" }, no1d: { updateRepo: null }, devDependencies: { electron: "45.2.3" } }));
  put(repo, "desktop/main.js");
  put(repo, "desktop/preload-secret.js");
  put(repo, "desktop/lib/shell.js");
  put(repo, "desktop/lib/updates.js");
  put(repo, "desktop/lib/README.md");
  put(repo, "desktop/secret/secret.html");
  put(repo, "desktop/secret/secret.js");
  put(repo, "desktop/assets/tray.png");
  put(repo, "desktop/assets/icon.png");
  put(repo, "desktop/build/icon.png");
  put(repo, "desktop/build/icon.ico");
  put(repo, "desktop/tools/recovery.js");
  put(repo, "desktop/test/a.test.js");
  put(repo, "desktop/scripts/stage.js");
  put(repo, "desktop/runtime/package.json", JSON.stringify({ name: "r", private: true, dependencies: { ethers: "6.17.0" } }));
  put(repo, "desktop/runtime/package-lock.json", RUNTIME_LOCK);
  put(repo, "ui/app/server.js");
  put(repo, "ui/app/index.html");
  put(repo, "ui/app/mark.svg");
  put(repo, "ui/app/operator.js");
  put(repo, "ui/app/lib/eth.js", 'const { ethers } = require("../../../eth/node_modules/ethers");\n');
  put(repo, "ui/app/lib/steps/README.md");
  put(repo, "ui/app/lib/steps/lock.js");
  put(repo, "ui/app/vendor/index.js");
  put(repo, "ui/app/fonts/f.woff2");
  put(repo, "ui/app/test/t.test.js");
  put(repo, "ui/app/mock/m.json");
  put(repo, "ui/app/README.md");
  put(repo, "eth/scripts/live.js", liveJs);
  put(repo, "eth/scripts/bounded-send.js", 'const net = require("node:net");\n');
  put(repo, "eth/scripts/poseidon/poseidon2b.js", poseidonJs);
  put(repo, "eth/scripts/poseidon/gen.js");
  put(repo, "eth/scripts/record-fixtures.js");
  put(repo, "eth/artifacts/contracts/HTLC.sol/HTLC.json", "{}");
  put(repo, "eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json", "{}");
  put(repo, "eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json", "{}");
  put(repo, "eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json", "{}");
  put(repo, "eth/artifacts/contracts/HTLC.sol/HTLC.dbg.json", "{}");
  put(repo, "eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.dbg.json", "{}");
  put(repo, "eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.dbg.json", "{}");
  put(repo, "eth/package.json", "{}");
  put(repo, "sol/scripts/live.js", solLiveJs);
  put(repo, "sol/scripts/pin-program.js");
  put(repo, "sol/scripts/validator-e2e.js");
  put(repo, "sol/src/index.js", SOL_INDEX_JS);
  put(repo, "sol/src/codec.js", solCodecJs);
  put(repo, "sol/test/sol.test.js");
  put(repo, "sol/program/Cargo.toml");
  put(repo, "btc/scripts/live.js", btcLiveJs);
  put(repo, "btc/scripts/regtest-e2e.js");
  put(repo, "btc/scripts/demo.js");
  put(repo, "btc/src/htlc.js", btcHtlcJs);
  put(repo, "btc/src/network.js", BTC_NETWORK_JS);
  put(repo, "btc/src/esplora.js", 'const bitcoin = require("bitcoinjs-lib");\n');
  put(repo, "btc/src/index.js", 'module.exports = { ...require("./htlc") };\n');
  put(repo, "btc/test/btc.test.js");
  put(repo, "btc/keys/should-not-ship.wif");
  put(repo, "btc/README.md");
  put(repo, "btc/SAFETY.md");
  put(repo, "btc/package.json", JSON.stringify(btcPkg));
  put(repo, "btc/package-lock.json", JSON.stringify(btcLock));
  for (const f of ["basis_tables.rs", "constants.rs", "lib.rs", "sha256.rs"]) put(repo, `equiv/portable/src/${f}`);
  const exe = Buffer.from("swap-cli program bytes");
  put(swap, "swap-cli.exe", exe);
  fs.writeFileSync(path.join(swap, "swap-cli.exe"), exe);
  put(swap, "swap-cli.exe.sha256", `${sha(exe)}  swap-cli.exe\n`);
  const prove = Buffer.from("equiv-prove program bytes");
  fs.writeFileSync(path.join(swap, "equiv-prove.exe"), prove);
  put(swap, "equiv-prove.exe.sha256", `${sha(prove)}  equiv-prove.exe\n`);
  put(swap, "BUILD-INFO.txt", `commit: ${COMMIT}\n`);
  return { repo, swap, out: path.join(root, "stage"), binOut: path.join(root, "stage-bin") };
}

const listAll = (root, rel = "") =>
  fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listAll(root, rel ? rel + "/" + e.name : e.name) : [rel ? rel + "/" + e.name : e.name])).sort();

const run = (t, extra = {}) => {
  const r = makeRepo(t.dir, extra);
  return { r, result: S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }) };
};

test("stage lays out exactly what ships, and leaves out tests, scripts, mocks and README files", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    assert.deepEqual(listAll(r.out), [
      "btc/package-lock.json",
      "btc/package.json",
      "btc/scripts/live.js",
      "btc/src/esplora.js",
      "btc/src/htlc.js",
      "btc/src/network.js",
      "desktop/assets/icon.png",
      "desktop/assets/tray.png",
      "desktop/lib/shell.js",
      "desktop/lib/updates.js",
      "desktop/main.js",
      "desktop/package.json",
      "desktop/preload-secret.js",
      "desktop/secret/secret.html",
      "desktop/secret/secret.js",
      "desktop/tools/recovery.js",
      "equiv/portable/src/basis_tables.rs",
      "equiv/portable/src/constants.rs",
      "equiv/portable/src/lib.rs",
      "eth/artifacts/contracts/HTLC.sol/HTLC.json",
      "eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json",
      "eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json",
      "eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json",
      "eth/package-lock.json",
      "eth/package.json",
      "eth/scripts/bounded-send.js",
      "eth/scripts/live.js",
      "eth/scripts/poseidon/poseidon2b.js",
      "package.json",
      "sol/scripts/live.js",
      "sol/src/codec.js",
      "sol/src/index.js",
      "ui/app/fonts/f.woff2",
      "ui/app/index.html",
      "ui/app/lib/eth.js",
      "ui/app/lib/steps/lock.js",
      "ui/app/mark.svg",
      "ui/app/operator.js",
      "ui/app/server.js",
      "ui/app/vendor/index.js",
    ]);
    assert.deepEqual(listAll(r.binOut), ["equiv-prove.exe", "swap-cli.exe"]);
  } finally {
    t.done();
  }
});

test("the staged package.json points at desktop/main.js and carries no scripts and no devDependencies", () => {
  const t = tmp();
  try {
    const { r, result } = run(t);
    const pkg = JSON.parse(fs.readFileSync(path.join(r.out, "package.json"), "utf8"));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.out, "desktop", "package.json"), "utf8")), pkg, "desktop/package.json is the same file");
    assert.equal(pkg.main, "desktop/main.js");
    assert.equal(pkg.version, "0.1.0");
    assert.equal(pkg.productName, "No1d Swap");
    assert.deepEqual(pkg.no1d, { updateRepo: null });
    assert.ok(!("scripts" in pkg) && !("devDependencies" in pkg));
    assert.equal(result.version, "0.1.0");
    assert.deepEqual(result.closure, ["eth/scripts/live.js", "eth/scripts/bounded-send.js", "eth/scripts/poseidon/poseidon2b.js"]);
    assert.deepEqual(result.solClosure, ["sol/scripts/live.js", "sol/src/index.js", "sol/src/codec.js"]);
    assert.deepEqual(result.btcClosure, ["btc/scripts/live.js", "btc/src/htlc.js", "btc/src/network.js", "btc/src/esplora.js"]);
  } finally {
    t.done();
  }
});

test("the swap-cli program is copied from the artifact, and is refused when it is not the one its .sha256 names", (ctx) => {
  const t = tmp();
  try {
    const { r } = run(t);
    assert.deepEqual(fs.readFileSync(path.join(r.binOut, "swap-cli.exe")), Buffer.from("swap-cli program bytes"));
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(r.binOut, "swap-cli.exe")).mode & 0o111, 0o111);
    fs.writeFileSync(path.join(r.swap, "swap-cli.exe"), "other bytes");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /hashes to .*its \.sha256 file says/);
    fs.writeFileSync(path.join(r.swap, "swap-cli.exe.sha256"), "not a hash\n");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /sha256 value/);
  } finally {
    t.done();
  }
});

test("the equiv-prove program is copied (executable), from --equiv-prove-dir when given, and is refused when it is missing, empty, or not the one its .sha256 names", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    assert.deepEqual(fs.readFileSync(path.join(r.binOut, "equiv-prove.exe")), Buffer.from("equiv-prove program bytes"));
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(r.binOut, "equiv-prove.exe")).mode & 0o777, 0o755);
    const again = () => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" });
    const prove = path.join(r.swap, "equiv-prove.exe");
    const proveSha = path.join(r.swap, "equiv-prove.exe.sha256");
    const goodSha = fs.readFileSync(proveSha, "utf8");
    fs.rmSync(r.out, { recursive: true, force: true });
    fs.rmSync(r.binOut, { recursive: true, force: true });

    // tampered bytes, a malformed hash line, an empty program and a missing file are each refused, and nothing is written
    fs.writeFileSync(prove, "tampered prover");
    assert.throws(again, /equiv-prove\.exe hashes to .*its \.sha256 file says/);
    fs.writeFileSync(proveSha, "not a hash\n");
    assert.throws(again, /equiv-prove\.exe\.sha256 does not start with a sha256 value/);
    fs.writeFileSync(prove, "");
    fs.writeFileSync(proveSha, `${sha(Buffer.alloc(0))}  equiv-prove.exe\n`);
    assert.throws(again, /equiv-prove\.exe is empty/);
    fs.rmSync(prove);
    assert.throws(again, /required file missing.*equiv-prove\.exe from the equiv-prove job/);
    assert.equal(fs.existsSync(r.out), false, "nothing was staged");
    assert.equal(fs.existsSync(r.binOut), false, "nothing was copied to bin");

    // a prover folder of its own is used instead of swap-cli's; the one next to swap-cli is then not looked at
    const dir = path.join(t.dir, "prove-dist");
    const bytes = Buffer.from("prover from its own job");
    put(dir, "equiv-prove.exe", bytes);
    fs.writeFileSync(path.join(dir, "equiv-prove.exe"), bytes);
    put(dir, "equiv-prove.exe.sha256", `${sha(bytes).toUpperCase()}  equiv-prove.exe\n`);
    S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, equivProveDir: dir, platform: "win" });
    assert.deepEqual(fs.readFileSync(path.join(r.binOut, "equiv-prove.exe")), bytes);
    assert.deepEqual(fs.readFileSync(path.join(r.binOut, "swap-cli.exe")), Buffer.from("swap-cli program bytes"));
    fs.writeFileSync(path.join(dir, "equiv-prove.exe"), "changed");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, equivProveDir: dir, platform: "win" }), /equiv-prove\.exe hashes to/);
    void goodSha;
  } finally {
    t.done();
  }
});

test("the mac program name is swap-cli without an extension; another platform is refused", () => {
  const t = tmp();
  try {
    const r = makeRepo(t.dir);
    fs.renameSync(path.join(r.swap, "swap-cli.exe"), path.join(r.swap, "swap-cli"));
    fs.renameSync(path.join(r.swap, "swap-cli.exe.sha256"), path.join(r.swap, "swap-cli.sha256"));
    fs.renameSync(path.join(r.swap, "equiv-prove.exe"), path.join(r.swap, "equiv-prove"));
    fs.renameSync(path.join(r.swap, "equiv-prove.exe.sha256"), path.join(r.swap, "equiv-prove.sha256"));
    S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "mac" });
    assert.deepEqual(listAll(r.binOut), ["equiv-prove", "swap-cli"]);
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "linux" }), /platform must be win or mac/);
  } finally {
    t.done();
  }
});

test("every required input missing stops the stage, and the output is not written", () => {
  const required = [
    "desktop/package.json",
    "desktop/main.js",
    "desktop/preload-secret.js",
    "desktop/lib",
    "desktop/secret",
    "desktop/assets",
    "desktop/assets/icon.png",
    "desktop/build/icon.png",
    "desktop/build/icon.ico",
    "desktop/tools/recovery.js",
    "desktop/runtime/package.json",
    "desktop/runtime/package-lock.json",
    "ui/app/server.js",
    "ui/app/index.html",
    "ui/app/mark.svg",
    "ui/app/lib",
    "ui/app/vendor",
    "ui/app/fonts",
    "eth/scripts/live.js",
    "sol/scripts/live.js",
    "btc/scripts/live.js",
    "btc/package.json",
    "btc/package-lock.json",
    "eth/artifacts/contracts/HTLC.sol/HTLC.json",
    "eth/artifacts/contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json",
    "eth/artifacts/contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json",
    "eth/artifacts/contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json",
    "equiv/portable/src/basis_tables.rs",
    "equiv/portable/src/constants.rs",
    "equiv/portable/src/lib.rs",
  ];
  for (const rel of required) {
    const t = tmp();
    try {
      const r = makeRepo(t.dir);
      fs.rmSync(path.join(r.repo, ...rel.split("/")), { recursive: true });
      assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /required (file|folder) missing/, rel);
      assert.equal(fs.existsSync(r.out), false, `${rel}: nothing was written`);
    } finally {
      t.done();
    }
  }
  for (const f of ["swap-cli.exe", "swap-cli.exe.sha256", "equiv-prove.exe", "equiv-prove.exe.sha256", "BUILD-INFO.txt"]) {
    const t = tmp();
    try {
      const r = makeRepo(t.dir);
      fs.rmSync(path.join(r.swap, f));
      assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /required file missing/, f);
    } finally {
      t.done();
    }
  }
});

test("live.js requiring a file outside eth/scripts, or one that does not exist, stops the stage", () => {
  let t = tmp();
  try {
    assert.throws(() => run(t, { liveJs: LIVE_JS + 'const x = require("../contracts/other.js");\n' }), /does not exist|outside/);
  } finally {
    t.done();
  }
  t = tmp();
  try {
    const r = makeRepo(t.dir, { liveJs: LIVE_JS + 'const x = require("../package.json");\n' });
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /outside .*scripts/);
  } finally {
    t.done();
  }
  t = tmp();
  try {
    assert.throws(() => run(t, { liveJs: LIVE_JS + 'const x = require("./nope.js");\n' }), /"\.\/nope\.js", which does not exist/);
  } finally {
    t.done();
  }
});

test("sol/scripts/live.js requiring a bare npm package, a file outside sol/scripts+sol/src (not in eth closure), or a missing file stops the stage", () => {
  let t = tmp();
  try {
    assert.throws(() => run(t, { solLiveJs: SOL_LIVE_JS + 'const w = require("@solana/web3.js");\n' }), /not a Node built-in: sol\/ ships no node_modules/);
  } finally {
    t.done();
  }
  t = tmp();
  try {
    assert.throws(() => run(t, { solCodecJs: SOL_CODEC_JS + 'const x = require("../../eth/scripts/record-fixtures.js");\n' }), /outside /);
  } finally {
    t.done();
  }
  t = tmp();
  try {
    assert.throws(() => run(t, { solLiveJs: SOL_LIVE_JS + 'const t = require("../test/sol.test.js");\n' }), /outside /);
  } finally {
    t.done();
  }
  t = tmp();
  try {
    assert.throws(() => run(t, { solCodecJs: SOL_CODEC_JS + 'const x = require("./missing.js");\n' }), /"\.\/missing\.js", which does not exist/);
  } finally {
    t.done();
  }
});

test("btc/scripts/live.js requiring a bare package that is not a dependency, a file outside btc/scripts+btc/src, or a missing file stops the stage", () => {
  const expectStop = (extra, re, label) => {
    const t = tmp();
    try {
      const r = makeRepo(t.dir, extra);
      assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), re, label);
      assert.equal(fs.existsSync(r.out), false, `${label}: nothing was written`);
    } finally {
      t.done();
    }
  };
  expectStop({ btcLiveJs: BTC_LIVE_JS + 'const w = require("left-pad");\n' }, /requires "left-pad", which is neither a Node built-in nor a dependency in package\.json/, "bare, not a dependency");
  expectStop({ btcLiveJs: BTC_LIVE_JS + 'const w = require("@scope/x");\n' }, /requires "@scope\/x", which is neither a Node built-in nor a dependency/, "scoped bare");
  expectStop({ btcLiveJs: BTC_LIVE_JS + 'const w = require("mocha/bin/x");\n' }, /requires "mocha\/bin\/x", which is neither/, "subpath of a package that is not a dependency");
  expectStop({ btcHtlcJs: BTC_HTLC_JS + 'const x = require("../../eth/scripts/live.js");\n' }, /outside /, "a file of eth/");
  expectStop({ btcHtlcJs: BTC_HTLC_JS + 'const x = require("../test/btc.test.js");\n' }, /outside /, "btc/test");
  expectStop({ btcHtlcJs: BTC_HTLC_JS + 'const x = require("./missing.js");\n' }, /"\.\/missing\.js", which does not exist/, "missing file");
  // a subpath of a dependency, and Node built-ins, are fine; the closure order is live.js first
  const t = tmp();
  try {
    const { result } = run(t, { btcHtlcJs: BTC_HTLC_JS + 'const x = require("bitcoinjs-lib/src/script");\nconst y = require("node:crypto");\n' });
    assert.equal(result.btcClosure[0], "btc/scripts/live.js");
  } finally {
    t.done();
  }
});

test("a btc/package.json with devDependencies or without a runtime dependency, or a lock that is not version 3 or does not match, stops the stage", () => {
  const expectStop = (extra, re, label) => {
    const t = tmp();
    try {
      const r = makeRepo(t.dir, extra);
      assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), re, label);
      assert.equal(fs.existsSync(r.out), false, `${label}: nothing was written`);
    } finally {
      t.done();
    }
  };
  expectStop({ btcPkg: { ...BTC_PKG, devDependencies: { mocha: "1.0.0" } } }, /btc\/package\.json has devDependencies/, "devDependencies");
  for (const name of S.BTC_REQUIRED_PACKAGES) {
    const deps = { ...BTC_DEPS };
    delete deps[name];
    expectStop({ btcPkg: { ...BTC_PKG, dependencies: deps } }, new RegExp(`btc/package\\.json does not list ${name} in dependencies`), `without ${name}`);
  }
  expectStop({ btcLock: { ...BTC_LOCK, lockfileVersion: 2 } }, /lockfileVersion must be 3, got 2/, "lockfileVersion 2");
  expectStop({ btcLock: { ...BTC_LOCK, lockfileVersion: undefined } }, /lockfileVersion must be 3/, "no lockfileVersion");
  expectStop({ btcLock: { ...BTC_LOCK, packages: undefined } }, /has no packages/, "no packages");
  expectStop({ btcLock: { ...BTC_LOCK, packages: { ...BTC_LOCK.packages, "": { name: "x", dependencies: { "bitcoinjs-lib": "^7.0.5" } } } } }, /does not match btc\/package\.json dependencies/, "lock root differs");
  // a btc/package.json that is not JSON is an error too, not a crash
  const t = tmp();
  try {
    const r = makeRepo(t.dir);
    fs.writeFileSync(path.join(r.repo, "btc", "package.json"), "{nope");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }));
    assert.equal(fs.existsSync(r.out), false);
  } finally {
    t.done();
  }
});

test("a symbolic link in btc/ (the folder, btc/src, a staged file, package.json) is refused before stage() writes anything", (ctx) => {
  const t = tmp();
  try {
    const r = makeRepo(t.dir);
    const outside = path.join(t.dir, "outside-btc-src");
    put(outside, "htlc.js", BTC_HTLC_JS);
    fs.rmSync(path.join(r.repo, "btc", "src"), { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(r.repo, "btc", "src"), "dir");
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged|resolves outside/);
    assert.equal(fs.existsSync(r.out), false, "btc/src symlink: nothing was written");
  } finally {
    t.done();
  }
  const t2 = tmp();
  try {
    const r = makeRepo(t2.dir);
    const moved = path.join(t2.dir, "outside-btc");
    fs.renameSync(path.join(r.repo, "btc"), moved);
    fs.symlinkSync(moved, path.join(r.repo, "btc"), "dir");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged/);
    assert.equal(fs.existsSync(r.out), false, "btc symlink: nothing was written");
  } finally {
    t2.done();
  }
  for (const leaf of ["btc/package.json", "btc/package-lock.json", "btc/scripts/live.js"]) {
    const t3 = tmp();
    try {
      const r = makeRepo(t3.dir);
      const file = path.join(r.repo, ...leaf.split("/"));
      const copy = path.join(t3.dir, "real-" + path.basename(leaf));
      fs.copyFileSync(file, copy);
      fs.rmSync(file);
      fs.symlinkSync(copy, file);
      assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged/, leaf);
      assert.equal(fs.existsSync(r.out), false, `${leaf}: nothing was written`);
    } finally {
      t3.done();
    }
  }
});

test("the closure follows nested requires, json files and index.js, ignores bare names, and survives a cycle", () => {
  const t = tmp();
  try {
    put(t.dir, "s/a.js", 'require("./b"); require("fs"); require("node:net"); require("ethers");\n');
    put(t.dir, "s/b.js", 'require("./sub"); require("./data.json"); require("./a.js");\n');
    put(t.dir, "s/sub/index.js", "\n");
    put(t.dir, "s/data.json", "{}");
    put(t.dir, "s/unused.js", "\n");
    const got = S.requireClosure(path.join(t.dir, "s", "a.js"), path.join(t.dir, "s")).map((f) => path.relative(path.join(t.dir, "s"), f).split(path.sep).join("/"));
    assert.deepEqual(got, ["a.js", "b.js", "sub/index.js", "data.json"]);
    assert.deepEqual(S.readRequires('require("a"); x = require( \'./b\' ); require(name); // require("c")'), ["a", "./b", "c"]);
  } finally {
    t.done();
  }
});

test("poseidon2b.js reading its Rust files from somewhere else than the stage lays them stops the stage", () => {
  const t = tmp();
  try {
    assert.throws(() => run(t, { poseidonJs: POSEIDON_JS.replace("../../../equiv", "../../equiv") }), /poseidon2b\.js reads/);
  } finally {
    t.done();
  }
  const t2 = tmp();
  try {
    assert.throws(() => run(t2, { poseidonJs: "const SPEC = 1;\n" }), /SPEC_DIR line was not found/);
  } finally {
    t2.done();
  }
});

test("a desktop package.json with dependencies, or without an x.y.z version, stops the stage", () => {
  let t = tmp();
  try {
    assert.throws(() => run(t, { pkg: { name: "n", version: "0.1.0", dependencies: { left: "1.0.0" } } }), /ships no node_modules/);
  } finally {
    t.done();
  }
  t = tmp();
  try {
    assert.throws(() => run(t, { pkg: { name: "n", version: "0.1" } }), /version must be x\.y\.z/);
  } finally {
    t.done();
  }
});

test("a symbolic link in a staged folder is refused", (ctx) => {
  const t = tmp();
  try {
    const r = makeRepo(t.dir);
    try {
      fs.symlinkSync(path.join(r.repo, "ui", "app", "server.js"), path.join(r.repo, "ui", "app", "lib", "link.js"));
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /symbolic link/);
  } finally {
    t.done();
  }
});

test("a leaf symbolic link in sol/src/ is refused before stage() creates or modifies out", (ctx) => {
  const t = tmp();
  try {
    const r = makeRepo(t.dir);
    const outsideCodec = put(t.dir, "outside/codec.js", SOL_CODEC_JS);
    const codecPath = path.join(r.repo, "sol", "src", "codec.js");
    fs.rmSync(codecPath);
    try {
      fs.symlinkSync(outsideCodec, codecPath);
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged/);
    assert.equal(fs.existsSync(r.out), false, "nothing was written to out");
    const sentinel = put(r.out, "sentinel.txt", "keep\n");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged/);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "keep\n", "existing out was not modified");
  } finally {
    t.done();
  }
});

test("a directory symbolic link under sol/src/ (or symlinked sol/) pointing out-of-tree is refused before writing out", (ctx) => {
  const t = tmp();
  try {
    const outsideDir = path.join(t.dir, "outside-dir");
    put(outsideDir, "evil.js", "module.exports = { evil: true };\n");
    const r = makeRepo(t.dir, { solLiveJs: SOL_LIVE_JS + 'const evil = require("../src/sub/evil");\n' });
    try {
      fs.symlinkSync(outsideDir, path.join(r.repo, "sol", "src", "sub"), "dir");
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged/);
    assert.equal(fs.existsSync(r.out), false, "nothing was written to out");
    const sentinel = put(r.out, "sentinel.txt", "keep\n");
    assert.throws(() => S.stage({ repo: r.repo, out: r.out, binOut: r.binOut, swapCliDir: r.swap, platform: "win" }), /is a symbolic link: not staged/);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "keep\n", "existing out was not modified");

    // symlinked sol/ directory itself is also refused before modifying out
    const r2 = makeRepo(path.join(t.dir, "case2"));
    const movedSol = path.join(t.dir, "outside-sol");
    fs.renameSync(path.join(r2.repo, "sol"), movedSol);
    fs.symlinkSync(movedSol, path.join(r2.repo, "sol"), "dir");
    assert.throws(() => S.stage({ repo: r2.repo, out: r2.out, binOut: r2.binOut, swapCliDir: r2.swap, platform: "win" }), /is a symbolic link: not staged/);
    assert.equal(fs.existsSync(r2.out), false, "nothing was written to out when sol/ is a symlink");
  } finally {
    t.done();
  }
});

test("assertNoSymlinkBetween and requireClosure reject symlinks on root, intermediate dirs, entry, and allowExternal", (ctx) => {
  const t = tmp();
  try {
    const root = path.join(t.dir, "root");
    const plain = put(root, "a/b.js", "module.exports = 1;\n");
    const outsideFile = put(t.dir, "ext/x.js", "module.exports = 2;\n");
    S.assertNoSymlinkBetween(root, plain);
    assert.throws(() => S.assertNoSymlinkBetween(root, outsideFile), /lies outside/);

    const rootLink = path.join(t.dir, "root-link");
    const extLink = path.join(t.dir, "ext-link.js");
    try {
      fs.symlinkSync(root, rootLink, "dir");
      fs.symlinkSync(outsideFile, extLink);
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.assertNoSymlinkBetween(rootLink, path.join(rootLink, "a", "b.js")), /is a symbolic link: not staged/);
    // symlinked entry outside root
    assert.throws(() => S.requireClosure(extLink, root), /is a symbolic link: not staged/);
    // symlinked allowExternal target
    const caller = put(root, "caller.js", 'require("../ext-link.js");\n');
    assert.throws(() => S.requireClosure(caller, root, { allowExternal: [extLink] }), /is a symbolic link: not staged/);
  } finally {
    t.done();
  }
});

// ---- checkStage (after npm ci) ----

function installRuntime(out, names = ["ethers", "aes-js"], versions = { ethers: "6.17.0" }) {
  for (const n of names) put(out, `eth/node_modules/${n}/package.json`, JSON.stringify({ name: n, version: versions[n] || "1.0.0" }));
}

const BTC_PACKAGES = ["bitcoinjs-lib", "ecpair", "tiny-secp256k1", "uint8array-tools"];
/** What `npm ci --omit=dev --ignore-scripts` leaves in stage/btc: the locked packages, and tiny-secp256k1's WebAssembly file. */
function installBtcRuntime(out, names = BTC_PACKAGES, { wasm = true } = {}) {
  for (const n of names) put(out, `btc/node_modules/${n}/package.json`, JSON.stringify({ name: n, version: "1.0.0" }));
  if (wasm && names.includes("tiny-secp256k1")) put(out, "btc/node_modules/tiny-secp256k1/lib/secp256k1.wasm", "\0asm-bytes");
}

test("checkStage passes when exactly the locked packages are installed and ethers resolves for the console", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    installRuntime(r.out);
    installBtcRuntime(r.out);
    assert.deepEqual(S.checkStage(r.out), []);
    assert.deepEqual(S.listInstalled(path.join(r.out, "eth", "node_modules")), ["node_modules/aes-js", "node_modules/ethers"]);
    assert.deepEqual(S.listInstalled(path.join(r.out, "btc", "node_modules")), BTC_PACKAGES.map((n) => `node_modules/${n}`));
  } finally {
    t.done();
  }
});

test("checkStage names a missing ethers, a wrong version, an extra package, a missing package and a folder that must not ship", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    assert.ok(S.checkStage(r.out).some((p) => /ethers is missing/.test(p)));
    installRuntime(r.out, ["ethers", "aes-js"], { ethers: "6.16.0" });
    assert.ok(S.checkStage(r.out).some((p) => /ethers is 6\.16\.0 in the stage, 6\.17\.0 is asked for/.test(p)));
    installRuntime(r.out);
    put(r.out, "eth/node_modules/hardhat/package.json", "{}");
    put(r.out, "eth/node_modules/@scope/pkg/package.json", "{}");
    assert.ok(S.checkStage(r.out).some((p) => /node_modules\/hardhat is installed and not in the lock/.test(p)));
    assert.ok(S.checkStage(r.out).some((p) => /node_modules\/@scope\/pkg is installed and not in the lock/.test(p)));
    fs.rmSync(path.join(r.out, "eth", "node_modules", "aes-js"), { recursive: true });
    assert.ok(S.checkStage(r.out).some((p) => /aes-js is in the lock and not installed/.test(p)));
    put(r.out, "ui/app/test/x.js");
    put(r.out, "ui/app/lib/README.md");
    put(r.out, "desktop/scripts/s.js");
    put(r.out, "sol/scripts/stray.js");
    put(r.out, "sol/test/t.js");
    put(r.out, "sol/node_modules/pkg/index.js");
    const problems = S.checkStage(r.out);
    assert.ok(problems.some((p) => /ui\/app\/test is in the stage/.test(p)));
    assert.ok(problems.some((p) => /ui\/app\/lib\/README\.md is in the stage/.test(p)));
    assert.ok(problems.some((p) => /desktop\/scripts is in the stage/.test(p)));
    assert.ok(problems.some((p) => /sol\/scripts\/stray\.js is in the stage but not required by sol\/scripts\/live\.js/.test(p)));
    assert.ok(problems.some((p) => /sol\/test is in the stage/.test(p)));
    assert.ok(problems.some((p) => /sol\/node_modules is in the stage/.test(p)));
    fs.rmSync(path.join(r.out, "sol", "scripts", "live.js"));
    assert.ok(S.checkStage(r.out).some((p) => /stage\/sol\/scripts\/live\.js is missing/.test(p)));
  } finally {
    t.done();
  }
});

test("checkStage (btc): a missing package, a missing or empty WebAssembly file, an extra package and a package missing from the lock are named", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    installRuntime(r.out);
    // npm ci did not run in stage/btc
    let problems = S.checkStage(r.out);
    for (const n of S.BTC_REQUIRED_PACKAGES) assert.ok(problems.some((p) => p.includes(`stage/btc/node_modules/${n} is missing`)), n);
    assert.ok(problems.some((p) => /secp256k1\.wasm is missing or empty/.test(p)));
    assert.ok(problems.some((p) => /btc: node_modules\/uint8array-tools is in the lock and not installed/.test(p)));
    installBtcRuntime(r.out);
    assert.deepEqual(S.checkStage(r.out), []);
    // the WebAssembly file is empty or gone: tiny-secp256k1 cannot start
    fs.writeFileSync(path.join(r.out, "btc", "node_modules", "tiny-secp256k1", "lib", "secp256k1.wasm"), "");
    assert.ok(S.checkStage(r.out).some((p) => /stage\/btc\/node_modules\/tiny-secp256k1\/lib\/secp256k1\.wasm is missing or empty: tiny-secp256k1 cannot start/.test(p)));
    fs.rmSync(path.join(r.out, "btc", "node_modules", "tiny-secp256k1", "lib"), { recursive: true });
    assert.ok(S.checkStage(r.out).some((p) => /secp256k1\.wasm is missing or empty/.test(p)));
    installBtcRuntime(r.out);
    // a dev dependency or a stray package that is not in the lock
    put(r.out, "btc/node_modules/mocha/package.json", "{}");
    put(r.out, "btc/node_modules/@scope/pkg/package.json", "{}");
    problems = S.checkStage(r.out);
    assert.ok(problems.includes("btc: node_modules/mocha is installed and not in the lock"));
    assert.ok(problems.includes("btc: node_modules/@scope/pkg is installed and not in the lock"));
    fs.rmSync(path.join(r.out, "btc", "node_modules", "mocha"), { recursive: true });
    fs.rmSync(path.join(r.out, "btc", "node_modules", "@scope"), { recursive: true });
    fs.rmSync(path.join(r.out, "btc", "node_modules", "ecpair"), { recursive: true });
    problems = S.checkStage(r.out);
    assert.ok(problems.some((p) => p.includes("stage/btc/node_modules/ecpair is missing")));
    assert.ok(problems.includes("btc: node_modules/ecpair is in the lock and not installed"));
  } finally {
    t.done();
  }
});

test("checkStage (btc): live.js missing, a stray script or test folder, a changed require closure and a bad package.json or lock are named", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    installRuntime(r.out);
    installBtcRuntime(r.out);
    assert.deepEqual(S.checkStage(r.out), []);
    put(r.out, "btc/scripts/regtest-e2e.js");
    put(r.out, "btc/src/index.js");
    put(r.out, "btc/test/t.js");
    put(r.out, "btc/keys/k.wif");
    put(r.out, "btc/README.md");
    put(r.out, "btc/SAFETY.md");
    let problems = S.checkStage(r.out);
    assert.ok(problems.includes("btc/scripts/regtest-e2e.js is in the stage but not required by btc/scripts/live.js"));
    assert.ok(problems.includes("btc/src/index.js is in the stage but not required by btc/scripts/live.js"));
    for (const rel of ["btc/test", "btc/keys", "btc/README.md", "btc/SAFETY.md"]) assert.ok(problems.includes(`${rel} is in the stage`), rel);
    for (const rel of ["btc/scripts/regtest-e2e.js", "btc/src/index.js", "btc/test", "btc/keys", "btc/README.md", "btc/SAFETY.md"]) fs.rmSync(path.join(r.out, ...rel.split("/")), { recursive: true });
    assert.deepEqual(S.checkStage(r.out), []);
    // the staged live.js now needs something the stage does not hold, or a bare package that is not a dependency
    const liveFile = path.join(r.out, "btc", "scripts", "live.js");
    const liveText = fs.readFileSync(liveFile, "utf8");
    fs.writeFileSync(liveFile, liveText + 'const nope = require("./nope.js");\n');
    assert.ok(S.checkStage(r.out).some((p) => /stage\/btc: live\.js requires "\.\/nope\.js", which does not exist/.test(p)));
    fs.writeFileSync(liveFile, liveText + 'const bad = require("left-pad");\n');
    assert.ok(S.checkStage(r.out).some((p) => /stage\/btc: live\.js requires "left-pad", which is neither a Node built-in nor a dependency in package\.json/.test(p)));
    fs.writeFileSync(liveFile, liveText);
    // package.json with a devDependency, a lockfile of another version, a lock that does not match
    const pkgFile = path.join(r.out, "btc", "package.json");
    const pkgText = fs.readFileSync(pkgFile, "utf8");
    fs.writeFileSync(pkgFile, JSON.stringify({ ...BTC_PKG, devDependencies: { mocha: "1.0.0" } }));
    assert.ok(S.checkStage(r.out).some((p) => /stage\/btc: btc\/package\.json has devDependencies/.test(p)));
    fs.writeFileSync(pkgFile, pkgText);
    const lockFile = path.join(r.out, "btc", "package-lock.json");
    fs.writeFileSync(lockFile, JSON.stringify({ ...BTC_LOCK, lockfileVersion: 2 }));
    assert.ok(S.checkStage(r.out).some((p) => /stage\/btc: btc\/package-lock\.json: lockfileVersion must be 3, got 2/.test(p)));
    fs.writeFileSync(lockFile, JSON.stringify(BTC_LOCK));
    // missing live.js
    fs.rmSync(liveFile);
    assert.ok(S.checkStage(r.out).includes("stage/btc/scripts/live.js is missing"));
  } finally {
    t.done();
  }
});

test("checkStage (btc) catches a symlinked btc directory", (ctx) => {
  const t = tmp();
  try {
    const { r } = run(t);
    installRuntime(r.out);
    installBtcRuntime(r.out);
    const moved = path.join(t.dir, "outside-btc");
    fs.renameSync(path.join(r.out, "btc"), moved);
    try {
      fs.symlinkSync(moved, path.join(r.out, "btc"), "dir");
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.ok(S.checkStage(r.out).includes("btc is a symbolic link: not staged"));
  } finally {
    t.done();
  }
});

test("checkStage notices when the console no longer reaches ethers through eth/node_modules, or reaches outside the stage", () => {
  const t = tmp();
  try {
    const { r } = run(t);
    installRuntime(r.out);
    fs.writeFileSync(path.join(r.out, "ui", "app", "lib", "eth.js"), 'const e = require("ethers");\n');
    assert.ok(S.checkStage(r.out).some((p) => /no console file reaches ethers/.test(p)));
    fs.writeFileSync(path.join(r.out, "ui", "app", "lib", "eth.js"), 'const e = require("../../../../eth/node_modules/ethers");\n');
    assert.ok(S.checkStage(r.out).some((p) => /outside the stage/.test(p)));
    fs.writeFileSync(path.join(r.out, "ui", "app", "lib", "eth.js"), 'const e = require("../../../eth/node_modules/ethers-missing");\n');
    assert.ok(S.checkStage(r.out).some((p) => /is not in the stage/.test(p)));
  } finally {
    t.done();
  }
});

test("checkStage catches a symlinked sol directory", (ctx) => {
  const t = tmp();
  try {
    const { r } = run(t);
    installRuntime(r.out);
    const movedSol = path.join(t.dir, "outside-sol");
    fs.renameSync(path.join(r.out, "sol"), movedSol);
    try {
      fs.symlinkSync(movedSol, path.join(r.out, "sol"), "dir");
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.ok(S.checkStage(r.out).includes("sol is a symbolic link: not staged"));
  } finally {
    t.done();
  }
});

// ---- the runtime manifest ----

function makeResources(root) {
  const res = path.join(root, "resources");
  put(res, "app.asar", "asar bytes");
  put(res, "app.asar.unpacked/eth/scripts/live.js", "live\n");
  put(res, "app.asar.unpacked/eth/node_modules/ethers/index.js", "ethers\n");
  put(res, "app.asar.unpacked/eth/node_modules/ethers/package.json", JSON.stringify({ name: "ethers", version: "6.17.0" }));
  put(res, "app.asar.unpacked/equiv/portable/src/lib.rs", "rs\n");
  put(res, "app.asar.unpacked/sol/scripts/live.js", "sol-live\n");
  put(res, "app.asar.unpacked/sol/src/codec.js", "sol-codec\n");
  put(res, "app.asar.unpacked/sol/src/index.js", "sol-index\n");
  put(res, "app.asar.unpacked/btc/scripts/live.js", "btc-live\n");
  put(res, "app.asar.unpacked/btc/src/htlc.js", "btc-htlc\n");
  put(res, "app.asar.unpacked/btc/src/network.js", "btc-network\n");
  put(res, "app.asar.unpacked/btc/src/esplora.js", "btc-esplora\n");
  for (const n of ["bitcoinjs-lib", "ecpair", "tiny-secp256k1"]) put(res, `app.asar.unpacked/btc/node_modules/${n}/package.json`, JSON.stringify({ name: n, version: "1.0.0" }));
  put(res, "app.asar.unpacked/btc/node_modules/tiny-secp256k1/lib/secp256k1.wasm", "wasm\n");
  put(res, "bin/swap-cli.exe", "swap-cli\n");
  put(res, "bin/equiv-prove.exe", "equiv-prove\n");
  put(res, "elevate.exe", "outside the two folders\n");
  return res;
}

test("buildManifest lists every file under app.asar.unpacked/ and bin/ with its sha256, sorted, and nothing else", () => {
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    const m = S.buildManifest(res, { version: "0.1.0", commit: COMMIT });
    assert.deepEqual(Object.keys(m), ["v", "program_version", "commit", "files"]);
    assert.equal(m.v, 1);
    assert.equal(m.program_version, "0.1.0");
    assert.equal(m.commit, COMMIT);
    assert.deepEqual(Object.keys(m.files), [
      "app.asar.unpacked/btc/node_modules/bitcoinjs-lib/package.json",
      "app.asar.unpacked/btc/node_modules/ecpair/package.json",
      "app.asar.unpacked/btc/node_modules/tiny-secp256k1/lib/secp256k1.wasm",
      "app.asar.unpacked/btc/node_modules/tiny-secp256k1/package.json",
      "app.asar.unpacked/btc/scripts/live.js",
      "app.asar.unpacked/btc/src/esplora.js",
      "app.asar.unpacked/btc/src/htlc.js",
      "app.asar.unpacked/btc/src/network.js",
      "app.asar.unpacked/equiv/portable/src/lib.rs",
      "app.asar.unpacked/eth/node_modules/ethers/index.js",
      "app.asar.unpacked/eth/node_modules/ethers/package.json",
      "app.asar.unpacked/eth/scripts/live.js",
      "app.asar.unpacked/sol/scripts/live.js",
      "app.asar.unpacked/sol/src/codec.js",
      "app.asar.unpacked/sol/src/index.js",
      "bin/equiv-prove.exe",
      "bin/swap-cli.exe",
    ]);
    assert.equal(m.files["bin/swap-cli.exe"], sha(Buffer.from("swap-cli\n")));
    assert.equal(m.files["bin/equiv-prove.exe"], sha(Buffer.from("equiv-prove\n")));
    assert.equal(m.files["app.asar.unpacked/sol/scripts/live.js"], sha(Buffer.from("sol-live\n")));
    const text = S.serializeManifest(m);
    assert.equal(S.serializeManifest(S.buildManifest(res, { version: "0.1.0", commit: COMMIT })), text, "reproducible");
    assert.deepEqual(S.verifyManifest(res, text), { ok: true, problems: [] });
  } finally {
    t.done();
  }
});

test("verifyManifest: a changed byte, a missing file and an extra file each fail, and name the file", () => {
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    const text = S.serializeManifest(S.buildManifest(res, { version: "0.1.0", commit: COMMIT }));
    fs.appendFileSync(path.join(res, "bin", "swap-cli.exe"), "!");
    assert.deepEqual(S.verifyManifest(res, text).problems, ["changed: bin/swap-cli.exe"]);
    fs.writeFileSync(path.join(res, "bin", "swap-cli.exe"), "swap-cli\n");
    fs.appendFileSync(path.join(res, "app.asar.unpacked", "sol", "src", "codec.js"), "// tamper\n");
    assert.deepEqual(S.verifyManifest(res, text).problems, ["changed: app.asar.unpacked/sol/src/codec.js"]);
    fs.writeFileSync(path.join(res, "app.asar.unpacked", "sol", "src", "codec.js"), "sol-codec\n");
    fs.rmSync(path.join(res, "app.asar.unpacked", "eth", "scripts", "live.js"));
    assert.deepEqual(S.verifyManifest(res, text).problems, ["listed and missing: app.asar.unpacked/eth/scripts/live.js"]);
    put(res, "app.asar.unpacked/eth/scripts/live.js", "live\n");
    put(res, "app.asar.unpacked/sol/src/evil.js", "planted\n");
    assert.deepEqual(S.verifyManifest(res, text).problems, ["present and not listed: app.asar.unpacked/sol/src/evil.js"]);
    fs.rmSync(path.join(res, "app.asar.unpacked", "sol", "src", "evil.js"));
    put(res, "bin/extra.exe", "planted\n");
    assert.deepEqual(S.verifyManifest(res, text).problems, ["present and not listed: bin/extra.exe"]);
    fs.rmSync(path.join(res, "bin", "extra.exe"));
    assert.equal(S.verifyManifest(res, text).ok, true);
    fs.rmSync(path.join(res, "bin"), { recursive: true });
    assert.match(S.verifyManifest(res, text).problems[0], /bin\/ is missing/);
  } finally {
    t.done();
  }
});

test("verifyManifest refuses a manifest that is not JSON, not version 1, or lists a path outside the two folders", () => {
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    assert.deepEqual(S.verifyManifest(res, "nope").problems, ["the manifest is not JSON"]);
    assert.match(S.verifyManifest(res, JSON.stringify({ v: 2, files: {} })).problems[0], /not a version 1/);
    for (const key of ["app.asar/x", "elevate.exe", "bin/../x", "bin//x", "bin\\x", "../bin/x"]) {
      assert.match(S.verifyManifest(res, JSON.stringify({ v: 1, files: { [key]: "0".repeat(64) } })).problems[0], /a path it must not/, key);
    }
  } finally {
    t.done();
  }
});

test("a packed program without ethers, btc packages, sol/scripts/live.js or btc/scripts/live.js gets no manifest, and a manifest that does not list them fails", () => {
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    const text = S.serializeManifest(S.buildManifest(res, { version: "0.1.0", commit: COMMIT }));
    fs.rmSync(path.join(res, "app.asar.unpacked", "eth", "node_modules"), { recursive: true });
    assert.throws(() => S.buildManifest(res, { version: "0.1.0", commit: COMMIT }), /lacks app\.asar\.unpacked\/eth\/node_modules\/ethers\/package\.json \(the builder left it out\)/);
    // a manifest that never listed it (made before this rule, or by hand) fails on its own, not only through the missing files
    const m = JSON.parse(text);
    for (const k of Object.keys(m.files)) if (k.includes("/eth/node_modules/")) delete m.files[k];
    assert.deepEqual(S.verifyManifest(res, JSON.stringify(m)).problems, ["the manifest does not list app.asar.unpacked/eth/node_modules/ethers/package.json, which the program needs"]);
    // missing sol/scripts/live.js is likewise refused by both buildManifest and verifyManifest
    const res2 = makeResources(path.join(t.dir, "r2"));
    fs.rmSync(path.join(res2, "app.asar.unpacked", "sol", "scripts", "live.js"));
    assert.throws(() => S.buildManifest(res2, { version: "0.1.0", commit: COMMIT }), /lacks app\.asar\.unpacked\/sol\/scripts\/live\.js \(the builder left it out\)/);
    const m2 = JSON.parse(text);
    delete m2.files["app.asar.unpacked/sol/scripts/live.js"];
    assert.deepEqual(S.verifyManifest(res2, JSON.stringify(m2)).problems, ["the manifest does not list app.asar.unpacked/sol/scripts/live.js, which the program needs"]);
    // the same for the Bitcoin runtime: a builder that leaves out btc/node_modules (or btc/scripts/live.js) gets no manifest
    for (const rel of [
      "btc/scripts/live.js",
      "btc/node_modules/bitcoinjs-lib/package.json",
      "btc/node_modules/ecpair/package.json",
      "btc/node_modules/tiny-secp256k1/package.json",
    ]) {
      const res3 = makeResources(path.join(t.dir, "r3-" + rel.replace(/\W/g, "_")));
      fs.rmSync(path.join(res3, "app.asar.unpacked", ...rel.split("/")));
      assert.throws(() => S.buildManifest(res3, { version: "0.1.0", commit: COMMIT }), new RegExp(`lacks app\\.asar\\.unpacked/${rel.replace(/[./]/g, (c) => "\\" + c)} \\(the builder left it out\\)`), rel);
      const m3 = JSON.parse(text);
      delete m3.files[`app.asar.unpacked/${rel}`];
      assert.ok(S.verifyManifest(res3, JSON.stringify(m3)).problems.includes(`the manifest does not list app.asar.unpacked/${rel}, which the program needs`), rel);
    }
    // equiv-prove (the receipt verifier) is required under either platform name
    assert.deepEqual(S.REQUIRED_PACKED_ONE_OF, [["bin/equiv-prove", "bin/equiv-prove.exe"]]);
    const res4 = makeResources(path.join(t.dir, "r4"));
    fs.rmSync(path.join(res4, "bin", "equiv-prove.exe"));
    assert.throws(() => S.buildManifest(res4, { version: "0.1.0", commit: COMMIT }), /lacks bin\/equiv-prove or bin\/equiv-prove\.exe \(the builder left it out\)/);
    const m4 = JSON.parse(text);
    delete m4.files["bin/equiv-prove.exe"];
    assert.ok(S.verifyManifest(res4, JSON.stringify(m4)).problems.includes("the manifest does not list bin/equiv-prove or bin/equiv-prove.exe, which the program needs"));
    put(res4, "bin/equiv-prove", "mac-name\n"); // the Mac name satisfies the same requirement
    assert.ok(S.buildManifest(res4, { version: "0.1.0", commit: COMMIT }).files["bin/equiv-prove"]);
    assert.deepEqual(S.REQUIRED_PACKED, [
      "app.asar.unpacked/eth/scripts/live.js",
      "app.asar.unpacked/eth/node_modules/ethers/package.json",
      "app.asar.unpacked/sol/scripts/live.js",
      "app.asar.unpacked/btc/scripts/live.js",
      "app.asar.unpacked/btc/node_modules/bitcoinjs-lib/package.json",
      "app.asar.unpacked/btc/node_modules/ecpair/package.json",
      "app.asar.unpacked/btc/node_modules/tiny-secp256k1/package.json",
    ]);
  } finally {
    t.done();
  }
});

/** The stage side of the packed-runtime checks: sol/ and btc/ as makeResources lays them out in the packed program. */
function stageBtcFixture(stageDir) {
  put(stageDir, "btc/scripts/live.js", "btc-live\n");
  put(stageDir, "btc/src/htlc.js", "btc-htlc\n");
  put(stageDir, "btc/src/network.js", "btc-network\n");
  put(stageDir, "btc/src/esplora.js", "btc-esplora\n");
  put(stageDir, "btc/package.json", "{}\n");
  for (const n of ["bitcoinjs-lib", "ecpair", "tiny-secp256k1"]) put(stageDir, `btc/node_modules/${n}/package.json`, JSON.stringify({ name: n, version: "1.0.0" }));
  put(stageDir, "btc/node_modules/tiny-secp256k1/lib/secp256k1.wasm", "wasm\n");
}

test("checkPackedRuntime: the packed eth/node_modules, sol/ and btc/ must hold exactly what was staged", () => {
  const t = tmp();
  try {
    const stageDir = path.join(t.dir, "stage");
    installRuntime(stageDir);
    stageBtcFixture(stageDir);
    put(stageDir, "sol/scripts/live.js", "sol-live\n");
    put(stageDir, "sol/src/codec.js", "sol-codec\n");
    put(stageDir, "sol/src/index.js", "sol-index\n");
    const res = makeResources(t.dir);
    put(res, "app.asar.unpacked/eth/node_modules/aes-js/package.json", JSON.stringify({ name: "aes-js", version: "1.0.0" }));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), []);
    // a single file left out by the builder (a README) is not a package: still fine
    put(stageDir, "eth/node_modules/ethers/README.md", "readme\n");
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), []);
    fs.rmSync(path.join(res, "app.asar.unpacked", "eth", "node_modules", "aes-js"), { recursive: true });
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["eth/node_modules/aes-js is in the stage and not in the packed program"]);
    put(res, "app.asar.unpacked/eth/node_modules/aes-js/package.json", JSON.stringify({ name: "aes-js", version: "1.0.0" }));
    put(res, "app.asar.unpacked/eth/node_modules/extra/package.json", JSON.stringify({ name: "extra", version: "1.0.0" }));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["eth/node_modules/extra is in the packed program and not in the stage"]);
    fs.rmSync(path.join(res, "app.asar.unpacked", "eth", "node_modules", "extra"), { recursive: true });
    put(res, "app.asar.unpacked/eth/node_modules/ethers/package.json", JSON.stringify({ name: "ethers", version: "6.0.0" }));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["ethers is 6.0.0 in the packed program and 6.17.0 in the stage"]);
    put(res, "app.asar.unpacked/eth/node_modules/ethers/package.json", JSON.stringify({ name: "ethers", version: "6.17.0" }));
    // sol/ parity: missing or extra unpacked sol/ file fails
    fs.rmSync(path.join(res, "app.asar.unpacked", "sol", "src", "codec.js"));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["sol/src/codec.js is in the stage and not in the packed program"]);
    put(res, "app.asar.unpacked/sol/src/codec.js", "sol-codec\n");
    put(res, "app.asar.unpacked/sol/src/extra.js", "stray\n");
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["sol/src/extra.js is in the packed program and not in the stage"]);
    fs.rmSync(path.join(res, "app.asar.unpacked", "sol", "src", "extra.js"));
    // btc/ parity: a package, the WebAssembly file, a script or a source the builder left out (or added) fails
    fs.rmSync(path.join(res, "app.asar.unpacked", "btc", "node_modules", "ecpair"), { recursive: true });
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["btc/node_modules/ecpair is in the stage and not in the packed program"]);
    put(res, "app.asar.unpacked/btc/node_modules/ecpair/package.json", JSON.stringify({ name: "ecpair", version: "1.0.0" }));
    put(res, "app.asar.unpacked/btc/node_modules/mocha/package.json", "{}");
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["btc/node_modules/mocha is in the packed program and not in the stage"]);
    fs.rmSync(path.join(res, "app.asar.unpacked", "btc", "node_modules", "mocha"), { recursive: true });
    fs.rmSync(path.join(res, "app.asar.unpacked", "btc", "node_modules", "tiny-secp256k1", "lib"), { recursive: true });
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["the packed btc/node_modules/tiny-secp256k1/lib/secp256k1.wasm is missing or empty"]);
    put(res, "app.asar.unpacked/btc/node_modules/tiny-secp256k1/lib/secp256k1.wasm", "wasm\n");
    fs.rmSync(path.join(res, "app.asar.unpacked", "btc", "src", "htlc.js"));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["btc/src/htlc.js is in the stage and not in the packed program"]);
    put(res, "app.asar.unpacked/btc/src/htlc.js", "btc-htlc\n");
    put(res, "app.asar.unpacked/btc/scripts/regtest-e2e.js", "stray\n");
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), ["btc/scripts/regtest-e2e.js is in the packed program and not in the stage"]);
    fs.rmSync(path.join(res, "app.asar.unpacked", "btc", "scripts", "regtest-e2e.js"));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), []);
    fs.rmSync(path.join(res, "app.asar.unpacked", "eth", "node_modules"), { recursive: true });
    assert.equal(S.checkPackedRuntime(res, stageDir).length, 2, "both packages missing");
    assert.match(S.checkPackedRuntime(res, path.join(t.dir, "nowhere"))[0], /holds no package/);
  } finally {
    t.done();
  }
});

test("checkPackedRuntime rejects a symlinked sol directory in packed resources or stage", (ctx) => {
  const t = tmp();
  try {
    const stageDir = path.join(t.dir, "stage");
    installRuntime(stageDir);
    stageBtcFixture(stageDir);
    put(stageDir, "sol/scripts/live.js", "sol-live\n");
    put(stageDir, "sol/src/codec.js", "sol-codec\n");
    put(stageDir, "sol/src/index.js", "sol-index\n");
    const res = makeResources(t.dir);
    put(res, "app.asar.unpacked/eth/node_modules/aes-js/package.json", JSON.stringify({ name: "aes-js", version: "1.0.0" }));
    assert.deepEqual(S.checkPackedRuntime(res, stageDir), []);

    // symlinked sol/ inside packed app.asar.unpacked
    const packedSol = path.join(res, "app.asar.unpacked", "sol");
    const movedPackedSol = path.join(t.dir, "outside-packed-sol");
    fs.renameSync(packedSol, movedPackedSol);
    try {
      fs.symlinkSync(movedPackedSol, packedSol, "dir");
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.checkPackedRuntime(res, stageDir), /sol is a symbolic link: a packed program must hold plain files only/);
    fs.rmSync(packedSol);
    fs.renameSync(movedPackedSol, packedSol);

    // symlinked sol/ inside stage
    const stagedSol = path.join(stageDir, "sol");
    const movedStagedSol = path.join(t.dir, "outside-staged-sol");
    fs.renameSync(stagedSol, movedStagedSol);
    fs.symlinkSync(movedStagedSol, stagedSol, "dir");
    assert.throws(() => S.checkPackedRuntime(res, stageDir), /sol is a symbolic link: a packed program must hold plain files only/);
  } finally {
    t.done();
  }
});

test("buildManifest refuses a bad version, a bad commit and a missing folder", () => {
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    assert.throws(() => S.buildManifest(res, { version: "1.0", commit: COMMIT }), /version must be x\.y\.z/);
    assert.throws(() => S.buildManifest(res, { version: "1.0.0", commit: "ABC" }), /40 lower-case hex/);
    assert.throws(() => S.buildManifest(res, { version: "1.0.0", commit: undefined }), /40 lower-case hex/);
    fs.rmSync(path.join(res, "bin"), { recursive: true });
    assert.throws(() => S.buildManifest(res, { version: "1.0.0", commit: COMMIT }), /bin\/ is missing/);
  } finally {
    t.done();
  }
});

test("buildManifest refuses a symbolic link in the packed tree", (ctx) => {
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    try {
      fs.symlinkSync(path.join(res, "bin", "swap-cli.exe"), path.join(res, "bin", "link.exe"));
    } catch {
      ctx.skip("cannot create a symbolic link here");
      return;
    }
    assert.throws(() => S.buildManifest(res, { version: "1.0.0", commit: COMMIT }), /symbolic link/);
  } finally {
    t.done();
  }
});

test("verifyAsar: the manifest inside app.asar must be the one written, and package.json must name desktop/main.js", () => {
  const text = '{"v":1}\n';
  const asarWith = (files) => ({
    extractFile(archive, name) {
      if (!(name in files)) throw new Error("not in archive");
      return Buffer.from(files[name]);
    },
  });
  const pkg = JSON.stringify({ main: "desktop/main.js" });
  assert.deepEqual(S.verifyAsar("a/app.asar", text, asarWith({ "runtime-manifest.json": text, "package.json": pkg })), { ok: true, problems: [] });
  assert.match(S.verifyAsar("a/app.asar", text, asarWith({ "package.json": pkg })).problems[0], /not inside app\.asar/);
  assert.match(S.verifyAsar("a/app.asar", text, asarWith({ "runtime-manifest.json": text + " ", "package.json": pkg })).problems[0], /differs from the manifest/);
  assert.match(S.verifyAsar("a/app.asar", text, asarWith({ "runtime-manifest.json": text, "package.json": JSON.stringify({ main: "main.js" }) })).problems[0], /names main main\.js/);
  assert.match(S.verifyAsar("a/app.asar", text, asarWith({ "runtime-manifest.json": text })).problems[0], /package\.json is not readable/);
});

test("the manifest this script writes is accepted by the shell's own manifest module, and a changed byte is refused by it (when that module exists)", (ctx) => {
  const modFile = path.join(__dirname, "..", "lib", "manifest.js");
  if (!fs.existsSync(modFile)) {
    ctx.skip("desktop/lib/manifest.js is not there yet");
    return;
  }
  const mod = require(modFile);
  if (typeof mod.verify !== "function") {
    ctx.skip("desktop/lib/manifest.js has no verify()");
    return;
  }
  const t = tmp();
  try {
    const res = makeResources(t.dir);
    const text = S.serializeManifest(S.buildManifest(res, { version: "0.1.0", commit: COMMIT }));
    const accepts = (...args) => {
      try {
        const r = mod.verify(...args);
        return r !== false && !(r && typeof r === "object" && r.ok === false);
      } catch {
        return false;
      }
    };
    assert.equal(accepts(res, text), true, "the shell reads what the stage script wrote");
    if (typeof mod.build === "function") assert.equal(mod.build(res, { version: "0.1.0", commit: COMMIT }), text, "and writes the same bytes");
    fs.appendFileSync(path.join(res, "bin", "swap-cli.exe"), "!");
    assert.equal(accepts(res, text), false, "and refuses a changed file");
  } finally {
    t.done();
  }
});

// ---- the command line ----

test("command line: stage, check, manifest and verify-packed, with exit codes", () => {
  const t = tmp();
  try {
    const r = makeRepo(t.dir);
    // without the hosted build's GITHUB_SHA (set on GitHub's machines, where the "no commit given" case below would take it; run 6)
    const base = { ...process.env };
    delete base.GITHUB_SHA;
    const cliEnv = (env, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
    const cli = (...args) => cliEnv(base, ...args);
    const staged = cli("stage", "--repo", r.repo, "--out", r.out, "--bin-out", r.binOut, "--swap-cli-dir", r.swap, "--platform", "win");
    assert.equal(staged.status, 0, staged.stderr);
    assert.match(staged.stdout, /staged version 0\.1\.0/);
    assert.deepEqual(listAll(r.binOut), ["equiv-prove.exe", "swap-cli.exe"]);
    const noProve = cli("stage", "--repo", r.repo, "--out", r.out + "2", "--bin-out", r.binOut + "2", "--swap-cli-dir", r.swap, "--equiv-prove-dir", path.join(t.dir, "nowhere"), "--platform", "win");
    assert.equal(noProve.status, 1, "--equiv-prove-dir names a folder without the program");
    assert.match(noProve.stderr, /equiv-prove\.exe from the equiv-prove job/);
    assert.match(staged.stdout, /btc closure: btc\/scripts\/live\.js, btc\/src\/htlc\.js, btc\/src\/network\.js, btc\/src\/esplora\.js/);
    assert.equal(cli("check", "--out", r.out).status, 1, "ethers is not installed yet");
    installRuntime(r.out);
    const noBtc = cli("check", "--out", r.out);
    assert.equal(noBtc.status, 1, "the Bitcoin packages are not installed yet");
    assert.match(noBtc.stderr, /stage\/btc\/node_modules\/tiny-secp256k1 is missing/);
    installBtcRuntime(r.out);
    assert.equal(cli("check", "--out", r.out).status, 0);
    const res = makeResources(t.dir);
    put(res, "app.asar.unpacked/eth/node_modules/aes-js/package.json", JSON.stringify({ name: "aes-js", version: "1.0.0" }));
    put(res, "app.asar.unpacked/btc/node_modules/uint8array-tools/package.json", JSON.stringify({ name: "uint8array-tools", version: "1.0.0" }));
    const manifest = path.join(t.dir, "m.json");
    assert.equal(cli("manifest", "--resources", res, "--out", manifest, "--version", "0.1.0", "--commit", COMMIT).status, 1, "--stage is required");
    const S_ = ["--stage", r.out];
    assert.equal(cli("manifest", "--resources", res, ...S_, "--out", manifest, "--version", "0.1.0", "--commit", COMMIT).status, 0);
    assert.equal(cli("verify-packed", "--resources", res, "--manifest", manifest).status, 0);
    fs.appendFileSync(path.join(res, "bin", "swap-cli.exe"), "!");
    const bad = cli("verify-packed", "--resources", res, "--manifest", manifest);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /changed: bin\/swap-cli\.exe/);
    fs.writeFileSync(path.join(res, "bin", "swap-cli.exe"), "swap-cli\n");
    fs.appendFileSync(path.join(res, "app.asar.unpacked", "sol", "scripts", "live.js"), "!");
    const badSol = cli("verify-packed", "--resources", res, "--manifest", manifest);
    assert.equal(badSol.status, 1);
    assert.match(badSol.stderr, /changed: app\.asar\.unpacked\/sol\/scripts\/live\.js/);
    fs.writeFileSync(path.join(res, "app.asar.unpacked", "sol", "scripts", "live.js"), "sol-live\n");
    fs.appendFileSync(path.join(res, "app.asar.unpacked", "btc", "scripts", "live.js"), "!");
    const badBtc = cli("verify-packed", "--resources", res, "--manifest", manifest);
    assert.equal(badBtc.status, 1);
    assert.match(badBtc.stderr, /changed: app\.asar\.unpacked\/btc\/scripts\/live\.js/);
    fs.writeFileSync(path.join(res, "app.asar.unpacked", "btc", "scripts", "live.js"), "btc-live\n");
    assert.equal(cli("manifest", "--resources", res, ...S_, "--out", manifest, "--version", "0.1.0").status, 1, "no commit given and GITHUB_SHA unset");
    assert.equal(cliEnv({ ...base, GITHUB_SHA: "not-a-commit" }, "manifest", "--resources", res, ...S_, "--out", manifest, "--version", "0.1.0").status, 1, "GITHUB_SHA bad");
    assert.equal(cliEnv({ ...base, GITHUB_SHA: COMMIT }, "manifest", "--resources", res, ...S_, "--out", manifest, "--version", "0.1.0").status, 0, "GITHUB_SHA is the commit when none is given");
    assert.equal(JSON.parse(fs.readFileSync(manifest, "utf8")).commit, COMMIT);
    // a packed program without a package of the stage gets no manifest, and says which
    fs.rmSync(path.join(res, "app.asar.unpacked", "eth", "node_modules", "aes-js"), { recursive: true });
    const lacking = cli("manifest", "--resources", res, ...S_, "--out", path.join(t.dir, "m2.json"), "--version", "0.1.0", "--commit", COMMIT);
    assert.equal(lacking.status, 1);
    assert.match(lacking.stderr, /eth\/node_modules\/aes-js is in the stage and not in the packed program/);
    assert.equal(fs.existsSync(path.join(t.dir, "m2.json")), false);
    assert.equal(cli("nonsense").status, 2);
    assert.equal(cli("stage", "--repo").status, 1);
  } finally {
    t.done();
  }
});
