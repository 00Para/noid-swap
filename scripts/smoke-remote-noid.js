#!/usr/bin/env node
"use strict";
/*
 * Smoke check of remote Parano1d mode: are TWO public https:// Parano1d nodes fit to be read as the chain?
 *
 *   node scripts/smoke-remote-noid.js --noid-rpc https://node-a.example.com/KEY --noid-rpc https://node-b.example.org/KEY [--timeout-ms 8000]
 *
 * Read-only. The same three JSON-RPC methods the desktop node check sends (`paranoid_getNodeStatus`, `paranoid_blockCount`,
 * `paranoid_getBlockHeader` with whole-number heights), nothing else; no key, address or passphrase ever leaves this program.
 *
 * Validation is `ui/app/lib/noidremote.js` (`pairProblem`): exactly two https:// addresses, no userinfo, no fragment, no IP literal, no
 * machine-local or LAN name, two different host names. A bad command line sends NOTHING (exit 2).
 *
 * Checks (the thresholds are the ones of `desktop/lib/nodecheck.js`, imported, not copied: CHECKPOINTS, NOID_BEHIND_S, NOID_SKEW_MAX):
 *   per node  synced       paranoid_getNodeStatus says `synced: true`
 *             tip          the tip height and its header (hash, timestamp) are readable
 *             checkpoint   the tip is at or after the pinned checkpoint height AND the block at that height has the pinned hash
 *             freshness    the tip block is at most NOID_BEHIND_S seconds old
 *   the pair  skew         the two tips differ by at most NOID_SKEW_MAX blocks
 *             agreement    both nodes name the same block hash at the lower of the two tips
 *
 * A node address may carry an API key in its path, so it is never printed: only the host name (`hostKey`) and fixed rule texts.
 * Error texts of the transport are never printed either; a failing call is reported as one of a few fixed reasons.
 *
 * Exit status: 0 every check passed; 1 a check failed or a node was unreachable / answered nonsense; 2 usage or validation error
 * (nothing was sent).
 *
 * `main(argv, deps)` is injectable: deps = { post, stdout, stderr, now }. `post(url, body, { timeoutMs }) -> Promise<{result}|{error}>` is
 * the transport of nodecheck.js (`httpPost` in production). Whatever `post` is, it is only ever handed an https:// address.
 */

const NR = require("../ui/app/lib/noidremote");
const NC = require("../desktop/lib/nodecheck");

const EXIT = Object.freeze({ OK: 0, FAIL: 1, USAGE: 2 });
const DEFAULT_TIMEOUT_MS = 8000; // the request timeout of nodecheck.js
const TIMEOUT_MIN_MS = 1;
const TIMEOUT_MAX_MS = 120000;

const USAGE = [
  "Usage: node scripts/smoke-remote-noid.js --noid-rpc <https-url> --noid-rpc <https-url> [--timeout-ms <ms>]",
  "",
  "Checks two public Parano1d nodes (remote mode): synced, pinned checkpoint, tip freshness, tip skew <= " + NC.NOID_SKEW_MAX + ", same block hash at the lower tip.",
  "",
  "  --noid-rpc <url>     a public https:// Parano1d node (give it exactly twice, on two different host names; --noid-rpc=<url> also works)",
  "  --timeout-ms <ms>    time limit of each request, " + TIMEOUT_MIN_MS + " to " + TIMEOUT_MAX_MS + " (default " + DEFAULT_TIMEOUT_MS + ")",
  "  --help               this text",
  "",
  "Node addresses are never printed (they may carry an API key); only host names are.",
  "Exit status: 0 all checks pass, 1 a check failed or a node was unreachable, 2 usage error (nothing was sent).",
  "",
].join("\n");

class UsageError extends Error {}

/**
 * Parse argv (without node and script). Returns { help: true } or { urls: [..], timeoutMs }; throws UsageError with a message that never echoes
 * an argument (an argument may be an address with a key in it).
 */
