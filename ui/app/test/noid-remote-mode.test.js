"use strict";
// Remote Parano1d mode ("Two public HTTPS nodes"): the settings, run.json's create-time rules, the swap form's 8-chain fail-closed caps,
// the swap-cli argv, the approval statement, and a static guard that no secret can be sent to a Parano1d node. Offline.
// The node check is desktop/test/nodecheck-remote.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const NR = require("../lib/noidremote");
const PS = require("../lib/programsettings");
const rs = require("../lib/runsettings");
const common = require("../lib/steps/common");
const prepareStep = require("../lib/steps/prepare");
const restoreLib = require("../lib/restore");
const solOps = require("../lib/sol-ops");
const solRoutes = require("../lib/sol-routes");
const btcOps = require("../lib/btc-ops");
const btcRoutes = require("../lib/btc-routes");
const serverMod = require("../server");
const AP = require("../lib/autopilot");
const { SwapSet } = require("../lib/swapset");
const { makeSettings, ALICE_NOID, BOB_NOID, NOID_PAYOUT, ETH_PAYOUT, ALICE_ETH, CONTRACT } = require("./steps-fixtures/settings");
const { makeHarness } = require("./steps-fixtures/harness");
const {
  assetSpecFor,
  feeDefaultsFor,
  PRODUCTION_FEE_DEFAULTS,
  PINNED_CONTRACT,
  PINNED_ERC20_CONTRACT,
  PROGRAM_PROFILES,
} = require("../lib/swapform");

const R1 = "https://noid-aaa.example.com/v1/SECRETKEY-ONE";
const R2 = "https://noid-bbb.example.org:8443/v1/SECRETKEY-TWO?token=SECRETQUERY";
const LEAKS = ["noid-aaa", "noid-bbb", "example.com", "example.org", "SECRETKEY", "SECRETQUERY"];
const noLeak = (x, extra = []) => {
  const text = typeof x === "string" ? x : JSON.stringify(x);
  for (const l of [...LEAKS, ...extra]) assert.ok(!text.includes(l), `${l} must not appear in ${text}`);
};

const remote = (over = {}) => ({ ...PS.defaults(), noid_mode: "remote", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: true, ...over });
const problemKeys = (settings) => Object.keys(PS.validate(settings));

// ---------------------------------------------------------------- the settings

