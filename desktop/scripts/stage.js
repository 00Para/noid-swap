#!/usr/bin/env node
"use strict";
/*
 * stage.js: lay out what the desktop program ships, check it, and write and check its runtime manifest.
 * Runs on the hosted build machine (the tests of this file use small fixture trees and never run a package manager).
 *
 * The layout mirrors the repository, so live.js, poseidon2b.js and ui/app/lib/eth.js find each other unchanged:
 *
 *   stage/package.json                 from desktop/package.json, "main": "desktop/main.js", no scripts, no devDependencies
 *   stage/desktop/                     main.js, preload-secret.js, lib/, secret/, assets/ (tray icons), tools/ (the recovery tool), a copy of
 *                                      package.json (no test, scripts, runtime, README)
 *   stage/ui/app/                      the console, without test/, mock/ and README files
 *   stage/eth/scripts/                 live.js and every local file it requires, found by following require()
 *   stage/eth/artifacts/contracts/..   HTLC.json, HTLCPoseidonV2.json, HTLCPoseidonERC20.json and HTLCPoseidonERC20V2.json (the compiled contracts)
 *   stage/eth/package.json + lock      from desktop/runtime/ (the workflow then runs npm ci --omit=dev --ignore-scripts there)
 *   stage/sol/scripts/live.js + src/   sol/scripts/live.js and every local file it requires under sol/ (zero npm deps)
 *   stage/btc/scripts + src/           btc/scripts/live.js and every local file it requires under btc/scripts and btc/src
 *   stage/btc/package.json + lock      from btc/ (3 runtime dependencies, no devDependencies, lockfileVersion 3); the workflow then runs
 *                                      npm ci --omit=dev --ignore-scripts there (bitcoinjs-lib, ecpair, tiny-secp256k1 and its WASM)
 *   stage/equiv/portable/src/          basis_tables.rs, constants.rs, lib.rs (poseidon2b.js reads them at run time)
 *   stage-bin/swap-cli(.exe)           from this run's swap-cli job, checked against its .sha256 file
 *   stage-bin/equiv-prove(.exe)        from this run's equiv-prove job (the RISC Zero verifier host), checked against its .sha256 file;
 *                                      --equiv-prove-dir names that folder and defaults to --swap-cli-dir
 *
 * Subcommands:
 *   stage         --repo DIR --out DIR --bin-out DIR --swap-cli-dir DIR [--equiv-prove-dir DIR] [--platform win|mac]
 *   check         --out DIR                       after npm ci: ethers resolves, nothing else was installed
 *   manifest      --resources DIR --stage DIR --out FILE --version V [--commit SHA]
 *                                                 the packed eth/node_modules holds the stage's packages; hash app.asar.unpacked/ and bin/
 *   verify-packed --resources DIR --manifest FILE [--asar FILE]            the packed program holds exactly what the manifest lists
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { isBuiltin } = require("module");

const UNPACKED = "app.asar.unpacked";
const BIN = "bin";
const MANIFEST_NAME = "runtime-manifest.json";

const posix = (p) => p.split(path.sep).join("/");
const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---- copying -----------------------------------------------------------------------------------------------------

/** Copy a tree. `skip(relPosix, isDir)` true leaves an entry out. A symbolic link is an error (a package must not follow one). */
function copyTree(src, dst, skip = () => false, rel = "") {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src).sort(byCodeUnit)) {
    const from = path.join(src, name);
    const to = path.join(dst, name);
    const r = rel ? rel + "/" + name : name;
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) throw new Error(`${from} is a symbolic link: not staged`);
    if (st.isDirectory()) {
      if (!skip(r, true)) copyTree(from, to, skip, r);
    } else if (st.isFile()) {
      if (!skip(r, false)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    } else throw new Error(`${from} is neither a file nor a folder`);
  }
}

function copyFile(from, to) {
  if (fs.lstatSync(from).isSymbolicLink()) throw new Error(`${from} is a symbolic link: not staged`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function mustBeFile(file, what) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`required file missing: ${what} (${file})`);
}
function mustBeDir(dir, what) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`required folder missing: ${what} (${dir})`);
}

/**
 * Reject `target` if it escapes `rootDir`, if any segment from `rootDir` down to `target` (inclusive) is a symbolic
 * link, or if `realpathSync(target)` resolves outside `realpathSync(rootDir)`. Walking downward from `rootDir` keeps
 * macOS `/var` -> `/private/var` ancestors above `rootDir` safe.
 */
function assertNoSymlinkBetween(rootDir, target) {
  const rootAbs = path.resolve(rootDir);
  const targetAbs = path.resolve(target);
  const rel = path.relative(rootAbs, targetAbs);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`${targetAbs} lies outside ${rootAbs}: not staged`);
  }
  let cur = rootAbs;
  if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`${cur} is a symbolic link: not staged`);
  if (rel !== "") {
    for (const seg of rel.split(path.sep)) {
      if (!seg) continue;
      cur = path.join(cur, seg);
      if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`${cur} is a symbolic link: not staged`);
    }
  }
  const realRoot = fs.realpathSync(rootAbs);
  const realTarget = fs.realpathSync(targetAbs);
  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (realTarget !== realRoot && !realTarget.startsWith(realRootPrefix)) {
    throw new Error(`${targetAbs} resolves outside ${rootAbs}: not staged`);
  }
}

// ---- the require closure of live.js --------------------------------------------------------------------------------

