/* noid-swap: what the Offers board shows of a v2 take (taking a liquidity provider's offer), as plain data.
 *
 * Pure: no DOM, no request, no clock of its own (`now` is passed in, unix seconds). The board panel (orderbook-panel.js) turns these models
 * into elements with textContent only. Works in the browser (window.NoidTakeView) and in Node (module.exports) for tests.
 *
 * The words follow the take's real order of events: the provider locks the NOID first; the person's ETH is locked only after they approved
 * and the NOID is in the contract and final. Nothing here can start, approve or send anything.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root && typeof root === "object") root.NoidTakeView = api;
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, function () {
  "use strict";

  const NETWORK_WORDS = Object.freeze({
    "eth/mainnet": "Ethereum",
    "eth/sepolia": "Ethereum Sepolia (test network)",
    "base/mainnet": "Base",
    "arbitrum/mainnet": "Arbitrum One",
  });
  const DECIMALS = Object.freeze({ ETH: 18, USDC: 6, USDT: 6, NOID: 6 });
  const TAKE_CHAINS = Object.freeze(["eth", "base", "arbitrum"]);

  /** The steps the page shows, in order. */
  const STEPS = Object.freeze(["Take", "Set up", "Your approval", "Provider locks NOID", "Swap"]);

  /** The record's phase -> the step it is in (0-based). */
  const STEP_OF_PHASE = Object.freeze({ preparing: 0, mining: 0, sent: 0, handing_over: 1, funding: 2, checked_sent: 3, settling: 4, done: 4, ended: 4 });

  /** Why a take ended, in words. `funded` is whether anything was locked (the record's nothing_funded is false). */
  const END_TEXT = Object.freeze({
    settled: ["ok", "Swap complete", "You received the NOID. The swap screen keeps the full record."],
    refunded: ["warn", "Refunded", "The swap did not complete; what you locked came back to you. The swap screen keeps the full record."],
    recovered: ["warn", "Recovered", "The swap was recovered from its backup. The swap screen keeps the full record."],
    aborted: ["neutral", "Ended before any lock", "Nothing of yours was locked."],
    cancelled_here: ["neutral", "Cancelled", "You cancelled the take. Nothing of yours was locked."],
    maker_cancelled: ["neutral", "The provider cancelled", "Nothing of yours was locked. You can take another offer."],
    timeout: ["neutral", "Time ran out", "The take ended because its time window closed. Nothing of yours was locked."],
    offer_expiring: ["neutral", "The offer was about to end", "The take was not sent because the offer ends too soon. Nothing was locked."],
    declined_busy: ["neutral", "The provider is busy", "It is already running as many swaps as it allows. Try again in a few minutes."],
    declined_closed: ["neutral", "The offer was closed", "The provider withdrew this offer. Refresh the board for its current offers."],
    declined_stale_price: ["neutral", "The price moved", "The provider's price changed. Refresh the board and review the new offer."],
    declined_cap_exceeded: ["neutral", "Above the provider's limit", "The amount is more than the provider takes per swap now. Try a smaller amount."],
    declined_bad_amount: ["neutral", "The provider refused the amount", "Review the offer again and pick an amount inside its range."],
    declined_pow: ["neutral", "The provider refused the take", "Its anti-spam check did not pass. Try again."],
    declined_rate_limited: ["neutral", "Too many takes", "The provider is limiting new takes. Try again in a minute."],
    declined_version: ["neutral", "Version mismatch", "The provider runs a version this program cannot swap with. Update No1d Swap."],
    declined: ["neutral", "The provider declined", "Nothing of yours was locked. You can take another offer."],
    join_refused: ["bad", "The swap was refused", "Your program refused the provider's contract (it did not match the offer). Nothing of yours was locked."],
    bundle_refused: ["bad", "The swap was refused", "The provider's contract did not match the offer you took. Nothing of yours was locked."],
    bad_accept: ["bad", "The provider's answer was refused", "It did not match the offer. Nothing of yours was locked."],
    local_step_failed: ["bad", "A step on this computer failed", "Your swap wallet or signature step did not finish. Nothing of yours was locked. Try again."],
    prepare_failed: ["bad", "The swap could not be set up", "This program could not make the swap folder. Check Settings (nodes and addresses) and try again."],
    run_mismatch: ["bad", "The swap could not be set up", "The swap folder does not match the reviewed terms. Nothing was sent. Try again."],
    origin_lost: ["bad", "The swap could not be set up", "The swap folder was not saved completely (the computer stopped while it was written). Nothing was sent. Try again."],
    stopped: ["neutral", "The take stopped", "Nothing of yours was locked."],
  });

  /** A refusal of the review or the take route (code -> what to do). The server's own sentence is kept when no better one is known. */
  const REFUSAL_TEXT = Object.freeze({
    OFFER_GONE: "This offer is no longer on the board. Refresh the list.",
    OFFER_EXPIRING: "This offer ends too soon to take. Pick another one.",
    OFFER_CLOSED: "This offer was closed by the provider.",
    TERMS_CHANGED: "The offer changed since you reviewed it (price, amount or time). Review it again.",
    LIVE_TAKE_EXISTS: "You already have a take of this offer in progress.",
    NO_ADDRESSES: "Set your NOID address and your Ethereum refund address in Settings first.",
    VAULT_LOCKED: "Unlock the program's key store first.",
    READ_ONLY: "Actions are off (read-only mode). Turn them on to take an offer.",
    NEW_SWAP_PAUSED: "New swaps are paused in this version by a signed security notice.",
    OWN_OFFER: "This is your own offer.",
  });

  /** A table's own entry for a key from the server (never an inherited one such as "constructor"). */
  const ownGet = (o, k) => (typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

  function plainText(v, max) {
    const t = typeof v === "string" ? v : "";
    // strip control and bidi override characters: the page renders with textContent, this keeps the words readable
    return t.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim().slice(0, max || 240);
  }

  /** Whole base units -> a decimal string with at most `maxFrac` fraction digits (exact, BigInt); `group`: 1,000 like the board's rows. */
  function units(raw, decimals, maxFrac, group) {
    if (typeof raw !== "string" || !/^[0-9]{1,40}$/.test(raw) || !Number.isInteger(decimals)) return null;
    const v = BigInt(raw);
    const base = 10n ** BigInt(decimals);
    const whole = v / base;
    let frac = (v % base).toString().padStart(decimals, "0");
    const keep = Math.min(decimals, Number.isInteger(maxFrac) ? maxFrac : decimals);
    frac = frac.slice(0, keep).replace(/0+$/, "");
    const w = group === true ? whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",") : whole.toString();
    return frac ? `${w}.${frac}` : w;
  }

  function networkWords(chain, network) {
    return NETWORK_WORDS[`${chain}/${network}`] || plainText(`${chain} ${network}`, 40);
  }

  /** mm:ss (or h:mm:ss) left until `until`, never negative. */
  function clock(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }

  /** Whether the board shows Take on this row: the server's own verdict (take_v2.ok) and the program can take. */
  function rowTakeable(row, can) {
    return !!(can && can.take === true && row && row.side === "sell-noid" && row.take_v2 && row.take_v2.ok === true && TAKE_CHAINS.includes(row.chain));
  }

  /** The words of a refused request: { title, text }. */
  function refusal(err) {
    const code = err && typeof err.code === "string" ? err.code : null;
    const own = plainText(err && err.message, 240);
    if (ownGet(REFUSAL_TEXT, code)) return { code, text: REFUSAL_TEXT[code] };
    if (err && err.status === 0) return { code: "OFFLINE", text: "The program did not answer. Check that it is running, then try again." };
    return { code: code || "REFUSED", text: own ? own[0].toUpperCase() + own.slice(1) + (/[.!?]$/.test(own) ? "" : ".") : "The program refused this. Try again." };
  }

  /**
   * The review the person confirms: what they pay and get, on which network, the price (the board's own exact figure), the fee settings,
   * the amount range, the order of events and the time to approve once the provider accepts. `r` is the review route's answer
   * ({ terms, range, terms_hash }); `row` the board's row (for its price text).
   */
  function reviewModel(r, row) {
    const t = r && r.terms;
    if (!t || !t.order) return null;
    const asset = plainText(t.order.asset, 8).toUpperCase();
    const dec = Number.isInteger(t.asset_decimals) ? t.asset_decimals : ownGet(DECIMALS, asset);
    const pay = units(t.quote_units, dec, 8, true);
    const get = units(t.fill_noid_micro, 6, 6, true);
    const net = networkWords(t.order.chain, t.order.network);
    const erc20 = t.is_erc20 === true || asset !== "ETH";
    const price = row && typeof row.price_display === "string" && row.price_display ? plainText(row.price_display, 64) : null;
    const rows = [
      ["You pay", `${pay} ${asset}`],
      ["You receive", `${get} NOID`],
      ["Network", net],
    ];
    if (price) rows.push(["Price", price]);
    if (r.range && r.range.min && r.range.max && r.range.min !== r.range.max) rows.push(["Amount you can take", `${units(r.range.min, 6, 6, true)} to ${units(r.range.max, 6, 6, true)} NOID`]);
    if (t.bob_noid) rows.push(["NOID delivered to", plainText(t.bob_noid, 80)]);
    if (t.eth_payout) rows.push(["Leftover gas sweeps to", plainText(t.eth_payout, 64)]);
    const feeCoin = "ETH";
    if (t.fees) rows.push(["Network fee settings", `at most ${plainText(t.fees.gas_price_gwei, 12)} gwei per gas${t.fees.priority_fee_gwei ? `, tip ${plainText(t.fees.priority_fee_gwei, 12)} gwei` : ""}, paid in ${feeCoin} from your swap key`]);
    else rows.push(["Network fee", `paid in ${feeCoin} from your swap key`]);
    if (Number.isSafeInteger(t.accept_valid_s)) rows.push(["Your time to approve", `about ${Math.max(1, Math.round(t.accept_valid_s / 60))} minutes once the provider accepts`]);
    const deposit = erc20 ? `${pay} ${asset} and a little ETH for the network fee` : `${pay} ETH plus a little for the network fee`;
    return {
      rows,
      mainnet: t.mainnet === true,
      order: [
        "1. The provider sets up the swap with you. Nothing is locked yet.",
        `2. You put ${deposit} on this swap's own key and approve the lock before the countdown ends. If you don't, the take simply ends.`,
        `3. The provider locks the NOID first. Your ${asset} is locked only after the NOID is in the contract and final.`,
        `4. The provider takes your ${asset} by revealing its secret, and your program uses that secret to claim the NOID. If anything stalls, the timelocks give each side its coins back.`,
      ],
      confirm: `I take this offer: ${get} NOID for ${pay} ${asset} on ${net}. My ${asset} is locked only after the provider's NOID is in the contract and final.`,
      hash: typeof r.terms_hash === "string" ? r.terms_hash : null,
      asset,
    };
  }

  /** The step where an ended take actually stopped (0-based), never jumping ahead to Step 5 on early ends. */
  function endedStepOf(tk, reason, funded) {
    if (reason === "settled" || reason === "refunded" || reason === "recovered") return 4;
    if (tk.checked === true) return funded ? 4 : 3;
    if (
      reason === "prepare_failed" ||
      reason === "run_mismatch" ||
      reason === "origin_lost" ||
      reason === "offer_expiring" ||
      reason === "bad_accept" ||
      reason === "declined" ||
      reason.startsWith("declined_") ||
      tk.hv2_phase === null ||
      tk.hv2_phase === undefined
    ) {
      return 0;
    }
    if (reason === "join_refused" || reason === "bundle_refused" || reason === "local_step_failed") return 1;
    if (tk.deposit_covered === true || tk.approval_in_force === true) return 2;
    if (!Number.isSafeInteger(tk.valid_until_ts)) return 0;
    return 1;
  }

  /**
   * One take as the page shows it: { tone, title, text, step, countdown: { until, left, text } | null, actions: [...], ended }.
   * actions: "cancel" (nothing locked yet), "open_swap" (the swap screen, from the set-up on), "again" (review a new take), "close".
   */
  function takeModel(tk, now) {
    if (!tk || typeof tk !== "object") return null;
    const phase = tk.phase;
    const step = ownGet(STEP_OF_PHASE, phase) ?? 0;
    const asset = plainText(tk.asset, 8).toUpperCase() || "ETH";
    const hasRun = typeof tk.run_id === "string" && /^[0-9a-f]{32}$/.test(tk.run_id);
    const funded = tk.nothing_funded === false;
    if (tk.end) {
      const reason = typeof tk.end.reason === "string" ? tk.end.reason : "stopped";
      const [tone, title, text0] = ownGet(END_TEXT, reason) || END_TEXT[reason.startsWith("declined_") ? "declined" : "stopped"];
      // "nothing locked" is said only when the record says so
      const text = funded && /Nothing of yours was locked/.test(text0) ? "The swap screen follows what was locked until it is settled or refunded." : text0;
      const again = !funded && reason !== "settled" && !reason.startsWith("declined_closed");
      const actions = [];
      if (hasRun && (funded || ["settled", "refunded", "recovered"].includes(reason))) actions.push("open_swap");
      if (again) actions.push("again");
      actions.push("close");
      return { tone, title, text, step: endedStepOf(tk, reason, funded), countdown: null, actions, ended: true, reason };
    }
    const actionsFor = () => {
      const a = [];
      if (hasRun && step >= 1) a.push("open_swap");
      if (!funded && step <= 2) a.push("cancel");
      return a;
    };
    if (tk.error === "ORIGIN_LOST") {
      // P2-4: the folder lost its take file after Bob checked: the program cannot finish it as a take; the swap screen can
      return {
        tone: "bad",
        title: "This swap needs you",
        text: "Its swap folder lost the file that marks it as this take (the computer stopped while it was written). Open it on the swap screen, where it goes on as an ordinary swap: check the contract line there yourself before any lock, then claim or refund from there.",
        step,
        countdown: null,
        actions: hasRun ? ["open_swap"] : [],
        ended: false,
      };
    }
    if (tk.error) {
      return {
        tone: "warn",
        title: "Retrying",
        text: `A step did not go through. The program tries again by itself${!funded && step <= 2 ? "; you can also cancel, nothing of yours is locked" : ""}.`,
        error: plainText(tk.error, 48),
        step,
        countdown: null,
        actions: actionsFor(),
        ended: false,
      };
    }
    const cd = (label) => {
      const until = Number.isSafeInteger(tk.valid_until_ts) ? tk.valid_until_ts : null;
      if (until === null || !Number.isFinite(now)) return null;
      const left = until - now;
      return { until, left, text: left > 0 ? `${label} ${clock(left)}` : "The time to approve has run out" };
    };
    let m;
    switch (phase) {
      case "preparing":
        m = { tone: "busy", title: "Starting the take", text: "Making the swap folder and checking the offer again." };
        break;
      case "mining":
        m = { tone: "busy", title: "Proving work", text: "The provider asks for a small proof of work against spam. This takes a few seconds." };
        break;
      case "sent":
        m = { tone: "busy", title: "Waiting for the provider", text: "Your take was sent. The provider's program answers within a minute or two." };
        break;
      case "handing_over":
        m = { tone: "busy", title: "Setting up the swap", text: "Your program and the provider's exchange addresses and the contract. Your program checks the contract against the offer you took." };
        break;
      case "funding":
        if (tk.approval_in_force === true && tk.deposit_covered === true) {
          m = { tone: "busy", title: "Confirming with the provider", text: "Your deposit and approval are in. Your program is telling the provider it checked the contract." };
        } else {
          const coins = asset === "ETH" ? "the ETH" : `the ${asset} and a little ETH for the fee`;
          const need = [tk.deposit_covered === true ? null : `put ${coins} on the swap's key`, tk.approval_in_force === true ? null : "approve the lock"].filter(Boolean).join(" and ");
          m = { tone: "you", title: "Your turn", text: `Open the swap to ${need}. Your ${asset} is locked only after the provider's NOID is in the contract and final.`, countdown: cd("Time left to approve:") };
        }
        break;
      case "checked_sent":
        m = { tone: "busy", title: "The provider is locking the NOID", text: `Your ${asset} is locked only after the NOID is in the contract and final. Keep this computer on.` };
        break;
      case "settling":
        m = { tone: "busy", title: "Swap running", text: "The swap screen shows each step until you hold the NOID. Keep this computer on." };
        break;
      default:
        m = { tone: "busy", title: "Working", text: "The take is under way." };
    }
    return { tone: m.tone, title: m.title, text: m.text, step, countdown: m.countdown || null, actions: actionsFor(), ended: false };
  }

  return { STEPS, END_TEXT, REFUSAL_TEXT, rowTakeable, refusal, reviewModel, takeModel, units, clock, networkWords, plainText };
});