test("default: local node, no remote address, nothing ticked; effectiveNoid is exactly what was stored (unchanged)", () => {
  const d = PS.defaults();
  assert.equal(d.noid_mode, "local");
  assert.deepEqual([d.noid_remote_rpc, d.noid_remote_rpc2, d.noid_remote_ack], [null, null, false]);
  assert.deepEqual(PS.validate(d), {});
  assert.deepEqual(PS.effectiveNoid(d), { noid_rpc: "http://127.0.0.1:9601", noid_rpc2: null, noid_rpc2_remote: false, remote: false });
  // no verified third-party public Parano1d node is suggested anywhere: the two remote inputs start empty
  assert.equal(JSON.stringify(d).match(/https:\/\/[^"]*/g).every((u) => !/noid|parano/i.test(u)), true);
});

test("a settings.json written before remote mode (none of its four keys) loads as the local node", () => {
  const old = PS.defaults();
  for (const k of ["noid_mode", "noid_remote_rpc", "noid_remote_rpc2", "noid_remote_ack"]) delete old[k];
  const loaded = PS.parseValid(JSON.stringify(old));
  assert.equal(loaded.noid_mode, "local");
  assert.equal(loaded.noid_remote_rpc, null);
  assert.equal(loaded.noid_remote_ack, false);
  assert.equal(PS.effectiveNoid(loaded).remote, false);
});

test("remote mode needs two https nodes on two host names and the ticked notice; a single node is refused with no bypass key", () => {
  assert.deepEqual(PS.validate(remote()), {});
  assert.ok(problemKeys(remote({ noid_remote_rpc2: null })).includes("noid_remote_rpc2"), "one node");
  assert.ok(problemKeys(remote({ noid_remote_rpc: null, noid_remote_rpc2: null })).includes("noid_remote_rpc"), "no node");
  assert.ok(problemKeys(remote({ noid_remote_rpc2: "https://NOID-AAA.example.com:9000/other" })).includes("noid_remote_rpc2"), "same host");
  assert.ok(problemKeys(remote({ noid_remote_rpc2: "https://noid-aaa.example.com./x" })).includes("noid_remote_rpc2"), "same host, trailing dot");
  assert.ok(problemKeys(remote({ noid_remote_ack: false })).includes("noid_remote_ack"), "notice not ticked");
  // a single-node switch is not a setting of this version
  assert.ok(problemKeys({ ...remote(), single_node_ok: true }).includes("single_node_ok"));
  assert.ok(problemKeys({ ...remote(), noid_remote_single_ok: true }).includes("noid_remote_single_ok"));
  // the same pair is fine while the mode is local (stored, never used); a half-set pair is only checked in remote mode
  assert.deepEqual(PS.validate({ ...remote(), noid_mode: "local", noid_remote_ack: false }), {});
  assert.deepEqual(PS.validate({ ...remote({ noid_remote_rpc2: null }), noid_mode: "local" }), {});
  assert.ok(problemKeys({ ...remote(), noid_mode: "both" }).includes("noid_mode"));
});

test("plain http://, credentials, IP literals, local names, fragments are refused in either remote slot; the local node address stays loopback http only", () => {
  const bad = [
    "http://noid-bbb.example.org",
    "https://user:SECRETKEY@noid-bbb.example.org",
    "https://SECRETKEY@noid-bbb.example.org",
    "https://127.0.0.1:9601",
    "https://[::1]:9601",
    "https://10.0.0.5",
    "https://localhost",
    "https://box.local",
    "https://noid-bbb.example.org/x#SECRETKEY",
    "https://noid-bbb.example.org:0",
    "https://noid-bbb.example.org/ spaced",
    "wss://noid-bbb.example.org",
    "noid-bbb.example.org",
  ];
  for (const u of bad) {
    for (const [slot, other] of [["noid_remote_rpc", { noid_remote_rpc2: R2 }], ["noid_remote_rpc2", { noid_remote_rpc: R1 }]]) {
      // in local mode too: the stored addresses must always be well formed
      for (const mode of ["remote", "local"]) {
        const s = { ...remote(other), noid_mode: mode, [slot]: u };
        const errs = PS.validate(s);
        assert.ok(slot in errs, `${mode} ${slot} ${u.replace(/SECRETKEY/g, "…")}`);
        noLeak(JSON.stringify(errs), ["noid-bbb", "SECRETKEY"].filter(() => false));
        assert.ok(!JSON.stringify(errs).includes("SECRETKEY"), "no key text in a message");
      }
    }
  }
  // the local node address is still loopback http only, in either mode
  for (const mode of ["local", "remote"]) {
    assert.ok(problemKeys({ ...remote(), noid_mode: mode, noid_rpc: "https://noid-ccc.example.net" }).includes("noid_rpc"));
    assert.ok(problemKeys({ ...remote(), noid_mode: mode, noid_rpc: "http://example.net:9601" }).includes("noid_rpc"));
  }
  // and the thrown message names the key and the rule, never the address
  try {
    PS.parseValid(JSON.stringify({ ...remote({ noid_remote_rpc2: "http://noid-bbb.example.org/SECRETKEY" }) }));
    assert.fail("must throw");
  } catch (e) {
    assert.ok(e instanceof PS.ProgramSettingsError);
    noLeak(e.message, ["SECRETKEY"]);
    noLeak(JSON.stringify(e.problems));
  }
});

test("the page sees the remote addresses redacted (host only), and sending the shown text back keeps the stored address", () => {
  const stored = remote();
  const v = PS.view(stored);
  assert.equal(v.noid_remote_rpc, "https://noid-aaa.example.com/…");
  assert.equal(v.noid_remote_rpc2, "https://noid-bbb.example.org:8443/…");
  assert.ok(!JSON.stringify(v).includes("SECRETKEY") && !JSON.stringify(v).includes("SECRETQUERY"));
  assert.equal(v.noid_mode, "remote");
  assert.equal(v.noid_remote_ack, true);
  // saving what the page showed keeps the secret paths; a typed address replaces; empty clears
  const merged = PS.merge(stored, { noid_remote_rpc: v.noid_remote_rpc, noid_remote_rpc2: v.noid_remote_rpc2, noid_mode: "remote" });
  assert.equal(merged.noid_remote_rpc, R1);
  assert.equal(merged.noid_remote_rpc2, R2);
  assert.equal(PS.merge(stored, { noid_remote_rpc2: "https://noid-ddd.example.net/k" }).noid_remote_rpc2, "https://noid-ddd.example.net/k");
  assert.equal(PS.merge(stored, { noid_remote_rpc2: null }).noid_remote_rpc2, null);
  assert.ok(problemKeys(PS.merge(stored, { noid_remote_rpc2: null })).includes("noid_remote_rpc2"), "clearing node 2 in remote mode leaves a refused setup");
});

test("effectiveNoid: remote mode gives the two public nodes declared remote; a broken remote setup gives null, never a fall back to the local node", () => {
  assert.deepEqual(PS.effectiveNoid(remote()), { noid_rpc: R1, noid_rpc2: R2, noid_rpc2_remote: true, remote: true });
  for (const bad of [remote({ noid_remote_rpc2: null }), remote({ noid_remote_ack: false }), remote({ noid_remote_rpc2: R1 }), remote({ noid_remote_rpc: "http://a.example.com" })]) {
    assert.equal(PS.effectiveNoid(bad), null);
  }
});

// ---------------------------------------------------------------- 8-chain fail-closed REMOTE_CAPS

test("REMOTE_CAPS covers every supported asset across all 8 chains and fails closed (0n) on unknown assets or unexpected decimals", () => {
  assert.equal(NR.capFor("NOID"), 2_000_000_000n);
  assert.equal(NR.capFor("noid"), 2_000_000_000n);
  assert.equal(NR.capFor("ETH"), 10n ** 17n);
  assert.equal(NR.capFor("eth"), 10n ** 17n);
  assert.equal(NR.capFor("POL"), 500n * 10n ** 18n);
  assert.equal(NR.capFor("BNB"), 4n * 10n ** 17n);
  assert.equal(NR.capFor("SOL"), 1_500_000_000n);
  assert.equal(NR.capFor("BTC"), 500_000n);
  assert.equal(NR.capFor("USDC"), 250_000_000n);
  assert.equal(NR.capFor("USDT"), 250_000_000n);
  assert.equal(NR.capFor("erc20"), 250_000_000n);
  assert.equal(NR.capFor("USDC", { decimals: 18 }), 250n * 10n ** 18n);
  assert.equal(NR.capFor("USDT", { decimals: 18 }), 250n * 10n ** 18n);
  assert.equal(NR.capFor("USDC", { profile: "bsc" }), 250n * 10n ** 18n);
  assert.equal(NR.capFor("USDT", { chain: "bsc" }), 250n * 10n ** 18n);
  // fail closed on unknown assets, prototype keys, empty/non-strings, and unexpected decimal precisions
  for (const bad of ["DAI", "MATIC", "AVAX", "WBTC", "__proto__", "constructor", "prototype", "toString", "", "   ", null, undefined, 42, {}]) {
    assert.equal(NR.capFor(bad), null, String(bad));
    assert.equal(NR.capped(10n ** 18n, bad), 0n, `capped must fail closed to 0n for ${String(bad)}`);
  }
  assert.equal(NR.capFor("USDC", { decimals: 8 }), null);
  assert.equal(NR.capped(2_500_000_000n, "USDC", { decimals: 8 }), 0n);
  assert.equal(NR.capFor("ETH", { decimals: 6 }), null);
  assert.equal(NR.capped(10n ** 18n, "ETH", { decimals: 6 }), 0n);
  assert.equal(NR.capFor("BTC", { decimals: 6 }), null);
  assert.equal(NR.capFor("SOL", { decimals: 18 }), null);
  assert.equal(NR.capped(-1n, "ETH"), 0n);
  assert.equal(NR.capped(100, "ETH"), 0n);
  // lower cap always wins (e.g. Solana/BTC mainnet NOID 500 NOID < 2,000 NOID remote cap; testnet caps < remote caps)
  assert.equal(NR.capped(500_000_000n, "NOID"), 500_000_000n);
  assert.equal(NR.capped(25_000_000_000n, "SOL"), 1_500_000_000n);
  assert.equal(NR.capped(500_000_000n, "SOL"), 500_000_000n);
  assert.equal(NR.capped(25_000_000n, "BTC"), 500_000n);
  assert.equal(NR.capped(500_000n, "BTC"), 500_000n);
  assert.equal(NR.capped(5_000n * 10n ** 18n, "POL"), 500n * 10n ** 18n);
  assert.equal(NR.capped(50n * 10n ** 18n, "POL"), 50n * 10n ** 18n);
  assert.equal(NR.capped(5n * 10n ** 18n, "BNB"), 4n * 10n ** 17n);
  assert.equal(NR.capped(5n * 10n ** 16n, "BNB"), 5n * 10n ** 16n);
});

// ---------------------------------------------------------------- run.json (a new swap)

// a new swap's run.json: the tool makes Alice's own addresses, so a created file has them null
const mk = (over) => makeSettings({ alice_noid: null, alice_eth: null, ...over });
const base = (over) => mk({ noid_rpc: R1, noid_rpc2: R2, noid_rpc2_remote: true, ...over });
const newProblems = (o) => rs.validate(o, { create: true });

test("run.json, new swap with public Parano1d nodes: one node, the same host, a missing remote flag and single_node_ok are each refused; the pair is accepted", () => {
  assert.deepEqual(newProblems(base()), []);
  const keys = (o) => newProblems(o).map((p) => p.split(":")[0]);
  assert.ok(keys(base({ noid_rpc2: null, noid_rpc2_remote: false })).includes("noid_rpc2"), "single remote node");
  assert.ok(keys(base({ noid_rpc2: "https://noid-aaa.example.com:9443/y" })).includes("noid_rpc2"), "same host name");
  assert.ok(keys(base({ noid_rpc2_remote: false })).includes("noid_rpc2_remote"));
  assert.ok(keys(base({ single_node_ok: true })).includes("single_node_ok"));
  assert.ok(keys(base({ noid_rpc2: "http://noid-bbb.example.org" })).length > 0, "plain http second node");
  assert.ok(keys(base({ noid_rpc: "https://user:pw@noid-aaa.example.com" })).includes("noid_rpc"), "credentials");
  assert.ok(keys(base({ noid_rpc: "https://203.0.113.9" })).includes("noid_rpc"), "an IP literal is not a named public operator");
  for (const o of [base({ noid_rpc2: null, noid_rpc2_remote: false }), base({ noid_rpc: "https://user:pw@noid-aaa.example.com" })]) noLeak(newProblems(o).join("; "), ["pw@"]);
  // the same file only being LOADED is not re-judged (a tighter load would block a refund or a sweep)
  assert.deepEqual(rs.validate(base({ noid_rpc2: null, noid_rpc2_remote: false }), { create: false }), []);
  // the default local node needs nothing of this
  assert.deepEqual(newProblems(mk()), []);
  assert.deepEqual(newProblems(mk({ noid_rpc: "http://localhost:9601" })), []);
});

test("run.json caps with public Parano1d nodes: Ethereum, Base, Optimism, Arbitrum, Polygon (POL), BSC (BNB + 18-dec USDT/USDC); local mode keeps full caps", () => {
  const mainnetObj = (profile, over = {}) => {
    const prof = PROGRAM_PROFILES[profile];
    const fees = feeDefaultsFor(profile);
    return base({
      profile,
      chain_id: prof.chain,
      contract: PINNED_CONTRACT[profile],
      eth_rpc2: "https://eth-two.example.net",
      gas_price_gwei: fees.gas_price_gwei,
      priority_fee_gwei: fees.priority_fee_gwei,
      role: "bob",
      bob_eth: null,
      ...over,
    });
  };
  const capProblems = (o) => newProblems(o).filter((p) => /^amount_|^eth_token_amount/.test(p));

  // Ethereum mainnet (ETH, NOID, USDT)
  assert.deepEqual(capProblems(mainnetObj("production", { amount_micronoid: "2000000000", amount_wei: "100000000000000000" })), []);
  assert.match(capProblems(mainnetObj("production", { amount_micronoid: "2000000001" }))[0], /^amount_micronoid: over the cap for swaps through public Parano1d nodes/);
  assert.match(capProblems(mainnetObj("production", { amount_wei: "100000000000000001" }))[0], /^amount_wei: over the cap for swaps through public Parano1d nodes/);

  // Base, Optimism, Arbitrum (0.1 ETH remote cap)
  for (const profile of ["base", "optimism", "arbitrum"]) {
    assert.deepEqual(capProblems(mainnetObj(profile, { amount_micronoid: "2000000000", amount_wei: "100000000000000000" })), [], profile);
    assert.match(capProblems(mainnetObj(profile, { amount_wei: "100000000000000001" }))[0], /over the cap for swaps through public Parano1d nodes/, profile);
  }

  // Polygon PoS (500 POL remote cap)
  assert.deepEqual(capProblems(mainnetObj("polygon", { amount_micronoid: "2000000000", amount_wei: (500n * 10n ** 18n).toString() })), []);
  assert.match(capProblems(mainnetObj("polygon", { amount_wei: (500n * 10n ** 18n + 1n).toString() }))[0], /over the cap for swaps through public Parano1d nodes/);

  // BNB Smart Chain (0.4 BNB remote cap + 250 18-decimal USDT/USDC remote cap)
  assert.deepEqual(capProblems(mainnetObj("bsc", { amount_micronoid: "2000000000", amount_wei: (4n * 10n ** 17n).toString() })), []);
  assert.match(capProblems(mainnetObj("bsc", { amount_wei: (4n * 10n ** 17n + 1n).toString() }))[0], /over the cap for swaps through public Parano1d nodes/);
  const bscUsdt = assetSpecFor("bsc", "USDT");
  const bscV2 = (units) => ({
    ...mainnetObj("bsc", { amount_wei: "0", contract: PINNED_ERC20_CONTRACT.bsc }),
    v: 2,
    eth_asset: "USDT",
    eth_token: bscUsdt.token,
    eth_token_amount: units,
  });
  assert.deepEqual(capProblems(bscV2((250n * 10n ** 18n).toString())), []);
  assert.match(capProblems(bscV2((250n * 10n ** 18n + 1n).toString()))[0], /over the cap for swaps through public Parano1d nodes/);

  // Local mode keeps the full mainnet caps
  const local = (over) => ({
    ...mk({
      profile: "production",
      chain_id: 1,
      contract: PINNED_CONTRACT.production,
      eth_rpc2: "https://eth-two.example.net",
      gas_price_gwei: PRODUCTION_FEE_DEFAULTS.gas_price_gwei,
      priority_fee_gwei: PRODUCTION_FEE_DEFAULTS.priority_fee_gwei,
      role: "bob",
      bob_eth: null,
      ...over,
    }),
  });
  assert.deepEqual(capProblems(local({ amount_micronoid: "20000000000", amount_wei: "1000000000000000000" })), []);

  // Ethereum 6-decimal ERC-20 swap (version 2): 250 USDT is the remote limit
  const spec = assetSpecFor("production", "USDT");
  const v2 = (units, over = {}) => {
    const o = mainnetObj("production", { amount_wei: "0", contract: PINNED_ERC20_CONTRACT.production, ...over });
    return { ...o, v: 2, eth_asset: "USDT", eth_token: spec.token, eth_token_amount: units };
  };
  assert.ok(!newProblems(v2("250000000")).some((p) => /^eth_token_amount/.test(p)));
  assert.match(newProblems(v2("250000001")).find((p) => /^eth_token_amount/.test(p)), /over the cap for swaps through public Parano1d nodes/);

  // a test network's own, lower caps still apply (the lower of the two)
  assert.match(capProblems(base({ amount_micronoid: "20000001" }))[0], /amount_micronoid/);

  // loading is never capped by the remote rule
  assert.deepEqual(rs.validate(mainnetObj("production", { amount_micronoid: "5000000000", amount_wei: "500000000000000000" }), { create: false }).filter((p) => /^amount_/.test(p)), []);
});

// ---------------------------------------------------------------- the swap form

const formSet = Object.create(SwapSet.prototype);
const bobForm = (over = {}) => {
  const profile = over.profile || "production";
  const isErc20 = over.eth_asset === "USDT" || over.eth_asset === "USDC";
  const defaultContract = isErc20 ? (PINNED_ERC20_CONTRACT[profile] || CONTRACT) : (PINNED_CONTRACT[profile] || CONTRACT);
  return {
    role: "bob",
    profile,
    contract_version: "1",
    single_node_ok: false,
    noid_amount: "10",
    ...(isErc20 ? { token_amount: "10" } : { eth_amount: "0.01" }),
    contract: defaultContract,
    eth_payout: ETH_PAYOUT,
    bob_noid: BOB_NOID,
    ...over,
  };
};

test("the swap form in remote mode copies the two public nodes into the new run.json, declared remote, never single_node_ok", () => {
  const ok = formSet.validateForm(bobForm(), remote());
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.runFields.noid_rpc, R1);
  assert.equal(ok.runFields.noid_rpc2, R2);
  assert.equal(ok.runFields.noid_rpc2_remote, true);
  assert.equal(ok.runFields.single_node_ok, false);
  // the run.json the program would write is valid and ends up with exactly those nodes
  const s = rs.newSettings(ok.runFields);
  assert.deepEqual([s.noid_rpc, s.noid_rpc2, s.noid_rpc2_remote], [R1, R2, true]);
  // test network: single_node_ok true is refused in remote mode (it is a choice there in local mode)
  const sep = formSet.validateForm(bobForm({ profile: "sepolia", single_node_ok: true, noid_amount: "5", eth_amount: "0.001" }), remote());
  assert.equal(sep.ok, false);
  assert.ok("single_node_ok" in sep.errors);
  const sepLocal = formSet.validateForm(bobForm({ profile: "sepolia", single_node_ok: true, noid_amount: "5", eth_amount: "0.001" }), PS.defaults());
  assert.equal(sepLocal.ok, true);
  assert.equal(sepLocal.runFields.single_node_ok, true);
  assert.equal(sepLocal.runFields.noid_rpc, "http://127.0.0.1:9601", "default local behaviour unchanged");
  assert.equal(sepLocal.runFields.noid_rpc2, null);
});

test("the swap form in remote mode refuses a broken remote setup (no quiet fall back) and enforces remote caps across all 6 EVM mainnets; local mode keeps full caps", () => {
  for (const bad of [remote({ noid_remote_rpc2: null }), remote({ noid_remote_ack: false })]) {
    const r = formSet.validateForm(bobForm(), bad);
    assert.equal(r.ok, false);
    assert.match(r.errors.profile, /remote Parano1d nodes are not set up correctly/);
  }
  const noid = formSet.validateForm(bobForm({ noid_amount: "2000.000001" }), remote());
  assert.equal(noid.ok, false);
  assert.match(noid.errors.noid_amount, /at most 2,000 NOID while you use public Parano1d nodes/);
  assert.equal(formSet.validateForm(bobForm({ noid_amount: "2000" }), remote()).ok, true);

  const eth = formSet.validateForm(bobForm({ eth_amount: "0.100001" }), remote());
  assert.match(eth.errors.eth_amount, /at most 0\.1 ETH while you use public Parano1d nodes/);
  assert.equal(formSet.validateForm(bobForm({ eth_amount: "0.1" }), remote()).ok, true);

  // Polygon PoS: 500 POL cap
  assert.equal(formSet.validateForm(bobForm({ profile: "polygon", eth_amount: "500" }), remote()).ok, true);
  const polOver = formSet.validateForm(bobForm({ profile: "polygon", eth_amount: "500.000001" }), remote());
  assert.equal(polOver.ok, false);
  assert.match(polOver.errors.eth_amount, /at most 500 POL while you use public Parano1d nodes/);

  // BNB Smart Chain: 0.4 BNB cap and 250 18-decimal USDT cap
  assert.equal(formSet.validateForm(bobForm({ profile: "bsc", eth_amount: "0.4" }), remote()).ok, true);
  const bnbOver = formSet.validateForm(bobForm({ profile: "bsc", eth_amount: "0.400001" }), remote());
  assert.equal(bnbOver.ok, false);
  assert.match(bnbOver.errors.eth_amount, /at most 0\.4 BNB while you use public Parano1d nodes/);
  assert.equal(formSet.validateForm(bobForm({ profile: "bsc", eth_asset: "USDT", token_amount: "250" }), remote()).ok, true);
  const bscUsdtOver = formSet.validateForm(bobForm({ profile: "bsc", eth_asset: "USDT", token_amount: "250.000001" }), remote());
  assert.equal(bscUsdtOver.ok, false);
  assert.match(bscUsdtOver.errors.token_amount, /at most 250 USDT while you use public Parano1d nodes/);

  // Base, Optimism, Arbitrum: 0.1 ETH and 250 USDC caps
  for (const profile of ["base", "optimism", "arbitrum"]) {
    assert.equal(formSet.validateForm(bobForm({ profile, eth_amount: "0.1" }), remote()).ok, true, profile);
    assert.equal(formSet.validateForm(bobForm({ profile, eth_amount: "0.100001" }), remote()).ok, false, profile);
    assert.equal(formSet.validateForm(bobForm({ profile, eth_asset: "USDC", token_amount: "250" }), remote()).ok, true, `${profile} USDC`);
    assert.equal(formSet.validateForm(bobForm({ profile, eth_asset: "USDC", token_amount: "250.000001" }), remote()).ok, false, `${profile} USDC over`);
  }

  // local mode: the form adds no remote cap, and holds the mainnet caps (20,000 NOID, 1 ETH) as before
  const big = formSet.validateForm(bobForm({ noid_amount: "20000", eth_amount: "1" }), PS.defaults());
  assert.equal(big.ok, true, JSON.stringify(big.errors));
  assert.doesNotThrow(() => rs.newSettings(big.runFields));
  const over = formSet.validateForm(bobForm({ noid_amount: "20000.000001" }), PS.defaults());
  assert.equal(over.ok, false);
  assert.match(over.errors.noid_amount, /over the cap of the production profile/);
});

test("runJsonBase: local mode is byte-for-byte what it was; remote mode refuses a broken setup", () => {
  const ps = PS.defaults();
  const b = formSet.runJsonBase(ps, "sepolia");
  assert.deepEqual([b.noid_rpc, b.noid_rpc2, b.noid_rpc2_remote], ["http://127.0.0.1:9601", null, false]);
  const withTwo = { ...ps, noid_rpc2: "http://127.0.0.1:9602", noid_rpc2_remote: true };
  const b2 = formSet.runJsonBase(withTwo, "sepolia");
  assert.deepEqual([b2.noid_rpc, b2.noid_rpc2, b2.noid_rpc2_remote], ["http://127.0.0.1:9601", "http://127.0.0.1:9602", true]);
  assert.throws(() => formSet.runJsonBase(remote({ noid_remote_rpc2: null }), "sepolia"));
  const r = formSet.runJsonBase(remote(), "sepolia");
  assert.deepEqual([r.noid_rpc, r.noid_rpc2, r.noid_rpc2_remote, r.single_node_ok], [R1, R2, true, false]);
});

// ---------------------------------------------------------------- swap-cli argv

test("argv: a remote run passes --transport curl, both nodes as --noid-rpc, --noid-rpc2-is-remote and never --single-node-ok", () => {
  const ctx = { settings: base({ eth_rpc2: "https://eth-two.example.net", single_node_ok: false }), tools: { curl: "/usr/bin/curl" } };
  const f = common.nodeFlags(ctx);
  assert.deepEqual(f.slice(0, 4), ["--transport", "curl", "--noid-rpc", R1]);
  const noidAt = f.reduce((a, x, i) => (x === "--noid-rpc" ? [...a, i] : a), []);
  assert.equal(noidAt.length, 2);
  assert.deepEqual(noidAt.map((i) => f[i + 1]), [R1, R2]);
  assert.ok(f.includes("--noid-rpc2-is-remote"));
  assert.ok(!f.includes("--single-node-ok"));
  assert.ok(!f.includes("--allow-plain-http"));
  assert.deepEqual(f.slice(f.indexOf("--curl-path")), ["--curl-path", "/usr/bin/curl"]);
  // the wallet commands use curl too (https is refused by the default transport)
  const w = common.walletNoidFlags(ctx);
  assert.deepEqual(w.slice(0, 4), ["--transport", "curl", "--noid-rpc", R1]);
  // the default local run is unchanged: one loopback node, no remote flag
  const local = common.nodeFlags({ settings: makeSettings(), tools: {} });
  assert.deepEqual(local.slice(0, 4), ["--transport", "curl", "--noid-rpc", "http://127.0.0.1:9601"]);
  assert.equal(local.filter((x) => x === "--noid-rpc").length, 1);
  assert.ok(!local.includes("--noid-rpc2-is-remote"));
  // no secret is a flag value: the only passphrase-ish flags name an environment variable, and none is in these lists
  for (const x of [...f, ...w]) assert.ok(!/pass|secret|seed|mnemonic|key/i.test(x) || x === R1 || x === R2 || x === "--curl-path" || x === "/usr/bin/curl" || /^https:/.test(x), x);
});

test("the swap-cli curl transport disables .curlrc (-q), follows no redirect, restricts protocols to http/https, passes URL/body via -K - stdin config, and redacts addresses in stderr/messages (static check of the Rust source)", () => {
  const exec = fs.readFileSync(path.join(__dirname, "../../../swap-cli/src/watch/exec.rs"), "utf8");
  assert.match(exec, /"-q"/);
  assert.match(exec, /"--proto",\s*"=http,https"/);
  assert.match(exec, /"--proto-redir",\s*"=http,https"/);
  assert.match(exec, /"-K",\s*"-"/);
  assert.match(exec, /scrub_sensitive_urls/);
  assert.match(exec, /redact_url_for_error/);
  assert.doesNotMatch(exec.replace(/\/\/.*$/gm, ""), /"-L"|"--location"/, "curl must never be told to follow redirects");
  const main = fs.readFileSync(path.join(__dirname, "../../../swap-cli/src/main.rs"), "utf8");
  assert.match(main, /fn scrub_urls/);
  assert.match(main, /fn check_plain_http/);
});

// ---------------------------------------------------------------- the approval statement

test("approval: a swap through public nodes adds one disclosure statement for both roles; the default list is unchanged", () => {
  for (const role of ["alice", "bob"]) {
    for (const wallet of [true, false]) {
      const plain = AP.requiredStatements(role, wallet, false, true, false, {});
      const withRemote = AP.requiredStatements(role, wallet, false, true, false, { remoteNoid: true });
      assert.deepEqual(withRemote, [...plain, "remote_noid_nodes"]);
      assert.deepEqual(AP.requiredStatements(role, wallet, false, true, false, { remoteNoid: false }), plain);
    }
  }
  const text = AP.statementText("remote_noid_nodes", null, {});
  assert.match(text, /two public nodes, not my own/);
  assert.match(text, /see my IP address/);
  assert.match(text, /work together they can lie about the chain/);
  assert.match(text, /local Parano1d node is safer/);
  assert.equal(text, NR.REMOTE_STATEMENT);
  // with the stablecoin and the restore statements, the order stays: base, issuer risk, remote notice, one computer
  assert.deepEqual(AP.requiredStatements("bob", true, false, true, false, { asset: "USDT", remoteNoid: true, restored: true }).slice(-3), ["stablecoin_issuer_risk", "remote_noid_nodes", "one_computer"]);
});

// ---------------------------------------------------------------- no secret reaches a Parano1d node

test("static guard: swap-cli's Parano1d JSON-RPC calls are read-only queries plus locally proved submitTxIntent; wallet-scoped methods live only in the receipts tool, which the program never starts", () => {
  const src = path.join(__dirname, "../../../swap-cli/src");
  const READ_ONLY = new Set([
    "paranoid_blockCount", "paranoid_estimateFeeDetailed", "paranoid_getBlockHash", "paranoid_getBlockHeader", "paranoid_getChainInfo", "paranoid_getContractProtocol",
    "paranoid_getEpochAnchor", "paranoid_getMempoolEntry", "paranoid_getMempoolInfo", "paranoid_getMempoolStats", "paranoid_getNodeStatus", "paranoid_getObjectInstances",
    "paranoid_getObjectStatus", "paranoid_getPeerCount", "paranoid_getPendingObjectCalls", "paranoid_getSlotHints", "paranoid_getSlotHintsSalted", "paranoid_getSlotsByOwner", "paranoid_getTx",
  ]);
  const SUBMIT = "paranoid_submitTxIntent";
  const RECEIPTS_ONLY = /^paranoid_(wallet[A-Za-z]*|exportObjectReceipt|verifyObjectReceipt)$/;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith(".rs") ? [path.join(d, e.name)] : []));
  const found = new Map();
  for (const f of walk(src)) {
    const rel = path.relative(src, f).split(path.sep).join("/");
    for (const m of fs.readFileSync(f, "utf8").matchAll(/"(paranoid_[A-Za-z0-9]+)"/g)) {
      if (!found.has(m[1])) found.set(m[1], new Set());
      found.get(m[1]).add(rel);
    }
  }
  assert.ok(found.size >= 15, "the scan found the methods");
  for (const [method, files] of found) {
    if (READ_ONLY.has(method) || method === SUBMIT) continue;
    assert.ok(RECEIPTS_ONLY.test(method), `unexpected Parano1d method ${method} in ${[...files].join(", ")}`);
    assert.deepEqual([...files], ["parano1d_ext/receipts.rs"], `${method} (a wallet-scoped or receipt method) may only be used by the receipts tool`);
  }
  // the program's UI/steps never start the receipts tool
  const lib = path.join(__dirname, "../lib");
  for (const f of [...walk2(lib)]) {
    const text = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(text, /["'`]receipts["'`]\s*[,)\]]|ext receipts|object-receipt|watch-object|import-object-receipt/i, `${path.relative(lib, f)} must not start the receipts tool`);
  }
  // submitTxIntent takes one hex string: the already-proved transaction (client/mod.rs), nothing else
  const client = fs.readFileSync(path.join(src, "client/mod.rs"), "utf8");
  assert.match(client, /call\("paranoid_submitTxIntent",\s*serde_json::json!\(\[intent_hex\]\)\)/);
});

function* walk2(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) yield* walk2(p);
    else if (e.name.endsWith(".js")) yield p;
  }
}

