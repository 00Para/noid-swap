#!/usr/bin/env node
"use strict";
/*
 * noid-swap read-only console.
 *
 *   node ui/app/server.js [--mock] [--port 8787] [--host 127.0.0.1] [--config ui/app/swaps.json]
 *
 * Serves index.html / app.js / styles.css (+ ../tokens.css when present) and
 *   GET /api/health         server mode, uptime, node labels, RPC stats
 *   GET /api/swaps          every configured swap, aggregated
 *   GET /api/swaps/<id>     one swap
 *
 * The operator page (/) guides ONE swap from a run folder:
 *   --run DIR [--run DIR2]     the run folder (and optional public copies) of scripts/live: last-tick-ROLE.json, loop-ROLE.txt, bundle, ...
 *   --demo                     start on the demo fixtures (every phase, both abort paths); /api/demo is always available
 *   --allow-run-readonly       let the page start the read-only helpers of lib/runner.js (default off; 127.0.0.1 only; token + same-origin)
 *   --allow-actions            ACTIONS MODE (default off; implies the read-only runner; 127.0.0.1 only; token + same-origin on every POST):
 *                              the page performs the steps of a swap through a fixed table (lib/actions.js); a spend also needs the gate of
 *                              lib/gate.js. Needs --run RUN_FOLDER --run PUBLIC_COPY_DIR (the second holds the audit log) or --audit-dir.
 *   POST /api/action {"id"} | /api/spend {"id","typed"} | /api/autopilot {"on","role",...} | /api/funded | /api/newswap {fields,replace}   (only with --allow-actions)
 *   GET  /api/run              the run folder, parsed and stripped of anything secret-bearing
 *   GET  /api/demo?scenario=&role=&step=&flags=
 *   POST /api/helper           {"id": ...} -> lib/runner.js (only with --allow-run-readonly)
 * Program mode also has POST /api/record-close {swap, txid} (record a close made elsewhere: tick --apply --closed-by, nothing is sent).
 * The previous chain-polling console stays at /console (and /api/swaps).
 *
 * What it never does (without --allow-actions): send a transaction, call a wallet_* / submit* / create*
 * method (the allowlist in lib/rpc.js refuses them before any socket is
 * opened), read a *.swap.json, a key file, or anything but the configured
 * object/bundle/status files. It binds loopback only (127.0.0.1, ::1 or localhost): any other --host is refused in EVERY mode.
 * Every request to /api/ (GET too) needs the per-start token in the x-swap-token header (the start URL carries it after #token=, the page sends it);
 * a missing or wrong token is a plain 401. Static files (the pages) need none.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");

const { HttpJsonRpc, FixtureRpc, redactUrl } = require("./lib/rpc");
const { observeNoid } = require("./lib/noid");
const { observeEth } = require("./lib/eth");
const { parseStatusText } = require("./lib/statusfile");
const { loadConfig, loadTerms, termsFrom, refuseSecretFile } = require("./lib/config");
const { buildSwapView } = require("./lib/aggregate");
const crypto = require("crypto");
const { readRun, wslParts } = require("./lib/runfolder");
const { demoPayload, scenarioList, FLAGS: DEMO_FLAGS } = require("./lib/demo");
const { ReadOnlyRunner, validateConfig, TABLE: RUNNER_TABLE } = require("./lib/runner");
const { ActionRunner, validateActionsConfig, runNumberOf, defaultRepoLiveDir, TABLE: ACTION_TABLE } = require("./lib/actions");
const { AuditLog } = require("./lib/audit");
const { validateForm, writeEnvLocal, envLocalState, PROFILES: FORM_PROFILES, ROLES: FORM_ROLES, LOCK_KINDS, pinFor, programPinFor, PROGRAM_PROFILES, MAINNET_PROFILES, PRODUCTION_FEE_DEFAULTS, feeDefaultsFor, ASSETS, ASSET_SPECS, PINNED_CONTRACT, PINNED_ERC20_CONTRACT, ERC20_MAINNET_UNDEPLOYED_MSG, NATIVE_MAINNET_UNDEPLOYED_MSG, isErc20Asset, nativeAssetOf } = require("./lib/swapform");
const invitation = require("./lib/invitation");
const { pathCandidates } = require("./lib/runfolder");
const { handleActionPost, ACTION_POSTS } = require("./lib/actionroutes");
const { RunLock, LazyRunLock } = require("./lib/runlock");
const { TICK_FRESH_S } = require("./lib/gate");
const { Autopilot, STEP_MS } = require("./lib/autopilot");
const { programWords } = require("./lib/programwords");
const { BoardHost } = require("./lib/board/host");
const { SwapSet, ID_RE: SWAP_ID_RE, barNetwork } = require("./lib/swapset");
const practice = require("./lib/practice");
const offerpost = require("./lib/offerpost");
const soloffer = require("./lib/soloffer");
const { createOrderbookRoutes, ORDERBOOK_BODY_MAX, ORDERBOOK_POST_PATHS } = require("./lib/orderbook-routes");
const { recordCloseTxid, RECORD_CLOSE_ID } = require("./lib/stepexec");
const programsettings = require("./lib/programsettings");
const runsettings = require("./lib/runsettings");
const { applyNodeOverrides } = require("./lib/restore");
const newSwapNotice = require("./lib/newswapnotice");
const payoutHistory = require("./lib/payouthistory");
const Launch = require("./lib/launchfacts");
const marketfetch = require("./lib/marketfetch");
const { ETH_RE: WALLET_ETH_RE, NOID_RE: WALLET_NOID_RE } = require("./lib/walletrun");
const solOps = require("./lib/sol-ops");
const solRoutes = require("./lib/sol-routes");
const solBackup = require("./lib/sol-backup");
const { createSolAutopilot } = require("./lib/sol-autopilot");
const btcOps = require("./lib/btc-ops");
const btcRoutes = require("./lib/btc-routes");

const APP_DIR = __dirname;
const UI_DIR = path.join(APP_DIR, "..");
const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/operator.js": ["operator.js", "text/javascript; charset=utf-8"],
  "/operator.css": ["operator.css", "text/css; charset=utf-8"],
  "/phases.js": ["lib/phases.js", "text/javascript; charset=utf-8"],
  "/viewmodel.js": ["lib/viewmodel.js", "text/javascript; charset=utf-8"],
  "/enginetext.js": ["lib/enginetext.js", "text/javascript; charset=utf-8"],
  "/programwords.js": ["lib/programwords.js", "text/javascript; charset=utf-8"],
  // the launch screens' shared pieces (figures, the limits card, the needs-you texts) and their stylesheet, linked after operator.css
  "/launchfacts.js": ["lib/launchfacts.js", "text/javascript; charset=utf-8"],
  "/marketref.js": ["lib/marketref.js", "text/javascript; charset=utf-8"],
  "/limitstext.js": ["lib/limitstext.js", "text/javascript; charset=utf-8"],
  "/needtext.js": ["lib/needtext.js", "text/javascript; charset=utf-8"],
  "/qr.js": ["lib/qr.js", "text/javascript; charset=utf-8"],
  "/launch.css": ["launch.css", "text/css; charset=utf-8"],
  "/actions.js": ["actions.js", "text/javascript; charset=utf-8"],
  "/program.js": ["program.js", "text/javascript; charset=utf-8"],
  "/stagecard.js": ["stagecard.js", "text/javascript; charset=utf-8"],
  // the practice swap's screens (lib/practice.js is its server side)
  "/practice.js": ["practice.js", "text/javascript; charset=utf-8"],
  // the offer board's screens (P3.7): the page code, its DOM-free logic and its stylesheet (the tokens are operator.css's)
  "/board.js": ["board.js", "text/javascript; charset=utf-8"],
  "/boardview.js": ["lib/boardview.js", "text/javascript; charset=utf-8"],
  "/board.css": ["board.css", "text/css; charset=utf-8"],
  // the two-sided orderbook panel (Stage 3B): browser UI & scoped dark stylesheet
  "/orderbook-panel.js": ["orderbook-panel.js", "text/javascript; charset=utf-8"],
  "/release-scope.js": ["release-scope.js", "text/javascript; charset=utf-8"],
  "/orderbook.css": ["orderbook.css", "text/css; charset=utf-8"],
  "/sol-panel.js": ["sol-panel.js", "text/javascript; charset=utf-8"],
  "/sol.css": ["sol.css", "text/css; charset=utf-8"],
  "/btc-panel.js": ["btc-panel.js", "text/javascript; charset=utf-8"],
  "/btc.css": ["btc.css", "text/css; charset=utf-8"],
  "/console": ["console.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  // the operator page's three typefaces, served from here because the content policy allows no other origin (ui/app/fonts/README.md)
  "/mark.svg": ["mark.svg", "image/svg+xml"],
  "/fonts/InterVariable.woff2": ["fonts/InterVariable.woff2", "font/woff2"],
  "/fonts/SpaceGrotesk-wght.woff2": ["fonts/SpaceGrotesk-wght.woff2", "font/woff2"],
  "/fonts/JetBrainsMono-wght.woff2": ["fonts/JetBrainsMono-wght.woff2", "font/woff2"],
};

function parseArgs(argv) {
  const o = {
    mock: false,
    port: 8787,
    host: "127.0.0.1",
    config: path.join(APP_DIR, "swaps.json"),
    mockDir: path.join(APP_DIR, "mock"),
    runDirs: process.env.NOID_RUN_DIR ? [process.env.NOID_RUN_DIR] : [],
    demo: false,
    allowRunReadonly: false,
    allowActions: false,
    auditDir: null,
    runNumber: null,
    repoLiveDir: null,
    wslDistro: null,
    helpersDir: null,
    wslRunDir: null,
    solDir: process.env.NOID_SOL_DIR || null,
    btcDir: process.env.NOID_BTC_DIR || null,
    walletPath: process.env.NOID_WALLET_PATH || null,
    role: "both",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mock") o.mock = true;
    else if (a === "--port") o.port = Number(argv[++i]);
    else if (a === "--host") o.host = i + 1 < argv.length ? String(argv[++i]) : ""; // a missing value is refused below, never "all interfaces"
    else if (a === "--config") o.config = argv[++i];
    else if (a === "--mock-dir") o.mockDir = argv[++i];
    else if (a === "--run") {
      if (!o.runFromArgs) o.runDirs = [];
      o.runFromArgs = true;
      o.runDirs.push(argv[++i]);
    } else if (a === "--demo") o.demo = true;
    else if (a === "--allow-run-readonly") o.allowRunReadonly = true;
    else if (a === "--allow-actions") o.allowActions = true;
    else if (a === "--board") o.board = true;
    else if (a === "--board-config") o.boardConfig = argv[++i];
    else if (a === "--audit-dir") o.auditDir = argv[++i];
    else if (a === "--run-number") o.runNumber = Number(argv[++i]);
    else if (a === "--repo-live-dir") o.repoLiveDir = argv[++i];
    else if (a === "--wsl-distro") o.wslDistro = argv[++i];
    else if (a === "--helpers-dir") o.helpersDir = argv[++i];
    else if (a === "--wsl-run-dir") o.wslRunDir = argv[++i];
    else if (a === "--sol-dir") o.solDir = argv[++i];
    else if (a === "--btc-dir") o.btcDir = argv[++i];
    else if (a === "--wallet-path") o.walletPath = argv[++i];
    else if (a === "--role") {
      o.role = argv[++i];
      if (!["alice", "bob", "both"].includes(o.role)) throw new Error("--role must be alice, bob or both");
    }
    else if (a === "--help" || a === "-h") {
      process.stdout.write("usage: node ui/app/server.js [--run DIR [--run PUBLIC_DIR]] [--sol-dir DIR] [--btc-dir DIR] [--wallet-path FILE] [--demo] [--allow-run-readonly | --allow-actions [--audit-dir DIR] [--run-number N] [--repo-live-dir /abs/scripts/live]] [--board --board-config FILE] [--role alice|bob|both] [--wsl-distro NAME] [--helpers-dir /abs/bin] [--wsl-run-dir /abs/run] [--mock] [--port 8787] [--host 127.0.0.1] [--config swaps.json]\n");
      process.exit(0);
    } else throw new Error(`unknown argument ${a}`);
  }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) throw new Error("--port must be 0..65535");
  return o;
}

const nowS = () => Math.floor(Date.now() / 1000);

/** One status-file read: tries the given path, then the \\wsl$ spelling of a \\wsl.localhost path. */
function readStatusFile(p) {
  if (!p) return { connected: false, reason: "no status file configured", path: null };
  refuseSecretFile(p, "status_file");
  const candidates = [p];
  if (/^\\\\wsl\.localhost\\/i.test(p)) candidates.push(p.replace(/^\\\\wsl\.localhost\\/i, "\\\\wsl$\\"));
  else if (/^\\\\wsl\$\\/i.test(p)) candidates.push(p.replace(/^\\\\wsl\$\\/i, "\\\\wsl.localhost\\"));
  let lastErr = null;
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      const text = fs.readFileSync(c, "utf8");
      const view = parseStatusText(text);
      if (!view) return { connected: false, reason: "status file has no tick block", path: c };
      return { connected: true, view, mtime: Math.floor(st.mtimeMs / 1000), path: c };
    } catch (e) {
      lastErr = e;
    }
  }
  return { connected: false, reason: `engine view not connected: ${lastErr ? lastErr.code || lastErr.message : "unreadable"}`, path: p };
}

/** Live mode: one HTTP client per distinct URL so swaps on the same node share the 10 s cache. */
class LiveSources {
  constructor(swaps) {
    this.clients = new Map();
    this.swaps = swaps;
    for (const s of swaps) {
      s.noid_rpc_label = redactUrl(s.noid_rpc);
      s.eth_rpc_label = redactUrl(s.eth.rpc);
    }
  }
  client(url, chain) {
    const key = chain + " " + url;
    if (!this.clients.has(key)) this.clients.set(key, new HttpJsonRpc(url, chain));
    return this.clients.get(key);
  }
  terms(cfg) {
    return loadTerms(cfg);
  }
  noidRpc(cfg) {
    return this.client(cfg.noid_rpc, "noid");
  }
  ethRpc(cfg) {
    return this.client(cfg.eth.rpc, "eth");
  }
  engine(cfg) {
    return readStatusFile(cfg.status_file);
  }
  stats() {
    const out = {};
    for (const [k, c] of this.clients) out[k.replace(/ .*/, "") + " " + c.label] = c.stats;
    return out;
  }
}

/** Mock mode: fixtures from mock/<id>.json, heights advancing with wall time. */
class MockSources {
  constructor(swaps, dir) {
    this.start = nowS();
    this.files = new Map();
    this.swaps = swaps;
    for (const s of swaps) {
      const f = path.join(dir, `${s.id}.json`);
      if (!fs.existsSync(f)) throw new Error(`mock mode: ${f} not found`);
      const m = JSON.parse(fs.readFileSync(f, "utf8"));
      this.files.set(s.id, m);
      s.noid_rpc_label = "mock";
      s.eth_rpc_label = "mock";
      s.status_file = m.status_text ? `mock:${s.id}` : null;
      if (m.fund_txid) s.fund_txid = m.fund_txid;
      if (m.close_txid) s.close_txid = m.close_txid;
    }
  }
  elapsed() {
    return nowS() - this.start;
  }
  terms(cfg) {
    const m = this.files.get(cfg.id);
    if (m.terms) return termsFrom(m.terms.object || null, m.terms.bundle || null);
    return loadTerms(cfg);
  }
  noidRpc(cfg) {
    const m = this.files.get(cfg.id);
    const adv = m.advance === false ? 0 : Math.floor(this.elapsed() / 30);
    return new FixtureRpc(m.noid, "noid", {
      transform: (method, params, result) => {
        if (!adv) return result;
        if (method === "paranoid_blockCount") return result + adv;
        if (method === "paranoid_getObjectInstances" && result && typeof result.height === "number") return { ...result, height: result.height + adv };
        if (method === "paranoid_getObjectStatus" && result && typeof result.tip_height === "number")
          return { ...result, tip_height: result.tip_height + adv, next_call_height: result.next_call_height + adv };
        return result;
      },
    });
  }
  ethRpc(cfg) {
    const m = this.files.get(cfg.id);
    const el = m.advance === false ? 0 : this.elapsed();
    const blocks = Math.floor(el / 12);
    return new FixtureRpc(m.eth, "eth", {
      transform: (method, params, result) => {
        if (!el) return result;
        if (method === "eth_blockNumber") return "0x" + (Number(BigInt(result)) + blocks).toString(16);
        if (method === "eth_getBlockByNumber" && result && (params[0] === "latest" || params[0] === "finalized")) {
          return {
            ...result,
            number: "0x" + (Number(BigInt(result.number)) + blocks).toString(16),
            timestamp: "0x" + (Number(BigInt(result.timestamp)) + el).toString(16),
          };
        }
        return result;
      },
    });
  }
  engine(cfg) {
    const m = this.files.get(cfg.id);
    if (!m.status_text) return { connected: false, reason: "no status file in this mock", path: null };
    const view = parseStatusText(m.status_text);
    return { connected: !!view, view, mtime: nowS() - (m.status_age_s || 30), path: `mock:${cfg.id}`, reason: view ? null : "mock status text unparsable" };
  }
  stats() {
    return { mode: "mock", elapsed_s: this.elapsed() };
  }
}

async function settle(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

async function collectSwap(sources, cfg) {
  const now = nowS();
  let terms;
  try {
    terms = sources.terms(cfg);
  } catch (e) {
    return {
      id: cfg.id,
      label: cfg.label,
      role: cfg.role,
      generated_at: now,
      error: `terms unavailable: ${e.message}`,
      phase: { source: "none", value: "unknown", label: "terms unavailable", stale: true },
      noid: { ok: false, stale: true, reason: "not polled: terms unavailable" },
      eth: { ok: false, stale: true, reason: "not polled: terms unavailable" },
      engine: { connected: false, reason: "not read: terms unavailable" },
      timers: {},
      steps: [],
      checks: [],
      receipts: [],
    };
  }
  const [noid, eth] = await Promise.all([
    settle(() => observeNoid(sources.noidRpc(cfg), { opening_hex: terms.opening_hex, fund_txid: cfg.fund_txid, close_txid: cfg.close_txid }, nowS)),
    settle(() => observeEth(sources.ethRpc(cfg), { contract: cfg.eth.contract, lock_id: cfg.eth.lock_id, from_block: cfg.eth.from_block }, nowS)),
  ]);
  const engine = sources.engine(cfg);
  return buildSwapView({ cfg, terms, noid, eth, engine, now });
}

async function collectAll(sources) {
  const swaps = await Promise.all(sources.swaps.map((cfg) => collectSwap(sources, cfg)));
  return { generated_at: nowS(), swaps };
}

const CSP_TERMINAL = "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
// Program mode (step 4.9): the page and the API are served on a private scheme; the same policy with 'self' written out as that origin.
const SCHEME_NAME = "no1d";
const SCHEME_HOST = "app";
const SCHEME_ORIGIN = `${SCHEME_NAME}://${SCHEME_HOST}`;
const CSP_SCHEME = CSP_TERMINAL.replace(/'self'/g, SCHEME_ORIGIN);

function send(res, status, body, type, csp) {
  return sendWith(csp || CSP_TERMINAL, res, status, body, type);
}

function sendWith(csp, res, status, body, type = "application/json; charset=utf-8") {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": csp,
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
  });
  res.end(data);
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * DNS-rebinding guard: the Host header must name the loopback address and the port this socket listens on.
 * Applied to every request, GET included, so a page on another origin cannot read the API through a rebound name.
 */
function hostOk(req) {
  const h = String(req.headers.host || "").toLowerCase();
  const m = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/.exec(h);
  if (!m) return false;
  return Number(m[2] || 80) === req.socket.localPort;
}

/** Same-origin check for a POST: an Origin header equal to http://<Host>, and Sec-Fetch-Site (when sent) same-origin. */
function originOk(req) {
  const origin = req.headers.origin;
  if (!origin || origin !== `http://${req.headers.host}`) return false;
  const sfs = req.headers["sec-fetch-site"];
  return sfs === undefined || sfs === "same-origin";
}

