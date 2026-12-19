"use strict";
/**
 * Zero-dependency VM DOM regression suite exercising the REAL `ui/app/btc-panel.js`,
 * `ui/app/sol-panel.js`, and `ui/app/lib/qr.js` against P0-1, P0-2 (`Claude 03:C-2`,
 * `03:M-2`, `03:M-7`, `AG B-H1`), `AG B-M1`, and `AG B-M3`.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const APP = path.resolve(__dirname, "..");
const qr = require(path.join(APP, "lib", "qr.js"));
const btcOps = require(path.join(APP, "lib", "btc-ops.js"));
const solOps = require(path.join(APP, "lib", "sol-ops.js"));

const ALICE_NOID = "o1lqvrmvsyl7mkt3cptkz3c965ujt5ce6mjawxwwxe7mgn36mjzt8sn69xw2";
const BOB_NOID = "o125qayvgtmvqnlhqmqwe08dza3acaax5mct3u5h4uen3qtrds3jfset7wlk";
const CONTRACT_ROOT = "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg";
const SIGNET_P2WSH = "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7";
const ALICE_SOL = "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU";
const BOB_SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

function makeMiniDom() {
  const byId = new Map();
  class Node {
    constructor(tag, ns = null) {
      this.tag = String(tag || "").toLowerCase();
      this.tagName = this.tag.toUpperCase();
      this.ns = ns;
      this.attrs = Object.create(null);
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this._text = "";
      this.classList = {
        _set: new Set(),
        add: (...cls) => cls.forEach((c) => this.classList._set.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classList._set.delete(c)),
        contains: (c) => this.classList._set.has(c),
        toggle: (c, force) => {
          const on = force !== undefined ? Boolean(force) : !this.classList._set.has(c);
          if (on) this.classList._set.add(c);
          else this.classList._set.delete(c);
          return on;
        },
      };
    }
    get id() {
      return this.attrs.id || "";
    }
    set id(v) {
      if (this.attrs.id) byId.delete(this.attrs.id);
      this.attrs.id = String(v);
      if (v) byId.set(String(v), this);
    }
    get className() {
      return this.attrs.class || "";
    }
    set className(v) {
      this.attrs.class = String(v);
      this.classList._set = new Set(String(v).split(/\s+/).filter(Boolean));
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this._text + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
    }
    set textContent(v) {
      this.children.forEach((c) => {
        if (c && typeof c === "object") detachSubtree(c);
      });
      this.children = [];
      this._text = String(v ?? "");
    }
    setAttribute(k, v) {
      if (k === "id") {
        this.id = v;
        return;
      }
      if (k === "class") {
        this.className = v;
        return;
      }
      if (k === "open") {
        this.open = v !== null && v !== false;
      }
      if (k === "hidden") {
        this.hidden = v !== null && v !== false;
      }
      if (k === "disabled") {
        this.disabled = v !== null && v !== false;
      }
      this.attrs[k] = String(v);
    }
    removeAttribute(k) {
      if (k === "id" && this.attrs.id) byId.delete(this.attrs.id);
      if (k === "open") this.open = false;
      if (k === "hidden") this.hidden = false;
      if (k === "disabled") this.disabled = false;
      delete this.attrs[k];
    }
    appendChild(child) {
      if (child && typeof child === "object") {
        child.parentNode = this;
        registerSubtree(child);
      }
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    replaceChildren(...nodes) {
      this.children.forEach((c) => {
        if (c && typeof c === "object") detachSubtree(c);
      });
      this.children = [];
      this._text = "";
      for (const n of nodes) this.appendChild(n);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        if (!n || typeof n !== "object") return;
        for (const c of n.children || []) {
          if (c && typeof c === "object") {
            if (sel.startsWith(".") && c.classList.contains(sel.slice(1))) out.push(c);
            else if (sel.startsWith("#") && c.id === sel.slice(1)) out.push(c);
            else if (c.tag === sel.toLowerCase()) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    focus() {}
  }

  function registerSubtree(node) {
    if (!node || typeof node !== "object") return;
    if (node.attrs && node.attrs.id) byId.set(node.attrs.id, node);
    for (const c of node.children || []) registerSubtree(c);
  }
  function detachSubtree(node) {
    if (!node || typeof node !== "object") return;
    if (node.attrs && node.attrs.id && byId.get(node.attrs.id) === node) {
      byId.delete(node.attrs.id);
    }
    for (const c of node.children || []) detachSubtree(c);
  }

  const body = new Node("body");
  const document = {
    body,
    readyState: "complete",
    createElement: (tag) => new Node(tag),
    createElementNS: (ns, tag) => new Node(tag, ns),
    createTextNode: (t) => String(t ?? ""),
    getElementById: (id) => byId.get(String(id)) || null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: () => {},
  };
  return { document, byId };
}

function loadPanel(fileRel, routes) {
  const { document, byId } = makeMiniDom();
  const isBtc = fileRel.includes("btc");
  const root = document.createElement("div");
  root.id = isBtc ? "btc-root" : "sol-root";
  document.body.appendChild(root);

  const storage = new Map();
  const sandbox = {
    console,
    document,
    NoidRelease: { BTC_UI_ENABLED: true, BTC_START_ON_MAINNET: false, TEST_NETWORKS_HIDDEN: false },
    No1dHelpers: {
      toast: () => {},
      el: (tag, attrs, ...kids) => {
        const el = document.createElement(tag);
        if (attrs && typeof attrs === "object") {
          for (const [k, v] of Object.entries(attrs)) {
            if (v === null || v === undefined || v === false) continue;
            if (k === "text") el.textContent = v;
            else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
            else el.setAttribute(k, v === true ? "" : v);
          }
        }
        for (const k of kids) {
          if (k === null || k === undefined || k === false) continue;
          el.appendChild(typeof k === "string" ? document.createTextNode(k) : k);
        }
        return el;
      },
    },
    location: { hash: "#token=test-tok", href: "http://127.0.0.1:43123/#token=test-tok" },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    fetch: async (url, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      const key = `${method} ${url}`;
      const handler = routes[key];
      if (!handler) {
        return {
          ok: false,
          status: 404,
          text: async () => JSON.stringify({ ok: false, error: `Unmocked route ${key}` }),
          json: async () => ({ ok: false, error: `Unmocked route ${key}` }),
        };
      }
      const res = handler(url, init.body ? JSON.parse(init.body) : undefined);
      const bodyStr = JSON.stringify(res.body);
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        text: async () => bodyStr,
        json: async () => res.body,
      };
    },
    setTimeout,
    clearTimeout,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const qrSrc = fs.readFileSync(path.join(APP, "lib", "qr.js"), "utf8");
  const src = fs.readFileSync(path.join(APP, fileRel), "utf8");
  vm.createContext(sandbox);
  vm.runInContext(qrSrc, sandbox, { filename: "lib/qr.js" });
  vm.runInContext(src, sandbox, { filename: fileRel });
  const api = isBtc ? sandbox.NoidBtcPanel : sandbox.No1dSol;
  if (api && typeof api.init === "function") {
    api.init({ token: () => "test-tok", toast: () => {} });
  }
  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };
  return { sandbox, document, byId, flush };
}

test("[P0-2] btc-panel.js hides P2WSH address, Copy, and QR until fresh lock_btc verdict with no intent/funding tx, and gates NOID root QR to alice && created && !isTerminal", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const freshVerdict = {
    action: "lock_btc",
    reason: null,
    blockers: [],
    noidTip: 300050,
    btcTip: 850000,
    checkedAt: nowSec,
    ageSecs: 0,
    fresh: true,
  };
  const baseSwap = (id, overrides = {}) => ({
    id,
    file: `${id}.btc.json`,
    version: 1,
    chain: "btc",
    role: "bob",
    phase: "noid_funded",
    isTerminal: false,
    profile: "btc-signet",
    network: "signet",
    sats: "100000",
    btcAmount: "0.001",
    amountMicronoid: "10000000",
    noidAmount: "10",
    maxFeeNoid: "0.01",
    locktime: 330018,
    p2wshAddress: SIGNET_P2WSH,
    contractRoot: CONTRACT_ROOT,
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    equivStatus: { validForProfile: true, verified: true, imageIdMatchesPinned: true },
    equivVerified: true,
    noidFundedFinal: true,
    pendingIntent: null,
    observedFundingTxid: null,
    observedOutpoint: null,
    lastVerdict: null,
    lockVerdict: { ok: false, code: "VERDICT_MISSING", reason: "Safety verdict missing", blockers: [] },
    fundNoid: { contractRoot: CONTRACT_ROOT, amountMicronoid: "10000000", amountNoid: "10", maxFeeNoid: "0.01" },
    nextAction: { kind: "wait", label: "Refresh status before locking", detail: "Safety verdict missing" },
    expectedConfirms: { lock: "SEND LOCK 0.001 BTC ON SIGNET" },
    history: [],
    ...overrides,
  });

  const swaps = [
    baseSwap("alice-created", { role: "alice", phase: "created", nextAction: { kind: "fund_noid", label: "Fund 10 NOID", detail: "" } }),
    baseSwap("alice-funded", { role: "alice", phase: "noid_funded" }),
    baseSwap("alice-done", { role: "alice", phase: "settled", isTerminal: true }),
    baseSwap("bob-prefinal", { noidFundedFinal: false }),
    baseSwap("bob-unsafe", {
      lastVerdict: {
        action: "wait",
        reason: "BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 18",
        blockers: ["BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 18"],
        noidTip: 300050,
        btcTip: 249990,
        checkedAt: nowSec,
        ageSecs: 0,
        fresh: true,
      },
      lockVerdict: {
        ok: false,
        code: "VERDICT_BLOCKED",
        reason: "Refusing BTC lock: BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 18",
        blockers: ["BTC locktime span 4000 exceeds profile maximum t_b_offset_blocks 18"],
      },
    }),
    baseSwap("bob-intent", {
      lastVerdict: freshVerdict,
      lockVerdict: { ok: true, code: "OK", reason: null, blockers: [] },
      pendingIntent: { kind: "lock_btc", createdAt: nowSec, note: "txid:" + "aa".repeat(32) },
    }),
    baseSwap("bob-funded-tx", {
      lastVerdict: freshVerdict,
      lockVerdict: { ok: true, code: "OK", reason: null, blockers: [] },
      observedFundingTxid: "bb".repeat(32),
      observedOutpoint: `${"bb".repeat(32)}:0`,
    }),
    baseSwap("bob-client-stale", {
      lastVerdict: { ...freshVerdict, checkedAt: nowSec - 185 },
      lockVerdict: { ok: true, code: "OK", reason: null, blockers: [] }, // even if server snapshot was ok when fetched 3+ min ago!
    }),
    baseSwap("bob-ready", {
      lastVerdict: freshVerdict,
      lockVerdict: { ok: true, code: "OK", reason: null, blockers: [] },
      nextAction: { kind: "lock", label: "Lock 0.001 BTC", detail: "Ready" },
    }),
  ];
  const bySwapId = Object.fromEntries(swaps.map((s) => [s.id, s]));

  const routes = {
    "GET /api/btc/state": () => ({
      status: 200,
      body: { ok: true, btcDirConfigured: true, btcDirExists: true, mainnetEnabled: true, swaps, count: swaps.length, keys: [] },
    }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: {} } }),
    "GET /api/program": () => ({ status: 200, body: { ok: true, swaps: [] } }),
  };
  for (const s of swaps) {
    routes[`GET /api/btc/swaps/${s.id}`] = () => ({ status: 200, body: { ok: true, swap: bySwapId[s.id] } });
  }

  const { sandbox, document, flush } = loadPanel("btc-panel.js", routes);
  const el = (id) => document.getElementById(id);
  await sandbox.NoidBtcPanel.open();
  await flush();

  // Alice created -> NOID root QR renders & expands; P2WSH QR NEVER renders
  await sandbox.NoidBtcPanel.openSwap("alice-created");
  await flush();
  assert.ok(el("btc-qr-noid-root"), "alice && created && !isTerminal renders NOID root QR");
  assert.equal(el("btc-qr-p2wsh"), null);

  // Alice post-funded & terminal -> NOID root QR hidden
  for (const id of ["alice-funded", "alice-done"]) {
    await sandbox.NoidBtcPanel.openSwap(id);
    await flush();
    assert.equal(el("btc-qr-noid-root"), null, `${id}: NOID root QR must be hidden`);
  }

  // Bob pre-finality, Bob-unsafe & client-side aged (>180s) verdict -> P2WSH address, Copy, QR ALL hidden!
  for (const id of ["bob-prefinal", "bob-unsafe", "bob-client-stale"]) {
    await sandbox.NoidBtcPanel.openSwap(id);
    await flush();
    assert.equal(el("btc-p2wsh-addr"), null, `${id}: P2WSH address hidden`);
    assert.equal(el("btc-copy-p2wsh-btn"), null, `${id}: Copy button hidden`);
    assert.equal(el("btc-qr-p2wsh"), null, `${id}: P2WSH QR hidden`);
    assert.equal(el("btc-qr-noid-root"), null, `${id}: NOID root QR hidden for Bob`);
    assert.ok(el("btc-p2wsh-wait-note"));
    if (id === "bob-unsafe") {
      assert.match(el("btc-p2wsh-wait-note").textContent, /exceeds profile maximum/i);
    }
  }

  // Bob with lock_btc intent OR observed funding tx -> P2WSH address/Copy/QR hidden + "do not pay again"
  for (const id of ["bob-intent", "bob-funded-tx"]) {
    await sandbox.NoidBtcPanel.openSwap(id);
    await flush();
    assert.equal(el("btc-p2wsh-addr"), null, `${id}: P2WSH address hidden after lock sent`);
    assert.equal(el("btc-qr-p2wsh"), null, `${id}: P2WSH QR hidden after lock sent`);
    assert.match(el("btc-p2wsh-sent-note").textContent, /do not pay again/i);
  }

  // Bob with fresh lock_btc verdict & no intent/funding tx -> P2WSH address, Copy, and real SVG QR render!
  await sandbox.NoidBtcPanel.openSwap("bob-ready");
  await flush();
  assert.equal(el("btc-p2wsh-addr").textContent, SIGNET_P2WSH);
  assert.ok(el("btc-copy-p2wsh-btn"));
  const p2wshQr = el("btc-qr-p2wsh");
  assert.ok(p2wshQr && p2wshQr.open === true);
  assert.equal(p2wshQr.querySelectorAll("svg").length, 1);
  assert.equal(el("btc-qr-noid-root"), null, "Bob must never see NOID root QR");
});

test("[AG B-M3 & P0-1] sol-panel.js hides Solana QRs on terminal/missing-key/Bob-post-lock, gates NOID QRs to alice && created && !isTerminal, and shows UTC refund date", async () => {
  const baseSol = (id, overrides = {}) => ({
    id,
    file: `${id}.sol.json`,
    version: 1,
    chain: "solana",
    role: "bob",
    phase: "noid_funded",
    isTerminal: false,
    profile: "sol-devnet",
    cluster: "devnet",
    network: "devnet",
    asset: "sol",
    symbol: "SOL",
    decimals: 9,
    isNative: true,
    mint: "11111111111111111111111111111111",
    programId: solOps.DEVNET_SUGGESTED_PROGRAM_ID,
    aliceReceiver: ALICE_SOL,
    bobSender: BOB_SOL,
    timelock: 1_800_003_600,
    solAmountUnits: "100000000",
    solAmount: "0.1",
    amountMicronoid: "10000000",
    noidAmount: "10",
    maxFeeMicronoid: "50000",
    maxFeeNoid: "0.05",
    contractRoot: CONTRACT_ROOT,
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    deadlineHeight: 300150,
    lockByHeight: 300051,
    hasSolKey: true,
    solKeyPubkey: BOB_SOL,
    hasNoidWallet: false,
    noidWalletAddress: null,
    noidFundedFinal: true,
    clientRSelftestPassed: true,
    mainnetBlocked: false,
    fundNoid: { contractRoot: CONTRACT_ROOT, amountMicronoid: "10000000", amountNoid: "10", maxFeeNoid: "0.05" },
    nextAction: { kind: "wait", label: "Waiting", detail: "" },
    expectedConfirms: { lock: "SEND LOCK 0.1 SOL ON DEVNET" },
    ...overrides,
  });

  const swaps = [
    baseSol("sol-alice-created", { role: "alice", phase: "created", solKeyPubkey: ALICE_SOL }),
    baseSol("sol-alice-wallet-created", {
      role: "alice",
      phase: "created",
      solKeyPubkey: ALICE_SOL,
      hasNoidWallet: true,
      noidWalletAddress: ALICE_NOID,
    }),
    baseSol("sol-alice-funded", { role: "alice", phase: "noid_funded", solKeyPubkey: ALICE_SOL }),
    baseSol("sol-alice-terminal", { role: "alice", phase: "settled", isTerminal: true, solKeyPubkey: ALICE_SOL }),
    baseSol("sol-bob-prelock", { role: "bob", phase: "noid_funded", hasSolKey: true }),
    baseSol("sol-bob-nokey", { role: "bob", phase: "noid_funded", hasSolKey: false, solKeyPubkey: null }),
    baseSol("sol-bob-locked", { role: "bob", phase: "sol_locked", hasSolKey: true }),
    baseSol("sol-bob-terminal", { role: "bob", phase: "settled", isTerminal: true, hasSolKey: true }),
  ];
  const bySwapId = Object.fromEntries(swaps.map((s) => [s.id, s]));

  const routes = {
    "GET /api/sol/state": () => ({
      status: 200,
      body: { ok: true, solDirConfigured: true, solDirExists: true, swaps, count: swaps.length, programMode: false },
    }),
    "GET /api/settings": () => ({ status: 200, body: { ok: true, settings: {} } }),
    "GET /api/program": () => ({ status: 200, body: { ok: true, swaps: [] } }),
  };
  for (const s of swaps) {
    routes[`GET /api/sol/swaps/${s.id}`] = () => ({ status: 200, body: { ok: true, swap: bySwapId[s.id] } });
  }

  const { sandbox, document, flush } = loadPanel("sol-panel.js", routes);
  const el = (id) => document.getElementById(id);
  await sandbox.No1dSol.open();
  await flush();

  // Alice created -> NOID root QR renders; Solana receiving QR renders (non-terminal, hasSolKey)
  await sandbox.No1dSol.openSwap("sol-alice-created");
  await flush();
  assert.ok(el("sol-qr-noid-root"), "alice && created && !isTerminal renders NOID root QR");
  assert.ok(el("sol-qr-sol-address"), "active Alice with key renders Solana address QR");
  // Check UTC refund date formatting & NOID deadline shown in panel
  assert.match(document.body.textContent, /2027-01-15 09:00:00 UTC \(1800003600\)/);
  assert.match(document.body.textContent, /NOID deadline height/);

  // Alice with managed NOID wallet in created -> NOID wallet QR renders
  await sandbox.No1dSol.openSwap("sol-alice-wallet-created");
  await flush();
  assert.ok(el("sol-qr-noid-wallet"), "alice && created && !isTerminal renders NOID wallet QR");

  // Alice post-funded & terminal -> NOID root QR hidden; terminal also hides Solana address QR!
  await sandbox.No1dSol.openSwap("sol-alice-funded");
  await flush();
  assert.equal(el("sol-qr-noid-root"), null, "post-funded Alice must NOT render NOID root QR");

  await sandbox.No1dSol.openSwap("sol-alice-terminal");
  await flush();
  assert.equal(el("sol-qr-noid-root"), null, "terminal Alice must NOT render NOID root QR");
  assert.equal(el("sol-qr-sol-address"), null, "terminal Alice must NOT render Solana address QR");

  // Bob pre-lock with key -> Solana deposit QR renders; NOID root QR hidden
  await sandbox.No1dSol.openSwap("sol-bob-prelock");
  await flush();
  assert.ok(el("sol-qr-sol-address"), "active Bob pre-lock with key renders Solana deposit QR");
  assert.equal(el("sol-qr-noid-root"), null, "Bob must NEVER render NOID root QR");

  // Bob missing key, Bob post-lock (sol_locked), and Bob terminal -> Solana deposit QR hidden!
  for (const id of ["sol-bob-nokey", "sol-bob-locked", "sol-bob-terminal"]) {
    await sandbox.No1dSol.openSwap(id);
    await flush();
    assert.equal(el("sol-qr-sol-address"), null, `${id}: Solana deposit QR must be hidden`);
    assert.equal(el("sol-qr-noid-root"), null, `${id}: NOID root QR must be hidden`);
  }
});