test("the shared rules module: every refusal message names a rule and never the address", () => {
  const inputs = ["http://noid-zzz.example.com/SECRETKEY", "https://user:SECRETKEY@noid-zzz.example.com", "https://noid-zzz.example.com/x#SECRETKEY", "https://127.0.0.1/SECRETKEY", "https://SECRETKEY"];
  for (const u of inputs) {
    const why = NR.remoteUrlProblem(u);
    assert.equal(typeof why, "string");
    assert.ok(!why.includes("SECRETKEY") && !why.includes("noid-zzz"), why);
    const pair = NR.pairProblem(u, R2);
    assert.ok(!JSON.stringify(pair).includes("SECRETKEY"));
  }
  assert.equal(NR.isRemoteNoidUrl("http://127.0.0.1:9601"), false);
  assert.equal(NR.isRemoteNoidUrl("https://127.0.0.1:9601"), false, "a local TLS front is left as it was");
  assert.equal(NR.isRemoteNoidUrl(R1), true);
  assert.equal(NR.capped(20_000_000_000n, "noid"), 2_000_000_000n);
  assert.equal(NR.capped(1_000n, "noid"), 1_000n, "the lower cap wins");
});

// ---------------------------------------------------------------- audit regression tests (H1, M2, M3, L1, L2, Info)