function tokenOk(server, req) {
  const got = Buffer.from(String(req.headers["x-swap-token"] || ""));
  const want = server.runToken ? Buffer.from(server.runToken) : null;
  if (!want || got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}

function readBody(req, max = 512) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const chunks = [];
    let over = false;
    req.on("data", (c) => {
      if (over) return; // keep draining so the 413 can be answered on the same connection
      n += c.length;
      if (n > max) {
        over = true;
        chunks.length = 0;
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** The runner configuration from the options and the run folder's own path; fields are null when they cannot be derived. */
function runnerConfig(opts) {
  const first = (opts.runDirs || [])[0] || "";
  const wsl = wslParts(first);
  const distro = opts.wslDistro || (wsl ? wsl.distro : null);
  let runDir = opts.wslRunDir || (wsl ? wsl.linux : null);
  if (!runDir && !distro && /^\//.test(first)) runDir = first;
  const binDir = opts.helpersDir || (runDir ? runDir.replace(/\/+$/, "") + "/bin" : null);
  return { distro: distro || null, runDir, binDir };
}

/** runnerConfig plus what the actions mode needs: the run number, the repository's scripts/live as WSL sees it, the run folders. */
function actionsConfig(opts) {
  const rc = runnerConfig(opts);
  return { ...rc, runNumber: Number.isInteger(opts.runNumber) ? opts.runNumber : runNumberOf(rc.runDir), role: opts.role || "both", repoLiveDir: opts.repoLiveDir || defaultRepoLiveDir(), runDirs: opts.runDirs || [], skipFolderCheck: !!opts.skipFolderCheck };
}

/** First spelling of a directory that exists (\\wsl.localhost\... or \\wsl$\...). */
function resolveDir(dir) {
  for (const c of pathCandidates(dir)) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      /* next spelling */
    }
  }
  return dir;
}

/** Reads from another site or another origin are refused when the actions mode is on (browsers send these headers on every fetch). */
function crossSiteRead(req, ownOrigin = `http://${req.headers.host}`) {
  const sfs = req.headers["sec-fetch-site"];
  if (sfs !== undefined && sfs !== "same-origin" && sfs !== "none") return true;
  const origin = req.headers.origin;
  return origin !== undefined && origin !== ownOrigin;
}

function formInfo(opts, actions) {
  const dir = resolveDir((opts.runDirs || [])[0] || "");
  return {
    run_number: actions.cfg.runNumber,
    roles: FORM_ROLES,
    lock_kinds: LOCK_KINDS,
    profiles: Object.fromEntries(Object.entries(FORM_PROFILES).map(([k, v]) => [k, { chain: v.chain, max_noid: Number(v.max_noid_micro) / 1e6, max_eth: Number(v.max_eth_wei) / 1e18 }])),
    env_local: envLocalState(dir),
  };
}

function runPayload(opts, runner, actions, board) {
  const now = nowS();
  const cfg = runnerConfig(opts);
  const run = readRun(opts.runDirs || [], now);
  // A single-role console does not use the other role's files: whatever the run folder holds for it (an old copy, another machine's tick) is not shown.
  const role = opts.role || "both";
  if (role !== "both" && run.roles) run.roles = { ...run.roles, [role === "alice" ? "bob" : "alice"]: null };
  return {
    mode: "run",
    server_now: now,
    role,
    ...run,
    commands: { bin: cfg.binDir || "$L/bin", linux_run: cfg.runDir || null },
    runner: { enabled: !!runner, items: runner ? runner.describe() : [] },
    actions: actions ? { ...actions.view(run), form: formInfo(opts, actions) } : { enabled: false },
    // the offer board (piece 3, --board): enum codes and numbers only, no key, no secret, no free text from a message; null without the flag
    board: board ? board.view() : null,
  };
}

/** Adapter writing sanitized, path-free, secret-free orderbook mutations into an append-only AuditLog. */
function makeOrderbookAuditAdapter(auditInstance, role) {
  if (!auditInstance || typeof auditInstance.append !== "function") return undefined;
  return (entry) => {
    if (!entry || typeof entry !== "object") return;
    const action = entry.action === "orderbook-status" ? "orderbook-status" : "orderbook-post";
    const pair =
      typeof entry.chain === "string" && typeof entry.network === "string" && typeof entry.asset === "string"
        ? `${entry.chain}/${entry.network}/${entry.asset}`
        : null;
    const summary = [
      typeof entry.side === "string" ? entry.side : null,
      pair,
      typeof entry.status === "string" ? `status=${entry.status}` : null,
      entry.withdraw === true ? "withdraw=true" : null,
      Number.isInteger(entry.accepted) && Number.isInteger(entry.total) ? `relays=${entry.accepted}/${entry.total}` : null,
    ]
      .filter(Boolean)
      .join(" ");
    const detail = typeof entry.d === "string" && /^[0-9a-f]{32}$/.test(entry.d) ? `d=${entry.d}` : null;
    auditInstance.append({
      action,
      role: role || null,
      phase: "note",
      result: summary || action,
      detail,
    });
  };
}

function createServer(opts) {
  const swaps = loadConfig(opts.config);
  const sources = opts.mock ? new MockSources(swaps, opts.mockDir) : new LiveSources(swaps);
  const startedAt = nowS();
  const host = opts.host === undefined || opts.host === null ? "127.0.0.1" : String(opts.host);
  // Loopback only, in every mode: the page and its API show a swap's terms, addresses and notes, and with the runner or actions on they can start helpers.
  if (!LOOPBACK.has(host)) throw new Error(`--host ${host} is refused: this console binds to loopback only (127.0.0.1, ::1 or localhost), in every mode`);
  let runner = null;
  // One random key per start, in every mode: every /api/ request (GET too) must carry it, so another local account cannot read the run through the port.
  const runToken = crypto.randomBytes(24).toString("hex");
  let actions = null;
  let audit = null;
  let autopilot = null;
  let boardHost = null;
  let autopilotTimer = null;
  let runLock = null;
  const hasExplicitSolDir = Boolean((opts.sol && opts.sol.solDir) || opts.solDir || process.env.NOID_SOL_DIR);
  const hasExplicitBtcDir = Boolean((opts.btc && opts.btc.btcDir) || opts.btcDir || process.env.NOID_BTC_DIR);
  const nonEthOnlyActions = Boolean(opts.allowActions && !opts.allowRunReadonly && !(opts.runDirs || []).length && !opts.board && (hasExplicitSolDir || hasExplicitBtcDir));
  if ((opts.allowRunReadonly || opts.allowActions) && !nonEthOnlyActions) {
    const flag = opts.allowActions ? "--allow-actions" : "--allow-run-readonly";
    const rc = runnerConfig(opts);
    const errs = validateConfig(rc);
    if (errs.length) throw new Error(`${flag}: ${errs.join("; ")} (give --wsl-distro / --helpers-dir / --wsl-run-dir, or a \\\\wsl.localhost run folder)`);
    // RUN reaches the helpers (their public copy folder, where check-object.sh looks for the object file, follows from it)
    const runNumber = Number.isInteger(opts.runNumber) ? opts.runNumber : runNumberOf(rc.runDir);
    // No silent fallback to the helpers' default run (4): their public copy folder, and so check-object's object file, follow from RUN.
    if (!opts.runnerOverride && runNumber === null) throw new Error(`${flag}: no run number can be derived from the run folder (${rc.runDir || "none"}): name the folder live-run-N or give --run-number N`);
    runner = opts.runnerOverride || new ReadOnlyRunner({ ...rc, runNumber, role: opts.role || "both", timeoutMs: opts.runnerTimeoutMs });
  }
  if (opts.allowActions && !nonEthOnlyActions) {
    if (!(opts.runDirs || []).length) throw new Error("--allow-actions needs --run RUN_FOLDER (the WSL run folder, e.g. \\\\wsl.localhost\\Ubuntu-24.04\\home\\USER\\live-run-N)");
    const ac = actionsConfig(opts);
    const errs = validateActionsConfig(ac);
    if (errs.length) throw new Error(`--allow-actions: ${errs.join("; ")}`);
    const auditDir = opts.auditDir || (opts.runDirs || [])[1];
    if (!auditDir) throw new Error("--allow-actions needs a public copy directory for the audit log: give a second --run PUBLIC_DIR or --audit-dir DIR");
    // One console per run folder: two would each keep their own latches and busy flag, and a click in one would be invisible to the other.
    // A run folder that does not exist yet (the "Install helpers" action creates it): start anyway WITHOUT a lock; the lock is taken as soon as
    // the folder exists, it is looked at again before every action, and until it is held nothing but the install step runs (lib/runlock.js).
    const runFolder = resolveDir(opts.runDirs[0]);
    if (!LazyRunLock.exists(runFolder)) {
      runLock = new LazyRunLock(opts.runDirs[0], { resolve: resolveDir, role: opts.role || "both" });
      // the audit log is written before the install step runs: its folder (the public copy) is made when it is missing too
      if (!opts.auditOverride) {
        try {
          fs.mkdirSync(resolveDir(auditDir), { recursive: true });
        } catch (e) {
          throw new Error(`the run folder does not exist yet and the audit folder ${auditDir} cannot be made (${e.code || e.message})`);
        }
      }
    } else {
      try {
        runLock = RunLock.acquire(runFolder, { role: opts.role || "both" });
      } catch (e) {
        // a file-system error (a wrong path, a distro that is not there) is not a lock problem: say which folder
        if (e && typeof e.code === "string") throw new Error(`the run folder ${runFolder} cannot be used (${e.code}): check the path and that the WSL distro is running. ${String(e.message).slice(0, 160)}`);
        throw e;
      }
    }
    try {
      audit = opts.auditOverride || new AuditLog(resolveDir(auditDir), { role: opts.role || "both" });
      actions = new ActionRunner(ac, { audit, runLock, ...(opts.actionsDeps || {}) });
      autopilot = new Autopilot(actions);
    } catch (e) {
      runLock.release();
      throw e;
    }
  }
  // The offer board (piece 3): only with --board, in the actions mode, for ONE role per machine, never on a production run. Anything else is refused at start.
  if (opts.board) {
    try {
      if (!opts.allowActions || !actions) throw new Error("--board needs --allow-actions (the board drives the swap through the console's own actions)");
      if (!["alice", "bob"].includes(opts.role)) throw new Error("--board needs --role alice or --role bob (a board run is a wallet run: one role per machine)");
      if (!opts.boardSettings) throw new Error("--board needs its settings (--board-config FILE)");
      boardHost = new BoardHost({ actions, autopilot, role: opts.role, settings: opts.boardSettings, deps: opts.boardDeps || {} });
      boardHost.start();
    } catch (e) {
      if (runLock) runLock.release();
      throw new Error(`--board: ${e.message}`);
    }
  }
  const obDeps = opts.orderbookDeps && typeof opts.orderbookDeps === "object" ? opts.orderbookDeps : {};
  const orderbookRoutes =
    opts.orderbookRoutes ||
    createOrderbookRoutes({
      book: opts.orderbookBook !== undefined ? opts.orderbookBook : obDeps.book,
      poster: opts.orderbookPoster !== undefined ? opts.orderbookPoster : obDeps.poster,
      publish: opts.orderbookPublisher !== undefined ? opts.orderbookPublisher : obDeps.publish,
      marketRef: opts.orderbookMarketRef !== undefined ? opts.orderbookMarketRef : obDeps.marketRef,
      makerQuotes: opts.orderbookMakerQuotes !== undefined ? opts.orderbookMakerQuotes : obDeps.makerQuotes,
      assertLock:
        opts.orderbookAssertLock ||
        obDeps.assertLock ||
        (runLock
          ? () => {
              const v = runLock.verify();
              if (!v || !v.ok) {
                throw Object.assign(new Error("The run folder's lock is no longer held."), { status: 409 });
              }
            }
          : undefined),
      auditLog:
        opts.orderbookAuditLog ||
        obDeps.auditLog ||
        (audit ? makeOrderbookAuditAdapter(audit, opts.role || "both") : undefined),
      now: opts.orderbookNow !== undefined ? opts.orderbookNow : obDeps.now,
      defaultDataDir:
        opts.orderbookDataDir !== undefined
          ? opts.orderbookDataDir
          : obDeps.defaultDataDir !== undefined
            ? obDeps.defaultDataDir
            : opts.runDirs && opts.runDirs.length
              ? resolveDir(opts.runDirs[0])
              : null,
      pinnedPrograms: opts.orderbookPinnedPrograms !== undefined ? opts.orderbookPinnedPrograms : obDeps.pinnedPrograms,
      powBits: opts.orderbookPowBits !== undefined ? opts.orderbookPowBits : obDeps.powBits,
      minPowBits: opts.orderbookMinPowBits !== undefined ? opts.orderbookMinPowBits : obDeps.minPowBits,
    });
  const standaloneSolDeps = createStandaloneSolDeps(opts);
  const standaloneSolOps = standaloneSolDeps.solOps || solOps.createSolOps(standaloneSolDeps);
  let solAutopilot = null;
  let solRpcConfigSetter = null;
  let solRpcHintListener = null;
  if (opts.solAutopilot !== null && standaloneSolDeps.solAutopilot !== null) {
    if (opts.solAutopilot && typeof opts.solAutopilot.status === "function") {
      solAutopilot = opts.solAutopilot;
    } else if (standaloneSolDeps.solAutopilot && typeof standaloneSolDeps.solAutopilot.status === "function") {
      solAutopilot = standaloneSolDeps.solAutopilot;
    } else if (standaloneSolDeps.solDir) {
      const apBundle = createServerSolAutopilot({
        solDeps: standaloneSolDeps,
        solOpsInst: standaloneSolOps,
        program: null,
        intervalMs: opts.solAutopilotIntervalMs,
        tickCooldownMs: opts.solAutopilotTickCooldownMs,
      });
      solAutopilot = apBundle.autopilot;
      solRpcConfigSetter = apBundle.setSolRpcConfig;
      solRpcHintListener = apBundle.onSolRpcHint;
    }
  }
  const solHandler = solRoutes.createSolRoutes({
    ...standaloneSolDeps,
    solOps: standaloneSolOps,
    solAutopilot,
    setSolRpcConfig: standaloneSolDeps.setSolRpcConfig || solRpcConfigSetter,
    onSolRpcHint: standaloneSolDeps.onSolRpcHint || solRpcHintListener,
    authToken: null,
    send,
  });
  const btcHandler = btcRoutes.createBtcRoutes({ ...createStandaloneBtcDeps(opts), authToken: null, send });
  // The request function of terminal mode, a plain (req, res) handler. Program mode has its own, programRequestHandler below, for the private scheme.
  const requestHandler = async (req, res) => {
    try {
      if (!hostOk(req)) return send(res, 403, { error: "unexpected Host header: this console answers on 127.0.0.1 / localhost only" });
      const url = new URL(req.url, "http://localhost");
      const p = url.pathname;

      if (req.method === "POST" && p === "/api/helper") {
        if (actions) return send(res, 403, { error: "the read-only helper runner is replaced by the actions (POST /api/action): one runner, one busy flag, one audit log" });
        if (!runner) return send(res, 403, { error: "the read-only helper runner is off (start with --allow-run-readonly)" });
        if (!originOk(req)) return send(res, 403, { error: "cross-origin or missing Origin" });
        if (!tokenOk(server, req)) return send(res, 403, { error: "missing or wrong token (use the URL printed at start)" });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(res, 415, { error: "application/json required" });
        let body;
        try {
          body = parseJsonBody(await readBody(req));
        } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : "body is not JSON" });
        }
        if (!body || typeof body.id !== "string") return send(res, 400, { error: 'body must be {"id": "..."}' });
        try {
          const result = await runner.run(body.id);
          return send(res, 200, result);
        } catch (e) {
          return send(res, e.status || 400, { error: e.message });
        }
      }

      if (req.method === "POST" && ACTION_POSTS.has(p)) {
        if (!actions) return send(res, 403, { error: "the actions mode is off (start with --allow-actions)" });
        if (!originOk(req)) return send(res, 403, { error: "cross-origin or missing Origin" });
        if (!tokenOk(server, req)) return send(res, 403, { error: "missing or wrong token (use the URL printed at start)" });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(res, 415, { error: "application/json required" });
        let body;
        try {
          body = parseJsonBody(await readBody(req, p === "/api/newswap" ? 4096 : 512));
        } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : "body is not JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body must be a JSON object" });
        try {
          const out = handleActionPost(p, body, { actions, runDir: resolveDir(opts.runDirs[0]), board: boardHost });
          return send(res, out.status || 200, out.body);
        } catch (e) {
          return send(res, e.status || 400, { error: e.message, reasons: e.reasons || undefined, errors: e.errors || undefined });
        }
      }

      if (req.method === "POST" && ORDERBOOK_POST_PATHS.has(p)) {
        if (!actions) return send(res, 403, { error: "the actions mode is off (start with --allow-actions)" });
        if (crossSiteRead(req)) return send(res, 403, { error: "cross-site request refused" });
        if (!originOk(req)) return send(res, 403, { error: "cross-origin or missing Origin" });
        if (!tokenOk(server, req)) return send(res, 401, { error: "missing or wrong token" });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(res, 415, { error: "application/json required" });
        let body;
        try {
          body = parseJsonBody(await readBody(req, ORDERBOOK_BODY_MAX[p] || 1024));
        } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : "body is not JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body must be a JSON object" });
        const out = await orderbookRoutes.handlePost(p, body);
        return send(res, out.status, out.body);
      }

      if (req.method === "POST" && p.startsWith("/api/sol/")) {
        if (!originOk(req)) return send(res, 403, { error: "cross-origin or missing Origin" });
        if (!tokenOk(server, req)) return send(res, 403, { error: "missing or wrong token (use the URL printed at start)" });
        if (!opts.allowActions && SOL_ALWAYS_MUTATING_POSTS.has(p)) {
          return send(res, 403, { ok: false, error: "the actions mode is off (start with --allow-actions)" });
        }
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(res, 415, { error: "application/json required" });
        let body;
        try {
          body = parseJsonBody(await readBody(req, SOL_BODY_MAX[p] || 4096));
        } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : "body is not JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body must be a JSON object" });
        if (!opts.allowActions && isSolMutatingPost(p, body)) {
          return send(res, 403, { ok: false, error: "the actions mode is off (start with --allow-actions)" });
        }
        if (await solHandler.handlePost(req, res, p, body)) return;
        return send(res, 404, { error: "not found" });
      }

      if (req.method === "POST" && p.startsWith("/api/btc/")) {
        if (!originOk(req)) return send(res, 403, { error: "cross-origin or missing Origin" });
        if (!tokenOk(server, req)) return send(res, 403, { error: "missing or wrong token (use the URL printed at start)" });
        if (!opts.allowActions && btcRoutes.BTC_ALWAYS_MUTATING_POSTS.has(p)) {
          return send(res, 403, { ok: false, error: "the actions mode is off (start with --allow-actions)" });
        }
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(res, 415, { error: "application/json required" });
        let body;
        try {
          body = parseJsonBody(await readBody(req, btcRoutes.BTC_BODY_MAX[p] || 4096));
        } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : "body is not JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body must be a JSON object" });
        if (!opts.allowActions && btcRoutes.isBtcMutatingPost(p, body)) {
          return send(res, 403, { ok: false, error: "the actions mode is off (start with --allow-actions)" });
        }
        if (await btcHandler.handlePost(req, res, p, body)) return;
        return send(res, 404, { error: "not found" });
      }

      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "read-only console: GET only" });
      if ((actions || p.startsWith("/api/orderbook/") || p.startsWith("/api/sol/") || p.startsWith("/api/btc/")) && p.startsWith("/api/") && crossSiteRead(req)) return send(res, 403, { error: "cross-site read refused" });
      // The token on every API read, whatever the mode: not a page-level secret (it is in the start URL) but the thing another local account does not have.
      if (p.startsWith("/api/") && !tokenOk(server, req)) return send(res, 401, { error: "missing or wrong token: open the start URL printed in the console's terminal (it ends in #token=...)" });
      if (p.startsWith("/api/sol/")) {
        await solHandler.handleGet(req, res, p);
        return;
      }
      if (p.startsWith("/api/btc/")) {
        await btcHandler.handleGet(req, res, p);
        return;
      }

      if (STATIC[p]) {
        const [file, type] = STATIC[p];
        return send(res, 200, fs.readFileSync(path.join(APP_DIR, file)), type);
      }
      if (p === "/tokens.css") {
        const f = path.join(UI_DIR, "tokens.css");
        if (!fs.existsSync(f)) return send(res, 404, "/* ui/tokens.css not present */", "text/css; charset=utf-8");
        return send(res, 200, fs.readFileSync(f), "text/css; charset=utf-8");
      }
      if (p === "/api/health") {
        return send(res, 200, {
          ok: true,
          mode: opts.mock ? "mock" : "live",
          now: nowS(),
          uptime_s: nowS() - startedAt,
          swaps: swaps.map((s) => ({ id: s.id, label: s.label, role: s.role, noid_rpc: s.noid_rpc_label, eth_rpc: s.eth_rpc_label, status_file: !!s.status_file })),
          rpc: sources.stats(),
          read_only: true,
          operator: {
            run_dirs: opts.runDirs || [],
            start_in_demo: !!opts.demo || !(opts.runDirs || []).length,
            demo_requested: !!opts.demo,
            run_readonly_enabled: !!runner,
            helper_ids: runner ? RUNNER_TABLE.map((e) => e.id) : [],
            actions_enabled: !!actions,
            action_ids: actions ? ACTION_TABLE.map((e) => e.id) : [],
          },
        });
      }
      if (p === "/api/run") return send(res, 200, runPayload(opts, runner, actions, boardHost));
      if (p === "/api/demo") {
        const q = url.searchParams;
        const flags = (q.get("flags") || "").split(",").filter((f) => DEMO_FLAGS.includes(f));
        const step = q.get("step");
        return send(res, 200, demoPayload({ scenario: q.get("scenario") || "happy", role: q.get("role") || "alice", step: /^\d+$/.test(step || "") ? Number(step) : step || 0, flags, asset: q.get("asset") || "ETH" }));
      }
      if (p === "/api/demo/scenarios") return send(res, 200, { scenarios: scenarioList(), flags: DEMO_FLAGS });
      if (p === "/api/orderbook/snapshot") {
        const out = await orderbookRoutes.handleGet(p, url.searchParams);
        return send(res, out.status, out.body);
      }
      if (p === "/api/swaps") return send(res, 200, { mode: opts.mock ? "mock" : "live", ...(await collectAll(sources)) });
      const m = /^\/api\/swaps\/([a-z0-9-]+)$/.exec(p);
      if (m) {
        const cfg = swaps.find((s) => s.id === m[1]);
        if (!cfg) return send(res, 404, { error: `no swap ${m[1]}` });
        return send(res, 200, { mode: opts.mock ? "mock" : "live", generated_at: nowS(), swap: await collectSwap(sources, cfg) });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 500, { error: (e && e.message) || String(e) });
    }
  };
  const server = http.createServer(requestHandler);
  server.requestHandler = requestHandler;
  server.sources = sources;
  server.swapsConfig = swaps;
  server.runToken = runToken;
  server.runner = runner;
  server.actions = actions;
  server.autopilot = autopilot;
  server.solAutopilot = solAutopilot;
  server.boardHost = boardHost;
  server.orderbookRoutes = orderbookRoutes;
  // The autopilot's timer exists only in the actions mode: one step every 3 s (it does nothing without an approval file, and nothing while an action runs).
  if (autopilot && opts.autopilotIntervalMs !== 0) {
    // each tick: the wallet run's read-only deposit check first (it starts nothing in a classic run and at most one status per role every 40 s), then the autopilot's step
    autopilotTimer = setInterval(() => {
      try {
        actions.walletPoll();
      } catch {
        /* a failed poll is tried again on the next tick */
      }
      if (boardHost) boardHost.step();
      autopilot.step();
    }, opts.autopilotIntervalMs || STEP_MS);
    autopilotTimer.unref();
    server.on("close", () => clearInterval(autopilotTimer));
  }
  const shouldStartStandaloneSolAutopilot =
    opts.solAutopilotAutoStart === true ||
    (opts.allowActions === true &&
      opts.solAutopilotAutoStart !== false &&
      standaloneSolDeps.solAutopilotAutoStart !== false &&
      opts.autopilotIntervalMs !== 0);
  if (solAutopilot && typeof solAutopilot.start === "function" && shouldStartStandaloneSolAutopilot) {
    solAutopilot.start();
  }
  if (solAutopilot && typeof solAutopilot.stop === "function") {
    server.on("close", () => solAutopilot.stop());
    const origServerClose = server.close.bind(server);
    server.close = (cb) => {
      solAutopilot.stop();
      return origServerClose(cb);
    };
  }
  server.autopilotTimer = autopilotTimer;
  server.runLock = runLock;
  if (runLock) server.on("close", () => runLock.release());
  if (boardHost) server.on("close", () => boardHost.stop());
  server.host = host; // the checked address: the caller binds this one, never a raw option
  return server;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.board) {
    if (!opts.boardConfig) {
      process.stderr.write("noid-swap console: cannot start: --board needs --board-config FILE (relays, the pinned contract, your own addresses)\n");
      process.exit(1);
    }
    try {
      opts.boardSettings = JSON.parse(fs.readFileSync(opts.boardConfig, "utf8"));
    } catch (e) {
      process.stderr.write(`noid-swap console: cannot start: --board-config cannot be read (${e.code || "not JSON"})\n`);
      process.exit(1);
    }
  }
  let server;
  try {
    server = createServer(opts);
  } catch (e) {
    process.stderr.write(`noid-swap console: cannot start: ${e.message}\n`);
    process.exit(1);
  }
  server.listen(opts.port, server.host, () => {
    const a = server.address();
    const base = `http://${a.address}:${a.port}/`;
    process.stdout.write(`noid-swap operator console on ${base}${opts.demo ? "  (starting in DEMO)" : ""}\n`);
    if (!opts.runDirs.length) process.stdout.write("  no run folder given (--run DIR): the page opens on the demo fixtures\n");
    else process.stdout.write(`  run folder: ${opts.runDirs.join("  +  ")}\n`);
    if (server.runLock && server.runLock.isLazy && !server.runLock.held) process.stdout.write(`  RUN FOLDER DOES NOT EXIST YET: ${opts.runDirs[0]}
  No lock is taken. Until the folder exists the only action that works is "1 · Install helpers" (run ${server.actions ? server.actions.cfg.runNumber : "?"}); the console takes the run folder's lock as soon as it does.
`);
    if (server.runLock && server.runLock.replaced) process.stdout.write(`  note: replaced a stale console lock (pid ${server.runLock.replaced.pid}, started ${server.runLock.replaced.started || "?"}) whose process is gone
`);
    if (server.actions) process.stdout.write("  ACTIONS MODE: ON. The page can run the fixed setup, dry-run and watch actions and, after a dry run, the gate's checks and a typed confirmation, the spending helpers. Every action is written to the audit log.\n");
    // The key is needed in every mode: every /api request carries it (the page reads it from the URL fragment and keeps it in memory).
    process.stdout.write(`  Open this URL: its #token=... part is the key every /api request needs; it never leaves this window:\n`);
    process.stdout.write(`  ${base}#token=${server.runToken}\n`);
    if (server.actions) process.stdout.write("  actions: ON (loopback only)\n");
    else if (server.runner) process.stdout.write("  read-only helper runner: ON (loopback only)\n");
    else process.stdout.write("  read-only helper runner: off (default)\n");
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("exit", () => {
    if (server.runLock) server.runLock.release(); // also when the process ends without a clean close
  });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// ====================================================================================================================================================
function parseJsonBody(text) {
  return JSON.parse(text || "{}", (k, v) => {
    // a key that names an object's prototype is refused anywhere in the body (it could change every object of the server)
    if (k === "__proto__" || k === "constructor" || k === "prototype") throw Object.assign(new Error("the body names a reserved key"), { status: 400 });
    return v;
  });
}

/**
 * POST /api/record-close {"swap", "txid"}: "Record a close made elsewhere" (batch D). The request carries the swap and one transaction id and nothing else (any other key is a 400): the executor
 * runs one tick of the swap's own role with `--apply --closed-by TXID` and no other flag (lib/stepexec.js recordClose). It sends nothing, so it has no gate, typed amount or latch, but it
 * takes the runner's busy flag for its time (one action at a time: a second press, or a step that is running, is a 409). A refusal of the tool is a 409 with the tool's own words in `lines`
 * and the swap file unchanged. A request that is not a transaction id is a 400 before anything is asked or logged.
 */
async function recordCloseRoute(swap, body) {
  for (const k of Object.keys(body)) if (k !== "swap" && k !== "txid") return { status: 400, body: { error: "the request carries the swap and the transaction id only" } };
  if (typeof body.txid !== "string" || !recordCloseTxid(body.txid)) return { status: 400, body: { error: "A transaction id is 64 characters, 0 to 9 and a to f, in lower case (it may start with 0x)." } };
  if (!swap.runner || swap.readOnly || !swap.executor || typeof swap.executor.recordClose !== "function") return { status: 409, body: { error: swap.refused || "this folder is not open" } };
  const runner = swap.runner;
  try {
    if (typeof runner.assertLock === "function") runner.assertLock(RECORD_CLOSE_ID);
  } catch (e) {
    return { status: (e && e.status) || 409, body: { error: (e && e.message) || "this folder's lock is not held", recorded: false } };
  }
  if (runner.busy) return { status: 409, body: { error: "Another step of this swap is running. Try again when it has ended.", recorded: false } };
  const mine = { id: RECORD_CLOSE_ID, job: -1, started_ms: Date.now() };
  runner.busy = mine;
  try {
    const r = await swap.executor.recordClose(body.txid);
    if (r.recorded) return { status: 200, body: { ok: true, recorded: true, txid: r.txid, phase_after: r.phase_after || null } };
    return { status: r.status || 409, body: { error: r.why || "The program did not record this close.", recorded: false, tag: r.tag || null, lines: Array.isArray(r.lines) ? r.lines : [] } };
  } catch {
    return { status: 500, body: { error: "The program could not run the check. Nothing was recorded.", recorded: false, lines: [] } };
  } finally {
    if (runner.busy === mine) runner.busy = null;
  }
}

/**
 * POST /api/swap/remove {"swap", "confirm": true, "wallet_ack": true?}: takes a swap that provably never began off the list (0.4.1). The request carries the swap, the person's confirmation and, when the
 * swap's own wallet is in the folder, the person's word that no coins were sent to it (any other key is a 400). Every check is the swap set's own (`removalCheck`: no swap file, no funding, no tick, no step
 * started, no offer still up, nothing running); a refusal is a 409 with fixed words and nothing is moved. The
 * folder is moved to runs/.ended/, never deleted, and one line says so in the swap's own audit log. It sends nothing to any chain and needs no gate, typed amount or latch.
 */
function removeSwapRoute(swapSet, swap, body) {
  for (const k of Object.keys(body)) if (k !== "swap" && k !== "confirm" && k !== "wallet_ack") return { status: 400, body: { error: "the request carries the swap and the confirmation only", removed: false } };
  if (body.confirm !== true) return { status: 400, body: { error: "the removal needs the person's confirmation", removed: false } };
  if (body.wallet_ack !== undefined && typeof body.wallet_ack !== "boolean") return { status: 400, body: { error: "wallet_ack is true or false", removed: false } };
  try {
    swapSet.removeUnstarted(swap, { walletAck: body.wallet_ack === true });
    return { status: 200, body: { ok: true, removed: true } };
  } catch (e) {
    return { status: (e && e.status) || 500, body: { error: (e && e.message) || "The swap was not removed.", removed: false } };
  }
}

// PROGRAM MODE (piece 4, step 4.5): the desktop shell calls startProgramServer(program). Steps run in-process (lib/stepexec.js), settings come from each swap's run.json,
// several swaps run side by side (lib/swapset.js), and every request that acts names a swap id. Terminal mode above is unchanged.
// ====================================================================================================================================================

// The operator page and what it loads: the same files as terminal mode, without the old chain console (/console, app.js, styles.css) and its API.
const PROGRAM_STATIC = Object.fromEntries(Object.entries(STATIC).filter(([p]) => !["/console", "/app.js", "/styles.css"].includes(p)));
const OPEN_WHAT = new Set(["recovery-code", "restore", "import", "invite", "help", "update-check"]);
const SOL_BODY_MAX = {
  "/api/sol/invitation/parse": 8192,
  "/api/sol/invitation/encode": 4096,
  "/api/sol/check-program": 2048,
  "/api/sol/swaps/create": 16384,
  "/api/sol/swaps/intent": 2048,
  "/api/sol/swaps/selftest": 2048,
  "/api/sol/swaps/tick": 4096,
  "/api/sol/swaps/status": 4096,
  "/api/sol/swaps/balance": 4096,
  "/api/sol/swaps/deposit-plan": 4096,
  "/api/sol/swaps/action": 4096,
  "/api/sol/swaps/sweep": 4096,
  "/api/sol/swaps/autopilot/arm": 4096,
  "/api/sol/swaps/autopilot/disarm": 1024,
  "/api/sol/swaps/autopilot/clear-needs-you": 1024,
  "/api/sol/swaps/backup": 1024,
};
const SOL_ALWAYS_MUTATING_POSTS = new Set([
  "/api/sol/swaps/create",
  "/api/sol/swaps/intent",
  "/api/sol/swaps/selftest",
  "/api/sol/swaps/autopilot/arm",
  "/api/sol/swaps/autopilot/disarm",
  "/api/sol/swaps/autopilot/clear-needs-you",
  "/api/sol/swaps/backup",
  "/api/sol/offer/backup",
]);
function isSolMutatingPost(p, body) {
  if (SOL_ALWAYS_MUTATING_POSTS.has(p)) return true;
  if (p === "/api/sol/swaps/tick") return Boolean(body && body.write === true);
  if (p === "/api/sol/swaps/action") return Boolean(body && body.send === true);
  if (p === "/api/sol/swaps/sweep") return Boolean(body && body.send === true);
  if (p === "/api/sol/offer/sweep") return Boolean(body && body.send === true);
  return false;
}
const PROGRAM_BTC_BODY_MAX = Object.fromEntries(
  Object.entries(btcRoutes.BTC_BODY_MAX).map(([k, v]) => [k, Math.min(v, 16384)])
);
const PROGRAM_BODY_MAX = {
  "/api/newswap": 4096,
  "/api/settings": 16384,
  "/api/invitation/parse": 16384,
  "/api/offerpost/preview": 2048,
  "/api/offerpost/post": 2048,
  "/api/sol/offer/prepare": 2048,
  "/api/sol/offer/preview": 2048,
  "/api/sol/offer/post": 2048,
  "/api/sol/offer/status": 2048,
  "/api/sol/offer/sweep": 4096,
  "/api/sol/offer/backup": 1024,
  ...ORDERBOOK_BODY_MAX,
  ...SOL_BODY_MAX,
  ...PROGRAM_BTC_BODY_MAX,
};
/** The form's view of the networks (the test profiles and Ethereum mainnet): chain, caps, and the program's own contract for the network (`programPinFor`: the settings' override, else the one pin; null when there is none, as on mainnet until a deployment exists). Includes per-asset specs (`ETH`, `USDT`, `USDC`, USDT before USDC). */
const releaseScope = require("./release-scope");
const CORE_UI_EVM_PROFILES = new Set(["sepolia", "rehearsal", "production"]);
const formProfileView = (settings) =>
  Object.fromEntries(
    Object.entries(PROGRAM_PROFILES)
      .filter(([k]) => releaseScope.EVM_L2_UI_ENABLED === true || CORE_UI_EVM_PROFILES.has(k))
      .map(([k, v]) => {
      const specs = ASSET_SPECS[k] || {};
      const isMain = MAINNET_PROFILES.has(k);
      return [
        k,
        {
          chain: v.chain,
          native_asset: v.native_asset || "ETH",
          fee_model: v.fee_model || "eip1559",
          eth_start_margin: v.eth_start_margin || 2400,
          erc20_decimals: v.erc20_decimals || 6,
          max_noid: Number(v.max_noid_micro) / 1e6,
          max_eth: Number(v.max_eth_wei) / 1e18,
          contract: programPinFor(k, settings) || null,
          assets: Object.fromEntries(
            Object.keys(specs).map((a) => {
              const sp = specs[a];
              const pin = programPinFor(k, settings, a) || null;
              return [
                a,
                {
                  asset: sp.asset,
                  symbol: sp.symbol,
                  decimals: sp.decimals,
                  is_erc20: sp.isErc20,
                  token: sp.token,
                  issuer: sp.issuer,
                  contract: pin,
                  deployed: pin !== null || k === "rehearsal",
                  max_amount: sp.maxAmount,
                  max_base_units: sp.maxBaseUnits.toString(),
                },
              ];
            }),
          ),
          ...(isMain
            ? {
                mainnet: true,
                fee_cap_gwei: feeDefaultsFor(k).gas_price_gwei,
                tip_gwei: feeDefaultsFor(k).priority_fee_gwei,
              }
            : { estimate_cap_gwei: feeDefaultsFor(k).gas_price_gwei }),
        },
      ];
    }),
  );

/**
 * R4: the base fee the desktop read, for the page: each fee (`eth.fee`, `eth.fees[profile]`) gets `age_s` and `stale` (older than 120 s) from the server's own clock. The fee is display only and
 * feeds no step: the steps keep their own reads. A fee of a shape that is not agreed is dropped (null).
 */
function withFeeAges(s, now = Date.now()) {
  if (!s || typeof s !== "object" || !s.eth || typeof s.eth !== "object") return s;
  const one = (f) => {
    if (!f || typeof f !== "object" || typeof f.base_fee_wei !== "string" || !/^[0-9]{1,40}$/.test(f.base_fee_wei) || !Number.isFinite(Number(f.at))) return null;
    const age = Math.max(0, Math.floor((now - Number(f.at)) / 1000));
    return { ...f, age_s: age, stale: age > Launch.BASE_FEE_STALE_S };
  };
  const eth = { ...s.eth };
  if ("fee" in eth) eth.fee = one(eth.fee);
  if (eth.fees && typeof eth.fees === "object") eth.fees = Object.fromEntries(Object.entries(eth.fees).map(([k, v]) => [k, one(v)]).filter(([, v]) => v !== null));
  return { ...s, eth };
}

const DEFAULT_SOLANA_NODE = Object.freeze({ state: "off", cluster: null, slot: null, rpc_count: 0, checked_at: null, why: null });
const SOLANA_NODE_STATES = new Set(["ok", "down", "off"]);

function sanitizeSolanaWhy(raw) {
  if (typeof raw !== "string") return null;
  let text = typeof solOps.scrubUrlCreds === "function" ? solOps.scrubUrlCreds(raw) : raw;
  text = text
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, "[rpc]")
    .replace(/[A-Za-z0-9_-]{32,}/g, (m) => (/^[0-9a-fA-F]{32,}$/.test(m) || m.length >= 44 ? "[redacted]" : m))
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > 160 ? text.slice(0, 159) + "…" : text;
}

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

function sanitizeSolanaNode(raw) {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SOLANA_NODE };
  const state = typeof raw.state === "string" && SOLANA_NODE_STATES.has(raw.state) ? raw.state : "off";
  const cluster = typeof raw.cluster === "string" && /^[a-z0-9._-]{1,32}$/i.test(raw.cluster.trim()) ? raw.cluster.trim().toLowerCase() : null;
  const slot = typeof raw.slot === "number" && Number.isSafeInteger(raw.slot) && raw.slot >= 0 ? raw.slot : null;
  const rpcCount = typeof raw.rpc_count === "number" && Number.isSafeInteger(raw.rpc_count) && raw.rpc_count >= 0 ? raw.rpc_count : 0;
  let checkedAt = null;
  if (typeof raw.checked_at === "number" && Number.isFinite(raw.checked_at) && raw.checked_at >= 0) checkedAt = raw.checked_at;
  else if (typeof raw.checked_at === "string" && ISO_TS_RE.test(raw.checked_at.trim())) checkedAt = raw.checked_at.trim();
  const why = sanitizeSolanaWhy(raw.why);
  return { state, cluster, slot, rpc_count: rpcCount, checked_at: checkedAt, why };
}