/** The string-literal arguments of require(...) in a source text. */
function readRequires(text) {
  return [...text.matchAll(/\brequire\(\s*(["'])([^"'\n]+)\1\s*\)/g)].map((m) => m[2]);
}

function resolveLocal(fromDir, spec) {
  const base = path.resolve(fromDir, spec);
  for (const c of [base, base + ".js", base + ".json", path.join(base, "index.js")]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

/**
 * Follow the local (relative) requires of `entry`. Every one must resolve to a file inside `root` (or one of `root`
 * if an array of directories is passed), unless listed in `opts.allowExternal` (already-staged files).
 * Bare names ("fs", "node:net", "ethers") are not followed; with `opts.forbidBareNonBuiltin: true`, any bare name
 * that is not a Node built-in throws. Returns absolute paths, the entry first.
 */
function requireClosure(entry, root, opts = {}) {
  const roots = (Array.isArray(root) ? root : [root]).map((r) => path.resolve(r));
  const rootLabel = Array.isArray(root) ? root.join(", ") : root;
  const rootOf = (f) => roots.find((r) => f === r || f.startsWith(r + path.sep)) || null;
  const allowExternal = new Set((opts.allowExternal || []).map((f) => path.resolve(f)));
  const forbidBareNonBuiltin = opts.forbidBareNonBuiltin === true;
  // bare package names that are allowed anyway (btc/: the dependencies of btc/package.json); only meaningful with forbidBareNonBuiltin
  const allowBare = new Set(opts.allowBare || []);
  const seen = new Set();
  const order = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    order.push(file);
    if (!file.endsWith(".js")) return;
    for (const spec of readRequires(fs.readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".")) {
        if (forbidBareNonBuiltin && !isBuiltin(spec)) {
          const pkgName = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
          if (!allowBare.has(pkgName)) {
            throw new Error(
              allowBare.size > 0
                ? `${path.basename(file)} requires "${spec}", which is neither a Node built-in nor a dependency in package.json: only its locked packages ship`
                : `${path.basename(file)} requires "${spec}", which is not a Node built-in: sol/ ships no node_modules`
            );
          }
        }
        continue;
      }
      const target = resolveLocal(path.dirname(file), spec);
      if (target === null) throw new Error(`${path.basename(file)} requires "${spec}", which does not exist`);
      const targetRoot = rootOf(target);
      if (targetRoot) {
        assertNoSymlinkBetween(targetRoot, target);
        visit(target);
      } else if (allowExternal.has(target)) {
        if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`${target} is a symbolic link: not staged`);
        continue;
      } else {
        throw new Error(`${path.basename(file)} requires "${spec}", which lies outside ${rootLabel}: it would not be staged`);
      }
    }
  };
  const entryAbs = path.resolve(entry);
  const entryRoot = rootOf(entryAbs);
  if (entryRoot) assertNoSymlinkBetween(entryRoot, entryAbs);
  else if (fs.lstatSync(entryAbs).isSymbolicLink()) throw new Error(`${entryAbs} is a symbolic link: not staged`);
  visit(entryAbs);
  return order;
}

/** poseidon2b.js reads three Rust files at run time, from a folder it names itself. Return that folder, resolved. */
function poseidonSpecDir(poseidonFile) {
  const m = /SPEC_DIR\s*=\s*path\.resolve\(\s*__dirname\s*,\s*"([^"]+)"\s*\)/.exec(fs.readFileSync(poseidonFile, "utf8"));
  if (!m) throw new Error("poseidon2b.js: the SPEC_DIR line was not found; the stage script must be updated with it");
  return path.resolve(path.dirname(poseidonFile), m[1]);
}

// ---- btc/ runtime packages -----------------------------------------------------------------------------------------

// The packages btc/scripts/live.js cannot run without; btc/package.json must list them, and the stage must hold them after npm ci.
const BTC_REQUIRED_PACKAGES = ["bitcoinjs-lib", "ecpair", "tiny-secp256k1"];
// tiny-secp256k1 is WebAssembly: without this file it fails at require() time (also under ELECTRON_RUN_AS_NODE=1).
const BTC_WASM = ["tiny-secp256k1", "lib", "secp256k1.wasm"];

/** Read btc/package.json + package-lock.json (in `btcDir`): three runtime dependencies at least, no devDependencies, lockfileVersion 3. */
function readBtcRuntime(btcDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(btcDir, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(btcDir, "package-lock.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies || {}).sort(byCodeUnit);
  for (const need of BTC_REQUIRED_PACKAGES) if (!deps.includes(need)) throw new Error(`btc/package.json does not list ${need} in dependencies`);
  if (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0) throw new Error("btc/package.json has devDependencies: the program ships runtime packages only");
  if (lock.lockfileVersion !== 3) throw new Error(`btc/package-lock.json: lockfileVersion must be 3, got ${lock.lockfileVersion}`);
  if (!lock.packages || typeof lock.packages !== "object") throw new Error("btc/package-lock.json has no packages");
  const rootDeps = Object.keys((lock.packages[""] && lock.packages[""].dependencies) || {}).sort(byCodeUnit);
  if (JSON.stringify(rootDeps) !== JSON.stringify(deps)) throw new Error("btc/package-lock.json does not match btc/package.json dependencies: run npm install in btc/");
  return { deps, lock };
}

// ---- the staged tree -----------------------------------------------------------------------------------------------

const ARTIFACT_FILES = [
  "contracts/HTLC.sol/HTLC.json",
  "contracts/HTLCPoseidonV2.sol/HTLCPoseidonV2.json",
  "contracts/HTLCPoseidonERC20.sol/HTLCPoseidonERC20.json",
  "contracts/HTLCPoseidonERC20V2.sol/HTLCPoseidonERC20V2.json",
];
const SPEC_FILES = ["basis_tables.rs", "constants.rs", "lib.rs"];

function swapCliNames(platform) {
  if (platform === "win") return { exe: "swap-cli.exe", equivExe: "equiv-prove.exe" };
  if (platform === "mac") return { exe: "swap-cli", equivExe: "equiv-prove" };
  throw new Error(`platform must be win or mac, got ${platform}`);
}

/**
 * A program that a build job hashed: `dir/name` exists, is not empty, and hashes to the value `dir/name.sha256` starts with.
 * `what` names the job in the messages. Throws on the first thing wrong.
 */
function checkHashedProgram(dir, name, what) {
  mustBeFile(path.join(dir, name), `${name} from the ${what} job`);
  mustBeFile(path.join(dir, name + ".sha256"), `${name}.sha256 from the ${what} job`);
  const shaLine = fs.readFileSync(path.join(dir, name + ".sha256"), "utf8").trim().split(/\s+/)[0].toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(shaLine)) throw new Error(`${name}.sha256 does not start with a sha256 value`);
  const gotSha = sha256File(path.join(dir, name));
  if (gotSha !== shaLine) throw new Error(`${name} hashes to ${gotSha}, its .sha256 file says ${shaLine}`);
  if (fs.statSync(path.join(dir, name)).size === 0) throw new Error(`${name} is empty`);
}

/** Lay the program out. Returns what was staged. Throws on the first missing or unexpected thing. */
function stage({ repo, out, binOut, swapCliDir, equivProveDir, platform }) {
  const R = (...p) => path.join(repo, ...p);
  const { exe, equivExe } = swapCliNames(platform);
  // equiv-prove comes from its own job's folder; without one it is looked for next to swap-cli
  const proveDir = equivProveDir || swapCliDir;

  // required inputs, all of them, before anything is written
  mustBeFile(R("desktop", "package.json"), "desktop/package.json");
  mustBeFile(R("desktop", "main.js"), "desktop/main.js");
  mustBeFile(R("desktop", "preload-secret.js"), "desktop/preload-secret.js");
  mustBeDir(R("desktop", "lib"), "desktop/lib");
  mustBeDir(R("desktop", "secret"), "desktop/secret");
  mustBeDir(R("desktop", "assets"), "desktop/assets");
  // the icons: the window icon is staged with the assets; the builder reads build/ from the project folder, so a missing one would
  // otherwise only show as the default icon on the finished program
  mustBeFile(R("desktop", "assets", "icon.png"), "desktop/assets/icon.png (the window icon)");
  mustBeFile(R("desktop", "build", "icon.png"), "desktop/build/icon.png (the Mac icon)");
  mustBeFile(R("desktop", "build", "icon.ico"), "desktop/build/icon.ico (the Windows icon)");
  mustBeFile(R("desktop", "tools", "recovery.js"), "desktop/tools/recovery.js");
  mustBeFile(R("desktop", "runtime", "package.json"), "desktop/runtime/package.json");
  mustBeFile(R("desktop", "runtime", "package-lock.json"), "desktop/runtime/package-lock.json");
  mustBeFile(R("ui", "app", "server.js"), "ui/app/server.js");
  mustBeFile(R("ui", "app", "index.html"), "ui/app/index.html");
  mustBeFile(R("ui", "app", "mark.svg"), "ui/app/mark.svg");
  mustBeDir(R("ui", "app", "lib"), "ui/app/lib");
  mustBeDir(R("ui", "app", "vendor"), "ui/app/vendor");
  mustBeDir(R("ui", "app", "fonts"), "ui/app/fonts");
  mustBeFile(R("eth", "scripts", "live.js"), "eth/scripts/live.js");
  mustBeFile(R("sol", "scripts", "live.js"), "sol/scripts/live.js");
  mustBeFile(R("btc", "scripts", "live.js"), "btc/scripts/live.js");
  mustBeFile(R("btc", "package.json"), "btc/package.json");
  mustBeFile(R("btc", "package-lock.json"), "btc/package-lock.json");
  for (const a of ARTIFACT_FILES) mustBeFile(R("eth", "artifacts", ...a.split("/")), `eth/artifacts/${a} (run npx hardhat compile in eth/)`);
  for (const f of SPEC_FILES) mustBeFile(R("equiv", "portable", "src", f), `equiv/portable/src/${f}`);
  mustBeFile(path.join(swapCliDir, exe), `${exe} from the swap-cli job`);
  mustBeFile(path.join(swapCliDir, exe + ".sha256"), `${exe}.sha256 from the swap-cli job`);
  mustBeFile(path.join(swapCliDir, "BUILD-INFO.txt"), "BUILD-INFO.txt from the swap-cli job");

  // the swap-cli program must be the one its job hashed, and so must the equiv-prove program (the verifier of Alice's receipt)
  checkHashedProgram(swapCliDir, exe, "swap-cli");
  checkHashedProgram(proveDir, equivExe, "equiv-prove");

  // eth/scripts: the closure of live.js, confined to eth/scripts
  assertNoSymlinkBetween(repo, R("eth"));
  assertNoSymlinkBetween(repo, R("sol"));
  assertNoSymlinkBetween(repo, R("btc"));
  const scriptsRoot = R("eth", "scripts");
  const closure = requireClosure(R("eth", "scripts", "live.js"), scriptsRoot);
  const poseidonFile = R("eth", "scripts", "poseidon", "poseidon2b.js");
  if (fs.existsSync(poseidonFile)) {
    const want = R("equiv", "portable", "src");
    // live.js requires poseidon2b.js inside a function; if that ever changes, the file is still staged
    for (const f of requireClosure(poseidonFile, scriptsRoot)) if (!closure.includes(f)) closure.push(f);
    const dir = poseidonSpecDir(poseidonFile);
    if (path.resolve(dir) !== path.resolve(want)) throw new Error(`poseidon2b.js reads ${dir}, the stage lays the Rust files at ${want}`);
  }

  // sol/: the closure of sol/scripts/live.js, confined to sol/scripts and sol/src (plus already-staged files in the
  // eth/scripts closure, e.g. poseidon2b.js) with zero third-party npm dependencies (Node built-ins only).
  const solRoot = R("sol");
  const solClosure = requireClosure(R("sol", "scripts", "live.js"), [R("sol", "scripts"), R("sol", "src")], {
    allowExternal: closure,
    forbidBareNonBuiltin: true,
  });

  // btc/: the closure of btc/scripts/live.js, confined to btc/scripts and btc/src; the only bare packages are btc/package.json's dependencies
  const btcRoot = R("btc");
  const btcRuntime = readBtcRuntime(btcRoot);
  const btcClosure = requireClosure(R("btc", "scripts", "live.js"), [R("btc", "scripts"), R("btc", "src")], {
    forbidBareNonBuiltin: true,
    allowBare: btcRuntime.deps,
  });

  for (const f of closure) assertNoSymlinkBetween(repo, f);
  for (const f of solClosure) assertNoSymlinkBetween(repo, f);
  for (const f of btcClosure) assertNoSymlinkBetween(repo, f);
  assertNoSymlinkBetween(repo, R("btc", "package.json"));
  assertNoSymlinkBetween(repo, R("btc", "package-lock.json"));

  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(binOut, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  // stage/package.json
  const pkg = JSON.parse(fs.readFileSync(R("desktop", "package.json"), "utf8"));
  if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) throw new Error("desktop/package.json has dependencies: the program ships no node_modules of its own");
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error("desktop/package.json: version must be x.y.z");
  const staged = { ...pkg, main: "desktop/main.js" };
  delete staged.scripts;
  delete staged.devDependencies;
  delete staged.build;
  fs.writeFileSync(path.join(out, "package.json"), JSON.stringify(staged, null, 2) + "\n");
  // the program reads its own package.json (version, update repository) as ./package.json from desktop/ in the repository; the same
  // file at the same place keeps that path valid in the staged tree
  fs.mkdirSync(path.join(out, "desktop"), { recursive: true });
  fs.writeFileSync(path.join(out, "desktop", "package.json"), JSON.stringify(staged, null, 2) + "\n");

  // desktop/
  const skipDesktop = (rel) => rel === "README.md" || rel.endsWith("/README.md") || rel.endsWith(".DS_Store");
  copyFile(R("desktop", "main.js"), path.join(out, "desktop", "main.js"));
  copyFile(R("desktop", "preload-secret.js"), path.join(out, "desktop", "preload-secret.js"));
  copyTree(R("desktop", "lib"), path.join(out, "desktop", "lib"), skipDesktop);
  copyTree(R("desktop", "secret"), path.join(out, "desktop", "secret"), skipDesktop);
  copyTree(R("desktop", "assets"), path.join(out, "desktop", "assets"), skipDesktop);
  copyTree(R("desktop", "tools"), path.join(out, "desktop", "tools"), skipDesktop);

  // ui/app/
  copyTree(R("ui", "app"), path.join(out, "ui", "app"), (rel, isDir) => {
    if (isDir && (rel === "test" || rel === "mock")) return true;
    return !isDir && (rel === "README.md" || rel.endsWith("/README.md") || rel.endsWith(".DS_Store"));
  });

  // eth/scripts/ (the closure only) and the compiled contracts
  for (const f of closure) copyFile(f, path.join(out, "eth", "scripts", path.relative(scriptsRoot, f)));
  for (const a of ARTIFACT_FILES) copyFile(R("eth", "artifacts", ...a.split("/")), path.join(out, "eth", "artifacts", ...a.split("/")));
  copyFile(R("desktop", "runtime", "package.json"), path.join(out, "eth", "package.json"));
  copyFile(R("desktop", "runtime", "package-lock.json"), path.join(out, "eth", "package-lock.json"));

  // sol/ (the closure of sol/scripts/live.js only: sol/scripts/... and sol/src/...)
  for (const f of solClosure) copyFile(f, path.join(out, "sol", path.relative(solRoot, f)));

  // btc/ (the closure of btc/scripts/live.js, then the package files the workflow runs npm ci from)
  for (const f of btcClosure) copyFile(f, path.join(out, "btc", path.relative(btcRoot, f)));
  copyFile(R("btc", "package.json"), path.join(out, "btc", "package.json"));
  copyFile(R("btc", "package-lock.json"), path.join(out, "btc", "package-lock.json"));

  // equiv/portable/src/
  for (const f of SPEC_FILES) copyFile(R("equiv", "portable", "src", f), path.join(out, "equiv", "portable", "src", f));

  // swap-cli and equiv-prove (both land in resources/bin)
  copyFile(path.join(swapCliDir, exe), path.join(binOut, exe));
  fs.chmodSync(path.join(binOut, exe), 0o755);
  copyFile(path.join(proveDir, equivExe), path.join(binOut, equivExe));
  fs.chmodSync(path.join(binOut, equivExe), 0o755);

  return {
    version: pkg.version,
    closure: closure.map((f) => posix(path.relative(repo, f))),
    solClosure: solClosure.map((f) => posix(path.relative(repo, f))),
    btcClosure: btcClosure.map((f) => posix(path.relative(repo, f))),
    exe,
    equivExe,
  };
}

/** Walk node_modules: the package keys ("node_modules/a", "node_modules/@s/b", "node_modules/a/node_modules/c") that are installed. */
function listInstalled(nodeModulesDir, prefix = "node_modules") {
  const found = [];
  if (!fs.existsSync(nodeModulesDir)) return found;
  for (const name of fs.readdirSync(nodeModulesDir).sort(byCodeUnit)) {
    if (name === ".bin" || name === ".package-lock.json" || name.startsWith(".")) continue;
    const dir = path.join(nodeModulesDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const pkgDirs = name.startsWith("@") ? fs.readdirSync(dir).sort(byCodeUnit).map((n) => [path.join(dir, n), `${prefix}/${name}/${n}`]) : [[dir, `${prefix}/${name}`]];
    for (const [d, key] of pkgDirs) {
      if (!fs.existsSync(path.join(d, "package.json"))) continue;
      found.push(key);
      found.push(...listInstalled(path.join(d, "node_modules"), key + "/node_modules"));
    }
  }
  return found;
}

/** After `npm ci --omit=dev --ignore-scripts` in stage/eth: ethers resolves for both its users, and exactly the locked packages are there. */
function checkStage(out) {
  const problems = [];
  const S = (...p) => path.join(out, ...p);
  const runtimePkg = JSON.parse(fs.readFileSync(S("eth", "package.json"), "utf8"));
  const wantVersion = runtimePkg.dependencies && runtimePkg.dependencies.ethers;
  const ethersPkg = S("eth", "node_modules", "ethers", "package.json");
  if (!fs.existsSync(ethersPkg)) problems.push("stage/eth/node_modules/ethers is missing (npm ci did not run, or failed)");
  else {
    const v = JSON.parse(fs.readFileSync(ethersPkg, "utf8")).version;
    if (v !== wantVersion) problems.push(`ethers is ${v} in the stage, ${wantVersion} is asked for`);
  }
  // ui/app/lib/eth.js (and any other staged console file) reaches ethers through a relative path into eth/node_modules
  const consoleDir = S("ui", "app");
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".js") ? [path.join(dir, e.name)] : []));
  let ethUsers = 0;
  for (const file of walk(consoleDir)) {
    for (const spec of readRequires(fs.readFileSync(file, "utf8"))) {
      if (!spec.startsWith(".") || !/node_modules/.test(spec)) continue;
      ethUsers += 1;
      const target = path.resolve(path.dirname(file), spec);
      if (!target.startsWith(path.resolve(out) + path.sep)) problems.push(`${posix(path.relative(out, file))} requires ${spec}, which lies outside the stage`);
      else if (!fs.existsSync(target)) problems.push(`${posix(path.relative(out, file))} requires ${spec}, which is not in the stage`);
    }
  }
  if (ethUsers === 0) problems.push("no console file reaches ethers through eth/node_modules: the layout this check expects has changed");
  // exactly the locked packages
  const lock = JSON.parse(fs.readFileSync(S("eth", "package-lock.json"), "utf8"));
  const want = Object.keys(lock.packages).filter((k) => k !== "");
  const have = listInstalled(S("eth", "node_modules"));
  for (const k of want) if (!have.includes(k)) problems.push(`${k} is in the lock and not installed`);
  for (const k of have) if (!want.includes(k)) problems.push(`${k} is installed and not in the lock`);
  // sol/: sol/scripts/live.js is present, resolves cleanly with zero npm dependencies, and has no stray files
  const stagedSolDir = S("sol");
  const stagedSolLive = S("sol", "scripts", "live.js");
  let solIsSymlink = false;
  try {
    solIsSymlink = fs.lstatSync(stagedSolDir).isSymbolicLink();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (solIsSymlink) {
    problems.push("sol is a symbolic link: not staged");
  } else if (!fs.existsSync(stagedSolLive)) {
    problems.push("stage/sol/scripts/live.js is missing");
  } else {
    try {
      const stagedEthScripts = S("eth", "scripts");
      const stagedEthClosure = fs.existsSync(S("eth", "scripts", "live.js")) ? requireClosure(S("eth", "scripts", "live.js"), stagedEthScripts) : [];
      const stagedPoseidon = S("eth", "scripts", "poseidon", "poseidon2b.js");
      if (fs.existsSync(stagedPoseidon)) {
        for (const f of requireClosure(stagedPoseidon, stagedEthScripts)) if (!stagedEthClosure.includes(f)) stagedEthClosure.push(f);
      }
      const stagedSolClosure = requireClosure(stagedSolLive, [S("sol", "scripts"), S("sol", "src")], {
        allowExternal: stagedEthClosure,
        forbidBareNonBuiltin: true,
      });
      const expectedSol = new Set(stagedSolClosure.map((f) => posix(path.relative(out, f))));
      const actualSol = [];
      walkFiles(out, "sol", actualSol);
      for (const rel of actualSol.sort(byCodeUnit)) {
        if (!expectedSol.has(rel)) problems.push(`${rel} is in the stage but not required by sol/scripts/live.js`);
      }
    } catch (e) {
      problems.push(`stage/sol: ${e.message}`);
    }
  }
  // btc/: live.js and its closure only (no stray script), then exactly the locked packages with the tiny-secp256k1 WebAssembly file
  problems.push(...checkStagedBtc(out));
  // nothing that must not ship
  for (const rel of ["desktop/test", "desktop/scripts", "desktop/runtime", "desktop/stage", "ui/app/test", "ui/app/mock", "sol/test", "sol/program", "sol/node_modules", "btc/test", "btc/keys", "btc/README.md", "btc/SAFETY.md"]) {
    if (fs.existsSync(S(...rel.split("/")))) problems.push(`${rel} is in the stage`);
  }
  const readmes = [];
  const findReadmes = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) findReadmes(path.join(dir, e.name));
      else if (e.name === "README.md") readmes.push(path.join(dir, e.name));
    }
  };
  findReadmes(S("ui", "app"));
  for (const f of readmes) problems.push(`${posix(path.relative(out, f))} is in the stage`);
  return problems;
}