function parseArgs(argv) {
  const urls = [];
  let timeoutMs = null;
  const takeValue = (name, inline, i) => {
    if (inline !== null) {
      if (inline === "") throw new UsageError(`${name} needs a value`);
      return { value: inline, next: i };
    }
    const v = argv[i + 1];
    if (typeof v !== "string" || v === "" || v.startsWith("--")) throw new UsageError(`${name} needs a value`);
    return { value: v, next: i + 1 };
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== "string") throw new UsageError("unexpected argument");
    if (arg === "--help" || arg === "-h") return { help: true };
    const m = /^(--[A-Za-z][A-Za-z0-9-]*)(?:=([\s\S]*))?$/.exec(arg);
    if (!m) throw new UsageError("unexpected argument (only --noid-rpc, --timeout-ms and --help are accepted)");
    const name = m[1];
    const inline = m[2] === undefined ? null : m[2];
    if (name === "--noid-rpc") {
      const t = takeValue(name, inline, i);
      i = t.next;
      urls.push(t.value);
    } else if (name === "--timeout-ms") {
      if (timeoutMs !== null) throw new UsageError("--timeout-ms given twice");
      const t = takeValue(name, inline, i);
      i = t.next;
      if (!/^\d{1,7}$/.test(t.value) || Number(t.value) < TIMEOUT_MIN_MS || Number(t.value) > TIMEOUT_MAX_MS) {
        throw new UsageError(`--timeout-ms must be a whole number from ${TIMEOUT_MIN_MS} to ${TIMEOUT_MAX_MS}`);
      }
      timeoutMs = Number(t.value);
    } else if (/^--(?:noid-rpc|timeout-ms)/.test(name) || name.length > 24) {
      throw new UsageError("unknown option");
    } else {
      throw new UsageError(`unknown option ${name}`);
    }
  }
  return { urls, timeoutMs: timeoutMs === null ? DEFAULT_TIMEOUT_MS : timeoutMs };
}

/** The two-node rule: nodecheck's / the settings' own `pairProblem`, after the count. No address in the text. */
function validateUrls(urls) {
  if (urls.length > 2) return "exactly two --noid-rpc addresses are needed, never more";
  const p = NR.pairProblem(urls[0], urls[1]);
  if (p) {
    const which = p.key === "first" ? "first --noid-rpc" : p.key === "second" ? "second --noid-rpc" : "--noid-rpc pair";
    return `${which}: ${p.why}`;
  }
  return null;
}

// ---- the node questions (mirroring nodecheck.js: `rpc`, `num`, `normHash`, `checkRemoteNode`, `checkNoidRemote`) ----

function num(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? v : null;
  if (typeof v === "string" && /^\d{1,16}$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (typeof v === "string" && /^0x[0-9a-fA-F]{1,14}$/.test(v)) {
    const n = Number(BigInt(v));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

const normHash = (h) => (h && typeof h === "object" && typeof h.hash === "string" && /^(?:0x)?[0-9a-fA-F]{64}$/.test(h.hash) ? h.hash.toLowerCase().replace(/^0x/, "") : null);
const strip0x = (h) => h.toLowerCase().replace(/^0x/, "");

/** An Error that carries only a fixed reason text (never the transport's own message, which could hold an address). */
const failure = (reason) => Object.assign(new Error(reason), { reason });

/** One JSON-RPC call through the injected transport with a hard time limit; throws failure(reason). */
async function rpc(post, url, method, params, timeoutMs) {
  let timer = null;
  let answer;
  try {
    answer = await Promise.race([
      Promise.resolve().then(() => post(url, { jsonrpc: "2.0", id: 1, method, params }, { timeoutMs })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure("timeout")), timeoutMs);
      }),
    ]);
  } catch (e) {
    if (e && e.reason === "timeout") throw e;
    if (e && e.kind === "refused") throw failure("connection refused");
    throw failure("transport error or timeout");
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!answer || typeof answer !== "object" || answer.error || !("result" in answer)) throw failure("rpc error");
  return answer.result;
}

/** Run one check body; its thrown failure becomes a FAIL row. */
async function row(check, body) {
  try {
    const { ok, value } = await body();
    return { check, value, ok };
  } catch (e) {
    return { check, value: e && e.reason ? e.reason : "internal error", ok: false };
  }
}

const noTip = (check) => ({ check, value: "not evaluated: no tip", ok: false });