test("M3 & Info regression: strict lowercase https://, URL_CHARS allowlist, and capFor() rejects 18-decimal USDC/USDT on non-BSC profiles/chains", () => {
  // Uppercase HTTPS:// must be rejected by remoteUrlProblem & pairProblem, yet still detected by isRemoteNoidUrl so remote restrictions trigger
  assert.equal(NR.isRemoteNoidUrl("HTTPS://noid-aaa.example.com"), true);
  assert.equal(typeof NR.remoteUrlProblem("HTTPS://noid-aaa.example.com"), "string");
  assert.equal(typeof NR.remoteUrlProblem("Https://noid-aaa.example.com"), "string");
  assert.ok(NR.pairProblem("HTTPS://noid-aaa.example.com", R2) !== null);

  // Shell / HTML metacharacters must be rejected by URL_CHARS allowlist
  for (const ch of ['"', "'", "<", ">", "`", "$", ";", "|", "{", "}"]) {
    const u = `https://noid-aaa.example.com/v1/key${ch}x`;
    assert.equal(typeof NR.remoteUrlProblem(u), "string", `metachar ${JSON.stringify(ch)} must be refused`);
    assert.ok(NR.pairProblem(u, R2) !== null, `pairProblem must refuse metachar ${JSON.stringify(ch)}`);
  }

  // Info polish: 18-decimal USDC/USDT only allowed on BSC (or when profile/chain omitted)
  assert.equal(NR.capFor("USDC", { decimals: 18, profile: "production" }), null);
  assert.equal(NR.capFor("USDT", { decimals: 18, profile: "polygon" }), null);
  assert.equal(NR.capFor("USDC", { decimals: 18, chain: "eth" }), null);
  assert.equal(NR.capFor("USDT", { decimals: 18, chain: "sol" }), null);
  assert.equal(NR.capFor("USDC", { decimals: 18, profile: "bsc", chain: "eth" }), null);
  assert.equal(NR.capFor("USDC", { decimals: 18, profile: "bsc" }), 250n * 10n ** 18n);
  assert.equal(NR.capFor("USDT", { decimals: 18, chain: "bsc" }), 250n * 10n ** 18n);
  assert.equal(NR.capped(2_500n * 10n ** 18n, "USDC", { decimals: 18, profile: "production" }), 0n);
});

test("L1 regression: autopilot.authorize() refuses remote-mode spend if approval file lacks remote_noid_nodes statement", () => {
  const actionsMock = {
    programMode: true,
    runFolder: () => os.tmpdir(),
    walletRun: () => ({ use_swap_wallet: false }),
    settingsSource: { load: () => ({ ok: true, settings: base() }) },
    audit: { append() {} },
  };
  const ap = new AP.Autopilot(actionsMock, { now: () => 1_700_000_000_000 });
  assert.equal(ap.remoteNoidRun(), true);
  // Stub approvalState to simulate a tampered/legacy approval file missing "remote_noid_nodes"
  ap.approvalState = () => ({
    in_force: true,
    hash: "a".repeat(64),
    file: { role: "alice", statements: ["alice_no_close_before_expiry"] },
  });
  const spend = { role: "alice", id: "claim", kind: "claim_eth", replace: false };
  assert.equal(ap.authorize(ap.token, spend, {}, 1_700_000_000_000), null, "missing remote_noid_nodes statement must be refused");

  // With remote_noid_nodes present, authorize() succeeds
  ap.approvalState = () => ({
    in_force: true,
    hash: "b".repeat(64),
    file: { role: "alice", statements: ["alice_no_close_before_expiry", "remote_noid_nodes"] },
  });
  const ok = ap.authorize(ap.token, spend, {}, 1_700_000_000_000);
  assert.ok(ok && ok.approval === "bbbbbbbbbbbb");
});

