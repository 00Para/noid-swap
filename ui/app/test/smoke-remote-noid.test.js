"use strict";
// scripts/smoke-remote-noid.js: the two-node smoke check of remote Parano1d mode. Offline: scripted answers through the injected transport only.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");
const S = require("../../../scripts/smoke-remote-noid");
const { CHECKPOINT, CHECKPOINTS, NOID_SKEW_MAX, NOID_BEHIND_S } = require("../../../desktop/lib/nodecheck");

const SCRIPT = path.join(__dirname, "..", "..", "..", "scripts", "smoke-remote-noid.js");
const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
// the "API keys" in the paths and queries must never be printed
const A = "https://noid-aaa.example.com/v1/SECRETKEY-ONE";
const B = "https://noid-bbb.example.org:8443/v1/SECRETKEY-TWO?token=SECRETQUERY";
const LEAKS = ["noid-aaa.example.com/", "SECRETKEY", "SECRETQUERY", "8443", "/v1/", "token="];

const hashAt = (h) => h.toString(16).padStart(64, "0");
const node = ({ tip = 300000, synced = true, age = 20, checkpointHash = CHECKPOINT.hash, hashes = {}, ...over } = {}) => ({
  paranoid_getNodeStatus: { synced },
  paranoid_blockCount: tip,
  paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? checkpointHash : hashes[p[0]] || hashAt(p[0]), timestamp: NOW_S - age }),
  ...over,
});

function fakePost(handlers, log) {
  return async (url, body) => {
    log.push({ url, method: body.method, params: body.params });
    const h = handlers[url] && handlers[url][body.method];
    if (h === undefined) return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no such method" } };
    const v = typeof h === "function" ? h(body.params) : h;
    if (v instanceof Error) throw v;
    if (v && v.__raw !== undefined) return v.__raw;
    return { jsonrpc: "2.0", id: 1, result: v };
  };
}

async function run(argv, handlers = {}) {
  const log = [];
  let stdout = "";
  let stderr = "";
  const code = await S.main(argv, { post: fakePost(handlers, log), stdout: { write: (s) => (stdout += s) }, stderr: { write: (s) => (stderr += s) }, now: () => NOW });
  return { code, stdout, stderr, log };
}
const rows = (stdout) => stdout.split("\n").filter((l) => /\b(?:PASS|FAIL)$/.test(l) && !/^(?:PASS|FAIL):/.test(l));
const rowOf = (stdout, check, node) => rows(stdout).find((l) => l.startsWith(check + " ") && (node === undefined || l.includes(node)));
const noLeak = (...texts) => {
  for (const t of texts) {
    for (const l of LEAKS) assert.ok(!t.includes(l), `${l} must not appear in ${t}`);
    assert.ok(!/https?:\/\/\S/i.test(t), `no address (scheme followed by anything but a space) may appear in ${t}`); // the rule texts say "an https:// address"
  }
};
const good = () => ({ [A]: node(), [B]: node() });

test("happy path: exit 0, a PASS row for every check of both nodes and the pair, a final PASS line, no address printed", async () => {
  const r = await run(["--noid-rpc", A, "--noid-rpc", B], good());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, "");
  assert.match(r.stdout, /^PASS: all 10 checks passed$/m);
  assert.equal(rows(r.stdout).length, 10);
  assert.ok(rows(r.stdout).every((l) => l.endsWith("PASS")));
  for (const check of ["synced", "tip", "checkpoint", "freshness"]) assert.equal(rows(r.stdout).filter((l) => l.startsWith(check + " ")).length, 2, check);
  assert.ok(rowOf(r.stdout, "skew"));
  assert.ok(rowOf(r.stdout, "agreement"));
  assert.match(r.stdout, /noid-aaa\.example\.com/); // the host names (and only those) are shown
  assert.match(r.stdout, /noid-bbb\.example\.org/);
  noLeak(r.stdout);
});

