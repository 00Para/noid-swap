"use strict";
// v0.8.0 P0 E3 / E6 / E7: the executor's CLI adapters. Packaged tool paths from desktop/lib/program.js, ELECTRON_RUN_AS_NODE for live.js only,
// the hot wallet key and the passphrase piped on stdin (never argv, never env) and zero-filled, and the Rust reservation ledger calls.
// A fake execFn records every call: nothing runs.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCliAdapters } = require("../lib/maker-executor");

const KEY = "0x" + "ab".repeat(32);
const PASS = "correct horse battery staple";

function recorder(reply = () => ({ stdout: '{"ok":true,"ledger":{},"reservations":[],"address":"0x' + "1".repeat(40) + '","nonceLatest":1,"noncePending":1,"status":"x"}', json: null })) {
  const calls = [];
  const execFn = async (bin, args, o) => {
    calls.push({ bin, args: [...args], env: o.env ? { ...o.env } : undefined, stdin: o.stdinData ? Buffer.from(o.stdinData).toString("utf8") : undefined, stdinRef: o.stdinData });
    const r = reply(bin, args);
    return { stdout: r.stdout, stderr: "", json: JSON.parse(r.stdout) };
  };
  return { calls, execFn };
}

const tools = {
  swapCli: ["/App/Resources/bin/swap-cli"],
  liveJs: ["/App/MacOS/No1d Swap", "/App/Resources/app.asar.unpacked/eth/scripts/live.js"],
  solLiveJs: ["/App/MacOS/No1d Swap", "/App/Resources/app.asar.unpacked/sol/scripts/live.js"],
  liveJsEnv: { ELECTRON_RUN_AS_NODE: "1" },
};

test("E6: packaged tool paths; live.js gets ELECTRON_RUN_AS_NODE=1, swap-cli never does", async () => {
  const { calls, execFn } = recorder();
  const a = createCliAdapters({ tools, execFn, ethRpc: "http://127.0.0.1:8545", ethKeyFile: "/k", noidFixture: "/f.json" });
  await a.ethSignerPending();
  assert.equal(calls[0].bin, "/App/MacOS/No1d Swap");
  assert.equal(calls[0].args[0], "/App/Resources/app.asar.unpacked/eth/scripts/live.js");
  assert.equal(calls[0].env.ELECTRON_RUN_AS_NODE, "1");
  await a.reserveSwap({ swap: { swap_id: "s", side: "sell-noid", chain: "eth", network: "mainnet", asset: "ETH", fill_noid_micro: "1", locked_quote_units: "1" } }).catch(() => {});
  const { calls: c2, execFn: e2 } = recorder();
  const b = createCliAdapters({ tools, execFn: e2, reservationLedger: "/l", makerConfigPath: "/c" });
  await b.ledgerStatus();
  const sc = c2[0];
  assert.equal(sc.bin, "/App/Resources/bin/swap-cli");
  assert.ok(!sc.env || sc.env.ELECTRON_RUN_AS_NODE === undefined);
});

test("E7: the hot wallet key goes to live.js --key-stdin, never argv, and the piped buffer is zero-filled", async () => {
  const { calls, execFn } = recorder();
  let handed = [];
  const a = createCliAdapters({
    tools,
    execFn,
    ethRpc: "http://127.0.0.1:8545",
    ethKeyStdin: () => {
      const b = Buffer.from(KEY, "ascii");
      handed.push(b);
      return b;
    },
  });
  await a.ethSignerPending();
  const c = calls[0];
  assert.ok(c.args.includes("--key-stdin"));
  assert.ok(!c.args.includes("--key-file"));
  assert.ok(!c.args.some((x) => x.includes("ab".repeat(32))), "never on argv");
  assert.ok(!c.args.some((x) => x.includes("\u0001")), "the placeholder never reaches a child");
  assert.equal(c.stdin, KEY + "\n");
  assert.ok(Object.values(c.env || {}).every((v) => !String(v).includes("ab".repeat(32))), "never in env");
  assert.ok(handed[0].every((x) => x === 0), "the key buffer is zeroed");
  assert.ok(c.stdinRef.every((x) => x === 0), "the piped buffer is zeroed after the call");
});

test("E7: a bad key from the host is refused before anything runs", async () => {
  const { calls, execFn } = recorder();
  const a = createCliAdapters({ execFn, ethRpc: "http://127.0.0.1:8545", ethKeyStdin: () => Buffer.from("0x1234") });
  await assert.rejects(() => a.ethSignerPending(), /0x and 64 hex/);
  assert.equal(calls.length, 0);
});