test("L2 regression: restore.applyNodeOverrides enforces urlProblem and fail-closed dual remote pair rules", () => {
  const aliceRun = { profile: "production", role: "alice", noid_rpc: "http://127.0.0.1:9601", noid_rpc2: null, noid_rpc2_remote: false, single_node_ok: true };
  // Bad URLs refused
  for (const bad of [
    "http://remote.example.com:9601",
    "https://user:pass@noid-aaa.example.com",
    "https://noid-aaa.example.com/v1#frag",
    "https://noid-aaa.example.com/v1;rm",
  ]) {
    const r = restoreLib.applyNodeOverrides(aliceRun, { noid_rpc: bad });
    assert.equal(r.ok, false, `bad override ${bad} must be refused`);
  }
  // Single remote override without second node refused
  const single = restoreLib.applyNodeOverrides(aliceRun, { noid_rpc: R1 });
  assert.equal(single.ok, false);
  // Same-host remote pair refused
  const sameHost = restoreLib.applyNodeOverrides(aliceRun, { noid_rpc: "https://noid-aaa.example.com:8443", noid_rpc2: "https://noid-aaa.example.com:9443" });
  assert.equal(sameHost.ok, false);
  // Valid dual public HTTPS remote override sets noid_rpc2_remote=true and single_node_ok=false
  const dual = restoreLib.applyNodeOverrides(aliceRun, { noid_rpc: R1, noid_rpc2: R2 });
  assert.equal(dual.ok, true, dual.why);
  assert.equal(dual.runObj.noid_rpc, R1);
  assert.equal(dual.runObj.noid_rpc2, R2);
  assert.equal(dual.runObj.noid_rpc2_remote, true);
  assert.equal(dual.runObj.single_node_ok, false);
});

test("M2 regression: steps/prepare.js enforces dual-node h_create cross-check, refuses single remote node, refuses tip skew > 2, and caps fee_estimate", async () => {
  const mkPrepHarness = (settingsOver) => {
    const h = makeHarness({
      settings: {
        role: "alice",
        lock_kind: "poseidon",
        variant: "raw",
        noid_payout: NOID_PAYOUT,
        eth_payout: ETH_PAYOUT,
        bob_noid: BOB_NOID,
        hc_lead: 50,
        ...settingsOver,
      },
    });
    h.write("wallet-addresses.txt", `ROLE=alice\nALICE_NOID=${ALICE_NOID}\nALICE_ETH=${ALICE_ETH}\n`);
    h.write("wallet-setup/noid-wallet.json", '{"sealed":"w"}\n');
    h.write("wallet-setup/eth-key.json", '{"sealed":"k"}\n');
    h.scenario({
      swapCli: {
        "new-alice": {
          stdout: `${JSON.stringify({ hashlock: `0x${"de".repeat(32)}`, claim_authority: `0x${"ab".repeat(32)}`, contract_root: `0x${"cd".repeat(32)}`, params: { profile: "sepolia", deadline_height: 300500, max_fee_micronoid: 7500, eth: { chain_id: 11155111, lock_kind: "poseidon" } } })}\n`,
          stderr: "bundle check: 0123456789abcdef ok\n",
        },
        "wallet address": { stdout: JSON.stringify({ address: ALICE_NOID, payout: NOID_PAYOUT }) },
        "ethkey address": { stdout: JSON.stringify({ address: ALICE_ETH, payout: ETH_PAYOUT, role: "alice" }) },
        status: { stdout: JSON.stringify({ phase: "created", profile: "sepolia", h_create: 300050, lock_by_height: 300100, deadline_height: 300500 }) },
      },
    });
    return h;
  };

  // 1) Remote noid_rpc without noid_rpc2 fails closed (exit 2) before any RPC call
  const h1 = mkPrepHarness({ noid_rpc: R1, noid_rpc2: null });
  try {
    let calls = 0;
    const r1 = await prepareStep.prepare({
      ...h1.ctx,
      rpcPost: async () => {
        calls += 1;
        return JSON.stringify({ jsonrpc: "2.0", id: 1, result: 300000 });
      },
    });
    assert.equal(r1.code, 2, r1.stdout + r1.stderr);
    assert.equal(calls, 0);
  } finally {
    h1.cleanup();
  }

  // 2) Dual-node tip skew > 2 fails closed (exit 5)
  const h2 = mkPrepHarness({ noid_rpc: R1, noid_rpc2: R2, noid_rpc2_remote: true });
  try {
    const r2 = await prepareStep.prepare({
      ...h2.ctx,
      rpcPost: async (url, body) => {
        const m = JSON.parse(body).method;
        if (m === "paranoid_blockCount") return JSON.stringify({ jsonrpc: "2.0", id: 1, result: url === R1 ? 300000 : 300005 });
        return JSON.stringify({ jsonrpc: "2.0", id: 1, result: 6000 });
      },
    });
    assert.equal(r2.code, 5, r2.stdout + r2.stderr);
    assert.match(r2.stderr, /disagree on the tip height/);
  } finally {
    h2.cleanup();
  }

  // 3) Excessive fee_estimate (> MAX_FEE_ESTIMATE_MICRONOID) fails closed (exit 5)
  const h3 = mkPrepHarness({ noid_rpc: R1, noid_rpc2: R2, noid_rpc2_remote: true });
  try {
    const r3 = await prepareStep.prepare({
      ...h3.ctx,
      rpcPost: async (_url, body) => {
        const m = JSON.parse(body).method;
        if (m === "paranoid_blockCount") return JSON.stringify({ jsonrpc: "2.0", id: 1, result: 300000 });
        return JSON.stringify({ jsonrpc: "2.0", id: 1, result: prepareStep.MAX_FEE_ESTIMATE_MICRONOID + 1 });
      },
    });
    assert.equal(r3.code, 5, r3.stdout + r3.stderr);
    assert.match(r3.stderr, /excessive fee_estimate/);
  } finally {
    h3.cleanup();
  }

  // 4) Dual-node agreement within 2 blocks uses Math.min(tip1, tip2) + hc_lead
  const h4 = mkPrepHarness({ noid_rpc: R1, noid_rpc2: R2, noid_rpc2_remote: true, hc_lead: 50 });
  try {
    const r4 = await prepareStep.prepare({
      ...h4.ctx,
      rpcPost: async (url, body) => {
        const m = JSON.parse(body).method;
        if (m === "paranoid_blockCount") return JSON.stringify({ jsonrpc: "2.0", id: 1, result: url === R1 ? 300002 : 300000 });
        return JSON.stringify({ jsonrpc: "2.0", id: 1, result: 7500 });
      },
    });
    assert.equal(r4.code, 0, r4.stdout + r4.stderr);
    const newAlice = h4.calls("swapCli").find((c) => c.argv[0] === "new-alice");
    assert.ok(newAlice);
    assert.equal(newAlice.argv[newAlice.argv.indexOf("--h-create") + 1], "300050", "must use Math.min(300002, 300000) + 50");
    assert.equal(newAlice.argv[newAlice.argv.indexOf("--fee-estimate") + 1], "7500");
  } finally {
    h4.cleanup();
  }
});

test("H1 regression: sol-ops enforces NR.pairProblem, remote_noid_nodes ack, REMOTE_CAPS (1.5 SOL, 250 USDC, 500 NOID), and dual-node h_create", async () => {
  // validateRpcList rejects single remote Parano1d URL even with allowSingleRpc=true, IP literals, and .local
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-devnet", rpc: R1, allowSingleRpc: true, label: "Parano1d" }),
    (e) => e && e.status === 400 && /Remote Parano1d mode forbids --allow-single-rpc/i.test(e.message),
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://8.8.8.8", rpc2: R2, label: "Parano1d" }),
    (e) => e && e.status === 400 && /IP address/i.test(e.message),
  );
  assert.throws(
    () => solOps.validateRpcList({ profile: "sol-mainnet", rpc: "https://node.local", rpc2: R2, label: "Parano1d" }),
    (e) => e && e.status === 400 && /local network/i.test(e.message),
  );
  assert.deepEqual(
    solOps.validateRpcList({ profile: "sol-mainnet", rpc: R1, rpc2: R2, label: "Parano1d" }).urls,
    [R1, R2],
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-h1-"));
  const ALICE_SOL = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const BOB_SOL = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const baseSol = {
    solDir: dir,
    role: "alice",
    profile: "sol-mainnet",
    asset: "sol",
    programId: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
    aliceReceiver: ALICE_SOL,
    bobSender: BOB_SOL,
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    amountMicronoid: "100000000", // 100 NOID (<= 500 NOID profile cap)
    solAmountUnits: "1500000000", // 1.5 SOL (at remote cap)
    noidRpc: R1,
    noidRpc2: R2,
  };
  const makeFetch = (tips) => async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: tips[url] }),
  });

  // Missing remoteNoidAck refused
  await assert.rejects(
    () => solOps.keygenAndCreateSwap({ ...baseSol, id: "no-ack", hCreate: "300000" }, { solDir: dir, passphrase: "test-passphrase-123456" }),
    (e) => e && e.status === 400 && e.code === "REMOTE_NOID_ACK_REQUIRED",
  );
  // Exceeding 1.5 SOL remote cap refused (even though mainnet profile allows 25 SOL)
  await assert.rejects(
    () => solOps.keygenAndCreateSwap({ ...baseSol, id: "over-sol", solAmountUnits: "1500000001", hCreate: "300000", remoteNoidAck: true }, { solDir: dir, passphrase: "test-passphrase-123456" }),
    (e) => e && e.status === 400 && e.code === "REMOTE_CAP_EXCEEDED",
  );
  // Exceeding 250 USDC remote cap refused (even though mainnet profile allows 2,500 USDC)
  await assert.rejects(
    () => solOps.keygenAndCreateSwap({ ...baseSol, id: "over-usdc", asset: "usdc", solAmountUnits: "250000001", hCreate: "300000", remoteNoidAck: true }, { solDir: dir, passphrase: "test-passphrase-123456" }),
    (e) => e && e.status === 400 && e.code === "REMOTE_CAP_EXCEEDED",
  );
  // Single remote URL refused
  await assert.rejects(
    () => solOps.keygenAndCreateSwap({ ...baseSol, id: "single-remote", noidRpc2: undefined, remoteNoidAck: true }, { solDir: dir, passphrase: "test-passphrase-123456" }),
    (e) => e && e.status === 400 && /2 distinct public https:\/\//i.test(e.message),
  );
  // Dual-node h_create tip skew > 2 refused
  await assert.rejects(
    () => solOps.keygenAndCreateSwap(
      { ...baseSol, id: "skew-hcreate", remoteNoidAck: true },
      { solDir: dir, passphrase: "test-passphrase-123456", swapCliPath: "/fake/swap-cli", fetch: makeFetch({ [R1]: 300000, [R2]: 300005 }) },
    ),
    (e) => e && e.status === 502 && e.code === "RPC_TIP_DIVERGENCE",
  );
});

