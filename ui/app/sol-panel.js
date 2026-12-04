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
      typedConfirm: "",
      tickLockId: "",
    },
  };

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
    }
  }

  async function refresh() {
    ui.loading = true;
    render();
    try {
      const cap = await apiJson("GET", "/api/sol/state");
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
        ui.selectedSwap = res.swap;
        ui.swaps = ui.swaps.map((s) => (s && s.id === res.swap.id ? res.swap : s));
        if (res.swap.observedLockId) ui.opForm.tickLockId = "";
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
      placeholder: "A second Parano1d node (optional)",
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
      ? "Mainnet uses real funds. The release has already chosen the network, the swap program and two independent Solana connections for you."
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
                makeEl("span", { class: "sol-pill", text: sw.role }),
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
          isAliceInitial
            ? "This swap file holds no NOID wallet. Send the NOID yourself from your Parano1d wallet app, using the exact contract_root and amount_micronoid below, then run Tick (--write) to record finality."
            : "The other person sends the NOID from their own Parano1d wallet, using the exact contract_root and amount_micronoid below.",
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

    const dryRunBtn = makeEl("button", {
      id: "sol-action-dryrun-btn",
      type: "button",
      class: "btn ghost sm",
      disabled: ui.busy || isSwapMainnetBlocked(swap) ? true : null,
      onclick: () => onHtlcAction(false),
      text: "Check first (nothing is sent)",
    });

    const expected = expectedConfirmForActive();
    const confirmMatched = Boolean(expected) && ui.opForm.typedConfirm.trim() === expected;

    const sendBtn = makeEl("button", {
      id: "sol-action-send-btn",
      type: "button",
      class: "sol-btn-danger",
      disabled: ui.busy || isSwapMainnetBlocked(swap) || !confirmMatched ? true : null,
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
          const dis = ui.busy || isSwapMainnetBlocked(swap) || !matchedNow;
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
    const reviewBlocked = ui.busy || isSwapMainnetBlocked(swap) || !expected;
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
      ui.opForm.action === "claim_noid"
        ? makeEl("p", {
            class: "sol-hint",
            text: "claim_noid sends to the Parano1d node: you claim the NOID with the revealed secret, or, if you gave NOID, you refund it (this needs the server's --wallet-path).",
          })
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
      tickLockIdField,
      makeEl("details", { class: "sol-adv", id: "sol-checks" }, makeEl("summary", { text: "Advanced: checks and status" }), makeEl("div", { class: "sol-btn-row" }, selftestBtn, tickReadBtn, tickWriteBtn, statusBtn)),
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
        ui.opForm.action !== "claim_noid" ? makeEl("div", { class: "sol-field" }, makeEl("label", { for: "sol-op-priority-fee", text: "Priority Fee Override" }), feeInp) : null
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
      )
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

  function render() {
    if (!rootEl) rootEl = byId("sol-root");
    if (!rootEl) return;
    setHidden(rootEl, !ui.open);
    syncToggleButtons();
    if (!ui.open) return;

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
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  function close() {
    ui.open = false;
    render();
    if (typeof H.onClose === "function") H.onClose();
    return getState();
  }

  async function toggle() {
    if (ui.open) return close();
    return open();
  }

  /** Opens the panel on one coin (from the "Swap NOID with" row of New swap). Only the coins this release offers are taken. */
  async function openWithAsset(asset) {
    const a = String(asset || "").toLowerCase();
    if (a === "sol" || a === "usdc" || (a === "usdt" && usdtOffered())) applyAssetChange(a);
    ui.open = true;
    render();
    if (!ui.loadedOnce && !ui.loading) {
      await refresh();
    }
    return getState();
  }

  async function openWithInvite(payload) {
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
