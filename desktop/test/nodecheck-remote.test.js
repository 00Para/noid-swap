"use strict";
// Remote Parano1d mode of the node check ("Two public HTTPS nodes"): offline, scripted answers only. See desktop/lib/nodecheck.js and ui/app/lib/noidremote.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createNodeCheck, httpPost, CHECKPOINT, NOID_SKEW_MAX } = require("../lib/nodecheck");

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const LOCAL = "http://127.0.0.1:9601";
// the "API keys" in the paths must never come back out
const R1 = "https://noid-aaa.example.com/v1/SECRETKEY-ONE";
const R2 = "https://noid-bbb.example.org:8443/v1/SECRETKEY-TWO?token=SECRETQUERY";
const LEAKS = ["noid-aaa", "noid-bbb", "example.com", "example.org", "SECRETKEY", "SECRETQUERY", "8443"];

const hashAt = (h) => h.toString(16).padStart(64, "0");
/** The answers of one public node: synced, a tip, headers that carry the pinned checkpoint hash at its height. */
const node = ({ tip = 300000, synced = true, age = 20, checkpointHash = CHECKPOINT.hash, hashes = {} } = {}) => ({
  paranoid_getNodeStatus: { synced },
  paranoid_blockCount: tip,
  paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? checkpointHash : hashes[p[0]] || hashAt(p[0]), timestamp: NOW_S - age }),
});

function fakePost(handlers, log) {
  return async (url, body) => {
    log.push({ url, method: body.method, params: body.params, body });
    const h = handlers[url] && handlers[url][body.method];
    if (h === undefined) return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: `no ${url}` } };
    const v = typeof h === "function" ? h(body.params) : h;
    if (v instanceof Error) throw v;
    return { jsonrpc: "2.0", id: 1, result: v };
  };
}

const remoteSettings = (over = {}) => () => ({ noid_rpc: LOCAL, noid_mode: "remote", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, eth: {}, ...over });

async function run({ handlers, settings = remoteSettings(), checkpoint = CHECKPOINT }) {
  const log = [];
  const c = createNodeCheck({ post: fakePost(handlers, log), now: () => NOW, settings, checkpoint, autoStart: false });
  const status = await c.checkOnce();
  return { status, log, c };
}
const noLeak = (x) => {
  const text = JSON.stringify(x);
  for (const l of LEAKS) assert.ok(!text.includes(l), `${l} must not appear in ${text}`);
};

