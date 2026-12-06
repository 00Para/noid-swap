/* noid-swap Solana HTLC atomic swap panel (window.NoidSolPanel).
 * Renders exclusively inside #sol-root via DOM APIs (createElement + textContent + addEventListener).
 * Strictly CSP-compliant: zero HTML strings, zero inline styling or handlers, zero secret persistence.
 */
(() => {
  "use strict";

  const DEFAULT_DEVNET_PROGRAM_ID = "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU";
  const DEFAULT_PROFILES = ["sol-devnet", "sol-rehearsal", "sol-mainnet"];
  const DEFAULT_ASSETS = ["sol", "usdc", "usdt"];
  const HTLC_ACTIONS = [
    { id: "lock", label: "Lock SOL/SPL", expectedKey: "lock" },
    { id: "claim", label: "Claim SOL/SPL", expectedKey: "claim" },
    { id: "refund", label: "Refund SOL/SPL", expectedKey: "refund" },
    { id: "refund_close", label: "Refund + Close", expectedKey: "refund_close" },
    { id: "close", label: "Close Escrow", expectedKey: "close" },
    { id: "claim_noid", label: "Claim NOID (external wallet)", expectedKey: "claim_noid" },
  ];

  let H = {};
  let rootEl = null;

  const release = () => (typeof window !== "undefined" && window.NoidRelease) || (typeof globalThis !== "undefined" && globalThis.NoidRelease) || {};
  const usdtOffered = () => release().SOL_USDT_UI_ENABLED === true;
  const startOnMainnet = () => release().SOL_START_ON_MAINNET === true;
  /** The release hides the test networks (release-scope.js TEST_NETWORKS_HIDDEN): only mainnet is offered, plus the network a page is already on, so a build without an approved mainnet program is not stranded. A page without the flag offers all. */
  const testNetworksHidden = () => release().TEST_NETWORKS_HIDDEN === true;
  const profilesShown = () => (testNetworksHidden() ? DEFAULT_PROFILES.filter((p) => p === "sol-mainnet" || p === ui.config.profile) : DEFAULT_PROFILES);

  const ui = {
    open: false,
    loading: false,
    busy: false,
    loadedOnce: false,
    capabilities: null,
    swaps: [],
    selectedSwapId: null,
    selectedSwap: null,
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
    },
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
  };

  function syncActionFromNext(swap) {
    const kind =
      swap && swap.nextAction && typeof swap.nextAction.kind === "string"
        ? swap.nextAction.kind.trim().toLowerCase()
        : "";
    const mapped = NEXT_KIND_TO_ACTION[kind];
    if (mapped && HTLC_ACTIONS.some((a) => a.id === mapped)) {
      ui.opForm.action = mapped;
      ui.opForm.typedConfirm = "";
    }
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
    "This swap's sealed Solana key lives inside sol/<swap>.sol.json in the program's data folder and is NOT included in your backup file (.no1dbackup). " +
    "Copy that .sol.json file somewhere safe and keep your recovery code (offline recovery: desktop/tools/recovery.js sol-passphrase <swap-name>).";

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

  function isMainnetBlocked() {
    if (ui.config.profile !== "sol-mainnet") return false;
    if (!ui.capabilities) return true;
    return ui.capabilities.mainnetBlocked !== false;
  }

  function isSwapMainnetBlocked(swap) {
    if (!swap || swap.profile !== "sol-mainnet") return false;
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
      profile,
      String(rawAsset).toUpperCase(),
      amtNoid ? `${amtNoid} NOID` : null,
      amtAsset ? `${amtAsset} ${String(rawAsset).toUpperCase()}` : null,
      bobSol ? `Solana address ${bobSol}` : null,
    ].filter(Boolean);
    ui.v3Box.summary = summaryParts.join(" | ");
  }

  async function loadSwapDetail(id) {
    if (!id) {
      ui.selectedSwap = null;
      return;
    }
    const detail = await apiJson("GET", `/api/sol/swaps/${encodeURIComponent(id)}`);
    if (ui.selectedSwapId !== id) return;
    if (detail && detail.swap) {
      ui.selectedSwap = detail.swap;
      ui.swaps = ui.swaps.map((s) => (s && s.id === detail.swap.id ? detail.swap : s));
      syncActionFromNext(detail.swap);
    }
  }

  async function prefillNoidRpcsFromSettings() {
    if (ui.config.noidRpc.trim() && ui.config.noidRpc2.trim()) return;
    try {
      const r = await apiJson("GET", "/api/settings");
      const s = r && r.settings;
      if (!s || typeof s !== "object") return;
      if (!ui.config.noidRpc.trim() && typeof s.noid_rpc === "string" && s.noid_rpc.trim()) {
        ui.config.noidRpc = s.noid_rpc.trim();
      }
      if (!ui.config.noidRpc2.trim() && typeof s.noid_rpc2 === "string" && s.noid_rpc2.trim()) {
        ui.config.noidRpc2 = s.noid_rpc2.trim();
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
        ui.opForm.tickLockId = "";
        ui.balanceBox = { swapId: "", address: "", asset: "", balance: null };
        ui.bundleExport = { swapId: "", filename: "", text: "" };
      }
      if (ui.selectedSwap) {
        syncActionFromNext(ui.selectedSwap);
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
      setNotice("warn", (isBob ? "Your NOID address is required." : "The other person's NOID address is required."));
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
    if (isAlice && !cf.aliceNoid.trim()) {
      setNotice("warn", "Your NOID address is required.");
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
        aliceNoid: isAlice ? cf.aliceNoid.trim() : undefined,
        bobNoid: cf.bobNoid.trim(),
        aliceReceiver: isAlice && genKey ? undefined : (cf.aliceReceiver.trim() || undefined),
        bobSender: isBob && genKey ? undefined : (cf.bobSender.trim() || undefined),
        hCreate: isAlice ? (cf.hCreate.trim() || undefined) : undefined,
        timelock: cf.timelock.trim() || undefined,
        bundle: isBob ? parsedBundle : undefined,
        generateSolKey: genKey,
        noidRpc: ui.config.noidRpc.trim() || undefined,
        allowPlainHttp: ui.config.profile !== "sol-mainnet" ? Boolean(ui.config.allowPlainHttp) : false,
      };
      const res = await apiJson("POST", "/api/sol/swaps/create", body);
      ui.createForm.bundleText = "";
      ui.opForm.tickLockId = "";
      if (res && res.swap && res.swap.id) {
        ui.selectedSwapId = res.swap.id;
        ui.selectedSwap = res.swap;
        syncActionFromNext(res.swap);
      }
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
      }
      setNotice("ok", `Selftest completed for ${swap.id}.`);
      setLog("ok", res);
    });
  }

  async function onTick(write) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (!ui.config.noidRpc.trim() || !ui.config.rpc.trim()) {
      setNotice("warn", "Both Parano1d NOID RPC URL and Solana RPC URL are required to run Tick.");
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
      setNotice("ok", `Tick (${write ? "--write" : "dry-run"}) completed for ${swap.id}.`);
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

  function currentActionSpec() {
    return HTLC_ACTIONS.find((a) => a.id === ui.opForm.action) || HTLC_ACTIONS[0];
  }

  function actionLabelForSwap(spec, swap) {
    if (spec && spec.id === "claim_noid" && swap && swap.role === "alice") {
      return "Refund NOID from your own wallet";
    }
    return spec ? spec.label : "";
  }

  function expectedConfirmForActive() {
    const swap = ui.selectedSwap;
    if (!swap || !swap.expectedConfirms) return "";
    const spec = currentActionSpec();
    if (spec.id === "claim_noid") {
      const key = swap.role === "alice" ? "refund_noid" : "claim_noid";
      return swap.expectedConfirms[key] || "";
    }
    return swap.expectedConfirms[spec.expectedKey] || "";
  }

  async function onHtlcAction(send) {
    const swap = ui.selectedSwap;
    if (!swap) return;
    if (isSwapMainnetBlocked(swap)) {
      setNotice("danger", "Mainnet is fail-closed: cannot execute Mainnet HTLC actions.");
      render();
      return;
    }
    const spec = currentActionSpec();
    const actionLabel = actionLabelForSwap(spec, swap);
    const backendAction = spec.id === "refund_close" ? "refund" : spec.id;
    const expected = expectedConfirmForActive();

    if (backendAction === "claim_noid") {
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
      if (ui.opForm.priorityFee.trim() && backendAction !== "claim_noid") body.priorityFee = ui.opForm.priorityFee.trim();
      if (ui.opForm.maxPriorityFee.trim() && backendAction !== "claim_noid") body.maxPriorityFee = ui.opForm.maxPriorityFee.trim();

      if (backendAction === "claim_noid") {
        body.noidRpc = ui.config.noidRpc.trim();
        if (ui.config.noidRpc2.trim()) body.noidRpc2 = ui.config.noidRpc2.trim();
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
        setNotice("ok", `Sweep check passed for ${swap.id} (nothing sent). Review the amounts below to confirm.`);
      }
      setLog("ok", res);
    });
  }

  /** The coin's mark, or nothing when the page gave no glyph helper or the coin has none. */
  function mark(coin) {
    return H && typeof H.coinGlyph === "function" ? H.coinGlyph(coin, "sm") : null;
  }

  function assetPillClass(asset) {
    if (asset === "usdc") return "sol-pill asset-usdc";
    if (asset === "usdt") return "sol-pill asset-usdt";
    return "sol-pill asset-sol";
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

    const freeze = activeFreezeWarning();
    if (freeze) {
      list.push(
        makeEl(
          "div",
          { id: "sol-freeze-banner", class: "sol-banner warn", role: "alert" },
          makeEl("div", { class: "sol-banner-title", text: "The issuer of USDC can freeze it" }),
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

  function renderConfigCard() {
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

    const pinnedMainnetProg =
      ui.capabilities && ui.capabilities.profiles && ui.capabilities.profiles["sol-mainnet"] && ui.capabilities.profiles["sol-mainnet"].pinnedProgram;
    const progInput = makeEl("input", {
      id: "sol-program-id",
      class: "sol-input",
      type: "text",
      name: "program_id",
      value: ui.config.programId,
      placeholder: mainnetSelected ? (pinnedMainnetProg || "No pinned Mainnet program ID") : DEFAULT_DEVNET_PROGRAM_ID,
      oninput: (ev) => {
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
      text: "Check Program",
    });

    const mainnetNote = mainnetSelected
      ? "Mainnet uses real funds. Mainnet requires 2 distinct Solana connections and 2 distinct Parano1d connections."
      : "A test network: nothing here is real money.";
    return makeEl(
      "section",
      { class: "sol-card" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "What you get" })),
      makeEl("div", { class: "sol-form-grid" }, makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-asset-select", text: "Coin to swap NOID for" }), assetSel)),
      makeEl(
        "details",
        { class: "sol-adv", id: "sol-adv" },
        makeEl("summary", { text: "Advanced: network and connections" }),
        makeEl("p", { class: "sol-hint", text: mainnetNote }),
        makeEl("div", { class: "sol-card-head" }, makeEl("span", {}), checkBtn),
        makeEl(
          "div",
          { class: "sol-form-grid" },
          makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-profile-select", text: "Network" }), profileSel),
          makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-program-id", text: "Swap program (address)" }), progInput),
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
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "Invite code" }), parseBtn),
      makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-v3-code", text: "Paste an invite code" }), codeArea),
      canonicalBox,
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
    );
  }

  function renderCreateCard() {
    const cf = ui.createForm;
    const isAlice = cf.role === "alice";
    const isBob = cf.role === "bob";
    const genKey = Boolean(cf.generateSolPubkey);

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
        mkField("sol-create-alice-noid", "alice_noid", isAlice ? "Your NOID address (required)" : "The other person's NOID address (from their file)", isAlice ? "Your NOID address" : "Filled in from their file", "aliceNoid", { disabled: isBob }),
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
        ),
        mkField("sol-create-hcreate", "h_create", "NOID block height (optional)", "Looked up for you if blank", "hCreate", { disabled: isBob }),
        mkField("sol-create-timelock", "timelock", "Refund time, as a Unix timestamp (optional)", "Only if you were given one", "timelock")
      ),
      makeEl(
        "div",
        { class: "sol-field full" },
        makeEl("label", {
          for: "sol-create-bundle-json",
          text: isBob ? "The other person's file (paste its contents)" : `The other person's file (only when you give ${ui.config.asset.toUpperCase()})`,
        }),
        bundleArea
      ),
      makeEl("label", { class: "sol-check" }, sealChk, "Make a fresh Solana address for this swap (its key stays sealed on this computer)"),
      makeEl(
        "p",
        { id: "sol-create-key-warn", class: "sol-hint", role: "note", text: `${SOL_KEY_BACKUP_SAY} Data folder: ${SOL_DATA_FOLDER_SAY}` }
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
        items.push(
          makeEl(
            "button",
            {
              type: "button",
              class: selected ? "sol-swap-item selected" : "sol-swap-item",
              onclick: () => {
                ui.selectedSwapId = sw.id;
                ui.selectedSwap = sw;
                ui.opForm.typedConfirm = "";
                ui.opForm.tickLockId = "";
                ui.balanceBox = { swapId: "", address: "", asset: "", balance: null };
                ui.bundleExport = { swapId: "", filename: "", text: "" };
                syncActionFromNext(sw);
                loadSwapDetail(sw.id).then(() => render()).catch(() => render());
                render();
              },
            },
            makeEl(
              "div",
              { class: "sol-swap-item-top" },
              makeEl("span", { class: "sol-swap-id", text: sw.id }),
              makeEl(
                "div",
                { class: "sol-btn-row" },
                makeEl("span", { class: "sol-pill", text: sw.role === "alice" ? "You give NOID" : `You give ${sw.symbol || String(sw.asset || "").toUpperCase()}` }),
                makeEl("span", { class: assetPillClass(sw.asset) }, mark(String(sw.asset || "").toLowerCase()), sw.symbol || String(sw.asset || "").toUpperCase()),
                makeEl("span", { class: sw.isTerminal ? "sol-pill ok" : "sol-pill warn", text: sw.phase })
              )
            ),
            makeEl(
              "div",
              { class: "sol-swap-meta" },
              makeEl("span", { text: `${sw.noidAmount} NOID <-> ${sw.solAmount} ${sw.symbol || String(sw.asset || "").toUpperCase()}` }),
              makeEl("span", { text: sw.profile })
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

  function renderFundNoidBox(swap) {
    const fn = swap && swap.fundNoid;
    if (!fn) return null;
    const isAliceInitial = swap.role === "alice" && swap.phase === "created";
    return makeEl(
      "div",
      { id: "sol-fundnoid-card", class: "sol-fundnoid" },
      makeEl("div", {
        class: "sol-banner-title",
        text: isAliceInitial
          ? "Action needed: send the NOID from your Parano1d wallet"
          : "The other person's NOID funding (for reference)",
      }),
      makeEl("p", {
        class: "sol-hint",
        text:
          fn.instruction ||
          fn.note ||
          (isAliceInitial
            ? "This swap file holds no NOID wallet. Send the NOID yourself from your Parano1d wallet app, using the exact contract_root and amount_micronoid below, then run Tick (--write) to record finality."
            : "The other person sends the NOID from their own Parano1d wallet, using the exact contract_root and amount_micronoid below."),
      }),
      makeEl("div", { class: "sol-kv-k", text: "contract_root (Parano1d o1... address)" }),
      makeEl(
        "div",
        { class: "sol-copy-row" },
        makeEl("div", { id: "sol-fundnoid-root", class: "sol-mono-val", text: fn.contractRoot }),
        makeEl("button", {
          id: "sol-copy-fundnoid-root",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(fn.contractRoot, "contract_root"),
          text: "Copy",
        })
      ),
      makeEl("div", { class: "sol-kv-k", text: `amount_micronoid (${fn.amountNoid} NOID; max fee ${fn.maxFeeNoid} NOID)` }),
      makeEl(
        "div",
        { class: "sol-copy-row" },
        makeEl("div", { id: "sol-fundnoid-amount", class: "sol-mono-val", text: fn.amountMicronoid }),
        makeEl("button", {
          id: "sol-copy-fundnoid-amount",
          type: "button",
          class: "btn ghost sm",
          onclick: () => copyString(fn.amountMicronoid, "amount_micronoid"),
          text: "Copy",
        })
      )
    );
  }

  function renderInspectorCard() {
    const swap = ui.selectedSwap;
    if (!swap) {
      return makeEl(
        "section",
        { id: "sol-inspector", class: "sol-card" },
        makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "This swap" })),
        makeEl("p", { class: "sol-hint", text: "Open one of your Solana swaps, or paste an invite code, to see where it stands and what to do next." })
      );
    }

    const kv = (k, v) => makeEl("div", { class: "sol-kv-item" }, makeEl("span", { class: "sol-kv-k", text: k }), makeEl("span", { class: "sol-kv-v", text: v || "—" }));

    const nextBox = swap.nextAction
      ? makeEl(
          "div",
          { class: swap.nextAction.kind === "done" ? "sol-banner ok" : "sol-banner warn" },
          makeEl("div", { class: "sol-banner-title", text: `Next step: ${swap.nextAction.label}` }),
          makeEl("div", { class: "sol-banner-body", text: swap.nextAction.detail })
        )
      : null;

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
      text: "Check progress",
    });
    const tickWriteBtn = makeEl("button", {
      id: "sol-tick-write-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onTick(true),
      text: "Check progress and save",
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
      text: "Check address balance",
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
            kv("SOL Balance", formatLamportsSol(bal.solLamports || "0")),
            bal.token
              ? kv(
                  `${bal.token.symbol || swap.symbol || String(swap.asset || "").toUpperCase()} Balance`,
                  bal.token.exists
                    ? `${bal.token.amount || "0"} ${bal.token.symbol || ""}`
                    : `0 ${bal.token.symbol || ""} (no token account yet)`
                )
              : null,
            bal.token
              ? kv(
                  "ATA Frozen Status",
                  bal.token.isFrozen
                    ? "FROZEN (transfers blocked by issuer)"
                    : bal.token.exists
                      ? "Not frozen"
                      : "No token account yet"
                )
              : null
          ),
          Array.isArray(bal.warnings) && bal.warnings.length
            ? makeEl("p", { class: "sol-hint", text: bal.warnings.join(" | ") })
            : null
        )
      : null;

    const aliceBundleBox =
      swap.role === "alice"
        ? (() => {
            const exported = ui.bundleExport && ui.bundleExport.swapId === swap.id && ui.bundleExport.text;
            const exportArea = exported
              ? makeEl("textarea", {
                  id: "sol-bundle-export-text",
                  class: "sol-textarea",
                  name: "bundle_export",
                  readonly: true,
                  placeholder: "Public swap file (.bundle.json)",
                })
              : null;
            if (exportArea) exportArea.value = ui.bundleExport.text;
            return makeEl(
              "div",
              { id: "sol-bundle-export", class: "sol-field full" },
              makeEl(
                "div",
                { class: "sol-btn-row" },
                makeEl("button", {
                  id: "sol-copy-bundle-btn",
                  type: "button",
                  class: "btn ghost sm",
                  disabled: ui.busy ? true : null,
                  onclick: () => onCopyBundle(),
                  text: "Copy swap file (.bundle.json) for partner",
                })
              ),
              exportArea
                ? makeEl(
                    "div",
                    { class: "sol-field full" },
                    makeEl("label", { for: "sol-bundle-export-text", text: ui.bundleExport.filename || `${swap.id}.bundle.json` }),
                    exportArea
                  )
                : null
            );
          })()
        : null;

    const actionSel = makeEl(
      "select",
      {
        id: "sol-action-kind",
        class: "sol-select",
        name: "htlc_action",
        onchange: (ev) => {
          ui.opForm.action = ev.target.value;
          ui.opForm.typedConfirm = "";
          render();
        },
      },
      ...HTLC_ACTIONS.map((a) => {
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

    const needsTickLockId = swap.role === "alice" && timelockUnset && !swap.observedLockId;
    let tickLockIdField = null;
    if (needsTickLockId) {
      const tickLockInp = makeEl("input", {
        id: "sol-tick-lock-id",
        class: "sol-input",
        type: "text",
        name: "tick_lock_id",
        value: ui.opForm.tickLockId,
        placeholder: "Optional 64-hex lock ID from the other person (to find the escrow on Tick)",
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
      ui.opForm.action === "claim_noid" &&
      swap.role === "alice" &&
      Boolean(ui.capabilities && ui.capabilities.noidWalletConfigured === false);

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
      disabled: ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet || !confirmMatched ? true : null,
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
          const dis = ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet || !matchedNow;
          btn.disabled = dis;
          if (dis) btn.setAttribute("disabled", "");
          else btn.removeAttribute("disabled");
        }
      },
    });
    confirmInp.value = ui.opForm.typedConfirm;

    // The review: what will be sent, in words and with the exact amount, and one button. The phrase the server checks is filled in
    // from the swap's own expectedConfirms (the server still verifies it); typing it by hand stays available under Advanced.
    const reviewKey = `${swap.id}|${ui.opForm.action}|${expected}`;
    const reviewOpen = Boolean(expected) && ui.reviewKey === reviewKey;
    const reviewParts = /^SEND (\S+) (.+) ON (\S+)$/.exec(expected || "");
    const reviewNet = reviewParts ? reviewParts[3] : "";
    const reviewWhere = reviewNet === "MAINNET" ? "Solana mainnet: real funds" : reviewNet === "DEVNET" ? "Solana devnet: a test network" : reviewNet === "REHEARSAL" ? "A rehearsal network on this computer" : reviewNet || "unknown";
    const reviewAct = ui.opForm.action;
    const reviewAddr = (label, v) => (v ? kv(label, v) : null);
    const reviewBlocked = ui.busy || isSwapMainnetBlocked(swap) || aliceRefundNoWallet || !expected;
    const reviewOpenBtn = makeEl("button", {
      id: "sol-review-open-btn",
      type: "button",
      class: "sol-btn-danger",
      disabled: reviewBlocked ? true : null,
      onclick: () => {
        ui.reviewKey = reviewKey;
        render();
      },
      text: "Review and send",
    });
    const reviewSendBtn = makeEl("button", {
      id: "sol-review-send-btn",
      type: "button",
      class: "sol-btn-danger",
      disabled: reviewBlocked ? true : null,
      onclick: async () => {
        ui.opForm.typedConfirm = expected;
        ui.reviewKey = "";
        try {
          await onHtlcAction(true);
        } finally {
          // the filled-in phrase is for this one send: a failed send must not leave the hand-typed "Send now" button unlocked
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
    const reviewBox = reviewOpen
      ? makeEl(
          "div",
          { id: "sol-review", class: "sol-review-box", role: "group", "aria-label": "Check this before you send" },
          makeEl("h4", { text: "Check this, then confirm" }),
          makeEl(
            "div",
            { class: "sol-kv" },
            kv("What", actionLabelForSwap(currentActionSpec(), swap)),
            kv("Amount", reviewParts ? reviewParts[2] : expected),
            kv("Where", reviewWhere),
            reviewAddr("Program", swap.programId),
            reviewAct === "lock" ? reviewAddr("Can be claimed to", swap.aliceReceiver) : null,
            reviewAct === "claim" ? reviewAddr("Funds go to", swap.aliceReceiver) : null,
            reviewAct === "refund" || reviewAct === "refund_close" || reviewAct === "close" ? reviewAddr("A refund goes to", swap.bobSender) : null,
            kv("Swap", swap.id)
          ),
          reviewNet === "MAINNET" ? makeEl("p", { class: "sol-hint", text: "This sends a real transaction with real funds. It cannot be taken back." }) : null,
          makeEl("div", { class: "sol-btn-row" }, reviewSendBtn, reviewCancelBtn)
        )
      : makeEl("div", { id: "sol-review", class: "sol-btn-row" }, reviewOpenBtn);

    const claimNoidNote =
      aliceRefundNoWallet
        ? makeEl(
            "div",
            { id: "sol-alice-noid-refund-guide", class: "sol-banner warn", role: "alert" },
            makeEl("div", { class: "sol-banner-title", text: "Refund your NOID from your own Parano1d wallet" }),
            makeEl("div", {
              class: "sol-banner-body",
              text:
                `This desktop app does not hold your Parano1d wallet key. After Parano1d block ${swap.deadlineHeight || "(deadline)"} ` +
                `use the Parano1d wallet holding ${swap.aliceNoid || "your NOID address"} (contract root: ${swap.contractRoot || "in swap file"}), ` +
                `or run: swap-cli sol claim --swap ${swap.id}.sol.json --wallet <your-wallet> --noid-rpc <url1> --noid-rpc-2 <url2> --submit`,
            })
          )
        : ui.opForm.action === "claim_noid"
          ? makeEl("p", {
              class: "sol-hint",
              text: "claim_noid sends to the Parano1d node: you claim the NOID with the revealed secret, or, if you gave NOID, you refund it (this needs the server's --wallet-path).",
            })
          : null;

    if (ui.sweepForm.swapId !== swap.id) {
      ui.sweepForm.swapId = swap.id;
      ui.sweepForm.asset = swap.asset === "usdc" || swap.asset === "usdt" ? swap.asset : "sol";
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
              const expNow = expectedSweepConfirm(swap);
              const expEl = byId("sol-sweep-expected-confirm");
              if (expEl) expEl.textContent = expNow || "Enter destination Solana address above";
              const btn = byId("sol-sweep-send-btn");
              if (btn) {
                const matchedNow = Boolean(expNow) && ui.sweepForm.typedConfirm.trim() === expNow;
                const dis = ui.busy || isSwapMainnetBlocked(swap) || !matchedNow;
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
                const dis = ui.busy || isSwapMainnetBlocked(swap) || !matchedNow;
                btn.disabled = dis;
                if (dis) btn.setAttribute("disabled", "");
                else btn.removeAttribute("disabled");
              }
            },
          });
          sweepConfirmInp.value = ui.sweepForm.typedConfirm;
          const dr = ui.sweepForm.dryRun && ui.sweepForm.dryRun.result;
          const sweepDrySummary = dr
            ? makeEl(
                "div",
                { id: "sol-sweep-preview", class: "sol-review-box", role: "status" },
                makeEl("div", { class: "sol-kv" },
                  kv("From", dr.from || swap.solKeyPubkey || ""),
                  kv("To", dr.to || ui.sweepForm.to.trim()),
                  dr.asset === "sol"
                    ? kv("Sweep amount", formatLamportsSol(dr.sweepLamports || "0"))
                    : kv(`Sweep amount (${dr.symbol || String(dr.asset || "").toUpperCase()})`, String(dr.amount || dr.amountUnits || "0")),
                  kv("Network fee", formatLamportsSol(dr.feeLamports || "0")),
                  dr.createsDestinationAta ? kv("Creates destination token account", "Yes (rent paid from swap SOL)") : null,
                  dr.closesSourceAta ? kv("Closes empty source token account", `Yes (reclaims ${formatLamportsSol(dr.reclaimedRentLamports || "0")})`) : null
                )
              )
            : null;
          return makeEl(
            "details",
            { class: "sol-adv", id: "sol-sweep-section", open: swap.isTerminal ? true : null },
            makeEl("summary", { text: "Withdraw from swap address (Sweep to your wallet)" }),
            !swap.isTerminal
              ? makeEl("div", { class: "sol-banner warn", role: "alert" },
                  makeEl("div", { class: "sol-banner-body", text: `This swap is still in progress (${swap.phase}). Only sweep after the swap finishes or if you are rescuing unused coins.` }))
              : null,
            swap.asset === "usdc" || swap.asset === "usdt"
              ? makeEl("p", { class: "sol-hint", text: `Sweep ${swap.asset.toUpperCase()} first (this also reclaims token account rent back into this address), then sweep SOL.` })
              : null,
            makeEl(
              "div",
              { class: "sol-form-grid" },
              makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-sweep-asset", text: "Coin to sweep" }), sweepAssetSel),
              makeEl("div", { class: "sol-field full" }, makeEl("label", { for: "sol-sweep-to", text: "Destination Solana address" }), sweepToInp)
            ),
            makeEl(
              "div",
              { class: "sol-btn-row" },
              makeEl("button", {
                id: "sol-sweep-dryrun-btn",
                type: "button",
                class: "btn ghost sm",
                disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
                onclick: () => onSweep(false),
                text: "Check sweep first (nothing is sent)",
              })
            ),
            sweepDrySummary,
            makeEl(
              "div",
              { class: "sol-send-guard" },
              makeEl("div", { class: "sol-kv-k", text: "Type this exact phrase to send the sweep" }),
              makeEl("div", { id: "sol-sweep-expected-confirm", class: "sol-confirm-expected", text: sweepExpected || "Enter destination Solana address above" }),
              makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-sweep-confirm", text: "Type exact confirmation phrase above" }), sweepConfirmInp),
              makeEl(
                "div",
                { class: "sol-btn-row" },
                makeEl("button", {
                  id: "sol-sweep-send-btn",
                  type: "button",
                  class: "sol-btn-danger",
                  disabled: ui.busy || isSwapMainnetBlocked(swap) || !sweepConfirmMatched ? true : null,
                  onclick: () => onSweep(true),
                  text: "Sweep now",
                })
              )
            )
          );
        })()
      : null;

    const inspectorKeyWarn = swap.hasSolKey
      ? makeEl(
          "div",
          { id: "sol-inspector-key-warn", class: "sol-banner warn", role: "note" },
          makeEl("div", { class: "sol-banner-title", text: "Backup notice for this Solana swap key" }),
          makeEl("div", {
            class: "sol-banner-body",
            text: `File: sol/${swap.id}.sol.json (${SOL_DATA_FOLDER_SAY}). NOT in your .no1dbackup file. Copy this file and keep your recovery code (offline recovery: desktop/tools/recovery.js sol-passphrase ${swap.id}).`,
          })
        )
      : null;

    return makeEl(
      "section",
      { id: "sol-inspector", class: "sol-card" },
      makeEl(
        "div",
        { class: "sol-card-head" },
        makeEl("h3", { text: `Active Swap: ${swap.id}` }),
        makeEl(
          "div",
          { class: "sol-btn-row" },
          makeEl("span", { class: "sol-pill", text: swap.role === "alice" ? "You give NOID" : `You give ${swap.symbol || String(swap.asset || "").toUpperCase()}` }),
          makeEl("span", { class: assetPillClass(swap.asset) }, mark(String(swap.asset || "").toLowerCase()), swap.symbol || String(swap.asset || "").toUpperCase()),
          makeEl("span", { class: swap.isTerminal ? "sol-pill ok" : "sol-pill warn", text: swap.phase })
        )
      ),
      nextBox,
      makeEl(
        "div",
        { class: "sol-kv" },
        kv("Cluster / Profile", `${swap.profile} (${swap.cluster})`),
        kv("NOID Amount", `${swap.noidAmount} NOID (${swap.amountMicronoid} micro)`),
        kv("Solana Amount", `${swap.solAmount} ${swap.symbol || ""}`),
        kv("Program ID", swap.programId),
        kv(swap.role === "alice" ? "Your Solana address" : "The other person's Solana address", swap.aliceReceiver),
        kv(swap.role === "alice" ? "The other person's Solana address" : "Your Solana address", swap.bobSender),
        kv(swap.role === "alice" ? "Your NOID address" : "The other person's NOID address", swap.aliceNoid),
        kv(swap.role === "alice" ? "The other person's NOID address" : "Your NOID address", swap.bobNoid),
        kv("Sealed Signing Pubkey", swap.solKeyPubkey || "External / none"),
        kv("Escrow PDA", swap.observedEscrowPda || swap.escrowPda || (swap.pendingIntent && swap.pendingIntent.escrowPda) || "Derived on lock"),
        kv("Lock ID", swap.observedLockId || swap.lockId || (swap.pendingIntent && swap.pendingIntent.lockIdHex) || "None"),
        kv("Timelock (Unix)", swap.timelock ? String(swap.timelock) : "Unset")
      ),
      renderFundNoidBox(swap),
      aliceBundleBox,
      tickLockIdField,
      makeEl("div", { id: "sol-checks", class: "sol-btn-row" }, selftestBtn, tickReadBtn, tickWriteBtn, statusBtn, balanceBtn),
      balanceBox,
      makeEl(
        "div",
        { class: "sol-form-grid" },
        makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-action-kind", text: "Next step" }), actionSel),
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
          : null,
        ui.opForm.action !== "claim_noid" ? makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-op-priority-fee", text: "Priority Fee Override (micro-lamports/CU)" }), feeInp) : null,
        ui.opForm.action !== "claim_noid" ? makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-op-max-priority-fee", text: "Max Fee Cap (micro-lamports/CU, default 100000)" }), maxFeeInp) : null
      ),
      claimNoidNote,
      makeEl("div", { class: "sol-btn-row" }, dryRunBtn),
      reviewBox,
      makeEl(
        "details",
        { class: "sol-adv", id: "sol-typed" },
        makeEl("summary", { text: "Advanced: type the confirmation phrase yourself" }),
        makeEl(
          "div",
          { class: "sol-send-guard" },
          makeEl("div", { class: "sol-kv-k", text: "The phrase the program checks before it sends" }),
          makeEl("div", { id: "sol-expected-confirm", class: "sol-confirm-expected", text: expected || "Unavailable" }),
          makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-live-confirm-text", text: "Type exact confirmation phrase above" }), confirmInp),
          makeEl("div", { class: "sol-btn-row" }, sendBtn)
        )
      ),
      inspectorKeyWarn,
      sweepSection
    );
  }

  function renderLogCard() {
    const cls = ui.log.kind === "ok" ? "sol-log ok" : ui.log.kind === "err" ? "sol-log err" : "sol-log";
    return makeEl(
      "section",
      { class: "sol-card" },
      makeEl("div", { class: "sol-card-head" }, makeEl("h3", { text: "What happened" })),
      makeEl("pre", { id: "sol-log", class: cls, text: ui.log.text })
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
    const r = await offerRun(st, () => apiJson("POST", "/api/sol/offer/post", { offer: id, note: pv.note, mark_taken: pv.mark_taken, digest: pv.digest }));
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
    const r = await offerRun(st, () => apiJson("POST", "/api/sol/swaps/create", { offer: id, role: "bob", bundle: text }));
    if (r && r.swap && r.swap.id) {
      st.bundle = "";
      offerUi.on = false;
      ui.selectedSwapId = r.swap.id;
      ui.selectedSwap = r.swap;
      syncActionFromNext(r.swap);
      setNotice("ok", `The swap ${r.swap.id} was made from your offer, with the offer's Solana address and key. ${String(r.swap.asset || "").toLowerCase() === "sol" ? "Send the SOL to that address before you lock, with a little extra for the network fees: that address pays them." : `Send the ${String(r.swap.asset || "").toUpperCase() || "coins"} to that address before you lock, and a little SOL as well: that address pays the network fees.`}`);
      await refresh();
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
    if (ui.capabilities && ui.capabilities.mainnetBlocked === true) return;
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
  const offerKeyBox = (o) =>
    makeEl("div", { class: "sol-offer-keybox", id: `sol-offer-keybox-${o.offer}`, role: "note" }, makeEl("p", { class: "plain", text: OFFER_KEY_SAY }), offerFacts([["Folder", o.folder || "the offer's folder", true], ["Inside the program's data folder", OFFER_DATA_FOLDER, false], ["Key file", "sol-key.json", true], ["Swap name", o.swap_name, true]]), o.key_ready === false ? makeEl("p", { class: "plain stop-rule", role: "alert", text: "The key file is missing from this folder. Put it back before you use this offer: a swap cannot be made without it." }) : null);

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
          row.appendChild(makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-withdraw-confirm-${o.offer}`, disabled: st.busy ? true : null, onclick: () => { st.confirmWithdraw = false; return onOfferStatus(o.offer, "closed", true, p.d); }, text: "Withdraw offer" }));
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
      wrap.appendChild(makeEl("div", { class: "sol-field full" }, note));
      wrap.appendChild(makeEl("label", { class: "sol-check", for: `sol-offer-mark-${o.offer}` }, tick, "Mark it taken when the other person's NOID funding is seen"));
      wrap.appendChild(makeEl("div", { class: "sol-btn-row" }, makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-preview-${o.offer}`, disabled: st.busy || o.key_ready === false ? true : null, onclick: () => onOfferPreview(o.offer), text: "Post to the offers board…" })));
    } else {
      const pv = st.preview;
      wrap.appendChild(makeEl("p", { class: "plain", text: "This is exactly what will be published:" }));
      wrap.appendChild(offerFacts(pv.lines.map((ln) => [ln.k, ln.v, true])));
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
        makeEl("div", { class: "sol-btn-row" }, makeEl("button", { type: "button", class: "sol-btn-primary", id: `sol-offer-open-swap-${o.offer}`, onclick: () => { offerUi.on = false; ui.selectedSwapId = o.swap_name; render(); }, text: "Open this swap" }))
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
    const blocked = Boolean(ui.capabilities && ui.capabilities.mainnetBlocked === true);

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
          { id: `sol-offer-sweep-preview-${o.offer}`, class: "sol-review-box", role: "status" },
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
        class: "sol-adv",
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
          class: "btn ghost sm",
          disabled: st.busy || blocked || o.key_ready === false ? true : null,
          onclick: () => onOfferSweep(o, false),
          text: "Check sweep first (nothing is sent)",
        })
      ),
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
            text: "Sweep now",
          })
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
    const blocked = Boolean(ui.capabilities && ui.capabilities.mainnetBlocked === true);
    const locked = Boolean(ui.capabilities && ui.capabilities.passphraseStatus && !ui.capabilities.passphraseStatus.ready);
    const head = makeEl(
      "header",
      { class: "sol-head" },
      makeEl(
        "div",
        { class: "sol-title-wrap" },
        makeEl("button", { id: "sol-offer-close", type: "button", class: "pg-back", "aria-label": "Back to your swaps", onclick: () => close(), text: "← Your swaps" }),
        makeEl("h2", { class: "sol-title", id: "sol-offer-title" }, mark("noid"), mark("sol"), " Post an offer"),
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
      makeEl("p", { class: "plain", id: "sol-offer-keysay", text: "The program makes a new Solana address for this offer and keeps its key sealed on this computer. That key is not in your backup file (.no1dbackup): after you press the button, the offer shows where it is kept and how to keep it." }),
      makeEl("p", { class: "plain dim", text: "Refund deadlines: Solana about 1 hour, NOID about 4 hours 34 minutes. Nothing is sent to any chain or relay by this button." }),
      makeEl("div", { class: "sol-btn-row" }, makeEl("button", { id: "sol-offer-prepare", type: "button", class: "sol-btn-primary", disabled: offerUi.busy || blocked || locked ? true : null, onclick: () => onOfferPrepare(), text: "Prepare the offer" })),
      offerUi.msg ? makeEl("p", { class: "attn", role: "alert", id: "sol-offer-msg", text: offerUi.msg }) : null
    );
    const cards = offerUi.list.map((o) => renderOfferCard(o));
    const listSec = cards.length ? makeEl("div", { class: "sol-offer-list", id: "sol-offer-list" }, makeEl("h3", { class: "sol-offer-list-head", text: "Your offers" }), ...cards) : null;
    return makeEl("div", { class: "sol-shell sol-offer-shell", id: "sol-offer-screen" }, head, renderOfferBanners(), makeEl("div", { class: "sol-col sol-offer-col" }, form, listSec));
  }

  async function openOfferScreen(coin) {
    offerUi.on = true;
    offerUi.coin = coin === "usdc" ? "usdc" : "sol";
    offerUi.msg = "";
    setNotice(null);
    ui.open = true;
    render();
    await Promise.all([prefillOfferForm(), loadOffers(), !ui.loadedOnce && !ui.loading ? refresh() : Promise.resolve()]);
    render();
  }

  function render() {
    if (!rootEl) rootEl = byId("sol-root");
    if (!rootEl) return;
    setHidden(rootEl, !ui.open);
    syncToggleButtons();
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
        makeEl("h2", { class: "sol-title" }, mark("noid"), mark("sol"), " Swap NOID for Solana"),
        makeEl("p", {
          class: "sol-subtitle",
          text: "Swap NOID for SOL or USDC directly. There is no bridge, and nobody holds your coins.",
        })
      ),
      makeEl("div", { class: "sol-head-tools" }, passPill, refreshBtn)
    );

    const bodyGrid = makeEl(
      "div",
      { class: "sol-grid" },
      makeEl("div", { class: "sol-col" }, renderConfigCard(), renderInvitationCard(), renderCreateCard()),
      makeEl("div", { class: "sol-col" }, renderSwapListCard(), renderInspectorCard(), renderLogCard())
    );

    const shell = makeEl("div", { class: "sol-shell" }, head, renderBanners(), bodyGrid);
    rootEl.textContent = "";
    rootEl.appendChild(shell);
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
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  function close() {
    ui.open = false;
    offerUi.on = false;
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
    fillFromInvitePayload(payload);
    setNotice("ok", "Loaded Solana v3 invitation into Create Swap form.");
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
      offer: { on: offerUi.on, coin: offerUi.coin, offers: offerUi.list.length },
      notice: ui.notice,
      log: { ...ui.log },
    };
  }

  window.NoidSolPanel = {
    init,
    toggle,
    open,
    close,
    openWithAsset,
    openWithInvite,
    refresh,
    getState,
  };
})();