test("H1 regression: btc-ops enforces NR.pairProblem, remote_noid_nodes ack, and REMOTE_CAPS (0.005 BTC, 500 NOID)", async () => {
  // validateRpcPair rejects single remote Parano1d URL even on btc-signet with allowSingleNode=true, IP literals, and .local
  assert.throws(
    () => btcOps.validateRpcPair({ profile: "btc-signet", rpc: R1, allowSingleNode: true, label: "Parano1d" }),
    (e) => e && e.status === 400 && /Remote Parano1d mode forbids single-node/i.test(e.message),
  );
  assert.throws(
    () => btcOps.validateRpcPair({ profile: "btc-mainnet", rpc: "https://8.8.8.8", rpc2: R2, label: "Parano1d" }),
    (e) => e && e.status === 400 && /IP address/i.test(e.message),
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-btc-h1-"));
  const PUB_G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const PUB_2G = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
  const baseBtc = {
    btcDir: dir,
    role: "alice",
    profile: "btc-mainnet",
    aliceBtcPubkey: PUB_G,
    bobBtcPubkey: PUB_2G,
    aliceNoid: ALICE_NOID,
    bobNoid: BOB_NOID,
    amountMicronoid: "100000000", // 100 NOID
    sats: "500000", // 0.005 BTC (at remote cap)
    locktime: "900000",
    hCreate: "300000",
    noidRpc: R1,
    noidRpc2: R2,
  };

  // Missing remoteNoidAck refused
  await assert.rejects(
    () => btcOps.createBtcSwap({ ...baseBtc, id: "btc-no-ack" }, { btcDir: dir, passphrase: "test-passphrase-123456" }),
    (e) => e && e.status === 400 && e.code === "REMOTE_NOID_ACK_REQUIRED",
  );
  // Exceeding 0.005 BTC (500,000 sats) remote cap refused (even though btc-mainnet profile allows 0.25 BTC = 25,000,000 sats)
  await assert.rejects(
    () => btcOps.createBtcSwap({ ...baseBtc, id: "btc-over-cap", sats: "500001", remoteNoidAck: true }, { btcDir: dir, passphrase: "test-passphrase-123456" }),
    (e) => e && e.status === 400 && e.code === "REMOTE_CAP_EXCEEDED",
  );
});

test("H1 UI copy parity: program.js remote-mode notice and settings ack cover all 8 chains (ETH, POL, BNB, SOL, BTC, USDT/USDC)", () => {
  const progSrc = fs.readFileSync(path.join(__dirname, "../program.js"), "utf8");
  for (const snippet of ["2,000 NOID", "0.1 ETH", "500 POL", "0.4 BNB", "1.5 SOL", "0.005 BTC", "250 USDT or USDC"]) {
    assert.ok(progSrc.includes(snippet), `program.js must include ${snippet}`);
  }
});

test("NEW-HIGH-2 regression: Program Mode sol-routes & btc-routes enforce server-side remote authority on Bob, explicit-hCreate, API-keyed URLs, and autopilot/arm", async () => {
  const dispatchRoute = async (handler, pathname, body) => {
    const req = { method: "POST", url: pathname, headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "content-type": "application/json" } };
    let status = 0;
    let payload = "";
    const res = {
      writeHead(code) { status = code; },
      end(chunk) { payload = String(chunk || ""); },
    };
    await handler.handlePost(req, res, pathname, body);
    return { status, body: JSON.parse(payload) };
  };

  // (a) Broken/unacked remote settings fail closed (409) even when Bob omits noidRpc
  const brokenSettings = () => ({ ...PS.defaults(), noid_mode: "remote", noid_remote_rpc: R1, noid_remote_rpc2: R2, noid_remote_ack: false });
  const solBroken = solRoutes.createSolRoutes({
    solOps: { keygenAndCreateSwap: async () => { throw new Error("must not reach ops"); } },
    getProgramSettings: brokenSettings,
    authToken: null,
  });
  const rSolBroken = await dispatchRoute(solBroken, "/api/sol/swaps/create", {
    id: "bob-broken",
    role: "bob",
    profile: "sol-mainnet",
    asset: "sol",
    bob_noid: BOB_NOID,
    noid_amount: "10",
    sol_amount: "0.5",
  });
  assert.equal(rSolBroken.status, 409);
  noLeak(rSolBroken.body);

  const btcBroken = btcRoutes.createBtcRoutes({
    btcOps: { createBtcSwap: async () => { throw new Error("must not reach ops"); } },
    getProgramSettings: brokenSettings,
    authToken: null,
  });
  const rBtcBroken = await dispatchRoute(btcBroken, "/api/btc/swaps/create", {
    id: "btc-broken",
    role: "bob",
    profile: "btc-mainnet",
    alice_btc_pubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    bob_btc_pubkey: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    bob_noid: BOB_NOID,
    noid_amount: "10",
    btc_amount: "0.001",
    locktime: "900000",
  });
  assert.equal(rBtcBroken.status, 409);
  noLeak(rBtcBroken.body);

  // (b) Valid API-keyed remote settings inject R1/R2 server-side on Bob & explicit-hCreate Alice, enforce REMOTE_CAPS, and never leak API keys to browser
  const validRemoteSettings = () => remote();
  const solCaptured = [];
  const solDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-sol-h2-"));
  const solRealOps = solOps.createSolOps({ solDir, passphrase: "test-passphrase-123456" });
  const solHandler = solRoutes.createSolRoutes({
    solOps: {
      ...solRealOps,
      keygenAndCreateSwap: async (p) => {
        solCaptured.push(p);
        // Delegate to real validation up through cap checks; if caps pass, return clean mock swap
        if (BigInt(p.solAmountUnits || (p.solAmount === "5" ? "5000000000" : "1000000000")) > 1_500_000_000n) {
          return solRealOps.keygenAndCreateSwap(p);
        }
        return { ok: true, swap: { id: p.id, profile: p.profile, asset: p.asset, role: p.role } };
      },
    },
    getProgramSettings: validRemoteSettings,
    authToken: null,
  });

  // Bob omitting noidRpc + above 1.5 SOL cap (5 SOL) -> 400 REMOTE_CAP_EXCEEDED
  const rSolBobOver = await dispatchRoute(solHandler, "/api/sol/swaps/create", {
    id: "sol-bob-over",
    role: "bob",
    profile: "sol-mainnet",
    asset: "sol",
    program_id: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
    bob_noid: BOB_NOID,
    noid_amount: "10",
    sol_amount: "5",
  });
  assert.equal(rSolBobOver.status, 400, JSON.stringify(rSolBobOver.body));
  assert.equal(rSolBobOver.body.code, "REMOTE_CAP_EXCEEDED");
  noLeak(rSolBobOver.body);

  // Alice with explicit h_create and NO noidRpc in body -> injects R1/R2 cleanly, succeeds within cap, leaks zero API keys
  const rSolAliceOk = await dispatchRoute(solHandler, "/api/sol/swaps/create", {
    id: "sol-alice-ok",
    role: "alice",
    profile: "sol-mainnet",
    asset: "sol",
    program_id: "28uXQfRZ6XRRMDbet4XCPKvikuigLwxyz4uKLNucL1TW",
    bob_noid: BOB_NOID,
    noid_amount: "10",
    sol_amount: "1",
    h_create: "300000",
  });
  assert.equal(rSolAliceOk.status, 200, JSON.stringify(rSolAliceOk.body));
  assert.equal(solCaptured[solCaptured.length - 1].noidRpc, R1);
  assert.equal(solCaptured[solCaptured.length - 1].noidRpc2, R2);
  assert.equal(solCaptured[solCaptured.length - 1].remoteNoid, true);
  assert.equal(solCaptured[solCaptured.length - 1].remoteNoidAck, true);
  noLeak(rSolAliceOk.body);

  // BTC Bob omitting noidRpc + above 0.005 BTC cap (0.02 BTC) -> 400 REMOTE_CAP_EXCEEDED
  const btcDir = fs.mkdtempSync(path.join(os.tmpdir(), "noid-btc-h2-"));
  const btcRealOps = btcOps.createBtcOps({ btcDir, passphrase: "test-passphrase-123456" });
  const btcHandler = btcRoutes.createBtcRoutes({
    btcOps: btcRealOps,
    getProgramSettings: validRemoteSettings,
    authToken: null,
  });
  const rBtcBobOver = await dispatchRoute(btcHandler, "/api/btc/swaps/create", {
    id: "btc-bob-over",
    role: "bob",
    profile: "btc-mainnet",
    alice_btc_pubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    bob_btc_pubkey: "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
    bob_noid: BOB_NOID,
    noid_amount: "10",
    btc_amount: "0.02",
    locktime: "900000",
  });
  assert.equal(rBtcBobOver.status, 400, JSON.stringify(rBtcBobOver.body));
  assert.equal(rBtcBobOver.body.code, "REMOTE_CAP_EXCEEDED");
  noLeak(rBtcBobOver.body);

  // (c) /api/sol/swaps/autopilot/arm refuses unacked remote arm (422) and above-cap pre-lock swap (400), but allows post-lock recovery arming
  let curSwap = { id: "s-over", role: "bob", profile: "sol-mainnet", asset: "sol", phase: "noid_funded", amountMicronoid: "100000000", solAmountUnits: "5000000000" };
  let armedCalls = 0;
  const solArmHandler = solRoutes.createSolRoutes({
    solOps: { getSwap: () => curSwap },
    solAutopilot: { arm: () => { armedCalls += 1; return { armed: true }; } },
    getProgramSettings: validRemoteSettings,
    authToken: null,
  });
  // Missing remote_noid_nodes statement -> 422
  const rArmNoStmt = await dispatchRoute(solArmHandler, "/api/sol/swaps/autopilot/arm", {
    id: "s-over",
    statements: ["sol_non_custodial"],
    typed_amount: "5 SOL",
  });
  assert.equal(rArmNoStmt.status, 422);
  assert.equal(rArmNoStmt.body.code, "REMOTE_NOID_ACK_REQUIRED");
  assert.equal(armedCalls, 0);

  // With remote_noid_nodes statement, pre-lock above-cap swap -> 400 REMOTE_CAP_EXCEEDED
  const rArmOverCap = await dispatchRoute(solArmHandler, "/api/sol/swaps/autopilot/arm", {
    id: "s-over",
    statements: ["sol_non_custodial", "remote_noid_nodes"],
    typed_amount: "5 SOL",
  });
  assert.equal(rArmOverCap.status, 400);
  assert.equal(rArmOverCap.body.code, "REMOTE_CAP_EXCEEDED");
  assert.equal(armedCalls, 0);

  // Post-lock (sol_locked) above-cap swap with remote_noid_nodes confirmed -> allowed so funds are never stranded!
  curSwap = { ...curSwap, phase: "sol_locked" };
  const rArmPostLock = await dispatchRoute(solArmHandler, "/api/sol/swaps/autopilot/arm", {
    id: "s-over",
    statements: ["sol_non_custodial", "remote_noid_nodes"],
    typed_amount: "5 SOL",
  });
  assert.equal(rArmPostLock.status, 200);
  assert.equal(armedCalls, 1);

  // (d) UI panels forward noidRpc2 and remoteNoidAck in create payloads
  const solPanelSrc = fs.readFileSync(path.join(__dirname, "../sol-panel.js"), "utf8");
  assert.match(solPanelSrc, /noidRpc2:\s*ui\.config\.noidRpc2\.trim\(\)/);
  assert.match(solPanelSrc, /offerCreateBody/);
  const btcPanelSrc = fs.readFileSync(path.join(__dirname, "../btc-panel.js"), "utf8");
  assert.match(btcPanelSrc, /noidRpc2:\s*ui\.config\.noidRpc2\.trim\(\)/);
});

