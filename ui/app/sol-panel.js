/* noid-swap Solana HTLC atomic swap panel (window.NoidSolPanel / window.No1dSol).
 * Renders exclusively inside #sol-root via DOM APIs (createElement + textContent + addEventListener).
 * Strictly CSP-compliant: zero HTML strings, zero inline styling or handlers, zero secret persistence.
 */
(() => {
  "use strict";

  const DEFAULT_DEVNET_PROGRAM_ID = "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU";
  const DEFAULT_PROFILES = ["sol-devnet", "sol-rehearsal", "sol-mainnet"];
  const DEFAULT_ASSETS = ["sol", "usdc", "usdt"];
  const REMOTE_NOID_STATEMENT =
    "I understand that this swap reads the Parano1d chain through two public nodes, not my own. Both see my IP address and my swap's queries, and if the two work together they can lie about the chain. A local Parano1d node is safer.";
  const HTLC_ACTIONS = [
    { id: "lock", label: "Lock SOL/SPL", expectedKey: "lock" },
    { id: "claim", label: "Claim SOL/SPL", expectedKey: "claim" },
    { id: "refund", label: "Refund SOL/SPL", expectedKey: "refund" },
    { id: "refund_close", label: "Refund + Close", expectedKey: "refund_close" },
    { id: "close", label: "Close Escrow", expectedKey: "close" },
    { id: "claim_noid", label: "Claim NOID (external wallet)", expectedKey: "claim_noid" },
  ];
  const MANAGED_NOID_ACTIONS = [
    { id: "fund_noid", label: "Fund NOID contract", expectedKey: "fund_noid" },
    { id: "refund_noid", label: "Refund NOID", expectedKey: "refund_noid" },
    { id: "sweep_noid", label: "Sweep leftover NOID to payout", expectedKey: "sweep_noid" },
  ];
  function isNoidAction(actionId) {
    return actionId === "claim_noid" || actionId === "fund_noid" || actionId === "refund_noid" || actionId === "sweep_noid";
  }
  function actionsForSwap(swap) {
    if (swap && swap.hasNoidWallet === true) {
      const base = swap.role === "alice" ? HTLC_ACTIONS.filter((a) => a.id !== "claim_noid") : HTLC_ACTIONS;
      return [MANAGED_NOID_ACTIONS[0], ...base, MANAGED_NOID_ACTIONS[1], MANAGED_NOID_ACTIONS[2]];
    }
    return HTLC_ACTIONS;
  }
  const STEPPER_STEPS = [
    { key: "setup", num: 1, label: "Setup & Verify" },
    { key: "fund", num: 2, label: "Fund & Lock" },
    { key: "reveal", num: 3, label: "Finalize & Reveal" },
    { key: "claim", num: 4, label: "Claim & Sweep" },
  ];

  let H = {};
  let rootEl = null;

  const release = () => (typeof window !== "undefined" && window.NoidRelease) || (typeof globalThis !== "undefined" && globalThis.NoidRelease) || {};
  const usdtOffered = () => release().SOL_USDT_UI_ENABLED === true;
  const startOnMainnet = () => release().SOL_START_ON_MAINNET === true;
  /** The release hides the test networks (release-scope.js TEST_NETWORKS_HIDDEN): only mainnet is offered, plus the network a page is already on, so a build without an approved mainnet program is not stranded. A page without the flag offers all. */
  const testNetworksHidden = () => release().TEST_NETWORKS_HIDDEN === true && !(typeof window !== "undefined" && window.NoidShowTestNetworks === true);
  const profilesShown = () => (testNetworksHidden() ? DEFAULT_PROFILES.filter((p) => p === "sol-mainnet" || p === ui.config.profile) : DEFAULT_PROFILES);

  const ui = {
    open: false,
    activeTab: "swaps", // "swaps" | "new" | "offers" | "settings"
    loading: false,
    busy: false,
    loadedOnce: false,
    capabilities: null,
    swaps: [],
    selectedSwapId: null,
    selectedSwap: null,
    reviewKey: "",
    detailsOpen: false,
    advTimingOpen: false,
    inviteEncodeOpen: false,
    sweepOpen: {},
    qrOpen: {},
    notice: null, // { kind: "ok"|"warn"|"danger", text: string }
    log: { kind: "", text: "Ready. Open a Solana swap or paste an invite code." },
    config: {
      profile: "sol-devnet",
      asset: "sol",
      programId: DEFAULT_DEVNET_PROGRAM_ID,
      rpc: "",
      rpc2: "",
      noidRpc: "",
      noidRpc2: "",
      noidMode: "local",
      noidRpc2IsRemote: false,
      solRpc2IsRemote: false,
      allowSingleRpc: true,
      allowPlainHttp: false,
    },
    v3Input: "",
    v3Box: {
      code: "",
      summary: "",
      freezeWarning: null,
      mainnetBlocked: false,
    },
    encodeForm: {
      bobNoid: "",
      bobSol: "",
      noidAmount: "",
      solAmount: "",
      mint: "",
    },
    createForm: {
      id: "",
      role: "alice",
      noidAmount: "",
      solAmount: "",
      aliceNoid: "",
      bobNoid: "",
      aliceReceiver: "",
      bobSender: "",
      hCreate: "",
      timelock: "",
      bundleText: "",
      generateSolPubkey: true,
      generateNoidWallet: true,
      noidPayout: "",
    },
    noidPayoutPrefilled: false,
    opForm: {
      action: "lock",
      timelock: "",
      priorityFee: "",
      maxPriorityFee: "",
      typedConfirm: "",
      tickLockId: "",
    },
    sweepForm: {
      swapId: "",
      asset: "sol",
      to: "",
      typedConfirm: "",
      dryRun: null,
    },
    balanceBox: {
      swapId: "",
      address: "",
      asset: "",
      balance: null,
    },
    bundleExport: {
      swapId: "",
      filename: "",
      text: "",
    },
    depositPlan: {
      swapId: "",
      loading: false,
      plan: null,
      error: "",
    },
    noidBalance: {
      swapId: "",
      loading: false,
      data: null,
      error: "",
    },
    autopilot: {
      swapId: "",
      loading: false,
      data: null,
      error: "",
    },
    autopilotReqSeq: 0,
    autopilotForm: {
      swapId: "",
      open: false,
      statements: {},
      typedAmount: "",
      autoSweep: false,
      sweepTo: "",
    },
    backupBox: {
      swapId: "",
      kind: "",
      text: "",
    },
  };

  const NEXT_KIND_TO_ACTION = {
    lock: "lock",
    lock_sol: "lock",
    claim: "claim",
    reveal_sol: "claim",
    refund: "refund",
    refund_sol: "refund",
    refund_close: "refund_close",
    close: "close",
    close_sol: "close",
    claim_noid: "claim_noid",
    refund_noid: "claim_noid",
    fund_noid: "fund_noid",
    sweep_noid: "sweep_noid",
  };

  function resolveStageActionKind(swap) {
    const kind =
      swap && swap.nextAction && typeof swap.nextAction.kind === "string"
        ? swap.nextAction.kind.trim().toLowerCase()
        : "";
    if (swap && swap.hasNoidWallet === true) {
      if (kind === "fund_noid" || kind === "refund_noid" || kind === "sweep_noid") return kind;
      const p = String(swap.phase || "").toLowerCase();
      if (swap.role === "alice" && (p === "created" || p === "init" || p === "ready")) {
        return "fund_noid";
      }
    }
    return NEXT_KIND_TO_ACTION[kind] || null;
  }

  function syncActionFromNext(swap) {
    const allowed = actionsForSwap(swap);
    const mapped = resolveStageActionKind(swap);
    if (mapped && allowed.some((a) => a.id === mapped)) {
      ui.opForm.action = mapped;
      ui.opForm.typedConfirm = "";
      return;
    }
    if (!allowed.some((a) => a.id === ui.opForm.action)) {
      ui.opForm.action = allowed[0].id;
      ui.opForm.typedConfirm = "";
    }
  }

  function formatCheckLineHex(raw) {
    if (typeof raw !== "string") return "";
    const clean = raw.replace(/\s+/g, "").toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(clean)) return "";
    return clean.match(/.{4}/g).join(" ");
  }

  function formatLamportsSol(raw) {
    const s = String(raw ?? "0").trim();
    if (!/^\d+$/.test(s)) return s;
    const v = BigInt(s);
    const whole = v / 1_000_000_000n;
    const frac = (v % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
    const sol = frac ? `${whole}.${frac}` : `${whole}`;
    return `${sol} SOL (${s} lamports)`;
  }

  const SOL_DATA_FOLDER_SAY = "Windows: %LOCALAPPDATA%\\No1d Swap. Mac: Library/Application Support/No1d Swap in your home folder.";
  const SOL_KEY_BACKUP_SAY =
    "Save an encrypted Solana backup (.no1dbackup) right from the swap screen once created. Solana swap keys are NOT included in your backup file (.no1dbackup) for EVM swaps and are needed for offline recovery.";

  function byId(id) {
    return typeof document !== "undefined" ? document.getElementById(id) : null;
  }

  function makeEl(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else if (k === "checked") node.checked = true;
      else if (k === "disabled") {
        node.disabled = true;
        node.setAttribute("disabled", "");
      } else if (k === "hidden") {
        node.hidden = true;
        node.setAttribute("hidden", "");
      } else if (k === "selected") {
        node.selected = true;
        node.setAttribute("selected", "");
      } else if (k === "readOnly" || k === "readonly") {
        node.readOnly = true;
        node.setAttribute("readonly", "");
      } else {
        node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.appendChild(typeof kid === "string" || typeof kid === "number" ? document.createTextNode(String(kid)) : kid);
    }
    return node;
  }

  function setHidden(node, hidden) {
    if (!node) return;
    node.hidden = !!hidden;
    if (hidden) node.setAttribute("hidden", "");
    else node.removeAttribute("hidden");
  }

  function getToken() {
    if (typeof H.getToken === "function") return H.getToken() || null;
    if (H.state && typeof H.state.token === "string" && H.state.token) return H.state.token;
    return null;
  }

  async function apiJson(method, url, body) {
    const token = getToken();
    const headers = {};
    if (token) headers["x-swap-token"] = token;
    const init = {
      method,
      cache: "no-store",
      headers,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const resp = await fetch(url, init);
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = { ok: false, error: `HTTP ${resp.status}` };
    }
    if (!resp.ok || (data && data.ok === false)) {
      const err = new Error((data && data.error) || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.code = data && data.code ? data.code : null;
      err.data = data;
      throw err;
    }
    return data;
  }

  function isMainnetBlocked(forceMainnet) {
    if (!forceMainnet && ui.config.profile !== "sol-mainnet") return false;
    if (!ui.capabilities) return true;
    return ui.capabilities.mainnetBlocked !== false;
  }

  function isSwapMainnetBlocked(swap) {
    if (!swap) return false;
    const isMainnet =
      swap.profile === "sol-mainnet" ||
      swap.network === "mainnet" ||
      swap.cluster === "mainnet-beta" ||
      swap.cluster === "mainnet";
    if (!isMainnet) return false;
    if (!ui.capabilities) return true;
    return ui.capabilities.mainnetBlocked !== false;
  }

  function activeFreezeWarning() {
    if (ui.config.asset === "usdc" || ui.config.asset === "usdt") {
      const assets = ui.capabilities && Array.isArray(ui.capabilities.assets) ? ui.capabilities.assets : [];
      const found = assets.find((a) => a && a.asset === ui.config.asset);
      if (found && found.freezeWarning) return found.freezeWarning;
      if (ui.config.asset === "usdc") {
        return "USDC has centralized Circle freeze/clawback authority on Solana. Native SOL has zero issuer-freeze risk.";
      }
      return "USDT has centralized Tether freeze/clawback authority on Solana. Native SOL has zero issuer-freeze risk.";
    }
    if (ui.v3Box.freezeWarning) return ui.v3Box.freezeWarning;
    if (ui.selectedSwap && ui.selectedSwap.freezeWarning) return ui.selectedSwap.freezeWarning;
    return null;
  }

  function formatSummary(obj) {
    try {
      return JSON.stringify(obj, null, 2);
    } catch {
      return String(obj);
    }
  }

  function setNotice(kind, text) {
    ui.notice = text ? { kind, text: String(text) } : null;
  }

  function setLog(kind, payload) {
    const text = typeof payload === "string" ? payload : formatSummary(payload);
    ui.log = { kind: kind || "", text };
  }

  function syncToggleButtons() {
    for (const id of ["sol-toggle", "pg-sol-toggle"]) {
      const btn = byId(id);
      if (btn) btn.setAttribute("aria-expanded", ui.open ? "true" : "false");
    }
  }

  function mainnetDefaultRpcs() {
    const p = ui.capabilities && ui.capabilities.profiles && ui.capabilities.profiles["sol-mainnet"];
    return p && Array.isArray(p.defaultRpcs) ? p.defaultRpcs : [];
  }

  /** The release's two mainnet endpoints, filled in only where the person has typed nothing. */
  function fillMainnetDefaults() {
    const d = mainnetDefaultRpcs();
    if (!ui.config.rpc && d[0]) ui.config.rpc = d[0];
    if (!ui.config.rpc2 && d[1]) ui.config.rpc2 = d[1];
  }

  /** Once per page: a release that starts on mainnet opens the panel on it, when the program is pinned and the build allows it. */
  function applyReleaseDefaults() {
    if (ui.releaseDefaultsApplied || !ui.capabilities) return;
    const main = ui.capabilities.profiles && ui.capabilities.profiles["sol-mainnet"];
    if (!startOnMainnet() || !main || !main.pinnedProgram || main.mainnetBlocked) return;
    ui.releaseDefaultsApplied = true;
    if (ui.config.profile === "sol-devnet") applyProfileChange("sol-mainnet");
  }

  function applyProfileChange(nextProfile) {
    const prev = ui.config.profile;
    ui.config.profile = nextProfile;
    if (prev === "sol-mainnet" && nextProfile !== "sol-mainnet") {
      // the default endpoints are mainnet ones: leaving mainnet takes them back (an address the person typed stays)
      const d = mainnetDefaultRpcs();
      if (d.includes(ui.config.rpc)) ui.config.rpc = "";
      if (d.includes(ui.config.rpc2)) ui.config.rpc2 = "";
    }
    if (nextProfile === "sol-devnet") {
      if (!ui.config.programId || prev !== "sol-devnet") {
        ui.config.programId = (ui.capabilities && ui.capabilities.devnetSuggestedProgramId) || DEFAULT_DEVNET_PROGRAM_ID;
      }
    } else if (nextProfile === "sol-mainnet") {
      const mainPin = ui.capabilities && ui.capabilities.profiles && ui.capabilities.profiles["sol-mainnet"] && ui.capabilities.profiles["sol-mainnet"].pinnedProgram;
      ui.config.programId = mainPin || "";
      ui.config.allowSingleRpc = false;
      ui.config.allowPlainHttp = false;
      fillMainnetDefaults();
    } else if (prev === "sol-devnet" && ui.config.programId === DEFAULT_DEVNET_PROGRAM_ID) {
      ui.config.programId = "";
    }
    if (nextProfile !== "sol-mainnet" && ui.config.asset === "usdt") {
      ui.config.asset = "sol";
    }
  }

  function applyAssetChange(nextAsset) {
    if (nextAsset === "usdt" && ui.config.profile !== "sol-mainnet") {
      ui.config.asset = "sol";
      setNotice("warn", "USDT is only supported on sol-mainnet.");
      return;
    }
    ui.config.asset = nextAsset;
  }

  async function copyString(text, label) {
    if (!text) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(String(text));
      }
      if (typeof H.toast === "function") H.toast(`${label || "Value"} copied`);
      setNotice("ok", `${label || "Value"} copied.`);
    } catch {
      setNotice("warn", `Clipboard write unavailable for ${label || "value"}. Select and copy manually.`);
    }
    render();
  }

  function fillFromInvitePayload(payload) {
    if (!payload || typeof payload !== "object") return;
    const f = payload.fields || payload.invite || {};
    const profile = payload.profile || f.profile || (payload.network === "localnet" ? "sol-rehearsal" : payload.network === "mainnet" ? "sol-mainnet" : "sol-devnet");
    applyProfileChange(profile);

    const rawAsset = String(payload.asset || f.asset || "SOL").toLowerCase();
    applyAssetChange(DEFAULT_ASSETS.includes(rawAsset) ? rawAsset : "sol");

    const prog = f.program || f.program_id || (payload.invite && payload.invite.program);
    if (typeof prog === "string" && prog) {
      ui.config.programId = prog;
    }
    if (payload.canonicalCode || f.code) {
      ui.v3Box.code = payload.canonicalCode || f.code;
    }
    ui.v3Box.freezeWarning = payload.freezeWarning || f.freeze_warning || null;
    ui.v3Box.mainnetBlocked = Boolean(payload.mainnetBlocked);

    const amtNoid = f.noid_amount || f.noidAmount || "";
    const amtAsset = f.sol_amount || f.solAmount || "";
    const bobNoid = f.bob_noid || f.bobNoid || "";
    const bobSol = f.bob_sol || f.bobSol || "";

    ui.createForm.role = "alice";
    if (amtNoid) ui.createForm.noidAmount = String(amtNoid);
    if (amtAsset) ui.createForm.solAmount = String(amtAsset);
    if (bobNoid) ui.createForm.bobNoid = String(bobNoid);
    if (bobSol) ui.createForm.bobSender = String(bobSol);

    if (amtNoid) ui.encodeForm.noidAmount = String(amtNoid);
    if (amtAsset) ui.encodeForm.solAmount = String(amtAsset);
    if (bobNoid) ui.encodeForm.bobNoid = String(bobNoid);
    if (bobSol) ui.encodeForm.bobSol = String(bobSol);

    const summaryParts = [
      profileDisplay(profile),
      String(rawAsset).toUpperCase(),
      amtNoid ? `${amtNoid} NOID` : null,
      amtAsset ? `${amtAsset} ${String(rawAsset).toUpperCase()}` : null,
      bobSol ? `Solana address ${bobSol}` : null,
    ].filter(Boolean);
    ui.v3Box.summary = summaryParts.join(" | ");
  }

  function isSwapTerminal(swap) {
    if (!swap) return false;
    if (swap.isTerminal === true) return true;
    const p = String(swap.phase || "").toLowerCase();
    return p === "settled" || p === "done" || p === "refunded" || p === "aborted" || p === "lost";
  }

  function isSwapAutopilotArmed(swap) {
    if (!swap || !swap.id || !ui.autopilot || ui.autopilot.swapId !== swap.id) return false;
    const ap = ui.autopilot.data;
    return Boolean(ap && ap.armed === true && ap.valid !== false);
  }

  function resetPerSwapState(nextSwapId) {
    const id = typeof nextSwapId === "string" ? nextSwapId : "";
    ui.autopilotReqSeq = (ui.autopilotReqSeq || 0) + 1;
    ui.opForm.typedConfirm = "";
    ui.opForm.tickLockId = "";
    ui.reviewKey = "";
    ui.balanceBox = { swapId: "", address: "", asset: "", balance: null };
    ui.bundleExport = { swapId: "", filename: "", text: "" };
    ui.depositPlan = { swapId: id, loading: false, plan: null, error: "" };
    ui.noidBalance = { swapId: id, loading: false, data: null, error: "" };
    ui.autopilot = { swapId: id, loading: false, data: null, error: "" };
    ui.autopilotForm = { swapId: id, open: false, statements: {}, typedAmount: "", autoSweep: false, sweepTo: "" };
    ui.backupBox = { swapId: id, kind: "", text: "" };
  }

  function interpretBackupStatus(res, label) {
    const st = res && typeof res.status === "string" ? res.status.trim().toLowerCase() : "";
    const detail = res && typeof res.error === "string" && res.error.trim() ? res.error.trim() : "";
    if (st === "saved") {
      return { kind: "ok", text: label === "offer backup" ? "Encrypted offer backup saved." : "Encrypted backup saved." };
    }
    if (st === "cancelled") {
      return { kind: "warn", text: label === "offer backup" ? "Offer backup cancelled." : "Backup cancelled." };
    }
    if (st === "busy") {
      return { kind: "warn", text: "Another backup save is already open. Finish it and try again." };
    }
    if (st === "refused") {
      return { kind: "danger", text: detail || `Refused to save ${label} — check that signing is unlocked.` };
    }
    if (st === "cannot_write") {
      return { kind: "danger", text: detail || `Could not write ${label} to the chosen location.` };
    }
    return { kind: "danger", text: detail || `Could not save ${label}.` };
  }

  async function loadSwapAutopilot(id) {
    const seq = (ui.autopilotReqSeq = (ui.autopilotReqSeq || 0) + 1);
    if (!id) {
      ui.autopilot = { swapId: "", loading: false, data: null, error: "" };
      return;
    }
    const prevData = ui.autopilot.swapId === id ? ui.autopilot.data : null;
    ui.autopilot = { swapId: id, loading: true, data: prevData, error: "" };
    try {
      const res = await apiJson("GET", `/api/sol/swaps/${encodeURIComponent(id)}/autopilot`);
      if (ui.selectedSwapId !== id || ui.autopilotReqSeq !== seq) return;
      ui.autopilot = {
        swapId: id,
        loading: false,
        data: res && res.autopilot && typeof res.autopilot === "object" ? res.autopilot : null,
        error: "",
      };
    } catch (e) {
      if (ui.selectedSwapId !== id || ui.autopilotReqSeq !== seq) return;
      const st = e && typeof e.status === "number" ? e.status : 0;
      if (st === 404 || st === 405 || st === 503) {
        ui.autopilot = { swapId: id, loading: false, data: null, error: "" };
      } else {
        ui.autopilot = {
          swapId: id,
          loading: false,
          data: null,
          error: (e && e.message) || "Could not load Solana autopilot status.",
        };
      }
    }
  }

  async function loadSwapDetail(id) {
    if (!id) {
      ui.selectedSwap = null;
      resetPerSwapState("");
      return;
    }
    const detail = await apiJson("GET", `/api/sol/swaps/${encodeURIComponent(id)}`);
    if (ui.selectedSwapId !== id) return;
    if (detail && detail.swap) {
      ui.selectedSwap = detail.swap;
      const exists = ui.swaps.some((s) => s && s.id === detail.swap.id);
      ui.swaps = exists
        ? ui.swaps.map((s) => (s && s.id === detail.swap.id ? detail.swap : s))
        : [detail.swap, ...ui.swaps];
      syncActionFromNext(detail.swap);
    }
    if (ui.selectedSwapId === id) {
      await loadSwapAutopilot(id);
    }
  }

  async function prefillNoidRpcsFromSettings() {
    if (ui.config.noidRpc.trim() && ui.config.noidRpc2.trim() && ui.noidPayoutPrefilled) return;
    try {
      const r = await apiJson("GET", "/api/settings");
      const s = r && r.settings;
      if (!s || typeof s !== "object") return;
      if (s.noid_mode === "remote") {
        // Remote Parano1d mode: never silently fall back to local 127.0.0.1:9601.
        ui.config.noidMode = "remote";
        ui.config.remoteNoidAck = s.noid_remote_ack === true;
        if (s.noid_remote_ack === true) {
          if (!ui.config.noidRpc.trim() && typeof s.noid_remote_rpc === "string" && s.noid_remote_rpc.trim() && !s.noid_remote_rpc.includes("…")) {
            ui.config.noidRpc = s.noid_remote_rpc.trim();
          }
          if (!ui.config.noidRpc2.trim() && typeof s.noid_remote_rpc2 === "string" && s.noid_remote_rpc2.trim() && !s.noid_remote_rpc2.includes("…")) {
            ui.config.noidRpc2 = s.noid_remote_rpc2.trim();
          }
        }
        ui.config.noidRpc2IsRemote = true;
      } else {
        ui.config.noidMode = "local";
        ui.config.remoteNoidAck = false;
        if (!ui.config.noidRpc.trim() && typeof s.noid_rpc === "string" && s.noid_rpc.trim()) {
          ui.config.noidRpc = s.noid_rpc.trim();
        }
        if (!ui.config.noidRpc2.trim() && typeof s.noid_rpc2 === "string" && s.noid_rpc2.trim()) {
          ui.config.noidRpc2 = s.noid_rpc2.trim();
        }
        if (s.noid_rpc2_remote === true) {
          ui.config.noidRpc2IsRemote = true;
        }
      }
      if (!ui.noidPayoutPrefilled) {
        ui.noidPayoutPrefilled = true;
        if (!ui.createForm.noidPayout.trim() && typeof s.noid_payout === "string" && s.noid_payout.trim()) {
          ui.createForm.noidPayout = s.noid_payout.trim();
        }
      }
    } catch {
      /* standalone mode or test router without /api/settings */
    }
  }

  async function refresh() {
    ui.loading = true;
    render();
    try {
      const [cap] = await Promise.all([apiJson("GET", "/api/sol/state"), prefillNoidRpcsFromSettings()]);
      ui.capabilities = cap;
      applyReleaseDefaults();
      ui.loadedOnce = true;
      ui.swaps = Array.isArray(cap.swaps) ? cap.swaps : [];

      const prevSelectedId = ui.selectedSwapId;
      if (ui.selectedSwapId) {
        const still = ui.swaps.find((s) => s && s.id === ui.selectedSwapId && !s.error);
        if (still) {
          ui.selectedSwap = still;
        } else {
          ui.selectedSwapId = null;
          ui.selectedSwap = null;
        }
      }
      if (!ui.selectedSwapId && ui.swaps.length > 0) {
        const firstValid = ui.swaps.find((s) => s && s.id && !s.error);
        if (firstValid) {
          ui.selectedSwapId = firstValid.id;
          ui.selectedSwap = firstValid;
        }
      }
      if (ui.selectedSwapId !== prevSelectedId) {
        resetPerSwapState(ui.selectedSwapId || "");
      }
      if (ui.selectedSwap) {
        syncActionFromNext(ui.selectedSwap);
      }
      if (ui.selectedSwapId) {
        await loadSwapAutopilot(ui.selectedSwapId);
      }
    } catch (e) {
      setNotice("danger", e && e.message ? e.message : "Could not load Solana state.");
      setLog("err", { error: e && e.message ? e.message : "Could not load Solana state", code: e && e.code ? e.code : undefined });
    } finally {
      ui.loading = false;
      render();
    }
  }

  async function runBusy(fn) {
    if (ui.busy) return;
    ui.busy = true;
    render();
    try {
      await fn();
    } catch (e) {
      const msg = e && e.message ? e.message : "Solana operation failed.";
      setNotice("danger", msg);
      setLog("err", (e && e.data) || { ok: false, error: msg, code: e && e.code ? e.code : undefined });
    } finally {
      ui.busy = false;
      render();
    }
  }

  function rpcFieldsForProfile() {
    const out = {
      rpc: ui.config.rpc.trim() || undefined,
      rpc2: ui.config.rpc2.trim() || undefined,
    };
    if (ui.config.profile !== "sol-mainnet") {
      if (ui.config.allowSingleRpc) out.allowSingleRpc = true;
      if (ui.config.allowPlainHttp) out.allowPlainHttp = true;
    }
    return out;
  }

  async function onParseV3() {
    const code = ui.v3Input.trim();
    if (!code) {
      setNotice("warn", "Paste an invite code first.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/sol/invitation/parse", { code });
      fillFromInvitePayload(res);
      ui.activeTab = "new";
      setNotice("ok", "Read the invite code and filled in the swap form.");
      setLog("ok", res);
    });
  }

  async function onEncodeV3() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed until the Solana program ID is pinned.");
      render();
      return;
    }
    const ef = ui.encodeForm;
    if (!ef.bobNoid.trim() || !ef.bobSol.trim()) {
      setNotice("warn", "Your NOID address and your Solana address are needed to make an invite code.");
      render();
      return;
    }
    if (!ef.noidAmount.trim() || !ef.solAmount.trim()) {
      setNotice("warn", `Both the NOID amount and the ${ui.config.asset.toUpperCase()} amount are needed to make an invite code.`);
      render();
      return;
    }
    await runBusy(async () => {
      const body = {
        profile: ui.config.profile,
        asset: ui.config.asset,
        programId: ui.config.programId.trim() || undefined,
        mint: ef.mint.trim() || undefined,
        noidAmount: ef.noidAmount.trim(),
        solAmount: ef.solAmount.trim(),
        bobNoid: ef.bobNoid.trim(),
        bobSol: ef.bobSol.trim(),
      };
      const res = await apiJson("POST", "/api/sol/invitation/encode", body);
      fillFromInvitePayload(res);
      const canonical = (res && (res.canonicalCode || res.code)) || ui.v3Box.code;
      let copied = false;
      if (canonical && typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(String(canonical));
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (copied && typeof H.toast === "function") H.toast("Invite code copied");
      setNotice("ok", copied ? "Made and copied the invite code." : "Made the invite code.");
      setLog("ok", res);
    });
  }

  function madeUpSwapName() {
    const d = new Date();
    const two = (n) => String(n).padStart(2, "0");
    const bytes = new Uint8Array(3);
    const c = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `sol-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${hex}`;
  }

  async function onCreateSwap() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: cannot create live Mainnet swaps.");
      render();
      return;
    }
    const cf = ui.createForm;
    const isAlice = cf.role === "alice";
    const isBob = cf.role === "bob";
    const genKey = Boolean(cf.generateSolPubkey);
    const genNoidWallet = isAlice && Boolean(cf.generateNoidWallet);

    // The name is only the file name of the swap on this computer (it never goes on a chain), so a blank one is made up: the date and six random letters or digits. The program never overwrites a swap file, so a clash would be refused.
    if (!cf.id.trim()) {
      cf.id = madeUpSwapName();
      ui.createForm.id = cf.id;
    }
    if (!cf.noidAmount.trim() || !cf.solAmount.trim()) {
      setNotice("warn", "Both NOID amount and Solana asset amount are required.");
      render();
      return;
    }
    if (!cf.bobNoid.trim()) {
      setNotice("warn", isBob ? "Your NOID address is required." : "The other person's NOID address is required.");
      render();
      return;
    }
    if (isAlice && !cf.bobSender.trim()) {
      setNotice("warn", "The other person's Solana address is required when you give NOID.");
      render();
      return;
    }
    if (isBob && !genKey && !cf.bobSender.trim()) {
      setNotice("warn", "Enter your Solana address, or tick the box to make a fresh one.");
      render();
      return;
    }
    if (isAlice && !genNoidWallet && !cf.aliceNoid.trim()) {
      setNotice("warn", "Your NOID address is required.");
      render();
      return;
    }
    if (isAlice && genNoidWallet && !cf.noidPayout.trim()) {
      setNotice("warn", "Enter your personal Parano1d payout address (o1...), or untick the built-in swap wallet box.");
      render();
      return;
    }
    if (isAlice && !genKey && !cf.aliceReceiver.trim()) {
      setNotice("warn", "Enter your Solana address, or tick the box to make a fresh one.");
      render();
      return;
    }
    let parsedBundle;
    if (isBob) {
      if (!cf.bundleText.trim()) {
        setNotice("warn", `The other person's file is required when you give ${ui.config.asset.toUpperCase()}.`);
        render();
        return;
      }
      try {
        parsedBundle = JSON.parse(cf.bundleText.trim());
      } catch {
        setNotice("danger", "Bundle text must be valid JSON.");
        render();
        return;
      }
    }

    await runBusy(async () => {
      const body = {
        id: cf.id.trim(),
        role: cf.role,
        profile: ui.config.profile,
        asset: ui.config.asset,
        programId: ui.config.programId.trim() || undefined,
        noidAmount: cf.noidAmount.trim(),
        solAmount: cf.solAmount.trim(),
        aliceNoid: isAlice && !genNoidWallet ? cf.aliceNoid.trim() : undefined,
        bobNoid: cf.bobNoid.trim(),
        aliceReceiver: isAlice && genKey ? undefined : (cf.aliceReceiver.trim() || undefined),
        bobSender: isBob && genKey ? undefined : (cf.bobSender.trim() || undefined),
        hCreate: isAlice ? (cf.hCreate.trim() || undefined) : undefined,
        timelock: cf.timelock.trim() || undefined,
        bundle: isBob ? parsedBundle : undefined,
        generateSolKey: genKey,
        noidRpc: ui.config.noidRpc.trim() || undefined,
        noidRpc2: ui.config.noidRpc2.trim() || undefined,
        ...(ui.config.remoteNoidAck === true ? { remoteNoidAck: true } : {}),
        allowPlainHttp: ui.config.profile !== "sol-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      };
      if (genNoidWallet) {
        body.generate_noid_wallet = true;
        if (cf.noidPayout.trim()) {
          body.noid_payout = cf.noidPayout.trim();
        }
      }
      const res = await apiJson("POST", "/api/sol/swaps/create", body);
      ui.createForm.bundleText = "";
      if (res && res.swap && res.swap.id) {
        ui.selectedSwapId = res.swap.id;
        ui.selectedSwap = res.swap;
        resetPerSwapState(res.swap.id);
        syncActionFromNext(res.swap);
      } else {
        ui.opForm.tickLockId = "";
      }
      ui.activeTab = "swaps";
      setNotice("ok", `Created Solana swap ${res && res.swap ? res.swap.id : body.id}.`);
      setLog("ok", res);
      const cap = await apiJson("GET", "/api/sol/state");
      ui.capabilities = cap;
      applyReleaseDefaults();
      ui.loadedOnce = true;
      ui.swaps = Array.isArray(cap.swaps) ? cap.swaps : [];
      if (ui.selectedSwapId) {
        const latest = ui.swaps.find((s) => s && s.id === ui.selectedSwapId);
        if (latest) ui.selectedSwap = latest;
        await loadSwapAutopilot(ui.selectedSwapId);
      }
    });
  }

  async function onCheckProgram() {
    if (isMainnetBlocked()) {
      setNotice("danger", "Mainnet is fail-closed: program check disabled.");
      render();
      return;
    }
    if (!ui.config.rpc.trim()) {
      setNotice("warn", "Enter Solana RPC URL before checking program.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/sol/check-program", {
        profile: ui.config.profile,
        programId: ui.config.programId.trim() || undefined,
        ...rpcFieldsForProfile(),
      });
      setNotice("ok", "Solana program verified.");
      setLog("ok", res);
    });
  }

  async function onSelftest() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: selftest is disabled.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/sol/swaps/selftest", {
        id: swap.id,
        noidRpc: ui.config.noidRpc.trim() || undefined,
        allowPlainHttp: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      });
      if (res && res.swap) {
        ui.selectedSwap = res.swap;
        ui.swaps = ui.swaps.map((s) => (s && s.id === res.swap.id ? res.swap : s));
        syncActionFromNext(res.swap);
      }
      setNotice("ok", `Safety self-check passed for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onTick(write) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (!ui.config.noidRpc.trim() || !ui.config.rpc.trim()) {
      setNotice("warn", "Both Parano1d NOID RPC URL and Solana RPC URL are required to refresh progress.");
      render();
      return;
    }
    await runBusy(async () => {
      const tickLockId = ui.opForm.tickLockId.trim();
      const body = {
        id: swap.id,
        write: Boolean(write),
        noidRpc: ui.config.noidRpc.trim(),
        noidRpc2: ui.config.noidRpc2.trim() || undefined,
        solRpc: ui.config.rpc.trim(),
        solRpc2: ui.config.rpc2.trim() || undefined,
        allowSingleRpc: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowSingleRpc) : false,
        allowPlainHttp: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      };
      if (tickLockId && swap.role === "alice" && swap.timelock == null && !swap.observedLockId) {
        body.lockId = tickLockId;
      }
      const res = await apiJson("POST", "/api/sol/swaps/tick", body);
      if (res && res.swap) {
        const prevKind = swap.nextAction && swap.nextAction.kind;
        ui.selectedSwap = res.swap;
        ui.swaps = ui.swaps.map((s) => (s && s.id === res.swap.id ? res.swap : s));
        if (res.swap.observedLockId) ui.opForm.tickLockId = "";
        if (res.swap.nextAction && res.swap.nextAction.kind !== prevKind) {
          syncActionFromNext(res.swap);
        }
      }
      const updated = (res && res.swap) || ui.selectedSwap;
      const v = updated && updated.lastVerdict;
      const lv = updated && updated.lockVerdict;
      if (
        updated &&
        updated.role === "bob" &&
        updated.phase === "noid_funded" &&
        ((lv && lv.code === "VERDICT_BLOCKED") ||
          (v && ((Array.isArray(v.blockers) && v.blockers.length > 0) || (v.action !== "lock_sol" && v.reason))))
      ) {
        const why =
          (lv && lv.reason) ||
          (v && (v.reason || (Array.isArray(v.blockers) ? v.blockers.join("; ") : ""))) ||
          "Locking is blocked by safety checks.";
        setNotice("warn", why);
      } else {
        setNotice("ok", `Progress ${write ? "refreshed and saved" : "checked (dry-run)"} for ${swap.id}.`);
      }
      setLog("ok", res);
    });
  }

  async function onLiveStatus() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (!ui.config.rpc.trim()) {
      setNotice("warn", "Solana RPC URL is required for Live Status.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/sol/swaps/status", {
        id: swap.id,
        ...rpcFieldsForProfile(),
        allowSingleRpc: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowSingleRpc) : false,
        allowPlainHttp: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      });
      if (res && res.swap) {
        ui.selectedSwap = res.swap;
        ui.swaps = ui.swaps.map((s) => (s && s.id === res.swap.id ? res.swap : s));
      }
      setNotice("ok", `Fetched live Solana escrow status for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onCheckBalance() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: balance check is disabled.");
      render();
      return;
    }
    if (!ui.config.rpc.trim()) {
      setNotice("warn", "Solana RPC URL is required to check address balance.");
      render();
      return;
    }
    await runBusy(async () => {
      const res = await apiJson("POST", "/api/sol/swaps/balance", {
        id: swap.id,
        asset: swap.asset,
        ...rpcFieldsForProfile(),
        allowSingleRpc: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowSingleRpc) : false,
        allowPlainHttp: swap.profile !== "sol-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      });
      ui.balanceBox = {
        swapId: swap.id,
        address: res.address || "",
        asset: res.asset || swap.asset,
        balance: res.balance || null,
      };
      setNotice("ok", `Checked live Solana balance for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onCheckDepositPlan() {
    const swap = ui.selectedSwap;
    if (!swap || isSwapTerminal(swap)) return;
    if (isSwapMainnetBlocked(swap)) {
      const msg = "Mainnet is fail-closed: balance & fee check is disabled.";
      ui.depositPlan = { swapId: swap.id, loading: false, plan: null, error: msg };
      setNotice("danger", msg);
      render();
      return;
    }
    if (!ui.config.rpc.trim()) {
      const msg = "Solana RPC URL is required to check balance & fees. Set it up in the Network tab.";
      ui.depositPlan = { swapId: swap.id, loading: false, plan: null, error: msg };
      setNotice("warn", msg);
      render();
      return;
    }
    const reqSwapId = swap.id;
    await runBusy(async () => {
      ui.depositPlan = {
        swapId: reqSwapId,
        loading: true,
        plan: ui.depositPlan.swapId === reqSwapId ? ui.depositPlan.plan : null,
        error: "",
      };
      render();
      const body = {
        id: reqSwapId,
        sol_rpc: ui.config.rpc.trim(),
      };
      if (ui.config.rpc2.trim()) body.sol_rpc_2 = ui.config.rpc2.trim();
      if (swap.profile !== "sol-mainnet") {
        if (ui.config.allowSingleRpc) body.allow_single_rpc = true;
        if (ui.config.allowPlainHttp) body.allow_plain_http = true;
      }
      if (ui.opForm.priorityFee.trim()) body.priority_fee = ui.opForm.priorityFee.trim();
      if (ui.opForm.maxPriorityFee.trim()) body.max_priority_fee = ui.opForm.maxPriorityFee.trim();
      try {
        const res = await apiJson("POST", "/api/sol/swaps/deposit-plan", body);
        if (ui.selectedSwapId !== reqSwapId) return;
        ui.depositPlan = {
          swapId: reqSwapId,
          loading: false,
          plan: res && res.plan && typeof res.plan === "object" ? res.plan : res,
          error: "",
        };
        setNotice("ok", `Checked Solana balance & fees for ${reqSwapId}.`);
        setLog("ok", res);
      } catch (e) {
        const msg = e && e.message ? e.message : "Could not check Solana balance & fees.";
        if (ui.selectedSwapId === reqSwapId) {
          ui.depositPlan = { swapId: reqSwapId, loading: false, plan: null, error: msg };
        }
        setNotice("danger", msg);
        setLog("err", (e && e.data) || { ok: false, error: msg, code: e && e.code ? e.code : undefined });
      }
    });
  }

  async function onCheckNoidBalance() {
    const swap = ui.selectedSwap;
    if (!swap || !swap.hasNoidWallet) return;
    if (isSwapMainnetBlocked(swap)) {
      const msg = "Mainnet is fail-closed: NOID balance check is disabled.";
      ui.noidBalance = { swapId: swap.id, loading: false, data: null, error: msg };
      setNotice("danger", msg);
      render();
      return;
    }
    if (!ui.config.noidRpc.trim()) {
      const msg = "Parano1d NOID RPC URL is required to check swap wallet balance. Set it up in the Network tab.";
      ui.noidBalance = { swapId: swap.id, loading: false, data: null, error: msg };
      setNotice("warn", msg);
      render();
      return;
    }
    const reqSwapId = swap.id;
    await runBusy(async () => {
      ui.noidBalance = {
        swapId: reqSwapId,
        loading: true,
        data: ui.noidBalance.swapId === reqSwapId ? ui.noidBalance.data : null,
        error: "",
      };
      render();
      const body = {
        id: reqSwapId,
        noid_rpc: ui.config.noidRpc.trim(),
      };
      if (ui.config.noidRpc2.trim()) body.noid_rpc_2 = ui.config.noidRpc2.trim();
      if (ui.config.noidRpc2IsRemote) body.noid_rpc2_is_remote = true;
      if (swap.profile !== "sol-mainnet") {
        if (ui.config.allowSingleRpc) body.allow_single_rpc = true;
        if (ui.config.allowPlainHttp) body.allow_plain_http = true;
      }
      try {
        const res = await apiJson("POST", "/api/sol/swaps/noid-balance", body);
        if (ui.selectedSwapId !== reqSwapId) return;
        ui.noidBalance = {
          swapId: reqSwapId,
          loading: false,
          data: res && res.balance && typeof res.balance === "object" ? res.balance : res,
          error: "",
        };
        setNotice("ok", `Checked Parano1d swap wallet balance for ${reqSwapId}.`);
        setLog("ok", res);
      } catch (e) {
        const msg = e && e.message ? e.message : "Could not check Parano1d swap wallet balance.";
        if (ui.selectedSwapId === reqSwapId) {
          ui.noidBalance = { swapId: reqSwapId, loading: false, data: null, error: msg };
        }
        setNotice("danger", msg);
        setLog("err", (e && e.data) || { ok: false, error: msg, code: e && e.code ? e.code : undefined });
      }
    });
  }

  function isRemoteNoidUrlUi(raw) {
    if (typeof raw !== "string" || !/^https:\/\//i.test(raw.trim())) return false;
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== "https:") return false;
      const h = (u.hostname || "").toLowerCase().replace(/\.$/, "");
      if (!h) return false;
      return !(h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".localhost"));
    } catch {
      return false;
    }
  }

  function effectiveAutopilotStatements(ap) {
    const base = ap && Array.isArray(ap.statements_required) ? ap.statements_required : [];
    const remoteActive = ui.config.noidMode === "remote" || isRemoteNoidUrlUi(ui.config.noidRpc);
    if (!remoteActive || base.some((s) => s && s.id === "remote_noid_nodes")) return base;
    return [...base, { id: "remote_noid_nodes", text: REMOTE_NOID_STATEMENT }];
  }

  function canArmAutopilot(swap, ap) {
    if (!swap || !ap || isSwapTerminal(swap)) return false;
    if (ui.busy || isSwapMainnetBlocked(swap)) return false;
    if (ui.autopilotForm.swapId !== swap.id) return false;
    const reqStmts = effectiveAutopilotStatements(ap);
    for (const st of reqStmts) {
      if (!st || !st.id || ui.autopilotForm.statements[st.id] !== true) return false;
    }
    if (!ui.autopilotForm.typedAmount.trim()) return false;
    if (ui.autopilotForm.autoSweep && !ui.autopilotForm.sweepTo.trim()) return false;
    return true;
  }

  function syncAutopilotArmButton(swap, ap) {
    const btn = byId("sol-autopilot-arm-btn");
    if (!btn) return;
    const dis = !canArmAutopilot(swap, ap);
    btn.disabled = dis;
    if (dis) btn.setAttribute("disabled", "");
    else btn.removeAttribute("disabled");
  }

  async function onAutopilotArm() {
    const swap = ui.selectedSwap;
    const ap = ui.autopilot && ui.autopilot.swapId === (swap && swap.id) ? ui.autopilot.data : null;
    if (!swap || !ap || isSwapTerminal(swap)) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: cannot turn on Autopilot on Mainnet.");
      render();
      return;
    }
    if (!canArmAutopilot(swap, ap)) {
      setNotice("warn", "Confirm all required statements and type the expected amount before turning on Autopilot.");
      render();
      return;
    }
    const reqSwapId = swap.id;
    const reqStmts = effectiveAutopilotStatements(ap);
    const statements = {};
    for (const st of reqStmts) {
      if (st && st.id && ui.autopilotForm.statements[st.id] === true) statements[st.id] = true;
    }
    const body = {
      id: reqSwapId,
      statements,
      typed_amount: ui.autopilotForm.typedAmount.trim(),
      auto_sweep: Boolean(ui.autopilotForm.autoSweep),
    };
    if (body.auto_sweep && ui.autopilotForm.sweepTo.trim()) {
      body.sweep_to = ui.autopilotForm.sweepTo.trim();
    }
    if (ui.config.rpc.trim()) body.sol_rpc = ui.config.rpc.trim();
    if (ui.config.rpc2.trim()) body.sol_rpc_2 = ui.config.rpc2.trim();
    if (ui.config.noidRpc.trim()) body.noid_rpc = ui.config.noidRpc.trim();
    if (ui.config.noidRpc2.trim()) body.noid_rpc_2 = ui.config.noidRpc2.trim();
    if (ui.config.noidRpc2IsRemote) body.noid_rpc2_is_remote = true;
    if (ui.config.solRpc2IsRemote) body.sol_rpc2_is_remote = true;
    if (swap.profile !== "sol-mainnet") {
      if (ui.config.allowSingleRpc) body.allow_single_rpc = true;
      if (ui.config.allowPlainHttp) body.allow_plain_http = true;
    }
    await runBusy(async () => {
      const seq = (ui.autopilotReqSeq = (ui.autopilotReqSeq || 0) + 1);
      const res = await apiJson("POST", "/api/sol/swaps/autopilot/arm", body);
      if (ui.selectedSwapId !== reqSwapId || ui.autopilotReqSeq !== seq) return;
      ui.autopilot = {
        swapId: reqSwapId,
        loading: false,
        data: res && res.autopilot && typeof res.autopilot === "object" ? res.autopilot : ap,
        error: "",
      };
      ui.autopilotForm = { swapId: reqSwapId, open: false, statements: {}, typedAmount: "", autoSweep: false, sweepTo: "" };
      setNotice("ok", `Autopilot turned on for ${reqSwapId}.`);
      setLog("ok", res);
    });
  }

  async function onAutopilotDisarm() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    const reqSwapId = swap.id;
    await runBusy(async () => {
      const seq = (ui.autopilotReqSeq = (ui.autopilotReqSeq || 0) + 1);
      const res = await apiJson("POST", "/api/sol/swaps/autopilot/disarm", { id: reqSwapId });
      if (ui.selectedSwapId !== reqSwapId || ui.autopilotReqSeq !== seq) return;
      ui.autopilot = {
        swapId: reqSwapId,
        loading: false,
        data: res && res.autopilot && typeof res.autopilot === "object" ? res.autopilot : null,
        error: "",
      };
      setNotice("ok", `Autopilot turned off for ${reqSwapId}.`);
      setLog("ok", res);
    });
  }

  async function onAutopilotClearNeedsYou() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: cannot resume Autopilot on Mainnet.");
      render();
      return;
    }
    const reqSwapId = swap.id;
    await runBusy(async () => {
      const seq = (ui.autopilotReqSeq = (ui.autopilotReqSeq || 0) + 1);
      const res = await apiJson("POST", "/api/sol/swaps/autopilot/clear-needs-you", { id: reqSwapId });
      if (ui.selectedSwapId !== reqSwapId || ui.autopilotReqSeq !== seq) return;
      ui.autopilot = {
        swapId: reqSwapId,
        loading: false,
        data: res && res.autopilot && typeof res.autopilot === "object" ? res.autopilot : null,
        error: "",
      };
      setNotice("ok", `Cleared autopilot hold for ${reqSwapId}.`);
      setLog("ok", res);
    });
  }

  async function onBackupSwap() {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      const msg = "Mainnet is fail-closed: encrypted backup export is disabled.";
      ui.backupBox = { swapId: swap.id, kind: "danger", text: msg };
      setNotice("danger", msg);
      render();
      return;
    }
    const reqSwapId = swap.id;
    await runBusy(async () => {
      try {
        const res = await apiJson("POST", "/api/sol/swaps/backup", { id: reqSwapId });
        if (ui.selectedSwapId !== reqSwapId) return;
        const out = interpretBackupStatus(res, "backup");
        ui.backupBox = { swapId: reqSwapId, kind: out.kind, text: out.text };
        setNotice(out.kind, out.text);
        setLog(out.kind === "danger" ? "err" : "ok", res);
      } catch (e) {
        const msg = e && e.message ? e.message : "Could not save encrypted backup.";
        if (ui.selectedSwapId === reqSwapId) {
          ui.backupBox = { swapId: reqSwapId, kind: "danger", text: msg };
        }
        setNotice("danger", msg);
        setLog("err", (e && e.data) || { ok: false, error: msg, code: e && e.code ? e.code : undefined });
      }
    });
  }

  async function onCopyBundle() {
    const swap = ui.selectedSwap;
    if (!swap || swap.role !== "alice") return;
    await runBusy(async () => {
      const res = await apiJson("GET", `/api/sol/swaps/${encodeURIComponent(swap.id)}/bundle`);
      const text = typeof res.bundleText === "string" ? res.bundleText : "";
      const filename = typeof res.filename === "string" ? res.filename : `${swap.id}.bundle.json`;
      ui.bundleExport = { swapId: swap.id, filename, text };
      let copied = false;
      if (text && typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (copied && typeof H.toast === "function") H.toast(`${filename} copied`);
      setNotice(
        copied ? "ok" : "warn",
        copied
          ? `Copied ${filename} to clipboard. Send it to your partner.`
          : `Clipboard unavailable. Copy ${filename} from the box below and send it to your partner.`
      );
      setLog("ok", { ok: true, id: swap.id, filename, copied, bytes: text.length });
    });
  }

  function clusterConfirmLabel(swap) {
    const prof = String((swap && swap.profile) || "").toLowerCase();
    return prof === "sol-mainnet" ? "MAINNET" : prof === "sol-rehearsal" ? "REHEARSAL" : "DEVNET";
  }

  function currentActionSpec(swap) {
    const allowed = actionsForSwap(swap || ui.selectedSwap);
    return allowed.find((a) => a.id === ui.opForm.action) || allowed[0];
  }

  function actionLabelForSwap(spec, swap) {
    if (spec && spec.id === "claim_noid" && swap && swap.role === "alice") {
      return "Refund NOID from your own wallet";
    }
    return spec ? spec.label : "";
  }

  function expectedConfirmForActive() {
    const swap = ui.selectedSwap;
    if (!swap) return "";
    const spec = currentActionSpec(swap);
    const ec = swap.expectedConfirms && typeof swap.expectedConfirms === "object" ? swap.expectedConfirms : {};
    if (spec.id === "claim_noid") {
      const key = swap.role === "alice" ? "refund_noid" : "claim_noid";
      return ec[key] || "";
    }
    if (ec[spec.expectedKey]) return ec[spec.expectedKey];
    const cluster = clusterConfirmLabel(swap);
    if (spec.id === "fund_noid" && swap.hasNoidWallet && swap.noidAmount) {
      return `SEND FUND_NOID ${swap.noidAmount} NOID ON ${cluster}`;
    }
    if (spec.id === "refund_noid" && swap.hasNoidWallet && swap.noidAmount) {
      return `SEND REFUND_NOID ${swap.noidAmount} NOID ON ${cluster}`;
    }
    if (spec.id === "sweep_noid" && swap.hasNoidWallet) {
      const dest = typeof swap.noidPayout === "string" ? swap.noidPayout.trim() : "";
      if (dest.length >= 16) {
        return `SWEEP NOID TO ${dest.slice(0, 6)}...${dest.slice(-6)} ON ${cluster}`;
      }
      return "";
    }
    return "";
  }

  async function onHtlcAction(send) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: cannot execute Mainnet HTLC actions.");
      render();
      return;
    }
    if (send && isSwapAutopilotArmed(swap)) {
      setNotice("warn", "Autopilot is ON — turn off Autopilot before sending manual transactions or sweeps.");
      render();
      return;
    }
    const spec = currentActionSpec(swap);
    const actionLabel = actionLabelForSwap(spec, swap);
    const backendAction = spec.id === "refund_close" ? "refund" : spec.id;
    const expected = expectedConfirmForActive();
    const isNoidAct = isNoidAction(backendAction);

    if (isNoidAct) {
      if (!ui.config.noidRpc.trim()) {
        setNotice("warn", `Parano1d NOID RPC URL is required for ${actionLabel}.`);
        render();
        return;
      }
    } else if (!ui.config.rpc.trim()) {
      setNotice("warn", "Solana RPC URL is required for Solana HTLC operations.");
      render();
      return;
    }

    if (send && (!expected || ui.opForm.typedConfirm.trim() !== expected)) {
      setNotice("danger", `Typed confirmation must match "${expected}" exactly before live send.`);
      render();
      return;
    }

    await runBusy(async () => {
      const body = {
        id: swap.id,
        action: backendAction,
        send: Boolean(send),
      };
      if (spec.id === "refund_close") body.andClose = true;
      if (send) body.typedConfirm = ui.opForm.typedConfirm.trim();
      if (ui.opForm.timelock.trim() && backendAction === "lock") body.timelock = ui.opForm.timelock.trim();
      if (ui.opForm.priorityFee.trim() && !isNoidAct) body.priorityFee = ui.opForm.priorityFee.trim();
      if (ui.opForm.maxPriorityFee.trim() && !isNoidAct) body.maxPriorityFee = ui.opForm.maxPriorityFee.trim();

      if (isNoidAct) {
        body.noidRpc = ui.config.noidRpc.trim();
        if (ui.config.noidRpc2.trim()) body.noidRpc2 = ui.config.noidRpc2.trim();
        if (ui.config.noidRpc2IsRemote) body.noidRpc2IsRemote = true;
      } else {
        body.rpc = ui.config.rpc.trim();
        if (ui.config.rpc2.trim()) body.rpc2 = ui.config.rpc2.trim();
      }
      if (swap.profile !== "sol-mainnet") {
        if (ui.config.allowSingleRpc) body.allowSingleRpc = true;
        if (ui.config.allowPlainHttp) body.allowPlainHttp = true;
      }

      const res = await apiJson("POST", "/api/sol/swaps/action", body);
      ui.opForm.typedConfirm = "";
      if (res && res.swap) {
        ui.selectedSwap = res.swap;
        ui.swaps = ui.swaps.map((s) => (s && s.id === res.swap.id ? res.swap : s));
      }
      setNotice("ok", `${actionLabel} (${send ? "LIVE SEND" : "dry-run"}) succeeded for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  function expectedSweepConfirm(swap) {
    const dest = ui.sweepForm.to.trim();
    if (!swap || dest.length < 16) return "";
    const assetUpper = String(ui.sweepForm.asset || "sol").trim().toUpperCase();
    const prof = String(swap.profile || "").toLowerCase();
    const clusterLabel = prof === "sol-mainnet" ? "MAINNET" : prof === "sol-rehearsal" ? "REHEARSAL" : "DEVNET";
    return `SWEEP ${assetUpper} TO ${dest.slice(0, 6)}...${dest.slice(-6)} ON ${clusterLabel}`;
  }

  async function onSweep(send) {
    const swap = ui.selectedSwap;
    if (!swap || !swap.hasSolKey) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: cannot sweep on Mainnet.");
      render();
      return;
    }
    if (send && isSwapAutopilotArmed(swap)) {
      setNotice("warn", "Autopilot is ON — turn off Autopilot before sending manual transactions or sweeps.");
      render();
      return;
    }
    const to = ui.sweepForm.to.trim();
    if (!to) {
      setNotice("warn", "Enter the destination Solana address to sweep to.");
      render();
      return;
    }
    if (!ui.config.rpc.trim()) {
      setNotice("warn", "Solana RPC URL is required to sweep.");
      render();
      return;
    }
    const expected = expectedSweepConfirm(swap);
    if (send && (!expected || ui.sweepForm.typedConfirm.trim() !== expected)) {
      setNotice("danger", `Typed confirmation must match "${expected}" exactly before live sweep.`);
      render();
      return;
    }
    ui.sweepOpen[swap.id] = true;
    await runBusy(async () => {
      const body = {
        id: swap.id,
        to,
        asset: ui.sweepForm.asset || "sol",
        send: Boolean(send),
        rpc: ui.config.rpc.trim(),
      };
      if (ui.config.rpc2.trim()) body.rpc2 = ui.config.rpc2.trim();
      if (send) body.typedConfirm = ui.sweepForm.typedConfirm.trim();
      if (ui.opForm.priorityFee.trim()) body.priorityFee = ui.opForm.priorityFee.trim();
      if (ui.opForm.maxPriorityFee.trim()) body.maxPriorityFee = ui.opForm.maxPriorityFee.trim();
      if (swap.profile !== "sol-mainnet") {
        if (ui.config.allowSingleRpc) body.allowSingleRpc = true;
        if (ui.config.allowPlainHttp) body.allowPlainHttp = true;
      }
      const res = await apiJson("POST", "/api/sol/swaps/sweep", body);
      if (send) {
        ui.sweepForm.typedConfirm = "";
        ui.sweepForm.dryRun = null;
        setNotice("ok", `Swept ${String(body.asset).toUpperCase()} from ${swap.id} to ${to.slice(0, 6)}…${to.slice(-6)}.`);
      } else {
        ui.sweepForm.dryRun = res;
        setNotice("ok", `Sweep preview passed for ${swap.id} (nothing sent). Review the summary below to confirm.`);
      }
      setLog("ok", res);
    });
  }

  /** The coin's mark, or nothing when the page gave no glyph helper or the coin has none. */
  function mark(coin) {
    return H && typeof H.coinGlyph === "function" ? H.coinGlyph(coin, "sm") : null;
  }

  /** Optional chain SVG mark (guarded cleanly when chainGlyph is unavailable). */
  function chainMark(chain, size = "sm") {
    const fn =
      (H && typeof H.chainGlyph === "function" && H.chainGlyph) ||
      (typeof window !== "undefined" && window.NoidActions && typeof window.NoidActions.chainGlyph === "function" && window.NoidActions.chainGlyph) ||
      null;
    return fn ? fn(chain, size) : null;
  }

  function assetPillClass(asset) {
    if (asset === "usdc") return "sol-pill asset-usdc";
    if (asset === "usdt") return "sol-pill asset-usdt";
    return "sol-pill asset-sol";
  }

  function profileDisplay(profile) {
    if (profile === "sol-mainnet") return "Mainnet";
    if (profile === "sol-devnet") return "Devnet";
    if (profile === "sol-rehearsal") return "Rehearsal";
    return String(profile || "");
  }

  function phaseDisplay(phase) {
    const p = String(phase || "").toLowerCase();
    if (p === "created" || p === "init") return "Setup";
    if (p === "ready") return "Ready to fund";
    if (p === "noid_funded" || p === "funded") return "NOID funded";
    if (p === "sol_locked" || p === "locked") return "Solana locked";
    if (p === "sol_claimed" || p === "claimed") return "Secret revealed";
    if (p === "settled" || p === "done") return "Completed";
    if (p === "refunded") return "Refunded";
    if (p === "aborted") return "Aborted";
    if (p === "lost") return "Expired";
    return String(phase || "Unknown");
  }

  function formatDeadlineCountdown(swap) {
    if (!swap) return null;
    const p = String(swap.phase || "").toLowerCase();
    if (swap.isTerminal || p === "settled" || p === "done" || p === "refunded" || p === "aborted" || p === "lost") {
      return null;
    }
    const rawTl = swap.timelock || swap.observedTimelock || (swap.pendingIntent && swap.pendingIntent.timelock);
    const tl = typeof rawTl === "number" ? rawTl : Number(rawTl);
    if (!Number.isFinite(tl) || tl <= 0) {
      return { text: "Timer starts when locked", warn: false };
    }
    const diff = tl - Math.floor(Date.now() / 1000);
    if (diff <= 0) return { text: "Refund window open", warn: true };
    if (diff < 60) return { text: "< 1 min left", warn: true };
    if (diff < 3600) {
      const mins = Math.ceil(diff / 60);
      return { text: `~${mins} min left`, warn: mins <= 15 };
    }
    if (diff < 86400) {
      const hrs = Math.floor(diff / 3600);
      const mins = Math.floor((diff % 3600) / 60);
      return { text: mins > 0 ? `~${hrs}h ${mins}m left` : `~${hrs}h left`, warn: false };
    }
    const days = Math.floor(diff / 86400);
    const hrs = Math.floor((diff % 86400) / 3600);
    return { text: hrs > 0 ? `~${days}d ${hrs}h left` : `~${days}d left`, warn: false };
  }

  /** Pure 4-step stepper mapping across all Solana swap phases (Setup & Verify -> Fund & Lock -> Finalize & Reveal -> Claim & Sweep). */
  function deriveSolStepper(swap) {
    const p = String((swap && swap.phase) || "created").toLowerCase();
    const nextKind = swap && swap.nextAction && typeof swap.nextAction.kind === "string" ? swap.nextAction.kind.toLowerCase() : "";
    let states;
    let currentStep = 1;
    let allDone = false;
    let halted = false;

    if (p === "settled" || p === "done") {
      states = ["done", "done", "done", "done"];
      currentStep = 4;
      allDone = true;
    } else if (p === "refunded") {
      if (nextKind === "close") {
        states = ["done", "done", "done", "current"];
        currentStep = 4;
      } else {
        states = ["done", "done", "done", "done"];
        currentStep = 4;
        allDone = true;
      }
    } else if (p === "aborted") {
      states = ["done", "skipped", "skipped", "skipped"];
      currentStep = 1;
      halted = true;
    } else if (p === "lost") {
      states = ["done", "done", "done", "halted"];
      currentStep = 4;
      halted = true;
    } else if (p === "sol_claimed" || p === "claimed") {
      states = ["done", "done", "done", "current"];
      currentStep = 4;
    } else if (p === "sol_locked" || p === "locked") {
      states = ["done", "done", "current", "pending"];
      currentStep = 3;
    } else if (p === "noid_funded" || p === "funded") {
      states = ["done", "current", "pending", "pending"];
      currentStep = 2;
    } else {
      states = ["current", "pending", "pending", "pending"];
      currentStep = 1;
    }

    return {
      currentStep,
      allDone,
      halted,
      steps: STEPPER_STEPS.map((st, idx) => ({ ...st, state: states[idx] })),
    };
  }

  /** Plain-English stage copy & next-move detection for the Active Swap Stage Card. */
  function describeSolStage(swap) {
    const p = String((swap && swap.phase) || "created").toLowerCase();
    const sym = (swap && (swap.symbol || String(swap.asset || "SOL").toUpperCase())) || "SOL";
    const noidAmt = (swap && swap.noidAmount) || "0";
    const solAmt = (swap && swap.solAmount) || "0";
    const nextKind = swap && swap.nextAction && typeof swap.nextAction.kind === "string" ? swap.nextAction.kind.toLowerCase() : "";

    if (p === "settled" || p === "done") {
      return {
        isYourMove: false,
        tone: "done",
        headline: "Swap complete",
        detail: `You completed the swap of ${noidAmt} NOID and ${solAmt} ${sym}.${swap.hasSolKey ? " You can sweep any remaining balance to your personal Solana wallet below." : ""}`,
        primaryKind: "none",
        primaryLabel: "",
      };
    }
    if (p === "refunded") {
      if (nextKind === "close") {
        return {
          isYourMove: true,
          tone: "due",
          headline: "Close escrow to reclaim SOL rent",
          detail: "Your refund is confirmed. Close the empty Solana escrow account to recover your rent deposit.",
          primaryKind: "review",
          primaryLabel: "Review & Close Escrow",
        };
      }
      return {
        isYourMove: false,
        tone: "neutral",
        headline: "Swap refunded",
        detail: "The locked funds were returned. Check your balance or sweep any leftover funds below.",
        primaryKind: "none",
        primaryLabel: "",
      };
    }
    if (p === "aborted") {
      return {
        isYourMove: false,
        tone: "neutral",
        headline: "Swap aborted",
        detail: "This swap was cancelled before completion.",
        primaryKind: "none",
        primaryLabel: "",
      };
    }
    if (p === "lost") {
      return {
        isYourMove: false,
        tone: "danger",
        headline: "Deadline expired",
        detail: "A swap deadline passed. Check balances and open Details & Advanced for recovery steps.",
        primaryKind: "none",
        primaryLabel: "",
      };
    }

    if (swap.role === "alice") {
      if (p === "created" || p === "init" || p === "ready") {
        if (swap.hasNoidWallet === true) {
          return {
            isYourMove: true,
            tone: "due",
            headline: `Deposit & fund ${noidAmt} NOID`,
            detail: "Deposit NOID to your built-in Parano1d swap wallet below, wait for 2 block confirmations, share the swap file with your partner, then review and fund the NOID contract in 1 click.",
            primaryKind: "review",
            primaryLabel: `Review & Fund ${noidAmt} NOID`,
          };
        }
        return {
          isYourMove: true,
          tone: "due",
          headline: `Send ${noidAmt} NOID to start`,
          detail: "Share the swap file with your partner, send the exact NOID amount to the contract deposit address below from your Parano1d wallet, then refresh progress.",
          primaryKind: "tick",
          primaryLabel: "Refresh progress",
        };
      }
      if (p === "noid_funded" || p === "funded") {
        return {
          isYourMove: false,
          tone: "neutral",
          headline: swap.noidFundedFinal ? `Waiting for partner to lock ${solAmt} ${sym}` : "Waiting for NOID finality",
          detail: swap.noidFundedFinal
            ? `Your NOID deposit is confirmed. Waiting for your partner to lock ${solAmt} ${sym} on Solana.`
            : "Your NOID deposit was detected. Waiting for 18-block confirmation before your partner locks on Solana.",
          primaryKind: "none",
          primaryLabel: "",
        };
      }
      if (p === "sol_locked" || p === "locked") {
        return {
          isYourMove: true,
          tone: "due",
          headline: `Claim ${solAmt} ${sym}`,
          detail: `Your partner locked ${solAmt} ${sym} on Solana. Review and send to reveal the secret and claim your ${sym}.`,
          primaryKind: "review",
          primaryLabel: `Review & Claim ${solAmt} ${sym}`,
        };
      }
      if (p === "sol_claimed" || p === "claimed") {
        return {
          isYourMove: false,
          tone: "neutral",
          headline: `Claimed ${solAmt} ${sym} — waiting for partner`,
          detail: `Your secret is revealed and your ${sym} is claimed. Waiting for your partner to finish claiming NOID.${swap.hasSolKey ? " You can sweep funds to your own Solana wallet below." : ""}`,
          primaryKind: "none",
          primaryLabel: "",
        };
      }
    } else {
      if (p === "created" || p === "init" || p === "ready") {
        if (!swap.clientRSelftestPassed) {
          return {
            isYourMove: true,
            tone: "due",
            headline: "Verify swap terms before funding",
            detail: "Run a quick safety self-check to confirm the cryptographic swap terms match your partner's file.",
            primaryKind: "selftest",
            primaryLabel: "Run safety self-check",
          };
        }
        return {
          isYourMove: false,
          tone: "neutral",
          headline: `Waiting for partner to fund ${noidAmt} NOID`,
          detail: "Safety self-check passed. Once your partner funds NOID, click Refresh progress.",
          primaryKind: "none",
          primaryLabel: "",
        };
      }
      if (p === "noid_funded" || p === "funded") {
        if (!swap.clientRSelftestPassed) {
          return {
            isYourMove: true,
            tone: "due",
            headline: "Verify swap terms before locking",
            detail: "Run the safety self-check before locking your Solana funds into escrow.",
            primaryKind: "selftest",
            primaryLabel: "Run safety self-check",
          };
        }
        if (!swap.noidFundedFinal) {
          return {
            isYourMove: false,
            tone: "neutral",
            headline: "Waiting for 18-block NOID confirmation",
            detail: "Your partner's NOID deposit was seen. Waiting for 18 confirmations before you lock on Solana.",
            primaryKind: "none",
            primaryLabel: "",
          };
        }
        return {
          isYourMove: true,
          tone: "due",
          headline: `Lock ${solAmt} ${sym} on Solana`,
          detail: `Your partner's NOID deposit is final. Make sure your Solana deposit address holds ${solAmt} ${sym} (plus a little SOL for fees), then review and lock.`,
          primaryKind: "review",
          primaryLabel: `Review & Lock ${solAmt} ${sym}`,
        };
      }
      if (p === "sol_locked" || p === "locked") {
        return {
          isYourMove: false,
          tone: "neutral",
          headline: `Waiting for partner to claim ${solAmt} ${sym}`,
          detail: "Your Solana escrow is locked. Once your partner claims, you can claim NOID using their revealed secret (or refund after the deadline).",
          primaryKind: "none",
          primaryLabel: "",
        };
      }
      if (p === "sol_claimed" || p === "claimed") {
        if (swap.hasRevealedSecret) {
          return {
            isYourMove: true,
            tone: "due",
            headline: `Claim ${noidAmt} NOID`,
            detail: `Your partner revealed the secret on Solana. Review and send to claim your ${noidAmt} NOID on Parano1d.`,
            primaryKind: "review",
            primaryLabel: `Review & Claim ${noidAmt} NOID`,
          };
        }
        return {
          isYourMove: true,
          tone: "due",
          headline: "Fetch revealed secret from Solana",
          detail: "Your partner claimed on Solana. Click Refresh progress to record the revealed secret so you can claim NOID.",
          primaryKind: "tick",
          primaryLabel: "Refresh progress",
        };
      }
    }

    return {
      isYourMove: false,
      tone: "neutral",
      headline: phaseDisplay(p),
      detail: "Click Refresh progress to check the latest chain state.",
      primaryKind: "none",
      primaryLabel: "",
    };
  }

  /** CSP-safe inline SVG QR toggle box via window.No1dQr.renderSvgElement; gracefully no-ops when absent. */
  function renderQrControl(idSuffix, value, caption, swapId, opts = {}) {
    const qrApi =
      typeof window !== "undefined" &&
      window.No1dQr &&
      typeof window.No1dQr.renderSvgElement === "function"
        ? window.No1dQr
        : null;
    const raw = typeof value === "string" ? value.trim() : "";
    if (!qrApi || !raw) return null;
    let svgEl = null;
    try {
      const qrOpts = {};
      if (caption) {
        qrOpts.label = caption;
        qrOpts.ariaLabel = caption;
      }
      if (opts && typeof opts.chain === "string" && opts.chain) {
        qrOpts.chain = opts.chain;
      }
      svgEl = qrApi.renderSvgElement(raw, Object.keys(qrOpts).length ? qrOpts : undefined);
    } catch {
      return null;
    }
    if (!svgEl || typeof svgEl !== "object") return null;
    const qrScope = swapId || (ui.selectedSwap && ui.selectedSwap.id) || ui.selectedSwapId || "";
    const qrKey = `${qrScope}:${idSuffix}`;
    const hasSaved = Object.prototype.hasOwnProperty.call(ui.qrOpen, qrKey);
    const isOpen = hasSaved ? Boolean(ui.qrOpen[qrKey]) : Boolean(opts && opts.defaultOpen);
    const amountText = opts && typeof opts.amountText === "string" ? opts.amountText.trim() : "";
    return makeEl(
      "details",
      {
        id: `sol-qr-${idSuffix}`,
        class: "sol-qr-fold",
        open: isOpen ? true : null,
        ontoggle: (ev) => {
          ui.qrOpen[qrKey] = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "QR code" }),
      makeEl(
        "div",
        { class: "sol-qr-box" },
        makeEl("div", { class: "sol-qr-svg" }, svgEl),
        makeEl(
          "div",
          { class: "sol-qr-meta" },
          makeEl("span", { class: "sol-qr-title", text: caption || "Scan from mobile wallet" }),
          amountText ? makeEl("span", { class: "sol-qr-amt", text: amountText }) : null,
          makeEl("span", { class: "sol-qr-note", text: "QR encodes address only — enter exact amount in your wallet" })
        )
      )
    );
  }

  function renderSubNav() {
    const active = offerUi.on ? "offers" : ui.activeTab;
    const tabs = [
      { id: "swaps", label: "Active swaps", count: ui.swaps.length },
      { id: "new", label: "New Solana swap" },
      { id: "offers", label: "Solana offers" },
      { id: "settings", label: "Network" },
    ];
    return makeEl(
      "nav",
      { id: "sol-subnav", class: "sol-subnav", role: "tablist", "aria-label": "Solana sections" },
      ...tabs.map((t) =>
        makeEl(
          "button",
          {
            id: `sol-tab-${t.id}`,
            type: "button",
            role: "tab",
            class: "sol-tab",
            "aria-selected": active === t.id ? "true" : "false",
            onclick: () => setTab(t.id),
          },
          t.label,
          typeof t.count === "number" ? makeEl("span", { class: "sol-tab-count", text: String(t.count) }) : null
        )
      )
    );
  }

  function renderBanners() {
    const list = [];

    if (isMainnetBlocked() || isSwapMainnetBlocked(ui.selectedSwap)) {
      list.push(
        makeEl(
          "div",
          { id: "sol-mainnet-banner", class: "sol-banner danger", role: "alert" },
          makeEl("div", { class: "sol-banner-title", text: "Solana mainnet swaps are blocked in this build" }),
          makeEl("div", {
            class: "sol-banner-body",
            text: "This build has no approved Solana program for mainnet, so invitations, new swaps, program checks and sends are refused on mainnet. Test networks still work.",
          })
        )
      );
    }

    const stageHandlesFreeze =
      !offerUi.on &&
      ui.activeTab === "swaps" &&
      Boolean(ui.selectedSwap && (ui.selectedSwap.asset === "usdc" || ui.selectedSwap.asset === "usdt"));
    const freeze = activeFreezeWarning();
    if (freeze && !stageHandlesFreeze) {
      const tokenSym =
        ui.config.asset === "usdt" || (ui.selectedSwap && ui.selectedSwap.asset === "usdt") ? "USDT" : "USDC";
      list.push(
        makeEl(
          "div",
          { id: "sol-freeze-banner", class: "sol-banner warn", role: "alert" },
          makeEl("div", { class: "sol-banner-title", text: `The issuer of ${tokenSym} can freeze it` }),
          makeEl("div", { class: "sol-banner-body", text: freeze })
        )
      );
    }

    if (ui.capabilities && !ui.capabilities.solDirConfigured) {
      list.push(
        makeEl(
          "div",
          { id: "sol-dir-banner", class: "sol-banner warn" },
          makeEl("div", { class: "sol-banner-title", text: "There is no folder to save Solana swaps in yet" }),
          makeEl("div", {
            class: "sol-banner-body",
            text: "Until one is set, a Solana swap cannot be saved. Reading and making invite codes still works.",
          })
        )
      );
    }

    if (ui.capabilities && ui.capabilities.passphraseStatus && !ui.capabilities.passphraseStatus.ready) {
      list.push(
        makeEl(
          "div",
          { id: "sol-pass-banner", class: "sol-banner warn" },
          makeEl("div", { class: "sol-banner-title", text: "Signing is locked" }),
          makeEl("div", {
            class: "sol-banner-body",
            text: `${String(ui.capabilities.passphraseStatus.reason || "The passphrase is not available.").replace(" or set SWAP_PASSPHRASE on the server process", "")} Until it is, a swap cannot be started or sent; reading and checking still work.`,
          })
        )
      );
    }

    if (ui.notice) {
      list.push(
        makeEl(
          "div",
          {
            id: "sol-notice-banner",
            class: `sol-banner ${ui.notice.kind || ""}`,
            role: ui.notice.kind === "danger" || ui.notice.kind === "warn" ? "alert" : "status",
          },
          makeEl("div", { class: "sol-banner-body", text: ui.notice.text })
        )
      );
    }

    return makeEl("div", { class: "sol-banners" }, ...list);
  }

  function renderAssetPickerCard() {
    const mainnetSelected = ui.config.profile === "sol-mainnet";
    const usdtDisabled = !mainnetSelected;
    const assetSel = makeEl(
      "select",
      {
        id: "sol-asset-select",
        class: "sol-select",
        name: "asset",
        onchange: (ev) => {
          applyAssetChange(ev.target.value);
          render();
        },
      },
      makeEl("option", { value: "sol", selected: ui.config.asset === "sol" ? true : null, text: "SOL" }),
      makeEl("option", { value: "usdc", selected: ui.config.asset === "usdc" ? true : null, text: "USDC (its issuer can freeze it)" }),
      usdtOffered() || ui.config.asset === "usdt"
        ? makeEl("option", {
            value: "usdt",
            selected: ui.config.asset === "usdt" ? true : null,
            disabled: usdtDisabled ? true : null,
            text: usdtDisabled ? "USDT (mainnet only)" : "USDT (its issuer can freeze it)",
          })
        : null
    );
    assetSel.value = ui.config.asset;

    return makeEl(
      "section",
      { class: "sol-card" },
      makeEl(
        "div",
        { class: "sol-card-head" },
        makeEl("h3", { text: "What you swap" }),
        makeEl("span", { class: "sol-pill", text: profileDisplay(ui.config.profile) })
      ),
      makeEl(
        "div",
        { class: "sol-form-grid" },
        makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-asset-select", text: "Coin to swap NOID for" }), assetSel)
      )
    );
  }

  function renderSettingsCard() {
    const mainnetSelected = ui.config.profile === "sol-mainnet";
    const profileSel = makeEl(
      "select",
      {
        id: "sol-profile-select",
        class: "sol-select",
        name: "profile",
        onchange: (ev) => {
          applyProfileChange(ev.target.value);
          render();
        },
      },
      ...profilesShown().map((p) => {
        const mainnetReady = ui.capabilities && ui.capabilities.mainnetBlocked === false;
        const label =
          p === "sol-devnet"
            ? "Test network: devnet"
            : p === "sol-rehearsal"
            ? "Test network: rehearsal, on this computer"
            : mainnetReady
            ? "Mainnet: real funds"
            : "Mainnet: not available in this build";
        return makeEl("option", { value: p, selected: ui.config.profile === p ? true : null, text: label });
      })
    );
    profileSel.value = ui.config.profile;

    const pinnedMainnetProg =
      ui.capabilities && ui.capabilities.profiles && ui.capabilities.profiles["sol-mainnet"] && ui.capabilities.profiles["sol-mainnet"].pinnedProgram;
    const progInput = makeEl("input", {
      id: "sol-program-id",
      class: "sol-input",
      type: "text",
      name: "program_id",
      value: ui.config.programId,
      readOnly: mainnetSelected ? true : null,
      placeholder: mainnetSelected ? (pinnedMainnetProg || "No pinned Mainnet program ID") : DEFAULT_DEVNET_PROGRAM_ID,
      oninput: (ev) => {
        if (ui.config.profile === "sol-mainnet") return;
        ui.config.programId = ev.target.value;
      },
    });
    progInput.value = ui.config.programId;

    const rpcInput = makeEl("input", {
      id: "sol-rpc-primary",
      class: "sol-input",
      type: "text",
      name: "sol_rpc",
      value: ui.config.rpc,
      placeholder: mainnetSelected ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com",
      oninput: (ev) => {
        ui.config.rpc = ev.target.value;
      },
    });
    rpcInput.value = ui.config.rpc;

    const rpc2Input = makeEl("input", {
      id: "sol-rpc-secondary",
      class: "sol-input",
      type: "text",
      name: "sol_rpc_2",
      value: ui.config.rpc2,
      placeholder: "A second Solana connection",
      oninput: (ev) => {
        ui.config.rpc2 = ev.target.value;
      },
    });
    rpc2Input.value = ui.config.rpc2;

    const noidRpcInput = makeEl("input", {
      id: "sol-noid-rpc",
      class: "sol-input",
      type: "text",
      name: "noid_rpc",
      value: ui.config.noidRpc,
      placeholder: "http://127.0.0.1:…",
      oninput: (ev) => {
        ui.config.noidRpc = ev.target.value;
      },
    });
    noidRpcInput.value = ui.config.noidRpc;

    const noidRpc2Input = makeEl("input", {
      id: "sol-noid-rpc-secondary",
      class: "sol-input",
      type: "text",
      name: "noid_rpc_2",
      value: ui.config.noidRpc2,
      placeholder: mainnetSelected ? "Second Parano1d node (required on mainnet)" : "A second Parano1d node (optional on testnets)",
      oninput: (ev) => {
        ui.config.noidRpc2 = ev.target.value;
      },
    });
    noidRpc2Input.value = ui.config.noidRpc2;

    const singleRpcChk = makeEl("input", {
      id: "sol-allow-single-rpc",
      type: "checkbox",
      name: "allow_single_rpc",
      checked: !mainnetSelected && ui.config.allowSingleRpc ? true : null,
      disabled: mainnetSelected ? true : null,
      onchange: (ev) => {
        ui.config.allowSingleRpc = Boolean(ev.target.checked);
      },
    });

    const plainHttpChk = makeEl("input", {
      id: "sol-allow-plain-http",
      type: "checkbox",
      name: "allow_plain_http",
      checked: !mainnetSelected && ui.config.allowPlainHttp ? true : null,
      disabled: mainnetSelected ? true : null,
      onchange: (ev) => {
        ui.config.allowPlainHttp = Boolean(ev.target.checked);
      },
    });

    const checkBtn = makeEl("button", {
      id: "sol-check-program-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onCheckProgram(),
      text: "Verify Program",
    });

    const mainnetNote = mainnetSelected
      ? "Mainnet uses real funds. Mainnet requires 2 distinct Solana connections and 2 distinct Parano1d connections."
      : "A test network: nothing here is real money.";

    return makeEl(
      "section",
      { class: "sol-card", id: "sol-adv" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "Solana network & connection" }), checkBtn),
      makeEl("p", { class: "sol-hint", text: mainnetNote }),
      makeEl("p", {
        id: "sol-session-note",
        class: "sol-hint",
        text: "Connection settings here apply for the current session only. To save a default Solana payout address across restarts, open Settings from the top menu.",
      }),
      makeEl(
        "div",
        { class: "sol-form-grid" },
        makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-profile-select", text: "Network" }), profileSel),
        makeEl(
          "div",
          { class: "sol-field full" },
          makeEl("label", { for: "sol-program-id", text: "Swap program (address)" }),
          progInput,
          mainnetSelected ? makeEl("span", { id: "sol-program-id-hint", class: "sol-hint", text: "Pinned on mainnet" }) : null
        ),
        makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-rpc-primary", text: "Solana connection 1" }), rpcInput),
        makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-rpc-secondary", text: "Solana connection 2" }), rpc2Input),
        makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-noid-rpc", text: "Parano1d connection 1" }), noidRpcInput),
        makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-noid-rpc-secondary", text: "Parano1d connection 2" }), noidRpc2Input)
      ),
      makeEl(
        "div",
        { class: "sol-check-row" },
        makeEl("label", { class: "sol-check" }, singleRpcChk, "Test networks only: allow a single Solana connection"),
        makeEl("label", { class: "sol-check" }, plainHttpChk, "Test networks only: allow a plain http connection on this computer")
      )
    );
  }

  function renderInvitationCard() {
    const codeArea = makeEl("textarea", {
      id: "sol-v3-code",
      class: "sol-textarea",
      name: "v3_code",
      placeholder: "Paste the code here (it starts with no1dinv1:)",
      oninput: (ev) => {
        ui.v3Input = ev.target.value;
      },
    });
    codeArea.value = ui.v3Input;

    const parseBtn = makeEl("button", {
      id: "sol-inv-parse-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy ? true : null,
      onclick: () => onParseV3(),
      text: "Read the code",
    });

    const mkEncInput = (id, name, label, placeholder, key) => {
      const inp = makeEl("input", {
        id,
        class: "sol-input",
        type: "text",
        name,
        placeholder,
        value: ui.encodeForm[key],
        oninput: (ev) => {
          ui.encodeForm[key] = ev.target.value;
        },
      });
      inp.value = ui.encodeForm[key];
      return makeEl("div", { class: "sol-field" }, makeEl("label", { for: id, text: label }), inp);
    };

    const encodeBtn = makeEl("button", {
      id: "sol-inv-encode-btn",
      type: "button",
      class: "sol-btn-primary",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onEncodeV3(),
      text: "Make and copy the invite code",
    });

    const copyCanonicalBtn = makeEl("button", {
      id: "sol-inv-copy-btn",
      type: "button",
      class: "btn ghost sm",
      onclick: () => copyString(ui.v3Box.code, "Invite code"),
      text: "Copy Code",
    });

    const canonicalBox = makeEl(
      "div",
      { id: "sol-inv-canonical-box", class: "sol-code-box", hidden: ui.v3Box.code ? null : true },
      makeEl("div", { class: "sol-kv-k", text: ui.v3Box.summary ? `Your invite code (${ui.v3Box.summary})` : "Your invite code" }),
      makeEl("div", { id: "sol-inv-canonical-text", class: "sol-code-text", text: ui.v3Box.code }),
      makeEl("div", { class: "sol-btn-row" }, copyCanonicalBtn)
    );

    return makeEl(
      "section",
      { class: "sol-card" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "Paste an invite code" }), parseBtn),
      makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-v3-code", text: "Partner's invite code" }), codeArea),
      canonicalBox,
      makeEl(
        "details",
        {
          class: "sol-adv",
          id: "sol-inv-encode-fold",
          open: ui.inviteEncodeOpen ? true : null,
          ontoggle: (ev) => {
            ui.inviteEncodeOpen = Boolean(ev && ev.target && ev.target.open);
          },
        },
        makeEl("summary", { text: "Or make an invite code (giving SOL/USDC for NOID)" }),
        makeEl("p", { class: "sol-hint", text: "Giving SOL or USDC and getting NOID? Fill in your own details here and send the code to the person who gives NOID." }),
        makeEl(
          "div",
          { class: "sol-form-grid" },
          mkEncInput("sol-enc-bob-noid", "enc_bob_noid", "Your NOID address (where you get NOID)", "NOID address", "bobNoid"),
          mkEncInput("sol-enc-bob-sol", "enc_bob_sol", "Your Solana address (where you send from)", "Solana address", "bobSol"),
          mkEncInput("sol-enc-noid-amt", "enc_noid_amt", "NOID amount (required)", "e.g. 10", "noidAmount"),
          mkEncInput("sol-enc-sol-amt", "enc_sol_amt", `${ui.config.asset.toUpperCase()} amount (required)`, "e.g. 0.1", "solAmount"),
          mkEncInput("sol-enc-mint", "enc_mint", "Token address (optional)", "Blank for the usual one", "mint")
        ),
        makeEl("div", { class: "sol-btn-row" }, encodeBtn)
      )
    );
  }

  function renderCreateCard() {
    const cf = ui.createForm;
    const isAlice = cf.role === "alice";
    const isBob = cf.role === "bob";
    const genKey = Boolean(cf.generateSolPubkey);
    const genNoidWallet = isAlice && Boolean(cf.generateNoidWallet);

    const roleSel = makeEl(
      "select",
      {
        id: "sol-create-role",
        class: "sol-select",
        name: "create_role",
        onchange: (ev) => {
          const nextRole = ev.target.value;
          ui.createForm.role = nextRole;
          if (nextRole === "bob") {
            ui.createForm.generateSolPubkey = false;
          } else {
            ui.createForm.generateSolPubkey = !ui.createForm.aliceReceiver.trim();
          }
          render();
        },
      },
      makeEl("option", { value: "alice", selected: isAlice ? true : null, text: `I give NOID and get ${ui.config.asset.toUpperCase()}` }),
      makeEl("option", { value: "bob", selected: isBob ? true : null, text: `I give ${ui.config.asset.toUpperCase()} and get NOID` })
    );
    roleSel.value = cf.role;

    const mkField = (id, name, label, placeholder, key, opts = {}) => {
      const inp = makeEl("input", {
        id,
        class: "sol-input",
        type: "text",
        name,
        placeholder,
        value: cf[key],
        disabled: opts.disabled ? true : null,
        oninput: (ev) => {
          ui.createForm[key] = ev.target.value;
        },
      });
      inp.value = cf[key];
      return makeEl("div", { class: opts.full ? "sol-field full" : "sol-field" }, makeEl("label", { for: id, text: label }), inp);
    };

    const bundleArea = makeEl("textarea", {
      id: "sol-create-bundle-json",
      class: "sol-textarea",
      name: "bundle_json",
      disabled: isAlice ? true : null,
      placeholder: isBob
        ? "Paste the contents of the other person's .bundle.json file"
        : "Not used when you give NOID",
      oninput: (ev) => {
        ui.createForm.bundleText = ev.target.value;
      },
    });
    bundleArea.value = cf.bundleText;

    const sealChk = makeEl("input", {
      id: "sol-create-seal-signing",
      type: "checkbox",
      name: "seal_throwaway_pubkey",
      checked: genKey ? true : null,
      onchange: (ev) => {
        ui.createForm.generateSolPubkey = Boolean(ev.target.checked);
        render();
      },
    });

    const noidWalletChk = isAlice
      ? makeEl("input", {
          id: "sol-create-noid-wallet",
          type: "checkbox",
          name: "generate_noid_wallet",
          checked: genNoidWallet ? true : null,
          onchange: (ev) => {
            ui.createForm.generateNoidWallet = Boolean(ev.target.checked);
            render();
          },
        })
      : null;

    const noidPayoutField =
      isAlice && genNoidWallet
        ? mkField(
            "sol-create-noid-payout",
            "noid_payout",
            "Your personal Parano1d payout address (o1...)",
            "o1... (where refunds and leftover NOID go)",
            "noidPayout",
            { full: true }
          )
        : null;

    const noidWalletBox = isAlice
      ? makeEl(
          "div",
          { id: "sol-create-noid-wallet-box", class: "sol-noid-wallet-opt" },
          makeEl(
            "label",
            { class: "sol-check", for: "sol-create-noid-wallet" },
            noidWalletChk,
            "Use built-in Parano1d swap wallet (recommended — 1-click funding, refund & sweep)"
          ),
          genNoidWallet
            ? makeEl("p", {
                class: "sol-hint",
                text: "Fresh swap wallet address will be generated automatically. Refunds and leftover NOID sweep to your payout address.",
              })
            : null,
          noidPayoutField
        )
      : null;

    const createBtn = makeEl("button", {
      id: "sol-create-submit",
      type: "button",
      class: "sol-btn-primary",
      disabled: ui.busy || isMainnetBlocked() ? true : null,
      onclick: () => onCreateSwap(),
      text: "Create Solana Swap",
    });

    const aliceRecvDisabled = isAlice && genKey;
    const bobSenderDisabled = isBob && genKey;
    const aliceNoidDisabled = isBob || genNoidWallet;

    const advTimingFold = makeEl(
      "details",
      {
        id: "sol-create-adv-timing",
        class: "sol-adv",
        open: ui.advTimingOpen ? true : null,
        ontoggle: (ev) => {
          ui.advTimingOpen = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Advanced timing & storage" }),
      makeEl(
        "div",
        { class: "sol-form-grid" },
        mkField("sol-create-hcreate", "h_create", "NOID block height (optional)", "Looked up for you if blank", "hCreate", { disabled: isBob }),
        mkField("sol-create-timelock", "timelock", "Refund time, as a Unix timestamp (optional)", "Only if you were given one", "timelock")
      ),
      makeEl("p", { class: "sol-hint", text: `Offline recovery data folder: ${SOL_DATA_FOLDER_SAY}` })
    );

    return makeEl(
      "section",
      { class: "sol-card" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "Start a Solana swap" })),
      makeEl(
        "div",
        { class: "sol-form-grid" },
        mkField("sol-create-id", "swap_id", "Swap name (optional)", "Made up if left blank", "id"),
        makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-create-role", text: "Your side" }), roleSel),
        mkField("sol-create-noid-amt", "noid_amount", "NOID amount", "10", "noidAmount"),
        mkField("sol-create-asset-amt", "sol_amount", `${ui.config.asset.toUpperCase()} amount`, "0.1", "solAmount"),
        mkField(
          "sol-create-alice-noid",
          "alice_noid",
          genNoidWallet
            ? "Your NOID address (made for you)"
            : isAlice
              ? "Your NOID address (required)"
              : "The other person's NOID address (from their file)",
          genNoidWallet
            ? "Fresh swap wallet address will be generated automatically"
            : isAlice
              ? "Your NOID address"
              : "Filled in from their file",
          "aliceNoid",
          { disabled: aliceNoidDisabled }
        ),
        mkField("sol-create-bob-noid", "bob_noid", isBob ? "Your NOID address" : "The other person's NOID address", isBob ? "Your NOID address" : "Their NOID address", "bobNoid"),
        mkField(
          "sol-create-alice-recv",
          "alice_receiver",
          aliceRecvDisabled ? "Your Solana address (made for you)" : isAlice ? "Your Solana address (required)" : "The other person's Solana address (optional)",
          aliceRecvDisabled ? "Made for you (box below)" : "Solana address",
          "aliceReceiver",
          { disabled: aliceRecvDisabled }
        ),
        mkField(
          "sol-create-bob-sender",
          "bob_sender",
          bobSenderDisabled ? "Your Solana address (made for you)" : isBob ? "Your Solana address (required)" : "The other person's Solana address (required)",
          bobSenderDisabled ? "Made for you (box below)" : "Solana address",
          "bobSender",
          { disabled: bobSenderDisabled }
        )
      ),
      noidWalletBox,
      makeEl(
        "div",
        { class: "sol-field full" },
        makeEl("label", {
          for: "sol-create-bundle-json",
          text: isBob ? "The other person's file (paste its contents)" : `The other person's file (only when you give ${ui.config.asset.toUpperCase()})`,
        }),
        bundleArea
      ),
      advTimingFold,
      makeEl("label", { class: "sol-check" }, sealChk, "Make a fresh Solana address for this swap (its key stays sealed on this computer)"),
      makeEl(
        "p",
        { id: "sol-create-key-warn", class: "sol-hint", role: "note", text: SOL_KEY_BACKUP_SAY }
      ),
      makeEl("div", { class: "sol-btn-row" }, createBtn)
    );
  }

  function renderSwapListCard() {
    const items = [];
    if (!ui.swaps.length) {
      items.push(makeEl("p", { class: "sol-hint", text: ui.loading ? "Loading Solana swaps..." : "No Solana swaps yet." }));
    } else {
      for (const sw of ui.swaps) {
        if (!sw || typeof sw !== "object") continue;
        if (sw.error) {
          items.push(makeEl("div", { class: "sol-banner danger" }, makeEl("div", { class: "sol-banner-body", text: `${sw.id || sw.file}: ${sw.error}` })));
          continue;
        }
        const selected = ui.selectedSwapId === sw.id;
        const stg = describeSolStage(sw);
        const phasePillCls =
          sw.phase === "settled" || sw.phase === "done"
            ? "sol-pill ok"
            : sw.phase === "lost"
              ? "sol-pill danger"
              : stg.isYourMove
                ? "sol-pill warn"
                : "sol-pill";
        const itemCls = [
          "sol-swap-item",
          selected ? "selected" : "",
          stg.isYourMove ? "needs-you" : "",
        ].filter(Boolean).join(" ");

        items.push(
          makeEl(
            "button",
            {
              type: "button",
              class: itemCls,
              onclick: () => {
                ui.selectedSwapId = sw.id;
                ui.selectedSwap = sw;
                resetPerSwapState(sw.id);
                syncActionFromNext(sw);
                loadSwapDetail(sw.id).then(() => render()).catch(() => render());
                render();
              },
            },
            makeEl(
              "div",
              { class: "sol-swap-item-top" },
              makeEl("span", { class: "sol-swap-id", text: sw.id }),
              makeEl("span", { class: phasePillCls, text: phaseDisplay(sw.phase) })
            ),
            makeEl(
              "div",
              { class: "sol-btn-row" },
              makeEl("span", { class: "sol-pill", text: sw.role === "alice" ? "You give NOID" : `You give ${sw.symbol || String(sw.asset || "").toUpperCase()}` }),
              makeEl("span", { class: assetPillClass(sw.asset) }, mark(String(sw.asset || "").toLowerCase()), sw.symbol || String(sw.asset || "").toUpperCase())
            ),
            makeEl(
              "div",
              { class: "sol-swap-meta" },
              makeEl("span", { text: `${sw.noidAmount} NOID ↔ ${sw.solAmount} ${sw.symbol || String(sw.asset || "").toUpperCase()}` }),
              makeEl("span", { text: profileDisplay(sw.profile) })
            )
          )
        );
      }
    }

    return makeEl(
      "section",
      { class: "sol-card" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: `Your Solana swaps (${ui.swaps.length})` })),
      makeEl("div", { id: "sol-swap-list", class: "sol-swap-list" }, ...items)
    );
  }

  function openActionReviewFor(swap, actionId) {
    if (!swap) return;
    ui.opForm.action = actionId;
    ui.opForm.typedConfirm = "";
    const exp = expectedConfirmForActive();
    ui.reviewKey = exp ? `${swap.id}|${actionId}|${exp}` : "";
    const stage = describeSolStage(swap);
    if (stage.primaryKind !== "review") {
      ui.detailsOpen = true;
    }
    render();
  }

  function renderFundNoidBox(swap) {
    const fn = swap && swap.fundNoid;
    const hasManagedWallet = Boolean(swap && swap.hasNoidWallet === true);
    if (!fn && !hasManagedWallet) return null;
    const isAliceInitial = swap.role === "alice" && (swap.phase === "created" || swap.phase === "init" || swap.phase === "ready");

    if (hasManagedWallet) {
      const sameSwap = ui.noidBalance && ui.noidBalance.swapId === swap.id;
      const balLoading = Boolean(sameSwap && ui.noidBalance.loading);
      const bal = sameSwap ? ui.noidBalance.data : null;
      const balErr = sameSwap ? ui.noidBalance.error : "";
      const blocked = isSwapMainnetBlocked(swap);
      const apArmed = isSwapAutopilotArmed(swap);
      const kv = (k, v) =>
        makeEl("div", { class: "sol-kv-item" }, makeEl("span", { class: "sol-kv-k", text: k }), makeEl("span", { class: "sol-kv-v", text: v || "—" }));

      const walletAddr = typeof swap.noidWalletAddress === "string" ? swap.noidWalletAddress : "";
      const payoutAddr = typeof swap.noidPayout === "string" ? swap.noidPayout : "";

      let balanceNode = null;
      if (balErr) {
        balanceNode = makeEl(
          "div",
          { id: "sol-noid-balance-box", class: "sol-banner danger", role: "alert" },
          makeEl("div", { class: "sol-banner-body", text: balErr })
        );
      } else if (bal) {
        const covers = bal.deposit_covers === true;
        const confirmed = bal.deposit_confirmed === true;
        const confs = Number.isFinite(Number(bal.deposit_confirmations)) ? Number(bal.deposit_confirmations) : 0;
        const confsReq =
          Number.isFinite(Number(bal.deposit_confirmations_required)) && Number(bal.deposit_confirmations_required) > 0
            ? Number(bal.deposit_confirmations_required)
            : 2;
        const plainNoid = bal.plain_noid ?? "0";
        const neededNoid = bal.needed_noid ?? "0";
        const shortfallNoid = bal.shortfall_noid ?? "0";

        let statusCls = "sol-pill warn";
        let statusText = `Shortfall: ${shortfallNoid} NOID`;
        if (covers && confirmed) {
          statusCls = "sol-pill ok";
          statusText = "NOID deposit ready ✓";
        } else if (covers && !confirmed) {
          statusCls = "sol-pill warn";
          statusText =
            bal.deposit_first_seen_tip === null || (bal.deposit_first_seen_tip === undefined && confs === 0)
              ? `Deposit detected — waiting to start ${confsReq}-block confirmation`
              : `Confirming (${confs} / ${confsReq} blocks)`;
        }

        balanceNode = makeEl(
          "div",
          { id: "sol-noid-balance-box", class: "sol-noid-balance-box", role: "status" },
          makeEl(
            "div",
            { class: "sol-plan-title-row" },
            makeEl("span", { id: "sol-noid-balance-status", class: statusCls, text: statusText }),
            bal.contract_funded === true ? makeEl("span", { class: "sol-pill ok", text: "Contract funded" }) : null
          ),
          makeEl(
            "div",
            { class: "sol-kv" },
            kv("Available NOID", `${plainNoid} NOID`),
            kv("Required NOID", `${neededNoid} NOID`),
            !covers ? kv("Shortfall", `${shortfallNoid} NOID`) : null,
            bal.has_pending_record === true ? kv("Wallet status", "Pending transaction in flight") : null
          ),
          Array.isArray(bal.warnings) && bal.warnings.length
            ? makeEl("p", { class: "sol-hint", text: bal.warnings.join(" | ") })
            : null
        );
      }

      const checkBalBtn = makeEl("button", {
        id: "sol-noid-balance-btn",
        type: "button",
        class: "btn ghost sm",
        disabled: ui.busy || balLoading || blocked ? true : null,
        onclick: () => onCheckNoidBalance(),
        text: balLoading ? "Checking…" : "Check NOID balance",
      });

      const quickRefundBtn =
        !isAliceInitial && swap.phase !== "settled" && swap.phase !== "done"
          ? makeEl("button", {
              id: "sol-noid-quick-refund-btn",
              type: "button",
              class: "btn ghost sm",
              disabled: ui.busy || blocked || apArmed ? true : null,
              onclick: () => openActionReviewFor(swap, "refund_noid"),
              text: "Refund NOID",
            })
          : null;

      const quickSweepBtn = payoutAddr
        ? makeEl("button", {
            id: "sol-noid-quick-sweep-btn",
            type: "button",
            class: "btn ghost sm",
            disabled: ui.busy || blocked || apArmed ? true : null,
            onclick: () => openActionReviewFor(swap, "sweep_noid"),
            text: "Sweep leftover NOID to payout",
          })
        : null;

      const contractDetailsFold = fn
        ? makeEl(
            "details",
            { id: "sol-fundnoid-contract-fold", class: "sol-adv" },
            makeEl("summary", { text: "Contract deposit details (advanced reference)" }),
            makeEl("div", { class: "sol-kv-k", text: "Contract deposit address (Parano1d o1... address)" }),
            makeEl(
              "div",
              { class: "sol-copy-row" },
              makeEl("div", { id: "sol-fundnoid-root", class: "sol-mono-val", text: fn.contractRoot }),
              makeEl("button", {
                id: "sol-copy-fundnoid-root",
                type: "button",
                class: "btn ghost sm",
                onclick: () => copyString(fn.contractRoot, "Contract deposit address"),
                text: "Copy",
              })
            ),
            makeEl("div", { class: "sol-kv-k", text: `Exact NOID amount (${fn.amountNoid} NOID; max fee ${fn.maxFeeNoid} NOID)` }),
            makeEl(
              "div",
              { class: "sol-copy-row" },
              makeEl("div", { id: "sol-fundnoid-amount", class: "sol-mono-val", text: fn.amountMicronoid }),
              makeEl("button", {
                id: "sol-copy-fundnoid-amount",
                type: "button",
                class: "btn ghost sm",
                onclick: () => copyString(fn.amountMicronoid, "Exact NOID amount"),
                text: "Copy",
              })
            )
          )
        : null;

      return makeEl(
        "div",
        { id: "sol-fundnoid-card", class: isAliceInitial ? "sol-fundnoid" : "sol-fundnoid reference" },
        makeEl(
          "div",
          { class: "sol-plan-head" },
          makeEl("div", {
            class: "sol-banner-title",
            text: isAliceInitial
              ? "Built-in Parano1d swap wallet — deposit NOID to start"
              : "Built-in Parano1d swap wallet",
          }),
          makeEl("span", { class: "sol-pill ok", text: "1-click NOID wallet" })
        ),
        makeEl("p", {
          class: "sol-hint",
          text: isAliceInitial
            ? "Send NOID from your personal Parano1d wallet to your swap wallet address below (plus a small fee buffer), wait for 2 block confirmations, then fund the contract in 1 click."
            : "This swap holds a built-in Parano1d swap wallet for 1-click funding, post-deadline refunds, and sweeping leftover NOID to your payout address.",
        }),
        walletAddr ? makeEl("div", { class: "sol-kv-k", text: "Your Parano1d swap wallet deposit address (o1...)" }) : null,
        walletAddr
          ? makeEl(
              "div",
              { class: "sol-copy-row" },
              makeEl("div", { id: "sol-noid-wallet-address", class: "sol-mono-val", text: walletAddr }),
              makeEl("button", {
                id: "sol-copy-noid-wallet-address",
                type: "button",
                class: "btn ghost sm",
                onclick: () => copyString(walletAddr, "Parano1d swap wallet address"),
                text: "Copy",
              })
            )
          : null,
        walletAddr && isAliceInitial && !swap.isTerminal
          ? renderQrControl("noid-wallet", walletAddr, "Parano1d swap wallet QR", swap.id, {
              chain: "noid",
              defaultOpen: true,
              amountText: swap.noidAmount ? `Send at least ${swap.noidAmount} NOID (+ small fee buffer)` : "",
            })
          : null,
        payoutAddr
          ? makeEl(
              "div",
              { class: "sol-field full" },
              makeEl("div", { class: "sol-kv-k", text: "Pinned Parano1d payout address (refunds & sweeps)" }),
              makeEl("div", { id: "sol-noid-payout-address", class: "sol-mono-val", text: payoutAddr })
            )
          : makeEl("p", { class: "sol-hint", text: "No Parano1d payout address pinned on this swap." }),
        makeEl("div", { class: "sol-btn-row" }, checkBalBtn, quickRefundBtn, quickSweepBtn),
        balanceNode,
        contractDetailsFold
      );
    }

    const box = makeEl(
      "div",
      { id: "sol-fundnoid-card", class: isAliceInitial ? "sol-fundnoid" : "sol-fundnoid reference" },
      makeEl("div", {
        class: "sol-banner-title",
        text: isAliceInitial
          ? "Deposit NOID from your Parano1d wallet"
          : "NOID contract deposit details (for reference)",
      }),
      makeEl("p", {
        class: "sol-hint",
        text:
          fn.instruction ||
          fn.note ||
          (isAliceInitial
            ? "This swap file holds no NOID wallet. Send the NOID yourself from your Parano1d wallet app to the contract deposit address with the exact NOID amount below, then refresh progress."
            : "The other person sends the NOID from their own Parano1d wallet to the contract deposit address with the exact NOID amount below."),
      }),
      makeEl("div", { class: "sol-kv-k", text: "Contract deposit address (Parano1d o1... address)" }),
      makeEl(
        "div",
        { class: "sol-copy-row" },
        makeEl("div", { id: "sol-fundnoid-root", class: "sol-mono-val", text: fn.contractRoot }),
        makeEl("button", {
          id: "sol-copy-fundnoid-root",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(fn.contractRoot, "Contract deposit address"),
          text: "Copy",
        })
      ),
      isAliceInitial && !swap.isTerminal
        ? renderQrControl("noid-root", fn.contractRoot, "NOID contract deposit address", swap.id, {
            chain: "noid",
            defaultOpen: true,
            amountText: fn.amountNoid
              ? `Send exact amount: ${fn.amountNoid} NOID`
              : swap.noidAmount
                ? `Send exact amount: ${swap.noidAmount} NOID`
                : "",
          })
        : null,
      makeEl("div", { class: "sol-kv-k", text: `Exact NOID amount (${fn.amountNoid} NOID; max fee ${fn.maxFeeNoid} NOID)` }),
      makeEl(
        "div",
        { class: "sol-copy-row" },
        makeEl("div", { id: "sol-fundnoid-amount", class: "sol-mono-val", text: fn.amountMicronoid }),
        makeEl("button", {
          id: "sol-copy-fundnoid-amount",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(fn.amountMicronoid, "Exact NOID amount"),
          text: "Copy",
        })
      )
    );
    if (isAliceInitial) return box;
    return makeEl(
      "details",
      { class: "sol-adv", id: "sol-fundnoid-fold" },
      makeEl("summary", { text: "NOID contract deposit details" }),
      box
    );
  }

  function renderStepper(swap) {
    const stepper = deriveSolStepper(swap);
    return makeEl(
      "ol",
      { id: "sol-stepper", class: "sol-stepper", "aria-label": "Swap progress" },
      ...stepper.steps.map((st) =>
        makeEl(
          "li",
          {
            class: `sol-step ${st.state}`,
            "data-step": String(st.num),
            "data-state": st.state,
            "aria-current": st.state === "current" ? "step" : null,
          },
          makeEl("span", { class: "sol-step-num", text: `${st.num}.` }),
          makeEl("span", { class: "sol-step-label", text: st.label })
        )
      )
    );
  }

  function renderStageAlertStrip(swap) {
    const items = [];
    if (swap.profile === "sol-mainnet" && !isSwapMainnetBlocked(swap)) {
      items.push(
        makeEl(
          "div",
          { class: "sol-alert-item" },
          makeEl("span", { class: "sol-alert-tag mainnet", text: "Mainnet active" }),
          makeEl("span", { text: "Real funds on Solana mainnet — double-check amounts and addresses before sending." })
        )
      );
    }
    if (swap.asset === "usdc" || swap.asset === "usdt") {
      const issuer = swap.asset === "usdc" ? "Circle" : "Tether";
      const stageOwnsFreezeId = !offerUi.on && ui.activeTab === "swaps";
      items.push(
        makeEl(
          "div",
          { id: stageOwnsFreezeId ? "sol-freeze-banner" : null, class: "sol-alert-item", role: stageOwnsFreezeId ? "alert" : null },
          makeEl("span", {
            class: swap.asset === "usdt" ? "sol-alert-tag freeze-usdt" : "sol-alert-tag freeze",
            text: `${swap.symbol || swap.asset.toUpperCase()} issuer notice`,
          }),
          makeEl("span", { text: `${issuer} holds freeze/clawback authority on Solana. Native SOL has no issuer freeze risk.` })
        )
      );
    }
    if (swap.hasSolKey) {
      items.push(
        makeEl(
          "div",
          { class: "sol-alert-item" },
          makeEl("span", { class: "sol-alert-tag backup", text: "Key backup" }),
          makeEl("span", { text: "Save an encrypted backup (.no1dbackup) below. Back up this swap's Solana key file from your app data folder as well for offline recovery." })
        )
      );
    }
    if (!items.length) return null;
    const hasRisk = swap.profile === "sol-mainnet" || swap.asset === "usdc" || swap.asset === "usdt";
    return makeEl(
      "div",
      { id: "sol-stage-alerts", class: hasRisk ? "sol-alert-strip has-risk" : "sol-alert-strip", role: "note" },
      ...items
    );
  }

  function formatAutopilotStep(step) {
    const s = String(step || "").trim().toLowerCase();
    if (!s) return "";
    const map = {
      armed: "Armed — watching swap",
      selftest: "Safety self-check passed",
      waiting_deposit: "Waiting for deposit",
      waiting_noid_deposit: "Waiting for NOID swap wallet deposit",
      waiting_lock_sync: "Waiting for escrow lock confirmation",
      waiting_rpc: "Waiting for RPC connection",
      waiting_confirmation: "Waiting for on-chain confirmation",
      fund_noid: "Funded NOID contract",
      refund_noid: "Refunded NOID to swap wallet",
      sweep_noid: "Swept leftover NOID to payout",
      lock: "Locked on Solana",
      claim: "Claimed on Solana",
      claim_noid: "Claimed NOID",
      claim_noid_manual: "Waiting for manual NOID claim",
      sweep_spl: "Swept token to personal wallet",
      sweep_sol: "Swept SOL to personal wallet",
      swept_done: "Auto-sweep complete",
      done: "Swap complete",
    };
    if (Object.prototype.hasOwnProperty.call(map, s)) return map[s];
    return s.replace(/_/g, " ");
  }

  function renderDepositPlanCard(swap) {
    if (!swap || isSwapTerminal(swap)) return null;
    const sameSwap = ui.depositPlan && ui.depositPlan.swapId === swap.id;
    const loading = Boolean(sameSwap && ui.depositPlan.loading);
    const plan = sameSwap ? ui.depositPlan.plan : null;
    const errText = sameSwap ? ui.depositPlan.error : "";
    const sym = swap.symbol || String(swap.asset || "SOL").toUpperCase();
    const kv = (k, v) =>
      makeEl("div", { class: "sol-kv-item" }, makeEl("span", { class: "sol-kv-k", text: k }), makeEl("span", { class: "sol-kv-v", text: v || "—" }));

    const checkBtn = makeEl("button", {
      id: "sol-deposit-plan-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || loading || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onCheckDepositPlan(),
      text: loading ? "Checking…" : "Check balance & fees",
    });

    const statusBadge = plan
      ? makeEl("span", {
          id: "sol-deposit-plan-status",
          class: plan.ready === true ? "sol-pill ok" : "sol-pill warn",
          text: plan.ready === true ? "Deposit ready ✓" : "Shortfall",
        })
      : null;

    const kids = [
      makeEl(
        "div",
        { class: "sol-plan-head" },
        makeEl("div", { class: "sol-plan-title-row" }, makeEl("span", { class: "sol-deposit-title", text: "Solana deposit check" }), statusBadge),
        checkBtn
      ),
    ];

    if (errText) {
      kids.push(
        makeEl(
          "div",
          { id: "sol-deposit-plan-error", class: "sol-banner danger", role: "alert" },
          makeEl("div", { class: "sol-banner-body", text: errText })
        )
      );
    }

    if (plan) {
      const solReq = plan.sol_required_sol ?? plan.sol_required ?? "0";
      const solBal = plan.sol_balance_sol ?? plan.sol_balance ?? "0";
      const solShort = plan.sol_shortfall_sol ?? plan.sol_shortfall ?? "0";
      const solShortLamports = String(plan.sol_shortfall_lamports ?? "0");
      const tokReq = plan.token_required_display ?? plan.token_required ?? "0";
      const tokBal = plan.token_balance_display ?? plan.token_balance ?? "0";
      const tokShort = plan.token_shortfall_display ?? plan.token_shortfall ?? "0";
      const tokShortUnits = String(plan.token_shortfall_units ?? "0");
      const isSpl = swap.asset === "usdc" || swap.asset === "usdt" || (plan.asset && String(plan.asset).toLowerCase() !== "sol");
      const showTokenRow = Boolean(
        isSpl &&
          (String(plan.token_required_units || "0") !== "0" ||
            tokShortUnits !== "0" ||
            String(plan.token_balance_units || "0") !== "0" ||
            Number(tokReq) > 0 ||
            Number(tokShort) > 0 ||
            Number(tokBal) > 0)
      );

      if (plan.ready !== true) {
        const missing = [];
        if (solShortLamports !== "0" || Number(solShort) > 0) missing.push(`${solShort} SOL`);
        if (showTokenRow && (tokShortUnits !== "0" || Number(tokShort) > 0)) missing.push(`${tokShort} ${sym}`);
        const shortText = plan.ata_frozen
          ? `Token account is frozen by the ${sym} issuer and cannot transfer.`
          : missing.length
            ? `Missing ${missing.join(" and ")} on your Solana deposit address.`
            : "Deposit balance does not yet cover the required amount, rent, and fees.";
        kids.push(
          makeEl(
            "div",
            { id: "sol-deposit-plan-shortfall", class: "sol-plan-shortfall", role: "status" },
            makeEl("span", { text: shortText })
          )
        );
      }

      kids.push(
        makeEl(
          "div",
          { class: "sol-kv" },
          kv("SOL required", `${solReq} SOL`),
          kv("SOL balance", `${solBal} SOL`),
          showTokenRow ? kv(`${sym} required`, `${tokReq} ${sym}`) : null,
          showTokenRow ? kv(`${sym} balance`, `${tokBal} ${sym}`) : null
        )
      );

      if (Array.isArray(plan.breakdown) && plan.breakdown.length > 0) {
        kids.push(
          makeEl(
            "table",
            { id: "sol-deposit-plan-breakdown", class: "sol-plan-table", "aria-label": "Deposit and rent breakdown" },
            makeEl(
              "thead",
              {},
              makeEl("tr", {}, makeEl("th", { scope: "col", text: "Item" }), makeEl("th", { scope: "col", class: "sol-plan-num", text: "Amount (SOL)" }))
            ),
            makeEl(
              "tbody",
              {},
              ...plan.breakdown.map((row) =>
                makeEl(
                  "tr",
                  {},
                  makeEl("td", { text: String((row && row.label) || "") }),
                  makeEl("td", { class: "sol-plan-num", text: `${String((row && row.sol) ?? "0")} SOL` })
                )
              )
            )
          )
        );
      }

      if (Array.isArray(plan.warnings) && plan.warnings.length > 0) {
        kids.push(makeEl("p", { class: "sol-hint", text: plan.warnings.join(" | ") }));
      }
      if (plan.checked_at) {
        kids.push(makeEl("p", { class: "sol-hint", text: `Checked at ${plan.checked_at}` }));
      }
    } else if (!errText) {
      kids.push(
        makeEl("p", {
          class: "sol-hint",
          text: "Check whether your Solana address has enough balance for the swap amount, account setup, and network fees.",
        })
      );
    }

    return makeEl("div", { id: "sol-deposit-plan-card", class: "sol-deposit-plan-card" }, ...kids);
  }

  function renderAutopilotCard(swap) {
    if (!swap) return null;
    if (ui.autopilotForm.swapId !== swap.id) {
      ui.autopilotForm = { swapId: swap.id, open: false, statements: {}, typedAmount: "", autoSweep: false, sweepTo: "" };
    }
    const sameSwap = ui.autopilot && ui.autopilot.swapId === swap.id;
    const ap = sameSwap ? ui.autopilot.data : null;
    const errText = sameSwap ? ui.autopilot.error : "";
    if (!ap && !errText) return null;

    const kv = (k, v) =>
      makeEl("div", { class: "sol-kv-item" }, makeEl("span", { class: "sol-kv-k", text: k }), makeEl("span", { class: "sol-kv-v", text: v || "—" }));

    const isArmed = Boolean(ap && ap.armed === true && ap.valid !== false);
    const needsYou = Boolean(ap && ap.needs_you === true);
    const stoppedReason = ap && !isArmed && typeof ap.invalid_reason === "string" && ap.invalid_reason.trim() ? ap.invalid_reason.trim() : "";

    let pillCls = "sol-pill";
    let pillText = "Manual mode";
    let cardStateCls = "";
    if (needsYou) {
      pillCls = "sol-pill warn";
      pillText = "Needs attention";
      cardStateCls = "is-needs-you";
    } else if (isArmed) {
      pillCls = "sol-pill ok";
      pillText = "Autopilot ON";
      cardStateCls = "is-armed";
    } else if (stoppedReason) {
      pillCls = "sol-pill danger";
      pillText = "Autopilot stopped";
      cardStateCls = "is-stopped";
    }

    const kids = [
      makeEl(
        "div",
        { class: "sol-ap-head" },
        makeEl("span", { class: "sol-deposit-title", text: "Autopilot" }),
        makeEl("span", { id: "sol-autopilot-status", class: pillCls, text: pillText })
      ),
    ];

    if (errText) {
      kids.push(
        makeEl(
          "div",
          { id: "sol-autopilot-error", class: "sol-banner danger", role: "alert" },
          makeEl("div", { class: "sol-banner-body", text: errText })
        )
      );
    }

    if (ap) {
      if (needsYou) {
        kids.push(
          makeEl(
            "div",
            { id: "sol-autopilot-needs-you", class: "sol-banner warn", role: "alert" },
            makeEl("div", { class: "sol-banner-title", text: "Autopilot paused — needs your attention" }),
            makeEl("div", {
              class: "sol-banner-body",
              text: ap.needs_you_reason || "An automated step paused for review. Check chain state before continuing.",
            }),
            makeEl(
              "div",
              { class: "sol-btn-row" },
              makeEl("button", {
                id: "sol-autopilot-clear-btn",
                type: "button",
                class: "btn sm",
                disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
                onclick: () => onAutopilotClearNeedsYou(),
                text: "I have dealt with it",
              })
            )
          )
        );
      }

      if (stoppedReason) {
        kids.push(
          makeEl(
            "div",
            { id: "sol-autopilot-invalid", class: "sol-banner danger", role: "alert" },
            makeEl("div", { class: "sol-banner-title", text: "Autopilot stopped" }),
            makeEl("div", { class: "sol-banner-body", text: stoppedReason })
          )
        );
      }

      if (isArmed) {
        const armedFacts = [];
        if (ap.last_step) armedFacts.push(kv("Last step", formatAutopilotStep(ap.last_step)));
        if (ap.auto_sweep && ap.sweep_to) {
          armedFacts.push(kv("Solana auto-sweep", ap.sweep_to));
        } else {
          armedFacts.push(kv("Solana auto-sweep", "Off (manual sweep after completion)"));
        }
        if (swap.hasNoidWallet && swap.noidPayout) {
          armedFacts.push(kv("NOID auto-sweep", swap.noidPayout));
        }
        if (ap.last_tick_at) {
          const tsSec = Number(ap.last_tick_at) > 1e12 ? Math.floor(Number(ap.last_tick_at) / 1000) : Number(ap.last_tick_at);
          if (Number.isFinite(tsSec) && tsSec > 0) armedFacts.push(kv("Last checked", fmtClock(tsSec)));
        }
        kids.push(makeEl("div", { class: "sol-kv" }, ...armedFacts));
        if (ap.last_error && !needsYou) {
          kids.push(makeEl("p", { class: "sol-hint", text: `Last note: ${ap.last_error}` }));
        }
        kids.push(
          makeEl(
            "div",
            { class: "sol-btn-row" },
            makeEl("button", {
              id: "sol-autopilot-disarm-btn",
              type: "button",
              class: "btn sm",
              disabled: ui.busy ? true : null,
              onclick: () => onAutopilotDisarm(),
              text: "Turn off Autopilot",
            })
          )
        );
      } else {
        kids.push(
          makeEl("p", {
            class: "sol-hint",
            text: isSwapTerminal(swap)
              ? "This swap is finished. Autopilot is off."
              : "Background watcher active — checks swap progress automatically without sending funds.",
          })
        );
        if (!isSwapTerminal(swap)) {
          const reqStmts = effectiveAutopilotStatements(ap);
          const stmtNodes = reqStmts.map((st) => {
            const cb = makeEl("input", {
              id: `sol-ap-stmt-${st.id}`,
              type: "checkbox",
              name: `ap_stmt_${st.id}`,
              checked: ui.autopilotForm.statements[st.id] === true ? true : null,
              onchange: (ev) => {
                ui.autopilotForm.statements[st.id] = Boolean(ev.target.checked);
                syncAutopilotArmButton(swap, ap);
              },
            });
            return makeEl("label", { class: "sol-check sol-ap-stmt", for: `sol-ap-stmt-${st.id}` }, cb, makeEl("span", { text: st.text }));
          });

          const expectedTyped = typeof ap.expected_typed === "string" && ap.expected_typed.trim() ? ap.expected_typed.trim() : "";
          const typedInp = makeEl("input", {
            id: "sol-ap-typed",
            class: "sol-input",
            type: "text",
            name: "ap_typed_amount",
            value: ui.autopilotForm.typedAmount,
            placeholder: expectedTyped || "Type exact amount",
            autocomplete: "off",
            spellcheck: "false",
            oninput: (ev) => {
              ui.autopilotForm.typedAmount = ev.target.value;
              syncAutopilotArmButton(swap, ap);
            },
          });
          typedInp.value = ui.autopilotForm.typedAmount;

          const autoSweepEnabled = Boolean(ui.autopilotForm.autoSweep);
          const autoSweepChk = makeEl("input", {
            id: "sol-ap-autosweep",
            type: "checkbox",
            name: "ap_auto_sweep",
            checked: autoSweepEnabled ? true : null,
            disabled: swap.hasSolKey === false ? true : null,
            onchange: (ev) => {
              ui.autopilotForm.autoSweep = Boolean(ev.target.checked);
              ui.autopilotForm.open = true;
              render();
            },
          });
          const sweepToInp = makeEl("input", {
            id: "sol-ap-sweep-to",
            class: "sol-input",
            type: "text",
            name: "ap_sweep_to",
            value: ui.autopilotForm.sweepTo,
            placeholder: "Your personal Solana address (Base58)",
            autocomplete: "off",
            spellcheck: "false",
            disabled: autoSweepEnabled && swap.hasSolKey !== false ? null : true,
            oninput: (ev) => {
              ui.autopilotForm.sweepTo = ev.target.value;
              syncAutopilotArmButton(swap, ap);
            },
          });
          sweepToInp.value = ui.autopilotForm.sweepTo;

          const sweepToField = makeEl(
            "div",
            { class: "sol-field full", hidden: autoSweepEnabled && swap.hasSolKey !== false ? null : true },
            makeEl("label", { for: "sol-ap-sweep-to", text: "Destination Solana wallet address" }),
            sweepToInp
          );

          const armBtn = makeEl("button", {
            id: "sol-autopilot-arm-btn",
            type: "button",
            class: "sol-btn-primary",
            disabled: !canArmAutopilot(swap, ap) ? true : null,
            onclick: () => onAutopilotArm(),
            text: "Turn on Autopilot",
          });

          kids.push(
            makeEl(
              "details",
              {
                id: "sol-autopilot-setup",
                class: "sol-ap-setup",
                open: ui.autopilotForm.open ? true : null,
                ontoggle: (ev) => {
                  ui.autopilotForm.open = Boolean(ev && ev.target && ev.target.open);
                },
              },
              makeEl("summary", { text: "Turn on Autopilot" }),
              makeEl(
                "div",
                { class: "sol-ap-setup-body" },
                makeEl("p", {
                  class: "sol-hint",
                  text: "Terms-bound approval: each step runs a dry-run first and stops immediately if anything is unclear.",
                }),
                stmtNodes.length ? makeEl("div", { class: "sol-ap-stmts" }, ...stmtNodes) : null,
                makeEl(
                  "div",
                  { class: "sol-field full" },
                  makeEl("label", { for: "sol-ap-typed", text: "Type the exact amount to confirm" }),
                  expectedTyped
                    ? makeEl("div", { id: "sol-ap-expected", class: "sol-ap-expected", text: `Expected: ${expectedTyped}` })
                    : null,
                  typedInp
                ),
                swap.hasSolKey !== false
                  ? makeEl(
                      "div",
                      { class: "sol-ap-sweep-opt" },
                      makeEl("label", { class: "sol-check", for: "sol-ap-autosweep" }, autoSweepChk, "Auto-sweep funds to my personal Solana wallet when finished"),
                      sweepToField
                    )
                  : null,
                swap.hasNoidWallet && swap.noidPayout
                  ? makeEl("p", {
                      id: "sol-ap-noid-sweep-note",
                      class: "sol-hint",
                      text: `Built-in Parano1d swap wallet will also automatically sweep remaining/refunded NOID back to your pinned payout address (${swap.noidPayout}) when the swap ends.`,
                    })
                  : null,
                makeEl("div", { class: "sol-btn-row" }, armBtn)
              )
            )
          );
        }
      }
    }

    return makeEl("div", { id: "sol-autopilot-card", class: `sol-autopilot-card ${cardStateCls}`.trim() }, ...kids);
  }

  function renderLogPre() {
    const cls = ui.log.kind === "ok" ? "sol-log ok" : ui.log.kind === "err" ? "sol-log err" : "sol-log";
    return makeEl("pre", { id: "sol-log", class: cls, text: ui.log.text });
  }

  function renderInspectorCard() {
    const swap = ui.selectedSwap;
    if (!swap) {
      return makeEl(
        "section",
        { id: "sol-inspector", class: "sol-card" },
        makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "Active Solana swap" })),
        makeEl(
          "div",
          { class: "sol-empty-cta" },
          makeEl("p", { class: "sol-hint", text: "Start a new Solana swap, paste a partner's invite code, or post an offer to get going." }),
          makeEl(
            "div",
            { class: "sol-btn-row" },
            makeEl("button", {
              id: "sol-empty-new-btn",
              type: "button",
              class: "sol-btn-primary",
              onclick: () => setTab("new"),
              text: "New Solana swap",
            }),
            makeEl("button", {
              id: "sol-empty-offers-btn",
              type: "button",
              class: "btn ghost sm",
              onclick: () => setTab("offers"),
              text: "Post a Solana offer",
            })
          )
        ),
        makeEl(
          "details",
          {
            class: "sol-advanced",
            id: "sol-details-advanced",
            open: ui.detailsOpen ? true : null,
            ontoggle: (ev) => {
              ui.detailsOpen = Boolean(ev && ev.target && ev.target.open);
            },
          },
          makeEl("summary", { text: "Details & Advanced" }),
          makeEl(
            "div",
            { class: "sol-advanced-body" },
            makeEl("div", { class: "sol-advanced-group" }, makeEl("h4", { text: "Activity log" }), renderLogPre())
          )
        )
      );
    }

    const kv = (k, v) => makeEl("div", { class: "sol-kv-item" }, makeEl("span", { class: "sol-kv-k", text: k }), makeEl("span", { class: "sol-kv-v", text: v || "—" }));
    const stage = describeSolStage(swap);
    const countdown = formatDeadlineCountdown(swap);
    const sym = swap.symbol || String(swap.asset || "SOL").toUpperCase();

    const stageCls = [
      "sol-stage",
      stage.tone === "due" ? "is-due" : "",
      stage.tone === "done" ? "is-done" : "",
      stage.tone === "danger" || isSwapMainnetBlocked(swap) ? "is-danger" : "",
    ].filter(Boolean).join(" ");

    const phasePillCls =
      swap.phase === "settled" || swap.phase === "done"
        ? "sol-pill ok"
        : swap.phase === "lost"
          ? "sol-pill danger"
          : stage.isYourMove
            ? "sol-pill warn"
            : "sol-pill";

    const selftestBtn = makeEl("button", {
      id: "sol-selftest-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onSelftest(),
      text: "Self-check",
    });
    const tickReadBtn = makeEl("button", {
      id: "sol-tick-read-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onTick(false),
      text: "Dry-run check",
    });
    const tickWriteBtn = makeEl("button", {
      id: "sol-tick-write-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onTick(true),
      text: "Refresh progress",
    });
    const statusBtn = makeEl("button", {
      id: "sol-status-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onLiveStatus(),
      text: "Live status",
    });
    const balanceBtn = makeEl("button", {
      id: "sol-balance-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onCheckBalance(),
      text: "Check balance",
    });

    const bal = ui.balanceBox && ui.balanceBox.swapId === swap.id ? ui.balanceBox.balance : null;
    const balanceBox = bal
      ? makeEl(
          "div",
          { id: "sol-balance-box", class: "sol-review-box", role: "status" },
          makeEl(
            "div",
            { class: "sol-kv" },
            kv("Address", bal.address || ui.balanceBox.address || ""),
            kv("SOL balance", formatLamportsSol(bal.solLamports || "0")),
            bal.token
              ? kv(
                  `${bal.token.symbol || sym} balance`,
                  bal.token.exists
                    ? `${bal.token.amount || "0"} ${bal.token.symbol || ""}`
                    : `0 ${bal.token.symbol || ""} (no token account yet)`
                )
              : null,
            bal.token
              ? kv(
                  "Token account status",
                  bal.token.isFrozen
                    ? "FROZEN (transfers blocked by issuer)"
                    : bal.token.exists
                      ? "Active (not frozen)"
                      : "No token account yet"
                )
              : null
          ),
          Array.isArray(bal.warnings) && bal.warnings.length
            ? makeEl("p", { class: "sol-hint", text: bal.warnings.join(" | ") })
            : null
        )
      : null;

    const copyBundleBtn =
      swap.role === "alice"
        ? makeEl("button", {
            id: "sol-copy-bundle-btn",
            type: "button",
            class: "btn ghost sm",
            disabled: ui.busy ? true : null,
            onclick: () => onCopyBundle(),
            text: "Copy swap file",
          })
        : null;

    const aliceBundleArea =
      swap.role === "alice" && ui.bundleExport && ui.bundleExport.swapId === swap.id && ui.bundleExport.text
        ? (() => {
            const exportArea = makeEl("textarea", {
              id: "sol-bundle-export-text",
              class: "sol-textarea",
              name: "bundle_export",
              readonly: true,
              placeholder: "Public swap file (.bundle.json)",
            });
            exportArea.value = ui.bundleExport.text;
            const bundleName = ui.bundleExport.filename || `${swap.id}.bundle.json`;
            return makeEl(
              "details",
              {
                id: "sol-bundle-export",
                class: "sol-adv sol-code-box",
              },
              makeEl("summary", { text: `View swap file (${bundleName})` }),
              makeEl(
                "div",
                { class: "sol-field full" },
                makeEl("label", { for: "sol-bundle-export-text", text: bundleName }),
                exportArea
              )
            );
          })()
        : null;

    const backupBtn = makeEl("button", {
      id: "sol-backup-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onBackupSwap(),
      text: "Save encrypted backup (.no1dbackup)",
    });

    const backupStatusEl =
      ui.backupBox && ui.backupBox.swapId === swap.id && ui.backupBox.text
        ? makeEl("p", {
            id: "sol-backup-status",
            class: `sol-backup-status ${ui.backupBox.kind || ""}`.trim(),
            role: ui.backupBox.kind === "danger" ? "alert" : "status",
            text: ui.backupBox.text,
          })
        : null;

    const sweepJumpBtn = swap.hasSolKey
      ? makeEl("button", {
          id: "sol-sweep-jump-btn",
          type: "button",
          class: "btn ghost sm",
          onclick: () => {
            ui.sweepOpen[swap.id] = true;
            render();
          },
          text: "Sweep funds",
        })
      : null;

    const swapActions = actionsForSwap(swap);
    if (!swapActions.some((a) => a.id === ui.opForm.action)) {
      ui.opForm.action = swapActions[0].id;
    }
    const actionSel = makeEl(
      "select",
      {
        id: "sol-action-kind",
        class: "sol-select",
        name: "htlc_action",
        onchange: (ev) => {
          ui.opForm.action = ev.target.value;
          ui.opForm.typedConfirm = "";
          ui.reviewKey = "";
          render();
        },
      },
      ...swapActions.map((a) => {
        const label = actionLabelForSwap(a, swap);
        return makeEl("option", { value: a.id, selected: ui.opForm.action === a.id ? true : null, text: label });
      })
    );
    actionSel.value = ui.opForm.action;

    const timelockUnset = swap.timelock == null;
    const timelockInp = makeEl("input", {
      id: "sol-op-timelock",
      class: "sol-input",
      type: "text",
      name: "op_timelock",
      value: ui.opForm.timelock,
      placeholder: timelockUnset ? "Required Unix lock timelock (e.g. now + 3600)" : "Optional Unix lock timelock",
      oninput: (ev) => {
        ui.opForm.timelock = ev.target.value;
      },
    });
    timelockInp.value = ui.opForm.timelock;

    const timelockField =
      ui.opForm.action === "lock"
        ? makeEl(
            "div",
            { class: "sol-field" },
            makeEl("label", {
              for: "sol-op-timelock",
              text: timelockUnset ? "Lock Timelock (required — swap timelock unset)" : "Lock Timelock Override",
            }),
            timelockInp
          )
        : null;

    const needsTickLockId = swap.role === "alice" && timelockUnset && !swap.observedLockId;
    let tickLockIdField = null;
    if (needsTickLockId) {
      const tickLockInp = makeEl("input", {
        id: "sol-tick-lock-id",
        class: "sol-input",
        type: "text",
        name: "tick_lock_id",
        value: ui.opForm.tickLockId,
        placeholder: "Optional 64-hex lock ID from the other person (to find the escrow)",
        oninput: (ev) => {
          ui.opForm.tickLockId = ev.target.value;
        },
      });
      tickLockInp.value = ui.opForm.tickLockId;
      tickLockIdField = makeEl(
        "div",
        { class: "sol-field full" },
        makeEl("label", { for: "sol-tick-lock-id", text: "Tick escrow lock ID (optional, 64 hex: only when no refund time is set)" }),
        tickLockInp
      );
    }

    const feeInp = makeEl("input", {
      id: "sol-op-priority-fee",
      class: "sol-input",
      type: "text",
      name: "op_priority_fee",
      value: ui.opForm.priorityFee,
      placeholder: "Optional micro-lamports/CU",
      oninput: (ev) => {
        ui.opForm.priorityFee = ev.target.value;
      },
    });
    feeInp.value = ui.opForm.priorityFee;

    const maxFeeInp = makeEl("input", {
      id: "sol-op-max-priority-fee",
      class: "sol-input",
      type: "text",
      name: "op_max_priority_fee",
      value: ui.opForm.maxPriorityFee,
      placeholder: "Default 100000 (up to 10000000)",
      oninput: (ev) => {
        ui.opForm.maxPriorityFee = ev.target.value;
      },
    });
    maxFeeInp.value = ui.opForm.maxPriorityFee;

    const aliceRefundNoWallet =
      !swap.hasNoidWallet &&
      ui.opForm.action === "claim_noid" &&
      swap.role === "alice" &&
      Boolean(ui.capabilities && ui.capabilities.noidWalletConfigured === false);
    const autopilotArmed = isSwapAutopilotArmed(swap);
    const autopilotManualGuard = autopilotArmed
      ? makeEl(
          "div",
          { id: "sol-autopilot-manual-guard", class: "sol-banner warn", role: "status" },
          makeEl("div", {
            class: "sol-banner-body",
            text: "Autopilot is ON — turn off Autopilot before sending manual transactions or sweeps.",
          })
        )
      : null;

    const dryRunBtn = makeEl("button", {
      id: "sol-action-dryrun-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet ? true : null,
      onclick: () => onHtlcAction(false),
      text: "Check first (nothing is sent)",
    });

    const expected = expectedConfirmForActive();
    const confirmMatched = Boolean(expected) && ui.opForm.typedConfirm.trim() === expected;

    const sendBtn = makeEl("button", {
      id: "sol-action-send-btn",
      type: "button",
      class: "sol-btn-danger",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet || autopilotArmed || !confirmMatched ? true : null,
      onclick: () => onHtlcAction(true),
      text: "Send now",
    });

    const confirmInp = makeEl("input", {
      id: "sol-live-confirm-text",
      class: "sol-input",
      type: "text",
      name: "live_confirm",
      value: ui.opForm.typedConfirm,
      placeholder: "Type exact confirmation phrase above to unlock send",
      oninput: (ev) => {
        ui.opForm.typedConfirm = ev.target.value;
        const matchedNow = Boolean(expected) && ui.opForm.typedConfirm.trim() === expected;
        const btn = byId("sol-action-send-btn");
        if (btn) {
          const dis = ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet || isSwapAutopilotArmed(swap) || !matchedNow;
          btn.disabled = dis;
          if (dis) btn.setAttribute("disabled", "");
          else btn.removeAttribute("disabled");
        }
      },
    });
    confirmInp.value = ui.opForm.typedConfirm;

    const reviewKey = `${swap.id}|${ui.opForm.action}|${expected}`;
    const reviewOpen = Boolean(expected) && ui.reviewKey === reviewKey;
    const reviewSendParts = /^SEND (\S+) (.+) ON (\S+)$/.exec(expected || "");
    const reviewSweepParts = /^SWEEP (\S+) TO (\S+) ON (\S+)$/.exec(expected || "");
    const reviewNet = reviewSendParts ? reviewSendParts[3] : reviewSweepParts ? reviewSweepParts[3] : "";
    const reviewAmountText = reviewSendParts
      ? reviewSendParts[2]
      : reviewSweepParts
        ? `All leftover ${reviewSweepParts[1]}`
        : expected;
    const reviewAct = ui.opForm.action;
    const reviewIsNoid = isNoidAction(reviewAct);
    const reviewWhere = reviewIsNoid
      ? reviewNet === "MAINNET"
        ? "Parano1d mainnet: real funds"
        : reviewNet === "DEVNET"
          ? "Parano1d (devnet swap): a test network"
          : reviewNet === "REHEARSAL"
            ? "A rehearsal network on this computer"
            : reviewNet || "Parano1d"
      : reviewNet === "MAINNET"
        ? "Solana mainnet: real funds"
        : reviewNet === "DEVNET"
          ? "Solana devnet: a test network"
          : reviewNet === "REHEARSAL"
            ? "A rehearsal network on this computer"
            : reviewNet || "unknown";
    const reviewAddr = (label, v) => (v ? kv(label, v) : null);
    const reviewBlocked = ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet || !expected;
    const stageExpectedAction = resolveStageActionKind(swap);
    const actionMatchesStage = Boolean(stageExpectedAction && reviewAct === stageExpectedAction);
    const reviewOnMainStage = stage.primaryKind === "review";
    const reviewIsDanger =
      reviewAct === "refund" ||
      reviewAct === "refund_close" ||
      reviewAct === "refund_noid" ||
      reviewAct === "sweep_noid" ||
      !reviewOnMainStage ||
      !actionMatchesStage;
    const reviewOpenLabel =
      reviewOnMainStage && stage.primaryLabel && actionMatchesStage
        ? stage.primaryLabel
        : `Review & ${actionLabelForSwap(currentActionSpec(swap), swap)}`;

    const reviewOpenBtn = makeEl("button", {
      id: "sol-review-open-btn",
      type: "button",
      class: reviewOnMainStage && !reviewIsDanger ? "sol-btn-due" : "sol-btn-danger",
      disabled: reviewBlocked ? true : null,
      onclick: () => {
        ui.reviewKey = reviewKey;
        render();
      },
      text: reviewOpenLabel,
    });
    const reviewSendBtn = makeEl("button", {
      id: "sol-review-send-btn",
      type: "button",
      class: reviewOnMainStage && !reviewIsDanger ? "sol-btn-due" : "sol-btn-danger",
      disabled: reviewBlocked || autopilotArmed ? true : null,
      onclick: async () => {
        ui.opForm.typedConfirm = expected;
        ui.reviewKey = "";
        try {
          await onHtlcAction(true);
        } finally {
          ui.opForm.typedConfirm = "";
          render();
        }
      },
      text: "Confirm and send",
    });
    const reviewCancelBtn = makeEl("button", {
      id: "sol-review-cancel-btn",
      type: "button",
      class: "btn ghost sm",
      onclick: () => {
        ui.reviewKey = "";
        render();
      },
      text: "Go back",
    });
    const contractRootAddr = swap.contractRoot || (swap.fundNoid && swap.fundNoid.contractRoot) || "";
    const reviewBox = reviewOpen
      ? makeEl(
          "div",
          { id: "sol-review", class: "sol-review-box", role: "group", "aria-label": "Check this before you send" },
          makeEl("h4", { text: "Check this, then confirm" }),
          makeEl(
            "div",
            { class: "sol-kv" },
            kv("What", actionLabelForSwap(currentActionSpec(swap), swap)),
            kv("Amount", reviewAmountText),
            kv("Where", reviewWhere),
            !reviewIsNoid ? reviewAddr("Program", swap.programId) : null,
            reviewAct === "lock" ? reviewAddr("Can be claimed to", swap.aliceReceiver) : null,
            reviewAct === "claim" ? reviewAddr("Funds go to", swap.aliceReceiver) : null,
            reviewAct === "refund" || reviewAct === "refund_close" || reviewAct === "close" ? reviewAddr("A refund goes to", swap.bobSender) : null,
            reviewAct === "fund_noid" ? reviewAddr("From swap wallet", swap.noidWalletAddress) : null,
            reviewAct === "fund_noid" ? reviewAddr("To NOID contract", contractRootAddr) : null,
            reviewAct === "refund_noid" ? reviewAddr("From NOID contract", contractRootAddr) : null,
            reviewAct === "refund_noid"
              ? reviewAddr(
                  "Refund goes to",
                  swap.noidWalletAddress
                    ? swap.noidPayout
                      ? `${swap.noidWalletAddress} (then sweep to ${swap.noidPayout})`
                      : swap.noidWalletAddress
                    : swap.noidPayout
                )
              : null,
            reviewAct === "sweep_noid" ? reviewAddr("From swap wallet", swap.noidWalletAddress) : null,
            reviewAct === "sweep_noid" ? reviewAddr("Payout destination", swap.noidPayout) : null,
            kv("Swap", swap.id)
          ),
          reviewNet === "MAINNET" ? makeEl("p", { class: "sol-hint", text: "This sends a real transaction with real funds. It cannot be taken back." }) : null,
          makeEl("div", { class: "sol-btn-row" }, reviewSendBtn, reviewCancelBtn)
        )
      : makeEl("div", { id: "sol-review", class: "sol-btn-row" }, reviewOpenBtn, dryRunBtn);

    const claimNoidNote = aliceRefundNoWallet
      ? makeEl(
          "div",
          { id: "sol-alice-noid-refund-guide", class: "sol-banner warn", role: "alert" },
          makeEl("div", { class: "sol-banner-title", text: "Refund your NOID from your own Parano1d wallet" }),
          makeEl("div", {
            class: "sol-banner-body",
            text:
              `This desktop app does not hold your Parano1d wallet key. After Parano1d block ${swap.deadlineHeight || "(deadline)"} ` +
              `use the Parano1d wallet holding ${swap.aliceNoid || "your NOID address"} (contract deposit address: ${swap.contractRoot || "in swap file"}) to claim your refund.`,
          })
        )
      : ui.opForm.action === "fund_noid"
        ? makeEl("p", {
            class: "sol-hint",
            text: "Funds the Parano1d swap contract directly from your built-in Parano1d swap wallet.",
          })
        : ui.opForm.action === "refund_noid"
          ? makeEl("p", {
              class: "sol-hint",
              text: "Claims your post-deadline NOID refund directly from the swap contract using your built-in Parano1d swap wallet.",
            })
          : ui.opForm.action === "sweep_noid"
            ? makeEl("p", {
                class: "sol-hint",
                text: swap.noidPayout
                  ? "Sweeps any leftover NOID in this swap wallet to your pinned Parano1d payout address."
                  : "No Parano1d payout address is pinned on this swap.",
              })
            : ui.opForm.action === "claim_noid"
              ? makeEl("p", {
                  class: "sol-hint",
                  text: "Sends your NOID claim (or post-deadline refund) on Parano1d using your configured external Parano1d wallet.",
                })
              : null;

    // Main stage primary action block
    const primaryControls = [];
    if (stage.primaryKind === "review") {
      if (timelockUnset && ui.opForm.action === "lock" && timelockField) {
        primaryControls.push(timelockField);
      }
      if (claimNoidNote) primaryControls.push(claimNoidNote);
      primaryControls.push(reviewBox);
    } else if (stage.primaryKind === "selftest") {
      primaryControls.push(
        makeEl(
          "div",
          { class: "sol-btn-row" },
          makeEl("button", {
            id: "sol-primary-selftest-btn",
            type: "button",
            class: "sol-btn-due",
            disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
            onclick: () => onSelftest(),
            text: stage.primaryLabel || "Run safety self-check",
          })
        )
      );
    } else if (stage.primaryKind === "tick") {
      primaryControls.push(
        makeEl(
          "div",
          { class: "sol-btn-row" },
          makeEl("button", {
            id: "sol-primary-tick-btn",
            type: "button",
            class: "sol-btn-due",
            disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
            onclick: () => onTick(true),
            text: stage.primaryLabel || "Refresh progress",
          })
        )
      );
    }

    // Solana deposit / receiving address box with CSP-safe QR toggle (AG B-M3: hide QR on terminal, missing key, or Bob post-lock)
    const mySolAddr = swap.solKeyPubkey || (swap.role === "bob" ? swap.bobSender : swap.aliceReceiver) || "";
    const bobNeedsDepositHint = swap.role === "bob" && (swap.phase === "created" || swap.phase === "init" || swap.phase === "ready" || swap.phase === "noid_funded" || swap.phase === "funded");
    const showSolAddressQr =
      !swap.isTerminal &&
      Boolean(swap.hasSolKey) &&
      (swap.role !== "bob" || (swap.phase !== "sol_locked" && swap.phase !== "sol_claimed"));
    const solDepositBox = mySolAddr
      ? makeEl(
          "div",
          { id: "sol-deposit-box", class: "sol-deposit-box" },
          makeEl("div", {
            class: "sol-deposit-title",
            text: swap.role === "bob" ? "Your Solana deposit address" : "Your Solana receiving address",
          }),
          bobNeedsDepositHint
            ? makeEl("p", {
                class: "sol-hint",
                text:
                  swap.asset === "sol"
                    ? `Send ${swap.solAmount} SOL (plus a small amount of SOL for network fees) to this address before locking.`
                    : `Send ${swap.solAmount} ${sym} plus a small amount of SOL for network fees to this address before locking.`,
              })
            : null,
          makeEl(
            "div",
            { class: "sol-copy-row" },
            makeEl("div", { id: "sol-deposit-address", class: "sol-mono-val", text: mySolAddr }),
            makeEl("button", {
              id: "sol-copy-sol-address",
              type: "button",
              class: "btn ghost sm",
              onclick: () => copyString(mySolAddr, "Solana address"),
              text: "Copy",
            })
          ),
          showSolAddressQr
            ? renderQrControl("sol-address", mySolAddr, swap.role === "bob" ? "Your Solana deposit address" : "Your Solana receiving address", swap.id, {
                chain: "sol",
                defaultOpen: bobNeedsDepositHint,
                amountText: bobNeedsDepositHint
                  ? swap.asset === "sol"
                    ? `Send ${swap.solAmount} SOL (+ SOL for fees)`
                    : `Send ${swap.solAmount} ${sym} (+ SOL for fees)`
                  : swap.role === "alice" && swap.solAmount
                    ? `Receiving ${swap.solAmount} ${sym}`
                    : "",
              })
            : null
        )
      : null;

    if (ui.sweepForm.swapId !== swap.id) {
      ui.sweepForm.swapId = swap.id;
      ui.sweepForm.asset = swap.asset === "usdc" || swap.asset === "usdt" ? swap.asset : "sol";
      ui.sweepForm.to = "";
      ui.sweepForm.typedConfirm = "";
      ui.sweepForm.dryRun = null;
    }

    const sweepSection = swap.hasSolKey
      ? (() => {
          const sweepAssets = swap.asset === "usdc" ? ["usdc", "sol"] : swap.asset === "usdt" ? ["usdt", "sol"] : ["sol"];
          if (!sweepAssets.includes(ui.sweepForm.asset)) ui.sweepForm.asset = sweepAssets[0];
          const sweepAssetSel = makeEl(
            "select",
            {
              id: "sol-sweep-asset",
              class: "sol-select",
              name: "sweep_asset",
              onchange: (ev) => {
                ui.sweepForm.asset = ev.target.value;
                ui.sweepForm.typedConfirm = "";
                ui.sweepForm.dryRun = null;
                ui.sweepOpen[swap.id] = true;
                render();
              },
            },
            ...sweepAssets.map((a) => makeEl("option", { value: a, selected: ui.sweepForm.asset === a ? true : null, text: a.toUpperCase() }))
          );
          sweepAssetSel.value = ui.sweepForm.asset;
          const sweepToInp = makeEl("input", {
            id: "sol-sweep-to",
            class: "sol-input",
            type: "text",
            name: "sweep_to",
            value: ui.sweepForm.to,
            placeholder: "Your own Solana wallet address (Base58)",
            autocomplete: "off",
            spellcheck: "false",
            oninput: (ev) => {
              ui.sweepForm.to = ev.target.value;
              ui.sweepForm.dryRun = null;
              const prevEl = byId("sol-sweep-preview");
              if (prevEl && typeof prevEl.remove === "function") prevEl.remove();
              const destSum = byId("sol-sweep-summary-dest");
              if (destSum) destSum.textContent = ui.sweepForm.to.trim() || "Not entered yet";
              const expNow = expectedSweepConfirm(swap);
              const expEl = byId("sol-sweep-expected-confirm");
              if (expEl) expEl.textContent = expNow || "Enter destination Solana address above";
              const btn = byId("sol-sweep-send-btn");
              if (btn) {
                const matchedNow = Boolean(expNow) && ui.sweepForm.typedConfirm.trim() === expNow;
                const dis = ui.busy || isSwapMainnetBlocked(swap) || isSwapAutopilotArmed(swap) || !matchedNow;
                btn.disabled = dis;
                if (dis) btn.setAttribute("disabled", "");
                else btn.removeAttribute("disabled");
              }
            },
          });
          sweepToInp.value = ui.sweepForm.to;
          const sweepExpected = expectedSweepConfirm(swap);
          const sweepConfirmMatched = Boolean(sweepExpected) && ui.sweepForm.typedConfirm.trim() === sweepExpected;
          const sweepConfirmInp = makeEl("input", {
            id: "sol-sweep-confirm",
            class: "sol-input",
            type: "text",
            name: "sweep_confirm",
            value: ui.sweepForm.typedConfirm,
            placeholder: sweepExpected || "Enter destination address above first",
            oninput: (ev) => {
              ui.sweepForm.typedConfirm = ev.target.value;
              const expNow = expectedSweepConfirm(swap);
              const matchedNow = Boolean(expNow) && ui.sweepForm.typedConfirm.trim() === expNow;
              const btn = byId("sol-sweep-send-btn");
              if (btn) {
                const dis = ui.busy || isSwapMainnetBlocked(swap) || isSwapAutopilotArmed(swap) || !matchedNow;
                btn.disabled = dis;
                if (dis) btn.setAttribute("disabled", "");
                else btn.removeAttribute("disabled");
              }
            },
          });
          sweepConfirmInp.value = ui.sweepForm.typedConfirm;

          const dr = ui.sweepForm.dryRun && ui.sweepForm.dryRun.result;
          const factRow = (k, v, ddId) =>
            makeEl("div", {}, makeEl("dt", { text: k }), makeEl("dd", { id: ddId || null, text: v }));

          const sweepReviewCard = makeEl(
            "div",
            { id: "sol-sweep-review-card", class: "sol-review-box" },
            makeEl("h4", { text: "Review and confirm" }),
            makeEl(
              "dl",
              { class: "sol-review-facts" },
              factRow("Asset", String(ui.sweepForm.asset || "sol").toUpperCase()),
              factRow("Network", profileDisplay(swap.profile)),
              factRow("From swap address", swap.solKeyPubkey || "—"),
              factRow("Destination", ui.sweepForm.to.trim() || "Not entered yet", "sol-sweep-summary-dest"),
              factRow(
                "Estimated fee / rent reclaim",
                dr
                  ? `${formatLamportsSol(dr.feeLamports || "0")}${dr.closesSourceAta ? ` · reclaims ${formatLamportsSol(dr.reclaimedRentLamports || "0")}` : ""}`
                  : "Click Preview sweep to calculate"
              )
            ),
            dr
              ? makeEl(
                  "div",
                  { id: "sol-sweep-preview", class: "sol-code-box", role: "status" },
                  makeEl("div", { class: "sol-banner-title", text: "Preview result (nothing sent)" }),
                  makeEl(
                    "dl",
                    { class: "sol-review-facts" },
                    factRow("From", dr.from || swap.solKeyPubkey || ""),
                    factRow("Destination", dr.to || ui.sweepForm.to.trim()),
                    dr.asset === "sol"
                      ? factRow("Sweep amount", formatLamportsSol(dr.sweepLamports || "0"))
                      : factRow(`Sweep amount (${dr.symbol || String(dr.asset || "").toUpperCase()})`, String(dr.amount || dr.amountUnits || "0")),
                    factRow("Network fee", formatLamportsSol(dr.feeLamports || "0")),
                    dr.createsDestinationAta ? factRow("Creates destination token account", "Yes (rent paid from swap SOL)") : null,
                    dr.closesSourceAta ? factRow("Closes empty source token account", `Yes (reclaims ${formatLamportsSol(dr.reclaimedRentLamports || "0")})`) : null
                  )
                )
              : null,
            makeEl(
              "div",
              { class: "sol-send-guard" },
              makeEl("div", { class: "sol-kv-k", text: "Type this exact phrase to confirm the sweep" }),
              makeEl("div", { id: "sol-sweep-expected-confirm", class: "sol-confirm-expected", text: sweepExpected || "Enter destination Solana address above" }),
              makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-sweep-confirm", text: "Type exact confirmation phrase above" }), sweepConfirmInp),
              makeEl(
                "div",
                { class: "sol-btn-row" },
                makeEl("button", {
                  id: "sol-sweep-send-btn",
                  type: "button",
                  class: "sol-btn-danger",
                  disabled: ui.busy || isSwapMainnetBlocked(swap) || autopilotArmed || !sweepConfirmMatched ? true : null,
                  onclick: () => onSweep(true),
                  text: "Confirm Sweep",
                })
              )
            )
          );

          const isOpen = ui.sweepOpen[swap.id] !== undefined ? Boolean(ui.sweepOpen[swap.id]) : Boolean(swap.isTerminal);
          return makeEl(
            "details",
            {
              class: "sol-sweep-card",
              id: "sol-sweep-section",
              open: isOpen ? true : null,
              ontoggle: (ev) => {
                ui.sweepOpen[swap.id] = Boolean(ev && ev.target && ev.target.open);
              },
            },
            makeEl("summary", { text: "Sweep funds to your wallet" }),
            !swap.isTerminal
              ? makeEl(
                  "div",
                  { class: "sol-banner warn", role: "alert" },
                  makeEl("div", {
                    class: "sol-banner-body",
                    text: `This swap is still in progress (${phaseDisplay(swap.phase)}). Only sweep after the swap finishes or if you are rescuing unused coins.`,
                  })
                )
              : null,
            swap.asset === "usdc" || swap.asset === "usdt"
              ? makeEl("p", {
                  class: "sol-hint",
                  text: `Sweep ${swap.asset.toUpperCase()} first (this reclaims token account rent back into this address), then sweep SOL.`,
                })
              : null,
            makeEl(
              "div",
              { class: "sol-form-grid" },
              makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-sweep-asset", text: "Asset" }), sweepAssetSel),
              makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-sweep-to", text: "Destination Solana address" }), sweepToInp)
            ),
            makeEl(
              "div",
              { class: "sol-btn-row" },
              makeEl("button", {
                id: "sol-sweep-dryrun-btn",
                type: "button",
                class: "btn sm",
                disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
                onclick: () => onSweep(false),
                text: "Preview sweep (nothing sent)",
              })
            ),
            sweepReviewCard
          );
        })()
      : null;

    // Full offline recovery details live inside Details & Advanced (keeps #sol-inspector-key-warn in DOM without raw CLI paths on main stage)
    const inspectorKeyWarn = swap.hasSolKey
      ? makeEl(
          "div",
          { id: "sol-inspector-key-warn", class: "sol-banner warn", role: "note" },
          makeEl("div", { class: "sol-banner-title", text: "Offline recovery & key file location" }),
          makeEl("div", {
            class: "sol-banner-body",
            text: `File: sol/${swap.id}.sol.json (${SOL_DATA_FOLDER_SAY}). Use "Save encrypted backup (.no1dbackup)" above, or copy this file manually and keep your recovery code (offline recovery: sol-passphrase ${swap.id}).`,
          })
        )
      : null;

    const detailsAdvanced = makeEl(
      "details",
      {
        class: "sol-advanced",
        id: "sol-details-advanced",
        open: ui.detailsOpen ? true : null,
        ontoggle: (ev) => {
          ui.detailsOpen = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Details & Advanced" }),
      makeEl(
        "div",
        { class: "sol-advanced-body" },
        makeEl(
          "div",
          { class: "sol-advanced-group" },
          makeEl("h4", { text: "Technical IDs & addresses" }),
          makeEl(
            "div",
            { class: "sol-kv" },
            kv("Cluster / Profile", `${swap.profile} (${swap.cluster})`),
            kv("NOID amount (micro-NOID)", `${swap.noidAmount} NOID (${swap.amountMicronoid})`),
            kv("Solana amount", `${swap.solAmount} ${sym}`),
            kv("Program ID", swap.programId),
            kv(swap.role === "alice" ? "Your Solana address" : "The other person's Solana address", swap.aliceReceiver),
            kv(swap.role === "alice" ? "The other person's Solana address" : "Your Solana address", swap.bobSender),
            kv(swap.role === "alice" ? "Your NOID address" : "The other person's NOID address", swap.aliceNoid),
            kv(swap.role === "alice" ? "The other person's NOID address" : "Your NOID address", swap.bobNoid),
            swap.hasNoidWallet ? kv("Built-in Parano1d swap wallet", swap.noidWalletAddress || "—") : null,
            swap.hasNoidWallet ? kv("Parano1d payout address", swap.noidPayout || "Not set") : null,
            kv("Sealed Signing Pubkey", swap.solKeyPubkey || "External / none"),
            kv("Escrow PDA", swap.observedEscrowPda || swap.escrowPda || (swap.pendingIntent && swap.pendingIntent.escrowPda) || "Derived on lock"),
            kv("Lock ID", swap.observedLockId || swap.lockId || (swap.pendingIntent && swap.pendingIntent.lockIdHex) || "None"),
            kv(
              "Solana refund time",
              swap.timelock
                ? `${new Date(swap.timelock * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC (${swap.timelock})`
                : "Unset"
            ),
            kv("NOID deadline height", swap.deadlineHeight !== null && swap.deadlineHeight !== undefined ? String(swap.deadlineHeight) : "Unset")
          )
        ),
        makeEl(
          "div",
          { class: "sol-advanced-group" },
          makeEl("h4", { text: "Diagnostics & manual actions" }),
          makeEl("div", { id: "sol-adv-checks", class: "sol-btn-row" }, selftestBtn, tickReadBtn, statusBtn),
          tickLockIdField,
          makeEl(
            "div",
            { class: "sol-form-grid" },
            makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-action-kind", text: "Manual step" }), actionSel),
            !(reviewOnMainStage && timelockUnset) ? timelockField : null,
            !isNoidAction(ui.opForm.action) ? makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-op-priority-fee", text: "Priority Fee Override (micro-lamports/CU)" }), feeInp) : null,
            !isNoidAction(ui.opForm.action) ? makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-op-max-priority-fee", text: "Max Fee Cap (micro-lamports/CU, default 100000)" }), maxFeeInp) : null
          ),
          !reviewOnMainStage ? claimNoidNote : null,
          !reviewOnMainStage ? reviewBox : null,
          makeEl(
            "details",
            { class: "sol-adv", id: "sol-typed" },
            makeEl("summary", { text: "Type the confirmation phrase yourself" }),
            makeEl(
              "div",
              { class: "sol-send-guard" },
              makeEl("div", { class: "sol-kv-k", text: "The phrase the program checks before it sends" }),
              makeEl("div", { id: "sol-expected-confirm", class: "sol-confirm-expected", text: expected || "Unavailable" }),
              makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-live-confirm-text", text: "Type exact confirmation phrase above" }), confirmInp),
              makeEl("div", { class: "sol-btn-row" }, sendBtn)
            )
          )
        ),
        inspectorKeyWarn
          ? makeEl("div", { class: "sol-advanced-group" }, makeEl("h4", { text: "Backup & recovery" }), inspectorKeyWarn)
          : null,
        makeEl("div", { class: "sol-advanced-group" }, makeEl("h4", { text: "Activity log" }), renderLogPre())
      )
    );

    const handoverCheckLine =
      swap.handover && swap.handover.verified === true && typeof swap.handover.check_line === "string"
        ? formatCheckLineHex(swap.handover.check_line)
        : "";

    return makeEl(
      "section",
      { id: "sol-inspector", class: stageCls },
      renderStepper(swap),
      makeEl(
        "div",
        { class: "sol-stage-head" },
        makeEl(
          "div",
          { class: "sol-stage-pair" },
          makeEl(
            "h3",
            { class: "sol-stage-title" },
            mark("noid"),
            `${swap.noidAmount} NOID ↔ `,
            mark(String(swap.asset || "").toLowerCase()),
            `${swap.solAmount} ${sym}`
          ),
          makeEl("span", { class: "sol-stage-id", text: swap.id })
        ),
        makeEl(
          "div",
          { class: "sol-stage-meta" },
          makeEl("span", { class: "sol-pill", text: swap.role === "alice" ? "You give NOID" : `You give ${sym}` }),
          makeEl("span", { class: assetPillClass(swap.asset) }, mark(String(swap.asset || "").toLowerCase()), sym),
          makeEl("span", { id: "sol-stage-status", class: phasePillCls, text: phaseDisplay(swap.phase) }),
          makeEl("span", { class: "sol-pill", text: profileDisplay(swap.profile) }),
          handoverCheckLine
            ? makeEl("span", {
                id: "sol-handover-verified-pill",
                class: "sol-pill ok sol-handover-pill",
                text: `Handshake verified · Check line: ${handoverCheckLine}`,
              })
            : null,
          countdown
            ? makeEl("span", {
                id: "sol-deadline-countdown",
                class: countdown.warn ? "sol-pill countdown warn" : "sol-pill countdown",
                text: countdown.text,
              })
            : null
        )
      ),
      renderStageAlertStrip(swap),
      makeEl(
        "div",
        { id: "sol-stage-action", class: "sol-stage-action" },
        makeEl("div", { class: "sol-stage-headline", text: stage.headline }),
        makeEl("p", { class: "sol-stage-detail", text: stage.detail }),
        autopilotManualGuard,
        ...primaryControls,
        makeEl("div", { id: "sol-checks", class: "sol-btn-row sol-stage-secondary" }, tickWriteBtn, balanceBtn, copyBundleBtn, backupBtn, sweepJumpBtn),
        backupStatusEl
      ),
      balanceBox,
      aliceBundleArea,
      solDepositBox,
      renderDepositPlanCard(swap),
      renderFundNoidBox(swap),
      renderAutopilotCard(swap),
      sweepSection,
      detailsAdvanced
    );
  }


  // ------------------------------------------------------------------ Post an offer (0.4.1): the seller's side of a Solana offer, SOL or USDC for NOID
  // The program makes a new Solana address and its key when the offer is prepared (lib/soloffer.js), posts the offer by the person's own click, and makes the swap from it
  // when the other person's file arrives. The page never names a code, an address, a program or a token: it sends the coin, the two amounts and the person's NOID address.
  const OFFER_LIMIT_TEXT = { sol: "up to 25 SOL", usdc: "up to 2,500 USDC" };
  const OFFER_SAY = "Your offer and a new posting key go to three public relays. The relays see your IP address. Anyone can read it. Nothing secret is sent.";
  const OFFER_WITHDRAW_SAY = "This marks your offer withdrawn and asks the three public relays to delete it. Relays may keep copies. Nothing secret is sent.";
  const OFFER_DATA_FOLDER = "Windows: %LOCALAPPDATA%\\No1d Swap. Mac: Library/Application Support/No1d Swap in your home folder.";
  const OFFER_KEY_SAY =
    "The program made a new Solana address for this offer. Its key is sealed on this computer, in the folder named below, and opens only with your recovery code. " +
    "This folder is NOT in your backup file (.no1dbackup). Copy the whole folder somewhere safe and keep your recovery code as well: " +
    "without both, anything sent to this address cannot be moved. The program never deletes this folder.";
  const offerUi = {
    on: false,
    coin: "sol",
    form: { noid: "", amount: "", bobNoid: "" },
    list: [],
    loaded: false,
    busy: false,
    msg: "",
    prefilled: false,
    per: new Map(), // one entry per offer: { note, mark, preview, confirmWithdraw, bundle, msg, busy }
  };
  const offerState = (id) => {
    if (!offerUi.per.has(id)) {
      offerUi.per.set(id, {
        note: "",
        mark: true,
        enableHandover: true,
        preview: null,
        confirmWithdraw: false,
        bundle: "",
        msg: "",
        busy: false,
        sweepAsset: null,
        sweepTo: "",
        sweepConfirm: "",
        sweepDryRun: null,
        sweepMsg: "",
        sweepOk: "",
        backupKind: "",
        backupMsg: "",
      });
    }
    return offerUi.per.get(id);
  };
  function fmtClock(sec) {
    try {
      return new Date(sec * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    } catch {
      return new Date(sec * 1000).toISOString();
    }
  }
  async function loadOffers() {
    try {
      const r = await apiJson("GET", "/api/sol/offers");
      offerUi.list = Array.isArray(r.offers) ? r.offers : [];
      offerUi.loaded = true;
    } catch (e) {
      offerUi.msg = (e && e.message) || "The offers could not be read.";
    }
  }
  async function prefillOfferForm() {
    if (offerUi.prefilled) return;
    offerUi.prefilled = true;
    try {
      const r = await apiJson("GET", "/api/settings");
      const st = r && r.settings;
      const a = st && (st.bob_noid || st.noid_payout);
      if (typeof a === "string" && a && !offerUi.form.bobNoid) offerUi.form.bobNoid = a;
    } catch {
      /* the person types it */
    }
  }
  /** One request of the offer screen: the box (the form's or one offer's) is busy while it runs, and a refusal is said in the program's words. Returns the answer or null. */
  async function offerRun(st, fn) {
    st.busy = true;
    st.msg = "";
    render();
    try {
      return await fn();
    } catch (e) {
      st.msg = (e && e.message) || "The offer could not be handled. Nothing was sent.";
      return null;
    } finally {
      st.busy = false;
      render();
    }
  }
  async function onOfferPrepare() {
    if (isMainnetBlocked(true)) return;
    const f = offerUi.form;
    const out = await offerRun(offerUi, async () => {
      const r = await apiJson("POST", "/api/sol/offer/prepare", { asset: offerUi.coin.toUpperCase(), noid_amount: f.noid.trim(), amount: f.amount.trim(), bob_noid: f.bobNoid.trim() });
      await loadOffers();
      return r.offer || null;
    });
    if (out) setNotice("ok", "The offer is ready, with its own Solana address. Nothing is posted yet: post it below when you want.");
    render();
  }
  async function onOfferPreview(id) {
    const st = offerState(id);
    const r = await offerRun(st, () => apiJson("POST", "/api/sol/offer/preview", { offer: id, note: st.note, mark_taken: st.mark }));
    if (r && r.preview) {
      st.preview = r.preview;
      render();
    }
  }
  async function onOfferPost(id) {
    const st = offerState(id);
    const pv = st.preview;
    if (!pv) return;
    const r = await offerRun(st, () =>
      apiJson("POST", "/api/sol/offer/post", {
        offer: id,
        note: pv.note,
        mark_taken: pv.mark_taken,
        digest: pv.digest,
        enable_handover: st.enableHandover !== false,
      })
    );
    if (r) {
      st.preview = null;
      await loadOffers();
      render();
    }
  }
  async function onOfferStatus(id, status, withdraw, d) {
    const st = offerState(id);
    const body = { offer: id, status, withdraw: withdraw === true };
    if (typeof d === "string") body.d = d;
    const r = await offerRun(st, () => apiJson("POST", "/api/sol/offer/status", body));
    if (r) {
      await loadOffers();
      render();
    }
  }
  async function onOfferMakeSwap(id) {
    const st = offerState(id);
    const text = st.bundle.trim();
    if (!text) {
      st.msg = "Paste the other person's file first.";
      render();
      return;
    }
    const offerNoid1 = ui.config.noidRpc.trim();
    const offerNoid2 = ui.config.noidRpc2.trim();
    const offerCreateBody = {
      offer: id,
      role: "bob",
      bundle: text,
      ...(offerNoid1 && /^https:\/\//i.test(offerNoid1) ? { noidRpc: offerNoid1 } : {}),
      ...(offerNoid2 && /^https:\/\//i.test(offerNoid2) ? { noidRpc2: offerNoid2 } : {}),
      ...(ui.config.remoteNoidAck === true ? { remoteNoidAck: true } : {}),
    };
    const r = await offerRun(st, () => apiJson("POST", "/api/sol/swaps/create", offerCreateBody));
    if (r && r.swap && r.swap.id) {
      st.bundle = "";
      offerUi.on = false;
      ui.activeTab = "swaps";
      ui.selectedSwapId = r.swap.id;
      ui.selectedSwap = r.swap;
      resetPerSwapState(r.swap.id);
      syncActionFromNext(r.swap);
      setNotice("ok", `The swap ${r.swap.id} was made from your offer, with the offer's Solana address and key. ${String(r.swap.asset || "").toLowerCase() === "sol" ? "Send the SOL to that address before you lock, with a little extra for the network fees: that address pays them." : `Send the ${String(r.swap.asset || "").toUpperCase() || "coins"} to that address before you lock, and a little SOL as well: that address pays the network fees.`}`);
      await refresh();
    }
  }
  async function onOfferBackup(o) {
    const st = offerState(o.offer);
    if (st.busy || isMainnetBlocked(true)) return;
    st.busy = true;
    st.backupKind = "";
    st.backupMsg = "";
    render();
    try {
      const res = await apiJson("POST", "/api/sol/offer/backup", { offer: o.offer });
      const out = interpretBackupStatus(res, "offer backup");
      st.backupKind = out.kind;
      st.backupMsg = out.text;
    } catch (e) {
      st.backupKind = "danger";
      st.backupMsg = (e && e.message) || "Could not save encrypted offer backup.";
    } finally {
      st.busy = false;
      render();
    }
  }
  function expectedOfferSweepConfirm(asset, to) {
    const dest = String(to || "").trim();
    if (dest.length < 16) return "";
    return `SWEEP ${String(asset || "sol").trim().toUpperCase()} TO ${dest.slice(0, 6)}...${dest.slice(-6)} ON MAINNET`;
  }
  async function onOfferSweep(o, send) {
    const st = offerState(o.offer);
    if (st.busy) return;
    if (isMainnetBlocked(true)) return;
    st.sweepOpen = true;
    const asset = st.sweepAsset || (String(o.asset || "").toUpperCase() === "USDC" ? "usdc" : "sol");
    const to = st.sweepTo.trim();
    if (!to) {
      st.sweepMsg = "Enter a destination Solana address first.";
      render();
      return;
    }
    const expected = expectedOfferSweepConfirm(asset, to);
    if (send && (!expected || st.sweepConfirm.trim() !== expected)) {
      st.sweepMsg = `Type the exact phrase "${expected}" before sweeping.`;
      render();
      return;
    }
    st.busy = true;
    st.sweepMsg = "";
    st.sweepOk = "";
    render();
    try {
      const body = { offer: o.offer, to, asset, send: Boolean(send) };
      if (send) body.typed_confirm = st.sweepConfirm.trim();
      const d = mainnetDefaultRpcs();
      const onMainnet = ui.config.profile === "sol-mainnet";
      const r1 = (onMainnet && ui.config.rpc.trim()) || d[0];
      const r2 = (onMainnet && ui.config.rpc2.trim()) || d[1];
      if (r1) body.rpc = r1;
      if (r2) body.rpc2 = r2;
      const res = await apiJson("POST", "/api/sol/offer/sweep", body);
      if (send) {
        st.sweepConfirm = "";
        st.sweepDryRun = null;
        st.sweepOk = `Swept ${asset.toUpperCase()} to ${to.slice(0, 6)}…${to.slice(-6)}.`;
      } else {
        st.sweepDryRun = res;
        st.sweepOk = "Sweep check passed (nothing sent). Review the amounts below to confirm.";
      }
    } catch (e) {
      const maybeSent = Boolean(e && e.data && e.data.maybeSent === true);
      if (maybeSent) {
        st.sweepMsg = `Warning: the sweep transaction may already have been broadcast — check the Solana address balance before retrying. (${(e && e.message) || "broadcast status uncertain"})`;
      } else {
        st.sweepMsg = (e && e.message) || (send ? "The sweep failed — check the Solana address balance before retrying." : "The sweep check could not be run. Nothing was sent.");
      }
    } finally {
      st.busy = false;
      render();
    }
  }
  function renderOfferBanners() {
    const list = [];
    if (ui.capabilities && ui.capabilities.mainnetBlocked === true) {
      list.push(makeEl("div", { id: "sol-offer-blocked", class: "sol-banner danger", role: "alert" }, makeEl("div", { class: "sol-banner-title", text: "Solana offers are blocked in this build" }), makeEl("div", { class: "sol-banner-body", text: "This build has no approved Solana program for mainnet, so an offer cannot be made." })));
    }
    if (ui.capabilities && ui.capabilities.passphraseStatus && !ui.capabilities.passphraseStatus.ready) {
      list.push(makeEl("div", { id: "sol-offer-locked", class: "sol-banner warn", role: "alert" }, makeEl("div", { class: "sol-banner-title", text: "Signing is locked" }), makeEl("div", { class: "sol-banner-body", text: `${String(ui.capabilities.passphraseStatus.reason || "The vault is locked.").replace(" or set SWAP_PASSPHRASE on the server process", "")} Until it is open, the offer's Solana address cannot be made.` })));
    }
    if (ui.notice) list.push(makeEl("div", { id: "sol-notice-banner", class: `sol-banner ${ui.notice.kind || ""}`, role: ui.notice.kind === "danger" || ui.notice.kind === "warn" ? "alert" : "status" }, makeEl("div", { class: "sol-banner-body", text: ui.notice.text })));
    return makeEl("div", { class: "sol-banners" }, ...list);
  }
  const offerFacts = (rows) => makeEl("dl", { class: "sol-offer-facts" }, ...rows.map(([k, v, mono]) => makeEl("div", {}, makeEl("dt", { text: k }), makeEl("dd", { class: mono ? "mono" : "", text: v }))));
  const offerKeyBox = (o) => {
    const st = offerState(o.offer);
    const blocked = isMainnetBlocked(true);
    return makeEl(
      "div",
      { class: "sol-offer-keybox", id: `sol-offer-keybox-${o.offer}`, role: "note" },
      makeEl("p", { class: "plain", text: OFFER_KEY_SAY }),
      offerFacts([
        ["Folder", o.folder || "the offer's folder", true],
        ["Inside the program's data folder", OFFER_DATA_FOLDER, false],
        ["Key file", "sol-key.json", true],
        ["Swap name", o.swap_name, true],
      ]),
      makeEl(
        "div",
        { class: "sol-btn-row" },
        makeEl("button", {
          type: "button",
          class: "btn sm",
          id: `sol-offer-backup-btn-${o.offer}`,
          disabled: st.busy || blocked || o.key_ready === false ? true : null,
          onclick: () => onOfferBackup(o),
          text: "Save encrypted offer backup",
        })
      ),
      st.backupMsg
        ? makeEl("p", {
            id: `sol-offer-backup-status-${o.offer}`,
            class: `sol-backup-status ${st.backupKind || ""}`.trim(),
            role: st.backupKind === "danger" ? "alert" : "status",
            text: st.backupMsg,
          })
        : null,
      o.key_ready === false
        ? makeEl("p", {
            class: "plain stop-rule",
            role: "alert",
            text: "The key file is missing from this folder. Put it back before you use this offer: a swap cannot be made without it.",
          })
        : null
    );
  };

  /** The "Post to the offers board" part of one prepared offer, as the Ethereum swap card has it: a note, the tick, a preview of exactly what is published, then the click. */
  function renderOfferBoard(o) {
    const st = offerState(o.offer);
    const p = o.posted;
    const live = p && !p.expired;
    const wrap = makeEl("div", { class: "sol-offer-board", id: `sol-offer-board-${o.offer}` });
    const addMsg = () => {
      if (st.msg) wrap.appendChild(makeEl("p", { class: "attn", role: "alert", text: st.msg }));
    };
    if (live) {
      let line;
      if (p.pending) line = p.published_status ? `The board still shows the old state. The new one (${p.status}) was not accepted by any relay yet${p.error ? ": " + p.error : "."}` : `Not accepted by any relay yet${p.error ? ": " + p.error : "."} Nothing is posted.`;
      else if (p.status === "open") line = `Your offer is up: ${p.accepted} of ${p.total} relays took it. It stays until ${fmtClock(p.expires_at)}.`;
      else if (p.status === "taken") line = "Your offer is marked taken: it no longer shows as open.";
      else line = "Your offer is withdrawn: it no longer shows as open.";
      wrap.appendChild(makeEl("h4", { text: "Your offer on the offers board" }));
      wrap.appendChild(makeEl("p", { class: "plain", role: "status", text: line }));
      const row = makeEl("div", { class: "sol-btn-row" });
      if (p.pending) row.appendChild(makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-again-${o.offer}`, disabled: st.busy ? true : null, onclick: () => onOfferStatus(o.offer, p.status, p.status === "closed" && p.withdraw_requested === true, p.d), text: "Try again" }));
      else if (p.status === "closed" && p.delete_error) row.appendChild(makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-delete-again-${o.offer}`, disabled: st.busy ? true : null, onclick: () => onOfferStatus(o.offer, "closed", true, p.d), text: "Try deletion again" }));
      const openBranch = p.status === "open" || (p.pending && p.status !== "closed");
      if (!openBranch) st.confirmWithdraw = false;
      if (openBranch) {
        if (st.confirmWithdraw) {
          wrap.appendChild(makeEl("p", { class: "plain stop-rule", id: `sol-offer-withdraw-say-${o.offer}`, text: OFFER_WITHDRAW_SAY }));
          row.appendChild(makeEl("button", { type: "button", class: "sol-btn-danger", id: `sol-offer-withdraw-confirm-${o.offer}`, disabled: st.busy ? true : null, onclick: () => { st.confirmWithdraw = false; return onOfferStatus(o.offer, "closed", true, p.d); }, text: "Withdraw offer" }));
          row.appendChild(makeEl("button", { type: "button", class: "btn ghost sm", id: `sol-offer-withdraw-back-${o.offer}`, disabled: st.busy ? true : null, onclick: () => { st.confirmWithdraw = false; render(); }, text: "Back" }));
        } else {
          row.appendChild(makeEl("button", { type: "button", class: "btn sm", id: `sol-offer-withdraw-${o.offer}`, disabled: st.busy ? true : null, onclick: () => { st.confirmWithdraw = true; render(); }, text: "Withdraw offer" }));
        }
      }
      if (row.children.length) wrap.appendChild(row);
      if (p.status === "open" && !p.pending) wrap.appendChild(makeEl("p", { class: "plain dim", text: p.mark_taken ? "The program marks it taken when the other person's NOID funding is seen on a swap of yours with these terms." : "It is not marked taken by itself: withdraw it when you have your partner." }));
      if (p.delete_line) wrap.appendChild(makeEl("p", { class: "plain dim", text: p.delete_line }));
      addMsg();
      return wrap;
    }
    if (p && p.expired) wrap.appendChild(makeEl("p", { class: "plain dim", text: "Your offer on the board has expired by itself. It is not posted again unless you prepare a new one." }));
    if (p) return wrap;
    wrap.appendChild(makeEl("h4", { text: "Post to the offers board" }));
    if (!st.preview) {
      wrap.appendChild(makeEl("p", { class: "plain", text: "Optional. The public offers board (no1dswap.github.io) lists offers so that someone can find yours. You do not need it if you already have someone to swap with." }));
      wrap.appendChild(makeEl("p", { class: "plain dim", text: "This uses the network, and only when you confirm on the next step." }));
      const note = makeEl("input", { type: "text", id: `sol-offer-note-${o.offer}`, name: "offer_note", class: "sol-input", maxlength: "140", autocomplete: "off", spellcheck: "false", placeholder: "A short note (optional)", "aria-label": "A short note for the offer (optional)", oninput: (ev) => { st.note = ev.target.value; } });
      note.value = st.note;
      const tick = makeEl("input", { type: "checkbox", id: `sol-offer-mark-${o.offer}`, name: "offer_mark_taken", checked: st.mark ? true : null, onchange: (ev) => { st.mark = ev.target.checked === true; } });
      const handoverTick = makeEl("input", {
        type: "checkbox",
        id: `sol-offer-handover-${o.offer}`,
        name: "offer_enable_handover",
        checked: st.enableHandover !== false ? true : null,
        onchange: (ev) => {
          st.enableHandover = ev.target.checked === true;
        },
      });
      wrap.appendChild(makeEl("div", { class: "sol-field full" }, note));
      wrap.appendChild(makeEl("label", { class: "sol-check", for: `sol-offer-mark-${o.offer}` }, tick, "Mark it taken when the other person's NOID funding is seen"));
      wrap.appendChild(makeEl("label", { class: "sol-check", for: `sol-offer-handover-${o.offer}` }, handoverTick, "Enable automatic encrypted handover (keep app open)"));
      wrap.appendChild(makeEl("div", { class: "sol-btn-row" }, makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-preview-${o.offer}`, disabled: st.busy || o.key_ready === false ? true : null, onclick: () => onOfferPreview(o.offer), text: "Post to the offers board…" })));
    } else {
      const pv = st.preview;
      wrap.appendChild(makeEl("p", { class: "plain", text: "This is exactly what will be published:" }));
      wrap.appendChild(offerFacts(pv.lines.map((ln) => [ln.k, ln.v, true])));
      wrap.appendChild(makeEl("p", { class: "plain dim", text: st.enableHandover !== false ? "Automatic encrypted handover: enabled (keep this app open for automatic file exchange)." : "Automatic encrypted handover: off (manual file exchange only)." }));
      wrap.appendChild(makeEl("p", { class: "plain", text: `Relays: ${pv.relays.map((u) => String(u).replace("wss://", "")).join(", ")}` }));
      wrap.appendChild(makeEl("p", { class: "plain stop-rule", id: `sol-offer-say-${o.offer}`, text: OFFER_SAY }));
      wrap.appendChild(
        makeEl(
          "div",
          { class: "sol-btn-row" },
          makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-publish-${o.offer}`, disabled: st.busy ? true : null, onclick: () => onOfferPost(o.offer), text: "Publish offer" }),
          makeEl("button", { type: "button", class: "btn ghost sm", id: `sol-offer-back-to-note-${o.offer}`, disabled: st.busy ? true : null, onclick: () => { st.preview = null; st.msg = ""; render(); }, text: "Back" })
        )
      );
    }
    addMsg();
    return wrap;
  }

  /** The swap made from the offer: Bob pastes the other person's file; the offer fixes the name, the terms, the Solana address and the sealed key. */
  function renderOfferSwap(o) {
    const st = offerState(o.offer);
    const existing = Array.isArray(ui.swaps) ? ui.swaps.find((s) => s && s.id === o.swap_name) : null;
    if (existing) {
      return makeEl(
        "div",
        { class: "sol-offer-swap" },
        makeEl("h4", { text: "Swap made from this offer" }),
        makeEl("p", { class: "plain", text: `Swap ${o.swap_name} is already made from this offer.` }),
        makeEl(
          "div",
          { class: "sol-btn-row" },
          makeEl("button", {
            type: "button",
            class: "sol-btn-primary",
            id: `sol-offer-open-swap-${o.offer}`,
            onclick: () => {
              offerUi.on = false;
              ui.activeTab = "swaps";
              ui.selectedSwapId = o.swap_name;
              ui.selectedSwap = existing;
              resetPerSwapState(o.swap_name);
              syncActionFromNext(existing);
              loadSwapDetail(o.swap_name).then(() => render()).catch(() => render());
              render();
            },
            text: "Open this swap",
          })
        )
      );
    }
    const area = makeEl("textarea", { id: `sol-offer-bundle-${o.offer}`, name: "offer_bundle_json", class: "sol-textarea", placeholder: "Paste the contents of the other person's .bundle.json file", oninput: (ev) => { st.bundle = ev.target.value; } });
    area.value = st.bundle;
    return makeEl(
      "div",
      { class: "sol-offer-swap" },
      makeEl("h4", { text: "When someone takes the offer" }),
      makeEl("p", { class: "plain", text: `The other person sends you a file. Paste it here: the program makes your swap from this offer, with this offer's terms and Solana address (${o.swap_name}). Before you lock, send the ${o.asset} to that address.` }),
      makeEl("div", { class: "sol-field full" }, makeEl("label", { for: `sol-offer-bundle-${o.offer}`, text: "The other person's file (paste its contents)" }), area),
      makeEl("div", { class: "sol-btn-row" }, makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-make-swap-${o.offer}`, disabled: st.busy || o.key_ready === false ? true : null, onclick: () => onOfferMakeSwap(o.offer), text: "Make the swap from this offer" }))
    );
  }

  function renderOfferSweep(o) {
    const st = offerState(o.offer);
    const assets = String(o.asset || "").toUpperCase() === "USDC" ? ["usdc", "sol"] : ["sol"];
    if (!st.sweepAsset || !assets.includes(st.sweepAsset)) st.sweepAsset = assets[0];
    const assetSel = makeEl(
      "select",
      {
        id: `sol-offer-sweep-asset-${o.offer}`,
        class: "sol-select",
        name: "offer_sweep_asset",
        onchange: (ev) => {
          st.sweepOpen = true;
          st.sweepAsset = ev.target.value;
          st.sweepConfirm = "";
          st.sweepDryRun = null;
          render();
        },
      },
      ...assets.map((a) => makeEl("option", { value: a, selected: st.sweepAsset === a ? true : null, text: a.toUpperCase() }))
    );
    assetSel.value = st.sweepAsset;
    const blocked = isMainnetBlocked(true);

    const toInp = makeEl("input", {
      id: `sol-offer-sweep-to-${o.offer}`,
      class: "sol-input",
      type: "text",
      name: "offer_sweep_to",
      value: st.sweepTo,
      placeholder: "Your own Solana wallet address (Base58)",
      autocomplete: "off",
      spellcheck: "false",
      oninput: (ev) => {
        st.sweepTo = ev.target.value;
        st.sweepDryRun = null;
        const prevEl = byId(`sol-offer-sweep-preview-${o.offer}`);
        if (prevEl && typeof prevEl.remove === "function") prevEl.remove();
        const expNow = expectedOfferSweepConfirm(st.sweepAsset, st.sweepTo);
        const expEl = byId(`sol-offer-sweep-expected-${o.offer}`);
        if (expEl) expEl.textContent = expNow || "Enter destination Solana address above";
        const btn = byId(`sol-offer-sweep-send-${o.offer}`);
        if (btn) {
          const dis = st.busy || blocked || o.key_ready === false || !expNow || st.sweepConfirm.trim() !== expNow;
          btn.disabled = dis;
          if (dis) btn.setAttribute("disabled", "");
          else btn.removeAttribute("disabled");
        }
      },
    });
    toInp.value = st.sweepTo;

    const expected = expectedOfferSweepConfirm(st.sweepAsset, st.sweepTo);
    const matched = Boolean(expected) && st.sweepConfirm.trim() === expected;
    const confirmInp = makeEl("input", {
      id: `sol-offer-sweep-confirm-${o.offer}`,
      class: "sol-input",
      type: "text",
      name: "offer_sweep_confirm",
      value: st.sweepConfirm,
      placeholder: expected || "Enter destination address above first",
      oninput: (ev) => {
        st.sweepConfirm = ev.target.value;
        const expNow = expectedOfferSweepConfirm(st.sweepAsset, st.sweepTo);
        const btn = byId(`sol-offer-sweep-send-${o.offer}`);
        if (btn) {
          const dis = st.busy || blocked || o.key_ready === false || !expNow || st.sweepConfirm.trim() !== expNow;
          btn.disabled = dis;
          if (dis) btn.setAttribute("disabled", "");
          else btn.removeAttribute("disabled");
        }
      },
    });
    confirmInp.value = st.sweepConfirm;

    const dr = st.sweepDryRun && st.sweepDryRun.result;
    const previewBox = dr
      ? makeEl(
          "div",
          { id: `sol-offer-sweep-preview-${o.offer}`, class: "sol-code-box", role: "status" },
          offerFacts([
            ["From", dr.from || o.bob_sol, true],
            ["To", dr.to || st.sweepTo.trim(), true],
            dr.asset === "sol"
              ? ["Sweep amount", formatLamportsSol(dr.sweepLamports || "0"), false]
              : [`Sweep amount (${dr.symbol || String(dr.asset || "").toUpperCase()})`, String(dr.amount || dr.amountUnits || "0"), false],
            ["Network fee", formatLamportsSol(dr.feeLamports || "0"), false],
          ])
        )
      : null;

    return makeEl(
      "details",
      {
        class: "sol-sweep-card",
        id: `sol-offer-sweep-${o.offer}`,
        open: st.sweepOpen || Boolean(st.sweepDryRun || st.sweepMsg || st.sweepOk) ? true : null,
        ontoggle: (ev) => {
          st.sweepOpen = Boolean(ev && ev.target && ev.target.open);
        },
      },
      makeEl("summary", { text: "Rescue coins sent to this offer address" }),
      String(o.asset || "").toUpperCase() === "USDC"
        ? makeEl("p", { class: "plain dim", text: "Sweep USDC first, then sweep SOL." })
        : null,
      makeEl(
        "div",
        { class: "sol-form-grid" },
        makeEl("div", { class: "sol-field" }, makeEl("label", { for: `sol-offer-sweep-asset-${o.offer}`, text: "Coin to sweep" }), assetSel),
        makeEl("div", { class: "sol-field full" }, makeEl("label", { for: `sol-offer-sweep-to-${o.offer}`, text: "Destination Solana address" }), toInp)
      ),
      makeEl(
        "div",
        { class: "sol-btn-row" },
        makeEl("button", {
          id: `sol-offer-sweep-check-${o.offer}`,
          type: "button",
          class: "btn sm",
          disabled: st.busy || blocked || o.key_ready === false ? true : null,
          onclick: () => onOfferSweep(o, false),
          text: "Preview sweep (nothing sent)",
        })
      ),
      makeEl(
        "div",
        { class: "sol-review-box" },
        makeEl("h4", { text: "Review and confirm" }),
        previewBox,
        makeEl(
          "div",
          { class: "sol-send-guard" },
          makeEl("div", { class: "sol-kv-k", text: "Type this exact phrase to send the sweep" }),
          makeEl("div", { id: `sol-offer-sweep-expected-${o.offer}`, class: "sol-confirm-expected", text: expected || "Enter destination Solana address above" }),
          makeEl("div", { class: "sol-field" }, makeEl("label", { for: `sol-offer-sweep-confirm-${o.offer}`, text: "Type exact confirmation phrase above" }), confirmInp),
          makeEl(
            "div",
            { class: "sol-btn-row" },
            makeEl("button", {
              id: `sol-offer-sweep-send-${o.offer}`,
              type: "button",
              class: "sol-btn-danger",
              disabled: st.busy || blocked || o.key_ready === false || !matched ? true : null,
              onclick: () => onOfferSweep(o, true),
              text: "Confirm Sweep",
            })
          )
        )
      ),
      st.sweepOk ? makeEl("p", { class: "plain", role: "status", text: st.sweepOk }) : null,
      st.sweepMsg ? makeEl("p", { class: "attn", role: "alert", text: st.sweepMsg }) : null
    );
  }

  function renderOfferCard(o) {
    const st = offerState(o.offer);
    const p = o.posted;
    const chip = p ? (p.expired ? "Ended" : p.pending ? "Not accepted yet" : p.status === "open" ? "Up on the board" : p.status === "taken" ? "Taken" : "Withdrawn") : "Prepared";
    return makeEl(
      "section",
      { class: "sol-card sol-offer-card", id: `sol-offer-card-${o.offer}` },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: `${o.noid_amount} NOID for ${o.amount} ${o.asset}` }), makeEl("span", { class: "sol-pill", text: chip })),
      offerFacts([
        ["You give", `${o.amount} ${o.asset}`],
        ["You get", `${o.noid_amount} NOID`],
        ["Your Solana address", o.bob_sol, true],
        ["Your Parano1d address", o.bob_noid, true],
        ["Refund deadlines", o.refund],
      ]),
      makeEl("p", { class: "plain dim", id: `sol-offer-fund-warn-${o.offer}`, text: "Do not send SOL or USDC to this address until someone takes the offer and you make the swap." }),
      offerKeyBox(o),
      renderOfferBoard(o),
      renderOfferSwap(o),
      renderOfferSweep(o),
      st.busy ? makeEl("p", { class: "plain dim", role: "status", text: "Working…" }) : null
    );
  }

  function renderOfferScreen() {
    const coin = offerUi.coin;
    const COIN = coin.toUpperCase();
    const f = offerUi.form;
    const blocked = isMainnetBlocked(true);
    const locked = Boolean(ui.capabilities && ui.capabilities.passphraseStatus && !ui.capabilities.passphraseStatus.ready);
    const head = makeEl(
      "header",
      { class: "sol-head" },
      makeEl(
        "div",
        { class: "sol-title-wrap" },
        makeEl("button", { id: "sol-offer-close", type: "button", class: "pg-back", "aria-label": "Back to your swaps", onclick: () => close(), text: "← Your swaps" }),
        makeEl("h2", { class: "sol-title", id: "sol-offer-title" }, mark("noid"), chainMark("sol", "sm") || mark("sol"), " Post an offer"),
        makeEl("p", { class: "sol-subtitle", id: "sol-offer-line", text: `You give ${COIN} and get NOID. Nothing is posted until you confirm.` })
      ),
      makeEl("div", { class: "sol-head-tools" }, makeEl("span", { class: "sol-pill ok", text: "Solana mainnet" }))
    );
    const coinRow = makeEl(
      "div",
      { class: "sol-offer-coins", role: "group", "aria-label": "You give" },
      ...["sol", "usdc"].map((c) =>
        makeEl("button", { type: "button", id: `sol-offer-coin-${c}`, class: `btn sm${c === coin ? " primary" : ""}`, "aria-pressed": c === coin ? "true" : "false", disabled: offerUi.busy ? true : null, onclick: () => { offerUi.coin = c; render(); }, text: c.toUpperCase() })
      )
    );
    const mk = (id, name, label, placeholder, key, hint) => {
      const inp = makeEl("input", { id, class: "sol-input", type: "text", name, placeholder, autocomplete: "off", spellcheck: "false", oninput: (ev) => { offerUi.form[key] = ev.target.value; } });
      inp.value = f[key];
      return makeEl("div", { class: "sol-field" }, makeEl("label", { for: id, text: label }), inp, hint ? makeEl("small", { class: "sol-hint", text: hint }) : null);
    };
    const form = makeEl(
      "section",
      { class: "sol-card", id: "sol-offer-form" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "The offer" })),
      makeEl("div", { class: "sol-field full" }, makeEl("label", { text: "You give" }), coinRow),
      makeEl(
        "div",
        { class: "sol-form-grid" },
        mk("sol-offer-noid-amount", "offer_noid_amount", "NOID you get", "10", "noid", "up to 500 NOID"),
        mk("sol-offer-amount", "offer_amount", `${COIN} you give`, coin === "sol" ? "0.5" : "100", "amount", OFFER_LIMIT_TEXT[coin]),
        mk("sol-offer-bob-noid", "offer_bob_noid", "Your Parano1d address (where the NOID you buy goes)", "Your Parano1d address", "bobNoid")
      ),
      makeEl("p", { class: "plain", id: "sol-offer-keysay", text: "The program makes a new Solana address for this offer and keeps its key sealed on this computer. That key is not in your backup file (.no1dbackup): after you press the button, the offer shows where it is kept and lets you save a dedicated encrypted offer backup." }),
      makeEl("p", { class: "plain dim", text: "Refund deadlines: Solana about 1 hour, NOID about 4 hours 34 minutes. Nothing is sent to any chain or relay by this button." }),
      makeEl("div", { class: "sol-btn-row" }, makeEl("button", { id: "sol-offer-prepare", type: "button", class: "sol-btn-primary", disabled: offerUi.busy || blocked || locked ? true : null, onclick: () => onOfferPrepare(), text: "Prepare the offer" })),
      offerUi.msg ? makeEl("p", { class: "attn", role: "alert", id: "sol-offer-msg", text: offerUi.msg }) : null
    );
    const cards = offerUi.list.map((o) => renderOfferCard(o));
    const listSec = cards.length ? makeEl("div", { class: "sol-offer-list", id: "sol-offer-list" }, makeEl("h3", { class: "sol-offer-list-head", text: "Your offers" }), ...cards) : null;
    return makeEl("div", { class: "sol-shell sol-offer-shell", id: "sol-offer-screen" }, head, renderSubNav(), renderOfferBanners(), makeEl("div", { class: "sol-col sol-offer-col" }, form, listSec));
  }

  async function openOfferScreen(coin) {
    offerUi.on = true;
    ui.activeTab = "offers";
    offerUi.coin = coin === "usdc" ? "usdc" : "sol";
    offerUi.msg = "";
    setNotice(null);
    ui.open = true;
    render();
    await Promise.all([prefillOfferForm(), loadOffers(), !ui.loadedOnce && !ui.loading ? refresh() : Promise.resolve()]);
    render();
  }

  // The tab's title while this screen is open; the page's own title comes back when it closes (the page does not write its title while a screen is over it).
  const PANEL_TITLE = "Solana, No1d Swap";
  let titleBeforeOpen = null;
  function syncTitle() {
    if (typeof document === "undefined" || !document) return;
    if (ui.open) {
      if (titleBeforeOpen === null) titleBeforeOpen = typeof document.title === "string" ? document.title : "";
      document.title = PANEL_TITLE;
    } else if (titleBeforeOpen !== null) {
      if (document.title === PANEL_TITLE) document.title = titleBeforeOpen;
      titleBeforeOpen = null;
    }
  }

  function render() {
    if (!rootEl) rootEl = byId("sol-root");
    if (!rootEl) return;
    setHidden(rootEl, !ui.open);
    syncToggleButtons();
    syncTitle();
    if (!ui.open) return;
    if (offerUi.on) {
      rootEl.textContent = "";
      rootEl.appendChild(renderOfferScreen());
      return;
    }

    const passReady = Boolean(ui.capabilities && ui.capabilities.passphraseReady);
    const passPill = ui.capabilities
      ? makeEl("span", {
          id: "sol-pass-pill",
          class: passReady ? "sol-pill ok" : "sol-pill warn",
          text: passReady ? "Signing ready" : "Signing locked",
        })
      : makeEl("span", { id: "sol-pass-pill", class: "sol-pill", text: ui.loading ? "Loading..." : "Offline" });

    const refreshBtn = makeEl("button", {
      id: "sol-refresh-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.loading || ui.busy ? true : null,
      onclick: () => refresh(),
      text: "Refresh Solana",
    });

    // Back is the first thing in the header, on the left, where a person looks for it (it keeps the id the Close button had)
    const closeBtn = makeEl("button", {
      id: "sol-close-btn",
      type: "button",
      class: "pg-back",
      "aria-label": "Back to your swaps",
      onclick: () => close(),
      text: "← Your swaps",
    });

    const head = makeEl(
      "header",
      { class: "sol-head" },
      makeEl(
        "div",
        { class: "sol-title-wrap" },
        closeBtn,
        makeEl("h2", { class: "sol-title" }, mark("noid"), chainMark("sol", "sm") || mark("sol"), " Swap NOID for Solana"),
        makeEl("p", {
          class: "sol-subtitle",
          text: "Swap NOID for SOL or USDC directly. There is no bridge, and nobody holds your coins.",
        })
      ),
      makeEl("div", { class: "sol-head-tools" }, passPill, refreshBtn)
    );

    const selectedIsMainnet = ui.selectedSwap ? ui.selectedSwap.profile === "sol-mainnet" : ui.config.profile === "sol-mainnet";
    const missingSolRpc = !ui.config.rpc.trim() || (selectedIsMainnet && !ui.config.rpc2.trim());
    const missingNoidRpc = !ui.config.noidRpc.trim() || (selectedIsMainnet && !ui.config.noidRpc2.trim());
    const missingRpcs = missingSolRpc || missingNoidRpc;
    const rpcPrompt = missingRpcs
      ? makeEl(
          "div",
          { id: "sol-rpc-prompt", class: "sol-rpc-prompt", role: "status" },
          makeEl("span", {
            text: missingSolRpc && missingNoidRpc
              ? "Solana and Parano1d connections need setup before running live swaps."
              : missingSolRpc
                ? (selectedIsMainnet && ui.config.rpc.trim() ? "A second Solana mainnet connection is required." : "Solana connection is not configured yet.")
                : (selectedIsMainnet && ui.config.noidRpc.trim() ? "A second Parano1d mainnet connection is required." : "Parano1d connection is not configured yet."),
          }),
          makeEl("button", {
            id: "sol-rpc-prompt-btn",
            type: "button",
            class: "btn ghost sm",
            onclick: () => setTab("settings"),
            text: "Set up Solana connection",
          })
        )
      : null;

    const swapsView = makeEl(
      "div",
      {
        id: "sol-view-swaps",
        class: "sol-tabpanel",
        role: "tabpanel",
        "aria-labelledby": "sol-tab-swaps",
        hidden: ui.activeTab !== "swaps" ? true : null,
      },
      rpcPrompt,
      makeEl(
        "div",
        { class: ui.swaps.length > 0 ? "sol-swaps-layout has-swaps" : "sol-swaps-layout" },
        ui.swaps.length > 0 ? renderSwapListCard() : makeEl("div", { id: "sol-swap-list", hidden: true }),
        renderInspectorCard()
      )
    );

    const newSwapView = makeEl(
      "div",
      {
        id: "sol-view-new",
        class: "sol-tabpanel",
        role: "tabpanel",
        "aria-labelledby": "sol-tab-new",
        hidden: ui.activeTab !== "new" ? true : null,
      },
      makeEl("div", { class: "sol-focused-col" }, renderAssetPickerCard(), renderInvitationCard(), renderCreateCard())
    );

    const settingsView = makeEl(
      "div",
      {
        id: "sol-view-settings",
        class: "sol-tabpanel",
        role: "tabpanel",
        "aria-labelledby": "sol-tab-settings",
        hidden: ui.activeTab !== "settings" ? true : null,
      },
      makeEl("div", { class: "sol-focused-col" }, renderSettingsCard())
    );

    const shell = makeEl("div", { class: "sol-shell" }, head, renderSubNav(), renderBanners(), swapsView, newSwapView, settingsView);
    rootEl.textContent = "";
    rootEl.appendChild(shell);
  }

  /**
   * Shows another tab of the drawn screen without drawing it again: the tab panels are all there, only `hidden` and `aria-selected` change, so the fields keep
   * what was typed and the screen does not blink. False when it must be drawn instead (the offers screen was on, or the freeze banner depends on the tab).
   */
  function showTabInPlace(next) {
    if (!rootEl || !ui.open || typeof rootEl.querySelector !== "function") return false;
    const views = { swaps: rootEl.querySelector("#sol-view-swaps"), new: rootEl.querySelector("#sol-view-new"), settings: rootEl.querySelector("#sol-view-settings") };
    if (!views.swaps || !views.new || !views.settings || !rootEl.querySelector("#sol-subnav")) return false;
    const freezeFollowsTab = Boolean(activeFreezeWarning()) && Boolean(ui.selectedSwap && (ui.selectedSwap.asset === "usdc" || ui.selectedSwap.asset === "usdt"));
    if (freezeFollowsTab) return false;
    for (const [id, view] of Object.entries(views)) setHidden(view, id !== next);
    for (const id of ["swaps", "new", "offers", "settings"]) {
      const b = rootEl.querySelector(`#sol-tab-${id}`);
      if (b) b.setAttribute("aria-selected", id === next ? "true" : "false");
    }
    return true;
  }

  function setTab(tab) {
    const next = String(tab || "swaps").toLowerCase();
    if (next === "offers") {
      return openOfferScreen(offerUi.coin);
    }
    const wasOffers = offerUi.on;
    offerUi.on = false;
    if (next === "new" || next === "settings" || next === "swaps") {
      ui.activeTab = next;
    } else {
      ui.activeTab = "swaps";
    }
    if (wasOffers || !showTabInPlace(ui.activeTab)) render();
    return Promise.resolve(getState());
  }

  function init(helpers = {}) {
    H = helpers || {};
    rootEl = byId("sol-root");
    const btn = byId("sol-toggle");
    if (btn && !btn.dataset.solWired) {
      btn.dataset.solWired = "1";
      btn.addEventListener("click", () => toggle());
    }
    syncToggleButtons();
  }

  async function open() {
    offerUi.on = false;
    if (ui.activeTab === "offers") ui.activeTab = "swaps";
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  async function openSwap(swapId) {
    const targetId = typeof swapId === "string" ? swapId.trim().replace(/^sol:/, "") : "";
    offerUi.on = false;
    ui.activeTab = "swaps";
    ui.open = true;
    if (targetId) {
      ui.selectedSwapId = targetId;
      const existing = ui.swaps.find((s) => s && s.id === targetId && !s.error);
      if (existing) {
        ui.selectedSwap = existing;
        syncActionFromNext(existing);
      } else {
        ui.selectedSwap = null;
      }
      resetPerSwapState(targetId);
    }
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    if (targetId) {
      const found = ui.swaps.find((s) => s && s.id === targetId && !s.error);
      if (found) {
        if (ui.selectedSwapId !== found.id) resetPerSwapState(found.id);
        ui.selectedSwapId = found.id;
        ui.selectedSwap = found;
        syncActionFromNext(found);
      } else {
        if (ui.selectedSwapId !== targetId) resetPerSwapState(targetId);
        ui.selectedSwapId = targetId;
      }
      try {
        await loadSwapDetail(targetId);
      } catch {
        if (!found) {
          const firstValid = ui.swaps.find((s) => s && s.id && !s.error) || null;
          ui.selectedSwapId = firstValid ? firstValid.id : null;
          ui.selectedSwap = firstValid;
          resetPerSwapState(firstValid ? firstValid.id : "");
          if (firstValid) {
            await loadSwapAutopilot(firstValid.id);
          }
        }
      }
      render();
    }
    return getState();
  }

  async function openOffer(coin) {
    await openOfferScreen(coin || offerUi.coin || "sol");
    return getState();
  }

  function close() {
    ui.open = false;
    offerUi.on = false;
    if (ui.activeTab === "offers") ui.activeTab = "swaps";
    render();
    if (typeof H.onClose === "function") H.onClose();
    return getState();
  }

  async function toggle() {
    if (ui.open) return close();
    return open();
  }

  /** Opens the panel on one coin (from the "Swap NOID with" row of New swap). Only the coins this release offers are taken. */
  async function openWithAsset(asset, opts) {
    const a = String(asset || "").toLowerCase();
    if (opts && opts.offer === true && (a === "sol" || a === "usdc")) return openOfferScreen(a); // "Post an offer": its own screen, SOL or USDC only
    offerUi.on = false;
    ui.activeTab = "new";
    if (a === "sol" || a === "usdc" || (a === "usdt" && usdtOffered())) applyAssetChange(a);
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  async function openWithInvite(payload) {
    offerUi.on = false;
    ui.activeTab = "new";
    fillFromInvitePayload(payload);
    setNotice("ok", "Loaded Solana invitation into the swap form.");
    setLog("ok", payload);
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  function getState() {
    return {
      open: ui.open,
      activeTab: offerUi.on ? "offers" : ui.activeTab,
      loading: ui.loading,
      busy: ui.busy,
      loadedOnce: ui.loadedOnce,
      capabilities: ui.capabilities,
      swaps: ui.swaps,
      selectedSwapId: ui.selectedSwapId,
      selectedSwap: ui.selectedSwap,
      profile: ui.config.profile,
      asset: ui.config.asset,
      programId: ui.config.programId,
      mainnetBlocked: isMainnetBlocked(),
      createForm: { ...ui.createForm },
      depositPlan: { ...ui.depositPlan },
      noidBalance: { ...ui.noidBalance },
      autopilot: { ...ui.autopilot },
      offer: { on: offerUi.on, coin: offerUi.coin, offers: offerUi.list.length },
      notice: ui.notice,
      log: { ...ui.log },
    };
  }

  const api = {
    init,
    toggle,
    open,
    openSwap,
    openOffer,
    openWithOffer: openOffer,
    setTab,
    close,
    openWithAsset,
    openWithInvite,
    refresh,
    getState,
  };

  window.NoidSolPanel = api;
  window.No1dSol = api;
})();
