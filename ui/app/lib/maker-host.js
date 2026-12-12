"use strict";
/*
 * maker-host: the in-app liquidity provider's MakerExecutor, in its own child process (v0.8.0 P1; invariants I5, I6, I7, I10).
 *
 * Electron main (desktop/lib/makercontrol.js) starts it as `process.execPath maker-host.js` with ELECTRON_RUN_AS_NODE=1 and talks to it in
 * JSON lines. Nothing secret ever reaches argv, the environment or the renderer:
 *
 *   stdin, first line   {"op":"init", ...public fields..., "secrets":{"eth":"<64 hex>","sol":"..","btc":"..","nostr":"..","vaultPass":".."}}
 *                       (built byte by byte by desktop/lib/makerkeys.js buildInitLine; the secrets are decoded here straight from the bytes
 *                       into Buffers, never into JS strings, and the line buffer is zero-filled)
 *   stdin, then         {"op":"pause","reason":R} | {"op":"resume","reason":R} | {"op":"status"} | {"op":"recover","seq":N} | {"op":"stop"}
 *   stdout              {"type":"ready"|"status"|"event"|"stopped"|"error", ...}  (public data only)
 *
 * Stop: {"op":"stop"} withdraws the quotes, stops the executor, zero-fills every key and exits 0. A SIGKILL (or Windows TerminateProcess)
 * loses nothing: the executor's state file and the Rust ledger are written before every step, and the next start is recovery-first.
 * When stdin closes (main died) the host stops the same way.
 *
 * Testable: runHost({ input, output, deps }) takes the streams and the executor factory.
 */

const path = require("node:path");

const MAX_LINE_BYTES = 64 * 1024;
const SECRET_NAMES = Object.freeze(["eth", "sol", "btc", "nostr", "vaultPass"]);
const PAUSE_REASON_RE = /^[a-z0-9_-]{1,40}$/;
const DEFAULT_CYCLE_MS = 5000;

class HostError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const HEXV = (c) => (c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1);

/** Decodes 64 lower-case hex bytes of `buf` at `at` into a fresh 32-byte Buffer (no string is made). */
function hex32At(buf, at) {
  const out = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    const hi = HEXV(buf[at + 2 * i]);
    const lo = HEXV(buf[at + 2 * i + 1]);
    if (hi < 0 || lo < 0) {
      out.fill(0);
      throw new HostError("BAD_INIT", "a secret is not 64 lower-case hex characters");
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/** Writes "0x" + hex(src) into a fresh Buffer (no string). */
function hexBuffer(src, prefix0x) {
  const H = Buffer.from("0123456789abcdef", "ascii");
  const off = prefix0x ? 2 : 0;
  const out = Buffer.alloc(off + src.length * 2);
  if (prefix0x) {
    out[0] = 0x30;
    out[1] = 0x78;
  }
  for (let i = 0; i < src.length; i++) {
    out[off + 2 * i] = H[src[i] >> 4];
    out[off + 2 * i + 1] = H[src[i] & 15];
  }
  return out;
}

/**
 * Parses the init line Buffer: { fields, secrets }. The secrets part has the exact layout buildInitLine writes; it is read from the bytes.
 * Zero-fills `line` before returning or throwing.
 */
function parseInitLine(line) {
  try {
    if (!Buffer.isBuffer(line) || line.length > MAX_LINE_BYTES) throw new HostError("BAD_INIT", "init line missing or too long");
    const marker = Buffer.from('"secrets":{', "ascii");
    const at = line.indexOf(marker);
    if (at < 0 || line.indexOf(marker, at + 1) >= 0) throw new HostError("BAD_INIT", "init line has no single secrets part");
    // public part: everything before ,"secrets" (or {"op":"init", followed directly by secrets)
    let head = line.subarray(0, at).toString("utf8").replace(/,\s*$/, "");
    head = head.endsWith("{") || head.endsWith(",") ? head.replace(/,$/, "") + "}" : head + "}";
    let fields;
    try {
      fields = JSON.parse(head);
    } catch {
      throw new HostError("BAD_INIT", "init line public part is not JSON");
    }
    if (!fields || fields.op !== "init") throw new HostError("BAD_INIT", "first line must be op init");
    delete fields.op;
    const secrets = {};
    let p = at + marker.length;
    try {
      for (let i = 0; i < SECRET_NAMES.length; i++) {
        const pre = Buffer.from(`${i ? "," : ""}"${SECRET_NAMES[i]}":"`, "ascii");
        if (!line.subarray(p, p + pre.length).equals(pre)) throw new HostError("BAD_INIT", "secrets are not in the expected order");
        p += pre.length;
        secrets[SECRET_NAMES[i]] = hex32At(line, p);
        p += 64;
        if (line[p] !== 0x22) throw new HostError("BAD_INIT", "secret not terminated");
        p += 1;
      }
      const tail = line.subarray(p).toString("ascii").replace(/\r?\n$/, "");
      if (tail !== "}}") throw new HostError("BAD_INIT", "init line has trailing data");
    } catch (e) {
      zeroSecrets(secrets);
      throw e;
    }
    return { fields, secrets };
  } finally {
    if (Buffer.isBuffer(line)) line.fill(0);
  }
}

function zeroSecrets(secrets) {
  for (const k of Object.keys(secrets || {})) {
    if (Buffer.isBuffer(secrets[k])) secrets[k].fill(0);
  }
}

/** Splits a byte stream into lines (Buffers), refusing a line longer than MAX_LINE_BYTES. */
function lineReader(input, onLine, onEnd) {
  let pending = Buffer.alloc(0);
  input.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    let all = Buffer.concat([pending, buf]);
    pending.fill(0);
    let nl;
    while ((nl = all.indexOf(0x0a)) >= 0) {
      const line = Buffer.from(all.subarray(0, nl + 1));
      const rest = Buffer.from(all.subarray(nl + 1));
      all.fill(0);
      all = rest;
      onLine(line);
    }
    if (all.length > MAX_LINE_BYTES) {
      all.fill(0);
      all = Buffer.alloc(0);
      onLine(null);
    }
    pending = all;
  });
  input.on("end", () => {
    pending.fill(0);
    onEnd();
  });
}