test("NEW-LOW-1 regression: server.readRemoteNoidTipPair streams responses and cancels immediately above 1 MiB cap", async () => {
  let readsAfterCap = 0;
  let totalReads = 0;
  let cancelled = false;
  const oversizedFetch = async () => {
    let chunksLeft = 40; // 40 * 64 KiB = 2.5 MiB > 1 MiB HANDOVER_TIP_MAX_BYTES cap
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              if (cancelled) readsAfterCap += 1;
              totalReads += 1;
              if (chunksLeft <= 0) return { done: true, value: undefined };
              chunksLeft -= 1;
              return { done: false, value: new Uint8Array(64 * 1024).fill(0x20) };
            },
            async cancel() {
              cancelled = true;
            },
            releaseLock() {},
          };
        },
      },
      async text() {
        throw new Error("must not call res.text() when res.body.getReader() is present");
      },
    };
  };
  await assert.rejects(
    () => serverMod.readRemoteNoidTipPair(R1, R2, { fetchImpl: oversizedFetch }),
    /Remote Parano1d RPC reply too large/
  );
  assert.equal(cancelled, true, "stream reader must be cancelled as soon as cap is exceeded");
  assert.equal(readsAfterCap, 0);
  assert.ok(totalReads < 40, "must abort streaming before draining the full 2.5 MiB payload");
});