test("the pinned checkpoint is the one of nodecheck.js (height 279,370) and only read-only height queries go to the two https nodes", async () => {
  assert.ok(Array.isArray(CHECKPOINTS) && Object.isFrozen(CHECKPOINTS));
  assert.strictEqual(CHECKPOINT, CHECKPOINTS[0]);
  assert.equal(CHECKPOINT.height, 279370);
  assert.match(CHECKPOINT.hash, /^[0-9a-f]{64}$/);
  const r = await run(["--noid-rpc=" + A, "--noid-rpc=" + B], good());
  assert.equal(r.code, 0);
  assert.deepEqual([...new Set(r.log.map((l) => l.url))].sort(), [A, B].sort());
  assert.deepEqual([...new Set(r.log.map((l) => l.method))].sort(), ["paranoid_blockCount", "paranoid_getBlockHeader", "paranoid_getNodeStatus"]);
  assert.ok(r.log.filter((l) => l.method === "paranoid_getBlockHeader").some((l) => l.params[0] === 279370));
  for (const l of r.log) assert.ok(l.params.every((p) => Number.isSafeInteger(p)), "only whole-number heights go out");
});

test("--noid-rpc=URL and the spaced form are the same; --timeout-ms is accepted in both forms", async () => {
  assert.equal((await run(["--noid-rpc", A, "--noid-rpc=" + B, "--timeout-ms", "500"], good())).code, 0);
  assert.equal((await run(["--timeout-ms=500", "--noid-rpc=" + A, "--noid-rpc", B], good())).code, 0);
});

test("--help prints the usage on stdout, exit 0, no RPC call", async () => {
  for (const a of [["--help"], ["-h"], ["--noid-rpc", A, "--help"]]) {
    const r = await run(a, good());
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Usage: node scripts\/smoke-remote-noid\.js/);
    assert.match(r.stdout, /--timeout-ms/);
    assert.equal(r.log.length, 0);
  }
});