/** The btc/ half of `check`: after `npm ci --omit=dev --ignore-scripts` in stage/btc. Returns problems. */
function checkStagedBtc(out) {
  const problems = [];
  const S = (...p) => path.join(out, ...p);
  const stagedBtcDir = S("btc");
  const stagedBtcLive = S("btc", "scripts", "live.js");
  let isSymlink = false;
  try {
    isSymlink = fs.lstatSync(stagedBtcDir).isSymbolicLink();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (isSymlink) return ["btc is a symbolic link: not staged"];
  if (!fs.existsSync(stagedBtcLive)) return ["stage/btc/scripts/live.js is missing"];
  let runtime;
  try {
    runtime = readBtcRuntime(stagedBtcDir);
  } catch (e) {
    return [`stage/btc: ${e.message}`];
  }
  try {
    const closure = requireClosure(stagedBtcLive, [S("btc", "scripts"), S("btc", "src")], { forbidBareNonBuiltin: true, allowBare: runtime.deps });
    const expected = new Set(closure.map((f) => posix(path.relative(out, f))));
    const actual = [];
    for (const sub of ["scripts", "src"]) if (fs.existsSync(S("btc", sub))) walkFiles(out, "btc/" + sub, actual);
    for (const rel of actual.sort(byCodeUnit)) if (!expected.has(rel)) problems.push(`${rel} is in the stage but not required by btc/scripts/live.js`);
  } catch (e) {
    problems.push(`stage/btc: ${e.message}`);
  }
  for (const name of BTC_REQUIRED_PACKAGES) {
    if (!fs.existsSync(S("btc", "node_modules", name, "package.json"))) problems.push(`stage/btc/node_modules/${name} is missing (npm ci did not run in stage/btc, or failed)`);
  }
  const wasm = S("btc", "node_modules", ...BTC_WASM);
  if (!fs.existsSync(wasm) || fs.statSync(wasm).size === 0) problems.push(`stage/btc/node_modules/${BTC_WASM.join("/")} is missing or empty: tiny-secp256k1 cannot start without it`);
  const want = Object.keys(runtime.lock.packages).filter((k) => k !== "");
  const have = listInstalled(S("btc", "node_modules"));
  for (const k of want) if (!have.includes(k)) problems.push(`btc: ${k} is in the lock and not installed`);
  for (const k of have) if (!want.includes(k)) problems.push(`btc: ${k} is installed and not in the lock`);
  return problems;
}

// ---- the runtime manifest (design 12.5, build spec 7.11) -----------------------------------------------------------

function walkFiles(root, rel, acc) {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel + "/" + e.name;
    if (e.isSymbolicLink()) throw new Error(`${r} is a symbolic link: a packed program must hold plain files only`);
    if (e.isDirectory()) walkFiles(root, r, acc);
    else if (e.isFile()) acc.push(r);
    else throw new Error(`${r} is neither a file nor a folder`);
  }
}