test("remote mode, both nodes good: ok, agreement agree, only read-only height queries go out, only to the two https nodes", async () => {
  const { status, log } = await run({ handlers: { [R1]: node(), [R2]: node() } });
  assert.equal(status.noid.state, "ok");
  assert.equal(status.noid.mode, "remote");
  assert.equal(status.noid.chain_checked, true);
  assert.equal(status.noid.ok_since_start, true);
  assert.equal(status.noid.tip, 300000);
  assert.deepEqual(status.noid.remote, { agreement: "agree", skew: 0, nodes: [{ state: "ok" }, { state: "ok" }] });
  noLeak(status);
  assert.ok(log.length > 0);
  // the local node is never asked in remote mode, and only these three read-only methods are sent
  assert.deepEqual([...new Set(log.map((l) => l.url))].sort(), [R1, R2].sort());
  assert.deepEqual([...new Set(log.map((l) => l.method))].sort(), ["paranoid_blockCount", "paranoid_getBlockHeader", "paranoid_getNodeStatus"]);
  // nothing but whole-number heights in the parameters: no key, no passphrase, no address
  for (const l of log) {
    for (const p of l.params) assert.ok(Number.isSafeInteger(p), `${l.method} param ${typeof p}`);
    assert.deepEqual(Object.keys(l.body).sort(), ["id", "jsonrpc", "method", "params"]);
    assert.match(l.url, /^https:\/\//);
  }
});

test("a single remote node is refused: nothing is sent and the state is remote_config (no single-node bypass)", async () => {
  for (const second of [null, "", undefined]) {
    const { status, log } = await run({ handlers: { [R1]: node() }, settings: remoteSettings({ noid_remote_rpc2: second }) });
    assert.equal(log.length, 0, "no request for one node");
    assert.equal(status.noid.state, "remote_config");
    assert.equal(status.noid.ok_since_start, false);
    assert.equal(status.noid.mode, "remote");
    noLeak(status);
  }
  // a flag that says "one node is fine" does not exist and is not honoured
  const { status, log } = await run({ handlers: { [R1]: node() }, settings: remoteSettings({ noid_remote_rpc2: null, single_node_ok: true, noid_single_node_ok: true }) });
  assert.equal(log.length, 0);
  assert.equal(status.noid.state, "remote_config");
});

test("two nodes on the same host name are refused (case, a trailing dot, another port or path do not make another operator)", async () => {
  for (const second of ["https://noid-aaa.example.com/other-key", "https://NOID-AAA.example.com:8443", "https://noid-aaa.example.com./x", R1]) {
    const { status, log } = await run({ handlers: { [R1]: node() }, settings: remoteSettings({ noid_remote_rpc2: second }) });
    assert.equal(log.length, 0, second);
    assert.equal(status.noid.state, "remote_config", second);
    noLeak(status);
  }
});

test("plain http:// to a remote host is refused, and so are credentials in the address, IP literals, local names and a fragment; nothing is sent", async () => {
  const bad = [
    "http://noid-bbb.example.org/v1/SECRETKEY-TWO",
    "https://user:SECRETKEY@noid-bbb.example.org/",
    "https://SECRETKEY@noid-bbb.example.org/",
    "https://127.0.0.1:9601",
    "https://[::1]:9601",
    "https://192.168.1.5/",
    "https://localhost/",
    "https://node.local/",
    "https://noid-bbb.example.org/x#SECRETKEY",
    "https://noid-bbb.example.org:99999/",
    "ftp://noid-bbb.example.org/",
    "wss://noid-bbb.example.org/",
    "//noid-bbb.example.org/",
  ];
  for (const second of bad) {
    for (const slot of ["noid_remote_rpc", "noid_remote_rpc2"]) {
      const other = slot === "noid_remote_rpc" ? { noid_remote_rpc2: R2 } : { noid_remote_rpc: R1 };
      const { status, log } = await run({ handlers: { [R1]: node(), [R2]: node() }, settings: remoteSettings({ ...other, [slot]: second }) });
      assert.equal(log.length, 0, `${slot} ${second.replace(/SECRETKEY/g, "…")}`);
      assert.equal(status.noid.state, "remote_config");
      noLeak(status);
    }
  }
});

test("the notice must be ticked: stored addresses with no tick send nothing", async () => {
  for (const ack of [false, undefined, "true", 1]) {
    const { status, log } = await run({ handlers: { [R1]: node(), [R2]: node() }, settings: remoteSettings({ noid_remote_ack: ack }) });
    assert.equal(log.length, 0);
    assert.equal(status.noid.state, "remote_config");
  }
});

test("without a pinned checkpoint a remote node's chain cannot be verified: refused, nothing sent", async () => {
  const { status, log } = await run({ handlers: { [R1]: node(), [R2]: node() }, checkpoint: null });
  assert.equal(log.length, 0);
  assert.equal(status.noid.state, "remote_config");
});

test("checkpoint mismatch on node 2 (or node 1) is wrong_chain, never ok", async () => {
  const wrong = "ee".repeat(32);
  const second = await run({ handlers: { [R1]: node(), [R2]: node({ checkpointHash: wrong }) } });
  assert.equal(second.status.noid.state, "wrong_chain");
  assert.deepEqual(second.status.noid.remote.nodes, [{ state: "ok" }, { state: "wrong_chain" }]);
  assert.equal(second.status.noid.ok_since_start, false);
  assert.equal(second.status.noid.chain_checked, false);
  noLeak(second.status);
  const first = await run({ handlers: { [R1]: node({ checkpointHash: wrong }), [R2]: node() } });
  assert.equal(first.status.noid.state, "wrong_chain");
  assert.deepEqual(first.status.noid.remote.nodes, [{ state: "wrong_chain" }, { state: "ok" }]);
  // the checkpoint hash is compared case-insensitively and with or without 0x, like the local check
  const same = await run({ handlers: { [R1]: node({ checkpointHash: "0x" + CHECKPOINT.hash.toUpperCase() }), [R2]: node() } });
  assert.equal(same.status.noid.state, "ok");
});

test("a node below the checkpoint height is behind, not ok", async () => {
  const { status } = await run({ handlers: { [R1]: node(), [R2]: node({ tip: CHECKPOINT.height - 1 }) } });
  assert.equal(status.noid.state, "behind");
  assert.equal(status.noid.ok_since_start, false);
});

test("tip skew above 2 blocks is a refusal (disagree); 2 blocks with the same block is fine", async () => {
  assert.equal(NOID_SKEW_MAX, 2);
  const far = await run({ handlers: { [R1]: node({ tip: 300000 }), [R2]: node({ tip: 300003 }) } });
  assert.equal(far.status.noid.state, "disagree");
  assert.equal(far.status.noid.remote.agreement, "disagree");
  assert.equal(far.status.noid.remote.skew, 3);
  assert.equal(far.status.noid.ok_since_start, false);
  assert.equal(far.status.noid.tip, null);
  noLeak(far.status);
  const edge = await run({ handlers: { [R1]: node({ tip: 300000 }), [R2]: node({ tip: 300002 }) } });
  assert.equal(edge.status.noid.state, "ok");
  assert.equal(edge.status.noid.remote.skew, 2);
  assert.equal(edge.status.noid.tip, 300000, "the lower tip is the one the program counts on");
  // the node that is ahead is asked for the block at the LOWER height, and the two hashes are compared there
  const lowerAsks = edge.log.filter((l) => l.url === R2 && l.method === "paranoid_getBlockHeader" && l.params[0] === 300000);
  assert.equal(lowerAsks.length, 1);
});

test("the same height with a different block hash (a fork or a lying node) is disagree", async () => {
  const same = await run({ handlers: { [R1]: node({ tip: 300000, hashes: { 300000: "aa".repeat(32) } }), [R2]: node({ tip: 300000, hashes: { 300000: "bb".repeat(32) } }) } });
  assert.equal(same.status.noid.state, "disagree");
  assert.equal(same.status.noid.remote.agreement, "disagree");
  assert.equal(same.status.noid.remote.skew, 0);
  assert.equal(same.status.noid.ok_since_start, false);
  // skew 2, and the ahead node's block at the lower height differs from the other's tip
  const fork = await run({ handlers: { [R1]: node({ tip: 300000, hashes: { 300000: "aa".repeat(32) } }), [R2]: node({ tip: 300002, hashes: { 300000: "bb".repeat(32) } }) } });
  assert.equal(fork.status.noid.state, "disagree");
});

test("an unsynced node, a stale tip header, a refused connection, a transport failure and a bad answer are each not ok (and never throw)", async () => {
  const stale = await run({ handlers: { [R1]: node(), [R2]: node({ age: 601 }) } });
  assert.equal(stale.status.noid.state, "behind");
  const unsynced = await run({ handlers: { [R1]: node({ synced: false }), [R2]: node() } });
  assert.equal(unsynced.status.noid.state, "behind");
  assert.deepEqual(unsynced.status.noid.remote.nodes, [{ state: "behind" }, { state: "ok" }]);
  const noSyncedField = await run({ handlers: { [R1]: { ...node(), paranoid_getNodeStatus: {} }, [R2]: node() } });
  assert.equal(noSyncedField.status.noid.state, "error", "a node that does not say whether it is synced is not trusted");
  const syncedString = await run({ handlers: { [R1]: { ...node(), paranoid_getNodeStatus: { synced: "true" } }, [R2]: node() } });
  assert.equal(syncedString.status.noid.state, "error", "synced must be the boolean true");
  for (const err of [Object.assign(new Error(`connect refused ${R1}`), { kind: "refused" }), Object.assign(new Error(`transport ${R1} SECRETKEY-ONE`), { kind: "transport" }), new Error("boom SECRETKEY-ONE")]) {
    const r = await run({ handlers: { [R1]: { paranoid_getNodeStatus: err }, [R2]: node() } });
    assert.equal(r.status.noid.state, "error");
    assert.equal(r.status.noid.ok_since_start, false);
    noLeak(r.status);
  }
  // an answer with no block hash
  const noHash = await run({ handlers: { [R1]: { ...node(), paranoid_getBlockHeader: () => ({ timestamp: NOW_S }) }, [R2]: node() } });
  assert.equal(noHash.status.noid.state, "error");
});

test("errors that carry the address or the API key never reach the status (the whole status is scanned)", async () => {
  const boom = (u) => Object.assign(new Error(`failed ${u}`), { kind: "transport", url: u, cause: { url: u } });
  const { status, c } = await run({ handlers: { [R1]: { paranoid_getNodeStatus: boom(R1) }, [R2]: { paranoid_getNodeStatus: boom(R2) } } });
  noLeak(status);
  noLeak(c.status());
  assert.equal(status.noid.state, "error");
});

test("the default is unchanged: local mode asks only the loopback node, even with remote addresses stored and ticked, and its status has no remote fields", async () => {
  const log = [];
  const settings = () => ({ noid_rpc: LOCAL, noid_mode: "local", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, eth: {} });
  const handlers = { [LOCAL]: { paranoid_blockCount: 300000, paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: NOW_S - 20 }) } };
  const c = createNodeCheck({ post: fakePost(handlers, log), now: () => NOW, settings, checkpoint: CHECKPOINT, autoStart: false });
  const s = await c.checkOnce();
  assert.equal(s.noid.state, "ok");
  assert.equal(s.noid.chain_checked, true);
  assert.ok(!("mode" in s.noid) && !("remote" in s.noid));
  assert.deepEqual([...new Set(log.map((l) => l.url))], [LOCAL], "zero requests to a public Parano1d node unless the person switched to remote mode");
  // and a settings object from before the mode existed (no noid_mode at all) is the same
  const log2 = [];
  const c2 = createNodeCheck({ post: fakePost(handlers, log2), now: () => NOW, settings: () => ({ noid_rpc: LOCAL, eth: {} }), checkpoint: CHECKPOINT, autoStart: false });
  assert.equal((await c2.checkOnce()).noid.state, "ok");
  assert.deepEqual([...new Set(log2.map((l) => l.url))], [LOCAL]);
  // a non-loopback address in local mode is still refused without a request, as before
  const log3 = [];
  const c3 = createNodeCheck({ post: fakePost({}, log3), now: () => NOW, settings: () => ({ noid_rpc: R1, noid_mode: "local", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, eth: {} }), checkpoint: CHECKPOINT, autoStart: false });
  assert.equal((await c3.checkOnce()).noid.state, "error");
  assert.equal(log3.length, 0);
});