const G = "https://good-one.example.com/KEY";
const G2 = "https://good-two.example.org/KEY";
const MATRIX = [
  ["http address", ["--noid-rpc", "http://noid-aaa.example.com/SECRETKEY", "--noid-rpc", G2], /https/],
  ["http second address", ["--noid-rpc", G, "--noid-rpc", "http://noid-bbb.example.com/SECRETKEY"], /https/],
  ["raw IPv4", ["--noid-rpc", "https://203.0.113.7/SECRETKEY", "--noid-rpc", G2], /IP address/],
  ["raw IPv4 loopback", ["--noid-rpc", "https://127.0.0.1:9601/SECRETKEY", "--noid-rpc", G2], /IP address/],
  ["raw IPv4 LAN", ["--noid-rpc", G, "--noid-rpc", "https://192.168.1.20/SECRETKEY"], /IP address/],
  ["raw IPv6", ["--noid-rpc", "https://[2001:db8::1]/SECRETKEY", "--noid-rpc", G2], /IP address|plain host name/],
  ["IPv6 loopback", ["--noid-rpc", "https://[::1]:8545/SECRETKEY", "--noid-rpc", G2], /IP address|plain host name/],
  ["decimal/hex IP literal", ["--noid-rpc", "https://2130706433/SECRETKEY", "--noid-rpc", G2], /IP address|plain host name/],
  ["localhost", ["--noid-rpc", "https://localhost:9601/SECRETKEY", "--noid-rpc", G2], /public host name/],
  [".local name", ["--noid-rpc", "https://my-node.local/SECRETKEY", "--noid-rpc", G2], /public host name/],
  [".lan name", ["--noid-rpc", G, "--noid-rpc", "https://nas.lan/SECRETKEY"], /public host name/],
  ["userinfo", ["--noid-rpc", "https://user:SECRETKEY@noid-aaa.example.com/", "--noid-rpc", G2], /user name or password/],
  ["userinfo, user only", ["--noid-rpc", "https://SECRETKEY@noid-aaa.example.com/", "--noid-rpc", G2], /user name or password/],
  ["duplicate host", ["--noid-rpc", "https://noid-aaa.example.com/SECRETKEY", "--noid-rpc", "https://noid-aaa.example.com/SECRETKEY-2"], /different node/],
  ["duplicate host, other port", ["--noid-rpc", "https://noid-aaa.example.com/SECRETKEY", "--noid-rpc", "https://noid-aaa.example.com:8443/SECRETKEY"], /different node/],
  ["duplicate host, other case", ["--noid-rpc", "https://noid-aaa.example.com/SECRETKEY", "--noid-rpc", "https://NOID-AAA.Example.COM/SECRETKEY"], /different node/],
  ["duplicate host, trailing dot", ["--noid-rpc", "https://noid-aaa.example.com/SECRETKEY", "--noid-rpc", "https://noid-aaa.example.com./SECRETKEY"], /different node/],
  ["one node only", ["--noid-rpc", G], /second/],
  ["no node at all", [], /first/],
  ["three nodes", ["--noid-rpc", G, "--noid-rpc", G2, "--noid-rpc", "https://good-three.example.net/KEY"], /exactly two/],
  ["three nodes, third duplicate", ["--noid-rpc", G, "--noid-rpc", G2, "--noid-rpc", G], /exactly two/],
  ["unknown flag", ["--noid-rpc", G, "--noid-rpc", G2, "--verbose"], /unknown option/],
  ["unknown flag with value", ["--noid-rpc", G, "--noid-rpc", G2, "--api-key=SECRETKEY"], /unknown option/],
  ["flag that only starts like a known one", ["--noid-rpcs", G, "--noid-rpc", G2], /unknown option/],
  ["bare positional address", [G, G2], /unexpected argument/],
  ["single-dash flag", ["-x", "--noid-rpc", G, "--noid-rpc", G2], /unexpected argument/],
  ["missing value at the end", ["--noid-rpc", G, "--noid-rpc"], /needs a value/],
  ["missing value before a flag", ["--noid-rpc", "--noid-rpc", G, "--noid-rpc", G2], /needs a value/],
  ["empty inline value", ["--noid-rpc=", "--noid-rpc", G], /needs a value/],
  ["empty separate value", ["--noid-rpc", "", "--noid-rpc", G], /needs a value/],
  ["fragment", ["--noid-rpc", "https://noid-aaa.example.com/SECRETKEY#frag", "--noid-rpc", G2], /./],
  ["non-ASCII host", ["--noid-rpc", "https://nöid-aaa.example.com/SECRETKEY", "--noid-rpc", G2], /non-ASCII/],
  ["non-ASCII path", ["--noid-rpc", "https://noid-aaa.example.com/SECRETKEY-é", "--noid-rpc", G2], /non-ASCII/],
  ["whitespace in the address", ["--noid-rpc", "https://noid-aaa.example.com/SECRET KEY", "--noid-rpc", G2], /whitespace/],
  ["not a URL", ["--noid-rpc", "SECRETKEY", "--noid-rpc", G2], /https/],
  ["single-label host", ["--noid-rpc", "https://SECRETKEY/", "--noid-rpc", G2], /plain host name/],
  ["port out of range", ["--noid-rpc", "https://noid-aaa.example.com:99999/SECRETKEY", "--noid-rpc", G2], /port/],
  ["--timeout-ms zero", ["--noid-rpc", G, "--noid-rpc", G2, "--timeout-ms", "0"], /--timeout-ms/],
  ["--timeout-ms text", ["--noid-rpc", G, "--noid-rpc", G2, "--timeout-ms=soon"], /--timeout-ms/],
  ["--timeout-ms too big", ["--noid-rpc", G, "--noid-rpc", G2, "--timeout-ms", "9999999"], /--timeout-ms/],
  ["--timeout-ms negative", ["--noid-rpc", G, "--noid-rpc", G2, "--timeout-ms", "-5"], /--timeout-ms|needs a value/],
  ["--timeout-ms missing value", ["--noid-rpc", G, "--noid-rpc", G2, "--timeout-ms"], /needs a value/],
  ["--timeout-ms twice", ["--noid-rpc", G, "--noid-rpc", G2, "--timeout-ms", "10", "--timeout-ms", "20"], /twice/],
];

for (const [name, argv, why] of MATRIX) {
  test(`validation: ${name} -> exit 2, nothing sent, no address in the output`, async () => {
    const r = await run(argv, { [G]: node(), [G2]: node() });
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.equal(r.log.length, 0, "no RPC call may be made");
    assert.equal(r.stdout, "", "nothing on stdout");
    assert.match(r.stderr, why);
    const all = r.stdout + r.stderr;
    noLeak(all);
    for (const a of argv) if (a.length > 12 && !a.startsWith("--")) assert.ok(!all.includes(a), "no argument is echoed");
    for (const l of ["noid-aaa", "my-node", "nas.lan", "203.0.113", "192.168", "127.0.0.1", "2001:db8"]) assert.ok(!all.includes(l), `${l} must not be echoed`);
  });
}

