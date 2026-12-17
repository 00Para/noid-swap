"use strict";
/**
 * Plain-English error translation layer for the consumer stage card (M3).
 *
 * Pure, deterministic, zero external dependencies. Loaded by Node (`require`)
 * and the browser (`window.NoidErrorTranslate`).
 *
 * Fail-closed invariant: critical safety/security alerts (`SECRET_PUBLIC_REVERTED`,
 * `MAY_HAVE_SENT`, `ALERT:`, `ANOMALY`, `ALARM`, `held` / `do NOT send it`,
 * mismatches, multi-instance/lock anomalies, file-behind-chain, expired deadlines,
 * permanent refusals, unreadable ticks) ALWAYS run before transient recovery checks,
 * ALWAYS set `failClosed: true`, ALWAYS set `autoRetry: false`, and NEVER soften,
 * hide, or downgrade their warning/safety instructions.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NoidErrorTranslate = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const CATEGORIES = Object.freeze({
    SECRET_PUBLIC_REVERTED: "secret_public_reverted",
    MAY_HAVE_SENT: "may_have_sent",
    ENGINE_ALERT: "engine_alert",
    ENGINE_ANOMALY: "engine_anomaly",
    ENGINE_ALARM: "engine_alarm",
    HELD_INTENT: "held_intent",
    NODE_LAG_PERSISTENT: "node_lag_persistent",
    OPENING_MISMATCH: "opening_mismatch",
    HASHLOCK_MISMATCH: "hashlock_mismatch",
    CHAIN_MISMATCH: "chain_mismatch",
    MANY_INSTANCES: "many_instances",
    MANY_LOCKS: "many_locks",
    FILE_BEHIND_CHAIN: "file_behind_chain",
    DEADLINE_PASSED: "deadline_passed",
    PERMANENT_REFUSAL: "permanent_refusal",
    TICK_UNREADABLE: "tick_unreadable",
    PRODUCTION_READONLY: "production_readonly",
    CHAIN_EVENT: "chain_event",
    LOOP_STOPPED: "loop_stopped",
    DUAL_NODE: "dual_node",
    ETH_INDEX_LAG: "eth_index_lag",
    RPC_TRANSPORT: "rpc_transport",
    NODE_SYNC_LAG: "node_sync_lag",
    NOTHING_SENT: "nothing_sent",
    UNKNOWN: "unknown",
  });

  // eslint-disable-next-line no-control-regex
  const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;
  const URL_CREDS_RE = /\b(https?|wss?):\/\/[^\s/@'"<>)}\]]+@/gi;
  const PATH_SEG_SRC = "(?:Application Support|No1d Swap|Program Files \\(x86\\)|Program Files|[^\\s'\"`,;()<>\\\\/]+)";
  const UNIX_PATH_RE = new RegExp(
    `(?<![A-Za-z0-9._:/-])\\/(?:Users|home|var|tmp|opt|etc|private|Volumes|Library|Applications|root|srv|mnt|media|run|usr|bin|sbin)(?:\\/${PATH_SEG_SRC})*\\/?`,
    "g",
  );
  const WIN_PATH_RE = new RegExp(
    `(?:[A-Za-z]:(?:[\\\\/]${PATH_SEG_SRC})+[\\\\/]?|\\\\\\\\[^\\s'"\`,;()<>\\\\/]+(?:\\\\${PATH_SEG_SRC})+\\\\?)`,
    "g",
  );

  /** Strips control chars, URL user:pass credentials, and raw OS path fragments for main-card display. */
  function sanitizeErrorText(text) {
    if (text === null || text === undefined) return "";
    return String(text)
      .replace(CONTROL_RE, " ")
      .replace(URL_CREDS_RE, "$1://")
      .replace(UNIX_PATH_RE, "[path]")
      .replace(WIN_PATH_RE, "[path]")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** Computes deterministic retry badge text when an explicit countdown is available. */
  function formatRetryLabel(baseLabel, opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    let secs = null;
    if (typeof o.nextRetryS === "number" && Number.isFinite(o.nextRetryS)) {
      secs = Math.max(0, Math.round(o.nextRetryS));
    } else if (typeof o.retryAt === "number" && Number.isFinite(o.retryAt) && typeof o.now === "number" && Number.isFinite(o.now)) {
      const isMs = o.retryAt > 1e12;
      const retryS = isMs ? o.retryAt / 1000 : o.retryAt;
      const nowS = o.now > 1e12 ? o.now / 1000 : o.now;
      secs = Math.max(0, Math.ceil(retryS - nowS));
    }
    if (secs === null) return baseLabel || "Retrying automatically";
    if (secs <= 0) return "Retrying now";
    if (secs < 60) return `Retrying in ${secs} s`;
    return `Retrying in ${Math.ceil(secs / 60)} min`;
  }

  function makeResult(summary, guidance, opts) {
    const o = opts && typeof opts === "object" ? opts : {};
    const ctx = o.context && typeof o.context === "object" ? o.context : {};
    const noAutoRetry = Boolean(ctx.halted || ctx.oneShot);
    const failClosed = Boolean(o.failClosed);
    const autoRetry = failClosed || noAutoRetry ? false : Boolean(o.autoRetry);
    return {
      summary: String(summary || ""),
      guidance: guidance ? String(guidance) : null,
      autoRetry,
      retryLabel: autoRetry ? formatRetryLabel(o.retryLabel || "Retrying automatically", o) : null,
      failClosed,
      tone: o.tone === "info" || o.tone === "danger" ? o.tone : "warn",
      category: o.category || CATEGORIES.UNKNOWN,
    };
  }

  const PERMANENT_REFUSAL_RE =
    /does\s+not\s+match\s+vault\s+(?:cold\s+)?recovery_key|does\s+not\s+match\s+vault\s+params\.spending_key|vault\b.*\bis\s+already\s+closed|is\s+in\s+(?:cold\s+)?recovery\s+phase|has\s+already\s+reached\s+recover_at|vault\s+restricts\s+payouts\s+to\s+fixed\s+recipient|refusing\s+(?:late|expired)\s+htlc\s+funding|refusing\s+to\s+fund\s+expired\s+htlc|does\s+not\s+match\s+alice\s+bundle\s+amount|permanently\s+refused/i;

  const SECRET_PUBLIC_RE =
    /\bSECRET_PUBLIC_REVERTED\b|SECRET\s+(?:IS|MAY\s+BE)\s+PUBLIC|mined\s+and\s+reverted/i;

  const MAY_HAVE_SENT_RE =
    /\bMAY_HAVE_SENT\b|\bmay_have_sent\b|may\s+(?:still\s+)?have\s+(?:been\s+)?sent|timed\s+out\s+here\s+but\s+may\s+still|do\s+not\s+send\s+(?:it|this\s+step)\s+again|does\s+not\s+prove\s+that\s+nothing\s+was\s+sent|ended\s+without\s+a\s+code|exit\s+status\s+is\s+unknown|counts\s+as\s+["']?may\s+have\s+been\s+sent["']?|may\s+have\s+been\s+sent\s+twice/i;

  const ENGINE_ALERT_RE = /^\s*ALERT:/i;
  const ENGINE_ALARM_ANOMALY_RE = /\b(?:ANOMALY|ALARM)\b/;
  const HELD_INTENT_RE =
    /do\s+not\s+send\s+(?:it|this\s+held\s+step)\b|reveal\s+cutoff\s+has\s+passed|printed\s+parameters\s+are\s+not\s+to\s+be\s+used|Intent\s+["']?[a-z_]+["']?\s+is\s+held|\bheld:\s*fresh\s+decision\b|step\s+(?:\([^)]+\)\s+)?is\s+held\b|step\s+(?:\([^)]+\)\s+)?was\s+already\s+decided/i;
  const NODE_LAG_PERSISTENT_RE =
    /\bNODE_LAG_PERSISTENT\b|lagged\s+for\s+too\s+long|stayed\s+behind\s+.*\s+for\s+30\s+minutes/i;
  const DEADLINE_PASSED_RE =
    /funding\s+window\s+is\s+closed|lock-by\s+\d+\s+has\s+passed|last\s+lock\s+height(?:\s+\d+|,\s*at\s+most\s+\d+,)?\s+has\s+passed|last\s+moment\s+to\s+start\s+the\s+reveal\s+has\s+passed|time\s+to\s+reveal.*has\s+passed|deadline\s+has\s+passed|refusing\s+(?:late|expired)\s+htlc/i;
  const LOCK_STILL_ALLOWED_RE = /;\s*the\s+lock\s+is\s+still\s+allowed\s+until\b/i;

  const DUAL_NODE_RE =
    /second\s+.*\bnode\s+could\s+not\s+be\s+read|disagree\s+on\s+the\s+tip|disagree\s+about\s+the\s+contract\s+instances|differ\s+in\s+chain\s+time|second\s+node\s+(?:unreachable|could\s+not\s+be\s+(?:read|checked)|differs)|two\s+.*\bnodes\s+(?:disagree|differ)|\(\s*second\s+node\s*\)/i;
  const ETH_INDEX_LAG_RE =
    /\b4444\b|pruned\s+history|getLock\b.*\brevert|revert.*\bgetLock\b|getLock\s+(?:failed|error|unavailable)|log\s+index|missing\s+trie\s+node|header\s+not\s+found|block\s+not\s+found|pruned\s+its\s+logs/i;
  const RPC_TRANSPORT_RE =
    /\bcurl\b|\bexit(?:\s+code)?\s*(?:7|28|52|56|6|35)\b|\(\s*(?:7|28|52|56|6|35)\s*\)\s*(?:Failed|Operation|Could not|Empty|SSL|Recv)|\bECONNREFUSED\b|\bECONNRESET\b|\bETIMEDOUT\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEHOSTUNREACH\b|\bEPIPE\b|\btimed\s*out\b|\btimeout\b|\bNotSent\b|connection\s+refused|failed\s+to\s+connect|could\s+not\s+connect|\b(?:HTTP|RPC|status(?:\s+code)?|error)\s*[:=]?\s*(?:429|502|503|504)\b|\b(?:429\s+Too\s+Many\s+Requests|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout)\b|rate[-_\s]?limit|too\s+many\s+requests|Could\s+not\s+resolve\s+host|Empty\s+reply\s+from\s+server|socket\s+hang\s+up|network\s+error|\btransport:/i;
  const NODE_SYNC_LAG_RE =
    /not\s+known\s+to\s+(?:this|the)\s+node|\bNODE_LAG\b|\bstale\b|no\s+fresh\s+reading|head\s+is\s+.*\bbehind|tip\s+block\s+is\s+.*\bold|last\s+tick\s+is\s+.*\bold.*only\s+acts\s+on\s+fresh\s+data|\bmempool\b|not\s+synced|is\s+behind\s+its\s+chain|trails\s+(?:the\s+)?(?:wall\s+)?clock|node\s+(?:is\s+)?not\s+running|daemon\s+(?:is\s+)?not\s+running|\bchain_checked\b(?!\s*[:=]\s*true)|waiting\s+for\s+the\s+node\s+to\s+sync|tx\s+not\s+found\s+in\s+mempool/i;
  const NOTHING_SENT_RE =
    /Refused,?\s+nothing\s+sent|\brefused_nothing_sent\b|\bnothing\s+(?:was\s+)?sent\b|refused_before_persist|did\s+not\s+end\s+cleanly|\bFUNDING_REFUSED\b|vault\s+refused\s+this\s+funding|refused\s+\d+\s+times\s+in\s+a\s+row|the\s+tool\s+refused/i;

  const FAIL_CLOSED_ALARM_RULES = [
    ["producer-disagree", CATEGORIES.CHAIN_MISMATCH, /disagree\s+about\s+the\s+producers|producers?\s+(?:disagree|mismatch)/i, "The two Parano1d nodes disagree about the producers — do not proceed; check Details."],
    ["opening-mismatch", CATEGORIES.OPENING_MISMATCH, /opening[-_\s]mismatch|does\s+not\s+match\s+(?:your\s+)?opening/i, "The funded contract instance does not match your opening terms — do not proceed; check Details."],
    ["hashlock-mismatch", CATEGORIES.HASHLOCK_MISMATCH, /hashlock[-_\s]mismatch|hashlock\s+(?:differs|mismatch)/i, "The on-chain lock hashlock does not match your swap terms — do not proceed; check Details."],
    ["chain-mismatch", CATEGORIES.CHAIN_MISMATCH, /chain[-_\s]mismatch|reports\s+chain\s+id\s+\d+,\s+the\s+terms\s+say|wrong\s+chain\s+id/i, "The node reports a different chain id than your swap terms — check Details."],
    ["many-instances", CATEGORIES.MANY_INSTANCES, /many[-_\s]instances|\d+\s+instances\s+at\s+the\s+contract\s+root|Never\s+normal/i, "Multiple instances found at the contract root — stop and inspect Details."],
    ["many-locks", CATEGORIES.MANY_LOCKS, /many[-_\s]locks|\d+\s+matching\s+.*\blocks?\b/i, "Multiple matching on-chain locks were found — stop and inspect Details."],
    ["file-behind-chain", CATEGORIES.FILE_BEHIND_CHAIN, /file[-_\s]behind[-_\s]chain|lock\s+of\s+this\s+swap\s+is\s+already\s+(?:claimed|refunded)|driven\s+from\s+another\s+machine|restored\s+from\s+a\s+backup\s+made\s+at/i, "Your local swap file is behind the chain state — check Details before taking action.", "warn"],
    ["tick-unreadable", CATEGORIES.TICK_UNREADABLE, /tick\s+file\s+cannot\s+be\s+read|the\s+tick\s+file\s+is\s+not\s+JSON|Unexpected\s+end\s+of\s+JSON/i, "The latest chain status file could not be read — check Details."],
    ["production", CATEGORIES.PRODUCTION_READONLY, /\bdoes\s+not\s+act\s+on\s+a\s+production\s+swap\b/i, "Production swaps are read-only in this console."],
  ];

  function extractInput(input, opts) {
    const o = opts && typeof opts === "object" ? { ...opts } : {};
    let raw = "";
    if (typeof input === "string") {
      raw = input;
    } else if (input && typeof input === "object") {
      const cand = input.text ?? input.raw_text ?? input.error ?? input.stderr ?? input.reason ?? input.message ?? "";
      raw = typeof cand === "string" ? cand : String(cand || "");
      for (const k of ["code", "outcome", "alarmId", "level", "exitCode", "timedOut", "nothingSent", "mayHaveSent", "secretMayBePublic", "permanent", "retryAt", "nextRetryS", "now", "context"]) {
        if (o[k] === undefined && input[k] !== undefined) o[k] = input[k];
      }
    } else if (input !== null && input !== undefined) {
      raw = String(input);
    }
    return { raw: raw.trim(), opts: o };
  }

  /**
   * Translates a raw error, stderr line, or alarm into a calm consumer object:
   * `{ summary, guidance, autoRetry, retryLabel, failClosed, tone, category }`.
   */
  function translate(input, opts) {
    const parsed = extractInput(input, opts);
    const raw = parsed.raw;
    const o = parsed.opts;
    const sanitized = sanitizeErrorText(raw);
    const alarmId = typeof o.alarmId === "string" ? o.alarmId : "";
    const code = typeof o.code === "string" ? o.code : "";
    const outcome = typeof o.outcome === "string" ? o.outcome : "";
    const level = typeof o.level === "string" ? o.level : "";
    const bareCodeOnly = /^(?:SECRET_PUBLIC_REVERTED|MAY_HAVE_SENT|may_have_sent|FUNDING_REFUSED|NODE_LAG_PERSISTENT|opening-mismatch|hashlock-mismatch|chain-mismatch|many-instances|many-locks|file-behind-chain)$/i.test(sanitized);

    if (!sanitized && !o.secretMayBePublic && !o.mayHaveSent && !o.timedOut && !o.nothingSent && !alarmId && !code && !outcome) {
      return makeResult("Something needs a look.", "Open Details for more information.", {
        autoRetry: false,
        failClosed: false,
        tone: level === "danger" ? "danger" : level === "info" ? "info" : "warn",
        category: CATEGORIES.UNKNOWN,
      });
    }

    // ---- 1. CRITICAL FAIL-CLOSED INVARIANTS (must run strictly before transient auto-retry rules)
    if (
      o.secretMayBePublic === true ||
      code === "SECRET_PUBLIC_REVERTED" ||
      outcome === "secret_public_reverted" ||
      /\bSECRET_PUBLIC_REVERTED\b|mined\s+and\s+reverted/i.test(raw) ||
      (SECRET_PUBLIC_RE.test(raw) && !ENGINE_ALERT_RE.test(raw) && !ENGINE_ALARM_ANOMALY_RE.test(raw))
    ) {
      const summary =
        sanitized && !bareCodeOnly
          ? sanitized
          : "The claim was mined and reverted: it paid nobody and the secret is public. Check Details immediately.";
      return makeResult(summary, "The secret is public — follow the recovery steps in Details and do not send another first reveal.", {
        failClosed: true,
        autoRetry: false,
        tone: "danger",
        category: CATEGORIES.SECRET_PUBLIC_REVERTED,
      });
    }

    if (
      o.mayHaveSent === true ||
      o.timedOut === true ||
      code === "MAY_HAVE_SENT" ||
      outcome === "may_have_sent" ||
      MAY_HAVE_SENT_RE.test(raw) ||
      (o.nothingSent === false && /did\s+not\s+end\s+cleanly/i.test(raw))
    ) {
      let summary;
      if (sanitized && !bareCodeOnly && MAY_HAVE_SENT_RE.test(raw)) {
        summary = sanitized;
      } else if (sanitized && !bareCodeOnly && !RPC_TRANSPORT_RE.test(raw) && !ETH_INDEX_LAG_RE.test(raw) && !NODE_SYNC_LAG_RE.test(raw)) {
        summary = sanitized;
      } else {
        summary = "A transaction may have been sent — do not send it again; check Details first.";
      }
      return makeResult(summary, "Do not send this step again until you verify the transaction on chain in Details.", {
        failClosed: true,
        autoRetry: false,
        tone: "danger",
        category: CATEGORIES.MAY_HAVE_SENT,
      });
    }

    if (/^(?:alert-|anomaly|alarm)/.test(alarmId) || ENGINE_ALERT_RE.test(raw) || ENGINE_ALARM_ANOMALY_RE.test(raw)) {
      const cat =
        ENGINE_ALERT_RE.test(raw) || /^alert-/.test(alarmId)
          ? CATEGORIES.ENGINE_ALERT
          : /\bANOMALY\b/.test(raw) || /^anomaly/.test(alarmId)
            ? CATEGORIES.ENGINE_ANOMALY
            : CATEGORIES.ENGINE_ALARM;
      return makeResult(sanitized || "The engine raised a critical safety alert — check Details immediately.", "Read the full engine alert in Details before taking any action.", {
        failClosed: true,
        autoRetry: false,
        tone: "danger",
        category: cat,
      });
    }

    if (alarmId === "intent" || HELD_INTENT_RE.test(raw)) {
      const urgent = /do\s+not\s+send\s+(?:it|this\s+held\s+step)\b|cutoff\s+has\s+passed|not\s+to\s+be\s+used/i.test(raw);
      return makeResult(sanitized || "A step is held — do not send it again. Check Details.", "Do not send this step again; check Details for the held intent.", {
        failClosed: true,
        autoRetry: false,
        tone: urgent ? "danger" : "warn",
        category: CATEGORIES.HELD_INTENT,
      });
    }

    if (NODE_LAG_PERSISTENT_RE.test(raw) || code === "NODE_LAG_PERSISTENT") {
      return makeResult(
        sanitized && !bareCodeOnly ? sanitized : "A chain node has stayed behind for too long — check your node connection in Details.",
        "Automatic action is paused until the node catches up and you review Details.",
        {
          failClosed: true,
          autoRetry: false,
          tone: "danger",
          category: CATEGORIES.NODE_LAG_PERSISTENT,
        },
      );
    }

    for (const [ruleId, category, re, fallback, ruleTone] of FAIL_CLOSED_ALARM_RULES) {
      if (alarmId === ruleId || re.test(raw)) {
        return makeResult(sanitized && !bareCodeOnly ? sanitized : fallback, "Do not proceed until you verify the details below.", {
          failClosed: true,
          autoRetry: false,
          tone: ruleTone || "danger",
          category,
        });
      }
    }

    if (DEADLINE_PASSED_RE.test(raw) && !LOCK_STILL_ALLOWED_RE.test(raw)) {
      return makeResult(sanitized || "A swap deadline has passed — check Details.", "Do not send expired steps; read the engine's reason in Details.", {
        failClosed: true,
        autoRetry: false,
        tone: "danger",
        category: CATEGORIES.DEADLINE_PASSED,
      });
    }

    if (PERMANENT_REFUSAL_RE.test(raw)) {
      return makeResult(sanitized || "This step was permanently refused — nothing was sent. Check Details.", "Review Details to resolve the refusal before trying again.", {
        failClosed: true,
        autoRetry: false,
        tone: "danger",
        category: CATEGORIES.PERMANENT_REFUSAL,
      });
    }

    if (/^event-/.test(alarmId) || /^Engine event:.*\b(?:reorged|dropped|instance_gone|evicted)\b/i.test(raw)) {
      return makeResult(sanitized || "A chain reorganization or contract change was observed — check Details.", "Verify the swap state in Details before taking any action.", {
        failClosed: true,
        autoRetry: false,
        tone: "warn",
        category: CATEGORIES.CHAIN_EVENT,
      });
    }

    if ((alarmId === "tick-stale" && level === "danger") || /loop\s+may\s+have\s+stopped/i.test(raw)) {
      return makeResult(sanitized || "The background watch loop has not updated recently — check Details.", "Check that the watch loop and nodes are running in Details.", {
        failClosed: true,
        autoRetry: false,
        tone: "danger",
        category: CATEGORIES.LOOP_STOPPED,
      });
    }

    // ---- 2. TRANSIENT / AUTO-RETRYING RECOVERABLE ERRORS
    // Never downgrade mixed policy refusals ("refus...") or reorg notices ("reorg...") into auto-retrying lag/transport.
    // Exclude the TCP transport phrase "connection refused" so normal curl/socket connection errors still translate cleanly.
    const ctx = o.context && typeof o.context === "object" ? o.context : {};
    const noAutoRetry = Boolean(ctx.halted || ctx.oneShot);
    const rawForPolicyCheck = raw.replace(/\bconnection\s+refused\b/gi, "");
    const hasPolicyRefusalOrReorg = /\brefus|\breorg/i.test(rawForPolicyCheck);

    if (!hasPolicyRefusalOrReorg) {
      if (/^(?:second-|noid-disagree|noid-instance-disagree|eth-lag)/.test(alarmId) || DUAL_NODE_RE.test(raw)) {
        const tipDisagree = /disagree\s+on\s+the\s+tip/i.test(raw) && /Parano1d/i.test(raw);
        const summary = noAutoRetry
          ? tipDisagree
            ? "The two Parano1d nodes disagree on the tip."
            : "The backup nodes did not agree on the same chain state."
          : tipDisagree
            ? "The two Parano1d nodes disagree on the tip — waiting for both backup nodes to agree on the same chain state."
            : "Waiting for both backup nodes to agree on the same chain state — checking again automatically.";
        const guidance = noAutoRetry
          ? "Check both backup node connections in Details before trying again."
          : "Checking both backup nodes automatically until they agree.";
        return makeResult(summary, guidance, {
          ...o,
          autoRetry: !noAutoRetry,
          retryLabel: "Checking nodes automatically",
          failClosed: false,
          tone: "warn",
          category: CATEGORIES.DUAL_NODE,
        });
      }

      if (ETH_INDEX_LAG_RE.test(raw)) {
        return makeResult(
          noAutoRetry
            ? "The Ethereum node has not finished indexing the latest block yet."
            : "Waiting for the Ethereum node to index the latest block — checking again automatically.",
          noAutoRetry
            ? "Wait a moment for the node to catch up, then try again."
            : "The node is still indexing recent blocks; no action needed yet.",
          {
            ...o,
            autoRetry: !noAutoRetry,
            retryLabel: "Auto-retrying",
            failClosed: false,
            tone: "warn",
            category: CATEGORIES.ETH_INDEX_LAG,
          },
        );
      }

      if (RPC_TRANSPORT_RE.test(raw)) {
        return makeResult(
          noAutoRetry
            ? "Could not reach a blockchain node just now."
            : "Could not reach a blockchain node just now — retrying automatically.",
          noAutoRetry
            ? "The node connection timed out or was temporarily unavailable. Check your connection and try again."
            : "The node connection timed out or was temporarily unavailable.",
          {
            ...o,
            autoRetry: !noAutoRetry,
            retryLabel: "Retrying automatically",
            failClosed: false,
            tone: "warn",
            category: CATEGORIES.RPC_TRANSPORT,
          },
        );
      }

      if (/^(?:tick-stale|stale-|eth-head-old|noid-head-old)$/.test(alarmId) || NODE_SYNC_LAG_RE.test(raw)) {
        return makeResult(
          noAutoRetry
            ? "Your chain node has not finished syncing yet."
            : "Waiting for your chain node to finish syncing — checking again automatically.",
          noAutoRetry
            ? "Wait for your node to sync a fresh block, then try again."
            : "Your node needs a fresh synced block before the swap can proceed.",
          {
            ...o,
            autoRetry: !noAutoRetry,
            retryLabel: "Auto-retrying",
            failClosed: false,
            tone: "warn",
            category: CATEGORIES.NODE_SYNC_LAG,
          },
        );
      }
    }

    // ---- 3. GENERIC HELPER EXIT / REFUSAL (NOTHING SENT)
    if (o.nothingSent === true || code === "FUNDING_REFUSED" || outcome === "refused_nothing_sent" || NOTHING_SENT_RE.test(raw)) {
      const permanent = Boolean(o.permanent || /permanent/i.test(raw));
      const refusedMatch = /Refused,?\s+nothing\s+sent(?:\s*\(exit\s+(\d+)\))?/i.exec(raw);
      let summary;
      if (refusedMatch) {
        const exitPart = refusedMatch[1] ? ` (exit ${refusedMatch[1]})` : "";
        summary = `Refused, nothing sent${exitPart}. Nothing left your wallet — review Details before trying again.`;
      } else if (code === "FUNDING_REFUSED" || /\bFUNDING_REFUSED\b|vault\s+refused\s+this\s+funding/i.test(raw)) {
        summary = permanent
          ? "Funding was permanently refused — nothing was sent. Check Details to resolve before trying again."
          : "Funding check refused — nothing was sent. Review Details before trying again.";
      } else if (/did\s+not\s+end\s+cleanly/i.test(raw)) {
        summary = "This step did not end cleanly and nothing was sent — review Details before trying again.";
      } else {
        summary = "Nothing was sent — a safety check stopped this step. Review Details before trying again.";
      }
      return makeResult(summary, "Nothing left your wallet; review Details and try again when ready.", {
        autoRetry: false,
        failClosed: permanent,
        tone: permanent ? "danger" : "warn",
        category: CATEGORIES.NOTHING_SENT,
      });
    }

    // ---- 4. FALLBACK (UNKNOWN ERROR, SANITIZED)
    const stripped = sanitized.replace(/^The tick's stderr says:\s*/i, "").trim();
    const summary = stripped.length > 220 ? `${stripped.slice(0, 219)}…` : stripped || "An unexpected error occurred.";
    return makeResult(summary, "See Details for full diagnostic information.", {
      autoRetry: false,
      failClosed: false,
      tone: level === "danger" ? "danger" : level === "info" ? "info" : "warn",
      category: CATEGORIES.UNKNOWN,
    });
  }

  return {
    CATEGORIES,
    translate,
    translateError: translate,
    sanitizeErrorText,
    formatRetryLabel,
  };
});