test("switching modes follows the settings on the next check, with no memory of the other mode", async () => {
  let mode = "remote";
  const log = [];
  const handlers = { [R1]: node(), [R2]: node(), [LOCAL]: { paranoid_blockCount: 300000, paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: NOW_S - 20 }) } };
  const c = createNodeCheck({ post: fakePost(handlers, log), now: () => NOW, settings: () => ({ noid_rpc: LOCAL, noid_mode: mode, noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, eth: {} }), checkpoint: CHECKPOINT, autoStart: false });
  assert.equal((await c.checkOnce()).noid.mode, "remote");
  log.length = 0;
  mode = "local";
  const s = await c.checkOnce();
  assert.ok(!("mode" in s.noid));
  assert.deepEqual([...new Set(log.map((l) => l.url))], [LOCAL]);
});

test("httpPost never follows a redirect, sends only the JSON-RPC body and a content type (no cookie, no credentials), and a refused redirect reads as a transport failure", async () => {
  const realFetch = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push({ url, init });
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ERR_REDIRECT" } });
  };
  try {
    await assert.rejects(
      () => httpPost(R1, { jsonrpc: "2.0", id: 1, method: "paranoid_blockCount", params: [] }),
      (e) => {
        assert.equal(e.kind, "transport");
        assert.ok(!String(e.message).includes("SECRETKEY") && !String(e.message).includes("noid-aaa"));
        return true;
      },
    );
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[0].init.method, "POST");
  assert.deepEqual(Object.keys(seen[0].init.headers), ["content-type"]);
  assert.equal(seen[0].init.credentials, undefined);
  assert.deepEqual(JSON.parse(seen[0].init.body), { jsonrpc: "2.0", id: 1, method: "paranoid_blockCount", params: [] });
});