test("the production transport is never reached by a bad command line (child process, no network)", () => {
  const bad = spawnSync(process.execPath, [SCRIPT, "--noid-rpc", "http://127.0.0.1:9601/SECRETKEY", "--noid-rpc", "https://good-two.example.org/KEY"], { encoding: "utf8", timeout: 20000 });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  noLeak(bad.stderr);
  assert.ok(!bad.stderr.includes("127.0.0.1"));
  const one = spawnSync(process.execPath, [SCRIPT, "--noid-rpc", "https://good-one.example.com/KEY"], { encoding: "utf8", timeout: 20000 });
  assert.equal(one.status, 2);
  const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8", timeout: 20000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
});

test("the script has a node shebang and is strict", () => {
  const src = require("fs").readFileSync(SCRIPT, "utf8");
  assert.ok(src.startsWith("#!/usr/bin/env node\n\"use strict\";"));
});

test("even a transport that is handed an http address is refused before it sees it (defence in depth)", async () => {
  // validation already stops http; the wrapper is the second lock. A transport spy must never see anything but https://.
  const seen = [];
  const code = await S.main(["--noid-rpc", A, "--noid-rpc", B], {
    post: async (url, body) => {
      seen.push(url);
      return { result: body.method === "paranoid_getNodeStatus" ? { synced: true } : 1 };
    },
    stdout: { write() {} },
    stderr: { write() {} },
    now: () => NOW,
  });
  assert.equal(code, 1);
  assert.ok(seen.length > 0 && seen.every((u) => u.startsWith("https://")));
});

// ---- the checks ----

const failCases = [
  ["a node that is not synced", { [A]: node({ synced: false }), [B]: node() }, "synced", "noid-aaa.example.com"],
  ["a node below the checkpoint", { [A]: node(), [B]: node({ tip: CHECKPOINT.height - 1 }) }, "checkpoint", "noid-bbb.example.org"],
  ["a node on another chain (wrong checkpoint hash)", { [A]: node({ checkpointHash: hashAt(1) }), [B]: node() }, "checkpoint", "noid-aaa.example.com"],
  ["a node with a stale tip", { [A]: node(), [B]: node({ age: NOID_BEHIND_S + 1 }) }, "freshness", "noid-bbb.example.org"],
  ["a height skew of 3", { [A]: node({ tip: 300000 }), [B]: node({ tip: 300003 }) }, "skew", "pair"],
  ["different hashes at the common height", { [A]: node({ hashes: { 300000: hashAt(111) } }), [B]: node({ hashes: { 300000: hashAt(222) } }) }, "agreement", "pair"],
  ["different hashes at the common height, one block apart", { [A]: node({ tip: 300000, hashes: { 300000: hashAt(111) } }), [B]: node({ tip: 300001, hashes: { 300000: hashAt(222) } }) }, "agreement", "pair"],
  ["an rpc error answer", { [A]: node({ paranoid_getNodeStatus: { __raw: { jsonrpc: "2.0", id: 1, error: { code: -1, message: "SECRETKEY went wrong" } } } }), [B]: node() }, "synced", "noid-aaa.example.com"],
  ["a transport failure", { [A]: node(), [B]: node({ paranoid_blockCount: Object.assign(new Error("connect https://noid-bbb.example.org:8443/v1/SECRETKEY-TWO failed"), { kind: "transport" }) }) }, "tip", "noid-bbb.example.org"],
  ["a refused connection", { [A]: node({ paranoid_getNodeStatus: Object.assign(new Error("refused SECRETKEY"), { kind: "refused" }) }), [B]: node() }, "synced", "noid-aaa.example.com"],
  ["a malformed synced answer", { [A]: node({ paranoid_getNodeStatus: { synced: "yes" } }), [B]: node() }, "synced", "noid-aaa.example.com"],
  ["a malformed tip answer", { [A]: node({ paranoid_blockCount: "tall" }), [B]: node() }, "tip", "noid-aaa.example.com"],
  ["a header without a hash", { [A]: node(), [B]: node({ paranoid_getBlockHeader: (p) => ({ timestamp: NOW_S - 5 }) }) }, "tip", "noid-bbb.example.org"],
  ["a header with a short hash", { [A]: node({ paranoid_getBlockHeader: () => ({ hash: "abcd", timestamp: NOW_S }) }), [B]: node() }, "tip", "noid-aaa.example.com"],
  ["a header without a timestamp", { [A]: node({ paranoid_getBlockHeader: () => ({ hash: hashAt(5) }) }), [B]: node() }, "tip", "noid-aaa.example.com"],
  ["a non-object answer", { [A]: node({ paranoid_getNodeStatus: { __raw: "nope" } }), [B]: node() }, "synced", "noid-aaa.example.com"],
  ["an unknown method on a node (no handler)", { [A]: { paranoid_getNodeStatus: { synced: true } }, [B]: node() }, "tip", "noid-aaa.example.com"],
];