function programNodeStatus(program) {
  const fallback = {
    noid: { state: "error", tip: null, chain_checked: false, ok_since_start: false, checked_at: null },
    eth: { state: "error", chain_id: null, endpoints: 0, checked_at: null },
    solana: { ...DEFAULT_SOLANA_NODE },
  };
  try {
    const s = typeof program.nodeStatus === "function" ? program.nodeStatus() : null;
    if (!s || typeof s !== "object") return fallback;
    const base = withFeeAges(s);
    return { ...base, solana: sanitizeSolanaNode(s.solana) };
  } catch {
    return fallback;
  }
}

const SOL_SWAP_CACHE_MAX = 500;
const SOL_SWAP_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.sol\.json$/;
const SOL_MAX_SCANNED_FILES = Number.isSafeInteger(solOps.MAX_SOL_SWAPS) && solOps.MAX_SOL_SWAPS > 0 ? solOps.MAX_SOL_SWAPS : 250;
const SOL_MAX_FILE_BYTES = 1048576;
const solSwapFileCache = new Map(); // realTarget -> { mtimeMs, size, ctimeMs, ino, createdAt, entry }

function cacheSolSwapEntry(filePath, record) {
  if (solSwapFileCache.has(filePath)) solSwapFileCache.delete(filePath);
  else if (solSwapFileCache.size >= SOL_SWAP_CACHE_MAX) {
    const oldest = solSwapFileCache.keys().next().value;
    if (oldest !== undefined) solSwapFileCache.delete(oldest);
  }
  solSwapFileCache.set(filePath, record);
}

/** Sanitized Solana swap summaries for GET /api/program: strictly non-secret fields (no addresses, keys, RPC URLs or paths). Fails safely to []. */
function programSolSwaps(program, solDeps) {
  try {
    const baseDataDir = (program && program.dataDir) || (program && program.runsDir ? path.dirname(program.runsDir) : null);
    const solDir = (solDeps && typeof solDeps.solDir === "string" && solDeps.solDir) || (baseDataDir ? path.join(baseDataDir, "sol") : null);
    const fsMod = (solDeps && solDeps.fs) || fs;
    if (!solDir) return [];
    const resolvedDir = path.resolve(solDir);
    let dirSt;
    try {
      dirSt = fsMod.lstatSync(resolvedDir);
    } catch {
      return [];
    }
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];
    const realDir = fsMod.realpathSync(resolvedDir);
    const entries = fsMod.readdirSync(realDir).sort();
    const useCache = fsMod === fs;
    const items = [];
    let scanned = 0;
    for (const name of entries) {
      if (!SOL_SWAP_FILE_RE.test(name) || name.includes("..")) continue;
      if (++scanned > SOL_MAX_SCANNED_FILES) break;
      const candidate = path.join(realDir, name);
      if (!candidate.startsWith(realDir + path.sep) || path.dirname(candidate) !== realDir) continue;
      let st;
      try {
        st = fsMod.lstatSync(candidate);
      } catch {
        continue;
      }
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > SOL_MAX_FILE_BYTES) continue;
      let realTarget;
      try {
        realTarget = fsMod.realpathSync(candidate);
      } catch {
        continue;
      }
      if (!realTarget.startsWith(realDir + path.sep) || path.dirname(realTarget) !== realDir) continue;

      const cached = useCache ? solSwapFileCache.get(realTarget) : null;
      if (
        cached &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size &&
        cached.ctimeMs === st.ctimeMs &&
        cached.ino === st.ino
      ) {
        solSwapFileCache.delete(realTarget);
        solSwapFileCache.set(realTarget, cached);
        if (cached.entry) items.push({ createdAt: cached.createdAt, entry: { ...cached.entry } });
        continue;
      }

      let s;
      try {
        s = solOps.readSolSwapPublic(realTarget, { fs: fsMod });
      } catch {
        if (useCache) {
          cacheSolSwapEntry(realTarget, {
            mtimeMs: st.mtimeMs,
            size: st.size,
            ctimeMs: st.ctimeMs,
            ino: st.ino,
            createdAt: 0,
            entry: null,
          });
        }
        continue;
      }

      let entry = null;
      let createdAt = 0;
      if (s && typeof s === "object" && !s.error && typeof s.id === "string" && s.id) {
        const role = s.role === "alice" || s.role === "bob" ? s.role : null;
        if (role) {
          const asset = typeof s.symbol === "string" && s.symbol ? s.symbol.toUpperCase() : s.isNative ? "SOL" : "USDC";
          const cluster = typeof s.cluster === "string" && s.cluster ? s.cluster.toLowerCase() : null;
          const mainnet = cluster === "mainnet" || cluster === "mainnet-beta" || s.network === "mainnet" || s.profile === "sol-mainnet";
          const state = typeof s.phase === "string" && s.phase ? s.phase : "unknown";
          const stake = typeof solOps.solSwapToAtStake === "function" ? solOps.solSwapToAtStake(s) : null;
          const active = stake ? stake.active === true : s.isTerminal !== true;
          const atStake = Boolean(stake && stake.in_contract === true);
          const needsYou = Boolean(stake && stake.needs_you === true);
          const amountNoid = typeof s.noidAmount === "string" && s.noidAmount ? s.noidAmount : null;
          const amountOther = typeof s.solAmount === "string" && s.solAmount ? s.solAmount : null;
          const name =
            role === "alice"
              ? `You sell ${amountNoid || "?"} NOID for ${amountOther || "?"} ${asset}`
              : `You sell ${amountOther || "?"} ${asset} for ${amountNoid || "?"} NOID`;
          const rawSummary = s.nextAction && typeof s.nextAction.label === "string" ? s.nextAction.label : active ? `Solana ${state.replace(/_/g, " ")}` : `Ended (${state.replace(/_/g, " ")})`;
          const summary = sanitizeSolanaWhy(rawSummary) || state;
          createdAt = Number.isSafeInteger(s.createdAt) ? s.createdAt : 0;
          const updatedAt = Number.isFinite(st.mtimeMs) ? Math.floor(st.mtimeMs / 1000) : Number.isSafeInteger(s.createdAt) ? s.createdAt : null;
          entry = {
            id: s.id,
            name,
            chain: "solana",
            asset,
            role,
            state,
            cluster,
            mainnet,
            at_stake: atStake,
            needs_you: needsYou,
            summary,
            updated_at: updatedAt,
            amount_noid: amountNoid,
            amount_other: amountOther,
          };
        }
      }
      if (useCache) {
        cacheSolSwapEntry(realTarget, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          ctimeMs: st.ctimeMs,
          ino: st.ino,
          createdAt,
          entry,
        });
      }
      if (entry) items.push({ createdAt, entry: { ...entry } });
    }
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || String(a.entry.id).localeCompare(String(b.entry.id)));
    return items.map((it) => it.entry);
  } catch {
    return [];
  }
}

/** The answer of GET /api/program (spec I9). Nothing secret: no key, no address, no node URL. */
function programPayload(program, swapSet, solDeps) {
  swapSet.scanIfStale();
  const vault = program.vault;
  let ready = { ok: false, why: "the vault cannot be read" };
  let confirmed = false;
  let allowed = { ok: false, why: "the vault cannot be read" };
  try {
    ready = vault.ready();
    confirmed = vault.recoveryConfirmed() === true;
    allowed = vault.newSwapAllowed();
  } catch {
    /* the fixed words above stand */
  }
  const ps = swapSet.programSettings();
  const slot = swapSet.slotSwap();
  // the bar's chip (lib/swapset.js barNetwork): mainnet as soon as one open swap is a mainnet swap (real funds), else the test network. Open = active, or not read yet (being set up, no tick); a mainnet
  // swap that is done, aborted or never started does not light it (run 24 F10: a stopped mainnet folder lit it over a test swap)
  const swaps = swapSet.list();
  const network = barNetwork(swaps);
  let update = { state: "none", latest: null, url: null, unsafe: false, note: null, note_unreadable: false };
  try {
    const u = typeof program.updateStatus === "function" ? program.updateStatus() : null;
    if (u && typeof u === "object") update = { state: String(u.state || "none"), latest: u.latest || null, url: u.url || null, unsafe: false, note: null, note_unreadable: false };
  } catch {
    /* none */
  }
  // R2: the signed notice. Its flags are re-checked here (the note: 280 characters, no control character); the vault's own reasons keep their priority below.
  const notice = newSwapNotice.read(program);
  update.unsafe = notice.unsafe;
  update.note = notice.note;
  update.note_unreadable = notice.note_unreadable;
  if (notice.unsafe && allowed && allowed.ok === true) allowed = { ok: false, why: notice.why };
  return {
    version: program.version,
    network,
    node: programNodeStatus(program),
    vault: { ready: !!(ready && ready.ok), recovery_confirmed: confirmed, why: ready && ready.ok ? null : (ready && ready.why) || null },
    new_swap_allowed: { ok: !!(allowed && allowed.ok), why: allowed && allowed.ok ? null : (allowed && allowed.why) || null },
    swaps,
    sol_swaps: programSolSwaps(program, solDeps),
    board: { enabled: !!(ps && ps.board.relays.length >= 2), slot: slot ? slot.id : null },
    update,
    form: { profiles: formProfileView(ps), roles: ["alice", "bob"], assets: [...ASSETS] },
  };
}

/** Bob's own Parano1d address (run.json's `bob_noid`) for a Bob swap, else null: the page shows it in the invitation block. */
function ownNoid(swap) {
  try {
    const l = swap.settingsSource ? swap.settingsSource.load() : null;
    return l && l.ok && l.settings.role === "bob" && typeof l.settings.bob_noid === "string" ? l.settings.bob_noid : null;
  } catch {
    return null;
  }
}

/** Bob's lock check (R5, mainnet): from the producer screen of his autopilot view and the age of his last tick. `state` is ok, no, loading (no tick yet) or stale (the tick is older than the gate's limit). */
function bobCanLock(screen, tick, now) {
  if (!screen || typeof screen !== "object") return null;
  if (!tick) return { ok: false, state: "loading", why: null, share_text: null };
  const age = typeof tick.now === "number" ? now - tick.now : null;
  if (age === null || age > TICK_FRESH_S || age < -TICK_FRESH_S) return { ok: false, state: "stale", why: null, share_text: null };
  const ok = screen.ok === true;
  return {
    ok,
    state: ok ? "ok" : "no",
    why: ok ? null : screen.why || null,
    share_text: ok ? screen.share_text || null : null,
    // the owner's decision of 0.2.0: the share warns and never refuses; `known` false = the share cannot be read now, `level` none | mild | high | unknown
    known: ok ? screen.known === true : false,
    level: ok && typeof screen.level === "string" ? screen.level : null,
    warning: ok && typeof screen.warning === "string" ? screen.warning : "",
  };
}

/** The numbers of the launch screens for one swap (R4): the shared figures of lib/launchfacts.js from the swap's own run.json, the base fee of its own network, the deposit status and the terms. Display only. */
function launchOf(program, swap, run, settings) {
  const s = settings;
  const node = programNodeStatus(program);
  const ws = swap.runner && swap.runner.walletStatus ? swap.runner.walletStatus[s.role] : null;
  const fee = ws && ws.ok === true && ws.noid && typeof ws.noid.fee_reserve_micronoid === "string" ? ws.noid.fee_reserve_micronoid : null;
  const maxFee = run && run.terms && Number.isSafeInteger(run.terms.max_fee_micronoid) ? run.terms.max_fee_micronoid : null;
  return Launch.launch({ profile: s.profile, role: s.role, asset: s.eth_asset || "ETH", tokenAmount: s.eth_token_amount || null, amountMicro: s.amount_micronoid, amountWei: s.amount_wei, capGwei: s.gas_price_gwei, tipGwei: s.priority_fee_gwei, baseFee: Launch.baseFeeFor(node.eth, s.profile), nowMs: Date.now(), fundingFeeMicro: fee, maxFeeMicro: maxFee, hcLead: Number.isInteger(s.hc_lead) ? s.hc_lead : null });
}