test("E7: the passphrase goes to swap-cli --passphrase-stdin, never the environment", async () => {
  const { calls, execFn } = recorder();
  const prev = process.env.SWAP_PASSPHRASE;
  process.env.SWAP_PASSPHRASE = "from-the-environment-never";
  try {
    const a = createCliAdapters({
      execFn,
      noidRpc: "http://127.0.0.1:9999",
      spendingWallet: "/w.json",
      passphraseStdin: () => Buffer.from(PASS, "utf8"),
    });
    await a.fundHtlc({ vaultPath: "/v", bundleFile: "/b.json", live: false });
    const c = calls[0];
    assert.ok(c.args.includes("--passphrase-stdin"));
    assert.ok(!c.args.includes("--passphrase-env"));
    assert.ok(!c.args.includes(PASS));
    assert.equal(c.stdin, PASS + "\n");
    assert.ok(!c.env || c.env.SWAP_PASSPHRASE === undefined, "no passphrase in the child env");
  } finally {
    if (prev === undefined) delete process.env.SWAP_PASSPHRASE;
    else process.env.SWAP_PASSPHRASE = prev;
  }
});

test("E3: fund-htlc carries the reservation; reserve / release / check / status call the Rust ledger with the node addresses", async () => {
  const { calls, execFn } = recorder();
  const a = createCliAdapters({
    execFn,
    noidRpc: "https://rpc1.example.org",
    noidRpc2: "https://rpc2.example.org",
    spendingWallet: "/w.json",
    reservationLedger: "/data/maker/state/ledger.json",
    makerConfigPath: "/data/maker/state/maker-config.json",
  });
  const swap = {
    swap_id: "s1",
    side: "sell-noid",
    chain: "eth",
    network: "mainnet",
    asset: "ETH",
    fill_noid_micro: "1000000",
    locked_quote_units: "5000",
  };
  await a.fundHtlc({ vaultPath: "/v", bundleFile: "/b.json", swap, live: false });
  const f = calls[0].args;
  assert.deepEqual(f.slice(f.indexOf("--reservation-ledger"), f.indexOf("--reservation-ledger") + 6), [
    "--reservation-ledger",
    "/data/maker/state/ledger.json",
    "--reservation",
    "s1",
    "--amount-micronoid",
    "1000000",
  ]);
  await a.reserveSwap({ swap, gasWei: 7 });
  const r = calls[1].args;
  assert.deepEqual(r.slice(0, 2), ["maker", "reserve"]);
  for (const [k, v] of [["--chain", "eth-mainnet"], ["--asset", "eth"], ["--side", "sell-noid"], ["--noid-micro", "1000000"], ["--quote-units", "5000"], ["--gas-wei", "7"], ["--noid-rpc", "https://rpc1.example.org"], ["--noid-rpc-2", "https://rpc2.example.org"]]) {
    assert.equal(r[r.indexOf(k) + 1], v, k);
  }
  await a.releaseSwap({ swap, outcome: "refunded", gasWeiSpent: 3 });
  assert.deepEqual(calls[2].args, ["maker", "release", "--ledger", "/data/maker/state/ledger.json", "--id", "s1", "--outcome", "refunded", "--gas-wei-spent", "3"]);
  await a.ledgerCheck({ swap, quoteUnits: "5000" });
  assert.deepEqual(calls[3].args.slice(0, 6), ["maker", "ledger", "--ledger", "/data/maker/state/ledger.json", "--check", "s1"]);
  await assert.rejects(() => a.releaseSwap({ swap, outcome: "lost" }), /outcome invalid/);
  await assert.rejects(() => a.reserveSwap({ swap: { ...swap, network: "hardhat" } }), (e) => e.code === "UNKNOWN_MARKET");
  await assert.rejects(() => a.reserveSwap({ swap: { ...swap, chain: "sol", network: "rehearsal" } }), (e) => e.code === "UNKNOWN_MARKET");
});

test("E3: a missing ledger file reads as no reservations", async () => {
  const execFn = async () => {
    const e = new Error("no ledger file yet (the first `swap-cli maker reserve` creates it)");
    throw e;
  };
  const a = createCliAdapters({ execFn, reservationLedger: "/l.json" });
  assert.deepEqual((await a.ledgerStatus()).reservations, []);
});

test("T_slack: take-check reads the Parano1d tip, then asks swap-cli about the market at that height", async () => {
  const { calls, execFn } = recorder((bin, args) =>
    args[0] === "noid-preflight"
      ? { stdout: JSON.stringify({ protocol: { tip_height: 812345 } }) }
      : { stdout: JSON.stringify({ ok: false, code: "deadline_slack", reason: "x" }) },
  );
  const a = createCliAdapters({ execFn, noidRpc: "https://rpc1.example.org" });
  const out = await a.takeSlackCheck({ swap: { chain: "eth", network: "sepolia" } });
  assert.deepEqual(out, { ok: false, code: "deadline_slack", reason: "x" });
  assert.equal(calls[0].args[0], "noid-preflight");
  assert.deepEqual(calls[1].args, ["maker", "take-check", "--chain", "eth-sepolia", "--noid-tip", "812345"]);
  await assert.rejects(() => a.takeSlackCheck({ swap: { chain: "eth", network: "base" } }), (e) => e.code === "UNKNOWN_MARKET");
});