/** Every file under app.asar.unpacked/ and bin/ of a resources folder, as "root/rel" with "/" separators, sorted. */
function listResourceFiles(resourcesDir) {
  const files = [];
  for (const top of [UNPACKED, BIN]) {
    const dir = path.join(resourcesDir, top);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`${top}/ is missing under ${resourcesDir}`);
    walkFiles(resourcesDir, top, files);
  }
  return files.sort(byCodeUnit);
}

// Files without which the packed program cannot run live.js (Ethereum, Solana and Bitcoin steps). The manifest is made from what the builder
// really placed, so a file the builder leaves out would never be missed by the manifest alone (a build by hand on a Mac: electron-builder
// dropped stage/eth/node_modules, and every check passed). A manifest without them is not written, and one that does not list them fails.
const REQUIRED_PACKED = [
  `${UNPACKED}/eth/scripts/live.js`,
  `${UNPACKED}/eth/node_modules/ethers/package.json`,
  `${UNPACKED}/sol/scripts/live.js`,
  `${UNPACKED}/btc/scripts/live.js`,
  `${UNPACKED}/btc/node_modules/bitcoinjs-lib/package.json`,
  `${UNPACKED}/btc/node_modules/ecpair/package.json`,
  `${UNPACKED}/btc/node_modules/tiny-secp256k1/package.json`,
];

