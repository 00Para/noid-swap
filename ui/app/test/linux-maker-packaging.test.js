"use strict";
/*
 * Static validation of the headless Linux maker packaging in `deploy/linux-maker/` and `docs/maker-linux.md`.
 *
 * Offline, no Docker, no systemd, no network, no secrets. It proves:
 *   1. `maker-config.example.json` (and the documented mainnet override block) pass the REAL strict nested config allowlist
 *      (`loadConfigFile` of maker-executor-cli.js) and that the example starts in DRY-RUN through `runCli`;
 *   2. `no1d-maker.service` carries the security directives, and its paths agree with the config and the docs;
 *   3. `Dockerfile` / `Dockerfile.dockerignore` are pinned, non-root, secret-free and consistent with each other;
 *   4. nothing in the packaging leaks a local path or personal detail.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const cli = require("../lib/maker-executor-cli");
const HV2 = require("../lib/board/handover-v2");

const REPO_ROOT = path.resolve(__dirname, "../../..");
const DEPLOY_DIR = path.join(REPO_ROOT, "deploy/linux-maker");
const FILES = Object.freeze({
  dockerfile: path.join(DEPLOY_DIR, "Dockerfile"),
  dockerignore: path.join(DEPLOY_DIR, "Dockerfile.dockerignore"),
  service: path.join(DEPLOY_DIR, "no1d-maker.service"),
  quotes: path.join(DEPLOY_DIR, "no1d-maker-quotes.service"),
  config: path.join(DEPLOY_DIR, "maker-config.example.json"),
  doc: path.join(REPO_ROOT, "docs/maker-linux.md"),
});

const read = (p) => fs.readFileSync(p, "utf8");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-linux-maker-pkg-"));
}

function rmrf(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Write `value` as a 0600 JSON file (the loader refuses anything else, and the repo copy is 0644). */
function writeConfig(dir, name, value) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return p;
}

function exampleConfig() {
  return JSON.parse(read(FILES.config));
}

/** The first ```json block after the `<!-- mainnet-overrides -->` marker of the runbook. */
function mainnetOverrides() {
  const doc = read(FILES.doc);
  const at = doc.indexOf("<!-- mainnet-overrides -->");
  assert.ok(at >= 0, "runbook has the mainnet-overrides marker");
  const m = /```json\n([\s\S]*?)\n```/.exec(doc.slice(at));
  assert.ok(m, "runbook has a json block after the marker");
  return m[1];
}

/** Parse a systemd unit into { Section: { Key: [values...] } }; a trailing `\` joins the next line (ExecStart=). */
function parseUnit(text) {
  const out = {};
  let section = null;
  const lines = [];
  let pending = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!pending && (!line || line.startsWith("#") || line.startsWith(";"))) continue;
    if (line.endsWith("\\")) {
      pending += line.slice(0, -1).trim() + " ";
      continue;
    }
    lines.push(pending + line);
    pending = "";
  }
  assert.equal(pending, "", "no dangling continuation in the unit");
  for (const line of lines) {
    const sec = /^\[([A-Za-z]+)\]$/.exec(line);
    if (sec) {
      section = sec[1];
      out[section] = out[section] || {};
      continue;
    }
    const eq = line.indexOf("=");
    assert.ok(section && eq > 0, `unit line is Key=Value inside a section: ${line}`);
    const key = line.slice(0, eq).trim();
    (out[section][key] = out[section][key] || []).push(line.slice(eq + 1).trim());
  }
  return out;
}

/** Dockerfile -> [{ op, args, line }] with `\` continuations joined and comments dropped. */
function parseDockerfile(text) {
  const out = [];
  let buf = "";
  for (const raw of text.split("\n")) {
    const t = raw.trim();
    if (!buf && (t === "" || t.startsWith("#"))) continue;
    if (buf && t.startsWith("#")) continue;
    if (t.endsWith("\\")) {
      buf += t.slice(0, -1) + " ";
      continue;
    }
    buf += t;
    const m = /^([A-Za-z]+)\s+([\s\S]*)$/.exec(buf);
    assert.ok(m, `Dockerfile instruction: ${buf}`);
    out.push({ op: m[1].toUpperCase(), args: m[2].replace(/\s+/g, " ").trim() });
    buf = "";
  }
  assert.equal(buf, "", "no dangling continuation");
  return out;
}

function underAny(p, roots) {
  return roots.some((r) => p === r || p.startsWith(r.endsWith("/") ? r : r + "/"));
}

/** The hardening both units must carry (S = the [Service] section of a parsed unit). */
function assertSharedHardening(S) {
  const one = (k) => {
    assert.ok(S[k] && S[k].length === 1, `${k} is set exactly once`);
    return S[k][0];
  };
  for (const [k, v] of Object.entries({
    User: "no1d-maker",
    Group: "no1d-maker",
    UMask: "0077",
    NoNewPrivileges: "yes",
    ProtectSystem: "strict",
    PrivateTmp: "yes",
    ProtectHome: "yes",
    ReadWritePaths: "/var/lib/no1d-maker",
    Restart: "on-failure",
    PrivateDevices: "yes",
    ProtectKernelTunables: "yes",
    ProtectKernelModules: "yes",
    ProtectControlGroups: "yes",
    RestrictSUIDSGID: "yes",
    RestrictNamespaces: "yes",
    LockPersonality: "yes",
    RemoveIPC: "yes",
    SystemCallArchitectures: "native",
    LimitCORE: "0",
    CapabilityBoundingSet: "",
    AmbientCapabilities: "",
    RestrictAddressFamilies: "AF_UNIX AF_INET AF_INET6",
  })) {
    assert.equal(one(k), v, k);
  }
  assert.ok(S.SystemCallFilter.some((v) => v.includes("@system-service")));
  assert.ok(S.SystemCallFilter.some((v) => v.includes("~@privileged")));
  // Secrets only through a root-owned 0600 file; a missing file must fail the start, so no "-" prefix.
  const envFile = one("EnvironmentFile");
  assert.match(envFile, /^\/etc\/no1d-maker\/[A-Za-z0-9._-]+$/);
  assert.equal(one("StateDirectory"), "no1d-maker");
  assert.equal(one("StateDirectoryMode"), "0700");
  assert.equal(one("WorkingDirectory"), "/var/lib/no1d-maker");
}