/** One node: the four per-node checks. Never throws, never carries the address. */
async function inspectNode({ post, now, url, timeoutMs, checkpoints }) {
  const out = { rows: [], tip: null, hash: null };
  const call = (method, params) => rpc(post, url, method, params, timeoutMs);

  out.rows.push(
    await row("synced", async () => {
      const st = await call("paranoid_getNodeStatus", []);
      if (!st || typeof st !== "object" || typeof st.synced !== "boolean") throw failure("malformed response");
      return { ok: st.synced === true, value: String(st.synced) };
    })
  );

  let ts = null;
  out.rows.push(
    await row("tip", async () => {
      const tip = num(await call("paranoid_blockCount", []));
      if (tip === null || !Number.isSafeInteger(tip) || tip < 0) throw failure("malformed response");
      const header = await call("paranoid_getBlockHeader", [tip]);
      const t = header && typeof header === "object" ? num(header.timestamp) : null;
      const hash = normHash(header);
      if (t === null || hash === null) throw failure("malformed response");
      out.tip = tip;
      out.hash = hash;
      ts = t;
      return { ok: true, value: `height ${tip}` };
    })
  );

  if (out.tip === null) {
    out.rows.push(noTip("checkpoint"), noTip("freshness"));
    return out;
  }

  out.rows.push(
    await row("checkpoint", async () => {
      const list = Array.isArray(checkpoints) ? checkpoints : [];
      if (list.length === 0) return { ok: false, value: "no pinned checkpoints configured" };
      const checked = [];
      for (const cp of list) {
        if (cp.height > out.tip) continue;
        const got = normHash(await call("paranoid_getBlockHeader", [cp.height]));
        if (got === null) throw failure("malformed response");
        if (got !== strip0x(cp.hash)) return { ok: false, value: `block ${cp.height} differs from the pinned hash (wrong chain)` };
        checked.push(cp.height);
      }
      if (checked.length === 0) {
        const earliest = Math.min(...list.map((cp) => cp.height));
        return { ok: false, value: `tip ${out.tip} is before checkpoint ${earliest}` };
      }
      return {
        ok: true,
        value: checked.length === 1 ? `block ${checked[0]} matches the pinned hash` : `blocks ${checked.join(", ")} match the pinned hashes`,
      };
    })
  );

  out.rows.push(
    await row("freshness", async () => {
      const age = Math.floor(now() / 1000) - ts;
      if (age < -NC.NOID_BEHIND_S) {
        return { ok: false, value: `tip block ${-age}s in the future (max ${NC.NOID_BEHIND_S}s)` };
      }
      return { ok: !(age > NC.NOID_BEHIND_S), value: `tip block ${age}s old (max ${NC.NOID_BEHIND_S}s)` };
    })
  );
  return out;
}

/** The two checks of the pair: height skew and hash agreement at the lower tip. */
async function inspectPair({ post, urls, nodes, timeoutMs }) {
  const [a, b] = nodes;
  const rows = [];
  if (a.tip === null || b.tip === null) {
    rows.push({ check: "skew", value: "not evaluated: a node has no tip", ok: false }, { check: "agreement", value: "not evaluated: a node has no tip", ok: false });
    return rows;
  }
  const skew = Math.abs(a.tip - b.tip);
  rows.push({ check: "skew", value: `${skew} block${skew === 1 ? "" : "s"} (max ${NC.NOID_SKEW_MAX})`, ok: skew <= NC.NOID_SKEW_MAX });
  const h = Math.min(a.tip, b.tip);
  rows.push(
    await row("agreement", async () => {
      // the node that is ahead is asked for the lower height; the other one already told the hash of its tip
      const [hashA, hashB] = await Promise.all([
        a.tip === h ? a.hash : rpc(post, urls[0], "paranoid_getBlockHeader", [h], timeoutMs).then(normHash),
        b.tip === h ? b.hash : rpc(post, urls[1], "paranoid_getBlockHeader", [h], timeoutMs).then(normHash),
      ]);
      if (hashA === null || hashB === null) throw failure("malformed response");
      if (hashA !== hashB) return { ok: false, value: `the nodes name different blocks at height ${h}` };
      return { ok: true, value: `same block at height ${h} (${hashA.slice(0, 12)})` };
    })
  );
  return rows;
}