// Programs of resources/bin without which the packed program cannot check Alice's equivalence receipt. The name depends on the platform
// (equiv-prove on a Mac, equiv-prove.exe on Windows), so one of each group must be listed. swap-cli is checked at stage time by its hash.
const REQUIRED_PACKED_ONE_OF = [[`${BIN}/equiv-prove`, `${BIN}/equiv-prove.exe`]];

/** The problems of a file list against REQUIRED_PACKED and REQUIRED_PACKED_ONE_OF, as the names that are missing ("a", or "a or b"). */
function missingRequired(files) {
  const has = (r) => Object.prototype.hasOwnProperty.call(files, r);
  return [...REQUIRED_PACKED.filter((r) => !has(r)), ...REQUIRED_PACKED_ONE_OF.filter((group) => !group.some(has)).map((group) => group.join(" or "))];
}

/** The manifest object: {v, program_version, commit, files:{path: sha256}} with sorted keys. */
function buildManifest(resourcesDir, { version, commit }) {
  if (!/^\d+\.\d+\.\d+$/.test(version || "")) throw new Error("manifest: version must be x.y.z");
  if (!/^[0-9a-f]{40}$/.test(commit || "")) throw new Error("manifest: commit must be 40 lower-case hex characters");
  const files = {};
  for (const rel of listResourceFiles(resourcesDir)) files[rel] = sha256File(path.join(resourcesDir, ...rel.split("/")));
  const missing = missingRequired(files);
  if (missing.length) throw new Error(`manifest: the packed program lacks ${missing.join(", ")} (the builder left it out)`);
  return { v: 1, program_version: version, commit, files };
}