test("ok_since_start is earned per mode: a good local node does not vouch for two public nodes that disagree, and the other way round", async () => {
  let mode = "local";
  let skew = 0;
  const handlers = {
    [LOCAL]: { paranoid_blockCount: 300000, paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: NOW_S - 20 }) },
    [R1]: node(),
    [R2]: new Proxy({}, { get: (_t, k) => node({ tip: 300000 + skew })[k] }),
  };
  const c = createNodeCheck({ post: fakePost(handlers, []), now: () => NOW, settings: () => ({ noid_rpc: LOCAL, noid_mode: mode, noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, eth: {} }), checkpoint: CHECKPOINT, autoStart: false });
  assert.equal((await c.checkOnce()).noid.ok_since_start, true, "local ok");
  mode = "remote";
  skew = 5;
  const bad = await c.checkOnce();
  assert.equal(bad.noid.state, "disagree");
  assert.equal(bad.noid.ok_since_start, false, "the earlier local answer must not carry over");
  skew = 0;
  assert.equal((await c.checkOnce()).noid.ok_since_start, true);
  mode = "local";
  assert.equal((await c.checkOnce()).noid.ok_since_start, true, "local answers again");
});

test("H2 regression: num() rejects oversized/unsafe integers and checkRemoteNode rejects far-future timestamps", async () => {
  const overflowCases = [
    ["400-digit decimal tip", { paranoid_blockCount: "9".repeat(400) }],
    ["300-hex-digit tip", { paranoid_blockCount: "0x" + "f".repeat(300) }],
    ["20-digit unsafe decimal tip", { paranoid_blockCount: "90071992547409930000" }],
    ["negative number tip", { paranoid_blockCount: -1 }],
    ["float tip", { paranoid_blockCount: 300000.5 }],
    ["400-digit decimal timestamp", { paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: "9".repeat(400) }) }],
    ["300-hex-digit timestamp", { paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: "0x" + "f".repeat(300) }) }],
  ];
  for (const [label, override] of overflowCases) {
    const r = await run({ handlers: { [R1]: { ...node(), ...override }, [R2]: node() } });
    assert.equal(r.status.noid.state, "error", `${label} must fail closed as error`);
    assert.equal(r.status.noid.remote.nodes[0].state, "error", `${label} node 0 must be error`);
    assert.equal(r.status.noid.tip, null, `${label} tip must be null`);
  }
  // Far-future timestamp (> NOID_BEHIND_S ahead of clock) must be marked "behind"
  const future = await run({
    handlers: {
      [R1]: { ...node(), paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: NOW_S + 601 }) },
      [R2]: node(),
    },
  });
  assert.equal(future.status.noid.state, "behind");
  assert.equal(future.status.noid.remote.nodes[0].state, "behind");
  // Exactly NOID_BEHIND_S in the future is still tolerated
  const edge = await run({
    handlers: {
      [R1]: { ...node(), paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: NOW_S + 600 }) },
      [R2]: node(),
    },
  });
  assert.equal(edge.status.noid.state, "ok");
});