test("Track 3B UX polish: sol-autopilot + sol-routes + sol-panel expose and enforce remote_noid_nodes in statements_required when remote Parano1d mode is active", async () => {
  const solAutopilotMod = require("../lib/sol-autopilot");
  const solRoutesMod = require("../lib/sol-routes");

  // 1. requiredSolStatements appends remote_noid_nodes iff remoteNoid === true
  const solSwap = {
    id: "sol-remote-ap",
    role: "bob",
    profile: "sol-mainnet",
    asset: "sol",
    phase: "noid_funded",
    isTerminal: false,
    mainnetBlocked: false,
    hasSolKey: true,
    programId: "11111111111111111111111111111111",
    mint: "11111111111111111111111111111111",
    hashlock: "aa".repeat(32),
    contractRoot: "bb".repeat(32),
    timelock: 1_800_000_000,
    amountMicronoid: "100000000", // 100 NOID (<= 500 NOID cap)
    solAmountUnits: "500000000", // 0.5 SOL (<= 1.5 SOL cap)
    aliceNoid: "pn1qalice",
    bobNoid: "pn1qbob",
    aliceReceiver: "11111111111111111111111111111111",
    bobSender: "11111111111111111111111111111111",
  };

  const localStmts = solAutopilotMod.requiredSolStatements(solSwap, { remoteNoid: false });
  assert.equal(localStmts.some((s) => s.id === "remote_noid_nodes"), false);

  const remoteStmts = solAutopilotMod.requiredSolStatements(solSwap, { remoteNoid: true });
  assert.equal(remoteStmts.length, localStmts.length + 1);
  assert.deepEqual(remoteStmts[remoteStmts.length - 1], {
    id: "remote_noid_nodes",
    text: NR.REMOTE_STATEMENT,
  });

  const usdcRemoteStmts = solAutopilotMod.requiredSolStatements({ ...solSwap, asset: "usdc" }, { remoteNoid: true });
  assert.deepEqual(
    usdcRemoteStmts.map((s) => s.id),
    ["stay_on", "no_manual_steps", "spl_freeze_risk", "remote_noid_nodes"]
  );

  // 2. Real createSolAutopilot instance + sol-routes GET/POST flow
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-ap-remote-"));
  try {
    const solDir = path.join(tmpDir, "sol");
    fs.mkdirSync(solDir, { mode: 0o700 });
    const liveJsPath = path.join(tmpDir, "live.js");
    fs.writeFileSync(liveJsPath, "// fake sol live.js for test\n", { mode: 0o600 });

    let remoteActive = false;
    const ap = solAutopilotMod.createSolAutopilot({
      solDir,
      liveJsPath,
      readSwap: () => solSwap,
      isRemoteNoid: () => remoteActive,
    });

    const routeHandler = solRoutesMod.createSolRoutes({
      solDir,
      solOps: { getSwap: () => solSwap },
      solAutopilot: ap,
      authToken: null,
      getProgramSettings: () =>
        remoteActive
          ? { noid_mode: "remote", noid_remote_ack: true, noid_remote_rpc: R1, noid_remote_rpc2: R2 }
          : { noid_mode: "local", noid_rpc: "http://127.0.0.1:9601", noid_rpc2: "" },
    });

    const invokeGet = async (pathname) => {
      let status = 0;
      let raw = "";
      const res = {
        writeHead(code) { status = code; },
        end(chunk) { if (chunk) raw += String(chunk); },
      };
      await routeHandler.handleGet({ method: "GET", url: pathname, headers: { host: "127.0.0.1:3847" } }, res, pathname);
      return { status, body: JSON.parse(raw) };
    };

    const invokePost = async (pathname, payload) => {
      let status = 0;
      let raw = "";
      const res = {
        writeHead(code) { status = code; },
        end(chunk) { if (chunk) raw += String(chunk); },
      };
      const req = {
        method: "POST",
        url: pathname,
        headers: { host: "127.0.0.1:3847", origin: "http://127.0.0.1:3847", "content-type": "application/json" },
      };
      await routeHandler.handlePost(req, res, pathname, payload);
      return { status, body: JSON.parse(raw) };
    };

    // (a) Local mode GET status omits remote_noid_nodes
    const localGet = await invokeGet("/api/sol/swaps/sol-remote-ap/autopilot");
    assert.equal(localGet.status, 200);
    assert.equal(localGet.body.autopilot.statements_required.some((s) => s.id === "remote_noid_nodes"), false);

    // Arm in local mode without remote_noid_nodes succeeds
    const localArm = await invokePost("/api/sol/swaps/autopilot/arm", {
      id: "sol-remote-ap",
      statements: { stay_on: true, no_manual_steps: true },
      typed_amount: "0.5 SOL",
    });
    assert.equal(localArm.status, 200);
    assert.equal(localArm.body.autopilot.armed, true);

    // (b) Switching to remote mode invalidates the local-mode approval (missing remote_noid_nodes)
    // AND GET status exposes remote_noid_nodes in statements_required so the UI renders the checkbox!
    remoteActive = true;
    const remoteGet = await invokeGet("/api/sol/swaps/sol-remote-ap/autopilot");
    assert.equal(remoteGet.status, 200);
    assert.equal(remoteGet.body.autopilot.armed, false, "local approval lacking remote_noid_nodes must be invalidated in remote mode");
    assert.equal(remoteGet.body.autopilot.valid, false);
    assert.match(remoteGet.body.autopilot.invalid_reason, /remote_noid_nodes/);
    const remoteReq = remoteGet.body.autopilot.statements_required;
    assert.ok(remoteReq.some((s) => s.id === "remote_noid_nodes" && s.text === NR.REMOTE_STATEMENT));

    // (c) Re-arming in remote mode with every required checkbox (including remote_noid_nodes) succeeds!
    const checked = {};
    for (const st of remoteReq) checked[st.id] = true;
    const remoteArm = await invokePost("/api/sol/swaps/autopilot/arm", {
      id: "sol-remote-ap",
      statements: checked,
      typed_amount: "0.5 SOL",
    });
    assert.equal(remoteArm.status, 200);
    assert.equal(remoteArm.body.autopilot.armed, true);
    assert.equal(remoteArm.body.autopilot.valid, true);
    assert.ok(remoteArm.body.autopilot.statements_required.some((s) => s.id === "remote_noid_nodes"));

    // (d) sol-panel.js exposes effectiveAutopilotStatements & REMOTE_NOID_STATEMENT fallback
    const solPanelSrc = fs.readFileSync(path.join(__dirname, "../sol-panel.js"), "utf8");
    assert.match(solPanelSrc, /function effectiveAutopilotStatements\(ap\)/);
    assert.match(solPanelSrc, /id:\s*"remote_noid_nodes"/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Track 3B Audit [MEDIUM-1 + LOW-4]: sol-autopilot/server/sol-routes enforce remote_noid_nodes & REMOTE_CAPS on implicit remote noidRpc & cached hints, and sol-panel isRemoteNoidUrlUi excludes loopback https", async () => {
  const solAutopilotMod = require("../lib/sol-autopilot");
  const solRoutesMod = require("../lib/sol-routes");

  const overCapSolSwap = {
    id: "sol-cached-hint-over",
    role: "bob",
    profile: "sol-mainnet",
    asset: "sol",
    phase: "created",
    isTerminal: false,
    mainnetBlocked: false,
    hasSolKey: true,
    programId: "11111111111111111111111111111111",
    mint: "11111111111111111111111111111111",
    hashlock: "cc".repeat(32),
    contractRoot: "dd".repeat(32),
    timelock: 1_800_000_000,
    amountMicronoid: "100000000", // 100 NOID
    solAmountUnits: "5000000000", // 5.0 SOL (> 1.5 SOL remote cap!)
    aliceNoid: "pn1qalice",
    bobNoid: "pn1qbob",
    aliceReceiver: "11111111111111111111111111111111",
    bobSender: "11111111111111111111111111111111",
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "no1d-sol-m1-"));
  try {
    const solDir = path.join(tmpDir, "sol");
    fs.mkdirSync(solDir, { mode: 0o700 });
    const liveJsPath = path.join(tmpDir, "live.js");
    fs.writeFileSync(liveJsPath, "// fake sol live.js for M1 test\n", { mode: 0o600 });

    // 1. Standalone sol-autopilot with getRpcConfig returning a remote noidRpc (WITHOUT remoteNoid: true)
    //    MUST detect remote mode via NR.isRemoteNoidUrl(rpcCfg.noidRpc)!
    let rpcHint = { noidRpc: "http://127.0.0.1:9601", noidRpc2: null };
    const ap = solAutopilotMod.createSolAutopilot({
      solDir,
      liveJsPath,
      readSwap: () => overCapSolSwap,
      getRpcConfig: () => rpcHint,
    });

    // Local loopback -> no remote_noid_nodes
    assert.equal(ap.status("sol-cached-hint-over").statements_required.some((s) => s.id === "remote_noid_nodes"), false);
    // Switch cached hint to remote public https:// URL (without setting remoteNoid: true)
    rpcHint = { noidRpc: R1, noidRpc2: R2 };
    assert.equal(ap.status("sol-cached-hint-over").statements_required.some((s) => s.id === "remote_noid_nodes"), true);
    assert.throws(
      () => ap.arm({ swapId: "sol-cached-hint-over", statements: { stay_on: true, no_manual_steps: true }, typedAmount: "5 SOL" }),
      (e) => e.code === "STATEMENTS_REQUIRED",
      "standalone sol-autopilot.arm must require remote_noid_nodes when getRpcConfig returns a remote noidRpc",
    );

    // 2. sol-routes POST /api/sol/swaps/autopilot/arm with local program settings and NO noid_rpc in POST body,
    //    relying ONLY on cached remote hint visible via opts.solAutopilot.status(id), MUST enforce BOTH
    //    REMOTE_NOID_ACK_REQUIRED (422) AND REMOTE_CAP_EXCEEDED (400)!
    const routeHandler = solRoutesMod.createSolRoutes({
      solDir,
      solOps: { getSwap: () => overCapSolSwap },
      solAutopilot: ap,
      authToken: null,
      getProgramSettings: () => ({ noid_mode: "local", noid_rpc: "http://127.0.0.1:9601", noid_rpc2: "" }),
    });
    const postArm = async (payload) => {
      let status = 0;
      let raw = "";
      const res = {
        writeHead(code) { status = code; },
        end(chunk) { if (chunk) raw += String(chunk); },
      };
      const req = {
        method: "POST",
        url: "/api/sol/swaps/autopilot/arm",
        headers: { host: "127.0.0.1:3847", origin: "http://127.0.0.1:3847", "content-type": "application/json" },
      };
      await routeHandler.handlePost(req, res, "/api/sol/swaps/autopilot/arm", payload);
      return { status, body: JSON.parse(raw) };
    };

    const rNoAck = await postArm({
      id: "sol-cached-hint-over",
      statements: { stay_on: true, no_manual_steps: true },
      typed_amount: "5 SOL",
    });
    assert.equal(rNoAck.status, 422);
    assert.equal(rNoAck.body.code, "REMOTE_NOID_ACK_REQUIRED");

    const rOverCap = await postArm({
      id: "sol-cached-hint-over",
      statements: { stay_on: true, no_manual_steps: true, remote_noid_nodes: true },
      typed_amount: "5 SOL",
    });
    assert.equal(rOverCap.status, 400);
    assert.equal(rOverCap.body.code, "REMOTE_CAP_EXCEEDED");

    // 3. server.js custom getRpcConfig branch attaches remoteNoid: true for remote noidRpc
    const serverSrc = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
    assert.match(serverSrc, /custom\.remoteNoid === true \|\|\s*\(typeof noidN\.rpc === "string" && NR\.isRemoteNoidUrl\(noidN\.rpc\)\)/);

    // 4. [LOW-4] sol-panel.js isRemoteNoidUrlUi aligns with noidremote.js:115 (never classifies loopback https as remote)
    const solPanelSrc = fs.readFileSync(path.join(__dirname, "../sol-panel.js"), "utf8");
    const mFn = solPanelSrc.match(/function isRemoteNoidUrlUi\(raw\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(mFn, "isRemoteNoidUrlUi must exist in sol-panel.js");
    const isRemoteNoidUrlUi = new Function(`${mFn[0]}; return isRemoteNoidUrlUi;`)();
    for (const localUrl of [
      "https://127.0.0.1:9601",
      "https://[::1]:9601",
      "https://localhost:9601",
      "https://sub.localhost:9601",
      "http://127.0.0.1:9601",
      "http://example.com:9601",
      "",
      "not-a-url",
    ]) {
      assert.equal(isRemoteNoidUrlUi(localUrl), false, `must not classify ${localUrl} as remote`);
      assert.equal(isRemoteNoidUrlUi(localUrl), NR.isRemoteNoidUrl(localUrl), `parity with NR.isRemoteNoidUrl(${localUrl})`);
    }
    for (const remoteUrl of [R1, R2, "https://node-a.example.com:9601/rpc"]) {
      assert.equal(isRemoteNoidUrlUi(remoteUrl), true, `must classify ${remoteUrl} as remote`);
      assert.equal(isRemoteNoidUrlUi(remoteUrl), NR.isRemoteNoidUrl(remoteUrl), `parity with NR.isRemoteNoidUrl(${remoteUrl})`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PUBLIC_PRESET (rpc1 + rpc2) passes pairProblem, keeps defaults local, and settings preset never auto-ticks ack", () => {
  assert.ok(NR.PUBLIC_PRESET && typeof NR.PUBLIC_PRESET.first === "string" && typeof NR.PUBLIC_PRESET.second === "string");
  assert.equal(NR.PUBLIC_PRESET.first, "https://rpc1.no1dwallet.tech");
  assert.equal(NR.PUBLIC_PRESET.second, "https://rpc2.no1dwallet.tech");
  assert.equal(NR.pairProblem(NR.PUBLIC_PRESET.first, NR.PUBLIC_PRESET.second), null);
  assert.equal(NR.isRemoteNoidUrl(NR.PUBLIC_PRESET.first), true);
  assert.equal(NR.isRemoteNoidUrl(NR.PUBLIC_PRESET.second), true);

  // Defaults stay local and unpopulated (zero automatic remote contact)
  const d = PS.defaults();
  assert.equal(d.noid_mode, "local");
  assert.equal(d.noid_remote_rpc, null);
  assert.equal(d.noid_remote_rpc2, null);
  assert.equal(d.noid_remote_ack, false);

  // Settings UI preset button exists, fills rpc1/rpc2 + remote mode, and never auto-ticks noid_remote_ack
  const progSrc = fs.readFileSync(path.join(__dirname, "../program.js"), "utf8");
  assert.match(progSrc, /id: `\$\{F\}-fill-public-noid`/);
  assert.match(progSrc, /https:\/\/rpc1\.no1dwallet\.tech/);
  assert.match(progSrc, /https:\/\/rpc2\.no1dwallet\.tech/);
  assert.match(progSrc, /00-operated nodes on separate European providers/);
  const btnBlock = progSrc.slice(progSrc.indexOf("fill-public-noid"), progSrc.indexOf("public-noid-preset")).replace(/\/\/.*$/gm, "");
  assert.ok(!btnBlock.includes("noid_remote_ack"), "preset click handler must never auto-tick noid_remote_ack");
  assert.ok(!btnBlock.includes("submit("), "preset click handler must never auto-save settings");
});
