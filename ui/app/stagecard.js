/* noid-swap operator console, program mode: the card of one swap, one stage at a time (window.NoidStage).
   The card shows a progress line, ONE headline, ONE status line and at most one action. Everything else of the swap page (today's page, whole) is drawn as before into the
   closed "Details" fold below it. Folding is drawing only: this file decides nothing and adds one request only, in the dialog of "Record a close made elsewhere" (POST /api/record-close: the swap and a transaction id; the server and swap-cli decide); its boxes are the page's own builders
   (autopilotBlock, handoverBlock and checkLineBlock, depositCompact, spendBlock), so the statements, the typed amount, the dry run and the gates are the ones the server checks.
   The card never calls a stage calm on data it cannot place (an unknown phase, a stale reading, two nodes that disagree, a held step it cannot explain): it says "Something
   needs a look", gives the plain reason and opens Details. No inline styles or handlers (CSP). plan() is data only (no DOM), draw() builds the elements. */
(() => {
  "use strict";
  let H = null; // helpers handed over by operator.js
  // the person's choice in the backup's "Keep this file up to date" box, per swap, for this page: the card is redrawn about every 15 s and must not tick the box again (rehearsal F1, the 0.1.6 rule for ticks)
  const keepChoice = new Map();
  const A = () => window.NoidActions;
  const V = () => window.NoidView;
  const LF = () => (window.NoidLaunch ? window.NoidLaunch : null);
  const NT = () => (window.NoidNeedText ? window.NoidNeedText : null);
  let nodeET = null;
  if (typeof module === "object" && module.exports && typeof require === "function") {
    try {
      nodeET = require("./lib/errortranslate");
    } catch {
      nodeET = null;
    }
  }
  const ET = () => {
    if (typeof window !== "undefined" && window.NoidErrorTranslate) return window.NoidErrorTranslate;
    if (typeof globalThis !== "undefined" && globalThis.NoidErrorTranslate) return globalThis.NoidErrorTranslate;
    return nodeET;
  };

  const PROGRESS = ["Set up", "Check", "Approve", "Deposit", "Swap", "Done"];
  const STAGE_AT = { setup: 0, check: 1, approve: 2, deposit: 3, swap: 4, settled: 5, done: 5, refund: 5, abort: 5 };
  const MILESTONES = Object.freeze([
    Object.freeze({ num: 1, id: "setup", label: "Setup & Verify" }),
    Object.freeze({ num: 2, id: "fund", label: "Fund & Lock" }),
    Object.freeze({ num: 3, id: "finalize", label: "Finalize & Reveal" }),
    Object.freeze({ num: 4, id: "claim", label: "Claim & Sweep" }),
  ]);
  const finSeen = new Map(); // in-session finality observation baseline per swap+phase (display only)
  let lastFinCtx = null; // { swapId, role, payload, phase } for 1 Hz progress refresh in tick()

  // the phases of each role by what the card says of them
  const PHASES = {
    alice: { before: ["created"], flight: ["funding_submitted", "funded", "funding_final", "lock_seen", "lock_final", "reveal_submitted", "revealed"], refund: ["refund_submitted", "refund_included", "refunded"] },
    bob: { before: ["received", "funded", "funding_final"], flight: ["lock_submitted", "locked", "secret_seen", "claim_submitted", "claim_included"], refund: ["refund_submitted", "refund_mined", "refunded"] },
  };

  // The alarms of the view model that are a reason to say "needs a look": the ones that mean the page cannot trust what it shows. An alarm of level "danger" is always one. The
  // engine's own caution notes ("fail closed", "stale": a step that is not offered yet) and the warnings about a single node are in Details only.
  const LOOK_ATTN = /^(tick-stale|tick-err|stale-|second-|noid-disagree|noid-instance-disagree|eth-lag|eth-head-old|noid-head-old|file-behind-chain|event-)/;
  // Transient chain-read / second-node freshness alarms that should not override an already-completed swap with no leftover leg.
  const DONE_IGNORE_ATTN = /^(tick-stale|tick-err|stale-|second-|eth-lag|eth-head-old|noid-head-old)/;

  const CHAIN_BY_ID = Object.freeze({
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
  const PROFILE_CHAIN_NAME = Object.freeze({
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
  const trimFrac = (s) => (String(s).includes(".") ? String(s).replace(/0+$/, "").replace(/\.$/, "") : String(s));
  const isErc20Asset = (a) => a === "USDT" || a === "USDC";
  const isKnownQuote = (a) => a === "USDT" || a === "USDC" || a === "POL" || a === "BNB" || a === "SOL";
  const isBscCtx = (profile, chainId) => profile === "bsc" || profile === "bsc-testnet" || Number(chainId) === 56 || Number(chainId) === 97;
  const isPolygonCtx = (profile, chainId) => profile === "polygon" || profile === "polygon-amoy" || Number(chainId) === 137 || Number(chainId) === 80002;
  const issuerOf = (a, profile, chainId) => {
    if (a === "USDT" || a === "USDC") {
      if (isBscCtx(profile, chainId)) return "Binance-Peg";
      return a === "USDT" ? "Tether" : "Circle";
    }
    return null;
  };
  const coinClassOf = (tic) => {
    const u = String(tic || "").trim().toUpperCase();
    return u === "NOID" ? "noid" : u === "USDT" ? "usdt" : u === "USDC" ? "usdc" : u === "POL" ? "pol" : u === "BNB" ? "bnb" : u === "SOL" ? "sol" : "eth";
  };
  const chainIdOf = (payload, view) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.swapChainIdOf === "function") return Ac.launch.swapChainIdOf(payload, view);
    const cands = [view && view.header && view.header.eth && view.header.eth.chain_id, payload && payload.terms && payload.terms.eth && payload.terms.eth.chain_id];
    for (const c of cands) {
      const n = Number(c);
      if (c !== null && c !== undefined && c !== "" && Number.isInteger(n) && n > 0) return n;
    }
    return null;
  };
  const profileOf = (payload, view) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.swapProfileOf === "function") return Ac.launch.swapProfileOf(payload, view);
    const cands = [payload && payload.program && payload.program.launch && payload.program.launch.profile, view && view.header && view.header.profile, payload && payload.terms && payload.terms.profile, payload && payload.program && payload.program.profile];
    for (const c of cands) {
      if (typeof c === "string") {
        const p = c.trim().toLowerCase();
        if (p && Object.prototype.hasOwnProperty.call(PROFILE_CHAIN_NAME, p)) return p;
      }
    }
    const cid = chainIdOf(payload, view);
    return cid !== null && Object.prototype.hasOwnProperty.call(CHAIN_BY_ID, cid) ? CHAIN_BY_ID[cid] : null;
  };
  const chainNameOf = (payload, view) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.swapChainNameOf === "function") return Ac.launch.swapChainNameOf(payload, view);
    const p = profileOf(payload, view);
    return (p && PROFILE_CHAIN_NAME[p]) || "Ethereum";
  };
  const nativeCoinOf = (payload, view) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.nativeCoinOf === "function") return Ac.launch.nativeCoinOf(payload, view);
    const p = profileOf(payload, view);
    const cid = chainIdOf(payload, view);
    if (isPolygonCtx(p, cid)) return "POL";
    if (isBscCtx(p, cid)) return "BNB";
    return "ETH";
  };
  const tokenDecimalsOf = (payload, view, tokenObj) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.tokenDecimalsOf === "function") return Ac.launch.tokenDecimalsOf(payload, view, tokenObj);
    const okDec = (v) => {
      const n = Number(v);
      return v !== null && v !== undefined && v !== "" && Number.isInteger(n) && n >= 0 && n <= 18 ? n : null;
    };
    const fromTok = tokenObj ? okDec(tokenObj.decimals ?? tokenObj.token_decimals) : null;
    if (fromTok !== null) return fromTok;
    const fromTerms = okDec(payload && payload.terms && payload.terms.eth && payload.terms.eth.token_decimals);
    if (fromTerms !== null) return fromTerms;
    if (view && view.header && isErc20Asset(view.header.asset)) {
      const fromHdr = okDec(view.header.token_decimals);
      if (fromHdr !== null) return fromHdr;
    }
    return isBscCtx(profileOf(payload, view), chainIdOf(payload, view)) ? 18 : 6;
  };
  const finalityWaitOf = (payload, view) => {
    const p = profileOf(payload, view);
    if (!p || p === "production" || p === "sepolia" || p === "rehearsal") return "usually 15 to 20 minutes";
    const lf = LF();
    const sec = lf && lf.PROFILES && lf.PROFILES[p] && Number.isFinite(lf.PROFILES[p].eth_finality_s) ? lf.PROFILES[p].eth_finality_s : null;
    if (sec !== null) return `usually about ${Math.max(1, Math.round(sec / 60))} minutes`;
    return isPolygonCtx(p, null) || isBscCtx(p, null) ? "usually about 5 minutes" : "usually about 24 minutes";
  };
  const finalityApproxOf = (payload, view) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.finalityApproxOf === "function") return Ac.launch.finalityApproxOf(payload, view);
    const p = profileOf(payload, view);
    if (!p || p === "production" || p === "sepolia" || p === "rehearsal") return "about 19 minutes";
    const lf = LF();
    const sec = lf && lf.PROFILES && lf.PROFILES[p] && Number.isFinite(lf.PROFILES[p].eth_finality_s) ? lf.PROFILES[p].eth_finality_s : null;
    if (sec !== null) return `about ${Math.max(1, Math.round(sec / 60))} minutes`;
    return isPolygonCtx(p, null) || isBscCtx(p, null) ? "about 5 minutes" : "about 24 minutes";
  };
  const assetOf = (payload, view) => {
    const Ac = A();
    if (Ac && Ac.launch && typeof Ac.launch.swapAssetOf === "function") return Ac.launch.swapAssetOf(payload, view);
    const cand = [payload && payload.terms && payload.terms.eth && payload.terms.eth.asset, payload && payload.program && payload.program.asset, view && view.asset, view && view.header && view.header.asset];
    for (const c of cand) {
      const u = typeof c === "string" ? c.trim().toUpperCase() : "";
      if (isKnownQuote(u)) return u;
    }
    return nativeCoinOf(payload, view);
  };
  const noidOf = (micro) => {
    try {
      return micro === null || micro === undefined ? null : `${trimFrac(V().noidText(micro))} NOID`;
    } catch {
      return null;
    }
  };
  const ethOf = (wei, coin = "ETH") => {
    try {
      const t = wei === null || wei === undefined ? null : V().ethText(wei);
      return t === null ? null : `${trimFrac(t)} ${coin}`;
    } catch {
      return null;
    }
  };
  const tokenOf = (units, asset, dec = 6) => {
    try {
      if (units === null || units === undefined) return null;
      const t = V().tokenText ? V().tokenText(units, dec) : null;
      return t === null ? null : `${trimFrac(t)} ${asset}`;
    } catch {
      return null;
    }
  };

  /** The two amounts of the swap as words ("5 NOID", "0.001 ETH", "25 USDT", "5 POL", "0.1 BNB"): from the view when there is one, else from the terms of the payload. */
  function amounts(payload, view) {
    const t = (payload && payload.terms) || {};
    const h = view && view.header;
    const asset = assetOf(payload, view);
    const noid = h && h.amount_noid ? `${trimFrac(h.amount_noid)} NOID` : noidOf(t.amount_micronoid);
    let quote;
    if (isErc20Asset(asset)) {
      const q = (h && h.quote_amount) || (payload && payload.program && payload.program.quote_amount);
      quote = q ? `${trimFrac(q)} ${asset}` : tokenOf(t.eth && t.eth.token_amount, asset, tokenDecimalsOf(payload, view));
    } else {
      const tic = asset === "POL" || asset === "BNB" || asset === "SOL" ? asset : "ETH";
      const q = (h && (h.amount_eth || h.quote_amount)) || (payload && payload.program && payload.program.quote_amount);
      quote = q ? `${trimFrac(q)} ${tic}` : ethOf(t.eth && t.eth.amount_wei, tic);
    }
    return { noid, eth: quote, quote, asset };
  }

  /** The two amounts of the swap from the list's summary of it (the program's own give and get, read from run.json): the fallback before the first reading. */
  function summaryAmounts() {
    const out = { noid: null, eth: null, quote: null, asset: "ETH" };
    const st = H && H.state;
    const s = st && st.program && Array.isArray(st.program.swaps) ? st.program.swaps.find((x) => x && x.swap === st.swap) : null;
    if (s && typeof s.asset === "string") {
      const u = s.asset.trim().toUpperCase();
      if (isKnownQuote(u) || u === "ETH") out.asset = u;
    } else if (s && typeof s.profile === "string") {
      if (isPolygonCtx(s.profile, s.chain_id)) out.asset = "POL";
      else if (isBscCtx(s.profile, s.chain_id)) out.asset = "BNB";
    }
    for (const h of s ? [s.give, s.get] : []) {
      if (!h || typeof h.text !== "string" || !/^[0-9][0-9.]*$/.test(h.text)) continue;
      const c = typeof h.coin === "string" ? h.coin.trim().toLowerCase() : "";
      if (c === "noid") out.noid = `${trimFrac(h.text)} NOID`;
      else if (c === "eth" || c === "usdt" || c === "usdc" || c === "pol" || c === "bnb" || c === "sol") {
        const tic = c.toUpperCase();
        out.eth = `${trimFrac(h.text)} ${tic}`;
        out.quote = out.eth;
        out.asset = tic;
      }
    }
    return out;
  }

  /** A moment from the view model's own deadline row, never counted anew: `{ unix, passed }`, or null when the row is missing, stale, not relevant or has no countdown. */
  function rowTime(view, id, now) {
    const r = view && Array.isArray(view.deadlines) ? view.deadlines.find((d) => d.id === id) : null;
    if (!r || r.stale || r.relevant === false || r.no_countdown || !["far", "closing", "passed"].includes(r.state) || typeof r.target !== "number") return null;
    if (r.kind === "time") return { unix: r.target, passed: r.state === "passed" };
    if (typeof r.seconds_left === "number") return { unix: now + r.seconds_left, passed: r.state === "passed" };
    return null;
  }
  const about = (t) => (t ? `about ${A().card.hhmm(t.unix)}` : null);

  const clean = (list) => list.filter(Boolean);

  const upFirst = (t) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : t);
  /**
   * The engine's words as the main view says them (display only; Details keeps the engine's own text): the level word the box already shows ("ALERT:", "ALARM:", "ANOMALY:") is dropped, the
   * heights of the lock-by margin "(lock-by N, tip M)" are left to Details, and "before D" says "before the deadline" (the name the card uses everywhere). Every other fact stays in the sentence.
   */
  function plainEngine(text) {
    const raw = String(text === null || text === undefined ? "" : text);
    const lead = /^\s*(?:ALERT|ALARM|ANOMALY):\s*/;
    const t = raw
      .replace(lead, "")
      .replace(/\s*\(lock-by \d+, tip \d+\)/g, "")
      .replace(/\b(before|after|until|by|at) D\b(?!\s*[-+\u2212])/g, "$1 the deadline")
      .trim();
    // once the level word is gone the sentence starts with its next word, in capitals; any other text keeps its first letter
    return lead.test(raw) ? upFirst(t) : t;
  }
  /** What a send step is called when the program has no record's label for it: the board's own plain words ("locking your ETH"), else the id as it is. */
  function stepName(id) {
    const W = typeof window !== "undefined" && window.NoidBoardView ? window.NoidBoardView.SPEND_WORDS : null;
    return W && Object.prototype.hasOwnProperty.call(W, id) ? upFirst(W[id]) : String(id || "A step");
  }

  /** Extract & format a verified 16-hex automatic handover check line from view/payload, or null (fail-closed). */
  function verifiedHandoverCheckLine(view, payload) {
    const cands = [
      view && view.handover,
      view && view.board,
      payload && payload.handover,
      payload && payload.program && payload.program.handover,
      payload && payload.actions && payload.actions.handover,
    ];
    for (const h of cands) {
      if (!h || typeof h !== "object" || h.verified !== true) continue;
      const raw = typeof h.check_line === "string" ? h.check_line.replace(/\s+/g, "").toLowerCase() : "";
      if (/^[0-9a-f]{16}$/.test(raw)) return raw.match(/.{4}/g).join(" ");
    }
    return null;
  }

  // ------------------------------------------------------------------ plan (data only)
  /**
   * What the card says. input: { payload, role, view, error, now }. `view` is the view model of the swap page (null before its first reading, or when there is none).
   * Returns { drawn, kind, stage, headline, status, reasons, action, safety, claims, forceOpen, lookSig, view }:
   *   drawn      false when the card is not this page's (a production run, a board run, no actions): today's page is then shown as it is, with no fold
   *   kind       "setup" | "check" | "approve" | "deposit" | "swap" | "done" | "refund" | "abort" | "look"
   *   stage      the index in PROGRESS of the current stage, or -1 (a "look" never marks one)
   *   action     { kind: "none" | "button" | "invitation" | "handover" | "approval" | "deposit" | "spend", ... }
   *   tone       "act" (the swap waits on the person), "done", "look", or null for a calm stage: it only chooses the card's frame
   *   picture    { act } when the two locks are drawn on the main view (the Swap stage, a lock seen on either chain, or a lapsed approval), else null
   *   foot       the card's last line: { doing, stopped, read_age_s } (words from data the page already has), or null when the card says "needs a look"
   *   safety     the boxes that are always open above the headline (data; draw() builds them)
   *   claims     the boxes the card draws itself: { handover, autopilot, spend, step }; today's page does not draw them a second time (they carry element ids)
   */
  function plan(input) {
    const m = { drawn: false, kind: null, tone: null, foot: null, picture: null, stage: -1, asset: "ETH", headline: "", status: "", statusChip: null, reasons: [], reasonMeta: [], action: { kind: "none" }, safety: { loud: [], alarms: [], held: null, heldIntent: null, job: null, autopilot: false, lockBy: null, late: null, noticeInfo: false }, timesNote: null, statusAddr: null, bobLock: null, claims: {}, forceOpen: false, lookSig: "", view: null, role: input.role, recordClose: false, sweepPending: false, clock: null, handoverCheckLine: null };
    const Ac = A();
    if (!Ac || !Ac.card) return m;
    const payload = input.payload || null;
    const role = input.role === "alice" || input.role === "bob" ? input.role : null;
    const a = payload && payload.actions;
    if (a && (!a.enabled || a.production)) return m;
    if (a && role && Ac.card.isBoardRun(payload, role)) return m;
    m.drawn = true;
    const now = typeof input.now === "number" ? input.now : 0;
    const look = (...why) => {
      m.kind = "look";
      m.stage = -1;
      for (const w of why) {
        if (!w) continue;
        const txt = typeof w === "string" ? w : w.text;
        const meta = typeof w === "object" ? w.meta || null : null;
        if (txt && !m.reasons.includes(txt)) {
          m.reasons.push(txt);
          m.reasonMeta.push(meta);
        }
      }
    };
    if (input.error || !payload || !a || payload.readable === false || !role) {
      if (input.error) {
        const et = ET();
        const tr = et ? et.translate(String(input.error), { now }) : null;
        if (tr && tr.category !== "unknown") {
          look({
            text: tr.summary,
            meta: {
              autoRetry: Boolean(tr.autoRetry && !tr.failClosed),
              retryLabel: tr.autoRetry && !tr.failClosed ? tr.retryLabel : null,
              failClosed: Boolean(tr.failClosed),
              tone: tr.tone || "warn",
              guidance: tr.guidance || null,
            },
          });
        } else {
          const cleanErr = et ? et.sanitizeErrorText(String(input.error)) : String(input.error);
          look(`The program did not give this swap: ${cleanErr}`);
        }
      } else {
        look(!role ? "The role of this swap is not known." : "This swap's folder cannot be read.");
      }
      m.headline = "Something needs a look";
      m.tone = "look";
      m.forceOpen = true;
      m.lookSig = JSON.stringify(m.reasons);
      return m;
    }

    const pre = Ac.program.startKind(payload, role);
    const view = pre ? null : input.view || null;
    const x = (a.autopilot && a.autopilot[role]) || null;
    const prg = payload.program && typeof payload.program === "object" ? payload.program : null;
    // R2: a signed notice says this version should not start new swaps (a swap that exists goes on)
    const noticeUnsafe = !!(prg && prg.notice && prg.notice.unsafe === true);
    const mainnet = Ac.launch && Ac.launch.isMainnet ? Ac.launch.isMainnet(payload) : false;
    const lineHex = Ac.card.checkLineOf(a, role).hex;
    const confirmed = !!(a.line_match && lineHex && a.line_match.hex === lineHex);
    const on = !!(x && x.on === true);
    const phaseId = pre ? (role === "alice" ? "created" : "received") : view && view.phase ? view.phase.id : null;
    // the page's own builders take a view; before the first reading it is the synthetic one the first screen uses
    const boxView = pre ? { role, phase: { id: phaseId } } : view;
    m.view = boxView;
    m.handoverCheckLine = verifiedHandoverCheckLine(input.view || view, payload);
    const amt = amounts(payload, view);
    const asset = amt.asset || "ETH";
    const isErc20 = isErc20Asset(asset);
    const nativeCoin = nativeCoinOf(payload, view);
    const chainName = chainNameOf(payload, view);
    m.asset = asset;
    const funded = role === "alice" && Ac.card.fundingRecorded(a);
    const own = payload.program && typeof payload.program.own_noid === "string" && payload.program.own_noid ? payload.program.own_noid : null;
    const w = Ac.wallet.walletOf(a);
    const swept = (w && w.swept) || {};
    const ethPayout = w && w.eth_payout ? H.short(w.eth_payout) : null;

    // ---- safety: what is always open above the headline
    // the engine's note on the lock-by or the funding window, with the view model's own level ("has passed", "is closed": danger; "is short": warn)
    const lb = view && view.lock_by_note && !view.lock_by_note.stale ? view.lock_by_note : null;
    // The engine's "nominal lock-by N has passed (tip T); the lock is still allowed until [at most] the hard limit H" is printed only while it still offers Bob's lock: the words
    // "has passed" rate it danger, but it is a warning (Bob can still save the swap by topping up), so the card keeps the deposit stage and shows the note in a box. The forms that say
    // the lock is no longer possible ("lock-by N has passed: tip T is K blocks beyond it", "the last lock height H has passed") stay danger.
    const lbLevel = lb ? (lb.level === "danger" && /; the lock is still allowed until /.test(lb.text) ? "warn" : lb.level) : null;
    if (view) {
      const loudList = view.action && view.action.loud_notes ? view.action.loud_notes : [];
      for (const n of loudList) m.safety.loud.push(n);
      const loud = new Set(loudList);
      // danger alarms are copied whether or not the tick has an action (an unreadable tick has none)
      for (const al of view.alarms || []) if (al.level === "danger" && !loud.has(al.text) && !m.safety.alarms.includes(al.text)) m.safety.alarms.push(al.text);
      if (view.action && view.action.held_not_offered) m.safety.held = { reason: view.action.reason || null };
      else if (view.action && view.action.intent && view.action.intent.status === "held") m.safety.heldIntent = { kind: view.action.intent.kind || null };
      if (lb && lbLevel === "warn") m.safety.lockBy = lb.text;
    }
    m.safety.job = lastSendJob(a, now);
    // R5: Bob's NOID claim is late (the program's own watch says so; it reads only)
    if (role === "bob" && x && x.late_claim && typeof x.late_claim === "object" && (x.late_claim.phase === "secret_seen" || x.late_claim.phase === "claim_submitted") && Number.isFinite(x.late_claim.blocks)) {
      const ct = rowTime(view, "claim_target", now);
      m.safety.late = { phase: x.late_claim.phase, blocks: x.late_claim.blocks, first_tip: Number.isFinite(x.late_claim.first_tip) ? x.late_claim.first_tip : null, target: ct && !ct.passed ? ct : null, engine: view && view.action && view.action.reason ? plainEngine(view.action.reason) : null };
    }
    // R23-3: the window to start closed for good and nothing of this side anywhere (the program's own reading, lib/unstarted.js): the swap file may still say "waiting", the card does not
    const unst = prg && prg.unstarted && typeof prg.unstarted === "object" && prg.unstarted.ended === true && !pre && view && view.phase && PHASES[role].before.includes(view.phase.id) && !["stale", "waiting-stale", "act-stale", "no-data", "unknown", "remote"].includes(view.status) && !(view.alarms || []).some((al) => al && al.level === "danger") ? prg.unstarted : null;
    const needs = x && Array.isArray(x.needs_you) ? x.needs_you.length > 0 : false;
    const changed = !!(x && x.terms_changed === true);

    // ---- what the card cannot place: it says so and never guesses a calm stage
    const unplaced = [];
    const unplacedMeta = [];
    const addUnplaced = (text, meta = null) => {
      if (!text || unplaced.includes(text)) return;
      unplaced.push(text);
      unplacedMeta.push(meta);
    };
    const lookUnplaced = () => look(...unplaced.map((text, idx) => ({ text, meta: unplacedMeta[idx] || null })));
    if (!w) addUnplaced("This swap does not use the program's own wallets, so the card cannot place it. Open Details.");
    if (!pre && w) {
      const roleData = payload && payload.roles && payload.roles[role] ? payload.roles[role] : null;
      const awaitingFirstTick = !!(
        view &&
        !view.phase &&
        !funded &&
        !on &&
        view.status === "no-data" &&
        (!roleData || (!roleData.tick && !roleData.tick_error)) &&
        !(view.alarms || []).some((al) => al && (al.level === "danger" || (al.level === "attn" && LOOK_ATTN.test(al.id || "")))) &&
        !m.safety.held &&
        !(lb && lbLevel === "danger")
      );
      if (!view) addUnplaced("The program could not read this swap's state.");
      else if (!view.phase) {
        if (!funded && !awaitingFirstTick) addUnplaced("There is no reading of the chains for this swap yet, so the program cannot say where it is.");
      } else if (!view.phase.known) addUnplaced(`The program does not know this swap's state ("${view.phase.id}"). Read the engine's reason in Details.`);
      else if (view.phase.id === "lost") addUnplaced("Both legs of this swap are gone: the reveal was still pending when the other side refunded and took the NOID. Nothing can be recovered on a chain; keep the files.");
      // a funding that was sent has its marker: the card says only that, before the first reading after it
      const onlyMarker = !!(view && !view.phase && funded);
      if (view && !onlyMarker && !awaitingFirstTick && !unst && ["stale", "waiting-stale", "act-stale", "no-data", "unknown", "remote"].includes(view.status) && !(view.phase && view.phase.terminal)) {
        // with no reading at all (no-data) the age of the tick file's mtime says nothing: the sentence about the missing reading stands alone
        const age = view.status === "no-data" ? null : view.header && view.header.tick && view.header.tick.age_s;
        addUnplaced(typeof age === "number" ? `The last reading of the chains is ${V().fmtDur(age)} old. The program only acts on fresh readings.` : "The program has no fresh reading of the chains.");
      }
      if (view) {
        const doneClean = !!(view.phase && view.phase.id === "done" && !view.leftover);
        const roleRetryAt = roleData ? (roleData.retry_at ?? roleData.retryAt ?? roleData.tick_retry_at ?? null) : null;
        const roleNextRetryS = roleData ? (roleData.next_retry_s ?? roleData.nextRetryS ?? roleData.tick_next_retry_s ?? null) : null;
        const et = ET();
        for (const al of view.alarms || []) {
          if (al.level === "attn" && LOOK_ATTN.test(al.id || "") && !(doneClean && DONE_IGNORE_ATTN.test(al.id || ""))) {
            const retryAt = al.retry_at ?? al.retryAt ?? roleRetryAt;
            const nextRetryS = al.next_retry_s ?? al.nextRetryS ?? roleNextRetryS;
            const tr = et ? (retryAt !== null || nextRetryS !== null || !al.translated ? et.translate(al.raw_text || al.text, { alarmId: al.id, level: al.level, retryAt, nextRetryS, now }) : al.translated) : al.translated || null;
            if (tr && tr.summary) {
              addUnplaced(tr.summary, {
                autoRetry: Boolean(tr.autoRetry && !tr.failClosed),
                retryLabel: tr.autoRetry && !tr.failClosed ? tr.retryLabel : null,
                failClosed: Boolean(tr.failClosed),
                tone: tr.tone || "warn",
                guidance: tr.guidance || null,
              });
            } else {
              addUnplaced(al.text);
            }
          } else if (al.level === "danger") addUnplaced("The engine raised an alarm: it is shown above.");
        }
        if (lb && lbLevel === "danger" && !unst) addUnplaced(lb.text);
        if (m.safety.held) addUnplaced("The engine froze a step earlier and does not offer it now. Do not send it: read the engine's reason in Details.");
      }
    }

    // ---- the stage
    const set = (kind, headline, status, action) => {
      m.kind = kind;
      m.stage = STAGE_AT[kind];
      m.headline = headline;
      m.status = status;
      m.action = action || { kind: "none" };
      // the card holds the step's button (or the two files of an invitation): the technical page under Details does not draw it a second time
      m.claims.step = m.action.kind === "button" || m.action.kind === "invitation";
    };
    const ph = PHASES[role];
    // R2: a swap that exists and whose first own spend has not started: it can go on, and nothing of the person's is locked yet
    if (noticeUnsafe && Ac.card.haveSwapFile(payload, role)) {
      const firstId = role === "alice" ? "send-fund" : "send-lock";
      const startedFirst = (a.jobs || []).some((j) => j && j.id === firstId) || funded || !!(view && view.phase && !ph.before.includes(view.phase.id));
      m.safety.noticeInfo = !startedFirst;
    }
    const needApprove = () => {
      // the approval box of this role, or the reason it cannot be drawn (the page never invents one)
      if (!x || x.available !== true || !Ac.autopilotFacts(boxView, payload)) {
        addUnplaced("The program cannot offer its approval for this swap now. Open Details to act by hand.");
        return false;
      }
      return true;
    };

    // a swap that ended before it started but whose wallet or key holds coins, or whose wallet cannot be read, is never shown as quietly ended: it needs a look, with the way back
    if (unst && unst.holds !== "nothing") addUnplaced(unstartedHeldWords(unst, role, Ac, asset, payload, view));
    if (unplaced.length) lookUnplaced();
    else if (unst) placeUnstarted();
    else if (pre && !payloadHasSwapFile(payload, role, Ac)) placeSetup();
    else placeFromPhase();

    function placeUnstarted() {
      // Bob who stopped after Alice's funding: her NOID is in the contract, so "nothing was locked" would be false; his own side locked nothing, and her NOID goes back to her after the deadline
      const aliceFunded = role === "bob" && view && view.phase && (view.phase.id === "funded" || view.phase.id === "funding_final");
      const first = role === "alice" ? "The time to deposit has passed, so the swap cannot start." : `The time to lock your ${asset} has passed, so the swap cannot start.`;
      const rest = aliceFunded ? "You locked nothing; the other person's NOID goes back to them after the deadline. Nothing of yours is held by this swap." : "Nothing was seen locked on either chain, and nothing of yours is held by this swap.";
      set("abort", "This swap ended before it started", `${first} ${rest}`);
      m.claims.step = false;
      // nothing of the swap's stages was reached: the progress line marks none, and the foot does not point at receipts there are not
      m.stage = -1;
      m.unstarted = true;
      return null;
    }

    function placeSetup() {
      const f = Ac.program.startFacts(payload, role);
      const steps = Ac.program.steps(f);
      const next = steps.find((s) => s.state === "now") || null;
      if (!next) {
        if (!Ac.card.haveSwapFile(payload, role)) {
          set("setup", "Setting up this swap", "The swap file is made. The program is reading it.");
          return null;
        }
        return placeFromPhase();
      }
      if (next.id === "make") {
        if (f.make.failed) {
          const jobId = f.make.failed === "setup" ? "setup" : `wallet-setup-${role}`;
          const rec = [...(a.jobs || [])].filter((j) => j && j.id === jobId).slice(-1)[0];
          const rawWhy = rec ? firstLine(rec.error || rec.stderr || rec.stdout) : null;
          const et = ET();
          const whyTr = rawWhy && et ? et.translate(rawWhy, { now }) : null;
          const why = whyTr ? (whyTr.category === "unknown" ? whyTr.summary : whyTr.guidance || whyTr.summary) : rawWhy;
          set("setup", "Setting up this swap did not finish", `${Ac.card.PROGRAM_SAY.make_failed}${why ? ` The last result says: ${why}` : ""}`, { kind: "button", id: jobId, label: "Try again", primary: true });
          m.forceOpen = true;
          return null;
        }
        set("setup", "Setting up this swap", `${role === "alice" ? "Making this swap's own wallet." : `Making this swap's own ${chainName} key.`} Nothing is sent.${f.make.waiting ? ` Waiting: ${f.make.waiting}.` : ""}`);
        return null;
      }
      if (role === "alice") {
        if (next.rec === "failed") {
          set("setup", "Preparing the swap did not finish", "The last run did not end cleanly. Its result is in Details: read it before you run the step again.", { kind: "button", id: "prepare", label: "Prepare the swap file", primary: true, paused: noticeUnsafe });
          m.forceOpen = true;
        } else if (next.rec === "running") set("setup", "Preparing the swap", "Running now. The result shows here when it ends.");
        else set("setup", "Prepare the swap when the other person is ready", "From then on you have about 25 minutes to deposit, or the swap does not start. Nothing is lost then.", { kind: "button", id: "prepare", label: "Prepare the swap file", primary: true, paused: noticeUnsafe });
        return null;
      }
      // Bob: his invitation, then Alice's file; both stay reachable (the invitation file is made again at any time)
      if (next.rec === "failed") {
        set("check", "Checking the other person's file did not finish", "The last run did not end cleanly. Its result is in Details: read it before you run the step again.", { kind: "invitation", first: "join", paused: noticeUnsafe });
        m.forceOpen = true;
      } else if (next.rec === "running") set("check", "Checking the other person's file", "Running now. The result shows here when it ends.");
      else {
        const saved = Ac.card.noteOf("invitation");
        const isAutoBoard = !!(payload && payload.board && payload.board.declared === true);
        const postedOffer = prg && prg.offer && prg.offer.posted ? prg.offer.posted : null;
        const liveAutoHandover = Boolean(postedOffer && !postedOffer.expired && postedOffer.status === "open" && postedOffer.handover_enabled === true);
        if (isAutoBoard) set("setup", "Connecting with provider…", "Exchanging swap terms and verifying automatically. Do not send coins yet.");
        else if (liveAutoHandover) set("setup", "Waiting for a counterparty", "Your offer is live with automatic encrypted handover. Keep this app open — when someone takes it, this page advances to Approve automatically.");
        else if (saved && saved.ok === true) set("check", "Choose the other person's swap file", "The program checks it against your own terms. Nothing is sent.", { kind: "invitation", first: "join", paused: noticeUnsafe });
        else set("setup", "Send the other person your invitation", "Then wait for their swap file and choose it here. Do not send coins yet.", { kind: "invitation", first: "invitation", paused: noticeUnsafe });
      }
      return null;
    }

    function placeFromPhase() {
      const id = phaseId;
      // a phase that is over or going back first: it does not depend on the approval
      if (view && view.phase) {
        if (id === "done" && view.leftover) {
          set("swap", "The swap is settled, one step is left", "The engine shows a leg that still has to be taken back. The program does it when it can. Read the engine's reason in Details.");
          return null;
        }
        if (id === "done") {
          // R7: "Swap complete" only when the coins are in the person's own address. Alice's ETH (or ERC-20 token + leftover ETH gas) is paid to her swap key, then swept: until the sweep markers exist it is "Swap settled".
          // Bob's NOID is paid by the contract straight to his own address, so for him `done` (the claim is final) is complete.
          const st = prg && prg.settlement && typeof prg.settlement === "object" ? prg.settlement : null;
          if (role === "alice") {
            if (isErc20) {
              const tokenSwept = !!(swept.token_alice || (st && st.token_sweep_done));
              const lastEthJob = (a.jobs || []).filter((j) => j && (j.id === "dry-sweep-eth-alice" || j.id === "send-sweep-eth-alice")).slice(-1)[0] || null;
              const ethDust = st && typeof st.eth_sweep_dust === "boolean" ? st.eth_sweep_dust : !!(lastEthJob && lastEthJob.state === "done" && lastEthJob.nothing_left === true);
              const ethSwept = !!(swept.eth_alice || (st && st.sweep_done) || ethDust);
              if (!tokenSwept) {
                m.sweepPending = true;
                const sent = !!(st && st.sweep_sent);
                set("settled", "Swap settled", sent ? `${amt.quote || `Your ${asset}`} is in this swap's own key. Sweeping ${asset} to your own address first (before leftover ${nativeCoin} gas).` : `${amt.quote || `Your ${asset}`} is in this swap's own key. The program sweeps ${asset} first, then leftover ${nativeCoin} gas, to your own address`);
                if (!sent && w && w.eth_payout) m.statusAddr = { addr: w.eth_payout, label: `your ${chainName} address` };
                else if (!sent) m.status += ".";
                return finishTerminal();
              }
              if (!ethSwept) {
                m.sweepPending = true;
                const sent = !!(st && st.sweep_sent);
                set("settled", "Swap settled", sent ? `Your ${asset} was sent. Sweeping leftover ${nativeCoin} gas to your own address now.` : `Your ${asset} was sent. The program is sweeping leftover ${nativeCoin} gas to your own address`);
                if (!sent && w && w.eth_payout) m.statusAddr = { addr: w.eth_payout, label: `your ${chainName} address` };
                else if (!sent) m.status += ".";
                return finishTerminal();
              }
              set("done", "Swap complete", `${amt.quote || `Your ${asset}`} was sent to ${w && w.eth_payout ? "" : "your own address."}`.trim());
              if (w && w.eth_payout) m.statusAddr = { addr: w.eth_payout, label: `your ${chainName} address` };
            } else {
              const sweptOwn = !!(swept.eth_alice || (st && st.sweep_done));
              if (!sweptOwn) {
                m.sweepPending = true;
                const sent = !!(st && st.sweep_sent);
                set("settled", "Swap settled", sent ? `${amt.eth || `Your ${asset}`} is in this swap's own key. Sending to your own address now.` : `${amt.eth || `Your ${asset}`} is in this swap's own key. The program is sending it to your own address`);
                if (!sent && w && w.eth_payout) m.statusAddr = { addr: w.eth_payout, label: `your ${chainName} address` };
                else if (!sent) m.status += ".";
                return finishTerminal();
              }
              set("done", "Swap complete", `${amt.eth || `Your ${asset}`} was sent to ${w && w.eth_payout ? "" : "your own address."}`.trim());
              if (w && w.eth_payout) m.statusAddr = { addr: w.eth_payout, label: `your ${chainName} address` };
            }
          } else {
            set("done", "Swap complete", `${amt.noid || "Your NOID"} was sent to ${own ? "" : "your Parano1d address."}`.trim());
            if (own) m.statusAddr = { addr: own, label: "your Parano1d address" };
          }
          return finishTerminal();
        }
        if (ph.refund.includes(id)) {
          if (role === "alice") set("refund", "The swap did not go through", id === "refunded" ? "Your NOID is back in this swap's wallet. The program sends it to your own address." : id === "refund_included" ? "Your NOID is being taken back: the recovery is in a block, and the program waits until it is final." : "Your NOID is being taken back: the recovery was sent, and the program waits for it to be mined.");
          else set("refund", "The swap did not go through", id === "refunded" ? `Your ${asset} is back in this swap's key. The program sends it to your own address.` : `Your ${asset} is being refunded to this swap's key, then to your own address.`);
          return finishTerminal();
        }
        if (id === "aborted") {
          const coins = view.coins_at_contract && view.coins_at_contract.instances ? view.coins_at_contract.instances.length : 0;
          const lockOpen = role === "bob" && openEthLock(payload, role);
          if (lockOpen) {
            look(`Your ${asset} may still be locked on ${chainName}: the engine ended this swap file. Read its reason and the contract in Details.`);
            return null;
          }
          const reason = view.action && view.action.reason ? ` The engine says: ${view.action.reason}` : "";
          if (role === "alice" && coins > 0) set("abort", "The swap did not go through", `Your NOID comes back after the deadline, then goes to your own address.${reason}`);
          else set("abort", "This swap did not start", `Nothing was locked. What you deposited goes back to your own addresses.${reason}`);
          return finishTerminal();
        }
      }
      // before the funding (Alice) or the lock (Bob): the file, the check lines, the approval, the deposit
      if (view && !view.phase && !funded && !on && view.status === "no-data") {
        set("setup", "Reading both chains…", `Checking Parano1d and ${chainName} (~15 s). Nothing is locked yet.`);
        return null;
      }
      if (ph.before.includes(id) || (view && !view.phase && funded)) {
        if (!on && !funded) {
          if (!confirmed) {
            const hov = Ac.handoverBlock(boxView, payload);
            if (!hov) return look("The check line cannot be shown now. Open Details to read the step's result.");
            set("check", role === "alice" ? "Send the other person your file, then compare check lines" : "Compare check lines with the other person", (role === "alice" ? "The other person checks your file on their machine. Then read your check lines to each other." : "You checked the other person's file. Now read your check lines to each other.") + (role === "alice" && mainnet ? " While you compare: ask the other person whether their program says it can lock today. If it says it cannot, stop here: nothing of yours is locked yet." : ""), { kind: "handover" });
            // R5: Bob's own lock check (mainnet): the program says whether it would lock this swap now, so he can tell Alice before she deposits
            if (role === "bob" && mainnet && prg && prg.bob_can_lock && typeof prg.bob_can_lock === "object") m.bobLock = prg.bob_can_lock;
            m.claims.handover = true;
            return null;
          }
          if (!needApprove()) return lookUnplaced();
          set("approve", changed ? "Approve this swap again" : "Approve this swap", "Nothing is sent until you approve.", { kind: "approval" });
          m.claims.autopilot = true;
          return null;
        }
        if (funded) {
          set("swap", "Your funding was sent", "The next readings follow it. Never fund a second time.");
          return null;
        }
        // a copy restored from a backup made before the funding or the lock: the coins are already in, and the wallet no longer shows the deposit (it was spent into them).
        // Never ask for it again (rehearsal F4): the program catches up from the chains.
        if (!pre && x && x.coins_in === true) {
          if (role === "alice") set("swap", "Your NOID is already in the swap contract", "This copy was restored from an older backup. The program records your funding from the chain and goes on. Do not fund or deposit again.");
          else set("swap", "Your lock was already sent", "This copy was restored from an older backup. The program finds your lock once the other person's funding is final. Do not deposit again.");
          return null;
        }
        if (Ac.card.depositSeen(a, role)) {
          if (pre) set("swap", "Deposit received", "Waiting for the first reading of the chains.");
          else if (role === "alice") set("swap", "Deposit received", `The program is putting ${amt.noid ? "your " + amt.noid : "your NOID"} into the swap contract.`);
          else if (id === "funding_final") set("swap", "The other person's funding is final", "Your lock goes out as soon as the engine allows it. Nothing is sent twice.");
          else if (id === "funded") set("swap", "The other person's NOID is seen", "Waiting until it is final. Nothing of yours is locked yet.");
          else set("swap", "Waiting for the other person's funding", "Deposit received. Nothing of yours is locked yet.");
          return null;
        }
        const words = Ac.card.depositWords(a, role, payload);
        // the step waits only for this deposit when Bob's funding is final, or Alice's funding window is running: say so, with the engine's own words about the time or the margin
        const E = window.NoidEngineText;
        const lbTxt = lb ? plainEngine(lb.text).replace(/\.?\s*$/, ".") : "";
        const lbSay = lbTxt ? ` The engine says: ${lbTxt}` : "";
        let say = role === "alice" ? "The program starts as soon as both deposits are seen." : isErc20 ? `Your lock goes out once the other person's funding is final and both your ${asset} and ${nativeCoin} gas deposits are seen.` : "Your lock goes out once the other person's funding is final and your deposit is seen.";
        if (role === "bob" && id === "funding_final") say = isErc20 ? `The other person's funding is final: your lock waits only for your ${asset} and ${nativeCoin} gas deposits.${lbSay}` : `The other person's funding is final: your lock waits only for your deposit.${lbSay}`;
        else if (role === "alice" && lb && E && typeof E.fundingBlocksLeft === "function" && E.fundingBlocksLeft(lb.text) !== null && E.fundingBlocksLeft(lb.text) >= 0) say = `The funding waits only for this deposit.${lbSay}`;
        set("deposit", words ? `Deposit ${words}` : "Wait before you deposit", say, { kind: "deposit" });
        return null;
      }
      if (view && ph.flight.includes(id)) {
        if (!on) {
          // the approval is not in force (never given, or it lapsed): the card offers it again, once it can
          if (changed || confirmed) {
            if (!needApprove()) return lookUnplaced();
            const late = timePassed(id);
            if (late) return look(late);
            // the swap is in flight: the progress line stays on Swap, and the card says by when the approval is needed
            set("approve", changed ? "Approve this swap again" : "Approve this swap", `The program is not driving this swap until you approve.${flightDeadline(id)}`, { kind: "approval" });
            m.stage = STAGE_AT.swap;
            m.claims.autopilot = true;
            return null;
          }
          return look("No approval is in force, so the program is not driving this swap. Open Details to act by hand.");
        }
        placeFlight(id);
        return null;
      }
      return look("The program cannot place this swap's state. Open Details.");
    }

    function placeFlight(id) {
      if (role === "alice") {
        if (id === "funding_submitted") set("swap", "Your funding was sent", "Waiting for it to show in a block. Never fund a second time.");
        else if (id === "funded") set("swap", "Your NOID is in the swap contract", "Waiting until it is final.");
        else if (id === "funding_final") {
          // R4: the clock time is the deadline's row plus 20 blocks (19 for finality, 1 for the sweep), at the nominal 30 s a block
          const back = NT() ? NT().aliceBack(view, now) : null;
          const waitBobLock = asset === "ETH" ? "Waiting for the other person to lock their ETH" : `Waiting for the other person to lock their ${asset}`;
          if (back && !back.passed) {
            set("swap", waitBobLock, `If the other person does not lock: your NOID is back by about ${A().card.hhmm(back.unix)}.`);
            m.timesNote = "alice";
          } else set("swap", waitBobLock, "If the other person does not lock: your NOID comes back after the deadline.");
        } else if (id === "lock_seen") set("swap", "The other person's lock is seen", `Waiting until ${chainName} finalizes it, ${finalityWaitOf(payload, view)}. Revealing earlier would be a risk.`);
        else if (id === "lock_final") {
          const late = timePassed(id);
          if (late) return look(late);
          const t = rowTime(view, "reveal_start_by", now) || rowTime(view, "reveal_cutoff", now);
          set("swap", asset === "ETH" ? "The other person locked. Collecting your ETH" : `The other person locked. Collecting your ${asset}`, `The program reveals the secret on ${chainName}${t && !t.passed ? " before " + about(t) : ""}.`);
        } else if (id === "reveal_submitted") set("swap", "Your reveal was sent", "Waiting for it to be mined.");
        else set("swap", "Your reveal is mined", `Waiting until ${chainName} finalizes it.`);
        return null;
      }
      if (id === "lock_submitted") set("swap", "Your lock is being sent", "Waiting for it to be mined. It is never sent twice.");
      else if (id === "locked") {
        const t = rowTime(view, "t_reveal", now);
        const yourLocked = asset === "ETH" ? "Your ETH is locked" : `Your ${asset} is locked`;
        if (t && t.passed) set("swap", yourLocked, `Your ${asset} can be refunded now. The program does it when the engine says so.`);
        else {
          // R4: Alice's last moment to take the asset plus Ethereum's finality and one more minute (the profile's own figure), as a clock time
          const lp = Ac.launch && Ac.launch.launchOf ? Ac.launch.launchOf(payload) : null;
          const prof = lp && LF() && LF().PROFILES[lp.profile] ? LF().PROFILES[lp.profile] : null;
          const bb = prof && NT() ? NT().bobBack(view, now, prof.eth_finality_s) : null;
          const back = bb ? bb.unix : null;
          if (back !== null) {
            set("swap", yourLocked, `Waiting for the other person to reveal the secret, until ${about(t)}. If the other person does not take the ${asset}: it is back by about ${A().card.hhmm(back)}.`);
            m.timesNote = "bob";
          } else set("swap", yourLocked, `Waiting for the other person to reveal the secret${t ? ", until " + about(t) : ""}. If they do not, your ${asset} comes back.`);
        }
      } else if (id === "secret_seen") {
        const late = timePassed(id);
        if (late) return look(late);
        const t = rowTime(view, "claim_target", now);
        set("swap", "Collecting your NOID", `The program claims the NOID by itself${t ? " before " + about(t) : ""}.`);
      } else if (id === "claim_submitted") {
        const late = timePassed(id);
        if (late) {
          set("swap", "Collecting your NOID", late);
          m.forceOpen = true;
        } else {
          set("swap", "Collecting your NOID", "The claim was sent. Waiting for it to be mined.");
        }
      } else set("swap", "Collecting your NOID", "The claim is mined. Waiting until it is final.");
      return null;
    }

    /** The words of a deadline of this phase that has passed while the step is still open (a reveal that cannot start, a claim that is late), or null. */
    function timePassed(id) {
      if (role === "alice" && id === "lock_final") {
        const cut = rowTime(view, "reveal_cutoff", now);
        const startBy = rowTime(view, "reveal_start_by", now);
        if (cut && cut.passed) return "The time to reveal the secret has passed. Read the engine's reason in Details.";
        if (startBy && startBy.passed) return "The last moment to start the reveal has passed. The program's helper refuses a reveal after it. Read the engine's reason in Details.";
      }
      if (role === "bob" && (id === "secret_seen" || id === "claim_submitted")) {
        const t = rowTime(view, "claim_target", now);
        if (t && t.passed) return "The time to claim the NOID is nearly over. Read the engine's reason in Details.";
      }
      return null;
    }

    /** What to add to the status of a lapsed approval: the deadline of the phase's own step, from the view model's rows. */
    function flightDeadline(id) {
      const pick = (...ids) => {
        for (const r of ids) {
          const t = rowTime(view, r, now);
          if (t && !t.passed) return t;
        }
        return null;
      };
      if (role === "alice" && id === "lock_final") {
        const t = pick("reveal_start_by", "reveal_cutoff");
        if (t) return ` Approve before ${about(t)}, or the reveal does not go out.`;
      } else if (role === "bob" && (id === "secret_seen" || id === "claim_submitted")) {
        const t = pick("claim_target");
        if (t) return ` Approve before ${about(t)}, or the claim is late.`;
      } else if (role === "bob" && id === "locked") {
        const t = pick("t_reveal");
        if (t) return ` The other person can reveal until ${about(t)}; approve before then, so the claim is not late.`;
      }
      const d = pick("d");
      return d ? ` The deadline is ${about(d)}.` : "";
    }

    function finishTerminal() {
      // with no approval in force a step may be left for the person (a recovery, a sweep): its own box is the card's one action
      if (!on) {
        const sp = Ac.spendBlock(boxView, payload);
        if (sp) {
          m.action = { kind: "spend" };
          m.claims.spend = true;
        }
      }
      return null;
    }

    // the approval box is also drawn above the headline when it has something to say (a step that needs the person, terms that changed)
    // (only when the box can be drawn: with no view it cannot, and Details must keep it)
    if (!m.claims.autopilot && (needs || changed) && x && x.available === true && Ac.autopilotFacts(boxView, payload)) {
      m.safety.autopilot = true;
      m.claims.autopilot = true;
    }
    // while the approval is on, why the program is not moving is the autopilot's own "Waiting for": it belongs on the card
    if (on && x.waiting_reason && (m.kind === "deposit" || m.kind === "swap")) {
      const rawWr = String(x.waiting_reason).trim();
      let wr = /started on the tick now on disk/i.test(rawWr) ? "Transaction sent — waiting for confirmation on the chain." : rawWr;
      let prefix = /^waiting for\b/i.test(wr) ? " " : " Waiting for: ";
      const et = ET();
      if (et && wr === rawWr) {
        const wrRetryAt = x.retry_at ?? x.retryAt ?? null;
        const wrNextRetryS = x.next_retry_s ?? x.nextRetryS ?? null;
        const tr = et.translate(rawWr, { retryAt: wrRetryAt, nextRetryS: wrNextRetryS, now });
        if (tr.category !== "unknown") {
          wr = tr.summary;
          prefix = " ";
          if (tr.autoRetry && !tr.failClosed && tr.retryLabel) m.statusChip = tr.retryLabel;
        } else {
          wr = et.sanitizeErrorText(rawWr);
        }
      }
      if (wr) {
        m.status += `${prefix}${wr}${/[.!?]$/.test(wr) ? "" : "."}`;
      }
    }
    if (m.kind === "look") {
      m.headline = "Something needs a look";
      m.status = "The program cannot say for sure where this swap is, so it shows no step. Details is open below.";
      m.forceOpen = true;
      m.lookSig = JSON.stringify(m.reasons);
      m.stage = -1;
      m.action = { kind: "none" };
      m.statusAddr = null;
      m.timesNote = null;
      m.bobLock = null;
      m.claims.handover = false;
      m.claims.spend = false;
      m.claims.step = false;
      if (m.claims.autopilot && !m.safety.autopilot) m.claims.autopilot = false;
    }
    // "Record a close made elsewhere" (Bob): a quiet action on a card that needs a look, or while the late-claim box is up, once his swap file exists and the engine's state is one the tool can record a
    // close in (it records only from "secret_seen" and "claim_submitted"); with no reading of the state it is offered, and the tool refuses what does not fit
    if (role === "bob" && Ac.card.haveSwapFile(payload, "bob") && (m.kind === "look" || m.safety.late)) {
      const id = view && view.phase && view.phase.known ? view.phase.id : null;
      m.recordClose = id === null || id === "secret_seen" || id === "claim_submitted";
    }
    // the frame: amber while the swap waits on the person (an action of the card, the approval, the deposit, or a step that needs an answer), mint when it is settled, the alarm colour for a look
    m.tone = m.kind === "look" ? "look" : m.kind === "done" ? "done" : m.action.kind !== "none" || m.kind === "approve" || m.kind === "deposit" || needs || m.safety.autopilot ? "act" : null;
    m.foot = m.kind === "look" ? null : footOf(m, a, x, view, on, needs);
    m.clock = m.kind === "swap" ? clockOf(role, view, a, on, now, asset) : null;
    if (m.kind === "done") m.done = doneFacts(a, role, amt, swept, own, payload);
    // "The two locks, from now" is on the main view only at the Swap stage, and only once a lock is seen on either chain (a track in a state other than "not locked yet") or while an
    // approval that lapsed in flight is asked for again (the stage stays Swap): before that it stays in Details. The view model's own picture; nothing is computed here.
    const pic = view && view.picture;
    if (m.kind !== "look" && m.stage === STAGE_AT.swap && pic && Array.isArray(pic.tracks) && (m.kind === "approve" || pic.tracks.some((t) => t.state !== "none"))) m.picture = { act: m.tone === "act" };
    return m;
  }

  /**
   * The finished swap's summary: what was given and what was got (the two amounts of the swap, each with where it went), and the rows the data supports. The only rows are from an
   * Ethereum sweep's own result file (the amount left over that it sent, and the fee of that transfer); a row with no data is not made. null when an amount is not known.
   */
  function doneFacts(a, role, amt, swept, own, payload) {
    const asset = amt.asset || "ETH";
    const isErc20 = isErc20Asset(asset);
    const nativeCoin = nativeCoinOf(payload, null);
    const chainName = chainNameOf(payload, null);
    const profile = profileOf(payload, null);
    const G = AMOUNT_RE.exec(String((role === "alice" ? amt.noid : amt.eth) || ""));
    const T = AMOUNT_RE.exec(String((role === "alice" ? amt.eth : amt.noid) || ""));
    if (!G || !T) return null;
    const rows = [];
    const Ac = A();
    const L = LF();
    const prg = payload && payload.program && typeof payload.program === "object" ? payload.program : null;
    const lp = Ac.launch && Ac.launch.launchOf ? Ac.launch.launchOf(payload) : null;
    const st = prg && prg.settlement && typeof prg.settlement === "object" ? prg.settlement : null;
    const aliceOwnReached = isErc20 ? !!(swept.token_alice || (st && st.token_sweep_done)) : !!(swept.eth_alice || (st && st.sweep_done));
    const on = role === "alice" ? ["for the other person, on Parano1d", aliceOwnReached ? `sent to your own ${chainName} address` : `in this swap's own ${chainName} key`] : [`paid to the other person on ${chainName}`, own ? "sent to your own Parano1d address" : "on Parano1d"];
    // R7: the rate, the total fees, the time (from lib/settlement.js, read-only facts; a row with no data is not made)
    const rp = lp && L ? L.rateParts(lp.rate, profile) : null;
    if (rp) rows.push({ label: "Rate", value: rp.join("; ") });
    if (st && st.fees && Ac.launch) {
      const e = Ac.launch.ethTxt(st.fees.eth_wei);
      const n = Ac.launch.noidTxt(st.fees.noid_micro);
      const sh = typeof st.fees.share_bp === "number" && L ? L.pct(st.fees.share_bp) : null;
      if (e !== null && n !== null) rows.push({ label: "Network fees, total", value: `${e} ${nativeCoin} and ${n} NOID${sh ? ` (${sh} % of what you swapped)` : ""}` });
    } else if (st && !st.receipts_failed && st.receipts_pending > 0) rows.push({ label: "Network fees, total", value: "still reading one receipt" });
    if (st && Number.isFinite(st.time_min) && st.time_min > 0) rows.push({ label: "Time", value: `${st.time_min} min from your first deposit step to settled` });
    const tsw = isErc20 ? tokenSweepOf(a, role) : null;
    if (tsw) {
      const sent = tokenOf(tsw.amount, asset, tokenDecimalsOf(payload, null));
      const tfee = tsw.feeWei ? ethOf(tsw.feeWei, nativeCoin) : null;
      if (sent) rows.push({ label: role === "alice" ? `${asset} reached your address` : `Left over ${asset}, sent to you`, value: tsw.payout ? `${sent} to ${H.short(tsw.payout)}` : sent, ...(tsw.payout ? { copy: { value: tsw.payout, label: `${asset} payout address` } } : {}) });
      if (tfee) rows.push({ label: `Network fee of the ${asset} transfer`, value: tfee });
    }
    const sw = ethSweepOf(a, role);
    if (sw) {
      const left = ethOf(sw.valueWei, nativeCoin);
      const fee = sw.feeWei ? ethOf(sw.feeWei, nativeCoin) : null;
      // Alice's native sweep carries the swap's own native coin with the rest of her key; for ERC-20 swaps (and for Bob) the native sweep carries only leftover gas
      if (left) rows.push({ label: role === "alice" && !isErc20 ? "Reached your address" : "Left over, sent to you", value: sw.payout ? `${left} to ${H.short(sw.payout)}` : left, ...(sw.payout ? { copy: { value: sw.payout, label: "payout address" } } : {}) });
      if (fee) rows.push({ label: tsw ? `Network fee of the ${nativeCoin} transfer` : "Network fee of that transfer", value: fee });
    }
    // Alice's NOID wallet sweep, from the report lines the step printed (the amount that went to her address and the fee of that transfer)
    const ns = role === "alice" ? noidSweepOf(a) : null;
    if (ns) {
      const left = noidOf(ns.amount);
      const fee = noidOf(ns.fee);
      if (left) rows.push({ label: sw ? "Left over NOID, sent to you (confirming)" : "Left over, sent to you (confirming)", value: ns.payout ? `${left} to ${H.short(ns.payout)}` : left, ...(ns.payout ? { copy: { value: ns.payout, label: "NOID payout address" } } : {}) });
      if (fee) rows.push({ label: sw ? "Network fee of the NOID transfer" : "Network fee of that transfer", value: fee });
    }
    // Bob's leftover gas is swept by the program after the swap: until its marker exists (or ERC-20 dust is confirmed) the row says so (the amount is not known)
    if (role === "bob" && !swept.eth_bob && !sw && !(isErc20 && st && st.eth_sweep_dust)) rows.push({ label: `Left over ${nativeCoin}, sending to you (confirming)`, value: `to your own ${chainName} address` });
    // what the sweep could not send (too small to pay its own fee), from a wallet status read after the sweep (or confirmed ERC-20 dust)
    const leftWeiRow = st && st.left_wei && Ac.launch ? ethExactOf(st.left_wei) : null;
    if (leftWeiRow) rows.push({ label: "Left in this swap's key", value: `${leftWeiRow} ${nativeCoin}, too small to send back` });
    else if (isErc20 && st && st.eth_sweep_dust && !sw) rows.push({ label: "Left in this swap's key", value: `dust ${nativeCoin}, too small to send back` });
    // the two blocks are the swap itself, the approval's "after fees" figure is not counted again: this line says where the fees were taken from, with no figure of its own
    const note = role === "alice" ? (sw ? "The amounts above are the swap itself. What reached your address, after the fee of the last transfer, is below." : "The amounts above are the swap itself. Network fees were paid from the fee deposit.") : "The amounts above are the swap itself, before the Parano1d fee of your claim.";
    return { gave: { text: G[0], num: G[1], tic: G[2], on: on[0] }, got: { text: T[0], num: T[1], tic: T[2], on: on[1] }, rows, note };
  }

  /** The newest clean NOID wallet sweep that SENT (its own report lines in the job's output: the amount and the fee, and the address of its `target` line; the node has accepted it, which is not yet mined, so the row says confirming): { amount, fee, payout } in micro-NOID, or null. A sweep that found nothing, or was already done, has no such line. */
  function noidSweepOf(a) {
    const jobs = ((a && a.jobs) || []).filter((j) => j && j.id === "send-sweep-noid" && j.state === "done" && j.ok === true && j.exit_code === 0);
    for (let i = jobs.length - 1; i >= 0; i--) {
      const out = String(jobs[i].stdout || "");
      if (!/^wallet-sweep: outcome sent$/m.test(out)) continue;
      const am = /^wallet-sweep: amount_micronoid ([0-9]+)$/m.exec(out);
      const fe = /^wallet-sweep: fee_micronoid ([0-9]+)$/m.exec(out);
      const po = /^wallet-sweep: target (o1[0-9a-z]+)$/m.exec(out);
      if (am && fe) return { amount: am[1], fee: fe[1], payout: po ? po[1] : null };
    }
    return null;
  }

  /** The newest clean ERC-20 token sweep of this role that has a result file with its own figures: { amount, feeWei, payout }, or null. */
  function tokenSweepOf(a, role) {
    const jobs = ((a && a.jobs) || []).filter((j) => j && j.id === `send-sweep-token-${role}` && j.state === "done" && j.ok === true);
    for (let i = jobs.length - 1; i >= 0; i--) {
      const f = Array.isArray(jobs[i].files) ? jobs[i].files[0] : null;
      const s = f && f.summary && typeof f.summary === "object" ? f.summary : null;
      if (!s) continue;
      const ts = s.tokenSweep && typeof s.tokenSweep === "object" ? s.tokenSweep : null;
      if (ts && ts.skipped === true) continue;
      const sw = s.sweep && typeof s.sweep === "object" ? s.sweep : null;
      const amt = ts && ts.amount !== undefined ? ts.amount : s.tokenAmount !== undefined ? s.tokenAmount : sw && (sw.amount !== undefined ? sw.amount : sw.value);
      if (amt !== null && amt !== undefined && /^[0-9]+$/.test(String(amt)) && BigInt(amt) > 0n) {
        const feeRaw = ts && ts.feeWei !== undefined ? ts.feeWei : s.feeWei !== undefined ? s.feeWei : sw && sw.feeWei !== undefined ? sw.feeWei : null;
        const feeWei = feeRaw !== null && /^[0-9]+$/.test(String(feeRaw)) ? String(feeRaw) : null;
        const rawTo = typeof s.to === "string" && (!s.token || s.to.toLowerCase() !== String(s.token).toLowerCase()) ? s.to : null;
        const payout = (ts && typeof ts.payout === "string" ? ts.payout : null) || rawTo || (sw && typeof sw.payout === "string" ? sw.payout : null);
        return { amount: String(amt), feeWei, payout };
      }
    }
    return null;
  }

  /** The newest clean Ethereum sweep of this role that has a result file with its own figures: { valueWei, feeWei, payout }, or null. */
  function ethSweepOf(a, role) {
    const jobs = ((a && a.jobs) || []).filter((j) => j && j.id === `send-sweep-eth-${role}` && j.state === "done" && j.ok === true);
    for (let i = jobs.length - 1; i >= 0; i--) {
      const f = Array.isArray(jobs[i].files) ? jobs[i].files[0] : null;
      const s = f && f.summary && typeof f.summary === "object" ? f.summary : null;
      if (!s) continue;
      const es = s.ethSweep && typeof s.ethSweep === "object" ? s.ethSweep : null;
      if (es && es.skipped === true) continue;
      const sw = s.sweep && typeof s.sweep === "object" ? s.sweep : null;
      const valRaw = es && es.valueWei !== undefined ? es.valueWei : s.valueWei !== undefined ? s.valueWei : sw && sw.valueWei !== undefined ? sw.valueWei : null;
      if (valRaw !== null && /^[0-9]+$/.test(String(valRaw)) && BigInt(valRaw) > 0n) {
        const feeRaw = es && es.feeWei !== undefined ? es.feeWei : s.feeWei !== undefined ? s.feeWei : sw && sw.feeWei !== undefined ? sw.feeWei : null;
        const feeWei = feeRaw !== null && /^[0-9]+$/.test(String(feeRaw)) ? String(feeRaw) : null;
        const payout = (es && typeof es.payout === "string" ? es.payout : null) || (typeof s.to === "string" ? s.to : null) || (sw && typeof sw.payout === "string" ? sw.payout : null);
        return { valueWei: String(valRaw), feeWei, payout };
      }
    }
    return null;
  }

  /** Wei as ETH in plain units, exact (no rounding): "0.0000021". null for anything that is not a whole number. */
  function ethExactOf(wei) {
    try {
      const v = BigInt(wei);
      if (v < 0n) return null;
      const f = String(v % 10n ** 18n).padStart(18, "0").replace(/0+$/, "");
      return f ? `${v / 10n ** 18n}.${f}` : String(v / 10n ** 18n);
    } catch {
      return null;
    }
  }

  const sentence = (t) => {
    const v = String(t || "").trim();
    return v ? v.charAt(0).toUpperCase() + v.slice(1) + (/[.!?]$/.test(v) ? "" : ".") : "";
  };

  /**
   * The clock strip of the swap card (display only): the next deadline that matters for this role and phase, taken from the view model's own deadline rows (never counted anew), a zone
   * word, and whether the program is sending now or waiting on the chains. It never tells the person they may close the program. Returns null when there is nothing to show.
   */
  function clockOf(role, view, a, on, now, asset) {
    if (!view || view.status === "no-data" || !view.phase) return null;
    const quoteAsset = asset || "ETH";
    const id = view.phase.id;
    const rowOf = (rid) => (Array.isArray(view.deadlines) ? view.deadlines.find((d) => d.id === rid) : null);
    let label = null;
    let rid = null;
    let t = null;
    let own = false;
    let bobPassed = false;
    const pickFirst = (ids) => {
      for (const r of ids) {
        const tt = rowTime(view, r, now);
        if (tt) return { r, tt };
      }
      return null;
    };
    if (role === "alice" && (id === "funded" || id === "funding_final")) {
      const p = pickFirst(["d"]);
      if (p) ({ r: rid, tt: t } = p);
      label = "Your refund opens";
    } else if (role === "alice" && (id === "lock_seen" || id === "lock_final")) {
      const p = pickFirst(["reveal_start_by", "reveal_cutoff"]);
      if (p) ({ r: rid, tt: t } = p);
      label = "Reveal must start by";
      own = true;
    } else if (role === "bob" && id === "locked") {
      const tt = rowTime(view, "t_reveal", now);
      if (tt && tt.passed) {
        bobPassed = true;
        label = `Your ${quoteAsset} can be refunded`;
      } else if (tt) {
        rid = "t_reveal";
        t = tt;
        label = "The other person can reveal until";
      }
    } else if (role === "bob" && (id === "secret_seen" || id === "claim_submitted" || id === "claim_included")) {
      const tt = rowTime(view, "claim_target", now);
      if (tt) {
        rid = "claim_target";
        t = tt;
      }
      label = "Claim must be in a block by";
      own = true;
    }
    const row = rid ? rowOf(rid) : null;
    const secs = row && typeof row.seconds_left === "number" && Number.isFinite(row.seconds_left) ? row.seconds_left : t ? t.unix - now : null;
    const open = t && !t.passed && label && !bobPassed;
    // the person's own deadline (Alice's reveal, Bob's claim) has passed: say so, never "On track" (audit of 0.2.0, L-2)
    const ownPassed = !!(own && t && t.passed && label);
    const out = { label: open ? label : bobPassed || ownPassed ? label : null, at_unix: open ? t.unix : null, left_text: null, zone: "track", keep: null };
    if (open && secs !== null) {
      if (row && row.kind === "height" && typeof row.blocks_left === "number") out.left_text = `${row.blocks_left} blocks (about ${V().fmtDur(Math.max(0, secs))})`;
      else out.left_text = `${V().fmtDur(Math.max(0, secs))} left`;
    }
    if ((view.timeline && view.timeline.on_recovery === true) || bobPassed) out.zone = "refund";
    else if (ownPassed) out.zone = "passed";
    else if (open && own && secs !== null && secs <= 1800) out.zone = "danger";
    if (on) out.keep = a && a.busy && typeof a.busy === "object" ? "sending" : "waiting";
    // a finished swap with a leftover leg has no active deadline: never show "On track" even while autopilot is on (audit of 0.2.0, F-26)
    if (view.leftover === true && !out.label) return null;
    // nothing is running and no deadline is shown (a finished swap with a leftover leg): no "On track" chip (audit of 0.2.0, F-26)
    if (!out.label && !out.keep) return null;
    return out;
  }

  /**
   * The card's last line, from data the page already has: what the program is doing (the approval's own words), or that it is stopped on a step that needs an answer or is still running,
   * and how old the reading of the chains is. "Nothing for you to do." is added only when the card has no action, no step that needs an answer and no safety box of any kind.
   */
  function footOf(m, a, x, view, on, needs) {
    const Ac = A();
    const out = { doing: "", stopped: null, alert: false, read_age_s: null };
    const busy = a && a.busy && typeof a.busy === "object" ? a.busy : null;
    if (needs) out.stopped = "Stopped on this step until you answer";
    else if (busy) {
      const rec = (a.jobs || []).find((j) => j && j.job === busy.job);
      const label = (rec && rec.label) || stepName(busy.id);
      out.stopped = `${label}: ${Number.isFinite(busy.started_at) ? "started " + Ac.card.hhmm(busy.started_at) + ", " : ""}no result yet`;
    }
    if (m.unstarted === true) out.doing = "Nothing was sent. Nothing for you to do.";
    else if (m.kind === "done" || m.kind === "refund" || m.kind === "abort") out.doing = "The transaction ids are under Details, Receipts.";
    else {
      out.doing = on ? sentence(x && x.doing) || "The program is driving this swap." : "The program is not driving this swap.";
      const s = m.safety;
      const quiet = m.action.kind === "none" && !needs && !out.stopped && !s.loud.length && !s.alarms.length && !s.late && !s.held && !s.heldIntent && !s.job && !s.lockBy && !s.autopilot && !!(H && H.state && H.state.token) && !Ac.card.pendingLock(a);
      // a danger box on the card (the late claim, an alarm, the last step's failure) is never beside "Nothing for you to do", and the dot is the alarm colour, not the calm one
      out.alert = !!(s.late || s.alarms.length || s.loud.length || s.job);
      // (only while the program is driving: when it is not, "nothing for you to do" would be false, the person has to approve)
      if (quiet && on) out.doing += " Nothing for you to do.";
    }
    const tick = view && view.status !== "no-data" && view.header && view.header.tick;
    if (tick && Number.isFinite(tick.age_s)) out.read_age_s = tick.age_s;
    return out;
  }

  const firstLine = (t) => {
    const l = String(t || "").split("\n").map((x) => x.trim()).filter(Boolean).slice(-1)[0];
    return l ? (l.length > 200 ? l.slice(0, 200) + "…" : l) : null;
  };

  /** The words of a swap that ended before it started while its own wallet or key holds coins (or cannot be read): what it holds and how it comes back. Display only. */
  function unstartedHeldWords(u, role, Ac, asset, payload, view) {
    const a = asset || "ETH";
    const nativeCoin = nativeCoinOf(payload, view);
    const head = `This swap ended before it started: ${role === "alice" ? "the time to deposit has passed" : `the time to lock your ${a} has passed`} and nothing was locked.`;
    if (u.holds === "funds" && u.held) {
      const parts = [];
      const tokDec = tokenDecimalsOf(payload, view, u.held);
      const noid = u.held.noid_micronoid ? Ac.card.noidFigure(u.held.noid_micronoid) : null;
      const tok = isErc20Asset(a) && u.held.token_amount && Ac.card.tokenFigure ? Ac.card.tokenFigure(u.held.token_amount, tokDec) : null;
      const eth = u.held.eth_wei ? Ac.card.ethFigure(u.held.eth_wei) : null;
      if (noid) parts.push(`${noid} NOID`);
      if (tok) parts.push(`${tok} ${a}`);
      if (eth) parts.push(`${eth} ${nativeCoin}`);
      const what = parts.length ? parts.join(" and ") : "coins";
      return `${head} This swap's own ${role === "alice" && u.held.noid_micronoid ? "wallet and key hold" : "key holds"} about ${what}: that is yours. The program records the end of the swap on its next readings, and the step that sends it to your own address shows here then. Details lists the addresses.`;
    }
    return `${head} The program has no clean reading of this swap's wallet yet, so it cannot say that nothing was deposited. Read the deposit in Details.`;
  }

  function payloadHasSwapFile(payload, role, Ac) {
    return Ac.card.haveSwapFile(payload, role);
  }

  /** The tick's own fact that an Ethereum lock of this swap is open (not claimed, not refunded): the one thing that changes what an aborted Bob may say. */
  function openEthLock(payload, role) {
    const r = payload && payload.roles && payload.roles[role];
    const eth = r && r.tick && r.tick.eth;
    const lock = eth && eth.lock;
    return !!(lock && !lock.claimed && !lock.refunded && !eth.claimed && !eth.refunded);
  }

  /** The newest send step's result when it needs to be read: a warning, a refusal, a timeout, an exit code 1 of a send. null for a clean or a running one (the "still running" banner covers that). */
  function lastSendJob(a, now) {
    const C = A().card;
    const j = (a.jobs || []).filter((x) => x && C.SPEND_ORDER.includes(x.id)).slice(-1)[0];
    if (!j || j.state === "running") return null;
    const et = ET();
    const lines = [];
    const pushLine = (txt) => {
      if (txt && !lines.includes(txt)) lines.push(txt);
    };
    const code1 = j.state === "done" && j.exit_code === 1 && C.CODE1_IDS.includes(j.id);
    const mayHaveSent = Boolean(j.timed_out || code1 || (j.ok !== true && !j.nothing_sent));
    let autoRetry = false;
    let retryLabel = null;
    let failClosed = false;
    let tone = "danger";

    if (j.warning) {
      const wTr = et ? et.translate(j.warning, { now }) : null;
      pushLine(wTr ? wTr.summary : j.warning);
      if (wTr && wTr.failClosed) failClosed = true;
    }
    if (code1) {
      pushLine(C.CODE1_ADVICE);
      failClosed = true;
    }
    if (j.timed_out) {
      pushLine("The helper timed out here but may still have sent the transaction. Do not send it again: watch the next ticks.");
      failClosed = true;
    }
    if (j.ok !== true) {
      if (j.nothing_sent) {
        pushLine(`Refused, nothing sent (exit ${j.exit_code}).`);
        tone = "warn";
      } else if (!lines.length) {
        pushLine(`This step did not end cleanly${j.exit_code !== null && j.exit_code !== undefined ? ` (exit ${j.exit_code})` : ""}.`);
        failClosed = true;
      }
    }
    if (j.error) {
      if (et) {
        const retryAt = j.retry_at ?? j.retryAt ?? null;
        const nextRetryS = j.next_retry_s ?? j.nextRetryS ?? null;
        const secretMayBePublic =
          j.secret_may_be_public === true ||
          j.secretMayBePublic === true ||
          j.outcome === "secret_public_reverted" ||
          j.code === "SECRET_PUBLIC_REVERTED" ||
          ((j.id === "send-reveal" || j.id === "send-reveal-replace") &&
            /\bSECRET_PUBLIC_REVERTED\b|SECRET\s+(?:IS|MAY\s+BE)\s+PUBLIC|mined\s+and\s+reverted/i.test(String(j.error || "")));
        const tr = et.translate(j.error, {
          nothingSent: j.nothing_sent === true,
          mayHaveSent,
          timedOut: j.timed_out === true,
          secretMayBePublic,
          exitCode: j.exit_code,
          retryAt,
          nextRetryS,
          now,
        });
        pushLine(tr.summary);
        if (tr.failClosed || mayHaveSent) {
          failClosed = true;
          tone = "danger";
        } else {
          if (tr.autoRetry) {
            autoRetry = true;
            retryLabel = tr.retryLabel;
          }
          tone = tr.tone === "danger" ? "danger" : "warn";
        }
      } else {
        pushLine(j.error);
      }
    }
    if (failClosed) {
      autoRetry = false;
      retryLabel = null;
      tone = "danger";
    }
    return lines.length ? { label: j.label || j.id, lines, autoRetry, retryLabel, failClosed, tone } : null;
  }

  // ------------------------------------------------------------------ draw
  const coinTextClass = (p) => (p === "NOID" ? "c-noid" : p === "USDT" ? "c-usdt" : p === "USDC" ? "c-usdc" : p === "POL" ? "c-pol" : p === "BNB" ? "c-bnb" : p === "SOL" ? "c-sol" : "c-eth");
  const coinText = (s) => String(s).split(/\b(NOID|ETH|POL|BNB|SOL|USDT|USDC)\b/).map((p) => (p === "NOID" || p === "ETH" || p === "POL" || p === "BNB" || p === "SOL" || p === "USDT" || p === "USDC" ? H.el("span", { class: coinTextClass(p), text: p }) : p));

  const ic = (name) => (H && H.icon ? H.icon(name) : null);

  /** "Chains read 4 s ago": the age of the newest reading, from the view model's own figure. */
  const readText = (age) => `Chains read ${V().fmtDur(age)} ago`;

  const CLOCK_ZONE = { track: "On track", refund: "Refund path", danger: "Under 30 minutes", passed: "Deadline passed" };
  function clockLine(m) {
    const c = m.clock;
    if (!c) return null;
    const p = H.el("p", { class: "sc-clock" });
    p.appendChild(H.el("span", { class: "chip " + c.zone, text: CLOCK_ZONE[c.zone] || CLOCK_ZONE.track }));
    if (c.label) {
      p.appendChild(H.el("span", { class: "when", text: [c.label, c.at_unix ? "about " + A().card.hhmm(c.at_unix) : null, c.left_text].filter(Boolean).join(" · ") }));
    }
    if (c.keep) {
      p.appendChild(H.el("span", { class: "keep" + (c.keep === "sending" ? " sending" : ""), text: c.keep === "sending" ? "Sending now · do not close the program" : "Waiting on the chains · keep the program open" }));
    }
    return p;
  }

  function footLine(m) {
    const f = m.foot;
    if (!f) return null;
    const p = H.el("p", { class: "sc-foot" }, H.el("span", { class: "live" + (f.stopped ? " stop" : "") + (f.alert ? " alert" : ""), text: f.stopped || f.doing }));
    if (f.read_age_s !== null) p.appendChild(H.el("span", { class: "right", text: readText(f.read_age_s) }));
    return p;
  }

  /** Once a second, from the page's clock: updates the age in the foot and any live finality progress bar on the card. */
  function tick(view) {
    if (typeof document === "undefined" || !view) return;
    const foot = document.querySelector(".sc-foot");
    const n = foot ? foot.querySelector(".right") : null;
    const t = view.status !== "no-data" && view.header && view.header.tick;
    if (n && t && Number.isFinite(t.age_s)) n.textContent = readText(t.age_s);
    const finBox = document.querySelector(".pg-fin");
    if (finBox && lastFinCtx && view.status !== "no-data") {
      const now = typeof H.nowS === "function" ? H.nowS() : Math.floor(Date.now() / 1000);
      const fin = finalityProgress(lastFinCtx.payload, view, lastFinCtx.role, now);
      if (fin) {
        const bar = finBox.querySelector(".pg-finbar");
        const det = finBox.querySelector(".pg-fin-detail");
        if (bar) {
          bar.setAttribute("value", String(fin.value));
          bar.setAttribute("max", String(fin.max));
          bar.setAttribute("aria-label", `${fin.label}: ${fin.detail}`);
        }
        if (det) det.textContent = fin.detail;
      }
    }
  }

  /** Maps the card's stage and engine phase to the unified 4-step milestone index (0..3 active, 4 all complete). */
  function milestoneIndex(m) {
    if (!m) return 0;
    if (m.stage < 0) return 0;
    if (m.kind === "done" || m.kind === "refund" || m.kind === "abort") return 4;
    if (m.stage <= STAGE_AT.approve) return 0;
    if (m.stage === STAGE_AT.deposit) return 1;
    const ph = m.view && m.view.phase && typeof m.view.phase.id === "string" ? m.view.phase.id : null;
    if (ph === "created" || ph === "received" || ph === "funding_submitted") return 1;
    if (ph === "funded" || ph === "funding_final" || ph === "lock_submitted" || ph === "lock_seen" || ph === "lock_final" || ph === "locked" || ph === "reveal_submitted") return 2;
    if (ph === "revealed" || ph === "secret_seen" || ph === "claim_submitted" || ph === "claim_included" || ph === "refund_submitted" || ph === "refund_included" || ph === "refund_mined") return 3;
    if (m.stage >= STAGE_AT.done) return m.sweepPending === true ? 3 : 4;
    return 2;
  }

  // Note: AlicePhase::Lost ("lost") intentionally routes to unplaced/look() (m.stage = -1), not abort/refund.
  const STOPPED_REVEAL_PHASES = new Set(["reveal_submitted", "revealed", "secret_seen", "claim_submitted", "claim_included"]);
  const STOPPED_FUNDED_PHASES = new Set(["funding_submitted", "funded", "funding_final", "lock_submitted", "lock_seen", "lock_final", "locked", "refund_submitted", "refund_included", "refund_mined", "refunded"]);
  const STOPPED_REVEAL_TL = new Set(["reveal_sent", "revealed", "secret_seen", "claim_sent", "claim_included"]);
  const STOPPED_FUNDED_TL = new Set(["funded", "funding_final", "lock_sent", "lock_seen", "lock_final", "locked"]);
  const STOPPED_BOB_FUNDED_TL = new Set(["lock_sent", "lock_seen", "lock_final", "locked"]);

  /** Derives which milestone index (0..3) a stopped/aborted/refunded swap actually reached before stopping (never marking unreached steps green). */
  function stoppedMilestone(m) {
    if (!m) return -1;
    if (m.kind !== "abort" && m.kind !== "refund") return -1;
    if (m.unstarted || m.stage < 0) return 0;
    const v = m.view || null;
    const isAlice = m.role === "alice";
    const phaseId = v && v.phase && typeof v.phase.id === "string" ? v.phase.id : null;
    const receipts = v && Array.isArray(v.receipts) ? v.receipts : [];
    const tlMain = v && v.timeline && Array.isArray(v.timeline.main) ? v.timeline.main : [];
    // M10: NOID coins_at_contract and NOID funding receipts reflect Alice's leg only — never mark Bob's "2. Fund & Lock" green on pre-lock abort.
    const hasContractCoins =
      isAlice && !!(v && v.coins_at_contract && Array.isArray(v.coins_at_contract.instances) && v.coins_at_contract.instances.length > 0);

    const hasRevealOrClaim =
      (phaseId !== null && STOPPED_REVEAL_PHASES.has(phaseId)) ||
      (v && v.secret_may_be_public === true) ||
      receipts.some((r) => r && (r.kind === "claim_tx" || r.kind === "claim_pending" || (r.group === "Helper output" && /^claim\b/i.test(String(r.label || ""))))) ||
      tlMain.some((n) => n && n.state === "done" && STOPPED_REVEAL_TL.has(n.id));
    if (hasRevealOrClaim) return 3;

    const hasFundingOrLock =
      m.kind === "refund" ||
      (phaseId !== null && STOPPED_FUNDED_PHASES.has(phaseId)) ||
      hasContractCoins ||
      receipts.some(
        (r) =>
          r &&
          ((isAlice && (r.kind === "instance" || r.kind === "noid_tx" || r.kind === "noid_pending")) ||
            r.kind === "lock_id" ||
            r.kind === "lock_tx" ||
            r.kind === "refund_tx" ||
            (r.group === "Helper output" && /^(?:lock|refund)\b/i.test(String(r.label || "")))),
      ) ||
      tlMain.some((n) => n && n.state === "done" && (isAlice ? STOPPED_FUNDED_TL.has(n.id) : STOPPED_BOB_FUNDED_TL.has(n.id)));
    if (hasFundingOrLock) return 2;

    return 1;
  }

  function stepper(m) {
    const idx = milestoneIndex(m);
    const stoppedAt = stoppedMilestone(m);
    const wrap = H.el("div", { class: stoppedAt >= 0 ? "sc-stepper is-stopped" : "sc-stepper", role: "list", "aria-label": "Swap milestones" });
    MILESTONES.forEach((step, i) => {
      let state;
      if (stoppedAt >= 0) {
        state = i < stoppedAt ? "is-done" : i === stoppedAt ? "is-stopped" : "is-todo";
      } else if (m && m.stage < 0) {
        state = "is-todo";
      } else {
        state = i < idx ? "is-done" : i === idx ? "is-now" : "is-todo";
      }
      wrap.appendChild(
        H.el(
          "div",
          { class: `sc-step ${state}`, role: "listitem", dataset: { step: String(step.num), milestone: step.id } },
          H.el("span", { class: "sc-step-num", "aria-hidden": "true", text: state === "is-done" ? "✓" : state === "is-stopped" ? "×" : String(step.num) }),
          H.el("span", { class: "sc-step-lbl", text: `${step.num}. ${step.label}` }),
          H.el("span", { class: "sr-only", text: state === "is-done" ? " (done)" : state === "is-now" ? " (current)" : state === "is-stopped" ? " (stopped)" : " (upcoming)" })
        )
      );
    });
    return wrap;
  }

  const finInt = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null);
  const finGroup = (n) => (typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") : String(n));
  const finEta = (sec) => {
    if (!Number.isFinite(sec) || sec <= 0) return "Finalizing now…";
    if (sec < 60) return "< 1 min left";
    return `~${Math.ceil(sec / 60)} min left`;
  };

  /**
   * Computes live finality progress data for `<progress class="pg-finbar">` during NOID `funded` and ETH/EVM `lock_seen`.
   * Display only: never decides finality or enables any action.
   */
  function finalityProgress(payload, view, role, now) {
    const r = role === "bob" ? "bob" : "alice";
    const tickObj = payload && payload.roles && payload.roles[r] && payload.roles[r].tick ? payload.roles[r].tick : null;
    const phase = (view && view.phase && typeof view.phase.id === "string" ? view.phase.id : null) || (tickObj && typeof tickObj.phase_after === "string" ? tickObj.phase_after : null);
    if (phase !== "funded" && phase !== "lock_seen") return null;
    const swapId = (H && H.state && H.state.swap) || (payload && payload.program && payload.program.swap) || "swap";
    const key = `${swapId}|${phase}`;
    const nowS = Number.isFinite(now) ? now : Math.floor(Date.now() / 1000);

    if (phase === "funded") {
      const noid = (tickObj && tickObj.noid) || {};
      const hdrNoid = view && view.header && view.header.noid ? view.header.noid : null;
      const tip = finInt(hdrNoid && hdrNoid.tip_estimate !== null && hdrNoid.tip_estimate !== undefined ? hdrNoid.tip_estimate : noid.tip);
      if (tip === null) return null;
      const totalBlocks = finInt(noid.b_final) && noid.b_final > 0 ? noid.b_final : 18;
      let startHeight = finInt(noid.funding_height);
      if (startHeight === null && noid.confirmed_tx) startHeight = finInt(noid.confirmed_tx.height);
      if (startHeight === null && noid.instance) startHeight = finInt(noid.instance.funding_height ?? noid.instance.height);
      if (startHeight === null && tickObj && Array.isArray(tickObj.events)) {
        const ev = tickObj.events.find((e) => e && typeof e === "object" && (e.event === "noid_instance_seen" || e.event === "funding_seen"));
        if (ev) startHeight = finInt(ev.height ?? ev.tip);
      }
      if (startHeight === null) {
        const prev = finSeen.get(key);
        if (prev && Number.isFinite(prev.startHeight)) startHeight = prev.startHeight;
        else {
          startHeight = tip;
          finSeen.set(key, { startHeight, startAt: nowS });
        }
      }
      const confirmed = Math.max(0, Math.min(totalBlocks, tip - startHeight));
      const remaining = Math.max(0, totalBlocks - confirmed);
      const blockSec = (V() && Number.isFinite(V().BLOCK_S) ? V().BLOCK_S : 30);
      const eta = finEta(remaining * blockSec);
      return {
        kind: "noid",
        label: "Parano1d finality",
        value: confirmed,
        max: totalBlocks,
        detail: `${confirmed} / ${totalBlocks} blocks · ${eta}`,
      };
    }

    // phase === "lock_seen" (Ethereum / EVM finality wait)
    const eth = (tickObj && tickObj.eth) || {};
    const hdrEth = view && view.header && view.header.eth ? view.header.eth : null;
    const lockBlock = eth.lock ? finInt(eth.lock.block_number) : null;
    const finalized = finInt(eth.finalized_block !== undefined && eth.finalized_block !== null ? eth.finalized_block : hdrEth && hdrEth.finalized);
    const profKey = profileOf(payload, view);
    const finChainName = chainNameOf(payload, view);
    const lf = LF();
    const finSec = lf && profKey && lf.PROFILES && lf.PROFILES[profKey] && Number.isFinite(lf.PROFILES[profKey].eth_finality_s) ? lf.PROFILES[profKey].eth_finality_s : 1140;
    const BLOCK_SEC_BY_PROFILE = { base: 2, optimism: 2, arbitrum: 0.25, polygon: 2, bsc: 3 };
    const blockSec = Object.prototype.hasOwnProperty.call(BLOCK_SEC_BY_PROFILE, profKey) ? BLOCK_SEC_BY_PROFILE[profKey] : finSec <= 360 ? 3 : 12;

    if (finalized !== null && lockBlock !== null && lockBlock > 0) {
      const prev = finSeen.get(key);
      let startFin = prev && Number.isFinite(prev.startFin) ? prev.startFin : null;
      if (startFin === null) {
        startFin = finalized;
        finSeen.set(key, { startFin, maxFin: finalized, startAt: nowS });
      }
      const shownFin = Math.max(prev && Number.isFinite(prev.maxFin) ? prev.maxFin : finalized, finalized);
      if (shownFin !== (prev && prev.maxFin)) finSeen.set(key, { startFin, maxFin: shownFin, startAt: (prev && prev.startAt) || nowS });
      const nominalSpan = Math.max(1, Math.round(finSec / blockSec));
      const span = Math.max(nominalSpan, lockBlock - startFin, lockBlock - shownFin, 1);
      const blocksLeft = Math.max(0, lockBlock - shownFin);
      const done = Math.max(0, Math.min(span, span - blocksLeft));
      const pct = Math.max(0, Math.min(100, Math.round((done / span) * 100)));
      const eta = finEta(Math.min(finSec, blocksLeft * blockSec));
      return {
        kind: "eth",
        label: `${finChainName} finality`,
        value: done,
        max: span,
        detail: `Finalized block ${finGroup(shownFin)} / ${finGroup(lockBlock)} · ~${pct}% · ${eta}`,
      };
    }

    // Fallback when block numbers are absent: elapsed finality time against the profile finality window.
    const prev = finSeen.get(key);
    let startAt = prev && Number.isFinite(prev.startAt) ? prev.startAt : null;
    if (startAt === null) {
      startAt = finInt(eth.observed_at) ?? nowS;
      finSeen.set(key, { startAt });
    }
    const elapsed = Math.max(0, nowS - startAt);
    const pct = Math.max(0, Math.min(99, Math.round((elapsed / Math.max(1, finSec)) * 100)));
    const eta = finEta(Math.max(0, finSec - elapsed));
    return {
      kind: "eth",
      label: `${finChainName} finality`,
      value: pct,
      max: 100,
      detail: `Finality progress: ~${pct}% · ${eta}`,
    };
  }

  function finalityBar(fin) {
    if (!fin) return null;
    return H.el(
      "div",
      { class: `pg-fin pg-fin-${fin.kind}`, role: "status", "aria-label": fin.label },
      H.el("div", { class: "pg-fin-head" }, H.el("span", { class: "pg-fin-label", text: fin.label }), H.el("span", { class: "pg-fin-detail", text: fin.detail })),
      H.el("progress", { class: "pg-finbar", value: String(fin.value), max: String(fin.max), "aria-label": `${fin.label}: ${fin.detail}` })
    );
  }

  function progress(m) {
    const stoppedAt = m && m.stage >= 0 ? (m.kind === "abort" ? STAGE_AT.swap : m.kind === "refund" ? STAGE_AT.done : -1) : -1;
    const ol = H.el("ol", { class: stoppedAt >= 0 ? "sc-progress is-stopped" : "sc-progress", "aria-label": "Progress of this swap" });
    PROGRESS.forEach((name, i) => {
      let st;
      if (stoppedAt >= 0) {
        st = i < stoppedAt ? "done" : i === stoppedAt ? "stopped" : "todo";
      } else {
        st = m.stage < 0 ? "todo" : i < m.stage ? "done" : i === m.stage ? (m.kind === "done" ? "done" : "now") : "todo";
      }
      // an approval that lapsed in flight is asked for again: Approve is not done, though the swap is further on
      // (it is drawn with the "needs you" ring, not hollow, so that the line reads as one rail: the swap is on, and this is what it waits for)
      const lapsed = m.kind === "approve" && i === STAGE_AT.approve && m.stage > i;
      if (lapsed) st = "todo";
      ol.appendChild(H.el("li", { class: st, "aria-current": st === "now" ? "step" : null, dataset: lapsed ? { due: "1" } : null }, st === "done" ? H.el("span", { class: "tick", "aria-hidden": "true", text: "✓ " }) : null, name, H.el("span", { class: "sr-only", text: st === "done" ? " (done)" : st === "now" ? " (now)" : st === "stopped" ? " (stopped)" : lapsed ? " (needs you)" : " (not yet)" })));
    });
    return ol;
  }

  const NOTICE_INFO = "This version has a security notice. This swap was made before it and can go on. Nothing of yours is locked yet, so you can still stop here.";
  const NOTICE_PAUSED = "Paused in this version by a signed security notice (see Your swaps). Nothing was sent; you can leave this swap as it is or remove it.";
  let lateAnnounced = null; // the late box says role="alert" on its first draw only: a redraw does not announce it again

  /** R5: Bob's NOID claim is late: a danger box in three parts (no "I have dealt with it": it goes away when the claim is in a block). */
  function lateBox(late, asset) {
    const a = asset || "ETH";
    const swap = H && H.state ? H.state.swap || "" : "";
    const key = `${swap}|${late.first_tip}|${late.phase}`;
    const first = lateAnnounced !== key;
    lateAnnounced = key;
    const ended = (t) => (/[.!?]$/.test(t) ? t : t + ".");
    const what = (late.phase === "secret_seen" ? `The other person took the ${a} ${late.blocks} blocks ago. Your program has not got your NOID claim into a block yet.` : `The other person took the ${a} ${late.blocks} blocks ago. Your claim was sent but is not in a block yet.`) + (late.engine ? ` The program says: ${ended(late.engine)}` : "");
    const coins = late.target ? `Not safe yet. The claim must be in a block before about ${A().card.hhmm(late.target.unix)}. After that, the other person can take the NOID back and you lose the ${a}.` : "Not safe yet.";
    const steps = ["Keep this computer on and the program open.", "Check the top bar: Parano1d must say connected. If the Parano1d wallet app is closed, start it.", "If the claim is still not in a block in 10 minutes, have it closed from a second computer: Menu, Help, Close a swap from a second computer. That close can only pay your own address."];
    return H.el(
      "div",
      { class: "alarm danger big late-claim", role: first ? "alert" : null, "aria-label": "Your NOID claim is late" },
      ic("alert"),
      H.el("span", { class: "lv", text: "Late" }),
      H.el("span", { class: "tx" }, H.el("strong", { text: "Your NOID claim is late" }), H.el("dl", { class: "need3" }, H.el("dt", { text: "What happened" }), H.el("dd", { text: what }), H.el("dt", { text: "Your coins" }), H.el("dd", { text: coins }), H.el("dt", { text: "What to do" }), H.el("dd", {}, H.el("ol", {}, ...steps.map((t) => H.el("li", { text: t }))))))
    );
  }

  // ------------------------------------------------------------------ Record a close made elsewhere
  const RC_HELP = "The program asks the Parano1d node about this transaction and records it only if it is the close of this swap, paid to your address, and final (about 18 blocks, 9 minutes, after it is mined). Nothing is sent.";
  const RC_SHAPE = "A transaction id is 64 characters, 0 to 9 and a to f. Copy it whole from the second computer.";
  let rcDialog = null;

  /** What the person pasted, in the form the request takes: no spaces around or inside, lower case. The server checks the shape again. */
  const rcNormalise = (v) => String(v || "").replace(/\s+/g, "").toLowerCase();
  const rcShapeOk = (t) => /^(?:0x)?[0-9a-f]{64}$/.test(t);

  function closeRecordClose() {
    if (!rcDialog) return;
    try {
      rcDialog.close();
    } catch {
      /* already closed */
    }
    rcDialog.remove();
    rcDialog = null;
  }

  /** The one request of this file. Resolves { ok, status, json }; a network failure is status 0 with no body. */
  async function rcPost(swapId, txid) {
    try {
      const r = await fetch("/api/record-close", { method: "POST", cache: "no-store", headers: { "content-type": "application/json", "x-swap-token": (H.state && H.state.token) || "" }, body: JSON.stringify({ swap: swapId, txid }) });
      const json = await r.json().catch(() => ({}));
      return { ok: r.ok, status: r.status, json: json && typeof json === "object" ? json : {} };
    } catch {
      return { ok: false, status: 0, json: {} };
    }
  }

  /** The dialog: one field, the plain line, and the tool's own reason in words when it refuses. Nothing is asked of the node before the button is pressed. */
  function openRecordClose(opener) {
    closeRecordClose();
    const swapId = (H.state && H.state.swap) || "";
    const dlg = document.createElement("dialog");
    dlg.className = "confirm neutral";
    dlg.setAttribute("aria-labelledby", "rc-title");
    const out = H.el("div", { id: "rc-out", class: "rc-out", role: "status", "aria-live": "polite" });
    const clear = () => {
      while (out.firstChild) out.removeChild(out.firstChild);
    };
    const label = H.el("label", { class: "typed-label", for: "rc-txid", text: "Close transaction id" });
    const input = H.el("input", { type: "text", id: "rc-txid", autocomplete: "off", spellcheck: "false", "aria-describedby": "rc-help rc-out" });
    // the field shows 64 digits only in part, so what was read is repeated below it in groups of eight (the same text the request will carry; a screen reader has the field)
    const echo = H.el("p", { class: "plain mono rc-echo", "aria-hidden": "true" });
    input.addEventListener("input", () => {
      const t = rcNormalise(input.value);
      echo.textContent = t ? "As read: " + t.replace(/(.{8})(?=.)/g, "$1 ") : "";
    });
    const btn = (label, onclick, primary) => H.el("button", { type: "button", class: "btn sm" + (primary ? " primary" : ""), onclick }, label);
    const done = (focusTo) => {
      closeRecordClose();
      try {
        if (focusTo && focusTo.focus) focusTo.focus();
      } catch {
        /* the card was drawn again */
      }
    };
    const cancelBtn = btn("Cancel", () => done(opener), false);
    const go = btn(
      "Record the close",
      async () => {
        const t = rcNormalise(input.value);
        clear();
        if (!rcShapeOk(t)) {
          out.appendChild(H.el("p", { class: "attn", role: "alert", text: t ? RC_SHAPE : "Paste the transaction id of the close. " + RC_SHAPE }));
          input.focus();
          return;
        }
        go.disabled = true;
        input.disabled = true;
        out.appendChild(H.el("p", { class: "plain", text: "Asking the Parano1d node…" }));
        const r = await rcPost(swapId, t);
        clear();
        if (r.ok && r.json.recorded === true) {
          // recorded: the page's next reading shows the swap's new state
          input.hidden = true;
          label.hidden = true;
          echo.hidden = true;
          go.hidden = true;
          cancelBtn.textContent = "Close";
          out.appendChild(H.el("p", { class: "plain give-get", text: "Recorded. The swap file now holds this close; this page shows the swap's new state now." }));
          cancelBtn.focus();
          // the page loads the swap again at once (it does not wait for the next poll)
          try {
            if (typeof H.reload === "function") await H.reload(true);
          } catch {
            /* the next poll shows it */
          }
          return;
        }
        const box = H.el("div", { class: "attn", role: "alert" }, H.el("p", { text: r.status === 0 ? "The program could not be reached. Nothing was recorded." : r.json.error || "The program did not record this close. The swap was not changed." }));
        const lines = Array.isArray(r.json.lines) ? r.json.lines.filter((l) => typeof l === "string" && l) : [];
        if (lines.length) box.appendChild(H.el("ul", { class: "fold-list rc-why", "aria-label": "The tool's reason" }, ...lines.map((l) => H.el("li", { text: plainEngine(l) }))));
        // a close that is not final yet is the one refusal that has a next step
        if (lines.some((l) => /not final yet/i.test(l))) box.appendChild(H.el("p", { class: "rc-next", text: "Try again once it is final." }));
        out.appendChild(box);
        input.disabled = false;
        go.disabled = false;
        input.focus();
      },
      true
    );
    dlg.appendChild(
      H.el(
        "div",
        { class: "confirm-body" },
        H.el("h2", { id: "rc-title", text: "Record a close made elsewhere" }),
        H.el("p", { class: "plain", id: "rc-help", text: RC_HELP }),
        label,
        input,
        echo,
        out,
        H.el("div", { class: "row end" }, cancelBtn, go)
      )
    );
    dlg.addEventListener("cancel", () => {
      rcDialog = null;
      try {
        if (opener && opener.focus) opener.focus();
      } catch {
        /* the card was drawn again */
      }
    });
    document.body.appendChild(dlg);
    rcDialog = dlg;
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    input.focus();
  }

  /** The quiet action under the card (Bob, a card that needs a look or a late claim): a ghost button that opens the dialog. Drawn disabled with its reason while another step runs or the key is lost. */
  function recordCloseArea(m, payload) {
    if (!m.recordClose || !payload || !payload.actions) return null;
    const busy = !!payload.actions.busy;
    const noKey = !(H.state && H.state.token);
    const why = noKey ? "The page has lost its key: reload it." : busy ? "Another step of this swap is running. Try again when it ends." : null;
    const b = H.el("button", { type: "button", class: "btn sm ghost", disabled: why ? true : null, "aria-describedby": "rc-why", title: why }, "Record a close made elsewhere");
    b.addEventListener("click", () => openRecordClose(b));
    return H.el("div", { class: "sc-record" }, b, H.el("p", { class: "why dim", id: "rc-why", text: why || "Use it when the NOID contract was closed from another computer." }));
  }

  // ------------------------------------------------------------------ Remove a swap that has not started (0.4.1)
  const RM_HELP = "This swap has not started: the program sent nothing for it. Removing it takes it off your list.";
  const RM_KEPT = (id) => `Nothing is deleted. The swap's folder, with the swap's own key, is kept on this computer in the ".ended" folder inside the program's runs folder, under the name ${id}. If you ever find that you sent coins to this swap's address, move that folder back into the runs folder and start the program again: the swap opens again, with its key.`;
  const RM_WALLET = "I have not sent any coins to this swap's own address.";
  let rmDialog = null;
  function closeRemoveSwap() {
    if (!rmDialog) return;
    try {
      rmDialog.close();
    } catch {
      /* already closed */
    }
    rmDialog.remove();
    rmDialog = null;
  }

  /** The confirm dialog. The request is made by the button only; the server checks the swap again and refuses, in its own words, when it is no longer one that has not started. */
  function openRemoveSwap(opener, wallet) {
    closeRemoveSwap();
    const swapId = (H.state && H.state.swap) || "";
    const dlg = document.createElement("dialog");
    dlg.className = "confirm neutral";
    dlg.setAttribute("aria-labelledby", "rm-title");
    const out = H.el("div", { id: "rm-out", class: "rc-out", role: "status", "aria-live": "polite" });
    const btn = (label, onclick, primary) => H.el("button", { type: "button", class: "btn sm" + (primary ? " primary" : ""), onclick }, label);
    const done = (focusTo) => {
      closeRemoveSwap();
      try {
        if (focusTo && focusTo.focus) focusTo.focus();
      } catch {
        /* the card was drawn again */
      }
    };
    const cancelBtn = btn("Keep this swap", () => done(opener), false);
    // when the swap's own wallet is in its folder the program cannot read what it holds before a swap file exists: the button waits for the person's word
    const tick = wallet ? H.el("input", { type: "checkbox", id: "rm-wallet", "aria-describedby": "rm-help" }) : null;
    const tickRow = tick ? H.el("label", { class: "ack", for: "rm-wallet" }, tick, " " + RM_WALLET) : null;
    const go = btn(
      "Remove this swap",
      async () => {
        while (out.firstChild) out.removeChild(out.firstChild);
        go.disabled = true;
        cancelBtn.disabled = true;
        const PG = window.NoidProgram;
        let r;
        try {
          r = PG && typeof PG.removeSwap === "function" ? await PG.removeSwap(swapId, !!(tick && tick.checked)) : { ok: false, status: 0, json: {} };
        } catch {
          r = { ok: false, status: 0, json: {} };
        }
        if (r.ok && r.json && r.json.removed === true) {
          closeRemoveSwap();
          // the swap is gone: the page goes back to the list and reads it again
          try {
            if (typeof H.leaveToList === "function") await H.leaveToList();
            else if (typeof H.reload === "function") await H.reload(true);
          } catch {
            /* the next poll shows the list */
          }
          return;
        }
        out.appendChild(H.el("p", { class: "attn", role: "alert", text: r.status === 0 ? "The program could not be reached. Nothing was removed." : (r.json && r.json.error) || "The swap was not removed." }));
        go.hidden = true;
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Close";
        cancelBtn.focus();
      },
      true
    );
    if (tick) {
      go.disabled = true;
      tick.addEventListener("change", () => {
        go.disabled = !tick.checked;
      });
    }
    dlg.appendChild(H.el("div", { class: "confirm-body" }, H.el("h2", { id: "rm-title", text: "Remove this swap?" }), H.el("p", { class: "plain", id: "rm-help", text: RM_HELP }), H.el("p", { class: "plain", id: "rm-kept", text: RM_KEPT(swapId) }), tickRow, out, H.el("div", { class: "row end" }, cancelBtn, go)));
    dlg.addEventListener("cancel", () => {
      rmDialog = null;
      try {
        if (opener && opener.focus) opener.focus();
      } catch {
        /* the card was drawn again */
      }
    });
    document.body.appendChild(dlg);
    rmDialog = dlg;
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    cancelBtn.focus();
  }

  /** The quiet action under the card of a swap that has not started: drawn only when the program says it provably never began (`program.removable`), disabled with its reason while a step runs or the key is lost. */
  function removeSwapArea(payload) {
    const p = payload && payload.program;
    if (!p || p.removable !== true || !payload.actions) return null;
    const busy = !!payload.actions.busy;
    const noKey = !(H.state && H.state.token);
    const why = noKey ? "The page has lost its key: reload it." : busy ? "A step of this swap is running. Try again when it ends." : null;
    const b = H.el("button", { type: "button", id: "sc-remove", class: "btn sm ghost", disabled: why ? true : null, "aria-describedby": "rm-why", title: why }, "Remove this swap…");
    b.addEventListener("click", () => openRemoveSwap(b, p.removable_wallet === true));
    return H.el("div", { class: "sc-record sc-remove" }, b, H.el("p", { class: "why dim", id: "rm-why", text: why || "This swap has not started. You can take it off your list." }));
  }

  // ------------------------------------------------------------------ Swap backup status & controls (never drawn in practice mode)
  function fmtBackupClock(isoStr) {
    if (typeof isoStr !== "string" || !isoStr) return "";
    const ms = Date.parse(isoStr);
    if (!Number.isFinite(ms)) return "";
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  /**
   * Renders the swap backup status & action buttons when `payload.program.backup` is present (real program swaps only;
   * practice payloads never carry `program.backup`, so zero backup controls ever appear in practice mode).
   * Requests go through window.NoidProgram so stagecard.js keeps its single fetch boundary.
   */
  function backupBlock(payload) {
    const b = payload && payload.program && payload.program.backup && typeof payload.program.backup === "object" ? payload.program.backup : null;
    if (!b || typeof b.state !== "string") return null;
    const swapId = (H.state && H.state.swap) || "";
    const noKey = !(H.state && H.state.token);
    const out = H.el("div", { class: "sc-backup-msg", role: "status", "aria-live": "polite" });
    const wrap = H.el("section", { class: "sc-backup", id: "sc-backup", "aria-label": "Swap backup" });

    const doSave = async (autoRefresh, btn) => {
      const PG = window.NoidProgram;
      if (!PG || typeof PG.saveBackup !== "function") return;
      if (btn) btn.disabled = true;
      out.textContent = "";
      let r;
      try {
        r = await PG.saveBackup(swapId, autoRefresh);
      } catch {
        r = { ok: false, json: {} };
      }
      if (btn) btn.disabled = false;
      if (!r.ok) out.textContent = (r.json && r.json.error) || "Could not save the backup.";
      else if (r.json && (r.json.saved === true || r.json.status === "saved") && typeof H.reload === "function") await H.reload(true);
    };

    const doUpdate = async (btn) => {
      const PG = window.NoidProgram;
      if (!PG || typeof PG.updateBackup !== "function") return;
      if (btn) btn.disabled = true;
      out.textContent = "";
      let r;
      try {
        r = await PG.updateBackup(swapId);
      } catch {
        r = { ok: false, json: {} };
      }
      if (btn) btn.disabled = false;
      if (!r.ok) out.textContent = (r.json && r.json.error) || "Could not update the backup.";
      else if (typeof H.reload === "function") await H.reload(true);
    };

    if (b.state === "not_needed") {
      wrap.appendChild(H.el("p", { class: "plain dim", text: "This swap is over. You can delete its backup file once your coins have reached your own payout addresses (a NOID sweep counts once it is mined)." }));
      return wrap;
    }

    if (b.state === "none") {
      const cb = H.el("input", { type: "checkbox", id: "bk-auto-refresh", checked: keepChoice.has(swapId) ? keepChoice.get(swapId) === true : true });
      cb.addEventListener("change", () => keepChoice.set(swapId, cb.checked === true));
      const saveBtn = H.el("button", { type: "button", class: "btn sm primary", id: "bk-save", disabled: noKey ? true : null }, "Save a backup");
      saveBtn.addEventListener("click", () => doSave(cb.checked === true, saveBtn));
      wrap.appendChild(H.el("h3", { class: "sc-backup-head", text: "Save a backup of this swap" }));
      wrap.appendChild(
        H.el("p", {
          class: "plain",
          text: "If this computer breaks, the backup and your recovery code bring this swap back on another computer. Save it on a USB stick or in a cloud folder.",
        })
      );
      wrap.appendChild(H.el("label", { class: "ack", for: "bk-auto-refresh" }, cb, " Keep this file up to date"));
      wrap.appendChild(H.el("p", { class: "plain dim", text: "The program updates the file by itself whenever the swap moves on." }));
      wrap.appendChild(H.el("div", { class: "row" }, saveBtn));
      wrap.appendChild(
        H.el("p", {
          class: "plain dim",
          text: "The backup opens only with your recovery code. Keep the code on paper, never next to the backup file. Anyone with both can take this swap's coins.",
        })
      );
      wrap.appendChild(out);
      return wrap;
    }

    if (b.state === "up_to_date") {
      const hm = fmtBackupClock(b.saved_at);
      const elsewhere = H.el("button", { type: "button", class: "btn sm ghost", id: "bk-save-elsewhere", disabled: noKey ? true : null }, "Save elsewhere\u2026");
      elsewhere.addEventListener("click", () => doSave(b.keep_updated !== false, elsewhere));
      wrap.appendChild(H.el("div", { class: "row" }, H.el("span", { class: "plain dim", text: hm ? `Backup up to date, saved ${hm}.` : "Backup up to date." }), elsewhere));
      wrap.appendChild(out);
      return wrap;
    }

    if (b.state === "out_of_date") {
      const upd = H.el("button", { type: "button", class: "btn sm primary", id: "bk-update", disabled: noKey ? true : null }, "Update backup");
      upd.addEventListener("click", () => doUpdate(upd));
      const elsewhere = H.el("button", { type: "button", class: "btn sm ghost", id: "bk-save-elsewhere", disabled: noKey ? true : null }, "Save elsewhere\u2026");
      elsewhere.addEventListener("click", () => doSave(b.keep_updated !== false, elsewhere));
      wrap.appendChild(H.el("div", { class: "row" }, H.el("span", { class: "plain", text: "Backup is older than the swap." }), upd, elsewhere));
      wrap.appendChild(out);
      return wrap;
    }

    if (b.state === "cannot_write") {
      const retry = H.el("button", { type: "button", class: "btn sm", id: "bk-retry", disabled: noKey ? true : null }, "Try again");
      retry.addEventListener("click", () => doUpdate(retry));
      const elsewhere = H.el("button", { type: "button", class: "btn sm primary", id: "bk-save-elsewhere", disabled: noKey ? true : null }, "Save elsewhere\u2026");
      elsewhere.addEventListener("click", () => doSave(b.keep_updated !== false, elsewhere));
      wrap.appendChild(
        H.el(
          "div",
          { class: "alarm warn", role: "note" },
          ic("alert"),
          H.el("span", { class: "lv", text: "Backup" }),
          H.el("span", { class: "tx", text: "Could not update your backup: the folder is not there (a USB stick taken out?)." })
        )
      );
      wrap.appendChild(H.el("div", { class: "row" }, retry, elsewhere));
      wrap.appendChild(out);
      return wrap;
    }

    return null;
  }

  // ------------------------------------------------------------------ Post to the offers board (Bob's side; the server is lib/offerpost.js)
  // the person's choices per swap for this page: the card is redrawn about every 15 s and must not empty the note, tick the box again or close the preview
  const offerUi = new Map();
  const OFFER_SAY = "Your offer and a new posting key go to three public relays. The relays see your IP address. Anyone can read it. Nothing secret is sent.";

  let offerFirstNow = false;
  const WITHDRAW_SAY = "This marks your offer withdrawn and asks the three public relays to delete it. Relays may keep copies. Nothing secret is sent.";
  function offerBlock(payload) {
    offerFirstNow = false;
    const o = payload && payload.program && payload.program.offer_post && typeof payload.program.offer_post === "object" ? payload.program.offer_post : null;
    const PG = window.NoidProgram;
    if (!o || !PG || typeof PG.offerPreview !== "function") return null;
    const swapId = (H.state && H.state.swap) || "";
    const noKey = !(H.state && H.state.token);
    if (!offerUi.has(swapId)) offerUi.set(swapId, { note: "", mark: true, enableHandover: true, preview: null, busy: false, msg: "" });
    const st = offerUi.get(swapId);
    // a swap begun with "Post an offer" and not yet posted: the block is drawn first and highlighted
    const first = typeof PG.isOfferFirst === "function" && PG.isOfferFirst(swapId) && o.can_post === true && !(o.posted && !o.posted.expired);
    offerFirstNow = first;
    const wrap = H.el("section", { class: "sc-backup sc-offer" + (first ? " sc-offer-first" : ""), id: "sc-offer", "aria-label": "Offers board" });
    const hm = (sec) => fmtBackupClock(new Date(sec * 1000).toISOString());
    const tested = o.network === "sepolia" ? " (a test network)" : "";

    const run = async (fn) => {
      st.busy = true;
      st.msg = "";
      draw();
      let r;
      try {
        r = await fn();
      } catch {
        r = { ok: false, json: {} };
      }
      st.busy = false;
      if (!r.ok) st.msg = (r.json && r.json.error) || "The offer could not be handled. The swap is not affected.";
      return r;
    };
    const after = async () => {
      if (typeof H.reload === "function") await H.reload(true);
      else draw();
    };

    function draw() {
      wrap.textContent = "";
      const p = o.posted;
      const live = p && !p.expired;
      if (live) {
        wrap.appendChild(H.el("h3", { class: "sc-backup-head", text: `Your offer on the offers board${tested}` }));
        let line;
        if (p.pending) line = p.published_status ? `The board still shows the old state. The new one (${p.status}) was not accepted by any relay yet${p.error ? ": " + p.error : "."}` : `Not accepted by any relay yet${p.error ? ": " + p.error : "."} Nothing is posted.`;
        else if (p.status === "open") line = `Your offer is up: ${p.accepted} of ${p.total} relays took it. It stays until ${hm(p.expires_at)}.`;
        else if (p.status === "taken") line = "Your offer is marked taken: it no longer shows as open.";
        else line = "Your offer is withdrawn: it no longer shows as open.";
        wrap.appendChild(H.el("p", { class: "plain", role: "status", text: line }));
        const row = H.el("div", { class: "row" });
        if (p.pending) {
          const again = H.el("button", { type: "button", class: "btn sm primary", id: "offer-again", disabled: noKey || st.busy ? true : null }, "Try again");
          again.addEventListener("click", async () => {
            await run(() => PG.offerStatus(swapId, p.status, p.status === "closed" && p.withdraw_requested === true, p.d));
            await after();
          });
          row.appendChild(again);
        } else if (p.status === "closed" && p.delete_error) {
          const delAgain = H.el("button", { type: "button", class: "btn sm primary", id: "offer-delete-again", disabled: noKey || st.busy ? true : null }, "Try deletion again");
          delAgain.addEventListener("click", async () => {
            await run(() => PG.offerStatus(swapId, "closed", true, p.d));
            await after();
          });
          row.appendChild(delAgain);
        }
        const openBranch = p.status === "open" || (p.pending && p.status !== "closed");
        if (!openBranch) st.confirmWithdraw = false;
        if (openBranch) {
          if (st.confirmWithdraw) {
            wrap.appendChild(H.el("p", { class: "plain stop-rule", id: "offer-withdraw-say", text: WITHDRAW_SAY }));
            const yes = H.el("button", { type: "button", class: "btn sm primary", id: "offer-withdraw-confirm", disabled: noKey || st.busy ? true : null }, "Withdraw offer");
            yes.addEventListener("click", async () => {
              st.confirmWithdraw = false;
              await run(() => PG.offerStatus(swapId, "closed", true, p.d));
              await after();
            });
            const back = H.el("button", { type: "button", class: "btn sm ghost", id: "offer-withdraw-back", disabled: st.busy ? true : null }, "Back");
            back.addEventListener("click", () => {
              st.confirmWithdraw = false;
              draw();
            });
            row.appendChild(yes);
            row.appendChild(back);
          } else {
            const w = H.el("button", { type: "button", class: "btn sm", id: "offer-withdraw", disabled: noKey || st.busy ? true : null }, "Withdraw offer");
            w.addEventListener("click", () => {
              st.confirmWithdraw = true;
              draw();
            });
            row.appendChild(w);
          }
        }
        if (row.children.length) wrap.appendChild(row);
        if (p.status === "open" && !p.pending) wrap.appendChild(H.el("p", { class: "plain dim", text: p.mark_taken ? "The program marks it taken when the other person's funding is seen." : "It is not marked taken by itself: withdraw it when you have your partner." }));
        if (p.delete_line) wrap.appendChild(H.el("p", { class: "plain dim", text: p.delete_line }));
        if (st.msg) wrap.appendChild(H.el("p", { class: "attn", role: "alert", text: st.msg }));
        return;
      }
      if (!o.can_post) {
        if (p && p.expired) wrap.appendChild(H.el("p", { class: "plain dim", text: "Your offer on the board has expired by itself." }));
        else if (o.why) wrap.appendChild(H.el("p", { class: "plain dim", text: o.why }));
        return;
      }
      wrap.appendChild(H.el("h3", { class: "sc-backup-head", text: `Post to the offers board${tested}` }));
      if (first && !st.preview) wrap.appendChild(H.el("p", { class: "plain", text: "You began this swap with Post an offer. Press the button below to post it." }));
      if (!st.preview) {
        wrap.appendChild(H.el("p", { class: "plain", text: "Optional. The public offers board (no1dswap.github.io) lists offers so that a counterparty can find yours. You do not need it if you already have someone to swap with." }));
        wrap.appendChild(H.el("p", { class: "plain dim", text: "This uses the network, and only when you confirm on the next step." }));
        const inp = H.el("input", { type: "text", id: "offer-note", maxlength: String(o.note_max), autocomplete: "off", spellcheck: "false", placeholder: "A short note (optional)", "aria-label": "A short note for the offer (optional)", value: st.note });
        inp.addEventListener("input", () => {
          st.note = inp.value;
        });
        const cb = H.el("input", { type: "checkbox", id: "offer-mark", checked: st.mark ? true : null });
        cb.addEventListener("change", () => {
          st.mark = cb.checked === true;
        });
        const handoverCb = H.el("input", {
          type: "checkbox",
          id: "sc-offer-handover",
          checked: st.enableHandover !== false ? true : null,
        });
        handoverCb.addEventListener("change", () => {
          st.enableHandover = handoverCb.checked === true;
        });
        wrap.appendChild(H.el("div", { class: "row" }, inp));
        wrap.appendChild(H.el("label", { class: "ack", for: "offer-mark" }, cb, " Mark it taken when the swap starts"));
        wrap.appendChild(H.el("label", { class: "ack", for: "sc-offer-handover" }, handoverCb, " Enable automatic encrypted handover (keep app open)"));
        const go = H.el("button", { type: "button", class: "btn sm primary", id: "offer-preview", disabled: noKey || st.busy ? true : null }, "Post to the offers board…");
        go.addEventListener("click", async () => {
          st.note = inp.value;
          st.mark = cb.checked === true;
          st.enableHandover = handoverCb.checked === true;
          const r = await run(() => PG.offerPreview(swapId, st.note, st.mark));
          if (r.ok && r.json && r.json.preview) st.preview = r.json.preview;
          draw();
        });
        wrap.appendChild(H.el("div", { class: "row" }, go));
      } else {
        const pv = st.preview;
        wrap.appendChild(H.el("p", { class: "plain", text: "This is exactly what will be published:" }));
        const dl = H.el("dl", { class: "facts left" });
        for (const ln of pv.lines) dl.appendChild(H.el("div", {}, H.el("dt", { text: ln.k }), H.el("dd", { class: "mono", text: ln.v })));
        wrap.appendChild(dl);
        wrap.appendChild(
          H.el("p", {
            class: "plain dim",
            text:
              st.enableHandover !== false
                ? "Automatic encrypted handover: enabled (keep this app open for automatic file exchange)."
                : "Automatic encrypted handover: off (manual file exchange only).",
          })
        );
        wrap.appendChild(H.el("p", { class: "plain", text: `Relays: ${pv.relays.map((u) => u.replace("wss://", "")).join(", ")}` }));
        wrap.appendChild(H.el("p", { class: "plain stop-rule", id: "offer-say", text: OFFER_SAY }));
        const pub = H.el("button", { type: "button", class: "btn sm primary", id: "offer-publish", disabled: noKey || st.busy ? true : null }, "Publish offer");
        pub.addEventListener("click", async () => {
          const r = await run(() => PG.offerPost(swapId, pv.note, pv.mark_taken, pv.digest, { enable_handover: st.enableHandover !== false }));
          if (r.ok) st.preview = null;
          await after();
        });
        const back = H.el("button", { type: "button", class: "btn sm ghost", id: "offer-back", disabled: st.busy ? true : null }, "Back");
        back.addEventListener("click", () => {
          st.preview = null;
          st.msg = "";
          draw();
        });
        wrap.appendChild(H.el("div", { class: "row" }, pub, back));
      }
      if (st.msg) wrap.appendChild(H.el("p", { class: "attn", role: "alert", text: st.msg }));
    }
    draw();
    return wrap.children.length ? wrap : null;
  }

  /** Renders restored-swap notices (residual note, self-test failure, downtime expiry, restore warnings, stuck reveal, backup suggestion) when present on autopilot view. */
  function restoredNotices(m, payload) {
    const out = [];
    const a = payload && payload.actions;
    const x = a && a.autopilot && m.role ? a.autopilot[m.role] : null;
    if (!x) return out;
    if (x.downtime_expired === true) {
      out.push(
        H.el(
          "div",
          { class: "alarm warn", role: "note" },
          ic("clock"),
          H.el("span", { class: "lv", text: "Paused" }),
          H.el("span", { class: "tx", text: "This computer was off for more than 15 minutes before the coins went in. Continue this swap on this computer?" })
        )
      );
    }
    if (x.backup_suggested === true) {
      out.push(
        H.el(
          "div",
          { class: "alarm info", role: "note" },
          ic("info"),
          H.el("span", { class: "lv", text: "Backup" }),
          H.el("span", { class: "tx", text: "This swap was approved before backups were required. Save a backup so you can recover it if this computer stops." })
        )
      );
    }
    const rs = x.restored && typeof x.restored === "object" ? x.restored : null;
    if (!rs) return out;
    if (Array.isArray(rs.home_warnings)) {
      for (const w of rs.home_warnings) {
        out.push(
          H.el(
            "div",
            { class: "alarm warn", role: "alert" },
            ic("alert"),
            H.el("span", { class: "lv", text: "Restore warning" }),
            H.el("span", { class: "tx", text: String(w) })
          )
        );
      }
    }
    if (rs.stuck_reveal === true) {
      const chainName = chainNameOf(payload, m.view);
      out.push(
        H.el(
          "div",
          { class: "alarm warn", role: "alert" },
          ic("alert"),
          H.el("span", { class: "lv", text: "Stuck reveal" }),
          H.el("span", {
            class: "tx",
            text: `A send from this swap's ${chainName} key is waiting at nonce 0 (the reveal may be stuck in the pool and the secret may be public). Re-send it with a higher fee cap from the box below; the autopilot never re-sends by itself.`,
          })
        )
      );
    }
    if (rs.residual_note === true) {
      out.push(
        H.el(
          "div",
          { class: "alarm warn", role: "alert" },
          ic("alert"),
          H.el("span", { class: "lv", text: "Restored" }),
          H.el("span", {
            class: "tx",
            text: "Your backup is from before the reveal and the time to reveal has passed. If your old computer sent the reveal just before it stopped, the program can only see it once it shows on a chain. It is watching.",
          })
        )
      );
    }
    if (typeof rs.selftest_failed === "string" && rs.selftest_failed) {
      out.push(
        H.el(
          "div",
          { class: "alarm danger", role: "alert" },
          ic("alert"),
          H.el("span", { class: "lv", text: "Self-test" }),
          H.el("span", {
            class: "tx",
            text: `This computer failed the NOID claim prover self-test (${rs.selftest_failed}). Move this swap to another computer before the deadline.`,
          })
        )
      );
    }
    return out;
  }

  /** R5: Bob's lock check on the Check stage (mainnet): whether his program would lock this swap now, in four states. */
  function lockCheckLine(c) {
    if (!c) return null;
    if (c.state === "ok") {
      // The share never refuses (the owner's decision of 0.2.0): it is said in plain words, with the warning when it is high or unknown, and Bob confirms that he read it when he approves.
      const calm = H.el("p", { class: "plain lock-check", "data-state": "ok", text: `Your program can lock on this swap now.${c.warning ? " " + c.warning : c.share_text ? ` One producer mined ${c.share_text} % of recent Parano1d blocks.` : ""} You will be asked to confirm that you read this. Tell the other person.` });
      if (c.level === "high" || c.level === "unknown" || Number(c.share_text) > 50) return H.el("div", { class: "lock-check-wrap" }, calm, H.el("p", { class: "attn lock-half", role: "note", text: "That is more than half: someone who controls most of the mining can take both sides of a swap, and no time window protects you from that. Swap only with someone you have a reason to trust." }));
      return calm;
    }
    if (c.state === "no") return A().launch.levelBox("warn", "Lock", `Your program would not lock now:${c.why ? " " + c.why : ""} Tell the other person before they deposit.`);
    if (c.state === "stale") return H.el("p", { class: "plain dim lock-check", "data-state": "stale", text: "The last reading is old; the program reads again." });
    return H.el("p", { class: "plain dim lock-check", "data-state": "loading", text: "Reading who mined Parano1d's recent blocks…" });
  }

  /** The always-open boxes above the headline: the page's banners (key, lock, a step still running), the engine's loud notes and danger alarms, a held step, the last send's result, the approval's own alert. */
  function safetyBoxes(m, payload) {
    const out = [];
    const Ac = A();
    // R5: the late claim comes first (it is the loudest thing on the page), R2: the notice's info box follows the banners
    if (m.safety.late) out.push(lateBox(m.safety.late, m.asset));
    for (const b of Ac.banners(payload)) {
      // the same banner is in Details: this copy carries no id, so the page has each id once
      if (b.removeAttribute) b.removeAttribute("id");
      out.push(b);
    }
    const s = m.safety;
    const et = ET();
    if (s.noticeInfo) out.push(H.el("div", { class: "alarm info notice-info" }, ic("info"), H.el("span", { class: "lv", text: "Notice" }), H.el("span", { class: "tx", text: NOTICE_INFO })));
    if (s.loud.length) {
      const box = H.el("div", { class: "loud-notes", role: "alert", "aria-label": "The engine's loud notes, in plain words" }, ic("alert"));
      for (const n of s.loud) {
        const txt = plainEngine(n);
        box.appendChild(H.el("p", { class: "loud", text: et ? et.sanitizeErrorText(txt) : txt }));
      }
      out.push(box);
    }
    for (const t of s.alarms) {
      const txt = plainEngine(t);
      out.push(H.el("div", { class: "alarm danger", role: "alert" }, ic("alert"), H.el("span", { class: "lv", text: "Danger" }), H.el("span", { class: "tx", text: et ? et.sanitizeErrorText(txt) : txt })));
    }
    if (s.held) {
      out.push(
        H.el(
          "div",
          { class: "alarm warn", role: "alert" },
          ic("alert"),
          H.el("span", { class: "lv", text: "Held" }),
          H.el("span", { class: "tx" }, H.el("strong", { text: "A step is held, and the engine does not offer it now. " }), H.chip("warn", "do not send it"), " ", "This is the engine's own wording; the step it froze earlier is not offered. If the engine says to cancel it, that is done in a terminal (swap-cli intent FILE --cancel with the same chain flags as tick).", s.held.reason ? H.el("blockquote", { class: "quote lead", "aria-label": "The engine's reason, verbatim", text: s.held.reason }) : null)
        )
      );
    } else if (s.heldIntent) {
      out.push(H.el("div", { class: "alarm warn", role: "alert" }, ic("alert"), H.el("span", { class: "lv", text: "Held" }), H.el("span", { class: "tx", text: `A step${s.heldIntent.kind ? " (" + s.heldIntent.kind.replace(/_/g, " ") + ")" : ""} was already decided, and the chain does not show its effect yet. Do not send it again by hand: sending it twice pays twice. The program keeps reading.` })));
    }
    if (s.lockBy) out.push(H.el("div", { class: "alarm warn", role: "alert" }, ic("clock"), H.el("span", { class: "lv", text: "Lock-by" }), H.el("span", { class: "tx", text: plainEngine(s.lockBy) })));
    if (s.job) {
      const boxCls = s.job.failClosed || s.job.tone === "danger" ? "alarm danger" : "alarm warn";
      const box = H.el("div", { class: boxCls, role: "alert" }, ic("alert"), H.el("span", { class: "lv", text: "Last step" }));
      const tx = H.el("span", { class: "tx" }, H.el("strong", { text: s.job.label }));
      for (const l of s.job.lines) tx.appendChild(H.el("span", { class: "sc-line", text: l }));
      if (s.job.autoRetry && !s.job.failClosed && s.job.retryLabel) {
        tx.appendChild(H.el("span", { class: "chip accent sc-retry-chip", text: s.job.retryLabel }));
      }
      box.appendChild(tx);
      out.push(box);
    }
    // a step that needs the person is its own box (the words, the reason and the button are the approval box's own); the rest of the approval box follows, drawn once, as today
    if (m.claims.autopilot && Ac.needsYouBoxes) for (const n of Ac.needsYouBoxes(m.view, payload)) out.push(n);
    if (s.autopilot && m.kind !== "approve") {
      const ap = Ac.autopilotBlock(m.view, payload, { needs: false });
      if (ap) out.push(ap);
    }
    return out;
  }

  function actionArea(m, payload) {
    const Ac = A();
    const C = Ac.card;
    const a = payload.actions;
    const act = m.action;
    const box = H.el("div", { class: "sc-act" });
    if (act.kind === "button") {
      const b = C.actionButton(a, act.id, act.label, act.primary);
      if (act.paused) {
        b.el.disabled = true;
        b.el.setAttribute("aria-describedby", "paused-why");
      }
      box.appendChild(b.el);
      if (act.paused) box.appendChild(H.el("p", { class: "why dim", id: "paused-why", text: NOTICE_PAUSED }));
      else if (b.why) box.appendChild(H.el("p", { class: "why dim", text: b.why }));
    } else if (act.kind === "invitation") {
      const join = C.actionButton(a, "join", "Choose the other person's file…", act.first === "join");
      const inv = C.fileButton("invitation", act.first === "invitation" ? "Save an invitation for the other person…" : "Save the invitation again…", act.first === "invitation");
      const invCode = typeof C.inviteCodeButton === "function" ? C.inviteCodeButton() : null;
      const invActions = invCode ? H.el("div", { class: "row" }, inv, invCode) : inv;
      const note = C.fileNote("invitation");
      // the two files as two numbered parts (the invitation Alice opens, the swap file she sends back); the buttons are the same ones
      const invPart = H.el("div", { class: "sc-part" }, A().partTitle(1, "Send the other person an invitation"), A().fileRow("file", "Invitation for the other person", "It holds your terms and your two addresses, so the other person does not type them. It holds no secret. Send it to the other person as a file or copy the invitation code.", invActions));
      const joinPart = H.el("div", { class: "sc-part" }, A().partTitle(2, "Choose the file the other person sends back"), A().fileRow("open", "The other person's swap file", "The program checks it against your own terms. Nothing is sent.", join.el));
      if (act.first === "join") box.append(joinPart, invPart);
      else box.append(invPart, joinPart);
      if (act.paused) {
        join.el.disabled = true;
        join.el.setAttribute("aria-describedby", "paused-why");
        box.appendChild(H.el("p", { class: "why dim", id: "paused-why", text: NOTICE_PAUSED }));
      } else if (join.why) box.appendChild(H.el("p", { class: "why dim", text: join.why }));
      if (note) box.appendChild(note);
    } else if (act.kind === "handover") {
      const lc = lockCheckLine(m.bobLock);
      if (lc) box.appendChild(lc);
      const n = Ac.handoverBlock(m.view, payload);
      if (n) box.appendChild(n);
    } else if (act.kind === "approval") {
      const n = Ac.autopilotBlock(m.view, payload, { needs: false });
      if (n) box.appendChild(n);
    } else if (act.kind === "deposit") {
      const n = C.depositCompact(payload, m.role);
      if (n) box.appendChild(n);
    } else if (act.kind === "spend") {
      const n = Ac.spendBlock(m.view, payload);
      if (n) box.appendChild(n);
    }
    const msg = C.message();
    if (msg && act.kind !== "none") box.appendChild(H.el("p", { class: msg.kind === "danger" ? "attn" : "plain", role: "alert", text: msg.text }));
    return box.children.length ? box : null;
  }

  /** The done card's two blocks (for the eye; a sentence is for a screen reader) and the rows under them. */
  function doneBlock(d) {
    const side = (x, caption, c) => H.el("div", { class: `side ${c}` }, H.el("span", { class: "k", text: caption }), H.el("span", { class: String(x.num || "").length >= 12 ? "v long" : "v" }, H.coinGlyph ? H.coinGlyph(c) : null, H.el("span", { class: "num", text: x.num }), H.el("span", { class: "tic", text: x.tic })), H.el("span", { class: "on", text: x.on }));
    const coinOf = (x) => coinClassOf(x.tic);
    const box = H.el("div", { class: "sc-act sc-done" }, H.el("p", { class: "sr-only", text: `You gave ${d.gave.text}. You got ${d.got.text}.` }), H.el("div", { class: "convert done", "aria-hidden": "true" }, side(d.gave, "You gave", coinOf(d.gave)), H.el("div", { class: "mid" }, H.el("i", {})), side(d.got, "You got", coinOf(d.got))));
    if (d.note) box.appendChild(H.el("p", { class: "plain dim done-note", text: d.note }));
    if (d.rows.length) box.appendChild(H.el("dl", { class: "facts left" }, ...d.rows.map((r) => H.el("div", {}, H.el("dt", { text: r.label }), r.copy ? H.el("dd", {}, r.value, " ", H.copyButton(r.copy.value, r.copy.label, "Copy", { icon: true })) : H.el("dd", { text: r.value })))));
    return box;
  }

  /** The card of a plan, as one element, or null when the plan is not drawn. */
  function draw(m, payload) {
    if (!m || !m.drawn) return null;
    const root = H.el("div", { class: "sc-in" + (m.tone ? " " + m.tone : "") });
    const safety = payload && payload.actions ? safetyBoxes(m, payload) : [];
    const rNotices = payload && payload.actions ? restoredNotices(m, payload) : [];
    for (const rn of rNotices) safety.push(rn);
    if (safety.length) {
      const wrap = H.el("div", { class: "sc-safety" });
      for (const n of safety) wrap.appendChild(n);
      root.appendChild(wrap);
    }
    root.appendChild(progress(m));
    root.appendChild(stepper(m));
    root.appendChild(H.el("h2", { class: "sc-head", id: "pg-headline" }, m.tone === "done" ? ic("check") : null, coinText(m.headline)));
    root.appendChild(H.el("p", { class: "sc-status" + (m.kind === "look" ? " look" : ""), role: "status" }, coinText(m.status), m.statusAddr ? [" ", H.addrWhole ? H.addrWhole(m.statusAddr.addr, m.statusAddr.label) : H.short(m.statusAddr.addr)] : null, m.statusChip ? [" ", H.el("span", { class: "chip accent sc-retry-chip", text: m.statusChip })] : null));
    const clk = clockLine(m);
    if (clk) root.appendChild(clk);
    const hcl = m.handoverCheckLine || verifiedHandoverCheckLine(m.view, payload);
    if (hcl) {
      root.appendChild(
        H.el(
          "p",
          { id: "sc-handover-verified-pill", class: "sc-clock sc-handover-pill", role: "status" },
          H.el("span", { class: "chip track", text: `Handshake verified · Check line: ${hcl}` })
        )
      );
    }
    const finNow = typeof H.nowS === "function" ? H.nowS() : Math.floor(Date.now() / 1000);
    const fin = m.kind !== "look" && payload ? finalityProgress(payload, m.view, m.role, finNow) : null;
    if (fin) {
      lastFinCtx = { swapId: (H && H.state && H.state.swap) || null, role: m.role, payload, phase: fin.kind };
      root.appendChild(finalityBar(fin));
    } else {
      lastFinCtx = null;
    }
    if (m.timesNote) {
      const chainName = chainNameOf(payload, m.view);
      const finApprox = finalityApproxOf(payload, m.view);
      const lines = ["Parano1d blocks come about every 30 seconds; faster blocks bring it sooner.", m.timesNote === "alice" ? "Your NOID's time is the deadline plus 20 blocks: 19 for finality and 1 for the sweep." : `Your ${m.asset || "ETH"}'s time is the other person's last moment to take it, plus ${chainName}'s finality (${finApprox}) and one more minute.`];
      root.appendChild(H.el("details", { class: "deposit-details fact-fold times-fold" }, H.el("summary", { text: "How the times are counted" }), H.el("ul", { class: "fold-list" }, ...lines.map((t) => H.el("li", { text: t })))));
    }
    if (m.kind === "look" && m.reasons.length) {
      const ul = H.el("ul", { class: "sc-reasons", "aria-label": "Why" });
      m.reasons.forEach((r, idx) => {
        const meta = m.reasonMeta && m.reasonMeta[idx] ? m.reasonMeta[idx] : null;
        const badge = meta && meta.autoRetry && !meta.failClosed && meta.retryLabel ? [" ", H.el("span", { class: "chip accent sc-retry-chip", text: meta.retryLabel })] : null;
        ul.appendChild(H.el("li", {}, r, badge));
      });
      root.appendChild(ul);
    }
    if (m.kind === "done" && m.done) root.appendChild(doneBlock(m.done));
    const act = payload && payload.actions ? actionArea(m, payload) : null;
    const ob = payload && payload.actions ? offerBlock(payload) : null;
    const obFirst = !!ob && offerFirstNow;
    const obLive = !obFirst && !!ob && !!(payload && payload.program && payload.program.offer_post && payload.program.offer_post.posted && !payload.program.offer_post.posted.expired);
    if (ob && obFirst) root.appendChild(ob);
    if (act) root.appendChild(act);
    if (ob && obLive) root.appendChild(ob);
    const bk = payload && payload.actions ? backupBlock(payload) : null;
    if (bk) root.appendChild(bk);
    if (ob && !obFirst && !obLive) root.appendChild(ob);
    // once per swap, bring the highlighted block into view
    const ost = obFirst ? offerUi.get((H.state && H.state.swap) || "") : null;
    if (ost && !ost.scrolled) {
      ost.scrolled = true;
      if (typeof ob.scrollIntoView === "function") Promise.resolve().then(() => ob.scrollIntoView({ block: "nearest" }));
    }
    const rc = recordCloseArea(m, payload);
    if (rc) root.appendChild(rc);
    const rm = removeSwapArea(payload);
    if (rm) root.appendChild(rm);
    const foot = footLine(m);
    if (foot) root.appendChild(foot);
    return root;
  }

  // ------------------------------------------------------------------ the ticket: the two legs of this swap
  const LINE_OF = { none: "none", sent: "sent", pending: "pending", final: "final", secret_public: "final", closing: "pending", closed: "settled", released: "released", unknown: "none" };
  const AMOUNT_RE = /^([0-9][0-9.,]*) (NOID|ETH|POL|BNB|SOL|USDT|USDC)$/;
  const groupHex = (hex) => (/^[0-9a-f]{16}$/.test(hex) ? hex.match(/.{4}/g).join(" ") : String(hex));

  /**
   * The ticket beside the card: what the person gives and what they get, each with the state of its lock in words and as a line (from the view model's legsFor, which reads the same
   * track states as the picture), where the coins go, the check line once it was compared, and one line of trust. When the swap is done it is "Receipts" instead. A card that needs a look
   * shows both legs as "Not known". Returns the elements to put in #pg-ticket (an array), or null when the card is not drawn. Display only: it reads, it decides nothing.
   */
  function drawTicket(m, payload) {
    if (!m || !m.drawn || !payload || !payload.actions || !m.role) return null;
    const Ac = A();
    const role = m.role;
    const a = payload.actions;
    const now = typeof H.nowS === "function" ? H.nowS() : 0;
    const view = m.view || null;
    if (m.kind === "done" && view && Array.isArray(view.receipts)) return receiptsTicket(view, role, a, payload);
    // "alice_back" and "bob_back" are the card's own "back by about" times (the same function), the rest are deadline rows
    const lpT = Ac.launch && Ac.launch.launchOf ? Ac.launch.launchOf(payload) : null;
    const profT = lpT && LF() && LF().PROFILES[lpT.profile] ? LF().PROFILES[lpT.profile] : null;
    const aboutRow = (id) => {
      const t = id === "alice_back" ? (NT() ? NT().aliceBack(view, now) : null) : id === "bob_back" ? (NT() && profT ? NT().bobBack(view, now, profT.eth_finality_s) : null) : rowTime(view, id, now);
      return t && !t.passed ? about(t) : null;
    };
    // a card that needs a look draws the legs as unknown, except when the view says the secret may be public (a held reveal): then the ticket must not stay silent about the NOID
    const legs = (m.kind === "look" && !(view && view.secret_may_be_public === true)) || !V().legsFor ? null : V().legsFor(view, role, { about: aboutRow, sweep_pending: m.sweepPending === true, coins_in: !!(a && a.autopilot && a.autopilot[role] && a.autopilot[role].coins_in === true) });
    const L = legs || (V().legsFor ? V().legsFor(null, role) : null);
    if (!L) return null;
    const amts = amounts(payload, view && view.header ? view : null);
    // the terms are known from the start: before the first reading the swap's summary (the list's own give and get) says them; no figure is ever made up
    const sum = summaryAmounts();
    amts.noid = amts.noid || sum.noid;
    amts.eth = amts.eth || sum.eth;
    const asset = isKnownQuote(amts.asset) ? amts.asset : isKnownQuote(m.asset) ? m.asset : isKnownQuote(sum.asset) ? sum.asset : assetOf(payload, view);
    const isErc20 = isErc20Asset(asset);
    const chainName = chainNameOf(payload, view);
    const leg = (l, caption) => {
      const isNoid = l.coin === "noid";
      const c = isNoid ? "noid" : coinClassOf(asset);
      const m2 = AMOUNT_RE.exec(String((isNoid ? amts.noid : amts.eth) || ""));
      return H.el(
        "div",
        { class: `tk-leg ${c}` },
        H.el("p", { class: "k" }, H.el("span", { text: caption }), H.el("span", { text: isNoid ? "on Parano1d" : c === "sol" ? "on Solana" : `on ${chainName}` })),
        m2 ? H.el("p", { class: m2[1].length >= 12 ? "v long" : "v" }, H.coinGlyph ? H.coinGlyph(c) : null, H.el("span", { class: "num", text: m2[1] }), H.el("span", { class: "tic", text: m2[2] })) : null,
        H.el("div", { class: `lockline ${LINE_OF[l.state] || "none"}`, "aria-hidden": "true" }),
        H.el("p", { class: "st" }, l.state === "closed" ? ic("check") : null, H.el("span", { text: l.words })),
        l.note ? H.el("p", { class: "note", text: l.note }) : null
      );
    };
    const out = [leg(L.give, "You give"), H.el("div", { class: "tk-key" + (L.public ? " public" : "") }, H.el("i", { "aria-hidden": "true" }), L.public ? H.el("span", { text: L.maybe ? "secret may be public" : "secret revealed" }) : null), leg(L.get, "You get")];
    // where the coins go, and the check line once the two sides compared it
    const rows = [];
    const x = (a.autopilot && a.autopilot[role]) || null;
    const p = x && x.payouts;
    const mine = role === "alice" ? { label: asset === "ETH" ? "Your ETH goes to" : `Your ${asset} goes to`, addr: p && p.eth, what: `your ${chainName} address` } : { label: "Your NOID goes to", addr: p && p.noid, what: "your Parano1d address" };
    if (typeof mine.addr === "string" && mine.addr) rows.push(H.el("div", {}, H.el("dt", { text: mine.label }), H.el("dd", {}, H.addrWhole ? H.addrWhole(mine.addr, mine.what) : H.copyButton(mine.addr, mine.what))));
    const cl = Ac.card.checkLineOf(a, role);
    if (cl.hex && a.line_match && a.line_match.hex === cl.hex) rows.push(H.el("div", {}, H.el("dt", { text: "Check line" }), H.el("dd", {}, H.el("span", { class: "mono cl-done", text: groupHex(cl.hex) }), H.el("span", { class: "sub", text: a.by_program === true ? "verified automatically" : "compared with the other person" }))));
    if (rows.length) out.push(H.el("dl", { class: "facts" }, ...rows));
    if (isErc20) {
      const prof = profileOf(payload, view);
      const cid = chainIdOf(payload, view);
      const bsc = isBscCtx(prof, cid);
      const issuer = issuerOf(asset, prof, cid);
      out.push(
        H.el("p", {
          class: "tk-trust erc20",
          text: bsc
            ? `Swap HTLC contract has no admin key; however, ${asset} on BNB Smart Chain is a Binance-Peg bridged token custodied by Binance (not native Tether/Circle) carrying custodian, bridge, freeze, and $1 depeg risk.`
            : `Swap HTLC contract has no admin key; however, ${issuer} controls freeze and blacklist keys on ${asset} and ${asset} can lose its $1 peg.`,
        })
      );
    } else {
      out.push(H.el("p", { class: "tk-trust", text: "Non-custodial: your coins are held by this swap's own wallet and contracts, never by a third party." }));
    }
    return out;
  }

  // what a receipt is called on the main view, by its kind and the role (the technical page under Details keeps the engine's labels)
  const RECEIPT_NAME = {
    alice: { noid_tx: "Your funding, on Parano1d", lock_id: "The other person's lock id, on Ethereum", lock_tx: "The other person's lock, on Ethereum", claim_tx: "Your reveal, on Ethereum", refund_tx: "The other person's refund, on Ethereum", claim_pending: "Your reveal (not mined yet), on Ethereum", noid_pending: "A call on Parano1d (not mined yet)", instance: "Your NOID in the swap contract" },
    bob: { noid_tx: "Your claim, on Parano1d", lock_id: "Your lock id, on Ethereum", lock_tx: "Your lock, on Ethereum", claim_tx: "The other person's claim, on Ethereum", refund_tx: "Your refund, on Ethereum", claim_pending: "The other person's claim (not mined yet), on Ethereum", noid_pending: "A call on Parano1d (not mined yet)", instance: "The other person's NOID in the swap contract" },
  };

  /** The finished swap: the transaction ids the chains showed (the page's receipts of the two chains), each under its plain name, shortened with a copy button (the ids are whole on the button). */
  function receiptsTicket(view, role, a, payload) {
    const names = RECEIPT_NAME[role] || RECEIPT_NAME.alice;
    const chainName = chainNameOf(payload, view);
    const fmtName = (label) => (chainName === "Ethereum" ? label : String(label).replace(/on Ethereum\b/g, `on ${chainName}`));
    const items = view.receipts.filter((r) => r && r.chain && !r.plain && (r.group === "Parano1d" || r.group === "Ethereum" || r.group === chainName));
    const rows = items.map((r) => ({ label: fmtName((r.kind && Object.prototype.hasOwnProperty.call(names, r.kind) && names[r.kind]) || r.label), value: r.value }));
    // the sweeps that sent claimed/refunded tokens and leftover gas to the person's own address, from their result files (token sweep strictly first)
    for (const j of ((a && a.jobs) || []).filter((x) => x && x.id === `send-sweep-token-${role}` && x.state === "done" && x.ok === true)) {
      const f = Array.isArray(j.files) ? j.files[0] : null;
      const tx = f && f.summary && f.summary.txHash;
      if (typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx) && !rows.some((r) => r.value === tx)) rows.push({ label: `Token sweep to your address, on ${chainName}`, value: tx });
    }
    for (const j of ((a && a.jobs) || []).filter((x) => x && x.id === `send-sweep-eth-${role}` && x.state === "done" && x.ok === true)) {
      const f = Array.isArray(j.files) ? j.files[0] : null;
      const tx = f && f.summary && f.summary.txHash;
      if (typeof tx === "string" && /^0x[0-9a-fA-F]{64}$/.test(tx) && !rows.some((r) => r.value === tx)) rows.push({ label: `Sweep to your address, on ${chainName}`, value: tx });
    }
    const out = [H.el("h2", { text: "Receipts" })];
    if (rows.length) out.push(H.el("dl", { class: "facts" }, ...rows.map((r) => H.el("div", {}, H.el("dt", { text: r.label }), H.el("dd", {}, H.copyButton(r.value, r.label))))));
    else out.push(H.el("p", { class: "note", text: "Nothing to show yet: receipts appear as the chains show transactions." }));
    out.push(H.el("p", { class: "tk-trust", text: "Each id can be looked up on its chain. The full list, with heights, is under Details." }));
    return out;
  }

  window.NoidStage = {
    init(helpers) {
      H = helpers;
    },
    plan,
    draw,
    drawTicket,
    backupBlock,
    plainEngine,
    stepName,
    tick,
    PROGRESS,
    MILESTONES,
    milestoneIndex,
    finalityProgress,
  };
})();