/** GET /api/run?swap=ID: today's run payload for one swap (no path of the data folder in it). */
async function programRunPayload(program, swapSet, swap, market) {
  const now = nowS();
  const notice = newSwapNotice.read(program);
  const ps = programsettings.loadSafe(program.dataDir);
  const summary = swapSet.summary(swap);
  const quoteAmt = summary.quote_amount || (summary.role === "alice" && summary.get ? summary.get.text : summary.role === "bob" && summary.give ? summary.give.text : null);
  const prog = { swap: swap.id, refused: swap.refused || null, read_only: !!swap.readOnly, board_error: swap.boardError || null, summary, asset: summary.asset || (summary.give ? "ETH" : null), token: summary.token || null, issuer: summary.issuer || null, quote_amount: quoteAmt, own_noid: ownNoid(swap), notice: { unsafe: notice.unsafe, note: notice.note, note_unreadable: notice.note_unreadable }, limits_read: ps.ok && ps.settings.limits_read_version === program.version };
  if (!swap.runner) return { mode: "run", server_now: now, role: null, program: prog, runner: { enabled: false, items: [] }, actions: { enabled: false }, board: null };
  const run = readRun([swap.dir, swap.pub], now);
  const role = swap.settingsSource.role();
  if (run.roles && role) run.roles = { ...run.roles, [role === "alice" ? "bob" : "alice"]: null };
  const strip = (f) => (f ? { name: f.name } : null);
  // the run folder's own path stays out of the payload: the two folders are named by what they are
  const { dirs, wsl: _wsl, ...rest } = run;
  void _wsl;
  const dirNames = ["this swap's folder", "this swap's pub folder"];
  const actionsView = swap.runner.view(run);
  let settings = null;
  try {
    const l = swap.settingsSource.load();
    settings = l.ok ? l.settings : null;
  } catch {
    settings = null;
  }
  // R3: the history of the person's own addresses, the count without this run; null when the program has no history (nothing is shown)
  // R23-3: the window to start closed with nothing of this side anywhere (lib/unstarted.js): the page's card says "ended before it started" (display only; the swap file is the engine's)
  prog.unstarted = null;
  let roleTick = null;
  try {
    const tk = run.roles && role && run.roles[role] ? run.roles[role].tick || null : null;
    roleTick = tk;
    const un = settings ? swapSet.unstartedOf(swap, role, run, tk) : null;
    if (un) prog.unstarted = { ended: true, holds: un.holds, held: un.held, reason: un.reason };
  } catch {
    prog.unstarted = null;
  }
  // 0.4.1: the card offers "Remove this swap" only when the swap set's own check says the swap provably never began (the same check the route runs again when the button is pressed)
  try {
    const rc = swapSet.removalCheck(swap);
    prog.removable = rc.ok === true;
    prog.removable_wallet = rc.ok === true && rc.wallet === true; // the swap's own wallet is in the folder: the dialog asks the person to say no coins were sent to it
  } catch {
    prog.removable = false;
    prog.removable_wallet = false;
  }
  prog.offer_post = offerPostView(program, swapSet, swap, run, role, settings);
  prog.backup = typeof swapSet.backupStatus === "function" ? swapSet.backupStatus(swap, role, run, roleTick) : null;
  const hist = settings ? await payoutHistory.runView(program, swap.id, settings) : { state: "none", map: {} };
  prog.payout_history = hist.state === "none" ? null : hist.map;
  prog.payout_history_state = hist.state;
  if (settings) {
    try {
      prog.launch = launchOf(program, swap, run, settings);
    } catch {
      prog.launch = null;
    }
    // the market reference (display only): a mainnet swap that is not approved yet asks for the cached reading (and starts one when it is due); a test network swap never does
    prog.market = null;
    try {
      const ap = actionsView && actionsView.autopilot && settings.role ? actionsView.autopilot[settings.role] : null;
      if (market && settings.profile === "production" && !(ap && ap.on === true) && marketAllowed(program)) {
        market.trigger();
        prog.market = market.peek();
      }
    } catch {
      prog.market = null;
    }
    try {
      prog.settlement = swapSet.settlement.view({ dir: swap.dir, role: settings.role, settings, audit: swap.audit, run, marker: (n) => swap.runner.walletMarker(n), walletStatus: swap.runner.walletStatus ? swap.runner.walletStatus[settings.role] : null });
    } catch {
      prog.settlement = null;
    }
    if (settings.role === "bob" && settings.profile === "production") {
      const ap = actionsView && actionsView.autopilot && actionsView.autopilot.bob ? actionsView.autopilot.bob : null;
      const tick = run.roles && run.roles.bob ? run.roles.bob.tick || null : null;
      prog.bob_can_lock = bobCanLock(ap && ap.producer_screen, tick, now);
    }
  }
  return {
    mode: "run",
    server_now: now,
    role,
    ...rest,
    dirs: (dirs || []).map((d, i) => ({ path: dirNames[i] || "a folder of this swap", readable: d.readable, error: d.error ? "cannot be read" : null })),
    object_file: strip(run.object_file),
    bundle_file: strip(run.bundle_file),
    commands: { bin: null, linux_run: null },
    runner: { enabled: true, items: swap.runner.describe() },
    actions: actionsView,
    board: swap.board ? swap.board.view() : null,
    program: prog,
  };
}

// What marks a request as one that came through the scheme adapter (step 4.9). Private to this module: the adapter gets `mark` from startProgramServer, nothing
// the page sends (a header, a path, a body) can create this property on the request object.
const FROM_ADAPTER = Symbol("no1d.scheme-adapter");

/** Scheme mode: the Host of a request is exactly "app" (the adapter writes it from the URL; a Host header of the page never gets here). */
function schemeHostOk(req) {
  return req.headers.host === SCHEME_HOST;
}

/**
 * Scheme mode, a POST: an Origin, when sent, of exactly no1d://app, and a Sec-Fetch-Site, when sent, of same-origin.
 *
 * Chromium sends neither on a request answered through protocol.handle, and no Referer either (seen on Electron 45 under macOS with the
 * scheme's corsEnabled privilege false and true: the request carried only accept, content-type and user-agent). So an absent Origin is
 * not a sign of a foreign page here, and requiring one refused the program's own page. What binds a write in scheme mode instead:
 *   - the request reached this handler only through the scheme adapter (FROM_ADAPTER, checked first), and the adapter is attached to
 *     the main window's session and to no other session, so a page of another session cannot reach it at all;
 *   - the navigation guard keeps every page of that session on no1d://app (or on the fixed data: page shown after a second lost
 *     renderer, which has no script); no window is opened and no webview is attached;
 *   - every /api/ request needs the per-start token, which lives in the fragment of the URL the main window was loaded with and is never
 *     in a response; a page of another origin could not read it, and could not send it: a cors fetch of the scheme is refused
 *     (corsEnabled false), and a no-cors fetch or a form can carry neither the token header nor a JSON content type.
 * An Origin or a Sec-Fetch-Site that IS sent and names another origin is still refused.
 */
function schemeOriginOk(req) {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== SCHEME_ORIGIN) return false;
  const sfs = req.headers["sec-fetch-site"];
  return sfs === undefined || sfs === "same-origin";
}

/**
 * Program mode: every text the console sends to the page shows a path below the program's data folder relative to it (`runs\ID\alice.bundle.json`) and a path below the home
 * folder as `~` plus the rest, so a screenshot a user shares does not carry the account name (4.5-L10). One place, on the way out: the step lines, the job records, the
 * refusal and error texts and the autopilot's words all leave through the program handler's `send`. Files on disk (the logs, the audit lines, the steps' own output files) keep
 * their full paths; only the answer to the page is changed. Both roots come from the program object. A path outside both is shown unchanged. Both separators are read, and
 * a Windows drive path is read without regard to letter case. Returns a function that rewrites a string, or every string inside an object or an array (a Buffer is left as it is).
 * @returns {(value:any)=>any}
 */
function pagePathRewriter(program) {
  const rules = [];
  const add = (dir, kind) => {
    if (typeof dir !== "string") return;
    const root = dir.replace(/[\\/]+$/, "");
    if (root.length < 3) return;
    const body = root
      .split(/[\\/]+/)
      .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("[\\\\/]+");
    // the root, then a separator (taken with it) or the end of the name; never the start of a longer name (`/home/ab` is not `/home/a`)
    rules.push({ kind, re: new RegExp(`(?<![\\w.~-])${body}(?:[\\\\/]+|(?![\\w-]))`, /^[A-Za-z]:/.test(root) ? "gi" : "g") });
  };
  if (program) {
    add(program.dataDir, "data"); // first: the data folder usually lies below the home folder
    add(program.home, "home");
  }
  if (!rules.length) return (value) => value;
  const text = (s) => {
    if (s.length < 3) return s;
    let out = s;
    for (const r of rules) {
      out = out.replace(r.re, (m) => {
        const sep = /[\\/]$/.test(m) ? m[m.length - 1] : ""; // a separator at the end was taken with the root
        if (r.kind === "data") return sep ? "" : "the program's data folder";
        return sep ? `~${sep}` : "~";
      });
    }
    return out;
  };
  const walk = (v, depth) => {
    if (typeof v === "string") return text(v);
    if (v === null || typeof v !== "object" || depth > 40 || typeof v.toJSON === "function" || Buffer.isBuffer(v)) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.keys(v).map((k) => [k, walk(v[k], depth + 1)]));
  };
  return (value) => walk(value, 0);
}

// ---- the file routes of program mode (build spec #3 and #4): "Save a copy for Bob...", Bob's invitation, and opening an invitation. The native dialogs are the program's
// (desktop/lib/program.js saveCopy, chooseInvitationFile); the server never sees or returns a path, and the words below are fixed.
const BUNDLE_MAX_BYTES = 1048576;
const FILE_WORDS = Object.freeze({
  bundle_role: "Only the swap of the side that sells NOID has a file for Bob.",
  bundle_board: "A board run hands the file over by itself.",
  bundle_none: "There is no file for Bob yet: prepare the swap file first.",
  bundle_bad: "The file for Bob cannot be used. Nothing was saved.",
  dialog_open: "A save dialog is already open.",
  no_dialog: "The program has no save dialog here.",
  no_open_dialog: "The program has no open dialog here.",
  place: "That place cannot be used: choose a folder outside the program's own data folder. Nothing was saved.",
  invitation_role: "Only the swap of the side that sells ETH makes an invitation.",
  invitation_board: "A board run hands the terms over by itself.",
  invitation_network: "Invitations are made for Sepolia and Ethereum mainnet swaps only.",
  invitation_key: "There is no invitation yet: the program is still making this swap's key.",
  invitation_bad: "The invitation cannot be made from this swap's settings. Nothing was saved.",
});

const fileRefusal = (status, error) => ({ status, body: { error } });

/** The checks the two save routes share: the swap is open, not production, the role's own swap (and not read-only), not a board run. Returns a refusal or null. */
function savePrecheck(swap, role, words) {
  if (!swap.runner) return fileRefusal(409, swap.refused || "this folder is not open");
  let production = null;
  try {
    production = swap.runner.productionBlock();
  } catch {
    production = "the production check could not be made: every action is refused.";
  }
  if (production) return fileRefusal(409, production);
  let r = null;
  try {
    r = swap.settingsSource.role();
  } catch {
    r = null;
  }
  if (swap.readOnly || r !== role) return fileRefusal(409, words.role);
  let board = true;
  try {
    board = swap.runner.boardRun().on === true;
  } catch {
    board = true;
  }
  if (board) return fileRefusal(409, words.board);
  return null;
}

/** The bytes of Alice's bundle in the run folder, read once: a plain file of 1 to 1,048,576 bytes that is a JSON object with `params`. Returns { bytes } or { why }. */
function readBundleBytes(dir) {
  const swapFile = path.join(dir, "alice.swap.json");
  const bundle = path.join(dir, "alice.bundle.json");
  try {
    fs.lstatSync(swapFile);
  } catch {
    return { why: FILE_WORDS.bundle_none };
  }
  let st;
  try {
    st = fs.lstatSync(bundle);
  } catch {
    return { why: FILE_WORDS.bundle_none };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size < 1 || st.size > BUNDLE_MAX_BYTES) return { why: FILE_WORDS.bundle_bad };
  try {
    const bytes = fs.readFileSync(bundle);
    if (bytes.length < 1 || bytes.length > BUNDLE_MAX_BYTES) return { why: FILE_WORDS.bundle_bad };
    const j = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!j || typeof j !== "object" || Array.isArray(j) || !j.params || typeof j.params !== "object" || Array.isArray(j.params)) return { why: FILE_WORDS.bundle_bad };
    return { bytes };
  } catch {
    return { why: FILE_WORDS.bundle_bad };
  }
}

/** Runs program.saveCopy and answers the route: saved / cancelled (200 with an audit note), busy or refused (409, nothing logged). */
async function saveAndAnswer(program, swap, kind, bytes, audit) {
  if (typeof program.saveCopy !== "function") return fileRefusal(409, FILE_WORDS.no_dialog);
  let r;
  try {
    r = await program.saveCopy(kind, bytes);
  } catch {
    return fileRefusal(409, kind === "bundle" ? FILE_WORDS.bundle_bad : FILE_WORDS.invitation_bad);
  }
  if (r === "busy") return fileRefusal(409, FILE_WORDS.dialog_open);
  if (r === "refused") return fileRefusal(409, FILE_WORDS.place);
  const saved = r === "saved";
  if (!saved && r !== "cancelled") return fileRefusal(409, FILE_WORDS.place);
  try {
    swap.audit.append({ action: audit.action, role: audit.role, phase: "note", result: saved ? "copy saved" : "save cancelled" });
  } catch {
    /* the file is saved (or nothing was); a note that cannot be written is not undone by refusing now */
  }
  return { status: 200, body: { ok: true, saved } };
}

/** POST /api/bundle/save {"swap"}: Alice saves a copy of the bundle for Bob. */
async function bundleSaveRoute(program, swap) {
  const no = savePrecheck(swap, "alice", { role: FILE_WORDS.bundle_role, board: FILE_WORDS.bundle_board });
  if (no) return no;
  const b = readBundleBytes(swap.dir);
  if (!b.bytes) return fileRefusal(409, b.why);
  return saveAndAnswer(program, swap, "bundle", b.bytes, { action: "bundle-save", role: "alice" });
}

/** Shared precheck + payload builder for Bob's invitation (file save or copyable code). */
function prepareInvitation(program, swap) {
  // R2: a new swap is paused by a signed notice, and an invitation asks Alice to start one
  const notice = newSwapNotice.read(program);
  if (notice.unsafe) return { err: fileRefusal(409, notice.why) };
  const no = savePrecheck(swap, "bob", { role: FILE_WORDS.invitation_role, board: FILE_WORDS.invitation_board });
  if (no) return { err: no };
  const l = swap.settingsSource.load();
  if (!l.ok) return { err: fileRefusal(409, FILE_WORDS.invitation_bad) };
  if (!invitation.networkForProfile(l.settings.profile)) return { err: fileRefusal(409, FILE_WORDS.invitation_network) };
  if (MAINNET_PROFILES.has(l.settings.profile)) {
    if (isErc20Asset(l.settings.eth_asset) && !PINNED_ERC20_CONTRACT[l.settings.profile]) return { err: fileRefusal(409, ERC20_MAINNET_UNDEPLOYED_MSG) };
    if (!isErc20Asset(l.settings.eth_asset) && !PINNED_CONTRACT[l.settings.profile]) return { err: fileRefusal(409, NATIVE_MAINNET_UNDEPLOYED_MSG) };
  }
  const key = invitation.readBobKeyAddress(swap.dir);
  if (!key) return { err: fileRefusal(409, FILE_WORDS.invitation_key) };
  return { settings: l.settings, key };
}

/** POST /api/invitation/save {"swap"}: Bob saves his invitation for Alice. */
async function invitationSaveRoute(program, swap) {
  const p = prepareInvitation(program, swap);
  if (p.err) return p.err;
  let text;
  try {
    text = invitation.build(p.settings, p.key);
  } catch {
    return fileRefusal(409, FILE_WORDS.invitation_bad);
  }
  return saveAndAnswer(program, swap, "invitation", Buffer.from(text, "utf8"), { action: "invitation-save", role: "bob" });
}

/** POST /api/invitation/code {"swap"}: Bob copies his invitation as a compact no1dinv1:... code (public fields only, no secret). */
function invitationCodeRoute(program, swap) {
  const p = prepareInvitation(program, swap);
  if (p.err) return p.err;
  let code;
  try {
    code = invitation.encodeCode(p.settings, p.key);
  } catch {
    return fileRefusal(409, FILE_WORDS.invitation_bad);
  }
  return { status: 200, body: { ok: true, code } };
}

const INVITE_NON_CHAIN_CODES = new Set([
  "NOT_STRING",
  "EMPTY",
  "TOO_LARGE",
  "BOM",
  "INVALID_PREFIX",
  "INVALID_BASE64URL",
  "BAD_CHECKSUM",
  "INVALID_UTF8",
  "INVALID_JSON",
  "INVALID_KIND",
  "UNSUPPORTED_VERSION",
  "PROTOTYPE_POLLUTION",
  "FORBIDDEN_SECRET_KEY",
  "DUPLICATE_KEY",
]);

function looksLikeSolanaInvite(code) {
  if (typeof code !== "string") return false;
  const trimmed = code.trim();
  const isSolObj = (obj) =>
    !!obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    ((Object.prototype.hasOwnProperty.call(obj, "v") && obj.v === 3) ||
      (Object.prototype.hasOwnProperty.call(obj, "chain") && obj.chain === "solana"));
  if (trimmed.startsWith("{")) {
    try {
      return isSolObj(JSON.parse(trimmed));
    } catch {
      return false;
    }
  }
  if (trimmed.startsWith("no1dinv1:") && trimmed.length <= 2048) {
    try {
      const raw = Buffer.from(trimmed.slice("no1dinv1:".length), "base64url");
      if (raw.length > 4) {
        return isSolObj(JSON.parse(raw.subarray(0, raw.length - 4).toString("utf8")));
      }
    } catch {
      return false;
    }
  }
  return false;
}

function solVaultRunId(swapId) {
  const stem = typeof swapId === "string" && swapId.endsWith(".sol.json") ? swapId.slice(0, -".sol.json".length) : String(swapId || "");
  if (SWAP_ID_RE.test(stem)) return stem;
  return crypto.createHash("sha256").update(`no1d-swap/sol/v1\0${stem}`).digest("hex").slice(0, 32);
}

function looksLikeBitcoinInvite(code) {
  if (typeof code !== "string") return false;
  const trimmed = code.trim();
  const isBtcObj = (obj) =>
    !!obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    ((Object.prototype.hasOwnProperty.call(obj, "v") && obj.v === 4) ||
      (Object.prototype.hasOwnProperty.call(obj, "chain") && obj.chain === "bitcoin"));
  if (trimmed.startsWith("{")) {
    try {
      return isBtcObj(JSON.parse(trimmed));
    } catch {
      return false;
    }
  }
  if (trimmed.startsWith("no1dinv1:") && trimmed.length <= 2048) {
    try {
      const raw = Buffer.from(trimmed.slice("no1dinv1:".length), "base64url");
      if (raw.length > 4) {
        return isBtcObj(JSON.parse(raw.subarray(0, raw.length - 4).toString("utf8")));
      }
    } catch {
      return false;
    }
  }
  return false;
}

function btcVaultRunId(swapId) {
  const stem = typeof swapId === "string" && swapId.endsWith(".btc.json") ? swapId.slice(0, -".btc.json".length) : String(swapId || "");
  if (SWAP_ID_RE.test(stem)) return stem;
  return crypto.createHash("sha256").update(`no1d-swap/btc/v1\0${stem}`).digest("hex").slice(0, 32);
}

function ensurePlainDirectorySync(dirPath, label, makeDirFn) {
  if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
    throw Object.assign(new Error(`${label} is not configured`), { status: 400 });
  }
  const resolved = path.resolve(dirPath);
  let st = null;
  try {
    st = fs.lstatSync(resolved);
  } catch (e) {
    if (!e || e.code !== "ENOENT") throw Object.assign(new Error(`${label} cannot be inspected`), { status: 400 });
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Object.assign(new Error(`${label} must be a non-symlink directory`), { status: 400 });
    }
    return resolved;
  }
  if (typeof makeDirFn === "function") {
    makeDirFn(resolved);
  } else {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  return resolved;
}

function createStandaloneSolDeps(opts = {}) {
  const solOverrides = opts && opts.sol && typeof opts.sol === "object" ? opts.sol : {};
  // Never auto-bind runDirs[0] as solDir when --demo or --mock is set unless an explicit solDir was given.
  const allowRunDirFallback = !opts.demo && !opts.mock && (opts.runDirs || []).length > 0;
  const rawDir = solOverrides.solDir || opts.solDir || process.env.NOID_SOL_DIR || (allowRunDirFallback ? resolveDir(opts.runDirs[0]) : null);
  const solDir = rawDir ? resolveDir(rawDir) : null;
  const walletPath = opts.walletPath || solOverrides.walletPath || process.env.NOID_WALLET_PATH || undefined;
  const readEnvPassphrase = () => (typeof process.env.SWAP_PASSPHRASE === "string" ? process.env.SWAP_PASSPHRASE : undefined);

  const getPassphraseStatus = () => {
    if (typeof solOverrides.getPassphraseStatus === "function") return solOverrides.getPassphraseStatus();
    if (typeof solOverrides.getPassphrase === "function") return { ready: true, mode: "provider", reason: null };
    if (typeof solOverrides.passphrase === "string") {
      const valid = solOverrides.passphrase.length >= 12 && !solOverrides.passphrase.includes("\0");
      return {
        ready: valid,
        mode: "config",
        reason: valid ? null : "Configured passphrase must be at least 12 characters.",
      };
    }
    const envPass = readEnvPassphrase();
    if (typeof envPass === "string" && envPass.length > 0) {
      const valid = envPass.length >= 12 && !envPass.includes("\0");
      return {
        ready: valid,
        mode: "env",
        reason: valid ? null : "Server SWAP_PASSPHRASE must be at least 12 characters.",
      };
    }
    return {
      ready: false,
      mode: "env",
      reason: "Set SWAP_PASSPHRASE on the standalone server process before signing or sealing Solana swaps.",
    };
  };

  return {
    ...solOverrides,
    solDir,
    walletPath,
    programMode: false,
    ensureSolDir: (dir) => {
      if (!dir) {
        throw Object.assign(new Error("Solana directory is not configured. Start the server with --sol-dir DIR (or --run DIR)."), { status: 400 });
      }
      return ensurePlainDirectorySync(dir, "solDir");
    },
    getPassphraseStatus,
    getPassphrase: async (ctx) => {
      if (typeof solOverrides.getPassphrase === "function") return solOverrides.getPassphrase(ctx);
      if (typeof solOverrides.passphrase === "string") return solOverrides.passphrase;
      return readEnvPassphrase();
    },
  };
}