/**
 * After pass 1: the packed eth/node_modules holds exactly the packages of the stage's eth/node_modules (which `check` compared with the
 * lock), with the same ethers version. The builder may leave out single files (READMEs, type files), never a package.
 */
function checkPackedRuntime(resourcesDir, stageDir) {
  const problems = [];
  const packed = path.join(resourcesDir, UNPACKED, "eth", "node_modules");
  const staged = path.join(stageDir, "eth", "node_modules");
  const have = listInstalled(packed, "eth/node_modules");
  const want = listInstalled(staged, "eth/node_modules");
  if (want.length === 0) problems.push("the stage's eth/node_modules holds no package: run `check` on the stage first");
  for (const k of want) if (!have.includes(k)) problems.push(`${k} is in the stage and not in the packed program`);
  for (const k of have) if (!want.includes(k)) problems.push(`${k} is in the packed program and not in the stage`);
  const ethersVersion = (dir) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, "ethers", "package.json"), "utf8")).version;
    } catch {
      return null;
    }
  };
  if (have.includes("eth/node_modules/ethers") && ethersVersion(packed) !== ethersVersion(staged)) {
    problems.push(`ethers is ${ethersVersion(packed)} in the packed program and ${ethersVersion(staged)} in the stage`);
  }
  const listSol = (parentDir) => {
    const dir = path.join(parentDir, "sol");
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error(`${posix(path.relative(parentDir, dir))} is a symbolic link: a packed program must hold plain files only`);
    if (!st.isDirectory()) return [];
    const acc = [];
    walkFiles(parentDir, "sol", acc);
    return acc.sort(byCodeUnit);
  };
  const wantSol = listSol(stageDir);
  const haveSol = listSol(path.join(resourcesDir, UNPACKED));
  if (wantSol.length === 0) problems.push("the stage's sol/ holds no files: run `stage` first");
  for (const k of wantSol) if (!haveSol.includes(k)) problems.push(`${k} is in the stage and not in the packed program`);
  for (const k of haveSol) if (!wantSol.includes(k)) problems.push(`${k} is in the packed program and not in the stage`);
  // btc/: the same packages (and the tiny-secp256k1 WebAssembly file) as the stage's btc/node_modules, and the same scripts and sources
  const packedBtcModules = path.join(resourcesDir, UNPACKED, "btc", "node_modules");
  const stagedBtcModules = path.join(stageDir, "btc", "node_modules");
  const haveBtc = listInstalled(packedBtcModules, "btc/node_modules");
  const wantBtc = listInstalled(stagedBtcModules, "btc/node_modules");
  if (wantBtc.length === 0) problems.push("the stage's btc/node_modules holds no package: run `check` on the stage first");
  for (const k of wantBtc) if (!haveBtc.includes(k)) problems.push(`${k} is in the stage and not in the packed program`);
  for (const k of haveBtc) if (!wantBtc.includes(k)) problems.push(`${k} is in the packed program and not in the stage`);
  const btcWasm = path.join(packedBtcModules, ...BTC_WASM);
  if (wantBtc.length > 0 && (!fs.existsSync(btcWasm) || fs.statSync(btcWasm).size === 0)) problems.push(`the packed btc/node_modules/${BTC_WASM.join("/")} is missing or empty`);
  const listBtcSources = (parentDir) => {
    const acc = [];
    for (const sub of ["scripts", "src"]) {
      const dir = path.join(parentDir, "btc", sub);
      let st;
      try {
        st = fs.lstatSync(dir);
      } catch (e) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      if (st.isSymbolicLink()) throw new Error(`${posix(path.relative(parentDir, dir))} is a symbolic link: a packed program must hold plain files only`);
      if (st.isDirectory()) walkFiles(parentDir, "btc/" + sub, acc);
    }
    return acc.sort(byCodeUnit);
  };
  const wantBtcSrc = listBtcSources(stageDir);
  const haveBtcSrc = listBtcSources(path.join(resourcesDir, UNPACKED));
  if (wantBtcSrc.length === 0) problems.push("the stage's btc/ holds no scripts: run `stage` first");
  for (const k of wantBtcSrc) if (!haveBtcSrc.includes(k)) problems.push(`${k} is in the stage and not in the packed program`);
  for (const k of haveBtcSrc) if (!wantBtcSrc.includes(k)) problems.push(`${k} is in the packed program and not in the stage`);
  return problems;
}

