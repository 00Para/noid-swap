/* noid-swap operator console — vanilla, no build. Renders the view model of lib/viewmodel.js.
   Reads /api/run (a run folder) or /api/demo (fixtures). It never sends anything to a chain; the only POST it can
   make is /api/helper (a read-only helper), and only when the server was started with --allow-run-readonly and the
   page was opened with the printed #token=… URL. With --allow-actions, actions.js adds the fixed action buttons and the
   confirmed spends (see README: the actions mode).
   Program mode (the desktop program): the page asks /api/program first; when it answers, the page shows the top bar, the list of swaps, the new-swap form, the settings screen and,
   for one swap, today's swap page with every request carrying that swap's id. A 404 means the terminal console and nothing below changes. */
(() => {
  "use strict";
  const V = window.NoidView;
  const P = window.NoidPhases;
  const POLL_MS = 4000;
  const $ = (id) => document.getElementById(id);

  const state = {
    mode: null, // "run" | "demo"
    payload: null,
    role: null,
    roleChosen: false,
    demo: { scenario: "happy", step: 0, flags: [] },
    fetchedAt: 0, // Date.now() of the last successful fetch
    skew: 0, // server clock - browser clock, seconds
    error: null,
    errorStatus: null,
    unknownRole: false,
    token: null,
    health: null,
    runResult: null,
    running: null,
    view: null,
    // program mode (null in the terminal console)
    program: null, // the /api/program answer
    swap: null, // the swap id of the page shown (sent with every request)
    screen: "list", // "list" | "swap" | "new" | "settings"
    pgForm: null, // the form of the new-swap or settings screen, built once per visit
    pgMsg: null, // a line above the list: { kind, text }
    barSig: "",
    alarmsSig: "",
    lastRenderedScreen: null,
    lastRenderedSwap: null,
    cardShows: false, // program mode: the stage card is really drawn for this swap, so it shows the alarms the page below leaves out (a board or production run has no card)
    cardClaims: null, // program mode: the boxes the stage card draws itself (stagecard.js), so the page below does not draw them a second time
    cardLook: "", // program mode: the reasons the card showed last time it said "needs a look" (Details opens when they change)
    detailsFilled: false, // program mode: the swap page has been moved into the "Details" fold
    cardWas: false, // program mode: whether the card was drawn on the last render
    mainPicture: null, // program mode: { act } while "The two locks, from now" is drawn on the main view (redrawn every second)
    practice: null, // program mode: the answer of GET /api/practice while the practice swap's screen is open (lib/practice.js; memory only, never a swap of the list)
    practiceAskedAt: 0, // Date.now() of the last read the practice's wait count asked for at zero
    openingSwapId: null, // program mode: newly created/accepted swap id during its brief setup grace window
    openingSwapSince: 0, // Date.now() when openingSwapId started loading
    pollFailures: 0, // consecutive transient background poll failures while already loaded
    pollFailedSince: 0, // Date.now() when consecutive transient background poll failures began
  };
  const OPENING_GRACE_MS = 12_000;
  const POLL_LOST_MS = 60_000;

  // Concurrency guards & pointer-active render deferral (never wipe a clicked button mid-press)
  let navSeq = 0;
  let pollSeq = 0;
  let pollInFlight = 0;
  let forcedInFlight = 0;
  let programBusy = false;
  let boardSlotBusy = false;
  let pointerActive = false;
  let pointerTimer = null;
  let flushTimer = null;
  let openingGraceTimer = null;
  let pendingRender = false;
  const clearOpeningGraceTimer = () => {
    if (openingGraceTimer !== null) {
      clearTimeout(openingGraceTimer);
      openingGraceTimer = null;
    }
  };
  const scheduleOpeningGraceExpiry = () => {
    if (openingGraceTimer !== null || !state.openingSwapId || !state.openingSwapSince) return;
    const remaining = Math.max(0, OPENING_GRACE_MS - (Date.now() - state.openingSwapSince)) + 20;
    openingGraceTimer = setTimeout(() => {
      openingGraceTimer = null;
      if (state.openingSwapId) {
        state.openingSwapId = null;
        state.openingSwapSince = 0;
        state.lastSig = null;
        render({ immediate: true });
      }
    }, remaining);
  };
  const flushPendingRender = () => {
    flushTimer = null;
    if (!pointerActive && pendingRender) {
      pendingRender = false;
      render({ immediate: true });
    }
  };
  const clearPointer = () => {
    pointerActive = false;
    if (pointerTimer !== null) {
      clearTimeout(pointerTimer);
      pointerTimer = null;
    }
    if (pendingRender && flushTimer === null) {
      // Wait for the click event that follows pointerup/mouseup in the same turn before flushing any deferred background render
      flushTimer = setTimeout(flushPendingRender, 0);
    }
  };
  const markPointer = () => {
    pointerActive = true;
    if (pointerTimer !== null) clearTimeout(pointerTimer);
    pointerTimer = setTimeout(clearPointer, 2000);
  };
  const focusNoScroll = (n) => {
    if (!n || typeof n.focus !== "function") return;
    try {
      n.focus({ preventScroll: true });
    } catch {
      n.focus();
    }
  };

  // ------------------------------------------------------------ subtle mutable Web Audio milestone chime
  const CHIME_STORAGE_KEY = "no1d_chime_muted";
  const CHIME_PHASES = new Set(["secret_seen", "sol_claimed", "done", "settled"]);
  const chimeState = {
    seededProgram: false,
    prevSwaps: new Map(),
    prevRun: new Map(),
    mutedFallback: false,
    ctx: null,
  };

  function isChimeMuted() {
    try {
      if (typeof window !== "undefined" && window.localStorage && typeof window.localStorage.getItem === "function") {
        const v = window.localStorage.getItem(CHIME_STORAGE_KEY);
        if (v !== null) return v === "1" || v === "true";
      }
    } catch {
      /* storage unavailable */
    }
    return chimeState.mutedFallback;
  }

  function setChimeMuted(muted) {
    const m = muted === true;
    chimeState.mutedFallback = m;
    try {
      if (typeof window !== "undefined" && window.localStorage && typeof window.localStorage.setItem === "function") {
        window.localStorage.setItem(CHIME_STORAGE_KEY, m ? "1" : "0");
      }
    } catch {
      /* storage unavailable */
    }
    return m;
  }

  const SOL_ENDED_STATES = new Set(["settled", "refunded", "aborted", "lost", "done"]);
  function solEntryNeedsYou(s) {
    if (!s || typeof s !== "object" || typeof s.id !== "string" || !s.id) return false;
    const st = typeof s.state === "string" ? s.state.toLowerCase() : "";
    if (SOL_ENDED_STATES.has(st)) return false;
    if (typeof s.needs_you === "boolean") return s.needs_you;
    const sum = typeof s.summary === "string" ? s.summary.toLowerCase() : "";
    return /\b(fund|lock|claim|refund|sweep|reveal|revealed|self-check|action|sign|approve)\b/.test(sum) && !/\bwait/.test(sum);
  }

  function scheduleChimeNotes(ctx) {
    if (!ctx || isChimeMuted()) return false;
    if (ctx.state && ctx.state !== "running") return false;
    const t0 = typeof ctx.currentTime === "number" ? ctx.currentTime : 0;
    const notes = [
      { freq: 523.25, start: t0, dur: 0.09 },
      { freq: 659.25, start: t0 + 0.085, dur: 0.095 },
    ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      if (osc.frequency && typeof osc.frequency.setValueAtTime === "function") osc.frequency.setValueAtTime(n.freq, n.start);
      else if (osc.frequency) osc.frequency.value = n.freq;
      if (gain.gain && typeof gain.gain.setValueAtTime === "function") {
        gain.gain.setValueAtTime(0.0001, n.start);
        if (typeof gain.gain.exponentialRampToValueAtTime === "function") {
          gain.gain.exponentialRampToValueAtTime(0.06, n.start + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, n.start + n.dur);
        } else if (typeof gain.gain.linearRampToValueAtTime === "function") {
          gain.gain.linearRampToValueAtTime(0.06, n.start + 0.015);
          gain.gain.linearRampToValueAtTime(0.0001, n.start + n.dur);
        }
      }
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(n.start);
      osc.stop(n.start + n.dur);
    }
    return true;
  }

  function playMilestoneChime() {
    if (isChimeMuted()) return false;
    try {
      const AC = typeof window !== "undefined" ? window.AudioContext || window.webkitAudioContext : null;
      if (typeof AC !== "function") return false;
      if (!chimeState.ctx || chimeState.ctx.state === "closed") chimeState.ctx = new AC();
      const ctx = chimeState.ctx;
      if (ctx.state === "suspended") {
        if (typeof ctx.resume === "function") {
          const requestedAt = Date.now();
          try {
            const p = ctx.resume();
            if (p && typeof p.then === "function") {
              p.then(
                () => {
                  if (Date.now() - requestedAt <= 500 && ctx.state === "running" && !isChimeMuted()) {
                    try {
                      scheduleChimeNotes(ctx);
                    } catch {
                      /* ignore late audio failure */
                    }
                  }
                },
                () => {}
              );
            }
          } catch {
            /* autoplay blocked */
          }
        }
        return false;
      }
      if (ctx.state && ctx.state !== "running") return false;
      return scheduleChimeNotes(ctx);
    } catch {
      return false;
    }
  }

  function observeProgramChime(prog) {
    if (!prog || typeof prog !== "object") return false;
    const next = new Map();
    if (Array.isArray(prog.swaps)) {
      for (const s of prog.swaps) {
        if (!s || typeof s.swap !== "string") continue;
        next.set(`eth:${s.swap}`, { needs_you: s.needs_you === true, phase: typeof s.phase === "string" ? s.phase : null });
      }
    }
    if (Array.isArray(prog.sol_swaps)) {
      for (const s of prog.sol_swaps) {
        if (!s || typeof s.id !== "string") continue;
        const st = typeof s.state === "string" ? s.state : null;
        next.set(`sol:${s.id}`, { needs_you: solEntryNeedsYou(s), phase: st });
      }
    }
    if (!chimeState.seededProgram) {
      chimeState.prevSwaps = next;
      chimeState.seededProgram = true;
      return false;
    }
    let trigger = false;
    for (const [k, cur] of next.entries()) {
      const prev = chimeState.prevSwaps.get(k);
      if (prev) {
        if (!prev.needs_you && cur.needs_you) trigger = true;
        if (cur.phase && cur.phase !== prev.phase && CHIME_PHASES.has(cur.phase)) trigger = true;
      } else if (cur.needs_you || (cur.phase && CHIME_PHASES.has(cur.phase))) {
        trigger = true;
      }
    }
    chimeState.prevSwaps = next;
    return trigger ? playMilestoneChime() : false;
  }

  function observeRunChime(swapKey, payload, role) {
    if (!payload || typeof payload !== "object") return false;
    const r = role === "bob" ? "bob" : "alice";
    const tick = payload.roles && payload.roles[r] && payload.roles[r].tick ? payload.roles[r].tick : null;
    const phase = tick && typeof tick.phase_after === "string" ? tick.phase_after : null;
    const ap = payload.actions && payload.actions.autopilot && payload.actions.autopilot[r] ? payload.actions.autopilot[r] : null;
    const needs = Boolean(ap && Array.isArray(ap.needs_you) && ap.needs_you.length > 0);
    const key = String(swapKey || "run");
    const prev = chimeState.prevRun.get(key);
    chimeState.prevRun.set(key, { needs_you: needs, phase });
    if (!prev) return false;
    const trigger = (!prev.needs_you && needs) || (phase !== null && phase !== prev.phase && CHIME_PHASES.has(phase));
    return trigger ? playMilestoneChime() : false;
  }

  function toggleChime() {
    const next = !isChimeMuted();
    setChimeMuted(next);
    toast(next ? "Milestone chime muted" : "Milestone chime enabled");
    state.barSig = "";
    state.lastSig = null;
    render({ immediate: true });
  }

  if (typeof window !== "undefined") {
    window.NoidChime = {
      isMuted: isChimeMuted,
      setMuted: setChimeMuted,
      toggle: toggleChime,
      play: playMilestoneChime,
    };
  }

  // ------------------------------------------------------------ DOM helpers
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(e.dataset, v);
      else e.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of kids.flat()) {
      if (c === null || c === undefined || c === false) continue;
      e.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    }
    return e;
  }
  // the icons are built by actions.js (one table); an icon is only decoration, so a page without that script simply has none
  const icon = (name, extra) => (window.NoidActions && window.NoidActions.icon ? window.NoidActions.icon(name, extra) : null);
  const coinGlyph = (coin, extra) => (window.NoidActions && window.NoidActions.coinGlyph ? window.NoidActions.coinGlyph(coin, extra) : null);
  const chainGlyph = (chain, extra) => (window.NoidActions && window.NoidActions.chainGlyph ? window.NoidActions.chainGlyph(chain, extra) : null);
  const clear = (n) => {
    if (n) {
      if (n._picKey) n._picKey = "";
      if (n._clockKey) {
        n._clockKey = "";
        n._clockFig = null;
      }
      while (n.firstChild) n.removeChild(n.firstChild);
    }
    return n;
  };
  const nowS = () => Math.floor(Date.now() / 1000) + state.skew;
  const group = (n) => (typeof n === "number" ? n.toLocaleString("en-US") : String(n));
  const clock = (unix) => (typeof unix === "number" ? new Date(unix * 1000).toLocaleTimeString([], { hour12: false }) : "—");
  const dayClock = (unix) => (typeof unix === "number" ? new Date(unix * 1000).toLocaleString([], { hour12: false, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
  const fmtDur = V.fmtDur;

  function short(h) {
    if (typeof h !== "string") return String(h);
    const m = /^(0x|o1)?(.*)$/.exec(h);
    const body = m[2];
    if (body.length <= 18) return h;
    return (m[1] || "") + body.slice(0, 8) + "…" + body.slice(-6);
  }

  /** The address cut into groups of four (lib/launchfacts.js), or null for anything that is not an address. */
  const addrGroups = (a) => (window.NoidLaunch && typeof a === "string" ? window.NoidLaunch.groups(a) : null);
  /** Subtle chain tint class for whole addresses (`addr-noid`, `addr-eth`, `addr-sol`, `addr-btc`). */
  function addrChainClass(addr) {
    const s = String(addr || "").trim();
    if (/^o1/i.test(s)) return "addr-noid";
    if (/^0x[0-9a-fA-F]{40}$/.test(s)) return "addr-eth";
    if (/^(?:bc1|tb1|bcrt1|[13mn2])[a-zA-Z0-9]{20,}$/.test(s)) return "addr-btc";
    if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return "addr-sol";
    return "";
  }
  /** The groups of an address as the children of a span.addr-whole: one span.g each. The gaps are margins (launch.css), not characters, so a copy by hand has no spaces. */
  const groupSpans = (g) => g.map((x) => el("span", { class: "g", text: x }));

  /**
   * R3: an address shown whole, in groups of four: a span.addr-whole holding one span.g per group, then a copy button. The copy copies the stored string exactly, in its stored case. The button's
   * aria-label is "Copy LABEL" (no address in it): a screen reader reads the whole address once, from the text. An address that does not parse is shown as the plain string.
   */
  function addrWhole(addr, label) {
    const g = addrGroups(addr);
    const cc = addrChainClass(addr);
    const btn = el("button", { type: "button", class: "copy", title: "Copy", "aria-label": `Copy ${label || "address"}` }, icon("copy"), el("span", { class: "glyph", "aria-hidden": "true", dataset: { rest: "" } }));
    btn.addEventListener("click", () => copyText(String(addr), btn, label || "address"));
    return el("span", { class: cc ? `addr-whole ${cc}` : "addr-whole" }, g ? groupSpans(g) : el("span", { class: "g", text: String(addr) }), btn);
  }

  function copyButton(full, label, text, opts) {
    const g = opts && opts.whole === true && !text ? addrGroups(String(full)) : null;
    const shown = text || short(full);
    if (g) {
      // R3: the whole address, in its groups, inside the button's text (every other call keeps the shortened value)
      const cc = addrChainClass(full);
      const mk = (cls) => {
        const b = el("button", { type: "button", class: cls, title: String(full), "aria-label": `Copy ${label || "value"}` }, opts.icon ? icon("copy") : null, el("span", { class: "txt" }, el("span", { class: cc ? `addr-whole ${cc}` : "addr-whole" }, groupSpans(g))), opts.icon ? null : icon("copy"), el("span", { class: "glyph", "aria-hidden": "true", dataset: { rest: "" } }));
        b.addEventListener("click", () => copyText(String(full), b, label));
        return b;
      };
      return mk(opts.icon ? (opts.mono ? "copy-txt addr" : "copy-txt") : "copy");
    }
    if (opts && opts.icon) {
      // the copy icon and the words (or the shortened value); the flash of "copied" goes in the empty glyph beside them
      const t = el("button", { type: "button", class: opts.mono ? "copy-txt addr" : "copy-txt", title: String(full), "aria-label": `Copy ${label || "value"}: ${full}` }, icon("copy"), el("span", { class: "txt", text: shown }), el("span", { class: "glyph", "aria-hidden": "true", dataset: { rest: "" } }));
      t.addEventListener("click", () => copyText(String(full), t, label));
      return t;
    }
    // the drawn copy icon (never a text glyph, which comes from whatever system font has it); the glyph beside it is empty until a copy answers "copied"
    const b = el("button", { type: "button", class: "copy", title: String(full), "aria-label": `Copy ${label || "value"}: ${full}` }, el("span", { class: "txt", text: shown }), icon("copy"), el("span", { class: "glyph", "aria-hidden": "true", dataset: { rest: "" } }));
    b.addEventListener("click", () => copyText(String(full), b, label));
    return b;
  }

  /**
   * A short word at the foot of the window that says what was done ("Amount copied: 5.009", "Settings saved"): a paragraph in the live region #toasts, gone after 2.4 s. It only confirms: it
   * never carries a warning (those are safety boxes) and never a secret (the figure of an amount is the one shown on the page).
   */
  const TOAST_MS = 2400;
  function toast(text) {
    const box = $("toasts");
    if (!box || !text) return;
    const t = el("p", { class: "toast" }, icon("check"), el("span", { text: String(text) }));
    box.appendChild(t);
    while (box.children.length > 3) box.removeChild(box.children[0]);
    setTimeout(() => t.remove(), TOAST_MS);
  }
  /** What a copy says, by what was copied: the figure of an amount, "Address copied" for an address, else "Copied". */
  function copiedWords(label, full) {
    const l = String(label || "");
    if (/amount/i.test(l)) return `Amount copied: ${full}`;
    if (/address|root|contract|key/i.test(l)) return "Address copied";
    return "Copied";
  }

  async function copyText(text, btn, label) {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      const ta = el("textarea", { class: "sr-only", "aria-hidden": "true" });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      ta.remove();
    }
    if (ok) toast(copiedWords(label, text));
    if (ok && state.program) readBack(text, btn);
    const g = btn.querySelector(".glyph");
    if (g) {
      g.textContent = ok ? "✓ copied" : "✗ copy failed";
      g.classList.add("flash");
      setTimeout(() => {
        g.textContent = g.dataset && g.dataset.rest !== undefined ? g.dataset.rest : "";
        g.classList.remove("flash");
      }, 1400);
    }
  }

  // ------------------------------------------------------------ R3: the clipboard read-back (program mode)
  const AMOUNT_SHAPE = /^[0-9]{1,40}(?:\.[0-9]{1,39})?$/;
  const READBACK_MS = [500, 3000];
  const clipKind = (v) => (addrGroups(v) ? "address" : typeof v === "string" && v.length <= 40 && AMOUNT_SHAPE.test(v) ? "amount" : null);
  /** Removes the clipboard boxes and the paste note of an earlier copy: they live until the next copy. */
  function clearClipboardNotes() {
    for (const n of document.querySelectorAll(".clip-warn, .paste-note")) n.remove();
  }
  /**
   * After a copy of an address or an amount, program mode only: about half a second and again three seconds later the program is asked whether the clipboard still holds it (POST
   * /api/clipboard/verify; the answer is a boolean, never the content). A false answer draws a danger box beside the copy (role="alert", no toast: toasts never carry warnings); null (it cannot be
   * checked) shows nothing. An address also leaves a quiet line under it until the next copy.
   */
  function readBack(value, btn) {
    const kind = clipKind(value);
    if (!kind || !btn || !btn.parentNode) return;
    clearClipboardNotes();
    const host = btn.parentNode;
    if (kind === "address") host.appendChild(el("p", { class: "facts-line paste-note", text: "After you paste, compare the first and last groups with this screen." }));
    for (const ms of READBACK_MS) {
      setTimeout(async () => {
        let r = null;
        try {
          r = await getJson("/api/clipboard/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }) });
        } catch {
          return; // a check that cannot be made shows nothing
        }
        if (!r || r.match !== false || document.querySelector(".clip-warn")) return;
        const what = kind === "amount" ? "the amount" : "the address";
        host.appendChild(el("p", { class: "alarm danger clip-warn", role: "alert" }, icon("alert"), el("span", { class: "lv", text: "The clipboard changed after the copy" }), el("span", { class: "tx", text: `It no longer holds ${what} you copied. Something on this computer may be replacing addresses. Do not paste it. Copy again, and compare the first and last groups after you paste.` })));
      }, ms);
    }
  }

  const chip = (cls, text, title) => el("span", { class: "chip " + cls, title: title || null }, text);
  /** The page's own sentences with the coin names in their coin's colour (the text itself is unchanged); the engine's words are never passed through this. */
  const coinClass = (p) => (p === "NOID" ? "c-noid" : p === "USDT" ? "c-usdt" : p === "USDC" ? "c-usdc" : p === "POL" ? "c-pol" : p === "BNB" ? "c-bnb" : p === "SOL" ? "c-sol" : "c-eth");
  const coin = (s) => String(s).split(/\b(NOID|ETH|POL|BNB|SOL|USDT|USDC)\b/).map((p) => (p === "NOID" || p === "ETH" || p === "POL" || p === "BNB" || p === "SOL" || p === "USDT" || p === "USDC" ? el("span", { class: coinClass(p), text: p }) : p));

  const EVM_CHAIN_NAME = Object.freeze({
    production: "Ethereum",
    sepolia: "Ethereum",
    rehearsal: "Ethereum",
    base: "Base",
    "base-sepolia": "Base",
    optimism: "Optimism",
    "optimism-sepolia": "Optimism",
    arbitrum: "Arbitrum One",
    "arbitrum-sepolia": "Arbitrum One",
    polygon: "Polygon PoS",
    "polygon-amoy": "Polygon PoS",
    bsc: "BNB Smart Chain",
    "bsc-testnet": "BNB Smart Chain",
  });
  const EVM_NET_LABEL = Object.freeze({
    production: "Ethereum mainnet",
    sepolia: "Ethereum Sepolia",
    rehearsal: "rehearsal chain",
    base: "Base",
    "base-sepolia": "Base Sepolia",
    optimism: "Optimism",
    "optimism-sepolia": "Optimism Sepolia",
    arbitrum: "Arbitrum One",
    "arbitrum-sepolia": "Arbitrum Sepolia",
    polygon: "Polygon PoS",
    "polygon-amoy": "Polygon Amoy",
    bsc: "BNB Smart Chain",
    "bsc-testnet": "BSC Testnet",
  });
  const EVM_MAINNET_PROFILES = new Set(["production", "base", "optimism", "arbitrum", "polygon", "bsc"]);
  const EVM_PROFILE_BY_CHAIN_ID = Object.freeze({
    1: "production",
    11155111: "sepolia",
    8453: "base",
    84532: "base-sepolia",
    10: "optimism",
    11155420: "optimism-sepolia",
    42161: "arbitrum",
    421614: "arbitrum-sepolia",
    137: "polygon",
    80002: "polygon-amoy",
    56: "bsc",
    97: "bsc-testnet",
  });
  const isKnownQuote = (a) => a === "USDT" || a === "USDC" || a === "POL" || a === "BNB" || a === "SOL";
  function evmProfileOf(view, s) {
    const p = state.payload || null;
    const cands = [
      s && s.profile,
      view && view.header && view.header.profile,
      p && p.program && p.program.launch && p.program.launch.profile,
      p && p.terms && p.terms.profile,
      p && p.program && p.program.profile,
      p && p.program && p.program.summary && p.program.summary.profile,
    ];
    for (const c of cands) {
      if (typeof c === "string") {
        const k = c.trim().toLowerCase();
        if (k && Object.prototype.hasOwnProperty.call(EVM_CHAIN_NAME, k)) return k;
      }
    }
    const cidCands = [
      s && s.chain_id,
      view && view.header && view.header.eth && view.header.eth.chain_id,
      p && p.terms && p.terms.eth && p.terms.eth.chain_id,
    ];
    for (const cid of cidCands) {
      const n = Number(cid);
      if (cid !== null && cid !== undefined && cid !== "" && Object.prototype.hasOwnProperty.call(EVM_PROFILE_BY_CHAIN_ID, n)) {
        return EVM_PROFILE_BY_CHAIN_ID[n];
      }
    }
    return null;
  }
  function evmChainName(view, s) {
    const prof = evmProfileOf(view, s);
    return (prof && EVM_CHAIN_NAME[prof]) || "Ethereum";
  }
  function evmNativeCoin(view, s) {
    const prof = evmProfileOf(view, s);
    if (prof === "polygon" || prof === "polygon-amoy") return "POL";
    if (prof === "bsc" || prof === "bsc-testnet") return "BNB";
    return "ETH";
  }
  function evmQuoteAsset(view, s) {
    const p = state.payload || null;
    const cands = [
      s && s.asset,
      view && view.header && view.header.asset,
      view && view.asset,
      p && p.terms && p.terms.eth && p.terms.eth.asset,
      p && p.program && p.program.asset,
      p && p.program && p.program.launch && p.program.launch.asset,
    ];
    for (const c of cands) {
      if (typeof c === "string") {
        const u = c.trim().toUpperCase();
        if (isKnownQuote(u)) return u;
      }
    }
    if (s) {
      for (const leg of [s.give, s.get]) {
        if (leg && typeof leg.coin === "string") {
          const u = leg.coin.trim().toUpperCase();
          if (isKnownQuote(u)) return u;
        }
      }
    }
    return evmNativeCoin(view, s);
  }
  function evmTokenDecimals(params, view) {
    const okDec = (v) => {
      const n = Number(v);
      return v !== null && v !== undefined && v !== "" && Number.isInteger(n) && n >= 0 && n <= 18 ? n : null;
    };
    const fromParams = okDec(params && (params.token_decimals ?? params.decimals));
    if (fromParams !== null) return fromParams;
    const p = state.payload || null;
    const fromTerms = okDec(p && p.terms && p.terms.eth && p.terms.eth.token_decimals);
    if (fromTerms !== null) return fromTerms;
    if (view && view.header && (view.header.asset === "USDT" || view.header.asset === "USDC")) {
      const fromHdr = okDec(view.header.token_decimals);
      if (fromHdr !== null) return fromHdr;
    }
    const prof = (params && typeof params.profile === "string" && params.profile) || evmProfileOf(view);
    const cid = (params && params.chain_id) ?? (view && view.header && view.header.eth && view.header.eth.chain_id) ?? (p && p.terms && p.terms.eth && p.terms.eth.chain_id);
    if (prof === "bsc" || prof === "bsc-testnet" || Number(cid) === 56 || Number(cid) === 97) return 18;
    return 6;
  }

  // ------------------------------------------------------------ data
  const FETCH_TIMEOUT_MS = 15_000;
  async function getJson(url, init) {
    // every /api request carries the per-start key (the server answers 401 without it, GETs included)
    const ac = typeof AbortController === "function" && !(init && init.signal) ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      const r = await fetch(url, {
        cache: "no-store",
        ...init,
        ...(ac ? { signal: ac.signal } : {}),
        headers: { ...(state.token ? { "x-swap-token": state.token } : {}), ...((init && init.headers) || {}) },
      });
      const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
      if (!r.ok) {
        const err = new Error(j.error || `HTTP ${r.status}`);
        err.status = r.status;
        throw err;
      }
      return j;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  const AGE_KEYS = new Set(["age_s", "base_fee_age_s"]);
  const ageless = (k, v) => (AGE_KEYS.has(k) ? undefined : v);

  function signature() {
    const p = state.payload || {};
    const { server_now, generated_at, actions, ...rest } = p;
    void server_now;
    void generated_at;
    rest.actions_sig = window.NoidActions ? window.NoidActions.signature(actions) : "";
    // ages that grow at every read (the base fee's age) are left out, so a poll that changes only them does not redraw the page (a redraw would
    // drop the focus of a field being typed in, such as the approval's typed amount); their `stale` flag stays in and redraws once when it flips
    return [state.mode, state.role, state.token ? "t" : "-", state.running || "", state.runResult ? state.runResult.started_at : "", JSON.stringify(rest, ageless)].join("|");
  }

  async function load(force) {
    if (state.program) return loadProgram(force);
    try {
      if (state.mode === "demo") {
        const q = new URLSearchParams({ scenario: state.demo.scenario, role: state.role || "alice", step: String(state.demo.step), flags: state.demo.flags.join(",") });
        state.payload = await getJson("/api/demo?" + q.toString());
      } else {
        state.payload = await getJson("/api/run");
      }
      state.skew = (state.payload.server_now || state.payload.generated_at || 0) - Math.floor(Date.now() / 1000);
      state.fetchedAt = Date.now();
      state.error = null;
      chooseRole();
      if (state.mode === "run") observeRunChime("terminal", state.payload, state.role);
    } catch (e) {
      state.error = e.message || String(e);
    }
    // A poll that changed nothing must not rebuild the page (it would drop keyboard focus and text selection).
    const sig = state.error ? "error:" + state.error : signature();
    if (!force && sig === state.lastSig) return;
    state.lastSig = sig;
    render();
  }

  // ------------------------------------------------------------ program mode: data
  /** The role of the swap on show: the program's own word for it (the swap's run.json), never a guess and never a switch. */
  function chooseProgramRole() {
    const s = ((state.program && state.program.swaps) || []).find((x) => x && x.swap === state.swap);
    const fromPayload = state.payload && (state.payload.role === "alice" || state.payload.role === "bob") ? state.payload.role : null;
    const r = fromPayload || (s && (s.role === "alice" || s.role === "bob") ? s.role : null);
    state.role = r;
    state.roleChosen = true;
    return r;
  }

  /** True while a newly created/accepted swap is still within its brief initial setup grace window (purely initial folder-not-ready, never masking HTTP 401/403/500 or unknown-role errors). */
  function isOpeningSwapGrace() {
    if (!state.program || state.screen !== "swap" || !state.swap) return false;
    if (!state.openingSwapId || state.openingSwapId !== state.swap) return false;
    if (state.unknownRole) return false;
    if (state.errorStatus !== null && state.errorStatus !== 404) return false;
    if (state.payload && state.payload.readable !== false) return false;
    if (Date.now() - state.openingSwapSince >= OPENING_GRACE_MS) {
      state.openingSwapId = null;
      state.openingSwapSince = 0;
      clearOpeningGraceTimer();
      return false;
    }
    return true;
  }

  function isTransientPollError(err) {
    if (!err) return true;
    if (err.name === "AbortError") return true;
    const st = typeof err.status === "number" ? err.status : 0;
    return !st || st === 502 || st === 503 || st === 504;
  }

  function pollReconnectLevel() {
    if (state.pollFailures < 3) return null;
    if (state.pollFailures >= 6 || (state.pollFailedSince > 0 && Date.now() - state.pollFailedSince >= POLL_LOST_MS)) return "danger";
    return "info";
  }

  function pollReconnectBanner(swapContext) {
    const lv = pollReconnectLevel();
    if (!lv) return null;
    if (lv === "danger") {
      return el(
        "div",
        { class: "alarm danger poll-reconnect", role: "alert" },
        icon("alert"),
        el("span", { class: "lv", text: "Connection lost" }),
        el("span", { class: "tx", text: "Lost connection to local program — displayed state may be stale." })
      );
    }
    return el(
      "div",
      { class: "alarm info poll-reconnect", role: "status" },
      icon("info"),
      el("span", { class: "lv", text: "Reconnecting" }),
      el("span", { class: "tx", text: swapContext ? "Connection to the local program blipped — keeping your swap on screen and retrying…" : "Connection to the local program blipped — retrying…" })
    );
  }

  async function loadProgram(force, opts) {
    // Never let a background non-forced poll overlap an in-flight load or bump pollSeq over an active force:true navigation (e.g. openSwap).
    if (!force && (pollInFlight > 0 || forcedInFlight > 0)) return;
    pollInFlight += 1;
    if (force) forcedInFlight += 1;
    try {
      const myPoll = ++pollSeq;
      const navAtStart = opts && opts.myNav !== undefined ? opts.myNav : navSeq;
      const screenAtStart = state.screen;
      const swapAtStart = state.swap;
      const settled = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
      const progP = settled(getJson("/api/program"));
      const runP = screenAtStart === "swap" && swapAtStart ? settled(getJson("/api/run?swap=" + encodeURIComponent(swapAtStart))) : null;
      const pracP = screenAtStart === "practice" ? settled(getJson("/api/practice")) : null;
      const [progR, runR, pracR] = await Promise.all([progP, runP, pracP]);
      if (myPoll !== pollSeq || navAtStart !== navSeq) return;
      const swapActive = !!(runR && state.screen === "swap" && state.swap === swapAtStart);
      const keepWarmSwap = !force && swapActive && !!state.payload && state.payload.readable !== false;
      const keepWarmProg = !force && !swapActive && !!state.program;
      let anyFailed = false;
      let anyTransientFailed = false;
      if (progR.ok) {
        state.program = progR.v;
        window.NoidShowTestNetworks = !!(progR.v && progR.v.show_test_networks === true);
        if (!swapActive || (runR && runR.ok)) {
          state.error = null;
          state.errorStatus = null;
          state.unknownRole = false;
        }
        observeProgramChime(state.program);
      } else {
        anyFailed = true;
        const transient = isTransientPollError(progR.e);
        if (transient) anyTransientFailed = true;
        if (!transient || (!keepWarmSwap && !keepWarmProg)) {
          state.error = progR.e.message || String(progR.e);
          state.errorStatus = typeof progR.e.status === "number" ? progR.e.status : null;
          state.unknownRole = false;
        }
      }
      if (swapActive) {
        if (runR.ok) {
          state.payload = runR.v;
          state.skew = (state.payload.server_now || state.payload.generated_at || 0) - Math.floor(Date.now() / 1000);
          state.fetchedAt = Date.now();
          if (progR.ok || (isTransientPollError(progR.e) && keepWarmSwap)) {
            state.error = null;
            state.errorStatus = null;
          }
          if (!chooseProgramRole()) {
            state.error = "The role of this swap is not known, so nothing of it is shown or run.";
            state.errorStatus = null;
            state.unknownRole = true;
            state.openingSwapId = null;
            state.openingSwapSince = 0;
            clearOpeningGraceTimer();
          } else {
            state.unknownRole = false;
            if (state.payload.readable !== false) {
              state.openingSwapId = null;
              state.openingSwapSince = 0;
              clearOpeningGraceTimer();
            }
          }
        } else {
          anyFailed = true;
          const transient = isTransientPollError(runR.e);
          if (transient) anyTransientFailed = true;
          if (!transient || !keepWarmSwap) {
            state.error = runR.e.message || String(runR.e);
            state.errorStatus = typeof runR.e.status === "number" ? runR.e.status : null;
            state.unknownRole = false;
          }
        }
      }
      if (pracR && state.screen === "practice") {
        // the practice swap's own read: the practice route only; nothing of a real swap is read for it
        if (pracR.ok) {
          state.practice = pracR.v;
          const sn = state.practice.session && state.practice.session.payload ? state.practice.session.payload.server_now : 0;
          if (sn) state.skew = sn - Math.floor(Date.now() / 1000);
          state.fetchedAt = Date.now();
          if (progR.ok || (isTransientPollError(progR.e) && keepWarmProg)) {
            state.error = null;
            state.errorStatus = null;
          }
        } else {
          anyFailed = true;
          const transient = isTransientPollError(pracR.e);
          if (transient) anyTransientFailed = true;
          if (!transient || !state.practice || force) {
            state.error = pracR.e.message || String(pracR.e);
            state.errorStatus = typeof pracR.e.status === "number" ? pracR.e.status : null;
          }
        }
      }
      if (anyFailed) {
        if (anyTransientFailed) {
          if (state.pollFailures === 0) state.pollFailedSince = Date.now();
          state.pollFailures += 1;
        } else {
          state.pollFailures = 0;
          state.pollFailedSince = 0;
        }
      } else {
        state.pollFailures = 0;
        state.pollFailedSince = 0;
      }
      const reconnectLevel = pollReconnectLevel() || "";
      const sig = [window.NoidProgram.signature(state.program), state.screen, state.swap || "", state.error || "", reconnectLevel, isOpeningSwapGrace() ? "opening" : "", state.pgMsg ? state.pgMsg.text : "", state.screen === "swap" && state.payload && !state.error ? signature() : "", state.screen === "practice" && window.NoidPractice ? window.NoidPractice.signature(state.practice) : ""].join("|");
      if (!force && sig === state.lastSig) return;
      state.lastSig = sig;
      // a navigation (openSwap) closes the screen over the page only now, as its own screen is drawn
      if (opts && typeof opts.beforeShow === "function") opts.beforeShow();
      render(force ? { immediate: true } : undefined);
    } finally {
      pollInFlight = Math.max(0, pollInFlight - 1);
      if (force) forcedInFlight = Math.max(0, forcedInFlight - 1);
    }
  }

  function chooseRole() {
    const roles = (state.payload && state.payload.roles) || {};
    if (state.mode === "demo") {
      state.role = state.payload.demo.role;
      return;
    }
    // a console started with --role alice|bob drives ONE role: that tab is the only active one
    const serverRole = state.payload && state.payload.role;
    if (serverRole === "alice" || serverRole === "bob") {
      state.role = serverRole;
      return;
    }
    if (state.roleChosen && state.role) return;
    const withTick = ["alice", "bob"].filter((r) => roles[r] && (roles[r].tick || roles[r].loop));
    const hash = new URLSearchParams(location.search).get("role");
    if (hash === "alice" || hash === "bob") state.role = hash;
    else if (withTick.length === 1) state.role = withTick[0];
    else if (!state.role) state.role = withTick[0] || "alice";
  }

  /** The view model of the swap on show; in program mode its own texts say "the program", as the server's do (lib/programwords.js). */
  function buildViewP() {
    const v = V.buildView(viewInput());
    return state.program && window.NoidProgramWords ? window.NoidProgramWords.programWords(v) : v;
  }

  function viewInput() {
    const p = state.payload || {};
    const r = (p.roles && p.roles[state.role]) || {};
    return {
      role: state.role,
      now: nowS(),
      tick: r.tick || null,
      tick_mtime: r.tick_mtime || null,
      tick_error: r.tick_error || null,
      tick_writing: !!r.tick_writing,
      err_text: r.err_text || null,
      loop: r.loop || null,
      machines: state.mode === "run" ? V.machineStatus(p.role, p.roles) : null,
      terms: p.terms || null,
      helpers: p.helpers || [],
      verify: p.verify || null,
      commands: p.commands || {},
      demo: state.mode === "demo",
      // program mode decides the network itself (run.json and the server's own check: payload.actions.production), so the page does not call a mainnet swap read-only
      program: !!state.program,
      // a copy restored from a backup (the autopilot view's restore marker, program mode only): the behind-the-chain notice then names the restore, not another machine (run 24 F9)
      restored: !!(state.program && p.actions && p.actions.autopilot && p.actions.autopilot[state.role] && p.actions.autopilot[state.role].restored),
    };
  }

  // ------------------------------------------------------------ render: header
  const STATUS_CHIP = {
    act: ["accent", "Your move"],
    waiting: ["quiet", "Waiting"],
    "waiting-stale": ["attn", "Waiting, data stale"],
    "act-stale": ["attn", "Your move? data stale"],
    stale: ["danger", "Stale: loop stopped?"],
    held: ["warn", "Intent held"],
    settled: ["ok", "Settled"],
    refunded: ["quiet", "Refunded"],
    aborted: ["danger", "Aborted"],
    lost: ["danger", "Lost"],
    "no-data": ["attn", "No data"],
    remote: ["quiet", "Runs on another machine"],
    unknown: ["attn", "Unknown"],
  };

  function renderHead(view) {
    const h = view.header;
    const root = clear($("swap-head"));
    const leg = (cls, chainName, verb, amount, unit, sub) => el("div", { class: "leg " + cls }, el("div", { class: "label" }, el("span", { class: "dot " + cls, "aria-hidden": "true" }), el("span", { text: chainName }), el("span", { class: "dim", text: verb })), el("div", { class: "amt" }, amount || "—", el("span", { class: "unit", text: unit })), el("div", { class: "dim mono sub", text: sub }));
    const ethAsset = evmQuoteAsset(view);
    const isErc20 = ethAsset === "USDT" || ethAsset === "USDC";
    const ethCls = ethAsset.toLowerCase();
    const chainLabel = evmChainName(view);
    const ethAmount = isErc20 ? h.quote_amount : h.amount_eth || h.quote_amount;
    const ethSub = [h.eth.chain_id ? `chain ${h.eth.chain_id}` : "", isErc20 && h.issuer ? `${h.issuer} ERC-20` : ""].filter(Boolean).join(" · ");
    const legNoid = leg("noid", "Parano1d", view.role === "alice" ? "you give" : "you get", h.amount_noid, "NOID", h.alice_noid && view.role === "bob" ? `from Alice ${short(h.alice_noid)}` : h.bob_noid && view.role === "alice" ? `to Bob ${short(h.bob_noid)}` : "");
    const legEth = leg(ethCls, chainLabel, view.role === "alice" ? "you get" : "you give", ethAmount, ethAsset, ethSub);
    const st = STATUS_CHIP[view.status] || STATUS_CHIP.unknown;
    const phaseChip = view.phase ? chip("", view.phase.label, "engine phase: " + view.phase.id) : null;
    const assetTag = isErc20 ? el("span", { class: `tag pill-${ethCls}`, text: `${ethAsset} ERC-20` }) : null;
    const headline = el("div", { class: "headline" }, el("h1", { text: view.role_label }), chip(st[0], st[1]), phaseChip, assetTag, h.profile ? chip(h.profile_known ? "quiet" : "attn", `profile ${h.profile}${h.profile_known ? "" : " (assumed: no bundle)"}`) : null, h.variant ? chip("quiet", `${h.variant} variant`) : null);

    const caps = el("div", { class: "capsules", id: "caps" });
    root.appendChild(el("div", { class: "head" }, headline, el("div", { class: "legs" }, view.role === "alice" ? legNoid : legEth, el("div", { class: "arrow", "aria-hidden": "true", text: "⇄" }), view.role === "alice" ? legEth : legNoid), caps));
    renderCapsules(view);
  }

  function ageText(s) {
    return s === null || s === undefined ? "unobserved" : `${fmtDur(s)} ago`;
  }

  function renderCapsules(view) {
    const caps = $("caps");
    if (!caps) return;
    const h = view.header;
    clear(caps);
    const part = (...kids) => el("span", { class: "cp" }, ...kids);
    const noidCls = h.noid.state === "attn" ? "stale" : "";
    caps.appendChild(
      el("span", { class: "capsule " + noidCls, title: "Parano1d tip as last observed by the tick" }, el("span", { class: "dot " + (h.noid.state === "unknown" ? "unknown" : h.noid.state) }), part(el("strong", { text: "Parano1d" }), " height ", h.noid.tip === null ? "—" : group(h.noid.tip), h.noid.tip_estimate !== null && h.noid.tip_estimate !== h.noid.tip && h.tick.age_s !== null && h.tick.age_s <= V.TICK_DEAD_S ? ` (≈ ${group(h.noid.tip_estimate)} now)` : ""), part("observed ", ageText(h.noid.age_s)), h.noid.single ? part("1 node") : h.noid.second ? part("2 nodes") : null)
    );
    const evmName = evmChainName(view);
    caps.appendChild(
      el("span", { class: "capsule " + (h.eth.state === "attn" ? "stale" : ""), title: `${evmName} head as last observed by the tick` }, el("span", { class: "dot " + (h.eth.state === "unknown" ? "unknown" : h.eth.state) }), part(el("strong", { text: evmName }), " block ", h.eth.block === null || h.eth.block === undefined ? "—" : group(h.eth.block), h.eth.finalized ? ` (final ${group(h.eth.finalized)})` : ""), part("chain clock ", clock(h.eth.time)), part("observed ", ageText(h.eth.age_s)), h.eth.single ? part("1 node") : h.eth.second ? part("2 nodes") : null)
    );
    const t = h.tick;
    caps.appendChild(
      el("span", { class: "capsule " + (t.state === "danger" ? "dead" : t.state === "attn" ? "stale" : ""), title: "Age of the last tick file" }, el("span", { class: "dot " + (t.state === "unknown" ? "unknown" : t.state) }), part(el("strong", { text: "Last tick" }), " ", t.at === null ? "never" : `${clock(t.at)}`), t.at === null ? null : part(ageText(t.age_s)), t.applied === true ? part("applied") : t.applied === false ? part("read-only tick") : null)
    );
  }

  // ------------------------------------------------------------ render: alarms
  /** The page-level banners of the actions mode (lost key, run folder missing, no lock): above every other alarm. */
  function addBanners(root) {
    if (window.NoidActions && window.NoidActions.banners) for (const b of window.NoidActions.banners(state.payload)) root.appendChild(b);
  }

  function renderAlarms(view) {
    const root = $("alarms");
    if (!root) return;
    const bNodes = window.NoidActions && window.NoidActions.banners ? window.NoidActions.banners(state.payload) : [];
    const bSig = bNodes.map((b) => `${(b.getAttribute && b.getAttribute("id")) || b.id || ""}:${b.textContent}`).join("|");
    // the strip renders its loud-notes box whenever the view has an action with loud notes (renderAction): an alarm whose text is exactly one of them is not shown twice
    const inStrip = new Set(view.action && view.action.loud_notes ? view.action.loud_notes : []);
    // an alarm with the same words as an earlier one (the engine's note and its reason can be the same text) is shown once
    const seen = new Set();
    const alarms = view.alarms.length
      ? view.alarms.filter((a) => {
          // (the strip quotes the engine's reason whole, so an alarm made of that same reason is not a second box)
          // (likewise the strip's own box for a held or recorded step says what the "Intent ... is held" alarm says)
          if (inStrip.has(a.text) || (state.cardShows && a.id === "intent" && view.action && view.action.intent) || (state.cardShows && view.action && view.action.reason === a.text && /-reason$/.test(a.id || "")) || seen.has(a.level + "|" + a.text)) return false;
          seen.add(a.level + "|" + a.text);
          return true;
        })
      : [];
    const reconnectLevel = state.program ? pollReconnectLevel() : null;
    const sig = JSON.stringify([bSig, reconnectLevel, view.alarms.length === 0, view.status === "lost", alarms.map((a) => [a.id || "", a.level, a.text])]);
    if (sig === state.alarmsSig && root.firstChild) return;
    state.alarmsSig = sig;
    clear(root);
    for (const b of bNodes) root.appendChild(b);
    const rb = reconnectLevel ? pollReconnectBanner(true) : null;
    if (rb) root.appendChild(rb);
    if (!view.alarms.length) {
      if (view.status === "lost") {
        const lostAsset = evmQuoteAsset(view);
        root.appendChild(el("div", { class: "alarm danger", role: "alert", dataset: { id: "lost" } }, el("span", { class: "lv", text: "danger" }), el("span", { class: "tx", text: `Both legs are lost: the ${lostAsset} was refunded and the NOID was closed with the public secret. Nothing can be recovered on chain.` })));
        return;
      }
      root.appendChild(el("div", { class: "alarm-none" }, el("span", { class: "dot ok", "aria-hidden": "true" }), " No alarms: observations are fresh, the engine flags nothing."));
      return;
    }
    if (!alarms.length) {
      root.appendChild(el("div", { class: "alarm-none" }, el("span", { class: "dot ok", "aria-hidden": "true" }), " No other alarms: observations are fresh, the engine flags nothing else."));
      return;
    }
    for (const a of alarms) {
      root.appendChild(el("div", { class: "alarm " + a.level, role: a.level === "danger" ? "alert" : null, dataset: { id: a.id || "" } }, el("span", { class: "lv", text: a.level === "attn" ? "stale/attn" : a.level }), el("span", { class: "tx", text: a.text })));
    }
  }

  // ------------------------------------------------------------ render: next action
  const HELPER_FOR = { lock_eth: "dry-lock", reveal_eth: "dry-reveal", refund_eth: "dry-refund-eth", claim_noid: "dry-claim", fund_noid: "check-object" };

  function paramRows(a, view) {
    const rows = [];
    const p = a.params || {};
    const rawAsset = typeof p.asset === "string" ? p.asset.trim().toUpperCase() : "";
    const pAsset = rawAsset === "USDT" || rawAsset === "USDC" ? rawAsset : null;
    const nativeAsset = rawAsset === "POL" || rawAsset === "BNB" || rawAsset === "SOL" ? rawAsset : evmNativeCoin(view);
    const tokDec = evmTokenDecimals(p, view);
    const viewErc20 = view && (view.asset === "USDT" || view.asset === "USDC") ? view.asset : null;
    const add = (k, v, node) => rows.push([k, node || String(v)]);
    for (const [k, v] of Object.entries(p)) {
      if (v === "[withheld]") continue;
      if (k === "amount_micronoid") add("amount", "", el("span", {}, coin(`${V.noidText(v)} NOID`)));
      else if (k === "amount_wei") {
        if (pAsset && V.tokenText) add("amount", "", el("span", {}, coin(`${V.tokenText(v, tokDec)} ${pAsset}`)));
        else add("amount", "", el("span", {}, coin(`${V.ethText(v)} ${nativeAsset}`)));
      } else if (k === "token_amount") {
        add("amount", "", el("span", {}, coin(`${V.tokenText ? V.tokenText(v, tokDec) : v} ${pAsset || viewErc20 || "USDT"}`)));
      }
      else if (k === "t_reveal") add("T_reveal", "", el("span", {}, `${v} `, el("span", { class: "dim", text: `(${dayClock(v)})` })));
      else if (/hash|lock_id|receiver|txid/.test(k) && typeof v === "string") add(k.replace(/_/g, " "), "", copyButton(v, k));
      else if (k === "call_height" || k === "fee_micronoid") add(k.replace(/_/g, " "), typeof v === "number" ? group(v) : v);
      else add(k.replace(/_/g, " "), typeof v === "object" ? JSON.stringify(v) : v);
    }
    return rows;
  }

  /** The engine's own note about Bob's lock-by / last lock height / funding window, whole, as a line (the console counts nothing itself). */
  function lockByLine(view) {
    const m = view.lock_by_note;
    if (!m) return null;
    return el("p", { class: "margin-line lockby " + m.level }, chip(m.level === "danger" ? "danger" : m.level === "warn" ? "warn" : "quiet", "the engine's note on Bob's lock-by"), " ", el("span", { text: m.text }), m.stale ? el("span", { class: "dim", text: " (from an old tick)" }) : null);
  }

  function renderAction(view) {
    const detailsWasOpen = !!$("next-action").querySelector("details.due-details[open]");
    const root = clear($("next-action"));
    root.hidden = false; // the first screen of a swap hides it while the card holds the step
    root.classList.remove("act", "warn-rail", "attn-rail", "danger-rail", "ok-rail", "two");
    const a = view.action;
    const aborted = !!(view.phase && view.phase.id === "aborted");
    const lost = !!(view.phase && view.phase.id === "lost");
    const actionsOn = !!(window.NoidActions && window.NoidActions.enabled(state.payload));
    const actions = actionsOn ? state.payload.actions : null;
    // The spend of this role the console has a button for LEADS the card: its title, then the engine's reason, then the box with the buttons.
    // R23-3: a swap that ended before it started (the program's own reading) leads with that, not with the funding it will never get
    const unst = actionsOn && window.NoidActions.unstartedOf ? window.NoidActions.unstartedOf(state.payload, view) : null;
    const lead = actionsOn && a && !unst ? V.leadAction(view, actions) : null;
    const guide = actionsOn && a && !unst ? V.fundingGuide(view, actions) : null;
    const guideOpen = !!(guide && !guide.done);
    let title;
    let titleChip = null;
    const hn = a && a.held_not_offered;
    if (!a) title = "Next action";
    else if (hn) {
      // A step was decided on an earlier tick but the engine's fresh decision of this tick is not that step: no send box, the engine's reason leads.
      title = "A step is held, and the engine does not offer it now";
      titleChip = chip("warn", "do not send it");
    } else if (lost) {
      title = "Both legs are lost";
      titleChip = chip("danger", "lost");
    } else if (aborted) {
      title = "The engine ended this swap file";
      titleChip = chip("danger", "aborted");
    } else if (unst) {
      title = "This swap ended before it started";
      titleChip = chip("quiet", "not started");
    } else if (lead) {
      title = lead.heading;
      titleChip = lead.kind === "move" && a.stale ? chip("attn", "stale tick") : lead.kind === "move" ? chip("accent", lead.chip) : lead.kind === "decided" ? chip("warn", lead.chip) : guideOpen ? chip("quiet", "after Bob's check") : null;
    } else if (guideOpen) {
      title = "Next: fund the NOID";
      titleChip = chip("quiet", "after Bob's check");
    } else {
      const lbl = a.label ? a.label[0].toLowerCase() + a.label.slice(1) : "";
      title = `Next: ${lbl}`;
      titleChip = a.actionable ? chip("accent", "your move") : a.spending && a.withheld ? chip("attn", "parameters withheld") : null;
    }
    const head = el("div", { class: "card-head" }, el("h2", { id: "h-action" }, title, titleChip ? " " : null, titleChip), el("div", { class: "right" }, a && state.payload.runner && state.payload.runner.enabled && !actionsOn ? tickRunButton() : null));
    if (!a) {
      root.appendChild(el("div", { class: "due-say" }, head, el("p", { class: "plain", text: "There is no tick yet, so there is no engine decision to show. Start the watch loop (scripts/live/watch.sh) or run tick.sh once; this page reads the file it writes." })));
      return;
    }
    // the strip is read in this order: the loud notes across its top, then what is due (title, reason, plain words), then the buttons beside it, then the folded detail
    const say = el("div", { class: "due-say" }, head);
    const doBox = el("div", { class: "due-do" });
    const more = el("div", { class: "due-more" });
    const folded = !!(lead || guideOpen);
    if (lost) root.classList.add("danger-rail");
    else if (hn || aborted) root.classList.add("warn-rail");
    else if (lead ? lead.kind === "move" && !a.stale : a.actionable) root.classList.add("act");
    else if (view.status === "stale" || view.status === "waiting-stale" || view.status === "no-data") root.classList.add("attn-rail");
    else if (a.intent && a.intent.status === "held") root.classList.add("warn-rail");

    // the loud notes of the engine (ALARM / ANOMALY / ALERT:), whole, above everything else of the card
    if (a.loud_notes && a.loud_notes.length) {
      const box = el("div", { class: "loud-notes", role: "alert", "aria-label": "The engine's loud notes, whole" });
      for (const n of a.loud_notes) box.appendChild(el("p", { class: "loud", text: n }));
      root.appendChild(box);
    }
    root.appendChild(say);
    // the clock is drawn while the strip is "your move" (class act, amber), and, calm (no amber), while a held step is still offered; the view model names the deadline
    const cm = clockMode(view);
    if (cm) {
      const cb = el("div", { class: "due-clock" });
      fillClock(cb, view.clock, cm === "calm");
      say.appendChild(cb);
    }
    if (a.reason) say.appendChild(el("blockquote", { class: "quote" + (hn || aborted || lost ? " lead" : ""), "aria-label": "The engine's reason, verbatim" }, a.reason));
    if (hn) say.appendChild(el("p", { class: "plain", text: "This is the engine's own wording. The step it froze earlier is not offered here: no send box and no command is shown for it (the engine's notes below are shown as it printed them). If the engine says to cancel it, that is done in a terminal (swap-cli intent FILE --cancel with the same chain flags as tick)." }));
    // "Nothing to do now" would contradict a step that is waiting for the operator
    if (unst && !hn) say.appendChild(el("p", { class: "plain", text: "The time to start has passed. The engine's own words are above and in the notes below; the swap file itself may still say it is waiting, until the program's watch records the end." }));
    else if (!lead && !guideOpen && !hn) say.appendChild(el("p", { class: "plain" }, coin(lost ? "Nothing can be recovered on chain. Keep the swap files and logs for the post-mortem." : aborted ? "The engine ended this swap file. Read its reason and notes: they say why, and the \"Coins at the contract\" box in \"If the swap stops now\" lists what the last tick shows at the contract." : a.plain)));

    // the buttons come first, directly under the reason; the funding order (Bob's check first) is above the button that sends it
    if (actionsOn) {
      // the autopilot's box leads the card: it says whether the console does the steps itself, and what stopped it
      // program mode outside a board run: one builder set in the order of the work (the file and the check line, the approval, the deposit, then the send boxes)
      const pc = window.NoidActions.programFirstCard ? window.NoidActions.programFirstCard(view, state.payload, state.cardClaims) : null;
      if (pc) doBox.appendChild(pc);
      else {
        const apb = window.NoidActions.autopilotBlock(view, state.payload);
        if (apb) doBox.appendChild(apb);
        const f = window.NoidActions.fundingBlock(view, state.payload);
        if (f) doBox.appendChild(f);
        // Bob's check line stays on his page until his lock is sent, above the lock's send box
        const bc = window.NoidActions.bobCheckBlock(view, state.payload);
        if (bc) doBox.appendChild(bc);
        const sb = window.NoidActions.spendBlock(view, state.payload);
        if (sb) doBox.appendChild(sb);
      }
    }

    if (a.stale && a.kind !== "wait") say.appendChild(el("p", { class: "plain" }, chip("attn", "stale tick"), " This decision comes from an old tick. Do not act on it until a fresh tick (watch loop, or Refresh tick) shows the same step."));
    if (a.withheld) say.appendChild(el("p", { class: "plain" }, chip("attn", "withheld"), " ", a.withheld_note));

    const rows = a.actionable ? paramRows(a, view) : [];
    let paramsDl = null;
    if (rows.length) {
      paramsDl = el("dl", { class: "kv" });
      for (const [k, v] of rows) paramsDl.append(el("dt", { text: k }), el("dd", {}, v));
    }

    if (a.intent) {
      const i = a.intent;
      const box = el("div", { class: "dry" }, el("div", { class: "row" }, chip(i.status === "held" ? "warn" : "accent", i.status === "held" ? "intent held" : "intent recorded"), el("strong", { text: i.kind || "?" }), i.decided_at ? el("span", { class: "dim", text: `decided ${clock(i.decided_at)} (${fmtDur(nowS() - i.decided_at)} ago)` }) : null));
      const held = i.status === "held";
      if (hn) box.appendChild(el("p", { class: "plain", text: "Frozen on an earlier tick. The engine does not offer it now, so its parameters are not listed here." }));
      else box.appendChild(el("p", { class: "plain" + (held && lead ? " held-note" : ""), text: held ? (lead ? "The engine froze this step in your swap file on an earlier tick, and the chain does not show its effect yet. Use the box above only if you have NOT already sent it from a terminal. If you did, wait and keep ticking: sending it twice pays twice." : "This step was already decided and frozen in your swap file. If you ran it, wait and keep ticking. Sending it again is how you pay twice.") : "The engine froze this step in your swap file before printing it. Use these exact parameters, once." }));
      const pr = !hn && i.params && (i.status === "held" || !a.actionable) ? Object.entries(i.params).filter(([k, v]) => k !== "action" && v !== "[withheld]") : [];
      if (pr.length) {
        const dl = el("dl", { class: "kv" });
        for (const [k, v] of pr) dl.append(el("dt", { text: k.replace(/_/g, " ") }), el("dd", {}, typeof v === "string" && /^(0x)?[0-9a-f]{40,}$/i.test(v) ? copyButton(v, k) : String(v)));
        box.appendChild(dl);
      }
      say.appendChild(box);
    }

    // a note that the loud-notes box above shows whole is not listed again; with nothing left there is no list and no label
    const loudSet = new Set(a.loud_notes || []);
    const rest = a.notes.filter((n) => !loudSet.has(n));
    if (rest.length) {
      const ul = el("ul", { class: "notes" + (aborted ? " prominent" : ""), "aria-label": "Engine notes" });
      for (const n of rest) ul.appendChild(el("li", { text: n }));
      say.appendChild(el("div", {}, el("div", { class: "label", text: "notes" }), ul));
    }
    if (view.producers) {
      const det = el("details", { class: "producers" }, el("summary", { text: "Producer screen: what the node's headers say (figures only)" }));
      const ul = el("ul", { class: "notes" });
      for (const l of view.producers.lines) ul.appendChild(el("li", { text: l }));
      det.appendChild(ul);
      say.appendChild(det);
    }
    if (a.events && a.events.length) {
      say.appendChild(el("p", { class: "dim", text: "Facts recorded by this tick: " + a.events.map((e) => e.event + (e.detail ? ` (${e.detail})` : "")).join(", ") }));
    }

    // the same step as terminal commands: folded away (with the parameters and the dry-run rows) while the console has the button; the only way to act otherwise, so open
    const cmds = el("div", { class: "cmds" });
    for (const c of a.commands) cmds.appendChild(commandBlock(c));
    if (a.commands.length && a.commands.some((c) => c.kind === "send")) {
      cmds.appendChild(el("p", { class: "dim", text: actionsOn ? "These commands are for your own terminal; the same step can be done with the buttons of this page, after a dry run and a typed confirmation. Funding NOID is fund.sh, once, with its own dry run." : "Commands that move funds are for your own terminal, after the dry run and your explicit go-ahead. This page never runs them." }));
    }
    const dryNode = a.dry_run ? dryBlock(a.dry_run) : null;
    const dryHint = !a.dry_run && !actionsOn && a.command_kind && HELPER_FOR[a.command_kind] ? el("p", { class: "dim", text: "No dry-run file in the run folder yet. Run the dry-run command above, or start this page with --allow-run-readonly to run it from here." }) : null;
    const detail = [paramsDl, a.commands.length && folded ? el("div", { class: "label", text: "The same step as terminal commands" }) : null, a.commands.length ? cmds : null, dryNode, dryHint];
    if (folded && detail.some(Boolean)) more.appendChild(el("details", { class: "due-details", open: detailsWasOpen ? true : null }, el("summary", { text: "Details" }), el("div", { class: "due-details-body" }, ...detail)));
    else for (const n of detail) if (n) more.appendChild(n);
    if (!actionsOn && a.command_kind && HELPER_FOR[a.command_kind] && state.payload.runner && state.payload.runner.enabled) more.appendChild(runBox(HELPER_FOR[a.command_kind]));
    if (state.runResult) more.appendChild(resultBox());
    if (doBox.firstChild) {
      root.appendChild(doBox);
      root.classList.add("two");
    }
    if (more.firstChild) root.appendChild(more);
  }

  function commandBlock(c) {
    const cls = c.kind === "send" ? "send" : c.kind === "manual" ? "manual" : "dry";
    const tag = c.kind === "send" ? chip("warn", "moves funds, your go-ahead") : c.kind === "manual" ? chip("quiet", "manual step") : chip("ok", "sends nothing");
    return el("div", { class: "cmd " + cls }, el("div", { class: "cmd-head" }, el("strong", { text: c.label }), tag, el("button", { type: "button", class: "btn sm", "aria-label": `Copy command: ${c.label}`, onclick: (ev) => copyText(c.cmd, ev.currentTarget) }, icon("copy"), el("span", { class: "glyph", text: "Copy", dataset: { rest: "Copy" } }))), el("pre", { text: c.cmd }), c.note ? el("div", { class: "note", text: c.note }) : null);
  }

  function dryBlock(d) {
    const box = el("div", { class: "dry" });
    box.appendChild(el("div", { class: "row" }, el("strong", { text: "Latest dry run" }), chip(d.error ? "danger" : d.ok ? "ok" : "attn", d.error ? "failed" : "found"), el("span", { class: "dim mono", text: d.file }), el("span", { class: "dim mono", text: `${fmtDur(d.age_s)} old` }), d.older_than_decision ? chip("attn", "older than the engine's decision: run it again") : d.old ? chip("warn", "over 10 min old") : null));
    if (d.error) box.appendChild(el("p", { class: "plain", text: d.error }));
    if (d.err_text) box.appendChild(el("pre", { class: "mono", text: d.err_text }));
    if (d.facts.length) {
      const dl = el("dl", { class: "kv" });
      for (const f of d.facts) dl.append(el("dt", { text: f.label }), el("dd", {}, /^(0x)?[0-9a-fA-F]{40,}$/.test(f.value) || /^o1/.test(f.value) ? copyButton(f.value, f.label) : f.value));
      box.appendChild(dl);
    }
    if (d.checks.length) {
      const ul = el("ul", { class: "checks", "aria-label": "Cross-checks of the dry run against the terms" });
      for (const c of d.checks) ul.appendChild(el("li", { class: c.ok ? "ok" : "bad" }, c.ok ? "✓" : "✗", " ", c.name));
      box.appendChild(ul);
    }
    return box;
  }

  function tickRunButton() {
    return runButton(`tick-${state.role}`, "Refresh tick (read-only)");
  }
  function runBox(id) {
    return el("div", { class: "runbox" }, runButton(id, "Run this dry run here"), el("span", { class: "dim", text: "  read-only helper; sends nothing" }));
  }
  function runButton(id, label) {
    const disabled = !state.token || state.running;
    return el("button", { type: "button", class: "btn sm", disabled: disabled ? true : null, title: !state.token ? "Open the URL printed when the server started (it carries #token=…)" : label, onclick: () => runHelper(id) }, state.running === id ? "Running…" : label);
  }
  function resultBox() {
    const r = state.runResult;
    return el("div", { class: "runbox" }, el("div", { class: "row" }, el("strong", { text: r.label || r.id }), chip(r.ok ? "ok" : "danger", r.ok ? "exit 0" : r.error ? "failed" : `exit ${r.exit_code}`), el("span", { class: "dim", text: `${(r.duration_ms / 1000).toFixed(1)} s` })), el("pre", { text: (r.stdout || "") + (r.stderr ? "\n--- stderr ---\n" + r.stderr : "") + (r.error ? "\n" + r.error : "") }));
  }

  async function runHelper(id) {
    if (!state.token || state.running) return;
    state.running = id;
    state.lastSig = null;
    render();
    try {
      state.runResult = await getJson("/api/helper", { method: "POST", headers: { "content-type": "application/json", "x-swap-token": state.token }, body: JSON.stringify({ id }) });
    } catch (e) {
      state.runResult = { id, label: id, ok: false, exit_code: null, duration_ms: 0, stdout: "", stderr: "", error: e.message };
    }
    state.running = null;
    await load(true);
  }

  // ------------------------------------------------------------ the clock (strip) and the two-lock picture
  // Both draw numbers the Deadlines list already shows (view.clock and view.picture are rows of it); the only arithmetic here is a position on an axis.
  const fmtClock = (sec) => {
    const t = Math.max(0, Math.floor(sec));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const r = t % 60;
    const p2 = (n) => String(n).padStart(2, "0");
    return h ? `${h}:${p2(m)}:${p2(r)}` : `${p2(m)}:${p2(r)}`;
  };

  /** "act" (amber) while the strip is "your move", "calm" while a held step is still offered, else null (no box). view.clock is already null where the engine does not offer the step. */
  function clockMode(view) {
    if (!view.clock) return null;
    if ($("next-action").classList.contains("act")) return "act";
    return view.action && view.action.intent && view.action.intent.status === "held" ? "calm" : null;
  }

  /** The big figure with one mark per minute left (at most 60), or per block for a block clock. Updates in place while structure is unchanged instead of rebuilding all 60 ticks every second. */
  function fillClock(box, c, calm) {
    box.classList.toggle("over", !!c.over);
    box.classList.toggle("calm", !!calm);
    const byBlocks = c.unit === "blocks";
    const left = c.over ? 0 : c.seconds_left;
    let more = null;
    let total = 0;
    let leftMarks = 0;
    let nBlocks = 0;
    let words;
    if (byBlocks) {
      nBlocks = c.over ? 0 : c.blocks_left;
      if (nBlocks > 60) more = "more than 60 blocks";
      words = `${nBlocks} ${nBlocks === 1 ? "block" : "blocks"}`;
    } else {
      leftMarks = Math.min(60, Math.ceil(left / 60));
      total = left > 3600 ? 60 : c.window_s ? Math.min(60, Math.max(leftMarks, Math.ceil(c.window_s / 60))) : leftMarks;
      if (left > 3600) more = "more than an hour";
      const m = Math.ceil(left / 60); // words change at most once a minute
      const h = Math.floor(m / 60);
      const pl = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
      words = c.over ? "none" : `${c.approx ? "about " : ""}${h ? pl(h, "hour") + (m % 60 ? " " + pl(m % 60, "minute") : "") : pl(m, "minute")}`;
    }
    const cap = c.over ? (byBlocks ? "Past the claim target" : "Too late to start the reveal") : byBlocks ? c.label : "Time left to start the reveal";
    const label = c.over ? `${cap}: the clock is at zero` : `${cap}: ${words} left`;
    const structKey = JSON.stringify([!!c.over, !!calm, byBlocks, !!c.approx, c.label || "", more || "", byBlocks ? [nBlocks, fmtDur(left)] : [total, leftMarks]]);
    if (box._clockKey === structKey && box._clockFig) {
      if (!byBlocks) {
        const nextText = c.over ? "0:00" : fmtClock(left);
        if (box._clockFig.textContent !== nextText) box._clockFig.textContent = nextText;
      }
      if (box.getAttribute("aria-label") !== label) box.setAttribute("aria-label", label);
      return;
    }
    clear(box);
    const marks = el("div", { class: "clock-marks", "aria-hidden": "true" });
    let figSpan;
    let figure;
    if (byBlocks) {
      for (let i = 0; i < Math.min(60, nBlocks); i++) marks.appendChild(el("i", { class: "live" }));
      figSpan = el("span", { class: "clock-rem", text: String(nBlocks) });
      figure = [c.over ? null : el("span", { class: "approx", "aria-hidden": "true", text: "≈" }), figSpan, el("span", { class: "unit", text: nBlocks === 1 ? " block" : " blocks" })];
    } else {
      for (let i = 0; i < total; i++) marks.appendChild(el("i", { class: i < total - leftMarks ? "gone" : "live" }));
      figSpan = el("span", { class: "clock-rem", text: c.over ? "0:00" : fmtClock(left) });
      figure = [c.approx && !c.over ? el("span", { class: "approx", "aria-hidden": "true", text: "≈" }) : null, figSpan];
    }
    box.appendChild(el("p", { class: "clock-fig" }, ...figure));
    box.appendChild(el("div", { class: "clock-row" }, marks, more ? el("span", { class: "more", text: more }) : null));
    if (c.over) box.appendChild(el("p", { class: "clock-cap over-say", text: byBlocks ? "Past the claim target: a claim sent now is still valid until D − 1, but a rollback could undo it." : "Too late to start the reveal: the helper refuses it." }));
    else if (byBlocks) box.appendChild(el("p", { class: "clock-cap" }, `about ${fmtDur(left)} at 30 s a block, counted from the tip the last tick saw; blocks can come faster. Until: `, el("strong", { text: c.label })));
    else box.appendChild(el("p", { class: "clock-cap" }, el("strong", { text: "Time left to start the reveal" })));
    box.appendChild(el("p", { class: "clock-cap dim", text: `The same number as "${c.label}" in Deadlines below.` }));
    if (calm) box.appendChild(el("p", { class: "clock-cap calm-say", text: "If your reveal is already out, do not send it again." }));
    // a timer that is never announced by itself (aria-live off); its label is words and the caption, and changes at most once a minute (or a block)
    box.setAttribute("role", "timer");
    box.setAttribute("aria-live", "off");
    box.setAttribute("aria-atomic", "true");
    if (box.getAttribute("aria-label") !== label) box.setAttribute("aria-label", label);
    box._clockKey = structKey;
    box._clockFig = figSpan;
  }

  const SVGNS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs, ...kids) {
    const e = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined && v !== false) e.setAttribute(k, String(v));
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    return e;
  }
  const CHAIN_NAME = { noid: "Parano1d", eth: "Ethereum" };
  const TRACK_WORD = { none: "not locked yet", sent: "sent, not confirmed yet", pending: "locked, not final", final: "locked and final", secret_public: "the secret is public: this lock can be claimed at any moment", closing: "being closed, not final yet", closed: "closed" };
  const TICK_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800];
  const tickText = (s) => (s < 3600 ? `+${s / 60} min` : `+${Math.floor(s / 3600)} h${s % 3600 ? ` ${(s % 3600) / 60} min` : ""}`);

  // the plain words of a mark on the main view, by role: what happens there (the technical names stay in Details, whose picture names the rows as the Deadlines list does)
  const MARK_PLAIN = {
    alice: { reveal_start_by: "Reveal by", t_reveal: "Bob's refund opens", d: "Your NOID can come back" },
    bob: { t_reveal: "Your ETH can come back", claim_target: "Collect the NOID by", d: "Alice's refund opens" },
  };
  // a track that has no line to draw says so in a word, on the inner side of its track
  const TRACK_PLAIN = { none: "not locked yet", sent: "sent, not confirmed yet", pending: "locked, not final", final: "locked and final", secret_public: "secret public: can be claimed at any moment", closing: "being closed, not final yet", closed: "closed" };
  const LABEL_H = 30; // two lines of 12 px
  const LABEL_NEAR = 14; // from the track line to the near edge of a label
  const LABEL_PITCH = LABEL_H + 6;
  const areaOf = (n) => (n ? LABEL_NEAR + n * LABEL_PITCH - 6 : 0);

  /**
   * The two locks on one axis, into `root` (the section #pg-picture on the main view, the block #picture under Details). The SVG is built at the width it is shown at, so that its text
   * stays 12 px; under 900 px (CSS) it is replaced by the same marks as a list in time order with the two lock lines running down beside it. The labels are placed by the view model's
   * placeMarks (no two overlap, no leader runs through one). Returns false when the view has no picture (root is then empty).
   * opts: { main: the main view's drawing (plain words, its own heading and legend), act: the amber band and the amber mark of the step that is due }.
   */
  function drawPicture(root, view, opts) {
    const main = !!(opts && opts.main);
    const act = !!(opts && opts.act);
    const p = view && view.picture;
    if (!p) {
      clear(root);
      return false;
    }
    const rowOf = (id) => view.deadlines.find((d) => d.id === id);
    const countdown = (id) => {
      const r = rowOf(id);
      return r ? dlValue(r)[0] : "";
    };
    // "in 22 min", "in about 2 h 2 min": the countdown of the row, as it is read in a sentence
    const when = (id) => {
      const c = countdown(id);
      return /^≈ /.test(c) ? `in about ${c.slice(2)}` : `in ${c}`;
    };
    // the main view leaves out the two cutoffs of the reveal while the reveal's own "start by" is drawn (they stay in Details and in Deadlines)
    const ethAsset = evmQuoteAsset(view);
    const chainName = { noid: "Parano1d", eth: evmChainName(view) };
    const hasStart = p.marks.some((m) => m.row_id === "reveal_start_by");
    const marks = main && hasStart ? p.marks.filter((m) => m.row_id !== "reveal_cutoff" && m.row_id !== "reveal_resend_cutoff") : p.marks;
    const plainMark = (m) => {
      if (!main || !MARK_PLAIN[view.role] || !MARK_PLAIN[view.role][m.row_id]) return m.short;
      if (view.role === "bob" && m.row_id === "t_reveal" && ethAsset !== "ETH") return `Your ${ethAsset} can come back`;
      return MARK_PLAIN[view.role][m.row_id];
    };
    const mname = (m) => `${plainMark(m)}${m.estimate ? " (expected)" : ""}`;
    const msub = (m) => (main ? when(m.row_id) : countdown(m.row_id));
    const endId = (t) => (t.chain === "noid" ? "d" : "t_reveal");
    const endName = (t) => (t.chain === "noid" ? "D" : "T_reveal");
    const bandMark = act && p.band ? marks.find((m) => m.at_s === p.band.to_s) || null : null;
    // Measure container width before touching DOM to avoid forced reflows and skip redundant redraws when displayed strings & width are unchanged
    const existingPlot = root.querySelector ? root.querySelector(".pic") : null;
    const avail = (existingPlot && existingPlot.clientWidth) || root.clientWidth || (main ? 616 : 1000);
    const W = Math.max(480, Math.min(1180, avail));
    const picKey = JSON.stringify([
      main,
      act,
      (opts && opts.headId) || "",
      W,
      view.role,
      ethAsset,
      chainName.eth,
      !!p.stale,
      !!(act && p.band),
      bandMark ? bandMark.row_id : "",
      p.tracks.map((t) => [t.chain, t.state, t.end_s !== null, countdown(endId(t)), (rowOf(endId(t)) || {}).state || ""]),
      marks.map((m) => [m.row_id, m.chain, !!m.estimate, mname(m), msub(m)]),
    ]);
    if (root._picKey === picKey && root.firstChild) return true;
    clear(root);
    root._picKey = picKey;

    // the sentence: the drawing's label for a screen reader and, on the main view, the line under it
    const word = (t) => (main ? TRACK_PLAIN[t.state] : TRACK_WORD[t.state]);
    const trackSentence = (t) => `${chainName[t.chain] || CHAIN_NAME[t.chain]}: ${word(t)}${!main && t.end_s !== null ? `, until ${endName(t)} (${countdown(endId(t))})` : ""}`;
    const sentence = `${main ? "The two locks from now" : "Two locks from now"}${p.stale ? (main ? ", from an old reading" : ", from an old tick") : ""}. ${p.tracks.map(trackSentence).join(". ")}. ${marks.map((m) => `${mname(m)} ${main ? when(m.row_id) : countdown(m.row_id)}`).join("; ")}.`;

    // ---- the frame
    if (main) {
      root.appendChild(
        el(
          "div",
          { class: "tl-head" },
          el("h2", { id: (opts && opts.headId) || "pg-h-picture", text: "The two locks, from now" }),
          p.stale
            ? chip("attn", "from an old reading")
            : el("p", { class: "tl-legend", "aria-hidden": "true" }, el("span", {}, el("i"), "locked and final"), el("span", {}, el("i", { class: "dot" }), "locked, not final"), el("span", {}, el("i", { class: "dash" }), "not locked yet"), bandMark ? el("span", {}, el("i", { class: "band" }), "your time to act") : null)
        )
      );
    } else {
      root.appendChild(el("div", { class: "card-head" }, el("h2", { id: "h-picture", text: "The two locks, from now" }), el("div", { class: "right" }, p.stale ? chip("attn", "from an old tick") : null)));
    }
    const plot = el("div", { class: "pic" });
    root.appendChild(plot);

    // ---- wide: the SVG, at the width of its box
    const plotL = W < 560 ? 76 : 88;
    const plotR = W - 34;
    const x = (s) => plotL + (s / p.span_s) * (plotR - plotL);
    const items = marks.map((m) => ({ id: m.row_id, x: x(m.at_s), w: Math.max(V.labelWidth(mname(m), true), V.labelWidth(msub(m), false)), track: m.chain || (m.row_id === "d" || m.row_id === "claim_target" ? "noid" : "eth") }));
    // a track that is not locked, or has no line, says so in its inner row 0
    const wordOf = {};
    const fixed = [];
    for (const t of p.tracks) {
      if (t.state === "none" || t.state === "sent" || t.state === "secret_public" || t.state === "closing" || t.state === "closed") {
        wordOf[t.chain] = word(t);
        fixed.push({ track: t.chain, x0: plotL + 6, x1: plotL + 6 + V.labelWidth(word(t), false) });
      }
    }
    const placed = V.placeMarks(items, { left: plotL - 4, right: W - 2 }, fixed);
    const R = placed.rows;
    const midN = R.noid.inner;
    const midE = R.eth.inner;
    const yN = 22 + areaOf(R.noid.outer);
    const yE = yN + Math.max(60, areaOf(midN) + areaOf(midE) + (midN || midE ? 6 : 0));
    const axisY = yE + areaOf(R.eth.outer) + 26;
    const H = axisY + 30;
    const svg = svgEl("svg", { class: "pic-svg", width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": sentence });
    const trackY = { noid: yN, eth: yE };
    // the grid and the axis, with relative ticks (no wall-clock time)
    const step = TICK_STEPS.find((s) => p.span_s / s <= 6) || TICK_STEPS[TICK_STEPS.length - 1];
    const ticks = [];
    for (let s = step, n = 0; s <= p.span_s && n < 12; s += step, n++) if (x(s) - plotL >= 36) ticks.push(s);
    for (const s of ticks) svg.appendChild(svgEl("line", { class: "grid", x1: x(s), y1: yN - 16, x2: x(s), y2: axisY }));
    // the band sits behind the lines (amber only while the swap waits on the person): on the track of the step that is due, from now to its deadline
    // (drawn whenever the strip is "your move", as before the new look; on the track of the mark it ends at when that mark is drawn, else across both)
    if (act && p.band) {
      const by = bandMark ? trackY[bandMark.chain] : undefined;
      svg.appendChild(svgEl("rect", { class: "band", x: plotL, y: by === undefined ? yN - 9 : by - 9, width: Math.max(2, x(p.band.to_s) - plotL), height: by === undefined ? yE - yN + 18 : 18 }));
    }
    svg.appendChild(svgEl("line", { class: "axis", x1: plotL, y1: axisY, x2: plotR, y2: axisY }));
    for (const s of ticks) svg.appendChild(svgEl("text", { class: "tk-t", x: x(s), y: axisY + 18, "text-anchor": "middle" }, tickText(s)));
    // the two tracks: a name, the line of the lock by its state, and the word of a track that has no line
    const ethCls = ethAsset.toLowerCase();
    for (const t of p.tracks) {
      const y = trackY[t.chain];
      svg.appendChild(svgEl("text", { class: "name c-" + (t.chain === "noid" ? "noid" : ethCls), x: 0, y: y + 4 }, t.chain === "noid" ? "NOID" : ethAsset));
      svg.appendChild(svgEl("text", { class: "sub", x: 0, y: y + 20 }, chainName[t.chain] || CHAIN_NAME[t.chain]));
      const ex = t.end_s !== null ? x(t.end_s) : null;
      if (t.state === "none" || t.state === "sent") svg.appendChild(svgEl("line", { class: `lock ${t.state} ${t.chain}`, x1: plotL, y1: y, x2: ex !== null ? Math.max(plotL + 2, ex) : plotL + 80, y2: y }));
      else if (t.state === "final" || t.state === "pending") {
        if (ex !== null) svg.appendChild(svgEl("line", { class: `lock ${t.state === "final" ? "fin" : "pend"} ${t.chain}`, x1: plotL, y1: y, x2: ex, y2: y }));
        else {
          const r = rowOf(endId(t));
          svg.appendChild(svgEl("text", { class: "lbl", x: plotL + 6, y: y + 4 }, r && r.state === "passed" ? `${endName(t)} passed` : "no end ahead"));
        }
      }
      // a lock that is not there yet says so beside its dashed line (on the inner side); one that has no line any more says so where its line was
      if (wordOf[t.chain]) svg.appendChild(svgEl("text", { class: "lbl", x: plotL + 6, y: t.state === "none" || t.state === "sent" ? (t.chain === "noid" ? yN + LABEL_NEAR + 11 : yE - LABEL_NEAR - 4) : y + 4 }, wordOf[t.chain]));
    }
    // the marks: an upright on the line, a leader to a label that is not in the nearest row, then the label (two lines: what happens there, and when)
    const boxTop = (pl) => {
      const outer = pl.lane === "outer";
      if (pl.track === "noid") return outer ? yN - LABEL_NEAR - pl.row * LABEL_PITCH - LABEL_H : yN + LABEL_NEAR + pl.row * LABEL_PITCH;
      return outer ? yE + LABEL_NEAR + pl.row * LABEL_PITCH : yE - LABEL_NEAR - pl.row * LABEL_PITCH - LABEL_H;
    };
    const placeOf = (m) => placed.places.find((q) => q.id === m.row_id);
    for (const m of marks) {
      const pl = placeOf(m);
      const y = trackY[pl.track];
      svg.appendChild(svgEl("line", { class: "mk" + (m.estimate ? " est" : ""), x1: x(m.at_s), y1: y - 9, x2: x(m.at_s), y2: y + 9 }));
      if (pl.stem !== null) {
        const top = boxTop(pl);
        const nearEdge = (pl.track === "noid") === (pl.lane === "outer") ? top + LABEL_H : top;
        svg.appendChild(svgEl("line", { class: "lead", x1: pl.stem, y1: nearEdge >= y ? y + 9 : y - 9, x2: pl.stem, y2: nearEdge }));
      }
    }
    for (const m of marks) {
      const pl = placeOf(m);
      const top = boxTop(pl);
      const end = pl.anchor === "end";
      const tx = end ? pl.x1 : pl.x0;
      const due = m === bandMark;
      svg.appendChild(svgEl("text", { class: "ml" + (due ? " due" : "") + (m.estimate ? " est" : ""), x: tx, y: top + 12, "text-anchor": end ? "end" : "start" }, mname(m)));
      svg.appendChild(svgEl("text", { class: "when" + (due ? " due" : ""), x: tx, y: top + 27, "text-anchor": end ? "end" : "start" }, msub(m)));
    }
    svg.appendChild(svgEl("line", { class: "cursor", x1: plotL, y1: yN - 16, x2: plotL, y2: axisY }));
    svg.appendChild(svgEl("text", { class: "now", x: plotL, y: axisY + 18, "text-anchor": "middle" }, "now"));

    // ---- narrow: the same marks in time order, with the two lock lines running down beside them, each ending at its own mark
    const list = el("ol", { class: "pic-list", "aria-label": "The two locks, in time order" });
    const live = { noid: true, eth: true };
    const stateClass = (t) => (t.state === "final" ? "" : t.state === "pending" ? "pending" : t.state === "none" || t.state === "sent" ? "none" : "gone");
    const railsFor = (endsChain) => {
      const r = el("span", { class: "rails", "aria-hidden": "true" });
      for (const t of p.tracks) {
        const sc = stateClass(t);
        if (!live[t.chain] || sc === "gone") continue;
        const ends = endsChain === t.chain;
        r.appendChild(el("i", { class: [t.chain, sc, ends ? "end" : ""].filter(Boolean).join(" ") }));
        if (ends) live[t.chain] = false;
      }
      return r;
    };
    const item = (cls, whenText, whatText, endsChain) => el("li", { class: cls || null }, railsFor(endsChain), el("span", { class: "tx" }, el("span", { class: "when", text: whenText }), el("span", { class: "what", text: whatText })));
    list.appendChild(item("now", "now", p.stale ? (main ? "from an old reading" : "from an old tick") : "as the chains show it", null));
    for (const t of p.tracks) if (wordOf[t.chain]) list.appendChild(item("word " + t.chain, chainName[t.chain] || CHAIN_NAME[t.chain], wordOf[t.chain], null));
    for (const m of marks) {
      const endsHere = p.tracks.some((t) => t.chain === m.chain && t.end_s !== null && t.end_s === m.at_s);
      list.appendChild(item([m === bandMark ? "due" : "", m.estimate ? "est" : ""].filter(Boolean).join(" "), msub(m), mname(m), endsHere ? m.chain : null));
    }
    plot.appendChild(svg);
    plot.appendChild(list);
    if (main) root.appendChild(el("p", { class: "tl-note", text: sentence }));
    else root.appendChild(el("p", { class: "dim pic-key", text: "Solid: locked and final. Dotted: locked, not final. Dashed: not locked yet, sent but not confirmed, or expected. No line: the secret is public, or the lock is being closed or closed (the words say which). Every figure is the one in Deadlines below; the axis only places it." }));
    return true;
  }

  function renderPicture(view) {
    drawPicture($("picture"), view, { act: $("next-action").classList.contains("act") });
  }

  // ------------------------------------------------------------ render: timeline & explainers
  function renderTimeline(view) {
    const root = clear($("timeline"));
    // the steps take the colour of the strip above them: the current one is amber only while that strip is "your move"
    root.classList.toggle("act", $("next-action").classList.contains("act"));
    root.appendChild(el("div", { class: "card-head" }, el("h2", { id: "h-timeline", text: "Where this swap is" }), el("div", { class: "right" }, view.phase ? chip("quiet", `phase: ${view.phase.id}${view.phase.source === "loop" ? " (from loop file)" : ""}`) : null)));
    if (!view.timeline) {
      root.appendChild(el("p", { class: "plain", text: "The phase is unknown until the first tick." }));
      return;
    }
    const list = (nodes, cls) => {
      const ol = el("ol", { class: "timeline " + (cls || "") });
      nodes.forEach((n, i) => {
        const glyph = n.state === "done" ? "✓" : n.state === "skipped" ? "–" : String(i + 1);
        ol.appendChild(el("li", { class: n.state, "aria-current": n.state === "current" ? "step" : null }, el("span", { class: "node", "aria-hidden": "true", text: glyph }), el("span", { class: "nl" }, n.label, el("span", { class: "sr-only", text: ` (${n.state})` }))));
      });
      return ol;
    };
    root.appendChild(list(view.timeline.main));
    root.appendChild(el("div", { class: "label track-label", text: view.timeline.on_recovery ? "Recovery path: where you are" : "If the swap stops: the recovery path" }));
    root.appendChild(list(view.timeline.recovery, "recovery"));
    if (view.timeline.extra) root.appendChild(el("p", { class: "plain" }, chip(view.timeline.extra === "lost" ? "danger" : "quiet", view.timeline.extra === "lost" ? "Lost: both legs gone" : "Aborted")));
  }

  function renderExplain(view) {
    // a folded block: its summary is the heading; the root element is kept, so an open block stays open
    const root = clear($("explain"));
    root.appendChild(el("summary", {}, el("h2", { id: "h-explain", text: view.phase ? view.phase.label : "Plain words" })));
    if (!view.phase) {
      root.appendChild(el("p", { class: "plain", text: "Waiting for the first tick." }));
      return;
    }
    const sec = (cls, label, text) => el("section", { class: cls }, el("span", { class: "label", text: label }), el("p", {}, coin(text)));
    root.appendChild(el("div", { class: "explain" }, sec("happening", "What is happening", view.phase.happening), sec("next", "What you do next", view.phase.next), sec("nothing", "What happens if you do nothing", view.phase.nothing)));
  }

  // ------------------------------------------------------------ render: deadlines, abort, receipts, history
  /** The countdown of a deadline as [figure, small print]: the figure first, the block count (when there is one) as the small print. */
  function dlValue(d) {
    if (d.no_countdown) return [d.state === "met" ? (state.role === "bob" ? "your lock is in" : "Bob's lock is in") : d.target === null ? "—" : "not counted here: see the engine's note"];
    if (d.state === "na") return ["not relevant any more"];
    if (d.state === "met") return [d.id === "lock_by" ? (state.role === "bob" ? "your lock is in" : "Bob's lock is in") : d.id === "reveal_cutoff" ? "revealed in time" : "done"];
    if (d.target === null) return ["—"];
    if (d.state === "unknown" && d.seconds_left === null) return ["—"];
    const left = d.seconds_left;
    if (left === null || left === undefined) return ["—"];
    const abs = fmtDur(Math.abs(left));
    if (d.kind === "height") {
      const blocks = Math.abs(d.blocks_left);
      return left > 0 ? [`≈ ${abs}`, `${group(blocks)} blocks`] : [`passed ≈ ${abs} ago`, `${group(blocks)} blocks`];
    }
    return [left > 0 ? abs : `passed ${abs} ago`];
  }
  /** Where the deadline sits, as separate readings (a clock time, a day, the unix second) rather than one dotted string. */
  function dlTarget(d) {
    if (d.target === null) return [d.note || ""];
    if (d.kind === "height") return [`height ${group(d.target)}`];
    return [clock(d.target), dayClock(d.target), String(d.target)];
  }
  const DL_TAG = { far: "open", closing: "closing", passed: "passed", met: "met", unknown: "unknown", na: "" };

  function renderDeadlines(view) {
    const root = clear($("deadlines"));
    root.appendChild(el("div", { class: "card-head" }, el("h2", { id: "h-deadlines", text: "Deadlines" }), el("div", { class: "right" }, view.deadlines_stale ? chip("attn", "estimates: the last tick is stale") : chip("quiet", "blocks ≈ 30 s each"))));
    const lb = lockByLine(view);
    if (lb) root.appendChild(lb);
    const list = el("ul", { class: "dl-list" });
    for (const d of view.deadlines) {
      const val = dlValue(d);
      const tags = [DL_TAG[d.state], d.stale && d.state !== "na" && d.state !== "met" ? "stale" : ""].filter(Boolean);
      list.appendChild(el("li", { class: `dl ${d.state}` }, el("div", { class: "top" }, el("strong", {}, coin(d.label)), el("span", { class: "val" + (d.no_countdown || d.state === "na" || d.state === "met" || val.length === 1 && val[0] === "—" ? " word" : "") }, val[0], val[1] ? el("span", { class: "sub", text: val[1] }) : null)), el("div", { class: "tg" }, ...dlTarget(d).filter(Boolean).map((t) => el("span", { text: t })), ...tags.map((t) => el("span", { text: t }))), el("div", { class: "pl" }, coin(d.plain)), d.engine_note ? el("div", { class: "en", text: d.engine_note }) : null));
    }
    root.appendChild(list);
  }

  function renderAbort(view) {
    const root = clear($("abort"));
    root.appendChild(el("div", { class: "card-head" }, el("h2", { id: "h-abort", text: "If the swap stops now" })));
    root.appendChild(el("div", { class: "abort-head" }, coin(view.abort.headline)));
    const rows = el("div", { class: "abort-rows" });
    for (const r of view.abort.rows) rows.appendChild(el("div", { class: "abort-row" }, el("div", { class: "who", text: r.who }), el("div", {}, el("div", {}, coin(r.where)), el("div", { class: "fate" }, coin(r.fate)))));
    root.appendChild(rows);
    const rec = view.abort.recovery;
    if (rec) {
      const box = el("div", { class: "coins", role: "group", "aria-label": "Coins at the contract" }, el("div", { class: "label", text: "Coins at the contract" }));
      const ul = el("ul", { class: "notes prominent" });
      for (const i of rec.instances) ul.appendChild(el("li", { class: "inst" }, el("span", {}, coin(`${i.amount_text} NOID`)), el("span", { text: `slot ${i.slot}` }), el("span", { text: `creation ${i.creation}` }), i.matches_opening === false ? el("span", { class: "bad", text: "the node says it does not match the opening" }) : null));
      box.appendChild(ul);
      box.appendChild(el("p", { class: "plain", text: "These are what the last tick lists at the contract root. They are taken back after D with the recovery helper in a terminal; this console cannot start it yet. Preview first, then the real run, then tell the engine about each close." }));
      for (const c of rec.commands) box.appendChild(commandBlock(c));
      root.appendChild(box);
    }
    if (view.abort.you.length) {
      const ul = el("ul", { class: "you" });
      for (const y of view.abort.you) ul.appendChild(el("li", {}, coin(y)));
      root.appendChild(ul);
    }
  }

  function renderReceipts(view) {
    const root = clear($("receipts"));
    root.appendChild(el("div", { class: "card-head" }, el("h2", { id: "h-receipts", text: "Receipts" }), el("div", { class: "right" }, chip("quiet", "txids, ids, addresses"))));
    if (!view.receipts.length) {
      root.appendChild(el("p", { class: "plain", text: "Nothing to show yet: receipts appear as the chains show transactions." }));
      return;
    }
    const groups = new Map();
    for (const r of view.receipts) {
      if (!groups.has(r.group)) groups.set(r.group, []);
      groups.get(r.group).push(r);
    }
    for (const [g, items] of groups) {
      const box = el("div", { class: "rc-group" }, el("div", { class: "label", text: g }));
      for (const r of items) box.appendChild(el("div", { class: "rc" }, el("span", { class: "l", text: r.label }), r.plain ? el("span", { class: r.ok === false ? "attn" : "", text: r.value }) : copyButton(r.value, r.label, undefined, state.program ? { icon: true, mono: true } : undefined)));
      root.appendChild(box);
    }
  }

  function renderHistory(view) {
    // a folded block: its summary is the heading; the root element is kept, so an open block stays open
    const root = clear($("history"));
    root.appendChild(el("summary", {}, el("h2", { id: "h-history", text: "Loop history" }), view.history ? chip("quiet", `${view.history.total} ${view.history.total === 1 ? "tick" : "ticks"} in the loop file`) : null));
    if (!view.history || !view.history.entries.length) {
      root.appendChild(el("p", { class: "plain", text: "No loop file yet (scripts/live/watch.sh writes loop-ROLE.txt)." }));
      return;
    }
    if (view.history.changes.length) {
      root.appendChild(el("p", { class: "dim", text: "Phase changes: " + view.history.changes.map((c) => `${c.time} ${c.from} → ${c.to}`).join(", ") }));
    }
    const ul = el("ul", { class: "hist" });
    for (const e of view.history.entries.slice().reverse()) {
      ul.appendChild(el("li", {}, el("span", { text: e.time }), el("span", { class: e.exit_code !== 0 ? "attn" : "", text: (e.action || "?") + (e.exit_code ? ` (exit ${e.exit_code})` : "") }), el("span", { class: "rs", text: (e.phase_after ? e.phase_after + (e.reason ? ", " : "") : e.truncated ? "(line cut) " : "") + (e.reason || "") })));
    }
    root.appendChild(ul);
  }

  function renderFiles() {
    const p = state.payload;
    const body = clear($("files-body"));
    if (!p) return;
    if (state.mode === "demo") {
      body.appendChild(el("p", { text: "Demo mode: synthetic fixtures generated by the server, no files are read." }));
      return;
    }
    body.appendChild(el("p", {}, "Folders: ", (p.dirs || []).map((d) => `${d.path}${d.readable ? "" : " (unreadable: " + d.error + ")"}`).join(", ")));
    const ul = el("ul");
    for (const f of p.files || []) ul.appendChild(el("li", { text: `${f.name}, ${f.size} B, ${dayClock(f.mtime)}${f.error ? ", " + f.error : ""}` }));
    body.appendChild(ul);
    body.appendChild(el("p", { class: "dim", text: `${p.withheld || 0} other entries in the folder were deliberately not opened (swap files, passphrase, keys, receipts, recordings, helpers).` }));
    for (const e of p.errors || []) body.appendChild(el("p", { class: "attn", text: e }));
  }

  // ------------------------------------------------------------ render: strip + demo bar + empty state
  function renderStrip() {
    const mc = $("mode-chip");
    mc.className = "chip " + (state.mode === "demo" ? "proof" : "quiet");
    mc.textContent = state.mode === "demo" ? "demo, fixtures" : "run folder";
    mc.title = state.mode === "demo" ? "Synthetic data: nothing here is your swap" : "Read from the run folder";
    const sw = clear($("role-switch"));
    const roles = (state.payload && state.payload.roles) || {};
    const serverRole = state.mode === "run" && state.payload ? state.payload.role : null;
    const machines = state.mode === "run" && state.payload ? V.machineStatus(serverRole, roles) : null;
    for (const r of ["alice", "bob"]) {
      const has = state.mode === "demo" || (roles[r] && (roles[r].tick || roles[r].loop));
      const name = r === "alice" ? "Alice" : "Bob";
      // started with --role: the other tab is off, not just empty
      if (serverRole === "alice" || serverRole === "bob") {
        const off = serverRole !== r;
        sw.appendChild(el("button", { type: "button", "aria-pressed": String(state.role === r), disabled: off ? true : null, title: off ? "this console was started with --role " + serverRole + ": " + name + " runs on another machine" : "", onclick: () => setRole(r) }, name, off ? " (other machine)" : ""));
        continue;
      }
      const other = machines && machines[r] === "other";
      sw.appendChild(el("button", { type: "button", "aria-pressed": String(state.role === r), title: other ? "no files for this side here: it probably runs on another machine" : has ? "" : "no files for this side in the run folder", onclick: () => setRole(r) }, name, other ? " (other machine)" : has ? "" : " (no files)"));
    }
  }

  function setRole(r) {
    state.role = r;
    state.roleChosen = true;
    if (state.mode === "demo") {
      state.demo.step = 0;
      load();
    } else render();
  }

  function renderDemoBar() {
    const bar = $("demo-bar");
    if (state.mode !== "demo" || !state.payload || !state.payload.demo) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const d = state.payload.demo;
    const inner = clear(bar);
    const scenarioSel = el("select", { id: "d-scenario", "aria-label": "Scenario", onchange: (e) => {
      state.demo.scenario = e.target.value;
      state.demo.step = 0;
      load();
    } });
    for (const s of d.scenarios) scenarioSel.appendChild(el("option", { value: s.id, selected: s.id === d.scenario ? true : null }, s.title));
    const stepSel = el("select", { id: "d-step", "aria-label": "Step", onchange: (e) => {
      state.demo.step = Number(e.target.value);
      load();
    } });
    d.steps.forEach((s, i) => stepSel.appendChild(el("option", { value: String(i), selected: i === d.step ? true : null }, `${i + 1}. ${s.label}, ${s.phase}`)));
    const go = (delta) => {
      const n = Math.min(d.steps.length - 1, Math.max(0, d.step + delta));
      state.demo.step = n;
      load();
    };
    const flags = el("fieldset", {}, el("legend", { class: "sr-only", text: "Pretend that…" }));
    const FLAG_LABEL = { stale: "the tick is old", single: "one node per chain", lag: "a node lags", anomaly: "the engine reports an ANOMALY", held: "the step is already held", withheld: "a read-only tick (params withheld)", reorg: "a reorg event" };
    for (const f of d.available_flags) {
      flags.appendChild(el("label", {}, el("input", { type: "checkbox", checked: d.flags.includes(f) ? true : null, onchange: (e) => {
        const set = new Set(state.demo.flags);
        if (e.target.checked) set.add(f);
        else set.delete(f);
        state.demo.flags = [...set];
        load();
      } }), FLAG_LABEL[f] || f));
    }
    const scen = d.scenarios.find((s) => s.id === d.scenario);
    inner.appendChild(
      el("div", { class: "inner" }, el("div", { class: "row" }, el("span", { class: "banner", text: "Demo: synthetic fixtures, not your swap." }), scenarioSel, stepSel, el("button", { type: "button", class: "btn sm", disabled: d.step === 0 ? true : null, onclick: () => go(-1) }, "← Back"), el("button", { type: "button", class: "btn sm", disabled: d.step >= d.steps.length - 1 ? true : null, onclick: () => go(1) }, "Next step →"), state.health && state.health.operator && state.health.operator.run_dirs.length ? el("button", { type: "button", class: "btn sm", onclick: () => setMode("run") }, "Leave the demo") : null), el("div", { class: "dim", text: scen ? scen.description : "" }), flags)
    );
  }

  function setMode(m) {
    state.mode = m;
    state.payload = null;
    state.roleChosen = false;
    state.runResult = null;
    load();
  }

  function renderEmpty() {
    const p = state.payload;
    state.alarmsSig = "";
    if (state.program) {
      for (const id of ["swap-head", "next-action", "timeline", "picture", "explain", "deadlines", "abort", "receipts", "history"]) clear($(id));
      clear($("alarms"));
      addBanners($("alarms"));
      if (window.NoidActions) window.NoidActions.renderPanel(null);
      if (isOpeningSwapGrace()) {
        scheduleOpeningGraceExpiry();
        $("swap-head").appendChild(el("div", { class: "empty" }, el("h2", { text: "Setting up swap…" }), el("p", { class: "plain", text: "Preparing swap keys and reading the chains…" })));
        return;
      }
      $("swap-head").appendChild(el("div", { class: "empty" }, el("h2", { text: "This swap cannot be shown" }), el("p", { class: "plain", text: state.error ? `The program did not give it: ${state.error}` : "The swap's folder cannot be read." }), el("button", { type: "button", class: "btn", onclick: () => goScreen("list") }, "Back to your swaps")));
      return;
    }
    for (const id of ["swap-head", "next-action", "timeline", "picture", "explain", "deadlines", "abort", "receipts", "history"]) clear($(id));
    clear($("alarms"));
    addBanners($("alarms"));
    const lockPending = p && p.actions && p.actions.lock && p.actions.lock.folder_missing;
    const msg = state.error ? `The server did not answer: ${state.error}` : lockPending ? "The run folder does not exist yet: run \"1. Install helpers\" (in the Run controls below). Nothing else can run until it exists." : p && p.readable === false ? "The run folder cannot be read." : "";
    if (window.NoidActions) window.NoidActions.renderPanel(p);
    $("swap-head").appendChild(el("div", { class: "empty" }, el("h2", { text: "No run folder to show" }), el("p", { class: "plain", text: msg || "Start the server with --run FOLDER (the folder scripts/live writes: last-tick-alice.json, loop-alice.txt, alice.bundle.json …)." }), (p && p.errors ? p.errors : []).map((e) => el("p", { class: "attn", text: e })), el("button", { type: "button", class: "btn", onclick: () => setMode("demo") }, "Open the demo")));
  }

  // ------------------------------------------------------------ the start screen (actions mode, before any swap exists)
  /** Which first screen applies, from the payload only (actions.js decides): "start" while the console drives Alice and nothing of her swap exists yet, "join" for Bob in the
   *  same state, else null. */
  function startKind() {
    if (state.program) return null; // program mode has its own first screen (renderProgramStartScreen)
    if (!(state.mode === "run" && !state.error && state.payload && window.NoidActions)) return null;
    const A = window.NoidActions;
    if (A.start && A.start.noSwapStarted(state.payload, state.role)) return "start";
    if (A.join && A.join.noJoinStarted(state.payload, state.role)) return "join";
    return null;
  }

  function renderStartScreen(kind) {
    state.view = null;
    state.alarmsSig = "";
    for (const id of ["swap-head", "timeline", "picture", "explain", "deadlines", "abort", "receipts", "history"]) clear($(id));
    // Before a bundle exists the screen IS the "no tick yet" state, so that alarm is not repeated; once a bundle exists the engine should be ticking, and the alarms stay (the banners are among them)
    if (state.payload.bundle_file) renderAlarms(buildViewP());
    else addBanners(clear($("alarms")));
    if (kind === "join") window.NoidActions.renderJoin(state.payload);
    else window.NoidActions.renderStart(state.payload);
    window.NoidActions.renderPanel(state.payload, { folded: true });
    pageTitle(kind === "join" ? "Join a swap, No1d Swap" : "Start a swap, No1d Swap");
  }

  // What this page shows and never shows: in program mode it is the foot of the list and the forms, and inside the "Details" fold on a swap's page.
  const PROGRAM_BACKUP = "Save a backup of this swap and keep your recovery code: together they bring the swap back on another computer. The backup file alone is not enough.";
  const PROGRAM_NOTE = "This page shows what the program reads from your swaps and from the chains. It never shows a secret, a key, a passphrase or a recovery code: those appear only in the program's own windows. Everything that moves coins is previewed first and needs your confirmation, and every action is written to the swap's log.";

  // ------------------------------------------------------------ program mode: screens
  function renderProgramStartScreen() {
    state.view = null;
    state.alarmsSig = "";
    for (const id of ["swap-head", "timeline", "picture", "explain", "deadlines", "abort", "receipts", "history"]) clear($(id));
    addBanners(clear($("alarms")));
    window.NoidActions.program.renderStart(state.payload, state.role, state.cardClaims);
    window.NoidActions.renderPanel(state.payload, { folded: true });
    pageTitle("Your swap, No1d Swap");
  }

  const phaseLabel = (role, id) => {
    const i = P && P.phaseInfo ? P.phaseInfo(role, id) : null;
    return i && i.label ? i.label : String(id);
  };

  /** What the bar's menu and the list's buttons ask for. */
  /** The page's own title, unless a screen is open over the page (Offers, Provide Liquidity, Solana, Bitcoin): that screen names the tab, and gives the page's title back when it closes. */
  function overPanelOpen() {
    for (const id of ["ob-root", "lp-root", "sol-root", "btc-root"]) {
      const n = $(id);
      if (n && !n.hidden) return true;
    }
    return false;
  }
  function pageTitle(t) {
    if (overPanelOpen()) return;
    document.title = t;
  }

  function progHandlers() {
    return {
      go: goScreen,
      refresh: () => {
        const jobs = [Promise.resolve(load(true))];
        const obRoot = $("ob-root");
        if (obRoot && !obRoot.hidden && orderbookPanel && typeof orderbookPanel.refresh === "function") {
          jobs.push(Promise.resolve(orderbookPanel.refresh()));
        }
        const lpRoot = $("lp-root");
        if (lpRoot && !lpRoot.hidden && liquidityPanel && typeof liquidityPanel.refresh === "function") {
          jobs.push(Promise.resolve(liquidityPanel.refresh()));
        }
        return Promise.all(jobs);
      },
      open: (what) => askProgram(what),
      openSwap,
      openBoard: openSwap,
      board: makeBoardSlot,
      openProgram: askProgram,
      chimeMuted: isChimeMuted,
      toggleChime,
    };
  }

  async function askProgram(what) {
    if (programBusy) return;
    programBusy = true;
    try {
      const r = await window.NoidProgram.openProgram(what);
      state.pgMsg = r.ok ? null : { kind: "danger", text: `The program did not open that: ${r.error}` };
      state.lastSig = null;
      render({ immediate: true });
    } finally {
      programBusy = false;
    }
  }

  async function makeBoardSlot(role) {
    if (boardSlotBusy) return;
    boardSlotBusy = true;
    try {
      const r = await window.NoidProgram.makeSlot(role);
      if (r.ok) {
        await load(true);
        await openSwap(r.swap, { creating: true });
      } else {
        state.pgMsg = { kind: "danger", text: `The board swap was not made: ${r.error}` };
        state.lastSig = null;
        render({ immediate: true });
      }
    } finally {
      boardSlotBusy = false;
    }
  }

  function leaveSwap() {
    state.swap = null;
    state.payload = null;
    state.view = null;
    state.error = null;
    state.errorStatus = null;
    state.unknownRole = false;
    state.runResult = null;
    state.alarmsSig = "";
    state.openingSwapId = null;
    state.openingSwapSince = 0;
    clearOpeningGraceTimer();
    state.pollFailures = 0;
    state.pollFailedSince = 0;
    // leaving a swap forgets its approval form (the typed amount and the ticks); a redraw of the same swap keeps it
    if (window.NoidActions && window.NoidActions.clearStart) window.NoidActions.clearStart({ leaving: true });
    if (window.NoidBoard && window.NoidBoard.reset) window.NoidBoard.reset();
  }

  /** Ends the practice swap (the server forgets it) and clears the page's side of it. Never throws: the practice is memory only. */
  async function leavePractice() {
    const id = state.practice && state.practice.session ? state.practice.session.id : null;
    state.practice = null;
    if (window.NoidPractice) {
      window.NoidPractice.reset();
      if (id) {
        try {
          await window.NoidPractice.end(id);
        } catch {
          /* the server drops it when the program closes */
        }
      }
    }
  }

  /** The practice screens' own handlers: leaving ends the practice; "another scenario" ends it and shows the chooser. */
  function practiceHandlers() {
    const heading = () => {
      const h = $("pg-root") ? $("pg-root").querySelector("h1") : null;
      if (h && h.focus) {
        h.setAttribute("tabindex", "-1");
        focusNoScroll(h);
      }
    };
    return {
      leave: async () => {
        await goScreen("list");
      },
      start: async (scenario, role, asset) => {
        // a practice is not offered while a real swap needs the person: the real swap comes first, and the practice never touches it
        if (realNeeds().length) {
          await window.NoidPractice.say(PRACTICE_REFUSED);
          return { ok: false, status: 409, json: { error: PRACTICE_REFUSED } };
        }
        const r = await window.NoidPractice.start(scenario, role, asset);
        if (r.ok) heading();
        return r;
      },
      chooser: async () => {
        await leavePractice();
        await load(true);
        heading();
      },
      // after the practice: the two ways into a real swap. They only open screens; the practice ends as it does on any way out.
      newSwap: async () => {
        await goScreen("new");
        heading();
      },
      offers: async () => {
        await goScreen("list");
        const t = $("orderbook-toggle");
        if (t) t.click();
      },
    };
  }

  /** The practice's view model for its ticket and picture: the same builder a real swap uses, on the synthetic run the server made (a demo run, so nothing in it is taken for a reading). */
  function practiceView(d) {
    const p = d.payload || {};
    const r = (p.roles && p.roles[d.role]) || {};
    const v = V.buildView({ role: d.role, now: nowS(), tick: r.tick || null, tick_mtime: r.tick_mtime || null, tick_error: null, err_text: null, loop: r.loop || null, terms: p.terms || null, helpers: [], verify: p.verify || null, commands: p.commands || {}, demo: true, program: true });
    return window.NoidProgramWords ? window.NoidProgramWords.programWords(v) : v;
  }

  /** Runs a navigation's `beforeShow` (program.js closePanels, the Offers screen's close) once the next screen is ready, right before it is drawn. True when it closed a screen. */
  function runBeforeShow(opts) {
    if (!opts || typeof opts.beforeShow !== "function") return false;
    try {
      return opts.beforeShow() === true;
    } catch {
      return false;
    }
  }

  async function openSwap(id, opts) {
    const myNav = ++navSeq;
    if (state.screen === "practice") {
      await leavePractice();
      if (myNav !== navSeq) return false;
    }
    state.pgForm = null;
    state.pgMsg = null;
    leaveSwap();
    state.swap = id;
    state.screen = "swap";
    if (opts && opts.creating) {
      state.openingSwapId = id;
      state.openingSwapSince = Date.now();
    }
    // an open screen over the page (Offers, Provide Liquidity, Solana, Bitcoin) stays until the swap is read, then closes as the swap is drawn: no flash of the old page
    await loadProgram(true, { myNav, beforeShow: opts && typeof opts.beforeShow === "function" ? () => runBeforeShow(opts) : null });
    if (myNav !== navSeq) return false;
    runBeforeShow(opts);
    // focus goes to the swap's title in the breadcrumb (as New swap and Settings put it on their heading), so that a keyboard user starts at the top of this swap, not on the page
    const t = $("pg-swapbar") ? $("pg-swapbar").querySelector(".pg-label") : null;
    if (t && t.focus) {
      t.setAttribute("tabindex", "-1");
      focusNoScroll(t);
    }
    return true;
  }

  /**
   * Opens a screen of the page. `opts.beforeShow` (program.js closePanels, the Offers screen's close) runs once the screen's own reads are done, right before it is
   * drawn, so an open screen over the page never gives way to the old page first. Focus goes to the heading and the page to its top only on a real change of
   * screen (another screen, a screen over the page closed, or `opts.transition`), never on the list's own chain filter. True when it drew, false when a newer
   * navigation took over.
   */
  async function goScreen(screen, opts) {
    const myNav = ++navSeq;
    const fromScreen = state.screen;
    state.pgMsg = null;
    state.pgForm = null;
    leaveSwap();
    // leaving the practice ends it (a practice swap is never kept); entering it starts at the chooser
    if (state.screen === "practice" && screen !== "practice") {
      await leavePractice();
      if (myNav !== navSeq) return false;
    }
    const PG = window.NoidProgram;
    if (screen === "new") {
      const ns = (state.program && state.program.new_swap_allowed) || { ok: false };
      if (ns.ok) {
        const st = await PG.loadSettings(); // only to fill the form: a failure leaves the fields empty
        if (myNav !== navSeq) return false;
        const fromOffer = !!(opts && opts.offer === true);
        const initialProfile = opts && typeof opts.profile === "string" ? opts.profile : null;
        state.pgForm = PG.newSwapForm(state.program, st.ok ? st.settings : null, {
          offer: fromOffer,
          initialProfile,
          created: async (id, fields) => {
            const offerEligible = !fields || (fields.role === "bob" && fields.profile !== "rehearsal");
            if (fromOffer && offerEligible && typeof PG.markOfferFirst === "function") PG.markOfferFirst(id);
            await load(true);
            await openSwap(id, { creating: true });
          },
          cancel: () => goScreen("list"),
        });
        state.screen = "new";
      } else state.screen = "list";
    } else if (screen === "practice" && window.NoidPractice) {
      window.NoidPractice.reset();
      state.practice = null;
      try {
        const pr = await getJson("/api/practice");
        if (myNav !== navSeq) return false;
        state.practice = pr;
        state.screen = "practice";
      } catch (e) {
        if (myNav !== navSeq) return false;
        state.pgMsg = { kind: "danger", text: "The practice could not be opened: " + (e.message || e) };
        state.screen = "list";
      }
    } else if (screen === "restore" && PG.restoreForm) {
      state.pgForm = PG.restoreForm(state.program, {
        restored: async (id) => {
          await load(true);
          await openSwap(id, { creating: true });
        },
        cancel: () => goScreen("list"),
      });
      state.screen = "restore";
    } else if (screen === "settings") {
      const st = await PG.loadSettings();
      if (myNav !== navSeq) return false;
      if (st.ok) {
        state.pgForm = PG.settingsForm(st.settings, { saved: async () => load(true), cancel: () => goScreen("list") });
        state.screen = "settings";
      } else {
        state.pgMsg = { kind: "danger", text: `The settings could not be read: ${st.error}` };
        state.screen = "list";
      }
    } else state.screen = "list";
    if (myNav !== navSeq) return false;
    const closedPanel = runBeforeShow(opts);
    const changed = closedPanel || fromScreen !== state.screen || !!(opts && opts.transition === true);
    state.lastSig = null;
    render({ immediate: true });
    if (changed) {
      if (typeof window !== "undefined" && typeof window.scrollTo === "function") window.scrollTo(0, 0);
      const h = $("pg-root").querySelector("h1");
      if (h && h.focus) {
        h.setAttribute("tabindex", "-1");
        focusNoScroll(h);
      }
    }
    return true;
  }

  /** The real swaps that need the person now, from the program's own list (the answer `loadProgram` polls whatever screen is open). Never a practice: the practice is not in that list. */
  function realNeeds() {
    const ethList = state.program && Array.isArray(state.program.swaps) ? state.program.swaps.filter((s) => s && s.needs_you === true && typeof s.swap === "string") : [];
    const solList =
      state.program && Array.isArray(state.program.sol_swaps)
        ? state.program.sol_swaps
            .filter(solEntryNeedsYou)
            .map((s) => ({
              id: s.id,
              swap: `sol:${s.id}`,
              chain: "solana",
              label: typeof s.name === "string" && s.name ? s.name : `Solana ${typeof s.asset === "string" && s.asset ? s.asset.toUpperCase() : "SOL"} swap`,
              needs_you: true,
              active: true,
              created_at: Number(s.updated_at) || 0,
            }))
        : [];
    const list = ethList.concat(solList);
    return window.NoidProgram && window.NoidProgram.sortSwaps ? window.NoidProgram.sortSwaps(list) : list;
  }

  async function openRealNeed(item) {
    if (item && item.chain === "solana") {
      await goScreen("list");
      const solApi = typeof window !== "undefined" ? window.No1dSol || window.NoidSolPanel : null;
      if (solApi && typeof solApi.openSwap === "function") return solApi.openSwap(item.id);
      if (solApi && typeof solApi.open === "function") return solApi.open();
      return;
    }
    return openSwap(item.swap);
  }

  /** The words a practice start is refused with while a real swap needs the person. */
  const PRACTICE_REFUSED = "A real swap needs you now, so the practice is not offered. Open that swap first and do what it asks. The practice never touches it.";

  /** The alarm over the practice band: a real swap needs you, with the button that leaves the practice and opens that swap. null when none does. */
  function realNeedAlarm() {
    const list = realNeeds();
    if (!list.length) return null;
    const first = list[0];
    const one = list.length === 1;
    return el(
      "div",
      { class: "alarm needs pr-real", id: "pr-real-alarm", role: "alert" },
      icon("alert"),
      el("span", { class: "lv", text: "A real swap needs you" }),
      el(
        "span",
        { class: "tx" },
        one ? `${first.label || "A swap"} is waiting for you. This practice is not that swap: nothing you do here changes it.` : `${list.length} real swaps are waiting for you, the first of them ${first.label || "a swap"}. This practice is not those swaps: nothing you do here changes them.`,
        el("button", { type: "button", class: "btn sm primary", id: "pr-real-open", onclick: () => openRealNeed(first) }, "Leave the practice and open it")
      )
    );
  }

  function renderProgramBar() {
    const bar = $("pg-bar");
    if (!bar) return;
    const progSig = window.NoidProgram.signature(state.program);
    const sig = progSig + "|" + state.screen;
    if (sig === state.barSig) return;
    // only the screen changed (Settings, New swap, a swap, back to the list): the bar is brought along in place instead of being drawn again, so it never blinks
    // or drops the hover and focus of its buttons. The practice adds and removes its own band and alarm, so it is always drawn again.
    const prevSig = state.barSig;
    const prevScreen = prevSig ? prevSig.slice(progSig.length + 1) : null;
    const onlyScreen = !!(prevSig && state.program && prevSig.startsWith(progSig + "|") && prevScreen !== "practice" && state.screen !== "practice");
    if (onlyScreen && typeof window.NoidProgram.updateTopBar === "function" && window.NoidProgram.updateTopBar(bar, { screen: state.screen, program: state.program })) {
      state.barSig = sig;
      return;
    }
    state.barSig = sig;
    const old = bar.querySelector(".pg-menu");
    const wasOpen = !!(old && old.open);
    clear(bar);
    bar.hidden = !state.program;
    if (!state.program) return;
    // a real swap that needs the person is never hidden by the practice: its alarm is the first thing of the bar, above the practice band (the band says nothing real happens here; the alarm says it does elsewhere)
    if (state.screen === "practice") {
      const alarm = realNeedAlarm();
      if (alarm) bar.appendChild(alarm);
    }
    // the practice band is the first thing of the bar, so it sticks with it: it is on every practice screen and on no other
    if (state.screen === "practice" && window.NoidPractice) bar.appendChild(window.NoidPractice.band());
    bar.appendChild(window.NoidProgram.topBar(state.program, { screen: state.screen }, progHandlers()));
    const m = bar.querySelector(".pg-menu");
    if (m && wasOpen) m.open = true;
  }

  function renderSwapBar() {
    const bar = clear($("pg-swapbar"));
    const s = ((state.program && state.program.swaps) || []).find((x) => x && x.swap === state.swap) || null;
    const swapAsset = evmQuoteAsset(state.view, s);
    const isErc20 = swapAsset === "USDT" || swapAsset === "USDC";
    const prof = evmProfileOf(state.view, s);
    const netLabel = (prof && EVM_MAINNET_PROFILES.has(prof) && EVM_NET_LABEL[prof]) || "Ethereum mainnet";
    bar.hidden = false;
    const row = el("div", { class: "pg-swapbar-in" }, el("button", { type: "button", class: "pg-back", onclick: () => goScreen("list") }, icon("chevL"), "Your swaps"), s ? el("span", { class: "sep", "aria-hidden": "true", text: "/" }) : null, s ? el("strong", { class: "pg-label here", text: s.label || "A swap" }) : null, s && isErc20 ? el("span", { class: `tag pill-${swapAsset.toLowerCase()}`, text: `${swapAsset} ERC-20` }) : null, s && s.network === "mainnet" ? el("span", { class: "tag real", text: `${netLabel}: real ${swapAsset} and real NOID` }) : null);
    bar.appendChild(row);
    if (s && s.refused) bar.appendChild(el("div", {}, el("p", { class: "alarm danger", role: "alert" }, icon("alert"), el("span", { class: "lv", text: "Read only" }), el("span", { class: "tx", text: `This swap's folder is read only: ${s.refused}. Nothing can be run from here.` }))));
    const rb = pollReconnectBanner(true);
    if (rb) bar.appendChild(rb);
  }

  function renderProgramScreen() {
    const root = $("pg-root");
    if (state.pgForm && state.screen !== "list") {
      // a form is built once per visit and kept in place: a poll must not drop what is being typed
      if (!root.contains(state.pgForm.node)) {
        clear(root);
        root.appendChild(state.pgForm.node);
      }
      const errBanner = state.error ? el("p", { class: "attn", role: "alert", text: `The last read failed: ${state.error}` }) : null;
      const rb = !errBanner ? pollReconnectBanner(false) : null;
      const notice = errBanner || rb;
      let slot = root.querySelector(".pg-form-poll-slot");
      if (notice) {
        if (!slot) {
          slot = el("div", { class: "pg-form-poll-slot" });
          if (typeof root.insertBefore === "function") root.insertBefore(slot, state.pgForm.node);
          else root.appendChild(slot);
        }
        clear(slot);
        slot.appendChild(notice);
      } else if (slot) {
        if (typeof slot.remove === "function") slot.remove();
        else clear(slot);
      }
      pageTitle(state.screen === "new" ? "New swap, No1d Swap" : state.screen === "restore" ? "Restore a swap, No1d Swap" : "Settings, No1d Swap");
      return;
    }
    clear(root);
    if (state.pgMsg) root.appendChild(el("p", { class: state.pgMsg.kind === "danger" ? "attn" : "plain", role: "alert", text: state.pgMsg.text }));
    if (!state.program) {
      // before the first answer the list is drawn in the shape of what is coming; after a failure it says so
      if (!state.error && window.NoidProgram.loadingList) root.appendChild(window.NoidProgram.loadingList());
      else root.appendChild(el("p", { class: "attn", role: "alert", text: `The program did not answer: ${state.error || "no answer"}` }));
      return;
    }
    if (state.error) root.appendChild(el("p", { class: "attn", role: "alert", text: `The last read failed: ${state.error}` }));
    else {
      const rb = pollReconnectBanner(false);
      if (rb) root.appendChild(rb);
    }
    root.appendChild(window.NoidProgram.swapList(state.program, progHandlers()));
    pageTitle("Your swaps · No1d Swap");
  }

  /** The practice swap's screen (practice.js): the chooser, or the card with its ticket, the explanation and the end. Drawn into the list's own root; the real swap page is hidden. */
  function renderPractice() {
    const root = clear($("pg-root"));
    const PR = window.NoidPractice;
    if (!PR) {
      root.appendChild(el("p", { class: "attn", role: "alert", text: "The practice is not available in this page." }));
      return;
    }
    if (state.error) {
      root.appendChild(
        el("p", {
          class: "attn",
          role: "alert",
          text: state.practice ? `The last read failed: ${state.error}` : `The practice could not be read: ${state.error}`,
        }),
      );
    } else {
      const rb = pollReconnectBanner(false);
      if (rb) root.appendChild(rb);
    }
    const r = PR.screen(state.practice, practiceHandlers());
    root.appendChild(r.node);
    pageTitle(r.title);
    if (r.picture) {
      let ok = false;
      try {
        r.picture.slot.hidden = false;
        ok = drawPicture(r.picture.slot, r.picture.view, { main: true, act: false, headId: PR.PIC_HEAD });
        if (ok) r.picture.slot.appendChild(el("p", { class: "plain dim pr-illustrative", text: PR.ILLUSTRATIVE }));
      } catch {
        ok = false; // the picture is a view: without it the card still stands
      }
      if (!ok) {
        clear(r.picture.slot);
        r.picture.slot.hidden = true;
      }
    }
  }

  function renderProgram() {
    renderProgramBar();
    const swapScreen = state.screen === "swap";
    const practiceScreen = state.screen === "practice";
    document.body.classList.toggle("on-practice", practiceScreen);
    const skipLink = document.getElementById("skip-link");
    if (skipLink) skipLink.setAttribute("href", practiceScreen ? "#pr-card" : "#pg-card");
    $("pg-root").hidden = swapScreen;
    // a swap's page has its own way back and keeps the page-wide note in its Details fold: the footer is for the list and the forms
    document.body.classList.toggle("on-swap", swapScreen);
    $("pg-swapbar").hidden = !swapScreen;
    $("swap-head").hidden = !swapScreen;
    $("files").hidden = true;
    const pgd = $("pg-details");
    if (pgd) pgd.hidden = !swapScreen;
    if (!swapScreen) {
      $("pg-card").hidden = true;
      fillTicket(null);
      fillPicture(null);
      state.cardWas = false;
      $("op-view").hidden = true;
      $("bd-root").hidden = true;
      $("board-line").hidden = true;
      state.view = null;
      if (practiceScreen) renderPractice();
      else renderProgramScreen();
      return;
    }
    $("op-view").hidden = false;
    renderSwapBar();
    renderBoardLine();
    const boardShown = renderBoardScreens();
    // the card of the stage first (it says which boxes it draws), then today's page, which goes into the "Details" fold
    let plan = stagePlan();
    // the card is drawn first: a box is claimed (left out of Details) only when the card really has it. If drawing throws, nothing is claimed and Details draws every box.
    let node = null;
    if (plan && plan.drawn && window.NoidStage) {
      try {
        node = window.NoidStage.draw(plan, state.payload);
      } catch {
        node = el("p", { class: "attn", role: "alert", text: "The card of this swap could not be drawn. Details is open below." });
        plan = { ...plan, claims: {}, forceOpen: true, lookSig: "draw-failed" };
      }
    }
    state.cardClaims = plan && plan.drawn ? plan.claims : null;
    state.cardShows = !!(plan && plan.drawn && node && window.NoidStage && state.payload && state.payload.actions && plan.lookSig !== "draw-failed" && plan.lookSig !== "plan-failed");
    renderOperatorPage();
    renderStageCard(plan, node);
    if (boardShown && window.NoidBoard.title) pageTitle(window.NoidBoard.title());
  }

  // ------------------------------------------------------------ program mode: the stage card and the "Details" fold
  /** The plan of the stage card (stagecard.js) for the swap on show; null when the script did not load (today's page then shows as it is). */
  function stagePlan() {
    const S = window.NoidStage;
    if (!S) return null;
    if (isOpeningSwapGrace()) {
      scheduleOpeningGraceExpiry();
      return {
        drawn: true,
        kind: "setup",
        forceOpen: false,
        headline: "Setting up swap…",
        status: "Preparing swap keys and reading the chains…",
        reasons: [],
        stage: 0,
        action: { kind: "none" },
        safety: { loud: [], alarms: [], held: null, heldIntent: null, job: null, autopilot: false },
        claims: {},
        lookSig: "",
        view: null,
        role: state.role,
        foot: null,
        clock: null,
        tone: null,
        picture: null,
        done: null,
        recordClose: false,
      };
    }
    let view = null;
    const p = state.payload;
    if (p && !state.error && p.readable !== false && state.role) {
      try {
        view = buildViewP();
      } catch {
        view = null;
      }
    }
    try {
      return S.plan({ payload: state.error ? null : p, role: state.role, view, error: state.error, now: nowS() });
    } catch (e) {
      // a card that cannot be planned must not hide the page: say so and open Details
      return { drawn: true, kind: "look", forceOpen: true, headline: "Something needs a look", status: "The program could not work out this swap's step. Details is open below.", reasons: [String((e && e.message) || e)], stage: -1, action: { kind: "none" }, safety: { loud: [], alarms: [], held: null, heldIntent: null, job: null, autopilot: false }, claims: {}, lookSig: "plan-failed", view: null, role: state.role };
    }
  }

  /** Syncs the clock-driven sections inside the Details fold on demand (used when #pg-details opens and on 1Hz ticks while open). */
  function syncDetailsClock(view) {
    if (!view) return;
    renderCapsules(view);
    renderAlarms(view);
    renderDeadlines(view);
    const cb = $("next-action").querySelector(".due-clock");
    if (cb) {
      const cm = clockMode(view);
      if (cm) fillClock(cb, view.clock, cm === "calm");
      else cb.remove();
    }
    renderPicture(view);
  }

  /** Today's swap page (its header and its sections) goes into one closed "Details" fold under the card, once; it is open and without a summary when there is no card. */
  function ensureDetails() {
    // the fold is in index.html (hidden, empty: the terminal console never shows it); the swap page's header and sections are moved into it once
    const d = $("pg-details");
    const body = $("pg-details-body");
    if (!state.detailsFilled) {
      // the advice about the run folder is not a safety box: it opens the technical page, above the swap's header
      body.appendChild(el("p", { class: "margin-line dim backup-note", text: PROGRAM_BACKUP }));
      body.appendChild($("swap-head"));
      body.appendChild($("op-view"));
      body.appendChild(el("p", { class: "foot-note", text: PROGRAM_NOTE }));
      if (d && typeof d.addEventListener === "function") {
        d.addEventListener("toggle", () => {
          if (d.open && state.view) syncDetailsClock(state.view);
        });
      }
      state.detailsFilled = true;
    }
    return d;
  }

  /** The ticket beside the card (stagecard.js drawTicket): its elements, or nothing, in which case it is hidden. */
  function fillTicket(nodes) {
    const tk = $("pg-ticket");
    if (!tk) return;
    clear(tk);
    for (const n of nodes || []) tk.appendChild(n);
    tk.hidden = !(nodes && nodes.length);
  }

  /**
   * "The two locks, from now" on the main view (drawPicture, main): drawn when the card says so (plan.picture), from the same view model picture as the one under Details, and
   * redrawn every second with it. The section is unhidden first so that the drawing can measure its box.
   */
  function fillPicture(plan) {
    const root = $("pg-picture");
    if (!root) return;
    state.mainPicture = plan && plan.drawn && plan.picture && plan.view ? { act: !!plan.picture.act } : null;
    if (!state.mainPicture) {
      clear(root);
      root.hidden = true;
      return;
    }
    root.hidden = false;
    let ok = false;
    try {
      ok = drawPicture(root, plan.view, { main: true, act: state.mainPicture.act });
    } catch {
      ok = false; // the picture is a view: if it cannot be drawn the card still stands, and Details has the same picture
    }
    if (!ok) {
      clear(root);
      root.hidden = true;
      state.mainPicture = null;
    }
  }

  function detailsKeyOf(d) {
    const id = d.getAttribute ? d.getAttribute("id") : d.id;
    if (id) return "#" + id;
    const sum = d.querySelector ? d.querySelector("summary") : null;
    return `${d.className || ""}|${sum ? sum.textContent.trim() : ""}`;
  }

  function renderStageCard(plan, node) {
    const card = $("pg-card");
    const det = ensureDetails();
    const sum = $("pg-details-sum");
    const drawn = !!(plan && plan.drawn && window.NoidStage);
    const openFolds = new Set();
    if (state.cardWas && drawn && card.querySelectorAll) {
      for (const d of card.querySelectorAll("details")) if (d.open) openFolds.add(detailsKeyOf(d));
    }
    clear(card);
    card.hidden = !drawn;
    if (!drawn) {
      // no card for this swap (a production run, a board run, no actions): today's page as it was, with no fold
      fillTicket(null);
      fillPicture(null);
      det.open = true;
      det.classList.add("flat");
      if (sum) sum.hidden = true;
      state.cardWas = false;
      state.cardLook = "";
      return;
    }
    det.classList.remove("flat");
    if (sum) sum.hidden = false;
    if (!state.cardWas) {
      det.open = false;
      state.cardLook = "";
    }
    state.cardWas = true;
    if (node) card.appendChild(node);
    if (openFolds.size && card.querySelectorAll) {
      for (const d of card.querySelectorAll("details")) if (openFolds.has(detailsKeyOf(d))) d.open = true;
    }
    let tkNodes = null;
    try {
      tkNodes = window.NoidStage.drawTicket ? window.NoidStage.drawTicket(plan, state.payload) : null;
    } catch {
      tkNodes = null; // the ticket is a view: if it cannot be drawn the card still stands
    }
    fillTicket(tkNodes);
    fillPicture(plan);
    // a card that says "needs a look" (or that a step failed) opens Details when its reasons change, and leaves it as the person set it otherwise
    const sig = plan.forceOpen ? plan.lookSig || "open" : "";
    if (sig && sig !== state.cardLook) det.open = true;
    state.cardLook = sig;
  }

  // ------------------------------------------------------------ main render
  // The offer board's one status line (piece 3): the words below are fixed here for the codes the payload's `board` object carries; nothing from a message is shown.
  const BOARD_WAIT = { take: "waiting for someone to take the offer", accept: "waiting for the maker to answer the take", bob_addresses: "waiting for Bob's signed addresses", bob_wallet: "making Bob's own wallet", alice_wallet: "making Alice's own wallets", signature: "signing", bundle: "waiting for Alice's bundle", prepare: "Alice is preparing the swap", bob_check: "waiting for Bob's signed check answer", tip: "reading the tip of the Parano1d node", join: "Bob's tool is checking the bundle against his terms", deposit_and_approval: "waiting for Bob's deposit and his approval", engine: "the engine and the chains carry the swap" };
  const BOARD_STOP = { declined: "the maker declined", cancelled_here: "cancelled here", cancelled_by_peer: "the other side cancelled", time_limit: "a time limit passed", bad_signature: "a signature was not valid", refused: "the bundle was refused", h_create_range: "the bundle's h_create is out of range", bad_bundle: "the bundle was not usable", digest_mismatch: "the digests did not match", helper_failed: "a helper step failed", bad_addresses: "the addresses were not acceptable", bad_message: "a message broke the rules", other: "stopped" };
  function renderBoardLine() {
    const node = $("board-line");
    if (!node) return;
    const b = state.payload && state.payload.board;
    if (!b || !b.enabled) {
      node.hidden = true;
      return;
    }
    node.hidden = false;
    let text;
    if (b.stopped) text = `Offer board: stopped (${BOARD_STOP[b.stopped] || "stopped"}); ${b.nothing_funded === true ? "nothing was funded" : "the chains decide: refunds and recovery run as usual"}.`;
    else if (b.finished) text = "Offer board: this swap is over.";
    else if (b.state === "no_offer") text = `Offer board: no offer yet (${b.shown_offers || 0} on the board).`;
    else text = `Offer board: ${BOARD_WAIT[b.waiting_for] || "working"}.`;
    if (b.error) text += " The board hit an error and went on: see the audit log.";
    node.textContent = text;
  }

  /** The offer board's screens (piece 3, board.js): drawn when the console runs with --board, above the operator page, which stays reachable as "Details". Never throws into render(). */
  function renderBoardScreens() {
    if (!window.NoidBoard) return false;
    try {
      const p = state.payload;
      const usable = state.mode === "run" && p && !state.error && p.board && p.board.enabled === true;
      let view = null;
      if (usable) {
        try {
          view = buildViewP();
        } catch {
          view = null;
        }
      }
      return window.NoidBoard.render(usable ? p : null, view);
    } catch (e) {
      const root = $("bd-root");
      if (root) {
        clear(root);
        root.appendChild(el("p", { class: "attn", role: "alert", text: "The board's screens could not be drawn. Open Details for the tool's own view." }));
        root.hidden = false;
      }
      const opv = $("op-view");
      if (opv) opv.hidden = false;
      return false;
    }
  }

  function render(opts) {
    if (!(opts && opts.immediate) && pointerActive) {
      pendingRender = true;
      return;
    }
    pendingRender = false;
    const sameScreen = state.lastRenderedScreen === state.screen && state.lastRenderedSwap === state.swap;
    const savedScrollY = sameScreen && typeof window !== "undefined" && typeof window.scrollY === "number" ? window.scrollY : null;
    if (state.program) {
      renderProgram();
    } else {
      renderBoardLine();
      const boardShown = renderBoardScreens();
      renderOperatorPage();
      // the board's screen names the tab; the operator page's own title would otherwise win
      if (boardShown && window.NoidBoard.title) pageTitle(window.NoidBoard.title());
    }
    state.lastRenderedScreen = state.screen;
    state.lastRenderedSwap = state.swap;
    if (savedScrollY !== null && typeof window.scrollTo === "function" && window.scrollY !== savedScrollY) {
      window.scrollTo(0, savedScrollY);
    }
  }

  function renderOperatorPage() {
    if (!state.program) {
      renderStrip();
      renderDemoBar();
      renderFiles();
    }
    if (state.program && state.payload && !state.error && window.NoidActions && window.NoidActions.program.startKind(state.payload, state.role)) {
      renderProgramStartScreen();
      return;
    }
    const kind = startKind();
    if (kind) {
      renderStartScreen(kind);
      return;
    }
    if (window.NoidActions && window.NoidActions.clearStart) window.NoidActions.clearStart();
    if (!state.payload || state.error || (state.mode === "run" && state.payload.readable === false)) {
      renderEmpty();
      return;
    }
    const view = buildViewP();
    state.view = view;
    renderHead(view);
    renderAlarms(view);
    renderAction(view);
    renderTimeline(view);
    renderPicture(view);
    renderExplain(view);
    renderDeadlines(view);
    renderAbort(view);
    renderReceipts(view);
    renderHistory(view);
    if (window.NoidActions) window.NoidActions.renderPanel(state.payload);
    if (state.program) {
      // program mode: the swap's plain label (the swap bar's), never the engine's phase word
      const s = (state.program.swaps || []).find((x) => x && x.swap === state.swap) || null;
      pageTitle(`${(s && s.label) || "A swap"} · No1d Swap`);
    } else pageTitle(`${view.role === "alice" ? "Alice" : "Bob"}, ${view.phase ? view.phase.id : "no data"}, No1d Swap`);
  }

  /** Once a second: only the parts that show a clock, so focus and text selection elsewhere are left alone. */
  function clockTick() {
    if (state.program && state.screen === "practice") {
      // the practice's wait count; at zero the server ends the wait (the fast clock), so the page asks once in a while until it has
      if (window.NoidPractice && window.NoidPractice.tick(state.practice, (Date.now() - state.fetchedAt) / 1000) && Date.now() - state.practiceAskedAt > 1500) {
        state.practiceAskedAt = Date.now();
        load(true);
      }
      return;
    }
    if (!state.payload || state.error || !state.view || (state.mode === "run" && state.payload.readable === false)) return;
    const view = buildViewP();
    state.view = view;
    const det = state.program && state.screen === "swap" ? $("pg-details") : null;
    if (!det || det.open) syncDetailsClock(view);
    if (state.mainPicture) {
      const mp = $("pg-picture");
      let ok = false;
      try {
        mp.hidden = false;
        ok = drawPicture(mp, view, { main: true, act: state.mainPicture.act });
      } catch {
        ok = false;
      }
      if (!ok) {
        clear(mp);
        mp.hidden = true;
        state.mainPicture = null;
      }
    }
    if (window.NoidStage && window.NoidStage.tick) window.NoidStage.tick(view);
    if (window.NoidActions) window.NoidActions.tick();
    if (window.NoidBoard) window.NoidBoard.tick();
  }

  // ------------------------------------------------------------ boot
  async function boot() {
    // The runner token comes only from the URL fragment (never sent to the server), is kept in memory, and is removed from the address bar.
    const m = /(?:^|[#&])token=([0-9a-f]{16,})/.exec(location.hash || "");
    if (m) {
      state.token = m[1];
      history.replaceState(null, "", location.pathname + location.search);
    }
    const qs = new URLSearchParams(location.search);
    $("refresh").addEventListener("click", () => load(true));
    // Pointer-active render deferral & click-outside close for the top-bar menu
    if (typeof document.addEventListener === "function") {
      document.addEventListener("pointerdown", markPointer, true);
      document.addEventListener("mousedown", markPointer, true);
      document.addEventListener("pointerup", clearPointer, true);
      document.addEventListener("pointercancel", clearPointer, true);
      document.addEventListener("mouseup", clearPointer, true);
      document.addEventListener("click", (ev) => {
        const menu = document.querySelector(".pg-menu[open]");
        if (menu && ev && ev.target && typeof menu.contains === "function" && !menu.contains(ev.target)) {
          menu.removeAttribute("open");
        }
      });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("blur", clearPointer);
    }
    // Program mode is decided by the program's own answer: /api/program answers 200 with the list of swaps. Any other answer (the terminal console says 404) is the terminal console.
    try {
      const prog = await getJson("/api/program");
      if (prog && typeof prog === "object" && Array.isArray(prog.swaps)) {
        state.program = prog;
        window.NoidShowTestNetworks = prog.show_test_networks === true;
        observeProgramChime(state.program);
      }
    } catch {
      /* the terminal console: nothing changes */
    }
    if (state.program) {
      document.body.classList.add("program");
      window.NoidProgram.init({ el, chip, copyButton, addrWhole, state, phaseLabel, icon, coinGlyph, chainGlyph, toast, chimeMuted: isChimeMuted, toggleChime });
      // the card of one swap, one stage at a time (stagecard.js): its helpers are the page's own
      if (window.NoidStage) window.NoidStage.init({ el, chip, short, state, nowS, icon, coinGlyph, chainGlyph, copyButton, addrWhole, reload: load, leaveToList: async () => { await goScreen("list"); await load(true); } });
      // the practice swap's screens: no copy button and no address helper is handed over (nothing in the practice can be copied or paid)
      if (window.NoidPractice) window.NoidPractice.init({ el, chip, icon, coinGlyph, chainGlyph, state, reload: load, buildView: practiceView });
      const skip = document.getElementById("skip-link");
      if (skip) skip.setAttribute("href", "#pg-card");
    } else {
      // the terminal console's chain-polling page is another page: its link carries the key too. Only on the terminal console's own
      // http address: on the program's scheme the key never goes into the page (not even when /api/program failed at start)
      const cl = document.querySelector('a[href="/console"]');
      if (cl && state.token && location.protocol === "http:") cl.href = "/console#token=" + state.token;
      try {
        state.health = await getJson("/api/health");
      } catch (e) {
        state.error = e.message;
      }
    }
    const op = (state.health && state.health.operator) || {};
    state.mode = !state.program && (qs.has("demo") || op.start_in_demo) ? "demo" : "run";
    if (state.program) {
      // no demo and no role switch in program mode: every swap has its own role
    } else if (qs.get("scenario")) state.demo.scenario = qs.get("scenario");
    if (!state.program && qs.get("step")) state.demo.step = Number(qs.get("step")) || 0;
    if (!state.program && qs.get("flags")) state.demo.flags = qs.get("flags").split(",").filter(Boolean);
    if (!state.program && (qs.get("role") === "alice" || qs.get("role") === "bob")) {
      state.role = qs.get("role");
      state.roleChosen = true;
    }
    if (window.NoidBoard) window.NoidBoard.init({ el, nowS, clock, hm: (u) => (typeof u === "number" ? new Date(u * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "—"), fmtDur, state, reload: load, rerender: () => { state.lastSig = null; render({ immediate: true }); } });
    if (window.NoidOrderbookPanel) {
      const obRoot = $("ob-root");
      const obToggle = $("orderbook-toggle");
      if (obRoot && obToggle) {
        // "Take this offer" exists only in the program, where New swap does: the Offers screen closes, New swap opens, and the poster's invitation is read as a pasted code would be
        let obPanel = null;
        // the Offers screen closes only once the next screen is ready (goScreen / openSwap `beforeShow`), so the page under it never flashes in between
        const closeOb = () => {
          if (!obPanel || typeof obPanel.close !== "function") return false;
          const open = typeof obPanel.getState === "function" ? !!(obPanel.getState() || {}).open : !obRoot.hidden;
          if (!open) return false;
          obPanel.close();
          return true;
        };
        const takeOffer = async (code) => {
          if (!state.program || !window.NoidProgram) return { ok: false, error: "Copy the invitation and paste it into New swap." };
          const ns = state.program.new_swap_allowed || { ok: false };
          if (!ns.ok) return { ok: false, error: ns.why ? String(ns.why) : "A new swap cannot be made right now." };
          await goScreen("new", { beforeShow: closeOb });
          if (state.screen !== "new" || !state.pgForm || typeof state.pgForm.useInvitationCode !== "function") return { ok: false, error: "New swap did not open. Copy the invitation and paste it there." };
          const how = await state.pgForm.useInvitationCode(code);
          // a Solana or Bitcoin code opens that chain's own screen over the page: the page under it is the list, not an empty New swap
          if (how === "solana" || how === "bitcoin") await goScreen("list");
          return { ok: true };
        };
        // "Post an offer" is the home screen's button: New swap on the offer side, from which the swap's card posts the offer (with its invitation, so anyone can take it, and to the public board)
        const postOffer = async () => {
          if (!state.program || !window.NoidProgram) return { ok: false, error: "Use Post an offer on the Your swaps screen." };
          if (!state.token) return { ok: false, error: "This page lost its key (a reload drops it). Close this window and open the program again." };
          const ns = state.program.new_swap_allowed || { ok: false };
          if (!ns.ok) return { ok: false, error: ns.why ? String(ns.why) : "A new swap cannot be made right now." };
          await goScreen("new", { offer: true, beforeShow: closeOb });
          return { ok: true };
        };
        const openHandoverSwap = async (swapId, chainFamily) => {
          const id = typeof swapId === "string" ? swapId.trim() : "";
          if (!id) return { ok: false, error: "Swap ID is not available yet." };
          const family = String(chainFamily || "").toLowerCase();
          if (family === "sol" || family === "solana" || id.startsWith("sol:")) {
            await goScreen("list", { beforeShow: closeOb });
            const solApi = typeof window !== "undefined" ? window.No1dSol || window.NoidSolPanel : null;
            const cleanSolId = id.replace(/^sol:/, "");
            if (solApi && typeof solApi.openSwap === "function") {
              await solApi.openSwap(cleanSolId);
              return { ok: true };
            }
            if (solApi && typeof solApi.open === "function") {
              await solApi.open();
              return { ok: true };
            }
            return { ok: false, error: "Solana swap panel is not available." };
          }
          if (!state.program || !window.NoidProgram) {
            closeOb();
            return { ok: false, error: "Open this swap from Your swaps." };
          }
          await openSwap(id, { beforeShow: closeOb, creating: true });
          return { ok: true };
        };
        obPanel = window.NoidOrderbookPanel.init({ el, state, toast, root: obRoot, toggleBtn: obToggle, coinGlyph, chainGlyph, onTakeOffer: takeOffer, onPostOffer: postOffer, onOpenSwap: openHandoverSwap });
      }
    }
    const solPanel = window.NoidSolPanel || window.No1dSol;
    if (solPanel && typeof solPanel.init === "function") solPanel.init({ el, state, getToken: () => state.token, toast, reload: load, coinGlyph, chainGlyph });
    if (window.NoidBtcPanel) window.NoidBtcPanel.init({ el, state, getToken: () => state.token, toast, reload: load });
    if (window.NoidLiquidityPanel) window.NoidLiquidityPanel.init({ getToken: () => state.token, toast, copyButton });
    if (window.NoidActions) {
      window.NoidActions.init({ el, chip, copyButton, addrWhole, toast, short, clock, dayClock, nowS, state, icon, coinGlyph, chainGlyph, reload: load, rerender: () => { state.lastSig = null; render({ immediate: true }); } });
      const foot = $("foot-note");
      if (foot && state.program) foot.textContent = PROGRAM_NOTE;
      else if (foot && op.actions_enabled) foot.textContent = "Actions mode: this page can run the fixed helpers of scripts/live through WSL. Anything that sends to a chain needs a fresh dry run, the engine's tick naming that step and a typed confirmation, and every action is written to the audit log. It still never opens a *.swap.json, a key file or a passphrase, and never shows the secret or a transaction opening.";
    }
    // the stall recorder: a page task of 200 ms or more is reported as a "[stall] " console line, which the program writes to logs/stalls.log
    try {
      if (typeof PerformanceObserver === "function" && (PerformanceObserver.supportedEntryTypes || []).includes("longtask")) {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) if (e.duration >= 200) console.warn(`[stall] page task ${Math.round(e.duration)} ms on ${state.screen || "?"}${state.mode ? ` (${state.mode})` : ""}`);
        }).observe({ type: "longtask", buffered: false });
      }
    } catch {
      /* a diagnostic only */
    }
    await load();
    setInterval(() => {
      if (!document.hidden && state.mode === "run" && pollInFlight === 0) load();
    }, POLL_MS);
    setInterval(clockTick, 1000);
  }

  boot();
})();