function renderTable(lines) {
  const header = ["CHECK", "NODE", "VALUE", "VERDICT"];
  const widths = header.map((h, c) => Math.max(h.length, ...lines.map((l) => l[c].length)));
  const fmt = (cells) => cells.map((cell, c) => (c === cells.length - 1 ? cell : cell.padEnd(widths[c]))).join("  ");
  return [fmt(header), fmt(widths.map((w) => "-".repeat(w))), ...lines.map(fmt)].join("\n") + "\n";
}

const asWriter = (w, fallback) => {
  if (w && typeof w.write === "function") return (s) => w.write(s);
  if (typeof w === "function") return w;
  return (s) => fallback.write(s);
};

/**
 * Run the smoke check. Resolves to the exit status (0, 1 or 2); never rejects, never exits the process.
 * deps: { post, stdout, stderr, now } (all optional; the defaults are the real transport, the process streams and the wall clock).
 */
async function main(argv, deps = {}) {
  const out = asWriter(deps.stdout, process.stdout);
  const err = asWriter(deps.stderr, process.stderr);
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const basePost = typeof deps.post === "function" ? deps.post : NC.httpPost;
  // defence in depth: whatever the transport is, it is never handed anything but an https:// address
  const post = (url, body, o) => {
    if (typeof url !== "string" || !/^https:\/\//i.test(url)) throw Object.assign(new Error("not https"), { kind: "remote" });
    return basePost(url, body, o);
  };

  let args;
  try {
    args = parseArgs(Array.isArray(argv) ? argv : []);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`error: ${e.message}\nRun with --help for usage.\n`);
    return EXIT.USAGE;
  }
  if (args.help) {
    out(USAGE);
    return EXIT.OK;
  }
  const problem = validateUrls(args.urls);
  if (problem) {
    err(`error: ${problem}\nRun with --help for usage.\n`);
    return EXIT.USAGE;
  }

  const { urls, timeoutMs } = args;
  const checkpoints = Array.isArray(deps.checkpoints) ? deps.checkpoints : NC.CHECKPOINTS;
  const hosts = urls.map((u) => NR.hostKey(u));
  const label = (i) => `${i + 1} ${hosts[i]}`;

  let rows;
  try {
    const nodes = await Promise.all(urls.map((url) => inspectNode({ post, now, url, timeoutMs, checkpoints })));
    const pair = await inspectPair({ post, urls, nodes, timeoutMs });
    rows = [];
    for (const check of ["synced", "tip", "checkpoint", "freshness"]) {
      nodes.forEach((n, i) => {
        const r = n.rows.find((x) => x.check === check);
        rows.push({ ...r, node: label(i) });
      });
    }
    for (const r of pair) rows.push({ ...r, node: "pair" });
  } catch {
    err("error: the check could not be completed\n");
    return EXIT.FAIL;
  }

  const pass = rows.every((r) => r.ok);
  const cpSummary = checkpoints.map((cp) => `block ${cp.height}, hash ${strip0x(cp.hash).slice(0, 12)}...`).join("; ");
  out(
    [
      "Remote Parano1d smoke check (read-only; addresses are never printed)",
      `checkpoint: ${cpSummary} (pinned in desktop/lib/nodecheck.js)`,
      "",
    ].join("\n") + "\n"
  );
  out(renderTable(rows.map((r) => [r.check, r.node, r.value, r.ok ? "PASS" : "FAIL"])));
  const failed = rows.filter((r) => !r.ok);
  out(`\n${pass ? "PASS" : "FAIL"}: ${pass ? `all ${rows.length} checks passed` : `${failed.length} of ${rows.length} checks failed (${[...new Set(failed.map((r) => r.check))].join(", ")})`}\n`);
  return pass ? EXIT.OK : EXIT.FAIL;
}

module.exports = { main, parseArgs, validateUrls, EXIT, USAGE, DEFAULT_TIMEOUT_MS };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write("error: unexpected failure\n");
      process.exitCode = EXIT.FAIL;
    }
  );
}