const serializeManifest = (m) => JSON.stringify(m, null, 2) + "\n";

/** @returns {{ok:boolean, problems:string[]}} the resources folder holds exactly the files the manifest lists, with their hashes */
function verifyManifest(resourcesDir, text) {
  const problems = [];
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    return { ok: false, problems: ["the manifest is not JSON"] };
  }
  if (!m || m.v !== 1 || typeof m.files !== "object" || m.files === null) return { ok: false, problems: ["the manifest is not a version 1 manifest"] };
  for (const key of Object.keys(m.files)) {
    const parts = key.split("/");
    if (!(parts[0] === UNPACKED || parts[0] === BIN) || parts.includes("..") || parts.includes("") || key.includes("\\")) problems.push(`the manifest lists a path it must not: ${key}`);
  }
  if (problems.length) return { ok: false, problems };
  for (const r of missingRequired(m.files)) problems.push(`the manifest does not list ${r}, which the program needs`);
  let actual;
  try {
    actual = listResourceFiles(resourcesDir);
  } catch (e) {
    return { ok: false, problems: [e.message] };
  }
  const listed = Object.keys(m.files);
  for (const key of listed) {
    const file = path.join(resourcesDir, ...key.split("/"));
    if (!fs.existsSync(file)) problems.push(`listed and missing: ${key}`);
    else if (sha256File(file) !== m.files[key]) problems.push(`changed: ${key}`);
  }
  for (const key of actual) if (!Object.prototype.hasOwnProperty.call(m.files, key)) problems.push(`present and not listed: ${key}`);
  return { ok: problems.length === 0, problems };
}