for (const [name, handlers, check, who] of failCases) {
  test(`${name} -> exit 1 with a FAIL row of the ${check} check, a final FAIL line, no address printed`, async () => {
    const r = await run(["--noid-rpc", A, "--noid-rpc", B], handlers);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const failRow = rows(r.stdout).find((l) => l.startsWith(check + " ") && l.endsWith("FAIL") && l.includes(who));
    assert.ok(failRow, `a FAIL row for ${check} / ${who} in:\n${r.stdout}`);
    assert.match(r.stdout, new RegExp(`^FAIL: \\d+ of \\d+ checks failed \\(.*\\b${check}\\b`, "m"));
    noLeak(r.stdout, r.stderr);
  });
}

test("a hung node is a timeout: exit 1, FAIL row, the run does not wait for it", async () => {
  const log = [];
  let stdout = "";
  const t0 = Date.now();
  const code = await S.main(["--noid-rpc", A, "--noid-rpc", B, "--timeout-ms", "30"], {
    post: (url, body) => {
      log.push(url);
      return url === A ? new Promise(() => {}) : fakePost({ [B]: node() }, [])(url, body);
    },
    stdout: { write: (s) => (stdout += s) },
    stderr: { write() {} },
    now: () => NOW,
  });
  assert.equal(code, 1);
  assert.ok(Date.now() - t0 < 5000);
  assert.match(rowOf(stdout, "synced", "noid-aaa.example.com"), /timeout.*FAIL$/);
  assert.match(stdout, /^FAIL:/m);
  noLeak(stdout);
});

test("a skew of exactly 2 passes (and the agreement is checked at the lower tip)", async () => {
  assert.equal(NOID_SKEW_MAX, 2);
  const shared = { 300000: hashAt(777), 300001: hashAt(778) };
  const r = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ tip: 300000, hashes: shared }), [B]: node({ tip: 300002, hashes: shared }) });
  assert.equal(r.code, 0, r.stdout);
  assert.match(rowOf(r.stdout, "skew"), /2 blocks.*PASS$/);
  assert.match(rowOf(r.stdout, "agreement"), /height 300000.*PASS$/);
  // the node that is ahead was asked for the common (lower) height
  assert.ok(r.log.some((l) => l.url === B && l.method === "paranoid_getBlockHeader" && l.params[0] === 300000));
  assert.ok(!r.log.some((l) => l.url === A && l.params[0] === 300002));
});

test("a skew of 3 fails the skew row, and a tip exactly at the checkpoint passes", async () => {
  const r = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ tip: CHECKPOINT.height }), [B]: node({ tip: CHECKPOINT.height + 3 }) });
  assert.equal(r.code, 1);
  assert.match(rowOf(r.stdout, "skew"), /3 blocks.*FAIL$/);
  assert.ok(rows(r.stdout).filter((l) => l.startsWith("checkpoint ")).every((l) => l.endsWith("PASS")));
});

test("freshness: exactly the limit passes, one second more fails (the threshold is nodecheck's)", async () => {
  const ok = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ age: NOID_BEHIND_S }), [B]: node() });
  assert.equal(ok.code, 0);
  const stale = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ age: NOID_BEHIND_S + 1 }), [B]: node() });
  assert.equal(stale.code, 1);
});

test("when a node has no tip the dependent rows fail by name and the pair checks are not evaluated", async () => {
  const r = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ paranoid_blockCount: new Error("down") }), [B]: node() });
  assert.equal(r.code, 1);
  for (const check of ["checkpoint", "freshness"]) assert.match(rowOf(r.stdout, check, "noid-aaa.example.com"), /not evaluated.*FAIL$/);
  assert.match(rowOf(r.stdout, "skew"), /not evaluated.*FAIL$/);
  assert.match(rowOf(r.stdout, "agreement"), /not evaluated.*FAIL$/);
  assert.match(rowOf(r.stdout, "synced", "noid-aaa.example.com"), /PASS$/);
});