test("M1 regression: remote pair swap resets ok_since_start, mid-flight settings change discards stale poll, and invalidate()/recheck() reset immediately", async () => {
  const R3 = "https://noid-ccc.example.net/v1/SECRETKEY-THREE";
  const R4 = "https://noid-ddd.example.io/v1/SECRETKEY-FOUR";
  let cur = { noid_rpc: LOCAL, noid_mode: "remote", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, eth: {} };
  let releaseR1 = null;
  let blockR1 = false;
  const handlers = {
    [LOCAL]: { paranoid_blockCount: 300000, paranoid_getBlockHeader: (p) => ({ height: p[0], hash: p[0] === CHECKPOINT.height ? CHECKPOINT.hash : hashAt(p[0]), timestamp: NOW_S - 20 }) },
    [R1]: node(),
    [R2]: node(),
    [R3]: node({ tip: 300000 }),
    [R4]: node({ tip: 300010 }), // disagrees with R3
  };
  const basePost = fakePost(handlers, []);
  const post = async (url, body, opts) => {
    if (blockR1 && url === R1 && body.method === "paranoid_getNodeStatus") {
      await new Promise((res) => { releaseR1 = res; });
    }
    return basePost(url, body, opts);
  };
  const c = createNodeCheck({ post, now: () => NOW, settings: () => cur, checkpoint: CHECKPOINT, autoStart: false });

  // 1) Pair (R1, R2) succeeds -> ok_since_start = true, no URL leaked in status
  const s1 = await c.checkOnce();
  assert.equal(s1.noid.state, "ok");
  assert.equal(s1.noid.ok_since_start, true);
  assert.ok(!JSON.stringify(s1).includes("SECRETKEY"));

  // 2) Swap to a different remote pair (R3, R4) that disagrees -> ok_since_start MUST reset to false
  cur = { ...cur, noid_remote_rpc: R3, noid_remote_rpc2: R4 };
  const s2 = await c.checkOnce();
  assert.equal(s2.noid.state, "disagree");
  assert.equal(s2.noid.ok_since_start, false, "old pair (R1, R2) must not vouch for new pair (R3, R4)");
  assert.ok(!JSON.stringify(s2).includes("SECRETKEY"));

  // 3) Back to (R1, R2), pause poll mid-flight, switch settings to (R3, R4) before poll resolves -> stale ok discarded!
  cur = { ...cur, noid_remote_rpc: R1, noid_remote_rpc2: R2 };
  blockR1 = true;
  const inflight = c.checkOnce();
  while (!releaseR1) await new Promise((r) => setTimeout(r, 2));
  // Mutate settings while (R1, R2) poll is still in flight
  cur = { ...cur, noid_remote_rpc: R3, noid_remote_rpc2: R4 };
  blockR1 = false;
  releaseR1();
  const sRace = await inflight;
  assert.equal(sRace.noid.ok_since_start, false, "stale in-flight result must be discarded when settings changed mid-flight");
  assert.notEqual(sRace.noid.state, "ok");

  // 4) Earn ok_since_start on (R1, R2), then call invalidate() -> immediate reset to false + pending error state
  cur = { ...cur, noid_remote_rpc: R1, noid_remote_rpc2: R2 };
  assert.equal((await c.checkOnce()).noid.ok_since_start, true);
  c.invalidate();
  const afterInv = c.status();
  assert.equal(afterInv.noid.ok_since_start, false);
  assert.equal(afterInv.noid.state, "error");
  assert.equal(afterInv.noid.tip, null);

  // 5) recheck() invalidates and runs a fresh poll
  const afterRecheck = await c.recheck();
  assert.equal(afterRecheck.noid.state, "ok");
  assert.equal(afterRecheck.noid.ok_since_start, true);
});