function createProgramSolDeps(program, solOpts) {
  const solOverrides = solOpts && typeof solOpts === "object" ? solOpts : {};
  const baseDataDir = program.dataDir || path.dirname(program.runsDir);
  const solDir = solOverrides.solDir || path.join(baseDataDir, "sol");
  const tools = program.tools && typeof program.tools === "object" ? program.tools : null;
  const swapCliFromProgram =
    tools && Array.isArray(tools.swapCli) && typeof tools.swapCli[0] === "string" && fs.existsSync(tools.swapCli[0])
      ? tools.swapCli[0]
      : undefined;
  const nodeFromProgram =
    tools && Array.isArray(tools.solLiveJs) && typeof tools.solLiveJs[0] === "string" && tools.solLiveJs[0]
      ? tools.solLiveJs[0]
      : tools && Array.isArray(tools.liveJs) && typeof tools.liveJs[0] === "string" && tools.liveJs[0]
        ? tools.liveJs[0]
        : undefined;
  const curlFromProgram =
    tools && typeof tools.curl === "string" && tools.curl
      ? tools.curl
      : undefined;
  const solLiveJsFromProgram = (() => {
    if (!tools) return undefined;
    if (Array.isArray(tools.solLiveJs)) {
      const p = typeof tools.solLiveJs[1] === "string" ? tools.solLiveJs[1] : typeof tools.solLiveJs[0] === "string" ? tools.solLiveJs[0] : null;
      if (p) return p;
    } else if (typeof tools.solLiveJs === "string" && tools.solLiveJs) {
      return tools.solLiveJs;
    }
    if (Array.isArray(tools.liveJs) && typeof tools.liveJs[1] === "string" && tools.liveJs[1]) {
      const adj = path.resolve(tools.liveJs[1], "..", "..", "..", "sol", "scripts", "live.js");
      if (fs.existsSync(adj)) return adj;
    }
    if (typeof tools.ethDir === "string" && tools.ethDir) {
      const adj = path.resolve(tools.ethDir, "..", "sol", "scripts", "live.js");
      if (fs.existsSync(adj)) return adj;
    }
    return undefined;
  })();
  const electronRunAsNode = Boolean(tools && tools.liveJsEnv && tools.liveJsEnv.ELECTRON_RUN_AS_NODE === "1");

  const checkFolderGuard = (dir) => {
    const target = path.resolve(dir || solDir);
    let res = null;
    if (typeof program.folderGuard === "function") {
      res = program.folderGuard(target, { fresh: true });
    } else if (typeof program.folderGuardFresh === "function") {
      res = program.folderGuardFresh(target);
    } else {
      return;
    }
    if (!res || res.ok !== true) {
      throw Object.assign(
        new Error((res && typeof res.why === "string" && res.why) || "The Solana swap folder's access permissions failed safety checks."),
        { status: 409, code: "FOLDER_GUARD_FAILED" }
      );
    }
  };

  const checkNewSwapPause = () => {
    const notice = newSwapNotice.read(program);
    if (notice.unsafe) {
      throw Object.assign(new Error(notice.why), { status: 409, code: "NEW_SWAP_PAUSED" });
    }
  };

  const beforeCreate = () => {
    const readySt = program.vault && typeof program.vault.ready === "function"
      ? program.vault.ready()
      : { ok: false, why: "the vault is unavailable" };
    if (!readySt || readySt.ok !== true) {
      throw Object.assign(
        new Error((readySt && readySt.why) || "The vault is locked. Unlock the vault before creating Solana swaps."),
        { status: 409, code: "PASSPHRASE_UNAVAILABLE" }
      );
    }
    if (program.vault && typeof program.vault.newSwapAllowed === "function") {
      let nsa;
      try {
        nsa = program.vault.newSwapAllowed();
      } catch {
        nsa = { ok: false, why: "the vault cannot be read" };
      }
      if (!nsa || nsa.ok !== true) {
        throw Object.assign(
          new Error((nsa && nsa.why) || "a new swap is not allowed yet"),
          { status: 409, code: "NEW_SWAP_BLOCKED" }
        );
      }
    }
    checkNewSwapPause();
  };

  const makeOwnerDir = typeof program.makeOwnerOnlyDir === "function" ? (d) => program.makeOwnerOnlyDir(d) : null;

  const ensureSolDirAndVaultCheck = (dir) => {
    const resolved = ensurePlainDirectorySync(dir, "solDir", makeOwnerDir);
    checkFolderGuard(resolved);
    const st = program.vault && typeof program.vault.ready === "function" ? program.vault.ready() : { ok: false };
    if (st && st.ok && typeof program.vault.keyCheck === "function") {
      const check = program.vault.keyCheck();
      if (typeof check === "string" && /^[0-9a-f]{16}$/.test(check)) {
        const checkPath = path.join(resolved, "vault-check.json");
        try {
          fs.writeFileSync(checkPath, JSON.stringify({ v: 1, check }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        } catch (e) {
          if (!e || e.code !== "EEXIST") throw e;
        }
      }
    }
    return resolved;
  };

  const getPassphraseStatus = () => {
    if (typeof solOverrides.getPassphraseStatus === "function") return solOverrides.getPassphraseStatus();
    const st = program.vault && typeof program.vault.ready === "function" ? program.vault.ready() : { ok: false, why: "the vault is unavailable" };
    if (!st || !st.ok) {
      return {
        ready: false,
        mode: "vault",
        reason: (st && st.why) || "Unlock the vault before signing or sealing Solana swaps.",
      };
    }
    return { ready: true, mode: "vault", reason: null };
  };

  return {
    ...solOverrides,
    solDir,
    programMode: true,
    swapCliPath: solOverrides.swapCliPath || swapCliFromProgram,
    nodePath: solOverrides.nodePath || nodeFromProgram,
    liveJsPath: solOverrides.liveJsPath || solLiveJsFromProgram,
    curlPath: solOverrides.curlPath || curlFromProgram,
    electronRunAsNode: solOverrides.electronRunAsNode !== undefined ? solOverrides.electronRunAsNode : electronRunAsNode,
    beforeCreate: solOverrides.beforeCreate || beforeCreate,
    beforeEncode: solOverrides.beforeEncode || checkNewSwapPause,
    checkFolderGuard: solOverrides.checkFolderGuard || checkFolderGuard,
    ensureSolDir: (dir) => ensureSolDirAndVaultCheck(dir || solDir),
    getPassphraseStatus,
    getPassphrase: async (ctx) => {
      if (typeof solOverrides.getPassphrase === "function") return solOverrides.getPassphrase(ctx);
      if (typeof solOverrides.passphrase === "string") return solOverrides.passphrase;
      const st = program.vault && typeof program.vault.ready === "function" ? program.vault.ready() : { ok: false, why: "the vault is unavailable" };
      if (!st || !st.ok) {
        throw Object.assign(new Error((st && st.why) || "The vault is locked. Unlock the vault before signing or sealing Solana swaps."), {
          status: 409,
          code: "PASSPHRASE_UNAVAILABLE",
        });
      }
      ensureSolDirAndVaultCheck(solDir);
      try {
        return program.vault.passphraseFor(solDir, solVaultRunId(ctx && ctx.swapId));
      } catch (e) {
        throw Object.assign(new Error((e && e.message) || "Vault cannot derive passphrase for this Solana swap."), {
          status: 409,
          code: "PASSPHRASE_UNAVAILABLE",
        });
      }
    },
  };
}

function createStandaloneBtcDeps(opts = {}) {
  const btcOverrides = opts && opts.btc && typeof opts.btc === "object" ? opts.btc : {};
  // Never auto-bind runDirs[0] as btcDir when --demo or --mock is set unless an explicit btcDir was given.
  const allowRunDirFallback = !opts.demo && !opts.mock && (opts.runDirs || []).length > 0;
  const rawDir = btcOverrides.btcDir || opts.btcDir || process.env.NOID_BTC_DIR || (allowRunDirFallback ? resolveDir(opts.runDirs[0]) : null);
  const btcDir = rawDir ? resolveDir(rawDir) : null;
  const walletPath = opts.walletPath || btcOverrides.walletPath || process.env.NOID_WALLET_PATH || undefined;
  const readEnvPassphrase = () => (typeof process.env.SWAP_PASSPHRASE === "string" ? process.env.SWAP_PASSPHRASE : undefined);

  const getPassphraseStatus = () => {
    if (typeof btcOverrides.getPassphraseStatus === "function") return btcOverrides.getPassphraseStatus();
    if (typeof btcOverrides.getPassphrase === "function") return { ready: true, mode: "provider", reason: null };
    if (typeof btcOverrides.passphrase === "string") {
      const valid = btcOverrides.passphrase.length >= 12 && !btcOverrides.passphrase.includes("\0");
      return {
        ready: valid,
        mode: "config",
        reason: valid ? null : "Configured passphrase must be at least 12 characters.",
      };
    }
    const envPass = readEnvPassphrase();
    if (typeof envPass === "string" && envPass.length > 0) {
      const valid = envPass.length >= 12 && !envPass.includes("\0");
      return {
        ready: valid,
        mode: "env",
        reason: valid ? null : "Server SWAP_PASSPHRASE must be at least 12 characters.",
      };
    }
    return {
      ready: false,
      mode: "env",
      reason: "Set SWAP_PASSPHRASE on the standalone server process before sealing or claiming Bitcoin swaps.",
    };
  };

  return {
    ...btcOverrides,
    btcDir,
    walletPath,
    programMode: false,
    ensureBtcDir: (dir) => {
      if (!dir) {
        throw Object.assign(new Error("Bitcoin directory is not configured. Start the server with --btc-dir DIR (or --run DIR)."), { status: 400 });
      }
      return ensurePlainDirectorySync(dir, "btcDir");
    },
    getPassphraseStatus,
    getPassphrase: async (ctx) => {
      if (typeof btcOverrides.getPassphrase === "function") return btcOverrides.getPassphrase(ctx);
      if (typeof btcOverrides.passphrase === "string") return btcOverrides.passphrase;
      return readEnvPassphrase();
    },
  };
}

function createProgramBtcDeps(program, btcOpts) {
  const btcOverrides = btcOpts && typeof btcOpts === "object" ? btcOpts : {};
  const baseDataDir = program.dataDir || path.dirname(program.runsDir);
  const btcDir = btcOverrides.btcDir || path.join(baseDataDir, "btc");
  const tools = program.tools && typeof program.tools === "object" ? program.tools : null;
  const swapCliFromProgram =
    tools && Array.isArray(tools.swapCli) && typeof tools.swapCli[0] === "string" && fs.existsSync(tools.swapCli[0])
      ? tools.swapCli[0]
      : undefined;
  const equivProveFromProgram =
    tools && Array.isArray(tools.equivProve) && typeof tools.equivProve[0] === "string" && fs.existsSync(tools.equivProve[0])
      ? tools.equivProve[0]
      : undefined;
  const nodeFromProgram =
    tools &&
    Array.isArray(tools.btcLiveJs) &&
    tools.btcLiveJs.length >= 2 &&
    typeof tools.btcLiveJs[0] === "string" &&
    tools.btcLiveJs[0]
      ? tools.btcLiveJs[0]
      : tools &&
          Array.isArray(tools.liveJs) &&
          tools.liveJs.length >= 2 &&
          typeof tools.liveJs[0] === "string" &&
          tools.liveJs[0]
        ? tools.liveJs[0]
        : undefined;
  const curlFromProgram =
    tools && typeof tools.curl === "string" && tools.curl
      ? tools.curl
      : undefined;
  const btcLiveJsFromProgram = (() => {
    if (!tools) return undefined;
    if (Array.isArray(tools.btcLiveJs)) {
      const p = typeof tools.btcLiveJs[1] === "string" ? tools.btcLiveJs[1] : typeof tools.btcLiveJs[0] === "string" ? tools.btcLiveJs[0] : null;
      if (p) return p;
    } else if (typeof tools.btcLiveJs === "string" && tools.btcLiveJs) {
      return tools.btcLiveJs;
    }
    if (Array.isArray(tools.liveJs) && typeof tools.liveJs[1] === "string" && tools.liveJs[1]) {
      const adj = path.resolve(tools.liveJs[1], "..", "..", "..", "btc", "scripts", "live.js");
      if (fs.existsSync(adj)) return adj;
    }
    if (typeof tools.ethDir === "string" && tools.ethDir) {
      const adj = path.resolve(tools.ethDir, "..", "btc", "scripts", "live.js");
      if (fs.existsSync(adj)) return adj;
    }
    return undefined;
  })();
  const electronRunAsNode = Boolean(tools && tools.liveJsEnv && tools.liveJsEnv.ELECTRON_RUN_AS_NODE === "1");

  const checkFolderGuard = (dir) => {
    const target = path.resolve(dir || btcDir);
    let res = null;
    if (typeof program.folderGuard === "function") {
      res = program.folderGuard(target, { fresh: true });
    } else if (typeof program.folderGuardFresh === "function") {
      res = program.folderGuardFresh(target);
    } else {
      return;
    }
    if (!res || res.ok !== true) {
      throw Object.assign(
        new Error((res && typeof res.why === "string" && res.why) || "The Bitcoin swap folder's access permissions failed safety checks."),
        { status: 409, code: "FOLDER_GUARD_FAILED" }
      );
    }
  };

  const checkNewSwapAllowed = () => {
    const readySt = program.vault && typeof program.vault.ready === "function"
      ? program.vault.ready()
      : { ok: false, why: "the vault is unavailable" };
    if (!readySt || readySt.ok !== true) {
      throw Object.assign(
        new Error((readySt && readySt.why) || "The vault is locked. Unlock the vault before creating Bitcoin swaps or invitations."),
        { status: 409, code: "PASSPHRASE_UNAVAILABLE" }
      );
    }
    if (program.vault && typeof program.vault.newSwapAllowed === "function") {
      let nsa;
      try {
        nsa = program.vault.newSwapAllowed();
      } catch {
        nsa = { ok: false, why: "the vault cannot be read" };
      }
      if (!nsa || nsa.ok !== true) {
        throw Object.assign(
          new Error((nsa && nsa.why) || "a new swap is not allowed yet"),
          { status: 409, code: "NEW_SWAP_BLOCKED" }
        );
      }
    }
    const notice = newSwapNotice.read(program);
    if (notice.unsafe) {
      throw Object.assign(new Error(notice.why), { status: 409, code: "NEW_SWAP_PAUSED" });
    }
  };

  const makeOwnerDir = typeof program.makeOwnerOnlyDir === "function" ? (d) => program.makeOwnerOnlyDir(d) : null;

  const ensureBtcDirAndVaultCheck = (dir) => {
    const resolved = ensurePlainDirectorySync(dir, "btcDir", makeOwnerDir);
    checkFolderGuard(resolved);
    const st = program.vault && typeof program.vault.ready === "function" ? program.vault.ready() : { ok: false };
    if (st && st.ok && typeof program.vault.keyCheck === "function") {
      const expectedCheck = program.vault.keyCheck();
      if (typeof expectedCheck === "string" && /^[0-9a-f]{16}$/.test(expectedCheck)) {
        const checkPath = path.join(resolved, "vault-check.json");
        try {
          fs.writeFileSync(checkPath, JSON.stringify({ v: 1, check: expectedCheck }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        } catch (e) {
          if (!e || e.code !== "EEXIST") throw e;
          const mismatch = (why) => Object.assign(new Error(why), { status: 409, code: "VAULT_CHECK_MISMATCH" });
          let lst;
          try {
            lst = fs.lstatSync(checkPath);
          } catch {
            throw mismatch("Bitcoin folder vault-check.json cannot be inspected.");
          }
          if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 1 || lst.size > 4096) {
            throw mismatch("Bitcoin folder vault-check.json failed safety checks (symlink, non-regular file, or invalid size).");
          }
          let parsed;
          try {
            const fd = fs.openSync(checkPath, "r");
            let raw;
            try {
              const fst = fs.fstatSync(fd);
              if (!fst.isFile() || fst.size < 1 || fst.size > 4096) {
                throw mismatch("Bitcoin folder vault-check.json failed safety checks.");
              }
              raw = fs.readFileSync(fd, "utf8");
            } finally {
              fs.closeSync(fd);
            }
            parsed = JSON.parse(raw);
          } catch (err) {
            if (err && err.code === "VAULT_CHECK_MISMATCH") throw err;
            throw mismatch("Bitcoin folder vault-check.json is damaged or unreadable.");
          }
          if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            parsed.v !== 1 ||
            typeof parsed.check !== "string" ||
            parsed.check !== expectedCheck
          ) {
            throw mismatch("Bitcoin folder vault-check.json does not match the active vault key.");
          }
        }
      }
    }
    return resolved;
  };

  const getPassphraseStatus = () => {
    if (typeof btcOverrides.getPassphraseStatus === "function") return btcOverrides.getPassphraseStatus();
    const st = program.vault && typeof program.vault.ready === "function" ? program.vault.ready() : { ok: false, why: "the vault is unavailable" };
    if (!st || !st.ok) {
      return {
        ready: false,
        mode: "vault",
        reason: (st && st.why) || "Unlock the vault before sealing or claiming Bitcoin swaps.",
      };
    }
    return { ready: true, mode: "vault", reason: null };
  };

  return {
    ...btcOverrides,
    btcDir,
    programMode: true,
    allowReceiptBase64: false,
    swapCliPath: btcOverrides.swapCliPath || swapCliFromProgram,
    equivProvePath: btcOverrides.equivProvePath || equivProveFromProgram,
    nodePath: btcOverrides.nodePath || nodeFromProgram,
    liveJsPath: btcOverrides.liveJsPath || btcOverrides.btcLiveJsPath || btcLiveJsFromProgram,
    curlPath: btcOverrides.curlPath || curlFromProgram,
    electronRunAsNode: btcOverrides.electronRunAsNode !== undefined ? btcOverrides.electronRunAsNode : electronRunAsNode,
    beforeCreate: btcOverrides.beforeCreate || checkNewSwapAllowed,
    beforeEncode: btcOverrides.beforeEncode || checkNewSwapAllowed,
    checkFolderGuard: btcOverrides.checkFolderGuard || checkFolderGuard,
    ensureBtcDir: (dir) => ensureBtcDirAndVaultCheck(dir || btcDir),
    getPassphraseStatus,
    getPassphrase: async (ctx) => {
      if (typeof btcOverrides.getPassphrase === "function") return btcOverrides.getPassphrase(ctx);
      if (typeof btcOverrides.passphrase === "string") return btcOverrides.passphrase;
      const st = program.vault && typeof program.vault.ready === "function" ? program.vault.ready() : { ok: false, why: "the vault is unavailable" };
      if (!st || !st.ok) {
        throw Object.assign(new Error((st && st.why) || "The vault is locked. Unlock the vault before sealing or claiming Bitcoin swaps."), {
          status: 409,
          code: "PASSPHRASE_UNAVAILABLE",
        });
      }
      ensureBtcDirAndVaultCheck(btcDir);
      try {
        return program.vault.passphraseFor(btcDir, btcVaultRunId(ctx && ctx.swapId));
      } catch (e) {
        throw Object.assign(new Error((e && e.message) || "Vault cannot derive passphrase for this Bitcoin swap."), {
          status: 409,
          code: "PASSPHRASE_UNAVAILABLE",
        });
      }
    },
  };
}

/** POST /api/invitation/parse {"code"}: strict parser for a pasted no1dinv1:... code or invitation JSON (ETH/ERC-20 v1/v2, Solana v3, or Bitcoin v4). */
function invitationParseRoute(body) {
  const code = body && typeof body.code === "string" ? body.code : "";
  const r = invitation.parseCode(code);
  if (r.ok) return { status: 200, body: { ok: true, fields: r.fields } };
  const s = solOps.parseSolInvitationInput(code);
  if (s.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        chain: "solana",
        fields: s.fields,
        invite: s.invite,
        canonicalCode: s.canonicalCode,
        canonicalJson: s.canonicalJson,
        profile: s.profile,
        network: s.network,
        cluster: s.cluster,
        asset: s.asset,
        freezeWarning: s.freezeWarning,
        stablecoinIssuerFreezeRisk: s.stablecoinIssuerFreezeRisk,
        mainnetBlocked: s.mainnetBlocked,
      },
    };
  }
  const b = btcOps.parseBtcInvitationInput(code);
  if (b.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        chain: "bitcoin",
        fields: b.fields,
        invite: b.invite,
        canonicalCode: b.canonicalCode,
        canonicalJson: b.canonicalJson,
        profile: b.profile,
        network: b.network,
        mainnetBlocked: Boolean(b.mainnetBlocked),
      },
    };
  }
  if (!INVITE_NON_CHAIN_CODES.has(s.code) || looksLikeSolanaInvite(code)) {
    return {
      status: 422,
      body: { ok: false, error: s.why, code: s.code, chain: "solana", mainnetBlocked: s.mainnetBlocked },
    };
  }
  if (!INVITE_NON_CHAIN_CODES.has(b.code) || looksLikeBitcoinInvite(code)) {
    return {
      status: b.code === "MAINNET_DISABLED" ? 409 : 422,
      body: { ok: false, error: b.why, code: b.code, chain: "bitcoin", mainnetBlocked: Boolean(b.mainnetBlocked) },
    };
  }
  return { status: 422, body: { ok: false, error: r.why } };
}

/** POST /api/invitation/open {}: the native open dialog, then the strict reader. Answers the form fields only: never a path, no audit line. */
async function invitationOpenRoute(program) {
  if (typeof program.chooseInvitationFile !== "function") return fileRefusal(409, FILE_WORDS.no_open_dialog);
  let file = null;
  try {
    file = await program.chooseInvitationFile();
  } catch {
    file = null;
  }
  if (typeof file !== "string" || !file || !path.isAbsolute(file)) return { status: 200, body: { ok: true, chosen: false } };
  const bad = (why) => ({ status: 422, body: { ok: false, error: why } });
  let text;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile() || st.size < 1) return bad(invitation.WORDS.DAMAGED);
    if (st.size > invitation.MAX_BYTES) return bad(invitation.WORDS.TOO_LARGE);
    const buf = Buffer.alloc(invitation.MAX_BYTES + 1);
    const fd = fs.openSync(file, "r");
    let n;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (n > invitation.MAX_BYTES) return bad(invitation.WORDS.TOO_LARGE);
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
  } catch {
    return bad(invitation.WORDS.DAMAGED);
  }
  const r = invitation.parse(text);
  return r.ok ? { status: 200, body: { ok: true, chosen: true, fields: r.fields } } : bad(r.why);
}

/**
 * "Use these addresses for my next swaps" (build spec #5): after a swap was made, its own payout addresses go into settings.json: Alice's NOID and Ethereum payouts, Bob's NOID address and
 * Ethereum payout. A settings.json that does not pass its schema is never replaced here (loadSafe not ok: nothing is saved), and a failed save never undoes the swap. Returns whether it saved.
 */
function rememberAddresses(program, swapSet, id) {
  try {
    const cur = programsettings.loadSafe(program.dataDir);
    if (!cur.ok) return false;
    const swap = swapSet.get(id);
    const l = swap && swap.settingsSource ? swap.settingsSource.load() : null;
    if (!l || !l.ok) return false;
    const rs = l.settings;
    const next = JSON.parse(JSON.stringify(cur.settings));
    const put = (k, v) => {
      if (typeof v === "string" && v !== "") next[k] = v;
    };
    if (rs.role === "alice") {
      put("noid_payout", rs.noid_payout);
      put("eth_payout", rs.eth_payout);
    } else if (rs.role === "bob") {
      put("bob_noid", rs.bob_noid);
      put("eth_payout", rs.eth_payout);
    } else return false;
    // the network this address is used on (R23-1): the form fills it on mainnet only when it was used there
    if (typeof rs.eth_payout === "string" && rs.eth_payout !== "") next.eth_payout_profile = typeof rs.profile === "string" ? rs.profile : null;
    if (Object.keys(programsettings.validate(next)).length) return false;
    programsettings.save(program.dataDir, next);
    return true;
  } catch {
    return false;
  }
}

/** The market reference follows the update check's opt-out: with "Check for a new version" set to "Never" the program makes no read of the site's snapshot either. */
function marketAllowed(program) {
  try {
    const r = programsettings.loadSafe(program.dataDir);
    return r.ok === true && r.settings.update_check !== "off";
  } catch {
    return false;
  }
}

// ---- R3: the clipboard read-back. The page asks whether the clipboard still holds what it copied; the main process answers with a boolean and never the content.
const CLIPBOARD_MAX_PER_MIN = 10;
const AMOUNT_SHAPE = /^[0-9]{1,40}(?:\.[0-9]{1,39})?$/;
/** A value the read-back accepts: an Ethereum address (0x and 40 hexadecimal characters), a Parano1d address (o1...) or an amount (digits and one dot, at most 40 characters). */
function clipboardShape(v) {
  if (typeof v !== "string" || v.length === 0 || v.length > 120) return false;
  return WALLET_ETH_RE.test(v) || WALLET_NOID_RE.test(v) || (v.length <= 40 && AMOUNT_SHAPE.test(v));
}

// ---- "Post to the offers board" (lib/offerpost.js): Bob's own click posts his invitation to three public relays; nothing here is automatic except "taken" when Alice's funding is seen

/** Alice's funding is seen from Bob's side: his last tick is past "received" (the phases before it are the ones in which nothing of Alice's was recorded). */
function fundingSeenOf(swapSet, swap) {
  try {
    const run = swapSet.runOf(swap);
    const tk = run && run.roles && run.roles.bob ? run.roles.bob.tick || null : null;
    const ph = tk && typeof tk.phase_after === "string" ? tk.phase_after : null;
    return { seen: ph !== null && ph !== "received" && ph !== "aborted", phase: ph };
  } catch {
    return { seen: false, phase: null };
  }
}

/** The page's block for one swap: null where an offer makes no sense (not Bob, not Sepolia or mainnet); else what can be done and what was posted. */
function offerPostView(program, swapSet, swap, run, role, settings) {
  try {
    if (!settings || settings.role !== "bob" || (settings.profile !== "sepolia" && settings.profile !== "production")) return null;
    const posted = offerpost.viewOf(offerpost.readState(swap.dir), nowS());
    const key = invitation.readBobKeyAddress(swap.dir);
    const tk = run && run.roles && run.roles.bob ? run.roles.bob.tick || null : null;
    const ph = tk && typeof tk.phase_after === "string" ? tk.phase_after : null;
    const open = ph === null || ph === "received";
    let why = null;
    if (MAINNET_PROFILES.has(settings.profile)) {
      if (isErc20Asset(settings.eth_asset) && !PINNED_ERC20_CONTRACT[settings.profile]) why = ERC20_MAINNET_UNDEPLOYED_MSG;
      else if (!isErc20Asset(settings.eth_asset) && !PINNED_CONTRACT[settings.profile]) why = NATIVE_MAINNET_UNDEPLOYED_MSG;
    }
    if (!why && !key) why = "The offer can be posted once the program has made this swap's key.";
    else if (!open) why = "Alice's funding is already seen, or the swap has ended: an offer is for a swap that has not started.";
    else if (swap.readOnly) why = "This swap is open read-only.";
    return { can_post: !why && !(posted && !posted.expired), why, network: invitation.networkForProfile(settings.profile), relays: [...offerpost.RELAYS], expiry_hours: 24, note_max: offerpost.NOTE_MAX, posted };
  } catch {
    return null;
  }
}

/** One pass of the automatic "taken" (the program's timer): for each Bob swap with an open offer whose choice was ticked, once Alice's funding is seen. Never throws. */
function offerAutoPass(swapSet, offers) {
  try {
    for (const swap of swapSet.swaps.values()) {
      if (!swap.runner || swap.readOnly || !swap.dir || !fs.existsSync(path.join(swap.dir, offerpost.FILE))) continue;
      const f = fundingSeenOf(swapSet, swap);
      if (f.phase === "aborted" && offers.autoClose({ dir: swap.dir })) {
        try {
          swap.audit.append({ action: "offer-status", role: "bob", phase: "note", result: "offer withdrawn: the swap has ended" });
        } catch {
          /* a note that cannot be written changes nothing */
        }
      }
      if (f.seen && offers.autoTaken({ dir: swap.dir, fundingSeen: true })) {
        try {
          swap.audit.append({ action: "offer-status", role: "bob", phase: "note", result: "offer marked taken: Alice's funding is seen" });
        } catch {
          /* a note that cannot be written changes nothing */
        }
      }
    }
  } catch {
    /* tried again at the next pass */
  }
}

const OFFER_WORDS_FAIL = "The offer could not be handled. Nothing of the swap was touched.";