test("a throwing clock is a FAIL row, never a crash or a leak; main resolves to a status", async () => {
  const code = await S.main(["--noid-rpc", A, "--noid-rpc", B], {
    post: fakePost(good(), []),
    stdout: { write() {} },
    stderr: { write() {} },
    now: () => {
      throw new Error("clock broke " + A);
    },
  });
  assert.equal(code, 1);
});

test("H2 regression: oversized/unsafe numeric values and far-future header timestamps fail closed", async () => {
  const badTips = [
    ["400-digit decimal", "9".repeat(400)],
    ["300-hex-digit", "0x" + "f".repeat(300)],
    ["20-digit unsafe integer", "90071992547409930000"],
    ["negative number", -5],
    ["non-integer float", 300000.25],
  ];
  for (const [label, badVal] of badTips) {
    const r = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ paranoid_blockCount: badVal }), [B]: node() });
    assert.equal(r.code, 1, `${label} tip must fail`);
    assert.match(rowOf(r.stdout, "tip", "noid-aaa.example.com"), /malformed response.*FAIL$/);
    noLeak(r.stdout, r.stderr);
  }
  const badTs = await run(["--noid-rpc", A, "--noid-rpc", B], {
    [A]: node({ paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: "9".repeat(400) }) }),
    [B]: node(),
  });
  assert.equal(badTs.code, 1);
  assert.match(rowOf(badTs.stdout, "tip", "noid-aaa.example.com"), /malformed response.*FAIL$/);

  // Far-future timestamp (> NOID_BEHIND_S ahead of clock) must fail freshness check
  const future = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ age: -(NOID_BEHIND_S + 1) }), [B]: node() });
  assert.equal(future.code, 1);
  assert.match(rowOf(future.stdout, "freshness", "noid-aaa.example.com"), /in the future.*FAIL$/);
  noLeak(future.stdout, future.stderr);

  // Exactly NOID_BEHIND_S in the future still passes
  const edge = await run(["--noid-rpc", A, "--noid-rpc", B], { [A]: node({ age: -NOID_BEHIND_S }), [B]: node() });
  assert.equal(edge.code, 0);
});

test("multi-checkpoint list: skips checkpoints > tip, verifies all checkpoints <= tip, and fails closed on post-fork mismatch", async () => {
  const CP1 = CHECKPOINT;
  const CP2 = { height: 500000, hash: "22".repeat(32) };
  const CP_FUTURE = { height: 700000, hash: "33".repeat(32) };
  const runWithCps = async (handlers, checkpoints) => {
    const log = [];
    let stdout = "";
    let stderr = "";
    const code = await S.main(["--noid-rpc", A, "--noid-rpc", B], {
      post: fakePost(handlers, log),
      stdout: { write: (s) => (stdout += s) },
      stderr: { write: (s) => (stderr += s) },
      now: () => NOW,
      checkpoints,
    });
    return { code, stdout, stderr, log };
  };

  // 1. Tip at 500010: CP1 & CP2 verified and match; CP_FUTURE (> tip) skipped without querying height 700000
  const ok = await runWithCps(
    {
      [A]: node({ tip: 500010, hashes: { [CP2.height]: CP2.hash } }),
      [B]: node({ tip: 500010, hashes: { [CP2.height]: CP2.hash } }),
    },
    [CP1, CP2, CP_FUTURE]
  );
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(ok.log.some((l) => l.method === "paranoid_getBlockHeader" && l.params[0] === CP_FUTURE.height), false, "future checkpoint above tip must be skipped");
  assert.ok(ok.log.some((l) => l.method === "paranoid_getBlockHeader" && l.params[0] === CP2.height), "checkpoint <= tip must be queried");
  assert.match(rowOf(ok.stdout, "checkpoint", "noid-aaa.example.com"), /279370, 500000.*PASS$/);
  noLeak(ok.stdout, ok.stderr);

  // 2. Mismatched hash at CP2 (<= tip) on node B fails closed
  const bad = await runWithCps(
    {
      [A]: node({ tip: 500010, hashes: { [CP2.height]: CP2.hash } }),
      [B]: node({ tip: 500010, hashes: { [CP2.height]: "ff".repeat(32) } }),
    },
    [CP1, CP2]
  );
  assert.equal(bad.code, 1);
  assert.match(rowOf(bad.stdout, "checkpoint", "noid-bbb.example.org"), /500000.*wrong chain.*FAIL$/);
  noLeak(bad.stdout, bad.stderr);
});