// ------------------------------------------------------------------ 1. config template
const UNIX_DAEMON_SKIP = process.platform === "win32"
  ? "MakerExecutor daemon requires POSIX 0600/0700 permissions (tested on Linux and macOS CI)"
  : false;

test("1a. maker-config.example.json passes the strict nested allowlist (loadConfigFile) and is safe by default", { skip: UNIX_DAEMON_SKIP }, () => {
  const dir = makeTempDir();
  try {
    const cfg = cli.loadConfigFile(writeConfig(dir, "maker-config.json", read(FILES.config)));
    assert.equal(cfg.allowProduction, false, "mainnet is OFF in the template");
    assert.equal(cfg.allowStaleReclaim, true);
    assert.equal(cfg.autoSweepEth, false);
    assert.equal(cfg.preset, "standard");
    assert.ok(Number.isSafeInteger(cfg.pollMs) && cfg.pollMs >= 250 && cfg.pollMs <= 300_000);
    assert.equal(typeof cfg.vaultPath, "string");
    assert.ok(path.isAbsolute(cfg.vaultPath));

    // Dual NOID and dual ETH endpoints, distinct, over https via curl, dual-node enforced.
    assert.ok(cfg.cli.noidRpc && cfg.cli.noidRpc2 && cfg.cli.noidRpc !== cfg.cli.noidRpc2);
    assert.ok(cfg.cli.ethRpc && cfg.cli.ethRpc2 && cfg.cli.ethRpc !== cfg.cli.ethRpc2);
    for (const u of [cfg.cli.noidRpc, cfg.cli.noidRpc2, cfg.cli.ethRpc, cfg.cli.ethRpc2]) {
      assert.match(u, /^https:\/\//, "RPC endpoints are https");
      assert.match(u, /\.invalid$/, "template endpoints can never resolve");
    }
    assert.equal(cfg.cli.transport, "curl");
    assert.equal(cfg.cli.curlPath, "/usr/bin/curl");
    assert.equal(cfg.cli.requireDualNode, true);
    assert.equal(cfg.cli.singleNodeOk, undefined);
    assert.equal(cfg.cli.allowPlainHttp, undefined);

    // Template is the Sepolia soak: quote address only for eth:sepolia; no secrets, no mainnet fee ceiling bypass.
    assert.deepEqual(Object.keys(cfg.addresses.quoteAddresses), ["eth:sepolia"]);
    for (const v of [cfg.addresses.makerNoid, cfg.addresses.quoteAddresses["eth:sepolia"]]) {
      assert.match(v, /^REPLACE_WITH_/, "addresses are placeholders, never a real or burn address");
    }
    assert.equal(cfg.cli.passphraseEnvName, "SWAP_PASSPHRASE", "only the NAME of the passphrase variable is in the file");
    assert.doesNotMatch(read(FILES.config), /"(secret|passphrase|privateKey|mnemonic|seed|nsec)"/i);

    // Caps: hourly <= daily, per-swap <= hourly, for NOID and ETH; buy caps single <= daily.
    const L = cfg.limits;
    const big = (v) => BigInt(v);
    assert.ok(big(L.maxHourlyNoidOutflowMicro) <= big(L.maxDailyNoidOutflowMicro));
    assert.ok(big(L.maxSwapNoidMicro) <= big(L.maxHourlyNoidOutflowMicro));
    assert.ok(big(L.maxHourlyQuoteOutflowByAsset.ETH) <= big(L.maxDailyQuoteOutflowByAsset.ETH));
    assert.ok(big(L.maxSwapQuoteUnitsByAsset.ETH) <= big(L.maxHourlyQuoteOutflowByAsset.ETH));
    assert.ok(big(cfg.buyCapConfig.maxSingleBuyNoidMicro) <= big(cfg.buyCapConfig.maxDailyBuyNoidMicro));
    assert.ok(cfg.buyCapConfig.windowS >= 60);
    // TakerGuard options use the canonical key names TakerGuard reads (the loader would otherwise ignore or refuse them).
    assert.deepEqual(Object.keys(cfg.takerGuardConfig).sort(), ["maxInFlight", "maxTakers"]);
    assert.equal(cfg.takerGuardConfig.maxInFlight, 1);
    assert.equal(new HV2.TakerGuard(cfg.takerGuardConfig).maxInFlight, 1);
  } finally {
    rmrf(dir);
  }
});

test("1b. the allowlist is really strict: a typo or extra nested key in the template is refused", { skip: UNIX_DAEMON_SKIP }, () => {
  const dir = makeTempDir();
  try {
    const mutate = (fn) => {
      const c = exampleConfig();
      fn(c);
      return writeConfig(dir, "bad.json", c);
    };
    const bad = [
      (c) => (c.surprise = true),
      (c) => (c.cli.noidRPC = "https://x.example.invalid"),
      (c) => (c.limits.maxHourlyOutflow = "1"),
      (c) => (c.buyCapConfig.maxSingleBuy = "1"),
      (c) => (c.addresses.eth = "0x00"),
      (c) => (c.cli.timeouts = { reads: 1 }),
      (c) => (c.allowSimulatedQuotesInLive = true),
    ];
    for (const fn of bad) {
      assert.throws(() => cli.loadConfigFile(mutate(fn)), (e) => e.code === "UNKNOWN_CONFIG_KEY");
    }
    // ...and a world-readable copy of the good file is refused (0600 is mandatory).
    const loose = writeConfig(dir, "loose.json", read(FILES.config));
    fs.chmodSync(loose, 0o644);
    assert.throws(() => cli.loadConfigFile(loose), (e) => e.code === "INSECURE_CONFIG_PERMISSIONS");
  } finally {
    rmrf(dir);
  }
});

test("1c. the documented mainnet override block passes the allowlist and the merged mainnet config stays capped", { skip: UNIX_DAEMON_SKIP }, () => {
  const dir = makeTempDir();
  try {
    const overrides = cli.loadConfigFile(writeConfig(dir, "mainnet.json", mainnetOverrides()));
    assert.equal(overrides.allowProduction, true);
    assert.deepEqual(Object.keys(overrides.addresses.quoteAddresses), ["eth:mainnet"]);
    assert.ok(overrides.cli.ethMaxFeeGwei, "mainnet requires an explicit fee ceiling");

    // Operator's merge: top-level keys replace, `cli` merges.
    const merged = { ...exampleConfig(), ...overrides, cli: { ...exampleConfig().cli, ...overrides.cli } };
    const m = cli.loadConfigFile(writeConfig(dir, "merged.json", merged));
    assert.equal(m.cli.requireDualNode, true);
    assert.equal(m.cli.transport, "curl");
    const L = m.limits;
    assert.ok(BigInt(L.maxHourlyNoidOutflowMicro) <= BigInt(L.maxDailyNoidOutflowMicro));
    assert.ok(BigInt(L.maxHourlyQuoteOutflowByAsset.ETH) <= BigInt(L.maxDailyQuoteOutflowByAsset.ETH));
    assert.ok(BigInt(m.buyCapConfig.maxSingleBuyNoidMicro) <= BigInt(m.buyCapConfig.maxDailyBuyNoidMicro));

    // Mainnet ETH caps are no looser than the Sepolia soak's (real money vs test money).
    const soak = exampleConfig().limits;
    assert.ok(BigInt(L.maxSwapQuoteUnitsByAsset.ETH) <= BigInt(soak.maxSwapQuoteUnitsByAsset.ETH));
    assert.ok(BigInt(L.maxDailyQuoteOutflowByAsset.ETH) <= BigInt(soak.maxDailyQuoteOutflowByAsset.ETH));
    assert.ok(BigInt(L.maxDailyNoidOutflowMicro) <= BigInt(soak.maxDailyNoidOutflowMicro));
  } finally {
    rmrf(dir);
  }
});

test("1d. the template starts in dry-run via runCli: Sepolia quote accepted, mainnet quote refused, --live fails closed", { skip: UNIX_DAEMON_SKIP }, async () => {
  const dir = makeTempDir();
  try {
    // Only the absolute paths are redirected into the temp dir; every other byte is the template's.
    const cfg = exampleConfig();
    cfg.stateDir = path.join(dir, "state");
    cfg.sessionsDir = path.join(dir, "sessions");
    cfg.quotesFile = path.join(dir, "quotes.json");
    cfg.vaultPath = path.join(dir, "vault", "mm-vault.json");
    const cfgPath = writeConfig(dir, "config.json", cfg);

    const now = Math.floor(Date.now() / 1000);
    const quote = (id, network) => ({
      quote_id: id,
      side: "sell-noid",
      chain: "eth",
      network,
      asset: "ETH",
      noid_micro: "1000000",
      quote_units: "100000000000000",
      tier_index: 0,
      tier_usd_cents: 500,
      eff_price_e8: 5_000_000,
      expires_at: now + 3600,
    });
    fs.writeFileSync(
      cfg.quotesFile,
      JSON.stringify({
        version: 1,
        mode: "dry-run",
        simulated: true,
        generated_at: now,
        halted: false,
        halt_reasons: [],
        quotes: [quote("eth-eth-sell-t0-aaaaaaaaaaaa", "sepolia"), quote("eth-eth-sell-t1-bbbbbbbbbbbb", "mainnet")],
        withdraw_quote_ids: [],
      }),
      { mode: 0o600 },
    );

    const out = [];
    const err = [];
    const res = await cli.runCli(["--config", cfgPath, "--once", "--json"], {
      stdout: { write: (s) => out.push(s) },
      stderr: { write: (s) => err.push(s) },
      env: {}, // no secrets at all: dry-run must not need any
    });
    assert.equal(res.code, 0);
    assert.deepEqual(err, []);
    const lines = out.join("").trim().split("\n").map((l) => JSON.parse(l));
    const started = lines.find((l) => l.event === "started");
    assert.equal(started.detail.mode, "dry-run");
    assert.equal(started.detail.live, false);
    assert.equal(started.detail.halted, false);
    assert.equal(res.poll.ok, true);
    assert.equal(res.poll.published.length, 1);
    assert.equal(res.poll.published[0].dryRun, true, "nothing is really published");
    assert.deepEqual(
      res.poll.skipped.map((s) => s.reason),
      ["PRODUCTION_OPT_IN_REQUIRED"],
      "the mainnet quote is refused while allowProduction is false",
    );

    // `--live` with the same file but no key is refused before anything starts.
    await assert.rejects(
      () => cli.runCli(["--config", cfgPath, "--once", "--live"], { stdout: { write() {} }, stderr: { write() {} }, env: {} }),
      (e) => e.code === "SECRET_REQUIRED",
    );
  } finally {
    rmrf(dir);
  }
});

// ------------------------------------------------------------------ 2. systemd unit

test("2a. no1d-maker.service has the required hardening directives", () => {
  const unit = parseUnit(read(FILES.service));
  const S = unit.Service;
  assert.ok(unit.Unit && S && unit.Install);
  const one = (k) => {
    assert.ok(S[k] && S[k].length === 1, `${k} is set exactly once`);
    return S[k][0];
  };

  // Identity
  assert.notEqual(one("User"), "root");
  assert.notEqual(one("Group"), "root");
  assert.equal(one("User"), "no1d-maker");
  assert.equal(one("UMask"), "0077");

  // Required by the brief
  assert.equal(one("NoNewPrivileges"), "yes");
  assert.equal(one("ProtectSystem"), "strict");
  assert.equal(one("PrivateTmp"), "yes");
  assert.equal(one("ProtectHome"), "yes");
  assert.equal(one("ReadWritePaths"), "/var/lib/no1d-maker");
  assert.equal(one("Restart"), "on-failure");
  assert.equal(one("TimeoutStopSec"), "60");

  // Secrets only through a root-owned file; a missing file must fail, so no "-" prefix.
  const envFile = one("EnvironmentFile");
  assert.match(envFile, /^\/etc\/no1d-maker\/[A-Za-z0-9._-]+$/);
  assert.ok(!envFile.startsWith("-"));

  // Extra hardening that must stay.
  assertSharedHardening(S);
  assert.notEqual((S.MemoryDenyWriteExecute || ["no"])[0], "yes", "Node's JIT needs W+X pages");
  assert.ok(Number(one("TimeoutStopSec")) >= 60);
  assert.ok(unit.Install.WantedBy.includes("multi-user.target"));

  // ProcSubset=pid hides /proc/sys/kernel/random/boot_id, which readLinuxBootId() needs to tell a reboot from a live
  // lock holder under allowStaleReclaim. ProtectProc=invisible (hides OTHER users' processes) is compatible and stays.
  assert.equal(S.ProcSubset, undefined, "ProcSubset must not be set");
  assert.equal(one("ProtectProc"), "invisible");
  assert.doesNotMatch(read(FILES.service), /^\s*ProcSubset\s*=/m);
  assert.match(read(FILES.quotes), /^ProtectProc=invisible$/m);
  assert.doesNotMatch(read(FILES.quotes), /^\s*ProcSubset\s*=/m);
  assert.match(
    require("../lib/maker-executor-state").readLinuxBootId.toString(),
    /\/proc\/sys\/kernel\/random\/boot_id/,
    "the path the unit must keep visible is the one the executor reads",
  );
});

test("2b. the unit is dry-run by default, passes no secret on argv and keeps no secret in Environment=", () => {
  const unit = parseUnit(read(FILES.service));
  const S = unit.Service;
  const exec = S.ExecStart[0];
  const argv = exec.split(/\s+/);
  assert.ok(argv[0].startsWith("/"), "absolute binary");
  assert.equal(argv[1], "/opt/no1d-maker/ui/app/lib/maker-executor-cli.js");
  assert.ok(fs.existsSync(path.join(REPO_ROOT, argv[1].replace("/opt/no1d-maker/", ""))), "ExecStart script exists in the repo");
  assert.ok(!argv.includes("--live"), "go-live is a deliberate drop-in, not the shipped default");
  for (const flag of cli.FORBIDDEN_SECRET_FLAGS) {
    assert.ok(!argv.some((a) => a.toLowerCase().startsWith(flag)), `no ${flag} on argv`);
  }
  assert.deepEqual(
    cli.parseCliArgs(argv.slice(2)),
    { ...cli.parseCliArgs([]), config: "/etc/no1d-maker/maker-config.json" },
    "ExecStart arguments are exactly what the real CLI parser accepts",
  );
  for (const v of S.Environment || []) assert.doesNotMatch(v, /secret|passphrase|key|token|password|nsec/i);
  assert.doesNotMatch(read(FILES.service), /SWAP_PASSPHRASE=|NO1D_MAKER_NOSTR_SECRET(_ENV)?=[0-9a-f]{8}/i);
});

test("2c. unit, config template, runbook and Dockerfile agree on paths", () => {
  const S = parseUnit(read(FILES.service)).Service;
  const cfg = exampleConfig();
  const rw = S.ReadWritePaths;
  assert.deepEqual(rw, ["/var/lib/no1d-maker"]);
  // Everything the executor and the vault write lives under ReadWritePaths ...
  for (const p of [cfg.stateDir, cfg.sessionsDir, cfg.quotesFile, cfg.vaultPath]) {
    assert.ok(underAny(p, rw), `${p} is writable`);
  }
  // ... and everything secret is read from /etc/no1d-maker, next to the config and the EnvironmentFile.
  assert.equal(path.dirname(cfg.cli.ethKeyFile), "/etc/no1d-maker");
  assert.equal(path.dirname(S.EnvironmentFile[0]), "/etc/no1d-maker");
  assert.ok(S.ExecStart[0].includes("--config /etc/no1d-maker/maker-config.json"));
  assert.equal(S.WorkingDirectory[0], "/var/lib/no1d-maker");

  const doc = read(FILES.doc);
  for (const needle of [
    "/etc/no1d-maker/maker-config.json",
    "/etc/no1d-maker/maker.env",
    cfg.cli.ethKeyFile,
    cfg.vaultPath,
    "/var/lib/no1d-maker",
  ]) {
    assert.ok(doc.includes(needle), `runbook mentions ${needle}`);
  }

  const df = parseDockerfile(read(FILES.dockerfile));
  const cmd = JSON.parse(df.find((i) => i.op === "CMD").args);
  assert.deepEqual(cmd, ["--config", "/etc/no1d-maker/maker-config.json"]);
  assert.equal(df.find((i) => i.op === "VOLUME").args.replace(/[\[\]" ]/g, ""), "/var/lib/no1d-maker");
});

test("2d. no1d-maker-quotes.service is hardened like the executor, simulated by default, and its swap-cli flags are real", () => {
  const unit = parseUnit(read(FILES.quotes));
  const S = unit.Service;
  const cfg = exampleConfig();
  assert.ok(unit.Unit && S && unit.Install);
  assertSharedHardening(S);
  assert.equal(S.TimeoutStopSec[0], "30");
  assert.equal(S.MemoryDenyWriteExecute[0], "yes", "a Rust binary plus curl needs no W+X pages");
  assert.equal(S.RestrictRealtime[0], "yes");
  assert.deepEqual(unit.Unit.Before, ["no1d-maker.service"], "ordering only: the executor is not bound to the producer");
  assert.equal(unit.Unit.AssertFileNotEmpty[0], "/etc/no1d-maker/quoter.json");
  assert.deepEqual(S.EnvironmentFile, ["/etc/no1d-maker/quoter.env"], "URLs come from a root-owned file, not from the unit");
  assert.ok(unit.Install.WantedBy.includes("multi-user.target"));

  // ExecStart: the right binary and subcommand, paths under ReadWritePaths, agreeing with the executor's config.
  const argv = S.ExecStart[0].split(/\s+/);
  assert.equal(argv[0], cfg.cli.swapCliBin, "the same swap-cli the executor config points at");
  assert.deepEqual(argv.slice(1, 3), ["maker", "run"]);
  const val = (flag) => {
    const i = argv.indexOf(flag);
    assert.ok(i > 0, `${flag} is passed`);
    return argv[i + 1];
  };
  assert.equal(val("--quotes-out"), cfg.quotesFile, "writes exactly the file the executor reads");
  assert.ok(underAny(val("--state"), S.ReadWritePaths));
  assert.equal(val("--config"), "/etc/no1d-maker/quoter.json");
  assert.ok(argv.includes("--write"), "state (the vault budget) is persisted");
  assert.equal(val("--transport"), "curl");
  assert.equal(val("--curl-path"), cfg.cli.curlPath);
  assert.notEqual(val("--noid-rpc"), val("--noid-rpc-2"));
  assert.notEqual(val("--eth-rpc"), val("--eth-rpc-2"));

  // URLs only as ${NO1D_*} (single word each), never literal; the go-live switch is the unbraced $NO1D_QUOTER_EXTRA_ARGS.
  for (const flag of ["--price-url", "--noid-rpc", "--noid-rpc-2", "--eth-rpc", "--eth-rpc-2"]) {
    assert.match(val(flag), /^\$\{NO1D_[A-Z0-9_]+\}$/, flag);
  }
  assert.doesNotMatch(S.ExecStart[0], /https?:\/\//);
  assert.equal(argv[argv.length - 1], "$NO1D_QUOTER_EXTRA_ARGS");
  assert.ok(!argv.includes("--live") && !argv.includes("--i-understand-live-maker"), "simulated quotes unless the operator opts in");
  assert.doesNotMatch(read(FILES.quotes), /^[^#\n]*NO1D_QUOTER_EXTRA_ARGS=.*--live/m, "the unit never sets the live switch itself");

  // Every flag is one `swap-cli maker run` really parses, and none is a secret-bearing flag it refuses.
  const rust = read(path.join(REPO_ROOT, "swap-cli/src/maker/cli.rs"));
  const listed = (name) => {
    const m = new RegExp(`const ${name}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`).exec(rust);
    assert.ok(m, name);
    return [...m[1].matchAll(/"([a-z0-9-]+)"/g)].map((x) => x[1]);
  };
  const known = new Set([...listed("TICK_VALUE_FLAGS"), ...listed("TICK_BOOL_FLAGS"), "interval-secs", "max-ticks"]);
  const forbidden = new Set(/fn is_forbidden_secret_flag[\s\S]*?matches!\(\s*name,([\s\S]*?)\)\s*\n\}/.exec(rust)[1].match(/"([a-z-]+)"/g).map((s) => s.slice(1, -1)));
  assert.ok(forbidden.size > 3 && forbidden.has("passphrase"));
  const flags = argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2));
  assert.ok(flags.length >= 10);
  for (const f of flags) {
    assert.ok(known.has(f), `swap-cli maker run knows --${f}`);
    assert.ok(!forbidden.has(f), `--${f} is not a refused secret flag`);
  }
  assert.ok(known.has("live") && known.has("i-understand-live-maker"), "the documented go-live pair exists");
});

// ------------------------------------------------------------------ 3. Dockerfile

test("3a. Dockerfile: pinned Rust 1.96.0 + Node 22/24 slim, multi-stage, non-root, curl, no secrets, read-only compatible", () => {
  const text = read(FILES.dockerfile);
  const df = parseDockerfile(text);
  const args = (op) => df.filter((i) => i.op === op).map((i) => i.args);

  // Pins
  const rustChannel = /channel\s*=\s*"([^"]+)"/.exec(read(path.join(REPO_ROOT, "vendor/parano1d/rust-toolchain.toml")))[1];
  assert.equal(rustChannel, "1.96.0");
  const rustImage = /^ARG RUST_IMAGE=(\S+)$/m.exec(text)[1];
  assert.equal(rustImage, `rust:${rustChannel}-bookworm`, "Rust image tracks the vendored toolchain pin on Debian bookworm");
  assert.doesNotMatch(rustImage, /slim/, "the build stage needs the full image: it ships the cc linker and libc6-dev");
  const nodeImage = /^ARG NODE_IMAGE=(\S+)$/m.exec(text)[1];
  assert.match(nodeImage, /^node:(22|24)-bookworm-slim$/, "Node 22/24 on the same Debian release as the Rust stage");
  assert.ok(!/:latest\b/.test(text));

  // Multi-stage: build stages are not the runtime; runtime is the last stage.
  const froms = args("FROM");
  assert.ok(froms.length >= 4);
  assert.match(froms[0], /^\$\{RUST_IMAGE\} AS swap-cli-build$/);
  assert.ok(froms.some((f) => f === "${NODE_IMAGE} AS eth-artifacts"));
  assert.match(froms[froms.length - 1], /^\$\{NODE_IMAGE\} AS runtime$/);
  assert.ok(!/cargo|rustc/.test(text.slice(text.lastIndexOf("FROM ${NODE_IMAGE} AS runtime"))), "no toolchain in the runtime stage");

  // Reproducible build knobs.
  assert.match(text, /cargo build --release --locked --bin swap-cli/);
  assert.match(text, /--remap-path-prefix/);
  assert.match(text, /--ignore-scripts/);
  const ethers = /^ARG ETHERS_VERSION=(\S+)$/m.exec(text)[1];
  const lock = JSON.parse(read(path.join(REPO_ROOT, "eth/package-lock.json")));
  assert.equal(ethers, lock.packages["node_modules/ethers"].version, "ethers matches eth/package-lock.json");

  // Runtime: curl for `--transport curl`, CA roots, non-root numeric user, exec-form entrypoint, dry-run default.
  const run = text.slice(text.lastIndexOf("FROM ${NODE_IMAGE} AS runtime"));
  assert.match(run, /apt-get install -y --no-install-recommends curl ca-certificates/);
  assert.match(run, /rm -rf \/var\/lib\/apt\/lists/);
  const users = df.filter((i) => i.op === "USER").map((i) => i.args);
  assert.deepEqual(users, ["${MAKER_UID}:${MAKER_GID}"], "exactly one USER, in the runtime stage, by numeric id");
  assert.ok(text.lastIndexOf("USER ") > text.lastIndexOf("FROM "));
  assert.match(text, /^ARG MAKER_UID=[1-9][0-9]{3,}$/m);
  assert.match(text, /^ARG MAKER_GID=[1-9][0-9]{3,}$/m);
  assert.equal(
    JSON.parse(args("ENTRYPOINT")[0]).join(" "),
    "node /opt/no1d-maker/ui/app/lib/maker-executor-cli.js",
  );
  assert.ok(!JSON.parse(args("CMD")[0]).includes("--live"), "dry-run unless --live is added");
  assert.ok(args("STOPSIGNAL").includes("SIGTERM"));

  // Zero baked secrets: no secret-ish ARG/ENV, no key/secret COPY, no remote ADD, no world-writable code.
  for (const a of [...args("ARG"), ...args("ENV")]) {
    assert.doesNotMatch(a.replace(/^(?:ENV )/, ""), /(secret|passphrase|password|token|private|nsec|mnemonic)/i, a);
  }
  assert.ok(!args("ADD").length, "no ADD (no remote fetch, no auto-extract)");
  for (const c of args("COPY")) assert.doesNotMatch(c, /\.key|passphrase|secret|\.env|keys\//i, c);
  assert.doesNotMatch(text, /chmod\s+(-R\s+)?[0-7]*[2367][0-7]?\b|chmod .*(a|o)\+w/);
  assert.ok(!/NO1D_MAKER_NOSTR_SECRET\S*=/.test(text), "no secret variable is set in the image");
  assert.ok(!/SWAP_PASSPHRASE/.test(text));

  // Read-only rootfs: the only writable path is the declared volume; tmp is the operator's tmpfs.
  assert.match(text, /VOLUME \["\/var\/lib\/no1d-maker"\]/);
  assert.match(text, /--read-only|--tmpfs/);
  assert.match(text, /HOME=\/var\/lib\/no1d-maker/);
});

test("3b. Dockerfile.dockerignore is an allowlist that covers every COPY source and re-excludes secret-looking files last", () => {
  const lines = read(FILES.dockerignore)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  assert.equal(lines[0], "**", "deny everything first");
  const allow = lines.filter((l) => l.startsWith("!")).map((l) => l.slice(1));
  assert.ok(allow.length > 0);

  // Every non-stage COPY source is let through by some allowlist entry.
  const df = parseDockerfile(read(FILES.dockerfile));
  const sources = [];
  for (const i of df.filter((x) => x.op === "COPY" && !x.args.startsWith("--from"))) {
    const parts = i.args.split(" ").filter((p) => !p.startsWith("--"));
    sources.push(...parts.slice(0, -1));
  }
  assert.ok(sources.length >= 8);
  for (const src of sources) {
    const s = src.replace(/\/$/, "");
    assert.ok(
      allow.some((a) => a === s || a.startsWith(s + "/") || s.startsWith(a + "/")),
      `COPY ${src} is reachable through the allowlist`,
    );
    assert.ok(fs.existsSync(path.join(REPO_ROOT, s)), `COPY source ${src} exists`);
  }

  // Never-lines come after every allow-line, and cover keys, swap files, passphrases, env files, build output.
  const lastAllow = lines.map((l, i) => (l.startsWith("!") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  const never = lines.slice(lastAllow + 1);
  for (const pat of ["**/.git", "**/target", "**/node_modules", "**/keys", "**/*.key", "**/*.enc.json", "**/*.swap.json*", "**/.env", "**/.env.*", "**/passphrase*"]) {
    assert.ok(never.includes(pat), `${pat} is excluded after the allowlist`);
  }
  assert.ok(!allow.some((a) => /(^|\/)(keys|\.env|passphrase)|\.key$/.test(a)), "the allowlist itself never names a secret");
});

test("3c. the image carries every file the executor, live.js and the swap-cli build load at run/build time", () => {
  const df = parseDockerfile(read(FILES.dockerfile));
  const copies = df
    .filter((i) => i.op === "COPY")
    .map((i) => {
      const parts = i.args.split(" ");
      const from = parts[0].startsWith("--from=") ? parts.shift().slice(7) : null;
      const dest = parts.pop();
      return { from, srcs: parts, dest };
    });
  const norm = (p) => p.replace(/\/+$/, "");

  // The runtime layout mirrors the repository under /opt/no1d-maker (the default script paths are relative to ui/app/lib).
  const repoCopies = copies.filter((c) => c.from === null && c.dest.startsWith("/opt/no1d-maker/"));
  assert.ok(repoCopies.length >= 6);
  for (const c of repoCopies) {
    assert.equal(c.srcs.length, 1);
    assert.equal(norm(c.dest), "/opt/no1d-maker/" + norm(c.srcs[0]), `${c.srcs[0]} lands at the same repo-relative path`);
  }
  const shipped = repoCopies.map((c) => norm(c.dest));
  const covered = (p) => shipped.some((s) => p === s || p.startsWith(s + "/"));
  assert.ok(covered(path.posix.resolve("/opt/no1d-maker/ui/app/lib", "../../../eth/scripts/live.js")), "default ethLiveScript");
  assert.ok(covered(path.posix.resolve("/opt/no1d-maker/ui/app/lib", "../../../sol/scripts/live.js")), "default solLiveScript");
  assert.ok(covered(path.posix.resolve("/opt/no1d-maker/eth/scripts/poseidon", "../../../equiv/portable/src") + "/lib.rs"), "poseidon spec dir");
  assert.ok(covered("/opt/no1d-maker/ui/app/vendor/index.js"));

  // Everything the executor CLI requires lives in the two ui/app directories that are copied.
  const loaded = Object.keys(require.cache).filter((k) => k.startsWith(REPO_ROOT + path.sep) && k !== __filename);
  assert.ok(loaded.length > 20);
  for (const k of loaded) {
    const rel = path.relative(REPO_ROOT, k).split(path.sep).join("/");
    assert.ok(underAny(rel, ["ui/app/lib", "ui/app/vendor"]), `${rel} is part of the copied tree`);
  }

  // The only non-builtin module the shipped scripts need is `ethers`, which the node-deps stage installs.
  const builtins = new Set(require("node:module").builtinModules);
  const externals = new Set();
  const scan = (file) => {
    for (const m of read(file).matchAll(/require\(\s*"([^"]+)"\s*\)/g)) {
      const name = m[1].replace(/^node:/, "");
      if (m[1].startsWith(".") || builtins.has(name) || builtins.has(name.split("/")[0])) continue;
      externals.add(m[1]);
    }
  };
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".js") && scan(path.join(dir, e.name))));
  // Only what the executor actually runs (the other eth/scripts, e.g. deploy and fixture tools, are dev-time and need hardhat).
  for (const f of ["eth/scripts/live.js", "eth/scripts/bounded-send.js", "eth/scripts/poseidon/poseidon2b.js", "sol/scripts/live.js"]) {
    scan(path.join(REPO_ROOT, f));
  }
  walk(path.join(REPO_ROOT, "sol/src"));
  assert.deepEqual([...externals], ["ethers"]);
  assert.doesNotMatch(read(path.join(REPO_ROOT, "eth/scripts/live.js")), /package\.json/, "live.js needs no eth/package.json at run time");

  // live.js loads the compiled contract artifacts; they are not in git, so the eth-artifacts stage must make and ship each one.
  const live = read(path.join(REPO_ROOT, "eth/scripts/live.js"));
  const artifacts = [...live.matchAll(/"artifacts", "contracts", "(\w+)\.sol", "(\w+)\.json"/g)].map((m) => [m[1], m[2]]);
  assert.equal(artifacts.length, 4, "live.js names four artifacts");
  for (const [sol, name] of artifacts) {
    assert.equal(sol, name);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, `eth/contracts/${sol}.sol`)), `${sol}.sol source exists`);
    const rel = `eth/artifacts/contracts/${sol}.sol/${name}.json`;
    assert.ok(
      copies.some((c) => c.from === "eth-artifacts" && c.srcs[0] === `/${rel}` && c.dest === `/opt/no1d-maker/${rel}`),
      `${rel} is copied from the eth-artifacts stage to the same repo-relative path`,
    );
  }
  const stage = read(FILES.dockerfile);
  const ethStage = stage.slice(stage.indexOf("AS eth-artifacts"), stage.indexOf("AS runtime"));
  assert.match(ethStage, /npm ci --ignore-scripts/);
  assert.match(ethStage, /hardhat compile/);
  assert.match(ethStage, /COPY eth\/package\.json eth\/package-lock\.json/);
  assert.match(ethStage, /COPY eth\/hardhat\.config\.js/);
  assert.match(ethStage, /COPY eth\/contracts\//);

  // The swap-cli build: harness include_str! files and every path dependency are inside the copied sources.
  const harness = read(path.join(REPO_ROOT, "parano1d/harness/src/lib.rs"));
  const includes = [...harness.matchAll(/include_str!\("([^"]+)"\)/g)].map((m) => path.posix.join("parano1d/harness/src", m[1]));
  assert.ok(includes.length >= 2 && includes.every((p) => p.startsWith("parano1d/contracts/") && fs.existsSync(path.join(REPO_ROOT, p))));
  const buildCopies = copies.filter((c) => c.from === null && !c.dest.startsWith("/opt/")).flatMap((c) => c.srcs.map(norm));
  assert.ok(buildCopies.includes("parano1d") && buildCopies.includes("vendor"));
  const cargo = read(path.join(REPO_ROOT, "swap-cli/Cargo.toml"));
  for (const m of cargo.matchAll(/path = "\.\.\/([^"]+)"/g)) {
    assert.ok(
      buildCopies.some((c) => m[1] === c || m[1].startsWith(c + "/")),
      `Cargo path dependency ../${m[1]} is copied into the build stage`,
    );
  }
});