/** POST /api/offerpost/preview | post | status {swap, ...}: the preview of exactly what is published, the confirmed post, and taken/closed. */
async function offerPostRoute(program, swap, offers, p, body, swapSet) {
  const refuse = (status, error) => ({ status, body: { error } });
  try {
    const dir = swap.dir;
    if (p === "/api/offerpost/status") {
      // withdrawing never waits on a notice or a check: it only needs this swap's own offer
      if (!swap.runner || swap.readOnly) return refuse(409, swap.refused || "this folder is not open");
      if (typeof swap.runner.assertLock === "function") swap.runner.assertLock("offer-status");
      const status = ["closed", "taken", "open"].includes(body.status) ? body.status : null;
      if (!status) return refuse(400, "status must be open (send it again), taken or closed");
      if (body.d !== undefined && body.d !== null) {
        const active = offerpost.readState(dir);
        if (typeof body.d !== "string" || !active || active.d !== body.d) {
          return refuse(409, "This offer is no longer the active offer for this swap.");
        }
      }
      let v;
      if (status === "open") {
        const seenNow = fundingSeenOf(swapSet, swap);
        if (seenNow.phase !== null && seenNow.phase !== "received") return refuse(409, "Alice's funding is already seen, or the swap has ended: an offer is for a swap that has not started.");
        const pre = prepareInvitation(program, swap);
        if (pre.err) return pre.err;
        v = await offers.republish({ dir, code: invitation.encodeCode(pre.settings, pre.key) });
      } else v = await offers.setStatus({ dir, status, withdraw: status === "closed" && body.withdraw === true });
      try {
        swap.audit.append({ action: "offer-status", role: "bob", phase: "note", result: `offer ${status}: ${v.accepted} of ${v.total} relays took it` });
      } catch {
        /* a note that cannot be written changes nothing */
      }
      return { status: 200, body: { ok: true, offer: v } };
    }
    const pre = prepareInvitation(program, swap);
    if (pre.err) return pre.err;
    const f = fundingSeenOf(swapSet, swap);
    if (f.phase !== null && f.phase !== "received") return refuse(409, "Alice's funding is already seen, or the swap has ended: an offer is for a swap that has not started.");
    const code = invitation.encodeCode(pre.settings, pre.key);
    const args = { code, note: body.note, markTaken: body.mark_taken !== false };
    if (p === "/api/offerpost/preview") return { status: 200, body: { ok: true, preview: offerpost.previewOf(args) } };
    if (!swap.runner || swap.readOnly) return refuse(409, swap.refused || "this folder is not open");
    if (typeof swap.runner.assertLock === "function") swap.runner.assertLock("offer-post");
    const v = await offers.post({ dir, ...args, confirm: body.digest });
    try {
      swap.audit.append({ action: "offer-post", role: "bob", phase: "note", result: `offer posted: ${v.accepted} of ${v.total} relays took it` });
    } catch {
      /* a note that cannot be written changes nothing */
    }
    return { status: 200, body: { ok: true, offer: v } };
  } catch (e) {
    if (e instanceof offerpost.OfferPostError) return refuse(e.status, e.message);
    if (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 500) return refuse(e.status, e.message);
    return refuse(500, OFFER_WORDS_FAIL);
  }
}

const SOL_DEVNET_DEFAULT_RPCS = Object.freeze([
  "https://api.devnet.solana.com",
  "https://rpc.ankr.com/solana_devnet",
]);

function cleanBackupVersion(v) {
  return typeof v === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(v) ? v : undefined;
}

async function sealAndSaveSolBackup(program, built) {
  const vr =
    program && typeof program.vaultReady === "function"
      ? program.vaultReady()
      : program && program.vault && typeof program.vault.ready === "function"
        ? program.vault.ready()
        : { ok: false };
  if (!vr || !vr.ok) {
    return { status: 409, body: { ok: false, error: "The vault is locked. Open the vault first." } };
  }
  if (!program || typeof program.sealBackup !== "function" || typeof program.saveBackup !== "function") {
    return { status: 409, body: { ok: false, error: "Backup saving is available in the desktop program only." } };
  }
  let bytes = null;
  try {
    bytes = program.sealBackup(built.runId, built.payload);
  } catch (e) {
    return {
      status: 409,
      body: { ok: false, error: solOps.scrubUrlCreds((e && e.message) || "The backup could not be sealed.") },
    };
  }
  let res;
  try {
    res = await program.saveBackup(built.runId, bytes);
  } catch {
    return { status: 409, body: { ok: false, error: "Could not save the backup file." } };
  } finally {
    if (Buffer.isBuffer(bytes)) bytes.fill(0);
  }
  if (!res || res.status === "cancelled") {
    return { status: 200, body: { ok: true, status: "cancelled" } };
  }
  if (res.status === "busy") {
    return { status: 409, body: { ok: false, error: "Close the other save dialog first." } };
  }
  if (res.status === "cannot_write") {
    return {
      status: 409,
      body: {
        ok: false,
        error: "Could not write there (a drive may not be answering). Choose another folder or restart No1d Swap.",
      },
    };
  }
  if (res.status !== "saved") {
    return { status: 409, body: { ok: false, error: "Choose a folder outside No1d Swap's data folder." } };
  }
  return { status: 200, body: { ok: true, status: "saved" } };
}

function createBackupSolSwapFn({ program, solDeps, now }) {
  return async (swapId) => {
    if (solDeps && solDeps.readOnly === true) {
      return { status: 403, body: { ok: false, error: "the actions mode is off (read-only)" } };
    }
    if (solDeps && typeof solDeps.checkFolderGuard === "function") {
      try {
        await solDeps.checkFolderGuard(solDeps.solDir, { swapId, action: "backup" });
      } catch (e) {
        return {
          status: (e && e.status) || 409,
          body: { ok: false, error: solOps.scrubUrlCreds((e && e.message) || "Folder guard check failed.") },
        };
      }
    }
    let built;
    try {
      built = solBackup.buildSolSwapBackupPayload({
        solDir: solDeps.solDir,
        swapId,
        version: cleanBackupVersion(program && program.version),
        now: typeof now === "function" ? now : undefined,
        fs: solDeps.fs,
      });
    } catch (e) {
      const msg = (e && e.message) || "Unable to build Solana swap backup.";
      const st = /not found|does not exist/i.test(msg) ? 404 : /must be a valid/i.test(msg) ? 400 : 409;
      return { status: st, body: { ok: false, error: solOps.scrubUrlCreds(msg) } };
    }
    return sealAndSaveSolBackup(program, built);
  };
}

function normalizeRpcScalarPair(rpc, rpc2) {
  const urls = [];
  if (Array.isArray(rpc)) {
    for (const u of rpc) {
      if (typeof u === "string" && u.trim()) urls.push(u.trim());
    }
  } else if (typeof rpc === "string" && rpc.trim()) {
    urls.push(rpc.trim());
  }
  if (typeof rpc2 === "string" && rpc2.trim()) {
    urls.push(rpc2.trim());
  }
  return {
    rpc: urls[0] || null,
    rpc2: urls[1] || null,
    hasAny: urls.length > 0,
  };
}

function createServerSolAutopilot({ solDeps, solOpsInst, program = null, now, intervalMs, tickCooldownMs } = {}) {
  const rpcHints = new Map();
  const profileRpcHints = new Map();

  const readProgramSettings = () => {
    if (!program) return null;
    try {
      if (typeof program.settings === "function") {
        const s = program.settings();
        if (s && typeof s === "object") return s;
      }
    } catch {
      /* fallback to loadSafe */
    }
    if (typeof program.dataDir === "string" && program.dataDir) {
      try {
        const safe = programsettings.loadSafe(program.dataDir);
        if (safe && safe.settings) return safe.settings;
      } catch {
        /* ignore */
      }
    }
    return null;
  };

  const setSolRpcConfig = (swapId, hint) => {
    if (typeof swapId !== "string" || !swapId || !hint || typeof hint !== "object") return;
    const prev = rpcHints.get(swapId) || {};
    const next = { ...prev };
    const hasSolKey =
      Object.prototype.hasOwnProperty.call(hint, "solRpc") ||
      Object.prototype.hasOwnProperty.call(hint, "solRpc2");
    if (hasSolKey) {
      const sol = normalizeRpcScalarPair(hint.solRpc, hint.solRpc2);
      if (sol.hasAny) {
        next.solRpc = sol.rpc;
        next.solRpc2 = sol.rpc2;
      }
    }
    const hasNoidKey =
      Object.prototype.hasOwnProperty.call(hint, "noidRpc") ||
      Object.prototype.hasOwnProperty.call(hint, "noidRpc2");
    if (hasNoidKey) {
      const noid = normalizeRpcScalarPair(hint.noidRpc, hint.noidRpc2);
      if (noid.hasAny) {
        next.noidRpc = noid.rpc;
        next.noidRpc2 = noid.rpc2;
      }
    }
    if (hint.noidRpc2IsRemote !== undefined) next.noidRpc2IsRemote = Boolean(hint.noidRpc2IsRemote);
    if (hint.solRpc2IsRemote !== undefined) next.solRpc2IsRemote = Boolean(hint.solRpc2IsRemote);
    if (hint.allowSingleRpc !== undefined) next.allowSingleRpc = Boolean(hint.allowSingleRpc);
    if (hint.allowPlainHttp !== undefined) next.allowPlainHttp = Boolean(hint.allowPlainHttp);
    rpcHints.set(swapId, next);
  };

  const onSolRpcHint = (profile, params) => {
    if (typeof profile !== "string" || !profile || !params || typeof params !== "object") return;
    const mainnet = profile === "sol-mainnet";
    const prev = profileRpcHints.get(profile) || {};
    const next = { ...prev };
    const sol = normalizeRpcScalarPair(params.solRpc, params.solRpc2);
    if (sol.hasAny) {
      next.solRpc = sol.rpc;
      next.solRpc2 = sol.rpc2;
    }
    const noid = normalizeRpcScalarPair(params.noidRpc, params.noidRpc2);
    if (noid.hasAny) {
      next.noidRpc = noid.rpc;
      next.noidRpc2 = noid.rpc2;
    }
    if (params.noidRpc2IsRemote !== undefined) next.noidRpc2IsRemote = Boolean(params.noidRpc2IsRemote);
    if (params.solRpc2IsRemote !== undefined) next.solRpc2IsRemote = Boolean(params.solRpc2IsRemote);
    if (!mainnet && params.allowSingleRpc !== undefined) next.allowSingleRpc = Boolean(params.allowSingleRpc);
    if (!mainnet && params.allowPlainHttp !== undefined) next.allowPlainHttp = Boolean(params.allowPlainHttp);
    profileRpcHints.set(profile, next);
  };

  const getRpcConfig = (swap) => {
    if (solDeps && typeof solDeps.getRpcConfig === "function") {
      const custom = solDeps.getRpcConfig(swap);
      if (!custom || typeof custom !== "object") return custom;
      const solN = normalizeRpcScalarPair(custom.solRpc, custom.solRpc2);
      const noidN = normalizeRpcScalarPair(custom.noidRpc, custom.noidRpc2);
      return {
        ...custom,
        solRpc: solN.rpc,
        solRpc2: solN.rpc2,
        noidRpc: noidN.rpc,
        noidRpc2: noidN.rpc2,
      };
    }
    if (!swap || typeof swap !== "object") return null;
    const mainnet = swap.profile === "sol-mainnet";
    const devnet = swap.profile === "sol-devnet";
    const hint = rpcHints.get(swap.id) || null;
    const profHint = profileRpcHints.get(swap.profile) || null;
    const ps = readProgramSettings();

    const defaultSolRpc = mainnet
      ? solOps.SOL_MAINNET_DEFAULT_RPCS[0]
      : devnet
        ? SOL_DEVNET_DEFAULT_RPCS[0]
        : null;
    const defaultSolRpc2 = mainnet
      ? solOps.SOL_MAINNET_DEFAULT_RPCS[1]
      : devnet
        ? SOL_DEVNET_DEFAULT_RPCS[1]
        : null;

    const hintSol = hint ? normalizeRpcScalarPair(hint.solRpc, hint.solRpc2) : { hasAny: false, rpc: null, rpc2: null };
    const profSol = profHint ? normalizeRpcScalarPair(profHint.solRpc, profHint.solRpc2) : { hasAny: false, rpc: null, rpc2: null };
    let solRpc;
    let solRpc2;
    if (hintSol.hasAny) {
      solRpc = hintSol.rpc;
      solRpc2 = hintSol.rpc2;
    } else if (profSol.hasAny) {
      solRpc = profSol.rpc;
      solRpc2 = profSol.rpc2;
    } else {
      solRpc = defaultSolRpc;
      solRpc2 = defaultSolRpc2;
    }

    const hintNoid = hint ? normalizeRpcScalarPair(hint.noidRpc, hint.noidRpc2) : { hasAny: false, rpc: null, rpc2: null };
    const profNoid = profHint ? normalizeRpcScalarPair(profHint.noidRpc, profHint.noidRpc2) : { hasAny: false, rpc: null, rpc2: null };
    const psNoid = ps ? normalizeRpcScalarPair(ps.noid_rpc, ps.noid_rpc2) : { hasAny: false, rpc: null, rpc2: null };
    let noidRpc;
    let noidRpc2;
    if (hintNoid.hasAny) {
      noidRpc = hintNoid.rpc;
      noidRpc2 = hintNoid.rpc2;
    } else if (profNoid.hasAny) {
      noidRpc = profNoid.rpc;
      noidRpc2 = profNoid.rpc2;
    } else {
      noidRpc = psNoid.rpc;
      noidRpc2 = psNoid.rpc2;
    }

    const noidRpc2IsRemote =
      hint && hint.noidRpc2IsRemote !== undefined
        ? Boolean(hint.noidRpc2IsRemote)
        : profHint && profHint.noidRpc2IsRemote !== undefined
          ? Boolean(profHint.noidRpc2IsRemote)
          : Boolean(ps && ps.noid_rpc2_remote);
    const solRpc2IsRemote =
      hint && hint.solRpc2IsRemote !== undefined
        ? Boolean(hint.solRpc2IsRemote)
        : Boolean(profHint && profHint.solRpc2IsRemote);
    const allowSingleRpc = mainnet
      ? false
      : Boolean((hint && hint.allowSingleRpc) ?? (profHint && profHint.allowSingleRpc) ?? false);
    const allowPlainHttp = mainnet
      ? false
      : Boolean((hint && hint.allowPlainHttp) ?? (profHint && profHint.allowPlainHttp) ?? false);

    return {
      solRpc,
      solRpc2,
      noidRpc,
      noidRpc2,
      noidRpc2IsRemote,
      solRpc2IsRemote,
      allowSingleRpc,
      allowPlainHttp,
      mainnetBlocked: Boolean(swap.mainnetBlocked),
      noidWalletConfigured: Boolean(solDeps && solDeps.walletPath),
    };
  };

  const autopilot = createSolAutopilot({
    solDir: solDeps.solDir,
    liveJsPath: solDeps.liveJsPath,
    fs: solDeps.fs,
    now,
    intervalMs: intervalMs !== undefined ? intervalMs : solDeps.solAutopilotIntervalMs,
    tickCooldownMs: tickCooldownMs !== undefined ? tickCooldownMs : solDeps.solAutopilotTickCooldownMs,
    listSwaps: () => {
      try {
        return solOpsInst.listSolSwaps().swaps;
      } catch (e) {
        if (e && e.status === 404) return [];
        throw e;
      }
    },
    readSwap: (id) => solOpsInst.getSwap(id),
    getRpcConfig,
    runTick: (swap, rpcCfg) =>
      solOpsInst.runSolTick({
        id: swap.id,
        write: true,
        noidRpc: rpcCfg.noidRpc,
        noidRpc2: rpcCfg.noidRpc2,
        noidRpc2IsRemote: rpcCfg.noidRpc2IsRemote,
        solRpc: rpcCfg.solRpc,
        solRpc2: rpcCfg.solRpc2,
        solRpc2IsRemote: rpcCfg.solRpc2IsRemote,
        allowSingleRpc: rpcCfg.allowSingleRpc,
        allowPlainHttp: rpcCfg.allowPlainHttp,
      }),
    runSelftest: (swap, rpcCfg) =>
      solOpsInst.runSolSelftest({
        id: swap.id,
        noidRpc: rpcCfg.noidRpc,
        allowPlainHttp: rpcCfg.allowPlainHttp,
      }),
    runDepositPlan: async (swap, rpcCfg) => {
      const r = await solOpsInst.runSolDepositPlan({
        id: swap.id,
        solRpc: rpcCfg.solRpc,
        solRpc2: rpcCfg.solRpc2,
        allowSingleRpc: rpcCfg.allowSingleRpc,
        allowPlainHttp: rpcCfg.allowPlainHttp,
      });
      if (!r || r.ok !== true) {
        throw new Error((r && r.error) || "Solana deposit-plan failed");
      }
      return r.plan;
    },
    runAction: (swap, action, rpcCfg, extra = {}) => {
      if (action === "claim_noid") {
        return solOpsInst.runSolClaimNoid({
          id: swap.id,
          send: extra.send === true,
          typedConfirm: extra.typedConfirm,
          noidRpc: rpcCfg.noidRpc,
          noidRpc2: rpcCfg.noidRpc2,
          noidRpc2IsRemote: rpcCfg.noidRpc2IsRemote,
          allowSingleRpc: rpcCfg.allowSingleRpc,
          allowPlainHttp: rpcCfg.allowPlainHttp,
        });
      }
      return solOpsInst.runSolHtlcAction({
        id: swap.id,
        action,
        send: extra.send === true,
        typedConfirm: extra.typedConfirm,
        rpc: rpcCfg.solRpc,
        rpc2: rpcCfg.solRpc2,
        allowSingleRpc: rpcCfg.allowSingleRpc,
        allowPlainHttp: rpcCfg.allowPlainHttp,
      });
    },
    runSweep: (swap, asset, to, rpcCfg, extra = {}) =>
      solOpsInst.runSolSweep({
        id: swap.id,
        asset,
        to,
        send: extra.send === true,
        typedConfirm: extra.typedConfirm,
        closeAta: extra.closeAta,
        rpc: rpcCfg.solRpc,
        rpc2: rpcCfg.solRpc2,
        allowSingleRpc: rpcCfg.allowSingleRpc,
        allowPlainHttp: rpcCfg.allowPlainHttp,
      }),
    notify: program && typeof program.notify === "function" ? (kind, swapId) => program.notify(kind, swapId) : () => {},
  });

  return { autopilot, setSolRpcConfig, onSolRpcHint };
}

function ethRunAlreadyOnComputer(program, swapSet, runId, fsMod = fs) {
  if (typeof runId !== "string" || !SWAP_ID_RE.test(runId)) return false;
  if (swapSet && swapSet.restorer && typeof swapSet.restorer.alreadyOnComputer === "function") {
    if (swapSet.restorer.alreadyOnComputer(runId)) return true;
  }
  if (swapSet && typeof swapSet.get === "function" && swapSet.get(runId)) return true;
  if (program && typeof program.runsDir === "string" && program.runsDir) {
    for (const p of [path.join(program.runsDir, runId), path.join(program.runsDir, ".ended", runId)]) {
      try {
        fsMod.lstatSync(p);
        return true;
      } catch (e) {
        if (!e || e.code !== "ENOENT") return true;
      }
    }
  }
  return false;
}

function validateEthBackupParsed(parsed, nodeOverrides) {
  const runEnt = Array.isArray(parsed && parsed.files) ? parsed.files.find((f) => f && f.path === "run.json") : null;
  if (!runEnt || !Buffer.isBuffer(runEnt.bytes)) {
    throw Object.assign(new Error("This file is damaged. Try another copy."), { code: "damaged" });
  }
  let runObj;
  try {
    runObj = runsettings.parse(runEnt.bytes.toString("utf8"));
  } catch {
    throw Object.assign(new Error("This file is damaged. Try another copy."), { code: "damaged" });
  }
  if (runObj.board || runObj.handover) {
    throw Object.assign(new Error("Board swaps cannot be restored in this version."), { code: "unsupported" });
  }
  const ov = applyNodeOverrides(runObj, nodeOverrides);
  if (!ov.ok) {
    throw Object.assign(new Error(ov.why), { code: "invalid_node" });
  }
  if (typeof runsettings.validate === "function") {
    const probs = runsettings.validate(ov.runObj);
    if (!Array.isArray(probs) || probs.length) {
      throw Object.assign(new Error("This backup's settings are not valid for this program."), { code: "invalid_settings" });
    }
  }
}

function precheckSolRestoreTarget({ parsed, solDir, solOffersDir, fsMod = fs }) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Parsed backup payload is required."), { code: "invalid_backup" });
  }
  const kind = parsed.kind;
  if (kind !== solBackup.SOL_SWAP_KIND && kind !== solBackup.SOL_OFFER_KIND) {
    throw Object.assign(new Error("Backup is not a Solana swap or offer backup."), { code: "invalid_kind" });
  }
  const swapName = parsed.swap_name;
  let expectedRunId;
  try {
    expectedRunId = solBackup.solBackupRunId(swapName);
  } catch {
    throw Object.assign(new Error("Backup has invalid swap_name."), { code: "invalid_backup" });
  }
  if (typeof parsed.run_id !== "string" || expectedRunId !== parsed.run_id) {
    throw Object.assign(new Error("Backup run_id does not match swap_name."), { code: "run_id_mismatch" });
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) {
    throw Object.assign(new Error("Backup contains no files."), { code: "invalid_backup" });
  }
  const offerAllowed = new Set(solBackup.SOL_OFFER_CANDIDATE_FILES || ["offer.json", "sol-key.json", "offer-post.json"]);
  const swapSuffixes = solBackup.SOL_SWAP_CANDIDATE_SUFFIXES || [".sol.json", ".sol.json.solkey.json", ".bundle.json"];
  const seen = new Set();
  for (const ent of parsed.files) {
    const name = ent && ent.path;
    if (
      typeof name !== "string" ||
      !name ||
      name.includes("/") ||
      name.includes("\\") ||
      name.includes("\0") ||
      name.includes("..") ||
      /^[A-Za-z]:/.test(name) ||
      path.basename(name) !== name
    ) {
      throw Object.assign(new Error("Backup contains a disallowed file path."), { code: "disallowed_path" });
    }
    const allowed =
      kind === solBackup.SOL_SWAP_KIND
        ? swapSuffixes.some((s) => name === `${swapName}${s}`)
        : offerAllowed.has(name);
    if (!allowed) {
      throw Object.assign(new Error("Backup contains a disallowed file path."), { code: "disallowed_path" });
    }
    if (seen.has(name)) {
      throw Object.assign(new Error(`Backup contains duplicate file entry: ${name}.`), { code: "invalid_backup" });
    }
    seen.add(name);
  }

  const inspectExistingPlainDir = (dirPath, label) => {
    if (typeof dirPath !== "string" || dirPath.trim() === "" || dirPath.includes("\0")) {
      throw Object.assign(new Error(`${label} is required.`), { code: "invalid_target" });
    }
    const resolved = path.resolve(dirPath);
    let st = null;
    try {
      st = fsMod.lstatSync(resolved);
    } catch (e) {
      if (e && e.code === "ENOENT") return null;
      throw Object.assign(new Error(`Unable to inspect ${label}.`), { code: "io_error" });
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Object.assign(new Error("Refusing symlink or non-directory restore target."), { code: "symlink_refused" });
    }
    return fsMod.realpathSync(resolved);
  };

  // Validate solDir symlink safety for both swap and offer restores (offer restore also writes sol/vault-check.json).
  const realSolDir = solDir ? inspectExistingPlainDir(solDir, "solDir") : null;

  let realTargetDir = null;
  if (kind === solBackup.SOL_SWAP_KIND) {
    if (typeof solDir !== "string" || solDir.trim() === "" || solDir.includes("\0")) {
      throw Object.assign(new Error("Target directory path is required."), { code: "invalid_target" });
    }
    realTargetDir = realSolDir;
  } else {
    if (typeof parsed.offer_id !== "string" || !SWAP_ID_RE.test(parsed.offer_id)) {
      throw Object.assign(new Error("Offer backup has invalid offer_id."), { code: "invalid_backup" });
    }
    if (swapName !== `offer-${parsed.offer_id.slice(0, 12)}`) {
      throw Object.assign(new Error("Offer backup swap_name does not match offer_id."), { code: "run_id_mismatch" });
    }
    const realRoot = inspectExistingPlainDir(solOffersDir, "solOffersDir");
    if (realRoot) {
      const offerDirPath = path.join(realRoot, parsed.offer_id);
      if (path.dirname(offerDirPath) !== realRoot) {
        throw Object.assign(new Error("Offer restore path escapes target directory."), { code: "invalid_target" });
      }
      const realOfferDir = inspectExistingPlainDir(offerDirPath, "offerDir");
      if (realOfferDir) {
        if (path.dirname(realOfferDir) !== realRoot) {
          throw Object.assign(new Error("Resolved offer directory escapes target directory."), { code: "symlink_refused" });
        }
        realTargetDir = realOfferDir;
      }
    }
  }

  if (realTargetDir) {
    for (const ent of parsed.files) {
      const dst = path.join(realTargetDir, ent.path);
      if (path.dirname(dst) !== realTargetDir) {
        throw Object.assign(new Error(`Restore path escapes target directory: ${ent.path}.`), { code: "disallowed_path" });
      }
      let st = null;
      try {
        st = fsMod.lstatSync(dst);
      } catch (e) {
        if (!e || e.code !== "ENOENT") {
          throw Object.assign(new Error(`Cannot inspect destination file: ${ent.path}.`), { code: "io_error" });
        }
      }
      if (st !== null) {
        throw Object.assign(
          new Error(
            st.isSymbolicLink()
              ? `Refusing to overwrite symlink at ${ent.path}.`
              : `Refusing to overwrite existing file: ${ent.path}.`
          ),
          { code: "already_exists" }
        );
      }
    }
  }
}