/**
 * The manifest stored inside app.asar is the one that was written, and the asar's package.json names the program's entry.
 * `asar` is the @electron/asar module (listPackage, extractFile), injected so a test needs no package.
 */
function verifyAsar(asarFile, manifestText, asar) {
  const problems = [];
  let inner;
  try {
    inner = asar.extractFile(asarFile, MANIFEST_NAME);
  } catch {
    return { ok: false, problems: [`${MANIFEST_NAME} is not inside ${path.basename(asarFile)}`] };
  }
  if (Buffer.compare(Buffer.from(inner), Buffer.from(manifestText)) !== 0) problems.push(`${MANIFEST_NAME} inside ${path.basename(asarFile)} differs from the manifest that was written`);
  try {
    const pkg = JSON.parse(Buffer.from(asar.extractFile(asarFile, "package.json")).toString("utf8"));
    if (pkg.main !== "desktop/main.js") problems.push(`package.json inside the asar names main ${pkg.main}, expected desktop/main.js`);
  } catch {
    problems.push("package.json is not readable inside the asar");
  }
  return { ok: problems.length === 0, problems };
}

// ---- command line -------------------------------------------------------------------------------------------------

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument ${a}`);
    if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`);
    flags[a.slice(2)] = argv[(i += 1)];
  }
  return flags;
}

function need(flags, name) {
  if (!flags[name]) throw new Error(`--${name} is required`);
  return flags[name];
}

function main(argv) {
  const [sub, ...rest] = argv;
  const say = (s) => process.stdout.write(s + "\n");
  try {
    const f = parseFlags(rest);
    if (sub === "stage") {
      const platform = f.platform || (process.platform === "win32" ? "win" : "mac");
      const r = stage({ repo: path.resolve(need(f, "repo")), out: path.resolve(need(f, "out")), binOut: path.resolve(need(f, "bin-out")), swapCliDir: path.resolve(need(f, "swap-cli-dir")), equivProveDir: f["equiv-prove-dir"] ? path.resolve(f["equiv-prove-dir"]) : undefined, platform });
      say(`staged version ${r.version}; live.js closure: ${r.closure.join(", ")}; sol closure: ${r.solClosure.join(", ")}; btc closure: ${r.btcClosure.join(", ")}`);
      return 0;
    }
    if (sub === "check") {
      const problems = checkStage(path.resolve(need(f, "out")));
      problems.forEach((p) => process.stderr.write(`error: ${p}\n`));
      if (problems.length === 0) say("the stage holds exactly the locked runtime packages (eth, btc) and resolves ethers, bitcoinjs-lib, ecpair and tiny-secp256k1");
      return problems.length === 0 ? 0 : 1;
    }
    if (sub === "manifest") {
      const resources = path.resolve(need(f, "resources"));
      const runtime = checkPackedRuntime(resources, path.resolve(need(f, "stage")));
      if (runtime.length) {
        runtime.forEach((p) => process.stderr.write(`error: ${p}\n`));
        return 1;
      }
      const m = buildManifest(resources, { version: need(f, "version"), commit: f.commit || process.env.GITHUB_SHA });
      fs.writeFileSync(path.resolve(need(f, "out")), serializeManifest(m));
      say(`manifest: ${Object.keys(m.files).length} files`);
      return 0;
    }
    if (sub === "verify-packed") {
      const text = fs.readFileSync(path.resolve(need(f, "manifest")), "utf8");
      const r = verifyManifest(path.resolve(need(f, "resources")), text);
      let asarProblems = [];
      if (f.asar) {
        let asar;
        try {
          const mod = require(require.resolve("@electron/asar", { paths: [path.join(__dirname, ".."), process.cwd()] }));
          asar = typeof mod.extractFile === "function" ? mod : mod.default;
          if (!asar || typeof asar.extractFile !== "function") throw new Error("no extractFile");
        } catch {
          asarProblems = ["@electron/asar cannot be loaded (it comes with electron-builder): the asar was not checked"];
        }
        if (asar) asarProblems = verifyAsar(path.resolve(f.asar), text, asar).problems;
      }
      const all = [...r.problems, ...asarProblems];
      all.forEach((p) => process.stderr.write(`error: ${p}\n`));
      if (all.length === 0) say("the packed program holds exactly what the manifest lists");
      return all.length === 0 ? 0 : 1;
    }
    process.stderr.write("usage: stage.js stage|check|manifest|verify-packed ...  (see the header of the file)\n");
    return 2;
  } catch (e) {
    process.stderr.write(`error: ${e.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  stage,
  checkStage,
  checkStagedBtc,
  readBtcRuntime,
  BTC_REQUIRED_PACKAGES,
  BTC_WASM,
  requireClosure,
  assertNoSymlinkBetween,
  readRequires,
  poseidonSpecDir,
  listInstalled,
  checkPackedRuntime,
  REQUIRED_PACKED,
  REQUIRED_PACKED_ONE_OF,
  buildManifest,
  serializeManifest,
  verifyManifest,
  verifyAsar,
  listResourceFiles,
  UNPACKED,
  BIN,
  MANIFEST_NAME,
  ARTIFACT_FILES,
  SPEC_FILES,
};