// ------------------------------------------------------------------ 4. runbook and hygiene

test("4a. the runbook covers the required operator procedures", () => {
  const doc = read(FILES.doc);
  for (const [label, re] of [
    ["0600 permissions", /0600/],
    ["vault path", /mm-vault\.json/],
    ["dry-run stage", /Stage 1: dry-run/i],
    ["Sepolia soak stage", /Stage 2: Sepolia soak/i],
    ["mainnet checklist", /Stage 3: mainnet checklist/i],
    ["--clear-halt recovery", /--clear-halt/],
    ["successors log backup", /<vault>\.successors\.jsonl/],
    ["cold recovery alert", /COLD_RECOVERY_REQUIRED/],
    ["parked swap handling", /parked/i],
    ["--transport curl", /--transport curl|transport: "curl"/],
    ["dual endpoints", /--noid-rpc-2/],
    ["dual eth endpoints", /ethRpc2/],
    ["dual endpoints for the producer", /NO1D_NOID_RPC_2[\s\S]*NO1D_ETH_RPC_2/],
    ["stale reclaim", /allowStaleReclaim/],
    ["read-only container", /--read-only/],
    ["go-live is explicit", /--live/],
    ["quote producer unit", /no1d-maker-quotes\.service/],
    ["quote producer secrets file", /quoter\.env/],
    ["quote producer go-live switch", /NO1D_QUOTER_EXTRA_ARGS=--live --i-understand-live-maker/],
    ["ack-attention procedure", /--ack-attention <swap-id>/],
  ]) {
    assert.match(doc, re, label);
  }
  // Order: dry-run -> soak -> mainnet.
  assert.ok(doc.indexOf("Stage 1") < doc.indexOf("Stage 2") && doc.indexOf("Stage 2") < doc.indexOf("Stage 3"));
  // Every flag the runbook runs against the executor is one the real parser accepts.
  const flags = new Set(doc.match(/--(?:config|state-dir|clear-halt|once|json|live|quotes-file|poll-ms|preset)\b/g));
  assert.ok(flags.has("--clear-halt") && flags.has("--live") && flags.has("--once"));
  assert.doesNotThrow(() =>
    cli.parseCliArgs(["--config", "/x", "--state-dir", "/y", "--clear-halt"]),
  );
});

test("4b. no local path or personal detail in any packaging file", () => {
  for (const [name, file] of Object.entries(FILES)) {
    const text = read(file);
    assert.doesNotMatch(text, /\/Users\/|\/home\/[a-z]|\/private\/(tmp|var)|C:\\Users|\.gemini|\.parano1d|Application Support/i, `${name}: no local path`);
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, `${name}: no e-mail address`);
    assert.doesNotMatch(text, /\b[0-9a-f]{64}\b/i, `${name}: no 64-hex key-like value`);
    assert.doesNotMatch(text, /\b0x[0-9a-fA-F]{40}\b/, `${name}: no real-looking ETH address`);
    assert.doesNotMatch(text, /-----BEGIN [A-Z ]*PRIVATE KEY-----|nsec1[02-9ac-hj-np-z]{20,}/, `${name}: no private key material`);
  }
});