function verifySolVaultCheckFile(checkPath, expectedCheck, fsMod = fs) {
  let lst;
  try {
    lst = fsMod.lstatSync(checkPath);
  } catch (e) {
    if (e && e.code === "ENOENT") return { exists: false };
    throw Object.assign(new Error("Solana folder vault-check.json cannot be inspected."), { code: "vault_check_mismatch" });
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 1 || lst.size > 4096) {
    throw Object.assign(new Error("Solana folder vault-check.json failed safety checks."), { code: "vault_check_mismatch" });
  }
  let parsed;
  try {
    parsed = JSON.parse(fsMod.readFileSync(checkPath, "utf8"));
  } catch {
    throw Object.assign(new Error("Solana folder vault-check.json is damaged or unreadable."), { code: "vault_check_mismatch" });
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.v !== 1 ||
    Object.keys(parsed).length !== 2 ||
    typeof parsed.check !== "string" ||
    parsed.check !== expectedCheck
  ) {
    throw Object.assign(new Error("Solana folder vault-check.json does not match the active vault key."), {
      code: "vault_check_mismatch",
    });
  }
  return { exists: true };
}

function ensureSolVaultCheck({ solDir, keyCheck, makeOwnerOnlyDir, fsMod = fs }) {
  if (!solDir || typeof solDir !== "string" || !keyCheck || !/^[0-9a-f]{16}$/.test(keyCheck)) return;
  const resolved = path.resolve(solDir);
  let st = null;
  try {
    st = fsMod.lstatSync(resolved);
  } catch (e) {
    if (!e || e.code !== "ENOENT") {
      throw Object.assign(new Error("Unable to inspect Solana directory for vault-check.json."), { code: "io_error" });
    }
  }
  if (st === null) {
    if (typeof makeOwnerOnlyDir === "function") makeOwnerOnlyDir(resolved);
    else fsMod.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    st = fsMod.lstatSync(resolved);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error("Refusing symlink or non-directory Solana folder."), { code: "symlink_refused" });
  }
  const realSolDir = fsMod.realpathSync(resolved);
  const checkPath = path.join(realSolDir, "vault-check.json");
  try {
    fsMod.writeFileSync(checkPath, JSON.stringify({ v: 1, check: keyCheck }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (!e || e.code !== "EEXIST") throw e;
    verifySolVaultCheckFile(checkPath, keyCheck, fsMod);
  }
}

async function unifiedRestoreBackup({ program, swapSet, solDeps, solOffers, nodeOverrides, handoffBox }) {
  if (handoffBox && handoffBox.inFlight === true) {
    return { ok: false, status: 409, code: "restore_busy", error: "A backup restore is already in progress." };
  }
  if (handoffBox) handoffBox.inFlight = true;
  try {
    if (
      !program ||
      typeof program.inspectBackupFile !== "function" ||
      typeof program.openBackupFile !== "function" ||
      typeof program.chooseBackupFile !== "function"
    ) {
      return await swapSet.restoreBackup({ nodeOverrides });
    }

    const chosen = await program.chooseBackupFile();
    if (!chosen) {
      return { ok: false, status: 200, code: "cancelled", error: "cancelled" };
    }

    let outer;
    try {
      outer = program.inspectBackupFile(chosen);
    } catch (e) {
      return {
        ok: false,
        status: 422,
        code: (e && e.code) || "damaged",
        error: (e && e.message) || "This file is damaged. Try another copy.",
      };
    }

    if (outer && typeof outer.runId === "string" && ethRunAlreadyOnComputer(program, swapSet, outer.runId)) {
      return { ok: false, status: 409, code: "already_here", error: "This swap is already on this computer." };
    }

    const fsMod = (solDeps && solDeps.fs) || fs;
    const effectiveSolDir =
      (solDeps && solDeps.solDir) ||
      (program && typeof program.dataDir === "string" && program.dataDir ? path.join(program.dataDir, "sol") : null);
    const effectiveSolOffersDir = solOffers ? solOffers.root : null;

    let opened;
    try {
      opened = await program.openBackupFile(chosen, {
        deferAdopt: true,
        validateParsed: (parsed) => {
          try {
            if (parsed && (parsed.kind === solBackup.SOL_SWAP_KIND || parsed.kind === solBackup.SOL_OFFER_KIND)) {
              if (solDeps && solDeps.readOnly === true) {
                throw Object.assign(new Error("the actions mode is off (read-only)"), { code: "read_only" });
              }
              precheckSolRestoreTarget({
                parsed,
                solDir: effectiveSolDir,
                solOffersDir: effectiveSolOffersDir,
                fsMod,
              });
            } else {
              validateEthBackupParsed(parsed, nodeOverrides);
            }
          } catch (valErr) {
            solBackup.zeroParsedBackup(parsed);
            throw valErr;
          }
        },
      });
    } catch (e) {
      const code = (e && e.code) || "open_failed";
      const status =
        code === "cancelled"
          ? 200
          : code === "read_only"
            ? 403
            : code === "other-install" || code === "already_exists" || code === "already_here" || code === "vault_check_mismatch"
              ? 409
              : code === "io_error"
                ? 500
                : 422;
      return { ok: false, status, code, error: (e && e.message) || "This backup could not be opened." };
    }

    const parsed = opened && opened.parsed;
    const pendingAdopt = (opened && opened.pendingAdopt) || null;

    if (parsed && (parsed.kind === solBackup.SOL_SWAP_KIND || parsed.kind === solBackup.SOL_OFFER_KIND)) {
      let adopted = opened.adopted === true;
      let res = null;
      let offerDirExistedBefore = false;
      const rollbackWrittenFiles = () => {
        if (!res || !res.ok || !Array.isArray(res.files)) return;
        try {
          const targetDir =
            res.kind === solBackup.SOL_SWAP_KIND
              ? effectiveSolDir
              : effectiveSolOffersDir && res.offer_id
                ? path.join(effectiveSolOffersDir, res.offer_id)
                : null;
          if (!targetDir) return;
          for (const rel of res.files) {
            try {
              fsMod.unlinkSync(path.join(targetDir, rel));
            } catch {
              /* best-effort rollback */
            }
          }
          if (res.kind === solBackup.SOL_OFFER_KIND && !offerDirExistedBefore) {
            try {
              fsMod.rmdirSync(targetDir);
            } catch {
              /* ignore if non-empty */
            }
          }
        } catch {
          /* best-effort rollback */
        }
      };

      try {
        if (solDeps && solDeps.readOnly === true) {
          return { ok: false, status: 403, code: "read_only", error: "the actions mode is off (read-only)" };
        }
        const readVaultKeyCheck = () => {
          if (!program.vault || typeof program.vault.keyCheck !== "function") return null;
          try {
            return program.vault.keyCheck();
          } catch {
            return null;
          }
        };
        // Read pendingAdopt.keyCheck() BEFORE commit() (commit() zeroes & invalidates pendingAdopt).
        const adoptedCheck =
          pendingAdopt && typeof pendingAdopt.keyCheck === "function" ? pendingAdopt.keyCheck() : null;
        const expectedCheck = adoptedCheck || readVaultKeyCheck();

        // Pre-check any existing sol/vault-check.json matches before touching disk or committing adoption.
        if (expectedCheck && /^[0-9a-f]{16}$/.test(expectedCheck) && effectiveSolDir) {
          let solDirSt = null;
          try {
            solDirSt = fsMod.lstatSync(path.resolve(effectiveSolDir));
          } catch (e) {
            if (!e || e.code !== "ENOENT") {
              throw Object.assign(new Error("Unable to inspect Solana directory."), { code: "io_error" });
            }
          }
          if (solDirSt) {
            if (solDirSt.isSymbolicLink() || !solDirSt.isDirectory()) {
              throw Object.assign(new Error("Refusing symlink or non-directory Solana folder."), { code: "symlink_refused" });
            }
            verifySolVaultCheckFile(path.join(fsMod.realpathSync(path.resolve(effectiveSolDir)), "vault-check.json"), expectedCheck, fsMod);
          }
        }

        // Pre-check none of the Solana restore target files exist before writing or committing.
        precheckSolRestoreTarget({
          parsed,
          solDir: effectiveSolDir,
          solOffersDir: effectiveSolOffersDir,
          fsMod,
        });

        if (parsed.kind === solBackup.SOL_OFFER_KIND && effectiveSolOffersDir && parsed.offer_id) {
          try {
            fsMod.lstatSync(path.join(path.resolve(effectiveSolOffersDir), parsed.offer_id));
            offerDirExistedBefore = true;
          } catch {
            offerDirExistedBefore = false;
          }
        }

        const makeOwnerOnlyDir =
          typeof program.makeOwnerOnlyDir === "function" ? (d) => program.makeOwnerOnlyDir(d) : undefined;
        res = solBackup.restoreSolBackup({
          parsed,
          solDir: effectiveSolDir,
          solOffersDir: effectiveSolOffersDir,
          makeOwnerOnlyDir,
          fs: fsMod,
        });
        if (!res || res.ok !== true) {
          const code = (res && res.code) || "restore_failed";
          const status = code === "already_exists" ? 409 : code === "io_error" ? 500 : 422;
          return {
            ok: false,
            status,
            code,
            error: (res && res.error) || "Solana backup could not be restored.",
          };
        }

        if (pendingAdopt && typeof pendingAdopt.commit === "function") {
          try {
            await pendingAdopt.commit();
            adopted = true;
          } catch (commitErr) {
            rollbackWrittenFiles();
            throw commitErr;
          }
        }

        const finalKeyCheck = adoptedCheck || readVaultKeyCheck();
        if (finalKeyCheck && /^[0-9a-f]{16}$/.test(finalKeyCheck) && effectiveSolDir) {
          try {
            ensureSolVaultCheck({
              solDir: effectiveSolDir,
              keyCheck: finalKeyCheck,
              makeOwnerOnlyDir,
              fsMod,
            });
          } catch (vcErr) {
            rollbackWrittenFiles();
            throw vcErr;
          }
        }

        if (swapSet && typeof swapSet.emitStake === "function") {
          try {
            swapSet.emitStake();
          } catch {
            /* ignore */
          }
        }
        return {
          ok: true,
          status: 200,
          swap: res.kind === solBackup.SOL_SWAP_KIND ? `sol:${res.swap_name}` : null,
          kind: res.kind,
          swap_name: res.swap_name,
          offer_id: res.offer_id,
          files: res.files,
          restored: true,
          adopted,
        };
      } catch (e) {
        const code = (e && e.code) || "restore_failed";
        const status =
          code === "other-install" || code === "already_exists" || code === "vault_check_mismatch"
            ? 409
            : code === "io_error"
              ? 500
              : 422;
        return { ok: false, status, code, error: (e && e.message) || "Solana backup could not be restored." };
      } finally {
        if (pendingAdopt && typeof pendingAdopt.discard === "function") {
          try {
            pendingAdopt.discard();
          } catch {
            /* ignore */
          }
        }
        solBackup.zeroParsedBackup(parsed);
      }
    }

    // Standard ETH swap backup: hand off cleanly to SwapSet / restore.js without prompting twice.
    if (handoffBox) {
      handoffBox.current = { filePath: chosen, opened };
      try {
        return await swapSet.restoreBackup({ filePath: chosen, nodeOverrides });
      } finally {
        if (handoffBox.current && handoffBox.current.opened === opened) {
          handoffBox.current = null;
          if (pendingAdopt && typeof pendingAdopt.discard === "function") {
            try {
              pendingAdopt.discard();
            } catch {
              /* ignore */
            }
          }
        }
        solBackup.zeroParsedBackup(parsed);
      }
    }

    if (pendingAdopt && typeof pendingAdopt.discard === "function") {
      try {
        pendingAdopt.discard();
      } catch {
        /* ignore */
      }
    }
    solBackup.zeroParsedBackup(parsed);
    return await swapSet.restoreBackup({ filePath: chosen, nodeOverrides });
  } finally {
    if (handoffBox) handoffBox.inFlight = false;
  }
}

// ---- "Post an offer" for Solana (lib/soloffer.js): prepare (the program builds the code from the person's fields), preview, post and status, each naming the offer by its id and never carrying a code

const SOL_OFFER_POSTS = new Set(["/api/sol/offer/prepare", "/api/sol/offer/preview", "/api/sol/offer/post", "/api/sol/offer/status", "/api/sol/offer/sweep", "/api/sol/offer/backup"]);
const SOL_OFFER_KEYS = {
  "/api/sol/offer/prepare": ["asset", "noid_amount", "amount", "bob_noid"],
  "/api/sol/offer/preview": ["offer", "note", "mark_taken"],
  "/api/sol/offer/post": ["offer", "note", "mark_taken", "digest"],
  "/api/sol/offer/status": ["offer", "status", "withdraw", "d"],
  "/api/sol/offer/sweep": ["offer", "to", "asset", "send", "typed_confirm", "rpc", "rpc2", "priority_fee", "max_priority_fee"],
  "/api/sol/offer/backup": ["offer"],
};

/** POST /api/sol/offer/prepare | preview | post | status | sweep | backup. Only the keys of each route are taken; a new offer or a new post waits for the program's pause notice, a withdrawal, rescue sweep, or backup never does. */
async function solOfferRoute(solOffers, solDeps, p, body, program) {
  const refuse = (status, error, extra) => ({ status, body: extra ? { error, ...extra } : { error } });
  try {
    if (!solOffers) return refuse(409, "Offers are not available here.");
    const allowed = SOL_OFFER_KEYS[p];
    for (const k of Object.getOwnPropertyNames(body)) if (!allowed.includes(k)) return refuse(400, `unknown field "${String(k).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)}"`);
    const pause = async () => {
      if (solDeps && typeof solDeps.beforeEncode === "function") await solDeps.beforeEncode();
    };
    if (p === "/api/sol/offer/prepare") {
      await pause();
      return { status: 200, body: { ok: true, offer: await solOffers.prepare({ ...body }) } };
    }
    if (typeof body.offer !== "string") return refuse(400, "offer must be an offer id: 32 lower-case hexadecimal characters");
    if (p === "/api/sol/offer/backup") {
      if (solDeps && solDeps.readOnly === true) {
        return refuse(403, "the actions mode is off (read-only)");
      }
      if (!SWAP_ID_RE.test(body.offer)) {
        return refuse(400, "offer must be an offer id: 32 lower-case hexadecimal characters");
      }
      if (solDeps && typeof solDeps.checkFolderGuard === "function") {
        try {
          await solDeps.checkFolderGuard(solOffers.root, { offerId: body.offer, action: "backup" });
        } catch (e) {
          return {
            status: (e && e.status) || 409,
            body: { ok: false, error: solOps.scrubUrlCreds((e && e.message) || "Folder guard check failed.") },
          };
        }
      }
      solOffers.keyFor(body.offer);
      let built;
      try {
        built = solBackup.buildSolOfferBackupPayload({
          solOffersDir: solOffers.root,
          offerId: body.offer,
          version: cleanBackupVersion(program && program.version),
        });
      } catch (e) {
        const msg = (e && e.message) || "Unable to build Solana offer backup.";
        const st = /not found|does not exist/i.test(msg) ? 404 : /32 lower-case/i.test(msg) ? 400 : 409;
        return { status: st, body: { ok: false, error: solOps.scrubUrlCreds(msg) } };
      }
      return sealAndSaveSolBackup(program, built);
    }
    if (p === "/api/sol/offer/sweep") {
      if (solDeps && solDeps.readOnly === true && body.send === true) {
        return refuse(403, "the actions mode is off (read-only)");
      }
      if (typeof body.to !== "string" || !body.to.trim()) return refuse(400, "to must be a destination Solana address");
      if (body.asset !== undefined && typeof body.asset !== "string") return refuse(400, "asset must be a string");
      if (body.send !== undefined && typeof body.send !== "boolean") return refuse(400, "send is true or false");
      if (body.typed_confirm !== undefined && typeof body.typed_confirm !== "string") return refuse(400, "typed_confirm must be a string");
      if (body.rpc !== undefined && typeof body.rpc !== "string") return refuse(400, "rpc must be a string");
      if (body.rpc2 !== undefined && typeof body.rpc2 !== "string") return refuse(400, "rpc2 must be a string");
      const optUintField = (v, name) => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === "number") {
          if (!Number.isSafeInteger(v) || v < 0) throw Object.assign(new Error(`${name} must be a non-negative integer`), { status: 400 });
          return String(v);
        }
        if (typeof v === "string" && /^(?:0|[1-9][0-9]{0,29})$/.test(v.trim())) return v.trim();
        throw Object.assign(new Error(`${name} must be a non-negative integer`), { status: 400 });
      };
      const priorityFee = optUintField(body.priority_fee, "priority_fee");
      const maxPriorityFee = optUintField(body.max_priority_fee, "max_priority_fee");
      const asset = typeof body.asset === "string" && body.asset.trim() ? body.asset.trim().toLowerCase() : "sol";
      if (asset !== "sol" && asset !== "usdc") return refuse(400, "asset must be sol or usdc");
      const k = solOffers.keyFor(body.offer);
      const opsInst =
        solDeps && solDeps.solOps && typeof solDeps.solOps.runSolKeyFileSweep === "function"
          ? solDeps.solOps
          : solOps.createSolOps(solDeps || {});
      const out = await opsInst.runSolKeyFileSweep({
        keyFile: k.keyFile,
        pubkey: k.pubkey,
        swapId: k.swapId,
        profile: "sol-mainnet",
        programId: k.program,
        asset,
        to: body.to.trim(),
        send: body.send === true,
        typedConfirm: body.typed_confirm,
        rpc: body.rpc,
        rpc2: body.rpc2,
        priorityFee,
        maxPriorityFee,
      });
      return { status: 200, body: { ...out, offer: k.offer } };
    }
    if (body.mark_taken !== undefined && typeof body.mark_taken !== "boolean") return refuse(400, "mark_taken is true or false");
    if (p === "/api/sol/offer/preview") return { status: 200, body: { ok: true, preview: solOffers.preview({ offer: body.offer, note: body.note, markTaken: body.mark_taken !== false }) } };
    if (p === "/api/sol/offer/post") {
      await pause();
      return { status: 200, body: { ok: true, offer: await solOffers.post({ offer: body.offer, note: body.note, markTaken: body.mark_taken !== false, confirm: body.digest }) } };
    }
    const status = ["closed", "taken", "open"].includes(body.status) ? body.status : null;
    if (!status) return refuse(400, "status must be open (send it again), taken or closed");
    if (body.withdraw !== undefined && typeof body.withdraw !== "boolean") return refuse(400, "withdraw is true or false");
    if (status === "open") await pause(); // sending the open note again is a post; withdrawing and "taken" never wait on a notice
    const v = await solOffers.setStatus({ offer: body.offer, status, withdraw: status === "closed" && body.withdraw === true, d: body.d });
    return { status: 200, body: { ok: true, offer: v } };
  } catch (e) {
    if (e instanceof offerpost.OfferPostError) return refuse(e.status, e.message);
    if (e && ((Number.isInteger(e.status) && ((e.status >= 400 && e.status < 500) || e.status === 504)) || e.maybeSent === true)) {
      const status = Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
      const msg = solOps.scrubUrlCreds((e && e.message) || "Solana offer request failed");
      const extra = {};
      if (typeof e.code === "string") extra.code = e.code;
      if (typeof e.expectedConfirm === "string") extra.expectedConfirm = e.expectedConfirm;
      if (typeof e.maybeSent === "boolean") extra.maybeSent = e.maybeSent;
      return refuse(status, msg, Object.keys(extra).length ? extra : null);
    }
    return refuse(500, OFFER_WORDS_FAIL);
  }
}

const SOL_STAKE_MUTATING_POSTS = new Set([
  "/api/sol/swaps/create",
  "/api/sol/swaps/intent",
  "/api/sol/swaps/selftest",
  "/api/sol/swaps/tick",
  "/api/sol/swaps/action",
  "/api/sol/swaps/sweep",
  "/api/sol/swaps/autopilot/arm",
  "/api/sol/swaps/autopilot/disarm",
  "/api/sol/swaps/autopilot/clear-needs-you",
]);