/** The executor options of the host, from the init line's public fields. Validates paths and the P1 scope (ETH L1 sell-noid). */
function executorOptions(fields) {
  const req = (k) => {
    if (typeof fields[k] !== "string" || !fields[k] || fields[k].includes("\0")) throw new HostError("BAD_INIT", `init field ${k} missing`);
    return fields[k];
  };
  const makerDir = path.resolve(req("makerDir"));
  const under = (p) => {
    const r = path.resolve(p);
    if (r !== makerDir && !r.startsWith(makerDir + path.sep)) throw new HostError("BAD_INIT", "maker paths must stay under <data>/maker");
    return r;
  };
  return {
    live: fields.live === true,
    stateDir: under(path.join(makerDir, "state")),
    sessionsDir: under(path.join(makerDir, "sessions")),
    quotesFile: under(path.join(makerDir, "quotes", "quotes.json")),
    vaultPath: fields.vaultPath ? under(fields.vaultPath) : null,
    spendingWallet: fields.spendingWallet ? under(fields.spendingWallet) : null,
    reservationLedger: under(path.join(makerDir, "state", "ledger.json")),
    makerConfigPath: under(path.join(makerDir, "state", "maker-config.json")),
    remoteNoid: fields.remoteNoid === true,
    relays: Array.isArray(fields.relays) ? fields.relays.filter((u) => typeof u === "string" && /^wss:\/\//.test(u)).slice(0, 8) : [],
    tools: fields.tools && typeof fields.tools === "object" ? fields.tools : null,
    cli: fields.cli && typeof fields.cli === "object" ? fields.cli : {},
    limits: fields.limits && typeof fields.limits === "object" ? fields.limits : {},
    addresses: fields.addresses && typeof fields.addresses === "object" ? fields.addresses : {},
    takerGuardConfig: fields.takerGuardConfig,
    allowProduction: fields.allowProduction === true,
    recoveryOnly: fields.recoveryOnly === true,
    cycleMs: Number.isSafeInteger(fields.cycleMs) && fields.cycleMs >= 250 && fields.cycleMs <= 300_000 ? fields.cycleMs : DEFAULT_CYCLE_MS,
  };
}

/**
 * Runs the host. Resolves with { code } when it stops. deps: { MakerExecutor, createCliAdapters, RelayPool, setTimeout, clearTimeout }.
 */
function runHost({ input = process.stdin, output = process.stdout, deps = {} } = {}) {
  const ME = deps.MakerExecutor || require("./maker-executor").MakerExecutor;
  const makeAdapters = deps.createCliAdapters || require("./maker-executor").createCliAdapters;
  const Pool = deps.RelayPool === undefined ? require("./board/relay").RelayPool : deps.RelayPool;
  const setT = deps.setTimeout || setTimeout;
  const clearT = deps.clearTimeout || clearTimeout;
  const send = (obj) => {
    try {
      output.write(JSON.stringify(obj) + "\n");
    } catch {
      /* main went away: nothing to tell */
    }
  };

  let secrets = null;
  let executor = null;
  let pool = null;
  let timer = null;
  let inFlight = null;
  let stopping = false;
  let initDone = false;
  let recoveredSeq = 0; // the highest wake number whose active-swap pass (begun after the request) completed
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));

  const status = () => {
    if (!executor) return { started: false };
    let st = {};
    try {
      st = executor.status();
    } catch {
      st = {};
    }
    const active = [];
    for (const s of Object.values((executor.state && executor.state.activeSwaps) || {})) {
      if (s.terminal_phase !== null) continue;
      active.push({
        swap_id: s.swap_id,
        side: s.side,
        chain: s.chain,
        network: s.network,
        asset: s.asset,
        phase: s.phase,
        fill_noid_micro: s.fill_noid_micro,
        locked_quote_units: s.locked_quote_units,
        needs_you: s.needs_operator_attention === true,
        parked: s.operator_attention_parked === true,
        reason: s.needs_operator_attention ? String(s.operator_attention_reason || "").slice(0, 200) : null,
      });
    }
    return {
      started: true,
      live: executor.live === true,
      halted: Boolean(executor.state && executor.state.halted),
      haltReasons: executor.state && Array.isArray(executor.state.haltReasons) ? executor.state.haltReasons.slice(-8) : [],
      waiting: executor.waiting ? { code: String(executor.waiting.code), reasons: (executor.waiting.reasons || []).slice(0, 4), since: executor.waiting.since } : null,
      recoveryPending: executor.recoveryPending === true,
      paused: typeof executor.newWorkPausedReasons === "function" ? executor.newWorkPausedReasons() : [],
      remoteNoid: executor.remoteNoid === true,
      openQuotes: Object.values((executor.state && executor.state.quoteMap) || {}).filter((q) => q.status === "open").length,
      activeSwaps: active,
      degraded: Boolean(st.degraded),
      // F5: a node lags (since when, swap-cli's words, and which node: "noid", or "evm" with its chain): the panel words the wait by node
      nodeLag: (() => {
        const lag = typeof executor.nodeLag === "function" ? executor.nodeLag() : null;
        return lag ? { since: lag.since, reason: lag.reason, kind: lag.kind === "evm" ? "evm" : "noid", chain: lag.chain || null } : null;
      })(),
      recoveredSeq,
    };
  };

  const finish = async (code, why) => {
    if (stopping) return done;
    stopping = true;
    if (timer) clearT(timer);
    timer = null;
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        /* ignore */
      }
    }
    if (executor) {
      try {
        await executor.stop({ withdrawQuotes: true });
      } catch (e) {
        send({ type: "error", where: "stop", message: String((e && e.message) || "stop failed").slice(0, 200) });
      }
    }
    if (pool) {
      try {
        pool.stop();
      } catch {
        /* ignore */
      }
    }
    zeroSecrets(secrets);
    send({ type: "stopped", code, why: why || null });
    resolveDone({ code });
    return done;
  };

  const cycle = async () => {
    const tick = await executor.tickActiveSwaps();
    const poll = await executor.pollQuotes();
    send({ type: "status", status: status(), cycle: { ticked: Boolean(tick), polled: Boolean(poll) } });
  };
  const schedule = (ms) => {
    if (stopping) return;
    timer = setT(() => {
      timer = null;
      inFlight = cycle()
        .catch((e) => send({ type: "error", where: "cycle", message: String((e && e.message) || "cycle failed").slice(0, 200) }))
        .finally(() => {
          inFlight = null;
          schedule(ms);
        });
    }, ms);
  };

  const init = async (line) => {
    const parsed = parseInitLine(line);
    secrets = parsed.secrets;
    const o = executorOptions(parsed.fields);
    const s = secrets;
    const adapters = makeAdapters({
      ...o.cli,
      tools: o.tools,
      live: o.live,
      vaultPath: o.vaultPath,
      spendingWallet: o.spendingWallet,
      addresses: o.addresses,
      reservationLedger: o.reservationLedger,
      makerConfigPath: o.makerConfigPath,
      ethKeyStdin: () => hexBuffer(s.eth, true),
      passphraseStdin: () => hexBuffer(s.vaultPass, false),
    });
    // recovery-only (after a relaunch, no new offers): active swaps are watched whatever the relays; quoting needs two
    if (o.live && Pool && o.relays.length < 2 && !o.recoveryOnly) throw new HostError("RELAYS", "at least two relays are needed to quote");
    if (o.live && Pool && o.relays.length >= 2) pool = new Pool({ urls: o.relays, fetchInfo: null });
    const nostrCopy = Buffer.from(s.nostr);
    try {
      executor = new ME({
        live: o.live,
        preset: "miner-auto-sell", // P1: sell-noid only, whatever the snapshot holds
        stateDir: o.stateDir,
        sessionsDir: o.sessionsDir,
        quotesFile: o.quotesFile,
        nostrSecret: nostrCopy,
        addresses: o.addresses,
        limits: o.limits,
        takerGuardConfig: o.takerGuardConfig,
        allowProduction: o.allowProduction,
        allowStaleReclaim: true,
        vaultPath: o.vaultPath,
        relay: pool,
        adapters,
        remoteNoid: o.remoteNoid,
        requireReservation: true,
        requireTakeSlack: true, // P1 deadline slack: every take is judged at the tip first
        allowSimulatedQuotesInLive: false,
      });
    } finally {
      nostrCopy.fill(0);
    }
    executor.on("error", (e) => send({ type: "error", where: "executor", message: String((e && e.message) || "error").slice(0, 200) }));
    for (const ev of ["reservation-refused", "reservation-release-error", "take-slack-refused", "new-work"]) {
      executor.on(ev, (d) => send({ type: "event", event: ev, detail: d }));
    }
    for (const r of Array.isArray(parsed.fields.pausedAtStart) ? parsed.fields.pausedAtStart : []) {
      if (typeof r === "string" && PAUSE_REASON_RE.test(r)) await executor.pauseNewWork(r);
    }
    if (pool) pool.start();
    await executor.start(); // recovery-first: in-flight swaps are resumed before any quote
    send({ type: "ready", status: status() });
    schedule(o.cycleMs);
  };

  const handle = async (line) => {
    if (line === null) {
      send({ type: "error", where: "stdin", message: "line too long" });
      return finish(2, "bad_input");
    }
    if (!initDone) {
      initDone = true;
      try {
        await init(line);
      } catch (e) {
        send({ type: "error", where: "init", code: e && e.code ? String(e.code) : "INIT", message: String((e && e.message) || "init failed").slice(0, 200) });
        return finish(1, "init_failed");
      }
      return undefined;
    }
    let msg;
    try {
      msg = JSON.parse(line.toString("utf8"));
    } catch {
      send({ type: "error", where: "stdin", message: "not JSON" });
      return undefined;
    }
    if (!msg || typeof msg.op !== "string") return undefined;
    if (msg.op === "stop") return finish(0, "stop");
    if (!executor) return undefined;
    if (msg.op === "status") send({ type: "status", status: status() });
    else if (msg.op === "pause" && PAUSE_REASON_RE.test(String(msg.reason))) {
      await executor.pauseNewWork(msg.reason);
      send({ type: "status", status: status() });
    } else if (msg.op === "resume" && PAUSE_REASON_RE.test(String(msg.reason))) {
      executor.resumeNewWork(msg.reason);
      send({ type: "status", status: status() });
    } else if (msg.op === "recover") {
      // after a wake: active swaps first (a pass begun now), then main may lift its wake pauses; a failed pass acknowledges nothing
      const seq = Number.isSafeInteger(msg.seq) && msg.seq > 0 ? msg.seq : null;
      try {
        await executor.tickActiveSwaps();
        if (seq !== null && seq > recoveredSeq) recoveredSeq = seq;
      } catch (e) {
        send({ type: "error", where: "recover", message: String((e && e.message) || "recover failed").slice(0, 200) });
      }
      send({ type: "status", status: status() });
    }
    return undefined;
  };

  let chain = Promise.resolve();
  lineReader(
    input,
    (line) => {
      chain = chain.then(() => handle(line)).catch(() => {});
    },
    () => {
      chain = chain.then(() => finish(0, "stdin_closed"));
    },
  );
  return done;
}

module.exports = { runHost, parseInitLine, executorOptions, hexBuffer, HostError, SECRET_NAMES, MAX_LINE_BYTES };

if (require.main === module) {
  runHost().then(({ code }) => process.exit(code));
}
