"use strict";
// steps/takersign.js: the v2 taker's two signed answers, built from the run folder's own files (taker-v2.json, run.json, the swap key's address, Bob's swap file),
// never from an argument; the text is the hand-over's own (handover-v2.js signingTextV2) byte for byte.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const steps = require("../lib/steps");
const HV2 = require("../lib/board/handover-v2");
const { makeHarness } = require("./steps-fixtures/harness");
const { BOB_NOID, BOB_ETH } = require("./steps-fixtures/settings");
const { KEY_CANARY, keyOf } = require("./steps-fixtures/rules");
const F = require("./steps-fixtures/spend-fixtures");

const H = [];
test.after(() => {
  for (const h of H) h.cleanup();
});
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const noCalls = (h) => assert.equal(h.calls().length, 0, `a tool was started: ${JSON.stringify(h.calls().map((c) => c.argv.slice(0, 2)))}`);
const callsOf = (h, tool, key) => h.calls(tool).filter((c) => keyOf(c.argv) === key || c.argv[0] === key);

const ORDER_PUB = "a1".repeat(32);
const ORDER_D = "d1".repeat(16);
const SIGN = {
  order_d: ORDER_D,
  swap: "5a".repeat(32),
  maker: ORDER_PUB,
  taker: "7a".repeat(32),
  side: "sell-noid",
  chain: "eth",
  network: "sepolia",
  asset: "ETH",
  target: "0xd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4",
  fill_noid_micro: "5000000",
  locked_quote_units: "1000000000000000",
};
const origin = (over = {}) => ({ v: 1, kind: "taker_v2", take_id: "71".repeat(32), order: { pubkey: ORDER_PUB, d: ORDER_D, id: "e1".repeat(32) }, sign: { ...SIGN, ...over } });

function mk(o = {}) {
  const h = makeHarness({ settings: { role: "bob", ...(o.settings || {}) } });
  H.push(h);
  h.swapFile("bob");
  h.scenario({
    swapCli: { "ethkey emit": { stdout: `${KEY_CANARY}\n` }, bundle: { stdout: "{}\n", stderr: `bundle check: ${F.DIGEST.slice(0, 16)} (x)\nbundle digest: ${F.DIGEST}\n` } },
    liveJs: { "sign-message": { stdout: JSON.stringify({ address: o.signer || BOB_ETH, signature: F.SIG }) } },
  });
  if (o.origin !== null) h.write("taker-v2.json", `${JSON.stringify(o.origin || origin())}\n`);
  h.write("wallet-setup/eth-key.json", '{"sealed":"k"}\n');
  return h;
}

test("TS1: addresses: the text is the hand-over's own v2 text from the folder's files, hex on live.js's line, the key by pipe from the sealed stand-alone file", async () => {
  const h = mk();
  const r = await steps.takerSign(h.ctx, "addresses");
  assert.equal(r.code, 0, r.stdout);
  const text = HV2.signingTextV2("addresses", { ...SIGN, bob_noid: BOB_NOID, bob_counter_addr: BOB_ETH });
  assert.ok(text.startsWith("no1d-swap-v2 addresses\n"));
  assert.ok(r.stdout.includes(`taker-sign: text-sha256 ${sha(text)}`), r.stdout);
  assert.ok(r.stdout.includes(`taker-sign: signature ${F.SIG}`));
  assert.ok(r.stdout.includes(`taker-sign: address ${BOB_ETH}`));
  const live = h.calls("liveJs")[0];
  assert.deepEqual(live.argv, ["sign-message", "--key-stdin", "--message-hex", `0x${Buffer.from(text).toString("hex")}`]);
  assert.equal(live.pass, false, "live.js never gets the passphrase");
  const emit = callsOf(h, "swapCli", "ethkey emit")[0];
  assert.deepEqual([emit.argv[2], emit.pass], [path.join(h.runDir, "wallet-setup", "eth-key.json"), true]);
  assert.ok(!r.stdout.includes(KEY_CANARY));
});

test("TS2: checked: the digest is swap-cli bundle's of Bob's own swap file; the key is that file", async () => {
  const h = mk();
  const r = await steps.takerSign(h.ctx, "checked");
  assert.equal(r.code, 0, r.stdout);
  const text = HV2.signingTextV2("checked", { ...SIGN, bob_counter_addr: BOB_ETH, digest: F.DIGEST });
  assert.ok(r.stdout.includes(`taker-sign: text-sha256 ${sha(text)}`), r.stdout);
  const bundle = callsOf(h, "swapCli", "bundle")[0];
  assert.deepEqual([bundle.argv[1], bundle.pass], [path.join(h.runDir, "bob", "bob.swap.json"), false]);
  assert.equal(callsOf(h, "swapCli", "ethkey emit")[0].argv[2], path.join(h.runDir, "bob", "bob.swap.json"));
});

test("TS3: refused before any tool: no origin, a malformed origin, amounts that are not run.json's, a role of Alice, another word", async () => {
  const none = mk({ origin: null });
  assert.equal((await steps.takerSign(none.ctx, "addresses")).code, 2);
  noCalls(none);
  const bad = mk({ origin: { ...origin(), extra: 1 } });
  assert.equal((await steps.takerSign(bad.ctx, "addresses")).code, 2);
  noCalls(bad);
  const otherMaker = mk({ origin: { ...origin(), sign: { ...SIGN, maker: "b2".repeat(32) } } });
  assert.equal((await steps.takerSign(otherMaker.ctx, "addresses")).code, 2, "context of another order");
  noCalls(otherMaker);
  const fill = mk({ origin: origin({ fill_noid_micro: "5000001" }) });
  const rf = await steps.takerSign(fill.ctx, "addresses");
  assert.equal(rf.code, 2);
  assert.ok(rf.stdout.includes("run.json's amounts are not the take's"));
  noCalls(fill);
  const quote = mk({ origin: origin({ locked_quote_units: "999" }) });
  assert.equal((await steps.takerSign(quote.ctx, "checked")).code, 2);
  noCalls(quote);
  const word = mk();
  assert.equal((await steps.takerSign(word.ctx, "refuse")).code, 2);
  noCalls(word);
  const noKey = mk();
  fs.rmSync(path.join(noKey.runDir, "wallet-setup", "eth-key.json"));
  assert.equal((await steps.takerSign(noKey.ctx, "addresses")).code, 2);
  noCalls(noKey);
  const link = mk({ origin: null });
  if (process.platform !== "win32") {
    const real = path.join(link.runDir, "elsewhere.json");
    fs.writeFileSync(real, JSON.stringify(origin()));
    fs.symlinkSync(real, path.join(link.runDir, "taker-v2.json"));
    assert.equal((await steps.takerSign(link.ctx, "addresses")).code, 2, "a link is not an origin");
    noCalls(link);
  }
});

test("TS4: a signer that is not the swap key, or a bundle with two digests: nothing reported (3)", async () => {
  const other = mk({ signer: "0x" + "99".repeat(20) });
  const r = await steps.takerSign(other.ctx, "addresses");
  assert.equal(r.code, 3);
  assert.ok(!r.stdout.includes("taker-sign: signature"));
  const two = mk();
  two.scenario({ swapCli: { "ethkey emit": { stdout: `${KEY_CANARY}\n` }, bundle: { stdout: "{}\n", stderr: `bundle digest: ${F.DIGEST}\nbundle digest: ${"ab".repeat(32)}\n` } } });
  const r2 = await steps.takerSign(two.ctx, "checked");
  assert.equal(r2.code, 3);
  assert.equal(two.calls("liveJs").length, 0);
});