/** The request function of program mode: a plain (req, res) handler for the scheme adapter (no port is ever opened). */
function programRequestHandler(program, swapSet, getServer, practiceCtx, market, offers, orderbookRoutes, solOpts, btcOpts, solOffers, handoffBox) {
  // the practice swap (lib/practice.js): one session in memory; its routes use no program object, no folder, no settings, no step and no network
  const practiceHost = (practiceCtx && practiceCtx.host) || practice.createHost();
  const practiceNow = () => Math.floor((practiceCtx && typeof practiceCtx.now === "function" ? practiceCtx.now() : Date.now()) / 1000);
  const clipHits = []; // the times (ms) of the read-backs of the last minute: ten a minute for the one page
  const forPaths = pagePathRewriter(program);
  const forPage = (body) => programWords(forPaths(body)); // no path of the data or home folder, and the program's words instead of the console's
  const send = (res, status, body, type) => sendWith(CSP_SCHEME, res, status, body !== null && typeof body === "object" && !Buffer.isBuffer(body) ? forPage(body) : body, type); // every answer of program mode carries the scheme's policy, and no path of the data or home folder (the page's own files, a string or a Buffer, are sent as they are)
  const solDeps = solOpts && solOpts.programMode === true && typeof solOpts.ensureSolDir === "function" ? solOpts : createProgramSolDeps(program, solOpts);
  const solOpsInst = solDeps.solOps || solOps.createSolOps(solDeps);
  let solAutopilot = solDeps.solAutopilot !== undefined ? solDeps.solAutopilot : null;
  let setSolRpcConfig = solDeps.setSolRpcConfig || null;
  let onSolRpcHint = solDeps.onSolRpcHint || null;
  if (solAutopilot === null && solDeps.solAutopilot !== null && solDeps.solDir) {
    const apBundle = createServerSolAutopilot({
      solDeps,
      solOpsInst,
      program,
      now: practiceCtx && typeof practiceCtx.now === "function" ? practiceCtx.now : undefined,
    });
    solAutopilot = apBundle.autopilot;
    setSolRpcConfig = setSolRpcConfig || apBundle.setSolRpcConfig;
    onSolRpcHint = onSolRpcHint || apBundle.onSolRpcHint;
  }
  const backupSolSwap =
    typeof solDeps.backupSolSwap === "function"
      ? solDeps.backupSolSwap
      : createBackupSolSwapFn({
          program,
          solDeps,
          now: practiceCtx && typeof practiceCtx.now === "function" ? practiceCtx.now : undefined,
        });
  const solHandler = solRoutes.createSolRoutes({
    ...solDeps,
    solOps: solOpsInst,
    solAutopilot,
    setSolRpcConfig,
    onSolRpcHint,
    backupSolSwap,
    authToken: null,
    send,
    offerKeys: solOffers || null,
  });
  const btcHandler = btcRoutes.createBtcRoutes({ ...createProgramBtcDeps(program, btcOpts), allowReceiptBase64: false, authToken: null, send });
  const restoreHandoffBox = handoffBox || { current: null, inFlight: false };
  const swapOf = (id, res) => {
    // a practice swap is not a swap: no real route takes its id (the practice has its own routes, and they refuse a real id)
    if (practice.isPracticeId(id)) {
      send(res, 400, { error: "that is a practice swap, not a swap: the real routes do not take it" });
      return null;
    }
    if (typeof id !== "string" || !SWAP_ID_RE.test(id)) {
      send(res, 400, { error: "swap must be a swap id: 32 lower-case hexadecimal characters" });
      return null;
    }
    const swap = swapSet.get(id);
    if (!swap) {
      send(res, 404, { error: "no such swap" });
      return null;
    }
    return swap;
  };
  return async (req, res) => {
    try {
      if (req[FROM_ADAPTER] !== true) return send(res, 403, { error: "this console answers through the program's own channel only" });
      if (!schemeHostOk(req)) return send(res, 403, { error: "unexpected Host header: this console answers on its own address only" });
      const url = new URL(req.url, "http://localhost");
      const p = url.pathname;
      const server = getServer();
      if (server.stopped) return send(res, 503, { error: "the program is closing" });

      if (req.method === "POST") {
        if (!p.startsWith("/api/")) return send(res, 404, { error: "not found" });
        if (!schemeOriginOk(req)) return send(res, 403, { error: "cross-origin request refused" });
        if (!tokenOk(server, req)) return send(res, 403, { error: "missing or wrong token" });
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(res, 415, { error: "application/json required" });
        let body;
        try {
          body = parseJsonBody(await readBody(req, PROGRAM_BODY_MAX[p] || 512));
        } catch (e) {
          return send(res, e.status || 400, { error: e.status ? e.message : "body is not JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return send(res, 400, { error: "body must be a JSON object" });
        try {
          if (p === "/api/practice/start") return send(res, 200, practice.start(practiceHost, body, practiceNow()));
          if (p === "/api/practice/act") return send(res, 200, practice.act(practiceHost, body, practiceNow()));
          if (p === "/api/practice/skip") return send(res, 200, practice.skip(practiceHost, body, practiceNow()));
          if (p === "/api/practice/end") return send(res, 200, practice.end(practiceHost, body));
          if (p === "/api/newswap") {
            const id = swapSet.create(body.fields);
            return send(res, 200, { ok: true, swap: id, remembered: body.remember === true ? rememberAddresses(program, swapSet, id) : false });
          }
          if (p === "/api/settings") {
            const cur = programsettings.loadSafe(program.dataDir);
            let merged;
            try {
              merged = programsettings.merge(cur.settings, body.settings && typeof body.settings === "object" && !Array.isArray(body.settings) ? body.settings : body);
            } catch (e) {
              if (e instanceof programsettings.ProgramSettingsError) return send(res, 422, { ok: false, errors: { settings: e.message } });
              throw e;
            }
            const errs = programsettings.validate(merged);
            if (Object.keys(errs).length) return send(res, 422, { ok: false, errors: errs });
            programsettings.save(program.dataDir, merged);
            return send(res, 200, { ok: true, settings: programsettings.view(merged) });
          }
          if (p === "/api/clipboard/verify") {
            if (!clipboardShape(body.value)) return send(res, 400, { error: "value must be an address or an amount" });
            const t = Date.now();
            while (clipHits.length && t - clipHits[0] >= 60000) clipHits.shift();
            if (clipHits.length >= CLIPBOARD_MAX_PER_MIN) return send(res, 429, { error: "too many clipboard checks: try again in a minute" });
            clipHits.push(t);
            let match = null;
            try {
              const r = typeof program.clipboardMatches === "function" ? await program.clipboardMatches(body.value) : null;
              match = r === true || r === false ? r : null;
            } catch {
              match = null;
            }
            return send(res, 200, { match });
          }
          if (p === "/api/limits/read") {
            // R6: page sequencing only (the card is shown once per program version); nothing checks it, and turnOn does not
            const cur = programsettings.loadSafe(program.dataDir);
            if (!cur.ok) return send(res, 409, { error: "the program settings cannot be read: fix them first" });
            try {
              programsettings.save(program.dataDir, { ...cur.settings, limits_read_version: String(program.version) });
            } catch {
              return send(res, 409, { error: "the program settings cannot be saved" });
            }
            return send(res, 200, { ok: true, limits_read: true });
          }
          if (p === "/api/program/open") {
            if (typeof body.what !== "string" || !OPEN_WHAT.has(body.what)) return send(res, 400, { error: `what must be one of ${[...OPEN_WHAT].join(", ")}` });
            if (typeof program.open !== "function") return send(res, 409, { error: "the program has no window for that here" });
            try {
              await program.open(body.what);
            } catch {
              return send(res, 500, { error: "that window could not be opened" });
            }
            return send(res, 200, { ok: true });
          }
          if (p === "/api/invitation/open") {
            const out = await invitationOpenRoute(program);
            return send(res, out.status, out.body);
          }
          if (p === "/api/invitation/parse") {
            const out = invitationParseRoute(body);
            return send(res, out.status, out.body);
          }
          if (p === "/api/invitation/code") {
            const swap = swapOf(body.swap, res);
            if (!swap) return;
            const out = invitationCodeRoute(program, swap);
            return send(res, out.status, out.body);
          }
          if (p === "/api/bundle/save" || p === "/api/invitation/save") {
            const swap = swapOf(body.swap, res);
            if (!swap) return;
            const out = p === "/api/bundle/save" ? await bundleSaveRoute(program, swap) : await invitationSaveRoute(program, swap);
            return send(res, out.status, out.body);
          }
          if (p === "/api/backup/save" || p === "/api/backup/update") {
            const swap = swapOf(body.swap, res);
            if (!swap) return;
            const out =
              p === "/api/backup/save"
                ? await swapSet.saveBackup(swap, { keepUpdated: body.keep_updated !== false })
                : await swapSet.updateBackup(swap);
            return send(res, out.status, out.body);
          }
          if (p === "/api/backup/restore") {
            const out = await unifiedRestoreBackup({
              program,
              swapSet,
              solDeps,
              solOffers,
              handoffBox: restoreHandoffBox,
              nodeOverrides: body && body.node_overrides && typeof body.node_overrides === "object" ? body.node_overrides : null,
            });
            return send(res, out.status || (out.ok ? 200 : 422), out);
          }
          if (p === "/api/record-close") {
            const swap = swapOf(body.swap, res);
            if (!swap) return;
            const out = await recordCloseRoute(swap, body);
            return send(res, out.status, out.body);
          }
          if (p === "/api/swap/remove") {
            const swap = swapOf(body.swap, res);
            if (!swap) return;
            const out = removeSwapRoute(swapSet, swap, body);
            return send(res, out.status, out.body);
          }
          if (p === "/api/offerpost/preview" || p === "/api/offerpost/post" || p === "/api/offerpost/status") {
            const swap = swapOf(body.swap, res);
            if (!swap) return;
            const out = await offerPostRoute(program, swap, offers, p, body, swapSet);
            return send(res, out.status, out.body);
          }
          if (orderbookRoutes && ORDERBOOK_POST_PATHS.has(p)) {
            const out = await orderbookRoutes.handlePost(p, body);
            return send(res, out.status, out.body);
          }
          if (p === "/api/board/slot") {
            const id = swapSet.createBoardSlot(body.role);
            return send(res, 200, { ok: true, swap: id });
          }
          if (SOL_OFFER_POSTS.has(p)) {
            const out = await solOfferRoute(solOffers, solDeps, p, body, program);
            return send(res, out.status, out.body);
          }
          if (p.startsWith("/api/sol/")) {
            if (solDeps && solDeps.readOnly === true && isSolMutatingPost(p, body)) {
              return send(res, 403, { ok: false, error: "the actions mode is off (read-only)" });
            }
            if (await solHandler.handlePost(req, res, p, body)) {
              if (SOL_STAKE_MUTATING_POSTS.has(p)) swapSet.emitStake();
              return;
            }
            return send(res, 404, { error: "not found" });
          }
          if (p.startsWith("/api/btc/")) {
            if (await btcHandler.handlePost(req, res, p, body)) return;
            return send(res, 404, { error: "not found" });
          }
          if (!(ACTION_POSTS.has(p) || p === "/api/helper") || p === "/api/funded") return send(res, 404, { error: "not found" });
          // the actions: the swap is named, never a path
          const swap = swapOf(body.swap, res);
          if (!swap) return;
          if (p === "/api/helper") return send(res, 403, { error: "the read-only helper runner is replaced by the actions (POST /api/action): one runner, one busy flag, one audit log" });
          if (!swap.runner) return send(res, 409, { error: swap.refused || "this folder is not open" });
          let startMeta;
          if (p === "/api/action" && body.id === "join") {
            let file = null;
            try {
              file = typeof program.chooseBundleFile === "function" ? await program.chooseBundleFile(swap.id) : null;
            } catch {
              file = null;
            }
            if (typeof file !== "string" || !file) return send(res, 409, { error: "no file chosen: nothing was started" });
            startMeta = { bundlePath: file };
          }
          const out = handleActionPost(p, body, { actions: swap.runner, runDir: swap.dir, board: swap.board, startMeta });
          return send(res, out.status || 200, out.body);
        } catch (e) {
          if (e && e.errors && p === "/api/newswap") return send(res, e.status || 422, { ok: false, errors: e.errors });
          return send(res, e.status || 400, { error: e.message, reasons: e.reasons || undefined, errors: e.errors || undefined });
        }
      }

      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "GET and POST only" });
      if (p.startsWith("/api/") && crossSiteRead(req, SCHEME_ORIGIN)) return send(res, 403, { error: "cross-site read refused" });
      if (p.startsWith("/api/") && !tokenOk(server, req)) return send(res, 401, { error: "missing or wrong token" });

      if (PROGRAM_STATIC[p]) {
        const [file, type] = PROGRAM_STATIC[p];
        return send(res, 200, fs.readFileSync(path.join(APP_DIR, file)), type);
      }
      if (p === "/tokens.css") {
        const f = path.join(UI_DIR, "tokens.css");
        if (!fs.existsSync(f)) return send(res, 404, "/* ui/tokens.css not present */", "text/css; charset=utf-8");
        return send(res, 200, fs.readFileSync(f), "text/css; charset=utf-8");
      }
      if (p === "/api/program") {
        // L4: the new-swap form sends `?want=mainnet-fee` while its profile is mainnet: the node check then asks the Ethereum mainnet endpoints (for ten minutes). Nothing else of the query is read.
        if (url.searchParams.get("want") === "mainnet-fee" && typeof program.wantMainnetFee === "function") {
          try {
            program.wantMainnetFee();
          } catch {
            /* the ask is a convenience */
          }
        }
        return send(res, 200, programPayload(program, swapSet, solDeps));
      }
      if (p === "/api/practice") return send(res, 200, practice.get(practiceHost, practiceNow()));
      if (p === "/api/market") {
        // the market reference (display only): the cached reading, a read first when one is due; "off" when the person turned the update check off; nothing of the page or the swap is read or sent
        if (!market || !marketAllowed(program)) return send(res, 200, { state: "off", ref: null });
        return send(res, 200, await market.get());
      }
      if (orderbookRoutes && p === "/api/orderbook/snapshot") {
        const out = await orderbookRoutes.handleGet(p, url.searchParams);
        return send(res, out.status, out.body);
      }
      if (p === "/api/run") {
        const swap = swapOf(url.searchParams.get("swap"), res);
        if (!swap) return;
        return send(res, 200, await programRunPayload(program, swapSet, swap, market));
      }
      if (p === "/api/settings") {
        const cur = programsettings.loadSafe(program.dataDir);
        const hist = await payoutHistory.listView(program);
        return send(res, 200, { ok: true, settings: programsettings.view(cur.settings), problem: cur.ok ? null : cur.why, payout_history: hist.items, payout_history_state: hist.state });
      }
      if (p === "/api/sol/offers") {
        if (!solOffers) return send(res, 200, { ok: true, offers: [] });
        try {
          return send(res, 200, { ok: true, offers: solOffers.list() });
        } catch {
          return send(res, 500, { error: "The offers could not be read." });
        }
      }
      if (p.startsWith("/api/sol/")) {
        await solHandler.handleGet(req, res, p);
        return;
      }
      if (p.startsWith("/api/btc/")) {
        await btcHandler.handleGet(req, res, p);
        return;
      }
      // the demo fixtures are for the terminal console only: the program has no route for them (404)
      return send(res, 404, { error: "not found" });
    } catch (e) {
      // the text of an unexpected error may name a path or a value: only a fixed sentence leaves
      return send(res, 500, { error: "the program could not answer this request" });
    }
  };
}

/**
 * Starts the program's console server (spec I2, step 4.9). Opens NO port: the page and the API are answered through the private scheme `no1d://app`, by the
 * adapter of desktop/lib/scheme.js, which calls `handler(req, res)` with a request it has marked through `mark`. Prints nothing: no URL, no token on stdout.
 * @param {object} program the shell's program object (spec I1)
 * @param {object} [deps] tests only: { steps, now, exec, spawnDetached, boardDeps, watchOpts, timerMs (0: no timer) }
 * @returns {Promise<{scheme:"no1d", token:string, swapSet:SwapSet, handler:(req:object,res:object)=>Promise<void>, mark:(req:object)=>object, maxBody:number, stop:()=>Promise<void>}>}
 */
async function startProgramServer(program, deps = {}) {
  if (!program || typeof program !== "object" || !program.vault || typeof program.runsDir !== "string") throw new Error("startProgramServer: a program object is needed");
  const programSolDeps = createProgramSolDeps(program, deps.sol || null);
  const solAtStake = () => {
    let noidTip = null;
    let noidCheckedAtMs = null;
    try {
      const ns = typeof program.nodeStatus === "function" ? program.nodeStatus() : null;
      if (ns && ns.noid && Number.isSafeInteger(ns.noid.tip)) noidTip = ns.noid.tip;
      if (ns && ns.noid && Number.isFinite(ns.noid.checked_at)) noidCheckedAtMs = ns.noid.checked_at;
    } catch {
      noidTip = null;
      noidCheckedAtMs = null;
    }
    const opts = {
      fs: programSolDeps.fs,
      nowMs: typeof deps.now === "function" ? deps.now() : Date.now(),
      noidTip,
      noidCheckedAtMs,
    };
    if (programSolDeps.solOps && typeof programSolDeps.solOps.listSolAtStake === "function") {
      return programSolDeps.solOps.listSolAtStake(opts);
    }
    return solOps.listSolAtStake(programSolDeps.solDir, opts);
  };
  const swapSetDeps = {
    ...deps,
    extraAtStake:
      typeof deps.extraAtStake === "function"
        ? () => [...solAtStake(), ...(deps.extraAtStake() || [])]
        : solAtStake,
  };
  const handoffBox = { current: null, inFlight: false };
  const programForSwapSet = new Proxy(program, {
    get(target, prop) {
      if (prop === "openBackupFile" && handoffBox.current) {
        return async (filePath, openOpts = {}) => {
          if (handoffBox.current && handoffBox.current.filePath === filePath) {
            const cached = handoffBox.current;
            handoffBox.current = null;
            if (openOpts && typeof openOpts.validateParsed === "function") {
              try {
                await openOpts.validateParsed(cached.opened.parsed);
              } catch (e) {
                if (cached.opened && cached.opened.pendingAdopt && typeof cached.opened.pendingAdopt.discard === "function") {
                  try {
                    cached.opened.pendingAdopt.discard();
                  } catch {
                    /* ignore */
                  }
                }
                solBackup.zeroParsedBackup(cached.opened && cached.opened.parsed);
                throw e;
              }
            }
            return cached.opened;
          }
          return target.openBackupFile(filePath, openOpts);
        };
      }
      return Reflect.get(target, prop, target);
    },
  });
  const swapSet = new SwapSet({ program: programForSwapSet, deps: swapSetDeps });
  const programSolOpsInst = programSolDeps.solOps || solOps.createSolOps(programSolDeps);
  let solAutopilot = null;
  let solRpcConfigSetter = programSolDeps.setSolRpcConfig || null;
  let solRpcHintListener = programSolDeps.onSolRpcHint || null;
  if (deps.solAutopilot !== null && programSolDeps.solAutopilot !== null) {
    if (deps.solAutopilot && typeof deps.solAutopilot.status === "function") {
      solAutopilot = deps.solAutopilot;
    } else if (programSolDeps.solAutopilot && typeof programSolDeps.solAutopilot.status === "function") {
      solAutopilot = programSolDeps.solAutopilot;
    } else if (programSolDeps.solDir) {
      const apBundle = createServerSolAutopilot({
        solDeps: programSolDeps,
        solOpsInst: programSolOpsInst,
        program,
        now: deps.now,
        intervalMs: deps.solAutopilotIntervalMs,
        tickCooldownMs: deps.solAutopilotTickCooldownMs,
      });
      solAutopilot = apBundle.autopilot;
      solRpcConfigSetter = solRpcConfigSetter || apBundle.setSolRpcConfig;
      solRpcHintListener = solRpcHintListener || apBundle.onSolRpcHint;
    }
  }
  const wiredProgramSolDeps = {
    ...programSolDeps,
    solOps: programSolOpsInst,
    solAutopilot,
    setSolRpcConfig: solRpcConfigSetter,
    onSolRpcHint: solRpcHintListener,
    backupSolSwap:
      typeof programSolDeps.backupSolSwap === "function"
        ? programSolDeps.backupSolSwap
        : createBackupSolSwapFn({ program, solDeps: programSolDeps, now: deps.now }),
  };
  const token = crypto.randomBytes(24).toString("hex");
  const state = { runToken: token, stopped: false };
  const market = deps.market || marketfetch.createMarketFetcher();
  const offerPublisher = deps.offerPublisher || offerpost.relayPublisher();
  const offers = offerpost.createPoster({ publish: offerPublisher, now: deps.now ? () => Math.floor(deps.now() / 1000) : undefined });
  // Solana offers (lib/soloffer.js): a folder each under <data>/sol-offers, outside the Solana swap folder
  const solOffers = soloffer.createSolOffers({
    rootDir: path.join(program.dataDir || path.dirname(program.runsDir), "sol-offers"),
    publish: offerPublisher,
    now: deps.now ? () => Math.floor(deps.now() / 1000) : undefined,
    makeDir: typeof program.makeOwnerOnlyDir === "function" ? (d) => program.makeOwnerOnlyDir(d) : undefined,
    // the seller's Solana key (lib/sol-ops.js makeOfferKey): the program's own vault, tools and pause notice, exactly as for a swap made with a fresh address
    makeKey: ({ dir, swapId }) => (programSolDeps.solOps && typeof programSolDeps.solOps.makeOfferKey === "function" ? programSolDeps.solOps : solOps.createSolOps(programSolDeps)).makeOfferKey({ offerDir: dir, swapId }),
    listSwaps: () => (programSolDeps.solOps && typeof programSolDeps.solOps.listSolSwaps === "function" ? programSolDeps.solOps.listSolSwaps() : solOps.listSolSwaps(programSolDeps.solDir, { fs: programSolDeps.fs })).swaps,
  });
  const orderbookDir =
    deps.orderbookDataDir !== undefined
      ? deps.orderbookDataDir
      : typeof program.dataDir === "string" && program.dataDir.length > 0
        ? path.join(program.dataDir, "orderbook")
        : null;
  const primaryOrderbookDir = Array.isArray(orderbookDir) ? orderbookDir[0] : orderbookDir;
  let orderbookLock = null;
  let orderbookAudit = null;
  const releaseOrderbookLock = () => {
    if (orderbookLock) {
      const lock = orderbookLock;
      orderbookLock = null;
      lock.release();
    }
  };
  process.on("exit", releaseOrderbookLock);

  const ensureProgramOrderbookReady = () => {
    if (typeof primaryOrderbookDir !== "string" || !primaryOrderbookDir) {
      throw Object.assign(new Error("Orderbook posting directory is not configured."), { status: 409 });
    }
    let exists = false;
    try {
      const st = fs.lstatSync(primaryOrderbookDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw Object.assign(new Error("Orderbook directory must be a regular folder."), { status: 403 });
      }
      exists = true;
    } catch (e) {
      if (e && e.status) throw e;
      if (!e || e.code !== "ENOENT") {
        throw Object.assign(new Error("Orderbook directory could not be verified."), { status: 409 });
      }
    }
    if (!exists) {
      if (typeof program.makeOwnerOnlyDir === "function") {
        program.makeOwnerOnlyDir(primaryOrderbookDir);
      } else {
        fs.mkdirSync(primaryOrderbookDir, { recursive: true, mode: 0o700 });
      }
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(primaryOrderbookDir, 0o700);
        } catch {
          /* ignore */
        }
      }
      const stAfter = fs.lstatSync(primaryOrderbookDir);
      if (stAfter.isSymbolicLink() || !stAfter.isDirectory()) {
        throw Object.assign(new Error("Orderbook directory must be a regular folder."), { status: 403 });
      }
    }
    if (!orderbookLock) {
      try {
        orderbookLock = RunLock.acquire(primaryOrderbookDir, {
          role: "orderbook",
          ...(deps.now ? { now: deps.now } : {}),
        });
      } catch {
        throw Object.assign(new Error("Another console holds the orderbook lock."), { status: 409 });
      }
    } else {
      const v = orderbookLock.verify();
      if (!v || !v.ok) {
        throw Object.assign(new Error("The orderbook lock is no longer held."), { status: 409 });
      }
    }
    if (!orderbookAudit) {
      orderbookAudit = new AuditLog(primaryOrderbookDir, {
        role: "orderbook",
        ...(deps.now ? { now: deps.now } : {}),
      });
    }
  };

  const obDeps = deps.orderbookDeps && typeof deps.orderbookDeps === "object" ? deps.orderbookDeps : {};
  const programOrderbookAssertLock = (action) => {
    if (action === "orderbook-post") {
      // R2: refuse new public offers while a signed emergency pause notice is active; withdrawals (/status) remain allowed.
      const notice = newSwapNotice.read(program);
      if (notice.unsafe) {
        throw Object.assign(
          new Error(notice.why || "New swaps are paused in this version by a signed security notice."),
          { status: 409 },
        );
      }
    }
    if (typeof deps.orderbookAssertLock === "function") deps.orderbookAssertLock(action);
    if (typeof obDeps.assertLock === "function") obDeps.assertLock(action);
    ensureProgramOrderbookReady();
  };
  const programOrderbookAuditLog = (entry) => {
    if (orderbookAudit) {
      makeOrderbookAuditAdapter(orderbookAudit, "orderbook")(entry);
    }
    if (typeof deps.orderbookAuditLog === "function") deps.orderbookAuditLog(entry);
    if (typeof obDeps.auditLog === "function") obDeps.auditLog(entry);
  };

  const orderbookRoutes =
    deps.orderbookRoutes ||
    createOrderbookRoutes({
      book: deps.orderbookBook !== undefined ? deps.orderbookBook : obDeps.book,
      poster: deps.orderbookPoster !== undefined ? deps.orderbookPoster : obDeps.poster,
      publish: deps.orderbookPublisher !== undefined ? deps.orderbookPublisher : obDeps.publish,
      marketRef:
        deps.orderbookMarketRef ||
        obDeps.marketRef ||
        (market ? () => (marketAllowed(program) ? market.peek() : null) : undefined),
      makerQuotes: deps.orderbookMakerQuotes !== undefined ? deps.orderbookMakerQuotes : obDeps.makerQuotes,
      assertLock: programOrderbookAssertLock,
      auditLog: programOrderbookAuditLog,
      now: deps.now ? () => Math.floor(deps.now() / 1000) : obDeps.now,
      defaultDataDir: orderbookDir,
      allowReplaceClosed: true,
      pinnedPrograms: deps.orderbookPinnedPrograms !== undefined ? deps.orderbookPinnedPrograms : obDeps.pinnedPrograms,
      powBits: deps.orderbookPowBits !== undefined ? deps.orderbookPowBits : obDeps.powBits,
      minPowBits: deps.orderbookMinPowBits !== undefined ? deps.orderbookMinPowBits : obDeps.minPowBits,
    });
  const handler = programRequestHandler(program, swapSet, () => state, { host: practice.createHost(), now: deps.now }, market, offers, orderbookRoutes, wiredProgramSolDeps, deps.btc || null, solOffers, handoffBox);
  swapSet.scan();
  swapSet.emitStake();
  let timer = null;
  if (deps.timerMs !== 0) {
    timer = setInterval(() => {
      swapSet.tick();
      offerAutoPass(swapSet, offers);
      solOffers.autoPass();
    }, deps.timerMs || STEP_MS);
    timer.unref();
  }
  const shouldStartSolAutopilot =
    deps.solAutopilotAutoStart === true ||
    (deps.solAutopilotAutoStart !== false &&
      programSolDeps.solAutopilotAutoStart !== false &&
      deps.timerMs !== 0);
  if (solAutopilot && typeof solAutopilot.start === "function" && shouldStartSolAutopilot) {
    solAutopilot.start();
  }
  let stopped = null;
  const stop = () => {
    if (!stopped) {
      state.stopped = true;
      stopped = (async () => {
        if (timer) clearInterval(timer);
        if (solAutopilot && typeof solAutopilot.stop === "function") solAutopilot.stop();
        process.removeListener("exit", releaseOrderbookLock);
        releaseOrderbookLock();
        await swapSet.stopAll();
      })();
    }
    return stopped;
  };
  const mark = (req) => {
    Object.defineProperty(req, FROM_ADAPTER, { value: true, enumerable: false, configurable: false, writable: false });
    return req;
  };
  return { scheme: SCHEME_NAME, token, swapSet, solAutopilot, handler, mark, maxBody: Math.max(...Object.values(PROGRAM_BODY_MAX)), stop };
}

module.exports = { bobCanLock, withFeeAges, programNodeStatus, programPayload, createServer, parseArgs, collectSwap, collectAll, readStatusFile, LiveSources, MockSources, hostOk, originOk, runnerConfig, startProgramServer, pagePathRewriter, schemeHostOk, schemeOriginOk, SCHEME_ORIGIN, CSP_SCHEME };

if (require.main === module) main();
