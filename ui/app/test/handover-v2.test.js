"use strict";
/**
 * Exhaustive offline unit, cryptographic, and adversarial tests for
 * `ui/app/lib/board/handover-v2.js` (`no1d-swap-handover-v2`).
 *
 * Zero external dependencies and zero network sockets. Tests real EIP-191 (secp256k1 + keccak256),
 * real Solana Ed25519 (node:crypto RFC 8410 DER), and real Bitcoin BIP-340 Schnorr (vendored
 * `@noble/curves`) signatures over real NIP-59 giftwrap (`1059 -> 13 -> 4871`) transcripts,
 * plus full regression tests for audit findings HIGH-1..4, MEDIUM-1..2, and LOW-1.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const HV2 = require("../lib/board/handover-v2");
const N = require("../lib/board/note");
const G = require("../lib/board/giftwrap");
const ob = require("../lib/orderbook");
const solInv = require("../lib/sol-invitation");
const btcInv = require("../lib/btc-invitation");
const { keccak256 } = require("../lib/keccak");
const { toChecksum } = require("../lib/walletrun");
const { secp256k1, schnorr } = require("../vendor");
const { noidAddress, ALICE_NOID, BOB_NOID, ALICE_ETH } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const sha256Hex = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

// ------------------------------------------------------------------ Deterministic Real Key Helpers (ETH, SOL, BTC)

function eip191Digest(text) {
  const msgBuf = Buffer.from(text, "utf8");
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msgBuf.length}`, "ascii");
  return keccak256(Buffer.concat([prefix, msgBuf]));
}

function makeEthKeypair(label) {
  const priv = crypto.createHash("sha256").update(`eth-key:${label}`).digest();
  const uncompressed = secp256k1.getPublicKey(priv, false).slice(1);
  const addrHex = "0x" + keccak256(uncompressed).subarray(12).toString("hex");
  return { priv, address: toChecksum(addrHex) };
}

function signEthEip191(text, priv) {
  const digest = eip191Digest(text);
  const sig = secp256k1.sign(digest, priv, { lowS: true });
  const r = sig.r.toString(16).padStart(64, "0");
  const s = sig.s.toString(16).padStart(64, "0");
  const v = (27 + sig.recovery).toString(16).padStart(2, "0");
  return "0x" + r + s + v;
}

function verifyEthEip191(text, sigHex, expectedAddr) {
  try {
    if (typeof sigHex !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(sigHex)) return false;
    const v = parseInt(sigHex.slice(130), 16);
    if (v !== 27 && v !== 28) return false;
    const r = BigInt("0x" + sigHex.slice(2, 66));
    const s = BigInt("0x" + sigHex.slice(66, 130));
    if (r <= 0n || r >= SECP_N || s <= 0n || s > SECP_N / 2n) return false;
    const digest = eip191Digest(text);
    const sig = new secp256k1.Signature(r, s).addRecoveryBit(v - 27);
    const pub = sig.recoverPublicKey(digest).toRawBytes(false).slice(1);
    const rec = toChecksum("0x" + keccak256(pub).subarray(12).toString("hex"));
    return rec.toLowerCase() === expectedAddr.toLowerCase();
  } catch {
    return false;
  }
}

function makeSolKeypair(label) {
  const seed = crypto.createHash("sha256").update(`sol-key:${label}`).digest();
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privKey = crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const pubKey = crypto.createPublicKey(privKey);
  const spki = pubKey.export({ format: "der", type: "spki" });
  const pub32 = Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length));
  return { seed, privKey, pub32, address: solInv.encodePubkey(pub32) };
}

function signSolEd25519(text, privKey, encoding = "hex") {
  const sig = crypto.sign(null, Buffer.from(text, "utf8"), privKey);
  return encoding === "base64url" ? sig.toString("base64url") : sig.toString("hex");
}

function findSolOffCurve(label) {
  for (let i = 0; i < 1000; i++) {
    const buf = crypto.createHash("sha256").update(`off-curve:${label}:${i}`).digest();
    const b58 = solInv.encodePubkey(buf);
    if (!solInv.isReservedSolanaPubkey(b58) && !solInv.isOnEd25519Curve(buf)) return b58;
  }
  throw new Error("failed to find off-curve Solana key");
}

function makeBtcKeypair(label) {
  const priv = crypto.createHash("sha256").update(`btc-key:${label}`).digest();
  const compressed = Buffer.from(secp256k1.getPublicKey(priv, true)).toString("hex");
  return { priv, compressedPubkey: compressed };
}

function signBtcBip340(text, priv) {
  const msgHash = crypto.createHash("sha256").update(text, "utf8").digest();
  return Buffer.from(schnorr.sign(msgHash, priv)).toString("hex");
}

// Deterministic test keys & addresses
const ETH_ALICE_PAYOUT = toChecksum(ALICE_ETH);
const ETH_ALICE_SWAP = makeEthKeypair("alice-swap");
const ETH_BOB_SWAP = makeEthKeypair("bob-swap");
const ETH_MAKER_ALT = makeEthKeypair("maker-alt");

const SOL_PROGRAM_DEVNET = makeSolKeypair("sol-program-devnet").address;
const SOL_ALICE_PAYOUT = makeSolKeypair("sol-alice-payout");
const SOL_ALICE_SWAP = makeSolKeypair("sol-alice-swap");
const SOL_BOB_SWAP = makeSolKeypair("sol-bob-swap");
const SOL_OFF_CURVE_PDA = findSolOffCurve("pda");

const BTC_ALICE_PAYOUT = makeBtcKeypair("btc-alice-payout");
const BTC_ALICE_SWAP = makeBtcKeypair("btc-alice-swap");
const BTC_BOB_SWAP = makeBtcKeypair("btc-bob-swap");
const BTC_SIGNET_P2WPKH = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";

const ALICE_NOID_SWAP = noidAddress(0x31);
const ALICE_NOID_PAYOUT = ALICE_NOID;
const BOB_NOID_ADDR = BOB_NOID;
const ORDER_D = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

// ------------------------------------------------------------------ Canonical swap-cli Bundle Builders

function buildBundleFor(
  order,
  { hCreate, fillNoidMicro, lockedQuoteUnits, bobNoid, bobCounterAddr, bobBtcPubkey, pinnedContract, pinnedProgram, tokenAddress, mint },
) {
  let obj;
  if (order.chain === "eth") {
    // Canonical SwapPublic (`swap-cli/src/swapfile.rs`): params.eth.amount_wei used for BOTH ETH and ERC-20!
    const eth = {
      chain_id: order.network === "mainnet" ? 1 : 11155111,
      contract: pinnedContract,
      amount_wei: String(lockedQuoteUnits),
      alice_receiver: ETH_ALICE_SWAP.address,
      bob_sender: bobCounterAddr,
    };
    if (order.asset === "USDT" || order.asset === "USDC") {
      eth.asset = order.asset.toLowerCase();
      eth.token = tokenAddress;
    }
    obj = {
      hashlock: "0x" + "11".repeat(32),
      claim_authority: ALICE_NOID_SWAP,
      opening_hex: "00".repeat(32),
      contract_root: ALICE_NOID_SWAP,
      params: {
        amount_micronoid: Number(fillNoidMicro),
        max_fee_micronoid: 1000,
        h_create: hCreate,
        deadline_height: hCreate + 2000,
        lock_by_height: hCreate + 1000,
        w_a_s: 3600,
        alice_noid: ALICE_NOID_SWAP,
        bob_noid: bobNoid,
        eth,
      },
    };
  } else if (order.chain === "sol") {
    // Canonical SolSwapPublic (`swap-cli/src/sol_swapfile.rs`): flat top-level + `sol` sub-object
    obj = {
      hashlock: "0x" + "22".repeat(32),
      claim_authority: ALICE_NOID_SWAP,
      opening_hex: "00".repeat(32),
      contract_root: ALICE_NOID_SWAP,
      contract_version: 2,
      amount_micronoid: Number(fillNoidMicro),
      max_fee_micronoid: 1000,
      h_create: hCreate,
      deadline_height: hCreate + 2000,
      lock_by_height: hCreate + 1000,
      w_a_s: 3600,
      alice_noid: ALICE_NOID_SWAP,
      bob_noid: bobNoid,
      sol: {
        profile: order.network === "devnet" ? "sol-devnet" : "sol-rehearsal",
        asset: order.asset.toLowerCase(),
        amount_units: Number(lockedQuoteUnits),
        mint: order.asset === "SOL" ? solInv.NATIVE_SOL_MINT_B58 : mint,
        program_id: pinnedProgram,
        alice_receiver: SOL_ALICE_SWAP.address,
        bob_sender: bobCounterAddr,
      },
    };
  } else if (order.chain === "btc") {
    // Canonical BtcSwapPublic (`swap-cli/src/btc_swapfile.rs`): flat top-level
    obj = {
      profile: order.network === "signet" ? "btc-signet" : "btc-regtest",
      network: order.network,
      hashlock: "0x" + "33".repeat(32),
      noid_claim_authority: ALICE_NOID_SWAP,
      contract_opening_hex: "00".repeat(32),
      contract_root: ALICE_NOID_SWAP,
      alice_noid: ALICE_NOID_SWAP,
      bob_noid: bobNoid,
      amount_micronoid: Number(fillNoidMicro),
      max_fee_micronoid: 1000,
      h_create: hCreate,
      deadline_height: hCreate + 2150,
      lock_by_height: hCreate + 1200,
      sats: Number(lockedQuoteUnits),
      locktime: 250000,
      alice_btc_pubkey: BTC_ALICE_SWAP.compressedPubkey,
      bob_btc_pubkey: bobBtcPubkey,
      redeem_script_hex: "51",
      p2wsh_address: BTC_SIGNET_P2WPKH,
    };
  }
  const text = JSON.stringify(obj);
  return { text, digest: sha256Hex(text), obj };
}

// ------------------------------------------------------------------ Synchronous Pair Harness over Real NIP-59 Giftwrap

function runNip59Pair({
  order,
  allowProduction = false,
  pinnedPrograms = undefined,
  fillNoidMicro = undefined,
  sessionsDir = "/tmp/no1d-sessions",
  bobWallet,
  aliceWallet,
  bobOwn,
  aliceOwn,
  signFn,
  takerGuard = undefined,
  buyCaps = undefined,
  minTakePowBits = 16,
  acceptValidS = 120,
  tip = 1000,
  hCreate = 1010,
}) {
  const makerSk = N.generateSecretKey();
  const makerPub = N.getPublicKey(makerSk);
  const takerSk = N.generateSecretKey();
  const takerPub = N.getPublicKey(takerSk);

  const fullOrder = {
    ...order,
    pubkey: makerPub,
  };

  const makerIsAlice = order.side === "sell-noid";
  const makerCfg = {
    maker: true,
    order: fullOrder,
    ourKey: makerPub,
    own: makerIsAlice ? aliceOwn : bobOwn,
    ethVerify: order.chain === "eth" ? verifyEthEip191 : undefined,
    allowProduction,
    pinnedPrograms,
    hcLeadMax: makerIsAlice ? undefined : 50,
    minTakePowBits,
    acceptValidS,
    sessionsDir,
    takerGuard,
    buyCaps,
  };
  const takerCfg = {
    maker: false,
    order: fullOrder,
    ourKey: takerPub,
    own: makerIsAlice ? bobOwn : aliceOwn,
    ethVerify: order.chain === "eth" ? verifyEthEip191 : undefined,
    allowProduction,
    pinnedPrograms,
    hcLeadMax: makerIsAlice ? 50 : undefined,
    minTakePowBits,
    acceptValidS,
    sessionsDir,
    fillNoidMicro,
  };

  const maker = new HV2.HandoverV2(makerCfg);
  const taker = new HV2.HandoverV2(takerCfg);
  const alice = makerIsAlice ? maker : taker;
  const bob = makerIsAlice ? taker : maker;

  let clock = NOW;
  const queue = [];
  const log = { makerActions: [], takerActions: [], wraps: [] };

  const enqueue = (senderName, senderSk, out) => {
    for (const a of out.actions) {
      if (senderName === "maker") log.makerActions.push(a);
      else log.takerActions.push(a);
    }
    for (const msg of out.send) {
      const { wrap } = HV2.wrapMessageV2(msg.content, senderSk, msg.to, { now: clock, backdateS: 0 });
      log.wraps.push({ from: senderName, type: msg.type, seq: msg.seq, wrap });
      queue.push({ to: msg.to, wrap });
    }
  };

  const runActions = (who, machine, sk, actions) => {
    for (const a of actions) {
      if (a.action === "wallet_setup") {
        if (a.args.role === "bob") {
          const out = machine.helperResult("wallet_setup_bob", bobWallet, clock);
          enqueue(who, sk, out);
          runActions(who, machine, sk, out.actions);
        } else {
          const out = machine.helperResult("wallet_setup_alice", aliceWallet, clock);
          enqueue(who, sk, out);
          runActions(who, machine, sk, out.actions);
        }
      } else if (a.action === "sign_message") {
        const signature = signFn(a.args.text);
        const out = machine.helperResult("sign_message", { purpose: a.args.purpose, signature }, clock);
        enqueue(who, sk, out);
        runActions(who, machine, sk, out.actions);
      } else if (a.action === "prepare_alice") {
        const b = buildBundleFor(fullOrder, {
          hCreate,
          fillNoidMicro: a.args.fill_noid_micro,
          lockedQuoteUnits: a.args.locked_quote_units,
          bobNoid: a.args.bob_noid,
          bobCounterAddr: a.args.bob_counter_addr,
          bobBtcPubkey: a.args.bob_btc_pubkey,
          pinnedContract: alice.spec.pinnedContract,
          pinnedProgram: alice.spec.pinnedProgram,
          tokenAddress: alice.spec.assetSpec.tokenAddress,
          mint: alice.spec.assetSpec.mint,
        });
        const out = machine.helperResult("prepare_alice", { bundle_text: b.text, digest: b.digest }, clock);
        enqueue(who, sk, out);
        runActions(who, machine, sk, out.actions);
      } else if (a.action === "read_tip") {
        const out = machine.fact("tip", tip, clock);
        enqueue(who, sk, out);
        runActions(who, machine, sk, out.actions);
      } else if (a.action === "join_bob") {
        const digest = sha256Hex(machine.snapshot().bundle.text);
        const out = machine.helperResult("join_bob", { exit_code: 0, digest }, clock);
        enqueue(who, sk, out);
        runActions(who, machine, sk, out.actions);
      }
    }
  };

  const pump = () => {
    let guard = 0;
    while (queue.length > 0) {
      if (++guard > 100) throw new Error("pump loop runaway");
      const item = queue.shift();
      clock += 1;
      const isToMaker = item.to === makerPub;
      const target = isToMaker ? maker : taker;
      const targetSk = isToMaker ? makerSk : takerSk;
      const targetName = isToMaker ? "maker" : "taker";
      const unwrapped = HV2.unwrapMessageV2(item.wrap, targetSk);
      assert.equal(unwrapped.ok, true, `NIP-59 unwrap failed: ${unwrapped.reason}`);
      const rawKeys = Object.keys(JSON.parse(unwrapped.content)).join(",");
      assert.equal(rawKeys, "body,seq,swap,taker,type,v");
      const out = target.receive({ from: unwrapped.author, content: unwrapped.content, at: clock });
      enqueue(targetName, targetSk, out);
      runActions(targetName, target, targetSk, out.actions);
    }
  };

  maker.fact("nothing_funded", true, clock);
  taker.fact("nothing_funded", true, clock);
  maker.start(clock);
  const tStart = taker.start(clock);
  enqueue("taker", takerSk, tStart);
  pump();

  return {
    maker,
    taker,
    alice,
    bob,
    makerSk,
    takerSk,
    makerPub,
    takerPub,
    log,
    pump,
    advance: (dt) => {
      clock += dt;
      return clock;
    },
    now: () => clock,
    bobReady: () => {
      const bobWho = makerIsAlice ? "taker" : "maker";
      const bobSk = makerIsAlice ? takerSk : makerSk;
      const o1 = bob.fact("bob_deposit_covered", true, clock);
      enqueue(bobWho, bobSk, o1);
      runActions(bobWho, bob, bobSk, o1.actions);
      const o2 = bob.fact("bob_approval_in_force", true, clock);
      enqueue(bobWho, bobSk, o2);
      runActions(bobWho, bob, bobSk, o2.actions);
      pump();
    },
    aliceFunded: (txid) => {
      const aliceWho = makerIsAlice ? "maker" : "taker";
      const aliceSk = makerIsAlice ? makerSk : takerSk;
      const out = alice.fact("funding_sent", { txid }, clock);
      enqueue(aliceWho, aliceSk, out);
      pump();
    },
    finishBoth: () => {
      enqueue("maker", makerSk, maker.finish("settled", clock));
      enqueue("taker", takerSk, taker.finish("settled", clock));
      pump();
    },
  };
}

// ------------------------------------------------------------------ 1. Purity, Zero Deps & Legacy Intact

test("1. Module purity, zero external deps, no forbidden actions, and legacy handover.js untouched", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "board", "handover-v2.js"), "utf8");
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const requires = [...stripped.matchAll(/\brequire\(\s*(["'])([^"'\n]+)\1\s*\)/g)].map((m) => m[2]);
  for (const r of requires) {
    assert.ok(r.startsWith("node:") || r.startsWith("./") || r.startsWith("../"), `unexpected external require: ${r}`);
    assert.ok(!r.includes("fs") && !r.includes("child_process") && !r.includes("net") && !r.includes("http"), `forbidden module: ${r}`);
  }
  for (const bad of ["Date.now", "new Date", "Math.random", "process.", "setTimeout", "setInterval", "WebSocket", "fetch("]) {
    assert.ok(!stripped.includes(bad), `handover-v2.js must stay pure (found ${bad})`);
  }

  const FORBIDDEN_ACTIONS = ["end_swap", "stop_watch", "stop_autopilot", "stop_recovery", "mark_ended", "fund", "lock", "claim", "sweep", "write_env_local"];
  for (const f of FORBIDDEN_ACTIONS) {
    assert.ok(!HV2.ACTIONS.includes(f), `forbidden action ${f}`);
  }

  const v1 = require("../lib/board/handover");
  assert.equal(v1.VERSION, 1);
  assert.equal(HV2.VERSION, 2);
});

// ------------------------------------------------------------------ 2. Envelope, Closed Schemas & NIP-59 Framing

test("2. Strict sorted-key envelope, all 10 closed schemas, prototype/dup/float/oversize rejection & NIP-59 wrap/unwrap", () => {
  const swap = "11".repeat(32);
  const taker = "22".repeat(32);
  const digest = "33".repeat(32);
  const ethSig = signEthEip191("no1d-swap-v2 test", ETH_BOB_SWAP.priv);

  const validBodies = {
    take: {
      order_d: ORDER_D,
      chain: "eth",
      network: "mainnet",
      asset: "USDT",
      side: "sell-noid",
      fill_noid_micro: "100000000",
      quote_units: "5000000",
      pow_nonce: "42",
    },
    accept: {
      locked_quote_units: "5000000",
      valid_until_ts: NOW + 120,
      maker_noid: ALICE_NOID,
      maker_counter_addr: ETH_ALICE_PAYOUT,
    },
    decline: { reason: "pow" },
    bob_addresses: { bob_noid: BOB_NOID_ADDR, bob_counter_addr: ETH_BOB_SWAP.address, sig: ethSig },
    bundle: { bundle: '{"v":2,"params":{}}', digest },
    checked: { digest, sig: ethSig },
    refused: { code: "terms", exit: 0 },
    funded: { txid: "44".repeat(32) },
    cancel: { code: "timeout" },
    done: { phase: "settled" },
  };

  for (const [type, body] of Object.entries(validBodies)) {
    const raw = HV2.serializeMessageV2({ swap, taker, seq: 1, type, body });
    const parsedObj = JSON.parse(raw);
    assert.equal(Object.keys(parsedObj).join(","), "body,seq,swap,taker,type,v", `sorted outer keys for ${type}`);
    const p = HV2.parseMessageV2(raw);
    assert.equal(p.ok, true, `valid ${type} failed: ${p.reason}`);
    assert.equal(p.msg.v, 2);
  }

  const goodTake = JSON.parse(HV2.serializeMessageV2({ swap, taker, seq: 1, type: "take", body: validBodies.take }));
  const badStrings = [
    "not json",
    "\ufeff" + JSON.stringify(goodTake),
    JSON.stringify({ ...goodTake, extra: 1 }),
    JSON.stringify({ ...goodTake, v: 1 }),
    JSON.stringify({ ...goodTake, seq: 0 }),
    JSON.stringify({ ...goodTake, seq: 65 }),
    JSON.stringify({ ...goodTake, seq: 1.5 }),
    JSON.stringify({ ...goodTake, swap: "../etc/passwd" }),
    JSON.stringify({ ...goodTake, body: { ...validBodies.take, evil: "x" } }),
    JSON.stringify({ ...goodTake, body: { ...validBodies.take, fill_noid_micro: 100000000 } }),
    JSON.stringify({ ...goodTake, body: { ...validBodies.take, fill_noid_micro: "100.5" } }),
    JSON.stringify({ ...goodTake, body: { ...validBodies.take, fill_noid_micro: "01000" } }),
    JSON.stringify({ ...goodTake, body: { ...validBodies.take, quote_units: "-5" } }),
    JSON.stringify({ ...goodTake, body: { ...validBodies.take, quote_units: "1e6" } }),
    JSON.stringify({ ...goodTake, type: "decline", body: { reason: "free text" } }),
    JSON.stringify({ ...goodTake, type: "refused", body: { code: "join", exit: 256 } }),
    JSON.stringify({ ...goodTake, type: "bundle", body: { bundle: "a".repeat(HV2.MAX_BUNDLE_CHARS + 1), digest } }),
    JSON.stringify({ ...goodTake, type: "funded", body: { txid: "0x" + "44".repeat(32) } }),
    '{"body":{"reason":"busy"},"body":{"reason":"pow"},"seq":1,"swap":"' + swap + '","taker":"' + taker + '","type":"decline","v":2}',
    '{"__proto__":{"polluted":true},"body":{"reason":"busy"},"seq":1,"swap":"' + swap + '","taker":"' + taker + '","type":"decline","v":2}',
    '{"body":{"reason":"busy","constructor":"x"},"seq":1,"swap":"' + swap + '","taker":"' + taker + '","type":"decline","v":2}',
    " ".repeat(HV2.MAX_CONTENT_CHARS + 5),
  ];
  for (const s of badStrings) {
    assert.equal(HV2.parseMessageV2(s).ok, false, `must reject: ${s.slice(0, 80)}`);
  }
  assert.equal(({}).polluted, undefined);

  const skA = N.generateSecretKey();
  const skB = N.generateSecretKey();
  const skC = N.generateSecretKey();
  const pubA = N.getPublicKey(skA);
  const pubB = N.getPublicKey(skB);

  const { wrap } = HV2.wrapMessageV2({ swap, taker: pubA, seq: 1, type: "decline", body: { reason: "busy" } }, skA, pubB, {
    now: NOW,
    backdateS: 0,
  });
  assert.equal(wrap.kind, N.KINDS.WRAP);
  const ok = HV2.unwrapMessageV2(wrap, skB);
  assert.equal(ok.ok, true);
  assert.equal(ok.author, pubA);
  assert.equal(ok.rumor.kind, 4871);
  assert.equal(ok.msg.type, "decline");

  assert.equal(HV2.unwrapMessageV2(wrap, skC).ok, false);
  const badKindWrap = G.wrap({ kind: 1, content: ok.content, tags: [] }, skA, pubB, { now: NOW, backdateS: 0 }).wrap;
  assert.equal(HV2.unwrapMessageV2(badKindWrap, skB).ok, false);
  const badTagWrap = G.wrap({ kind: 4871, content: ok.content, tags: [["p", pubB]] }, skA, pubB, { now: NOW, backdateS: 0 }).wrap;
  assert.equal(HV2.unwrapMessageV2(badTagWrap, skB).ok, false);
});

// ------------------------------------------------------------------ 3. Exact BigInt Pro-Rata Partial Fill Math

test("3. Exact BigInt partial-fill pro-rata math (ceil for sell-noid buyer, floor for buy-noid seller, 18-dec precision)", () => {
  const sellOrder = {
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDC",
    noid_micro: 3_000_000n,
    quote_units: 10n,
    min_noid_micro: 1_000_000n,
  };
  assert.equal(HV2.computeProRataQuote(sellOrder, 1_000_000n), 4n);
  assert.equal(HV2.computeProRataQuote(sellOrder, 3_000_000n), 10n);

  const specUsdc = ob.resolveOrderSpec("eth", "sepolia", "USDC");
  assert.equal(HV2.checkPartialFill(sellOrder, "1000000", "4", specUsdc).ok, true);
  assert.equal(HV2.checkPartialFill(sellOrder, "1000000", "3", specUsdc).ok, false);
  assert.equal(HV2.checkPartialFill(sellOrder, "999999", "4", specUsdc).ok, false);
  assert.equal(HV2.checkPartialFill(sellOrder, "3000001", "11", specUsdc).ok, false);

  const buyOrder = { ...sellOrder, side: "buy-noid" };
  assert.equal(HV2.computeProRataQuote(buyOrder, 1_000_000n), 3n);
  assert.equal(HV2.computeProRataQuote(buyOrder, 3_000_000n), 10n);
  assert.equal(HV2.checkPartialFill(buyOrder, "1000000", "3", specUsdc).ok, true);
  assert.equal(HV2.checkPartialFill(buyOrder, "1000000", "4", specUsdc).ok, false);

  const fullOnly = { ...sellOrder, min_noid_micro: null };
  assert.equal(HV2.checkPartialFill(fullOnly, "1000000", "4", specUsdc).ok, false);
  assert.equal(HV2.checkPartialFill(fullOnly, "3000000", "10", specUsdc).ok, true);

  const weiOrder = {
    side: "sell-noid",
    chain: "eth",
    network: "mainnet",
    asset: "ETH",
    noid_micro: 3_000_000n,
    quote_units: 100_000_000_000_000_001n,
    min_noid_micro: 1_000_000n,
  };
  assert.equal(HV2.computeProRataQuote(weiOrder, 1_000_000n), 33_333_333_333_333_334n);

  const solSpec = ob.resolveOrderSpec("sol", "devnet", "SOL", { pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET } });
  const solOrder = {
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: 10_000_000n,
    quote_units: 1_000_000n,
    min_noid_micro: 1_000_000n,
  };
  const solPartial = HV2.checkPartialFill(solOrder, "5000000", "500000", solSpec);
  assert.equal(solPartial.ok, false);
  assert.equal(solPartial.code, "BELOW_MIN_QUOTE");
});

// ------------------------------------------------------------------ 4. Take PoW

test("4. Take anti-spam PoW: default 18-bit, configurable >= 16, full economic preimage binding & tamper refusal", () => {
  const base = {
    order_d: ORDER_D,
    swap: "aa".repeat(32),
    taker: "bb".repeat(32),
    chain: "eth",
    network: "mainnet",
    asset: "USDT",
    side: "sell-noid",
    fill_noid_micro: "50000000",
    quote_units: "2500000",
  };

  assert.equal(
    HV2.takePowPreimage({ ...base, pow_nonce: "7" }),
    `no1d-swap-v2 take-pow\n${ORDER_D}\n${base.swap}\n${base.taker}\neth\nmainnet\nUSDT\nsell-noid\n50000000\n2500000\n7`,
  );

  assert.equal(HV2.MIN_TAKE_POW_BITS, 18);
  const mined18 = HV2.computeTakePow(base);
  assert.ok(mined18.bits >= 18);
  assert.equal(HV2.verifyTakePow({ ...base, pow_nonce: mined18.pow_nonce }).ok, true);

  for (const mutated of [
    { ...base, order_d: "ff".repeat(16), pow_nonce: mined18.pow_nonce },
    { ...base, swap: "cc".repeat(32), pow_nonce: mined18.pow_nonce },
    { ...base, taker: "dd".repeat(32), pow_nonce: mined18.pow_nonce },
    { ...base, chain: "sol", network: "devnet", asset: "SOL", pow_nonce: mined18.pow_nonce },
    { ...base, network: "sepolia", pow_nonce: mined18.pow_nonce },
    { ...base, asset: "USDC", pow_nonce: mined18.pow_nonce },
    { ...base, side: "buy-noid", pow_nonce: mined18.pow_nonce },
    { ...base, fill_noid_micro: "50000001", pow_nonce: mined18.pow_nonce },
    { ...base, quote_units: "2500001", pow_nonce: mined18.pow_nonce },
    { ...base, pow_nonce: mined18.pow_nonce + "x" },
  ]) {
    assert.equal(HV2.verifyTakePow(mutated, 18).ok, false);
  }

  for (const badBits of [-1, 0, 8, 15, 17.5, 33]) {
    assert.throws(() => HV2.verifyTakePow({ ...base, pow_nonce: mined18.pow_nonce }, badBits));
    assert.throws(() => HV2.computeTakePow(base, badBits));
  }
});

// ------------------------------------------------------------------ 5. Multi-Chain Crypto Signature Verification

test("5. Real ETH (EIP-191), SOL (Ed25519 hex+base64url), and BTC (BIP-340 Schnorr) sig verification & replay rejection", () => {
  const swap1 = "11".repeat(32);
  const swap2 = "22".repeat(32);
  const makerA = "aa".repeat(32);
  const takerA = "bb".repeat(32);
  const digest1 = "ab".repeat(32);
  const ethTarget = ob.CHAIN_SPECS.eth.networks.mainnet.pinnedErc20Contract;

  // 5a. ETH EIP-191
  const ethAddrText = HV2.signingTextV2("addresses", {
    order_d: ORDER_D,
    swap: swap1,
    maker: makerA,
    taker: takerA,
    side: "sell-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDT",
    target: ethTarget,
    fill_noid_micro: "100000000",
    locked_quote_units: "5000000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: ETH_BOB_SWAP.address,
  });
  assert.ok(ethAddrText.startsWith("no1d-swap-v2 addresses\n"));
  const ethSig = signEthEip191(ethAddrText, ETH_BOB_SWAP.priv);
  assert.equal(
    HV2.verifyCounterpartySig({
      chain: "eth",
      text: ethAddrText,
      sig: ethSig,
      address: ETH_BOB_SWAP.address,
      ethVerify: verifyEthEip191,
    }),
    true,
  );
  // Built-in defaultEthVerify works when ethVerify is omitted; non-null non-function fails closed.
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: ethAddrText, sig: ethSig, address: ETH_BOB_SWAP.address }), true);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: ethAddrText, sig: ethSig, address: ETH_BOB_SWAP.address, ethVerify: "not-a-fn" }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: ethAddrText, sig: ethSig, address: ETH_ALICE_SWAP.address, ethVerify: verifyEthEip191 }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: ethAddrText, sig: ethSig.slice(0, 130) + "00", address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: ethAddrText.replace(swap1, swap2), sig: ethSig, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: "no1d-swap-v1 addresses", sig: signEthEip191("no1d-swap-v1 addresses", ETH_BOB_SWAP.priv), address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);

  // 5b. SOL Ed25519 (native node:crypto RFC 8410 SPKI DER) — hex & base64url
  const solCheckedText = HV2.signingTextV2("checked", {
    order_d: ORDER_D,
    swap: swap1,
    maker: makerA,
    taker: takerA,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    target: SOL_PROGRAM_DEVNET,
    fill_noid_micro: "10000000",
    locked_quote_units: "5000000",
    bob_counter_addr: SOL_BOB_SWAP.address,
    digest: digest1,
  });
  const solSigHex = signSolEd25519(solCheckedText, SOL_BOB_SWAP.privKey, "hex");
  const solSigB64 = signSolEd25519(solCheckedText, SOL_BOB_SWAP.privKey, "base64url");
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText, sig: solSigHex, address: SOL_BOB_SWAP.address }), true);
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText, sig: "0x" + solSigHex, address: SOL_BOB_SWAP.address }), true);
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText, sig: solSigB64, address: SOL_BOB_SWAP.address }), true);
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText, sig: solSigHex, address: SOL_ALICE_SWAP.address }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText.replace(digest1, "cd".repeat(32)), sig: solSigHex, address: SOL_BOB_SWAP.address }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText, sig: solSigHex, address: SOL_OFF_CURVE_PDA }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "sol", text: solCheckedText, sig: solSigHex, address: solInv.SYSTEM_PROGRAM_ID_B58 }), false);

  // 5c. BTC BIP-340 Schnorr
  const btcAddrText = HV2.signingTextV2("addresses", {
    order_d: ORDER_D,
    swap: swap1,
    maker: makerA,
    taker: takerA,
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    target: HV2.BTC_SIGNING_TARGET,
    fill_noid_micro: "10000000",
    locked_quote_units: "100000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: BTC_SIGNET_P2WPKH,
    bob_btc_pubkey: BTC_BOB_SWAP.compressedPubkey,
  });
  const btcSig = signBtcBip340(btcAddrText, BTC_BOB_SWAP.priv);
  assert.equal(
    HV2.verifyCounterpartySig({
      chain: "btc",
      text: btcAddrText,
      sig: btcSig,
      address: BTC_SIGNET_P2WPKH,
      btcPubkey: BTC_BOB_SWAP.compressedPubkey,
    }),
    true,
  );
  assert.equal(
    HV2.verifyCounterpartySig({
      chain: "btc",
      text: btcAddrText,
      sig: btcSig,
      address: BTC_BOB_SWAP.compressedPubkey,
    }),
    true,
  );
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcAddrText, sig: btcSig, address: BTC_ALICE_SWAP.compressedPubkey }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcAddrText, sig: btcSig, address: BTC_ALICE_SWAP.compressedPubkey, btcPubkey: BTC_BOB_SWAP.compressedPubkey }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcAddrText.replace("100000", "100001"), sig: btcSig, address: BTC_SIGNET_P2WPKH, btcPubkey: BTC_BOB_SWAP.compressedPubkey }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcAddrText, sig: btcSig.toUpperCase(), address: BTC_BOB_SWAP.compressedPubkey }), false);

  // 5d. Newline injection into signingTextV2 throws
  assert.throws(() =>
    HV2.signingTextV2("addresses", {
      order_d: ORDER_D,
      swap: swap1,
      maker: makerA,
      taker: takerA,
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      target: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedContract,
      fill_noid_micro: "10000000",
      locked_quote_units: "1000000000000000",
      bob_noid: BOB_NOID_ADDR,
      bob_counter_addr: ETH_BOB_SWAP.address + "\nevil",
    }),
  );
});

// ------------------------------------------------------------------ 6. Production Safety Gate & Unpinned Mainnet Refusal

test("6. Fail-closed production gate: allowProduction opt-in, SOL/BTC mainnet unconditional refusal, T21 buy caps required", () => {
  const sk = N.generateSecretKey();
  const pub = N.getPublicKey(sk);

  const ethMainOrder = {
    d: ORDER_D,
    pubkey: pub,
    side: "sell-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDT",
    noid_micro: "100000000",
    quote_units: "5000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: ETH_ALICE_PAYOUT,
  };
  assert.throws(
    () =>
      new HV2.HandoverV2({
        maker: true,
        order: ethMainOrder,
        ourKey: pub,
        own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
        ethVerify: verifyEthEip191,
      }),
    (e) => e.code === "PRODUCTION_OPT_IN_REQUIRED",
  );

  assert.throws(
    () =>
      new HV2.HandoverV2({
        maker: true,
        allowProduction: true,
        order: { ...ethMainOrder, contract: "0x3333333333333333333333333333333333333333" },
        ourKey: pub,
        own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
        ethVerify: verifyEthEip191,
      }),
    (e) => e.code === "CONTRACT_MISMATCH",
  );

  for (const asset of ["SOL", "USDT", "USDC"]) {
    // Without allowProduction: true, sol/mainnet MUST fail closed
    const rNoOptIn = HV2.validateProductionGate({ chain: "sol", network: "mainnet", asset }, {});
    assert.equal(rNoOptIn.ok, false);
    assert.equal(rNoOptIn.code, "PRODUCTION_OPT_IN_REQUIRED");

    // In v0.6.1, Solana Mainnet-Beta is pinned: allowProduction: true succeeds with the canonical pinned program,
    // ignores any caller pinnedPrograms.mainnet override, and refuses a rogue order.program!
    const r1 = HV2.validateProductionGate({ chain: "sol", network: "mainnet", asset }, { allowProduction: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.pinnedProgram, solInv.SOL_PINNED_PROGRAMS.mainnet);

    const r2 = HV2.validateProductionGate(
      { chain: "sol", network: "mainnet", asset },
      { allowProduction: true, pinnedPrograms: { mainnet: SOL_PROGRAM_DEVNET } },
    );
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "MAINNET_PIN_OVERRIDE_FORBIDDEN");

    const rRogue = HV2.validateProductionGate(
      { chain: "sol", network: "mainnet", asset, program: SOL_PROGRAM_DEVNET },
      { allowProduction: true },
    );
    assert.equal(rRogue.ok, false);
    assert.equal(rRogue.code, "PROGRAM_MISMATCH");
  }

  const unpinnedDevnet = HV2.validateProductionGate({ chain: "sol", network: "devnet", asset: "SOL" }, {});
  assert.equal(unpinnedDevnet.ok, false);
  assert.equal(unpinnedDevnet.code, "UNPINNED_PROGRAM");

  // In v0.6.1, Bitcoin Mainnet is activated (BTC_MAINNET_ENABLED === true), but STILL requires allowProduction: true!
  assert.equal(btcInv.BTC_MAINNET_ENABLED, true);
  const btcMainNoOptIn = HV2.validateProductionGate({ chain: "btc", network: "mainnet", asset: "BTC" }, {});
  assert.equal(btcMainNoOptIn.ok, false);
  assert.equal(btcMainNoOptIn.code, "PRODUCTION_OPT_IN_REQUIRED");
  const btcMain = HV2.validateProductionGate({ chain: "btc", network: "mainnet", asset: "BTC" }, { allowProduction: true });
  assert.equal(btcMain.ok, true);

  const ethMainBuy = { ...ethMainOrder, side: "buy-noid", maker_noid: BOB_NOID_ADDR, maker_quote_addr: ETH_BOB_SWAP.address };
  assert.throws(
    () =>
      new HV2.HandoverV2({
        maker: true,
        allowProduction: true,
        order: ethMainBuy,
        ourKey: pub,
        own: { bobNoid: BOB_NOID_ADDR },
        hcLeadMax: 50,
      }),
    (e) => e.code === "BUY_CAPS_REQUIRED",
  );

  assert.throws(
    () =>
      new HV2.HandoverV2({
        maker: true,
        role: "bob",
        allowProduction: true,
        order: ethMainOrder,
        ourKey: pub,
        own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
        ethVerify: verifyEthEip191,
      }),
    /role mismatch/i,
  );
});

// ------------------------------------------------------------------ 7. Full End-to-End Multi-Chain State Machine Transcripts

test("7a. Full E2E sell-noid (Maker=Alice, Taker=Bob) on eth/mainnet/USDT with partial fill + real EIP-191 + NIP-59", () => {
  const guard = new HV2.TakerGuard();
  const res = runNip59Pair({
    allowProduction: true,
    order: {
      d: ORDER_D,
      side: "sell-noid",
      chain: "eth",
      network: "mainnet",
      asset: "USDT",
      noid_micro: "200000000",
      quote_units: "10000001",
      min_noid_micro: "50000000",
      maker_noid: ALICE_NOID_PAYOUT,
      maker_quote_addr: ETH_ALICE_PAYOUT,
    },
    fillNoidMicro: "100000000",
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
    signFn: (text) => signEthEip191(text, ETH_BOB_SWAP.priv),
    takerGuard: guard,
  });

  assert.equal(res.maker.role, "alice");
  assert.equal(res.taker.role, "bob");
  assert.equal(res.alice.snapshot().fillNoidMicro, "100000000");
  assert.equal(res.alice.snapshot().lockedQuoteUnits, "5000001");
  assert.equal(res.bob.phase, "await_ready");
  assert.equal(res.alice.phase, "bundle_sent");

  const startAct = res.log.makerActions.find((a) => a.action === "start_run_folder");
  assert.equal(startAct.args.session_dir, HV2.safeSessionDir("/tmp/no1d-sessions", res.alice.snapshot().swapId));
  const repub = res.log.makerActions.find((a) => a.action === "republish_offer_taken");
  assert.equal(repub.args.full_fill, false);
  assert.equal(repub.args.remaining_noid_micro, "100000000");

  res.bobReady();
  assert.equal(res.bob.phase, "checked_sent");
  assert.equal(res.alice.phase, "checked");
  const recCheck = res.log.makerActions.find((a) => a.action === "record_handover_check");
  assert.equal(recCheck.args.bob_counter_addr, ETH_BOB_SWAP.address);
  assert.equal(recCheck.args.locked_quote_units, "5000001");

  res.aliceFunded("55".repeat(32));
  assert.equal(res.alice.phase, "funded_sent");
  assert.equal(res.bob.phase, "watching");

  assert.equal(guard.status(res.takerPub, res.now()).inFlightCount, 1);
  res.finishBoth();
  assert.equal(res.alice.snapshot().finished, true);
  assert.equal(res.bob.snapshot().finished, true);
  assert.equal(guard.status(res.takerPub, res.now()).inFlightCount, 0);
  assert.equal(guard.status(res.takerPub, res.now()).ghostCount, 0);
});

test("7b. Full E2E buy-noid (Maker=Bob, Taker=Alice) on eth/sepolia/USDC with partial fill + T21 BuyCapTracker", () => {
  const buyCaps = new HV2.BuyCapTracker({
    maxSingleBuyNoidMicro: "10000000",
    maxDailyBuyNoidMicro: "15000000",
  });
  const res = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "USDC",
      noid_micro: "10000000",
      quote_units: "5000001",
      min_noid_micro: "5000000",
      maker_noid: BOB_NOID_ADDR,
      maker_quote_addr: ETH_MAKER_ALT.address,
    },
    fillNoidMicro: "5000000",
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
    signFn: (text) => signEthEip191(text, ETH_BOB_SWAP.priv),
    buyCaps,
  });

  assert.equal(res.maker.role, "bob");
  assert.equal(res.taker.role, "alice");
  assert.equal(res.bob.snapshot().lockedQuoteUnits, "2500000");
  assert.equal(buyCaps.rollingUsed(res.now()), 5_000_000n);

  res.bobReady();
  assert.equal(res.alice.phase, "checked");
  res.aliceFunded("66".repeat(32));
  assert.equal(res.bob.phase, "watching");
  res.finishBoth();
  assert.equal(res.alice.stopped, null);
  assert.equal(res.bob.stopped, null);
});

test("7c. Full E2E sell-noid AND buy-noid on sol/devnet/SOL & sol/devnet/USDC with real Ed25519 signatures", () => {
  for (const [side, asset, quote, enc] of [
    ["sell-noid", "SOL", "5000000", "hex"],
    ["buy-noid", "SOL", "5000000", "base64url"],
    ["sell-noid", "USDC", "2500000", "hex"],
  ]) {
    const res = runNip59Pair({
      order: {
        d: ORDER_D,
        side,
        chain: "sol",
        network: "devnet",
        asset,
        noid_micro: "10000000",
        quote_units: quote,
        maker_noid: side === "sell-noid" ? ALICE_NOID_PAYOUT : BOB_NOID_ADDR,
        maker_quote_addr: side === "sell-noid" ? SOL_ALICE_PAYOUT.address : SOL_BOB_SWAP.address,
      },
      pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
      bobOwn: { bobNoid: BOB_NOID_ADDR },
      aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
      bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
      aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address },
      signFn: (text) => signSolEd25519(text, SOL_BOB_SWAP.privKey, enc),
    });

    res.bobReady();
    assert.equal(res.alice.phase, "checked", `SOL ${side}/${asset} (${enc}) must reach checked`);
    res.aliceFunded("77".repeat(32));
    assert.equal(res.bob.phase, "watching");
    res.finishBoth();
    assert.equal(res.alice.snapshot().finished && res.bob.snapshot().finished, true);
  }
});

test("7d. Full E2E sell-noid AND buy-noid on btc/signet/BTC with real BIP-340 Schnorr signatures", () => {
  for (const [side, counterAddr, extraPk] of [
    ["sell-noid", BTC_SIGNET_P2WPKH, BTC_BOB_SWAP.compressedPubkey],
    ["buy-noid", BTC_BOB_SWAP.compressedPubkey, undefined],
  ]) {
    const res = runNip59Pair({
      order: {
        d: ORDER_D,
        side,
        chain: "btc",
        network: "signet",
        asset: "BTC",
        noid_micro: "10000000",
        quote_units: "100000",
        maker_noid: side === "sell-noid" ? ALICE_NOID_PAYOUT : BOB_NOID_ADDR,
        maker_quote_addr: side === "sell-noid" ? BTC_ALICE_PAYOUT.compressedPubkey : BTC_BOB_SWAP.compressedPubkey,
      },
      bobOwn: { bobNoid: BOB_NOID_ADDR },
      aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: BTC_ALICE_PAYOUT.compressedPubkey },
      bobWallet: { bob_counter_addr: counterAddr, ...(extraPk ? { bob_btc_pubkey: extraPk } : {}) },
      aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: BTC_ALICE_SWAP.compressedPubkey },
      signFn: (text) => signBtcBip340(text, BTC_BOB_SWAP.priv),
    });

    res.bobReady();
    assert.equal(res.alice.phase, "checked", `BTC ${side} must reach checked`);
    const recCheck = (side === "sell-noid" ? res.log.makerActions : res.log.takerActions).find(
      (a) => a.action === "record_handover_check",
    );
    assert.equal(recCheck.args.bob_btc_pubkey, BTC_BOB_SWAP.compressedPubkey);
    res.aliceFunded("88".repeat(32));
    res.finishBoth();
    assert.equal(res.alice.snapshot().finished && res.bob.snapshot().finished, true);
  }
});

// ------------------------------------------------------------------ 8. valid_until_ts Expiry, T13 Ghost Cooldown & In-Flight Limit

test("8. valid_until_ts expiry stops board + T13 TakerGuard inFlight=1 and exponential ghost cooldown (15m -> 2h -> 24h)", () => {
  const guard = new HV2.TakerGuard();
  const makerSk = N.generateSecretKey();
  const makerPub = N.getPublicKey(makerSk);
  const takerSk = N.generateSecretKey();
  const takerPub = N.getPublicKey(takerSk);

  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "5000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: SOL_ALICE_PAYOUT.address,
  };

  const mkMaker = () =>
    new HV2.HandoverV2({
      maker: true,
      order,
      ourKey: makerPub,
      own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
      pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
      minTakePowBits: 16,
      acceptValidS: 60,
      takerGuard: guard,
    });

  const makeTake = (swapId) => {
    const pow = HV2.computeTakePow(
      {
        order_d: ORDER_D,
        swap: swapId,
        taker: takerPub,
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        side: "sell-noid",
        fill_noid_micro: "10000000",
        quote_units: "5000000",
      },
      16,
    );
    return HV2.serializeMessageV2({
      swap: swapId,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        side: "sell-noid",
        fill_noid_micro: "10000000",
        quote_units: "5000000",
        pow_nonce: pow.pow_nonce,
      },
    });
  };

  let t = NOW;

  const m1 = mkMaker();
  m1.fact("nothing_funded", true, t);
  m1.start(t);
  const swap1 = HV2.newSwapId();
  const acc1 = m1.receive({ from: takerPub, content: makeTake(swap1), at: t });
  assert.equal(acc1.send[0].type, "accept");
  assert.equal(guard.status(takerPub, t).inFlightCount, 1);

  const mConcurrent = mkMaker();
  mConcurrent.start(t);
  const decConc = mConcurrent.receive({ from: takerPub, content: makeTake(HV2.newSwapId()), at: t + 5 });
  assert.equal(decConc.send[0].type, "decline");
  assert.equal(JSON.parse(decConc.send[0].content).body.reason, "rate_limited");

  // Ghost #1: Maker waiting in await_addresses -> expires at t+61 -> 15m cooldown
  const tick1 = m1.tick(t + 61);
  assert.equal(tick1.stopped.endsSwap, false);
  assert.equal(tick1.stopped.keepWatching, true);
  assert.equal(tick1.stopped.keepRecovery, true);
  assert.equal(JSON.parse(tick1.send[0].content).body.code, "timeout");

  const st1 = guard.status(takerPub, t + 61);
  assert.equal(st1.inFlightCount, 0);
  assert.equal(st1.ghostCount, 1);
  assert.equal(st1.cooldownUntil, t + 61 + 900);

  const mCool = mkMaker();
  mCool.start(t + 61 + 899);
  const decCool = mCool.receive({ from: takerPub, content: makeTake(HV2.newSwapId()), at: t + 61 + 899 });
  assert.equal(decCool.send[0].type, "decline");
  assert.equal(JSON.parse(decCool.send[0].content).body.reason, "rate_limited");

  // Ghost #2 via late bob_addresses -> 2h cooldown
  t = st1.cooldownUntil;
  const m2 = mkMaker();
  m2.fact("nothing_funded", true, t);
  m2.start(t);
  const swap2 = HV2.newSwapId();
  assert.equal(m2.receive({ from: takerPub, content: makeTake(swap2), at: t }).send[0].type, "accept");
  const lateText = HV2.signingTextV2("addresses", {
    order_d: ORDER_D,
    swap: swap2,
    maker: makerPub,
    taker: takerPub,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    target: SOL_PROGRAM_DEVNET,
    fill_noid_micro: "10000000",
    locked_quote_units: "5000000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: SOL_BOB_SWAP.address,
  });
  const lateMsg = HV2.serializeMessageV2({
    swap: swap2,
    taker: takerPub,
    seq: 2,
    type: "bob_addresses",
    body: {
      bob_noid: BOB_NOID_ADDR,
      bob_counter_addr: SOL_BOB_SWAP.address,
      sig: signSolEd25519(lateText, SOL_BOB_SWAP.privKey),
    },
  });
  const lateOut = m2.receive({ from: takerPub, content: lateMsg, at: t + 61 });
  assert.ok(lateOut.stopped);
  assert.equal(JSON.parse(lateOut.send[0].content).body.code, "timeout");
  const st2 = guard.status(takerPub, t + 61);
  assert.equal(st2.ghostCount, 2);
  assert.equal(st2.cooldownUntil, t + 61 + 7200);

  // Ghost #3 -> 24h cooldown
  t = st2.cooldownUntil;
  const restoredGuard = new HV2.TakerGuard({ state: guard.snapshot() });
  const g3 = restoredGuard.recordGhost(takerPub, HV2.newSwapId(), t);
  assert.equal(g3.ghostCount, 3);
  assert.equal(g3.cooldownS, 86400);
  const g4 = restoredGuard.recordGhost(takerPub, HV2.newSwapId(), t + 100000);
  assert.equal(g4.ghostCount, 4);
  assert.equal(g4.cooldownS, 86400);
});

// ------------------------------------------------------------------ 9. T21 Buy-NOID Single & Rolling Daily Caps

test("9. T21 buy-noid single-swap cap and rolling 24h daily cap enforcement + window expiry", () => {
  const buyCaps = new HV2.BuyCapTracker({
    maxSingleBuyNoidMicro: "5000000",
    maxDailyBuyNoidMicro: "8000000",
  });
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());

  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "10000000",
    min_noid_micro: "1000000",
    maker_noid: BOB_NOID_ADDR,
    maker_quote_addr: ETH_BOB_SWAP.address,
  };

  const tryTake = (fill, at) => {
    const m = new HV2.HandoverV2({
      maker: true,
      order,
      ourKey: makerPub,
      own: { bobNoid: BOB_NOID_ADDR },
      hcLeadMax: 50,
      minTakePowBits: 16,
      buyCaps,
    });
    m.start(at);
    const swap = HV2.newSwapId();
    const pow = HV2.computeTakePow(
      {
        order_d: ORDER_D,
        swap,
        taker: takerPub,
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        side: "buy-noid",
        fill_noid_micro: fill,
        quote_units: fill,
      },
      16,
    );
    const msg = HV2.serializeMessageV2({
      swap,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        side: "buy-noid",
        fill_noid_micro: fill,
        quote_units: fill,
        pow_nonce: pow.pow_nonce,
      },
    });
    return m.receive({ from: takerPub, content: msg, at });
  };

  const rSingle = tryTake("6000000", NOW);
  assert.equal(rSingle.send[0].type, "decline");
  assert.equal(JSON.parse(rSingle.send[0].content).body.reason, "cap_exceeded");

  const r1 = tryTake("5000000", NOW);
  assert.equal(r1.send[0].type, "accept");
  assert.equal(buyCaps.rollingUsed(NOW), 5_000_000n);

  const rDailyOver = tryTake("4000000", NOW + 100);
  assert.equal(rDailyOver.send[0].type, "decline");
  assert.equal(JSON.parse(rDailyOver.send[0].content).body.reason, "cap_exceeded");

  const r2 = tryTake("3000000", NOW + 100);
  assert.equal(r2.send[0].type, "accept");
  assert.equal(buyCaps.rollingUsed(NOW + 100), 8_000_000n);

  const rAfterWindow = tryTake("5000000", NOW + 86_401);
  assert.equal(rAfterWindow.send[0].type, "accept");
  assert.equal(buyCaps.rollingUsed(NOW + 86_401), 8_000_000n);

  const restored = new HV2.BuyCapTracker({
    maxSingleBuyNoidMicro: "5000000",
    maxDailyBuyNoidMicro: "8000000",
    state: buyCaps.snapshot(),
  });
  assert.equal(restored.rollingUsed(NOW + 86_401), 8_000_000n);
});

// ------------------------------------------------------------------ 10. Fault Injection, Amendment B/E/F, Snapshot & safeSessionDir

test("10. Faults (bad h_create, bad sig, Amendment F nothingFunded, snapshot/rollback) & safeSessionDir", () => {
  const validSwap = "ab".repeat(32);
  assert.equal(HV2.safeSessionDir("/var/lib/no1d", validSwap), path.resolve("/var/lib/no1d", validSwap));
  for (const badId of [
    "../escape",
    "..",
    "/etc/passwd",
    "ab".repeat(31),
    "AB".repeat(32),
    "a".repeat(32) + "/../" + "b".repeat(28),
    validSwap + "\0",
    "",
  ]) {
    assert.throws(() => HV2.safeSessionDir("/var/lib/no1d", badId));
  }
  assert.throws(() => HV2.safeSessionDir("", validSwap));
  assert.throws(() => HV2.safeSessionDir("/tmp/a\0b", validSwap));

  const badHc = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "sell-noid",
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      noid_micro: "10000000",
      quote_units: "5000000",
      maker_noid: ALICE_NOID_PAYOUT,
      maker_quote_addr: SOL_ALICE_PAYOUT.address,
    },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address },
    signFn: (text) => signSolEd25519(text, SOL_BOB_SWAP.privKey),
    tip: 1000,
    hCreate: 1200,
  });
  assert.equal(badHc.bob.phase, "stopped");
  assert.equal(badHc.alice.phase, "stopped");
  assert.match(badHc.alice.stopped.reason, /h_create/);

  const badSig = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "sell-noid",
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      noid_micro: "10000000",
      quote_units: "5000000",
      maker_noid: ALICE_NOID_PAYOUT,
      maker_quote_addr: SOL_ALICE_PAYOUT.address,
    },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address },
    signFn: (text) => signSolEd25519(text, SOL_ALICE_SWAP.privKey),
  });
  assert.equal(badSig.alice.phase, "stopped");
  assert.match(badSig.alice.stopped.reason, /signature/i);

  const okRun = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "sell-noid",
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      noid_micro: "10000000",
      quote_units: "5000000",
      maker_noid: ALICE_NOID_PAYOUT,
      maker_quote_addr: SOL_ALICE_PAYOUT.address,
    },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address },
    signFn: (text) => signSolEd25519(text, SOL_BOB_SWAP.privKey),
  });
  okRun.bobReady();
  const snap = okRun.alice.snapshot();
  okRun.alice.fact("nothing_funded", false, okRun.now());
  okRun.alice.fact("nothing_funded", true, okRun.now());
  assert.equal(okRun.alice.snapshot().facts.nothingFunded, false);
  const equivMsg = HV2.serializeMessageV2({
    swap: okRun.alice.snapshot().swapId,
    taker: okRun.takerPub,
    seq: 2,
    type: "done",
    body: { phase: "aborted" },
  });
  const bogus = okRun.alice.receive({ from: okRun.takerPub, content: equivMsg, at: okRun.now() + 1 });
  assert.equal(okRun.alice.stopped, null);
  assert.ok(bogus.notes.some((n) => /ignored/i.test(n)));
  okRun.alice.rollbackTo(snap);
  // [H-2] After `bobReady()` reaches `checked`, `nothingFunded` is automatically flipped from `true` to `"unknown"`.
  assert.equal(okRun.alice.snapshot().facts.nothingFunded, "unknown");
});

// ------------------------------------------------------------------ 11. Maker Decline Reasons & Concurrent Swaps

test("11. Maker decline reasons (bad_amount/stale_price/closed/version) & concurrent swaps on same order_d", () => {
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const taker1Pub = N.getPublicKey(N.generateSecretKey());
  const taker2Pub = N.getPublicKey(N.generateSecretKey());

  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
    noid_micro: "10000000",
    quote_units: "5000000",
    min_noid_micro: "2000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: ETH_ALICE_PAYOUT,
  };

  const mkMaker = (extra = {}) => {
    const m = new HV2.HandoverV2({
      maker: true,
      order,
      ourKey: makerPub,
      own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
      ethVerify: verifyEthEip191,
      minTakePowBits: 16,
      sessionsDir: "/tmp/no1d-multi",
      ...extra,
    });
    m.start(NOW);
    return m;
  };

  const buildTake = (takerPub, swap, overrides = {}, powBits = 16) => {
    const bodyBase = {
      order_d: ORDER_D,
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      side: "sell-noid",
      fill_noid_micro: "5000000",
      quote_units: "2500000",
      ...overrides,
    };
    const pow = HV2.computeTakePow(
      {
        order_d: bodyBase.order_d,
        swap,
        taker: takerPub,
        chain: bodyBase.chain,
        network: bodyBase.network,
        asset: bodyBase.asset,
        side: bodyBase.side,
        fill_noid_micro: bodyBase.fill_noid_micro,
        quote_units: bodyBase.quote_units,
      },
      powBits,
    );
    return HV2.serializeMessageV2({
      swap,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        ...bodyBase,
        pow_nonce: pow.pow_nonce,
      },
    });
  };

  const badAmtTake = buildTake(taker1Pub, HV2.newSwapId(), { quote_units: "2499999" });
  assert.equal(JSON.parse(mkMaker().receive({ from: taker1Pub, content: badAmtTake, at: NOW }).send[0].content).body.reason, "bad_amount");

  const goodTake1 = buildTake(taker1Pub, HV2.newSwapId());
  assert.equal(
    JSON.parse(mkMaker({ isPriceFresh: () => false }).receive({ from: taker1Pub, content: goodTake1, at: NOW }).send[0].content).body.reason,
    "stale_price",
  );

  const mClosed = mkMaker();
  mClosed.offerClosed();
  assert.equal(JSON.parse(mClosed.receive({ from: taker1Pub, content: goodTake1, at: NOW }).send[0].content).body.reason, "closed");

  // Valid PoW + matching order_d, but mismatched asset -> decline("version")
  const wrongAsset = buildTake(taker1Pub, HV2.newSwapId(), { asset: "USDC" });
  assert.equal(JSON.parse(mkMaker().receive({ from: taker1Pub, content: wrongAsset, at: NOW }).send[0].content).body.reason, "version");

  // Concurrent swaps on same order_d get isolated swapIds and session dirs
  const swapA = HV2.newSwapId();
  const swapB = HV2.newSwapId();
  const guard = new HV2.TakerGuard();
  const outA = mkMaker({ takerGuard: guard }).receive({ from: taker1Pub, content: buildTake(taker1Pub, swapA), at: NOW });
  const outB = mkMaker({ takerGuard: guard }).receive({ from: taker2Pub, content: buildTake(taker2Pub, swapB), at: NOW });
  assert.equal(outA.send[0].type, "accept");
  assert.equal(outB.send[0].type, "accept");
  const dirA = outA.actions.find((a) => a.action === "start_run_folder").args.session_dir;
  const dirB = outB.actions.find((a) => a.action === "start_run_folder").args.session_dir;
  assert.notEqual(dirA, dirB);
  assert.equal(dirA, HV2.safeSessionDir("/tmp/no1d-multi", swapA));
  assert.equal(dirB, HV2.safeSessionDir("/tmp/no1d-multi", swapB));
});

// ------------------------------------------------------------------ 12. [HIGH-1] Cross-Maker UKS, Cross-Side Replay & BTC 02/03 Parity Malleability

test("12. [HIGH-1] Cross-Maker UKS replay, cross-side replay, cross-target replay & BTC 02/03 parity malleability rejected", () => {
  const makerA = N.getPublicKey(N.generateSecretKey());
  const makerB = N.getPublicKey(N.generateSecretKey());
  const takerA = N.getPublicKey(N.generateSecretKey());
  const swapId = HV2.newSwapId();
  const digest = "de".repeat(32);

  // 12a. Cross-Maker UKS: signature created for Maker A cannot verify under Maker B with identical (order_d, swap)!
  const baseEth = {
    order_d: ORDER_D,
    swap: swapId,
    maker: makerA,
    taker: takerA,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
    target: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedErc20Contract,
    fill_noid_micro: "10000000",
    locked_quote_units: "5000000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: ETH_BOB_SWAP.address,
    digest,
  };
  const addrTextA = HV2.signingTextV2("addresses", baseEth);
  const addrSigA = signEthEip191(addrTextA, ETH_BOB_SWAP.priv);
  const chkTextA = HV2.signingTextV2("checked", baseEth);
  const chkSigA = signEthEip191(chkTextA, ETH_BOB_SWAP.priv);

  // Valid for Maker A
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: addrTextA, sig: addrSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), true);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: chkTextA, sig: chkSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), true);

  // Replayed against Maker B -> MUST fail for both addresses & checked
  const addrTextB = HV2.signingTextV2("addresses", { ...baseEth, maker: makerB });
  const chkTextB = HV2.signingTextV2("checked", { ...baseEth, maker: makerB });
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: addrTextB, sig: addrSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: chkTextB, sig: chkSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);

  // 12b. Cross-Side replay (sell-noid sig replayed as buy-noid) -> MUST fail
  const addrBuy = HV2.signingTextV2("addresses", { ...baseEth, side: "buy-noid" });
  const chkBuy = HV2.signingTextV2("checked", { ...baseEth, side: "buy-noid" });
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: addrBuy, sig: addrSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: chkBuy, sig: chkSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);

  // 12c. Cross-target / cross-amount replay on `checked` -> MUST fail
  const chkOtherTarget = HV2.signingTextV2("checked", { ...baseEth, target: ob.CHAIN_SPECS.eth.networks.mainnet.pinnedErc20Contract });
  const chkOtherAmt = HV2.signingTextV2("checked", { ...baseEth, locked_quote_units: "5000001" });
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: chkOtherTarget, sig: chkSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "eth", text: chkOtherAmt, sig: chkSigA, address: ETH_BOB_SWAP.address, ethVerify: verifyEthEip191 }), false);

  // 12d. BTC 02 <-> 03 parity malleability rejected when bob_counter_addr is Bech32!
  const realPk = BTC_BOB_SWAP.compressedPubkey;
  const flippedPk = (realPk.startsWith("02") ? "03" : "02") + realPk.slice(2);
  const btcBase = {
    order_d: ORDER_D,
    swap: swapId,
    maker: makerA,
    taker: takerA,
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    target: HV2.BTC_SIGNING_TARGET,
    fill_noid_micro: "10000000",
    locked_quote_units: "100000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: BTC_SIGNET_P2WPKH,
    bob_btc_pubkey: realPk,
    digest,
  };
  const btcAddrTextReal = HV2.signingTextV2("addresses", btcBase);
  const btcAddrSig = signBtcBip340(btcAddrTextReal, BTC_BOB_SWAP.priv);
  const btcChkTextReal = HV2.signingTextV2("checked", btcBase);
  const btcChkSig = signBtcBip340(btcChkTextReal, BTC_BOB_SWAP.priv);

  // Valid with realPk
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcAddrTextReal, sig: btcAddrSig, address: BTC_SIGNET_P2WPKH, btcPubkey: realPk }), true);
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcChkTextReal, sig: btcChkSig, address: BTC_SIGNET_P2WPKH, btcPubkey: realPk }), true);

  // Attacker flips 02 <-> 03 in bob_btc_pubkey while keeping same x-only key & signature -> MUST fail!
  const btcAddrTextFlipped = HV2.signingTextV2("addresses", { ...btcBase, bob_btc_pubkey: flippedPk });
  const btcChkTextFlipped = HV2.signingTextV2("checked", { ...btcBase, bob_btc_pubkey: flippedPk });
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcAddrTextFlipped, sig: btcAddrSig, address: BTC_SIGNET_P2WPKH, btcPubkey: flippedPk }), false);
  assert.equal(HV2.verifyCounterpartySig({ chain: "btc", text: btcChkTextFlipped, sig: btcChkSig, address: BTC_SIGNET_P2WPKH, btcPubkey: flippedPk }), false);
});

// ------------------------------------------------------------------ 13. [HIGH-2] BuyCapTracker 24h Liquidity DoS Prevention

test("13. [HIGH-2] Cancelled unfunded buy-noid takes release cap; checked/funded swaps stay counted", () => {
  const buyCaps = new HV2.BuyCapTracker({
    maxSingleBuyNoidMicro: "5000000",
    maxDailyBuyNoidMicro: "10000000",
  });
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "10000000",
    min_noid_micro: "1000000",
    maker_noid: BOB_NOID_ADDR,
    maker_quote_addr: ETH_BOB_SWAP.address,
  };

  // 4 consecutive unfunded cancelled takes of 5 NOID each (20 NOID total > 10 NOID daily cap) MUST NOT DoS the cap!
  for (let i = 0; i < 4; i++) {
    const takerPub = N.getPublicKey(N.generateSecretKey());
    const swapId = HV2.newSwapId();
    const m = new HV2.HandoverV2({
      maker: true,
      order,
      ourKey: makerPub,
      own: { bobNoid: BOB_NOID_ADDR },
      hcLeadMax: 50,
      minTakePowBits: 16,
      buyCaps,
    });
    m.fact("nothing_funded", true, NOW + i);
    m.start(NOW + i);
    const pow = HV2.computeTakePow(
      {
        order_d: ORDER_D,
        swap: swapId,
        taker: takerPub,
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        side: "buy-noid",
        fill_noid_micro: "5000000",
        quote_units: "5000000",
      },
      16,
    );
    const takeMsg = HV2.serializeMessageV2({
      swap: swapId,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        side: "buy-noid",
        fill_noid_micro: "5000000",
        quote_units: "5000000",
        pow_nonce: pow.pow_nonce,
      },
    });
    const acc = m.receive({ from: takerPub, content: takeMsg, at: NOW + i });
    assert.equal(acc.send[0].type, "accept", `unfunded take #${i + 1} must be accepted`);
    assert.equal(buyCaps.rollingUsed(NOW + i), 5_000_000n);

    // Taker cancels before checked while nothingFunded === true -> cap released!
    const cancelMsg = HV2.serializeMessageV2({ swap: swapId, taker: takerPub, seq: 2, type: "cancel", body: { code: "user" } });
    m.receive({ from: takerPub, content: cancelMsg, at: NOW + i + 1 });
    assert.equal(buyCaps.rollingUsed(NOW + i + 1), 0n, "unfunded cancelled swap must release buyCap");
  }

  // Now run a swap that reaches checked (and then gets cancelled) -> MUST STAY COUNTED!
  const res = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "USDC",
      noid_micro: "10000000",
      quote_units: "10000000",
      min_noid_micro: "1000000",
      maker_noid: BOB_NOID_ADDR,
      maker_quote_addr: ETH_MAKER_ALT.address,
    },
    fillNoidMicro: "5000000",
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
    signFn: (text) => signEthEip191(text, ETH_BOB_SWAP.priv),
    buyCaps,
  });
  res.bobReady(); // Maker=Bob signs & emits checked -> checkedReached === true!
  assert.equal(res.maker.snapshot().checkedReached, true);
  res.maker.cancel("user", res.now() + 1);
  assert.equal(buyCaps.rollingUsed(res.now() + 1), 5_000_000n, "checked swap must retain buyCap reservation");
});

// ------------------------------------------------------------------ 14. [HIGH-3] T13 Ghost Cooldown on Cancel/Refused/Premature Done/Bad Bundle

test("14. [HIGH-3] cancel, refused, premature done (rejected + revoke_unstarted_spends), and tampered bundle all trigger TakerGuard cooldown", () => {
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const orderSell = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "5000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: SOL_ALICE_PAYOUT.address,
  };

  const guard = new HV2.TakerGuard();
  const takerPub = N.getPublicKey(N.generateSecretKey());

  const startAcceptedSell = (at) => {
    const swap = HV2.newSwapId();
    const m = new HV2.HandoverV2({
      maker: true,
      order: orderSell,
      ourKey: makerPub,
      own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
      pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
      minTakePowBits: 16,
      takerGuard: guard,
    });
    m.fact("nothing_funded", true, at);
    m.start(at);
    const pow = HV2.computeTakePow(
      {
        order_d: ORDER_D,
        swap,
        taker: takerPub,
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        side: "sell-noid",
        fill_noid_micro: "10000000",
        quote_units: "5000000",
      },
      16,
    );
    const take = HV2.serializeMessageV2({
      swap,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        side: "sell-noid",
        fill_noid_micro: "10000000",
        quote_units: "5000000",
        pow_nonce: pow.pow_nonce,
      },
    });
    assert.equal(m.receive({ from: takerPub, content: take, at }).send[0].type, "accept");
    return { m, swap };
  };

  // Case 1: Taker sends `cancel` before checked -> ghost #1 (15m)
  let t = NOW;
  const s1 = startAcceptedSell(t);
  s1.m.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({ swap: s1.swap, taker: takerPub, seq: 2, type: "cancel", body: { code: "user" } }),
    at: t + 2,
  });
  assert.equal(guard.status(takerPub, t + 2).ghostCount, 1);
  assert.equal(guard.status(takerPub, t + 2).cooldownUntil, t + 2 + 900);

  // Case 2: Taker sends premature `done` in `await_addresses` -> rejected (NOT finished!), triggers revoke_unstarted_spends & ghost #2 (2h)!
  t = guard.status(takerPub, t + 2).cooldownUntil;
  const s2 = startAcceptedSell(t);
  const doneOut = s2.m.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({ swap: s2.swap, taker: takerPub, seq: 2, type: "done", body: { phase: "aborted" } }),
    at: t + 2,
  });
  assert.equal(s2.m.snapshot().finished, false, "premature done must NOT mark session finished");
  assert.equal(s2.m.phase, "stopped");
  assert.ok(doneOut.actions.some((a) => a.action === "revoke_unstarted_spends"), "premature done must still revoke unstarted spends");
  assert.equal(guard.status(takerPub, t + 2).ghostCount, 2);
  assert.equal(guard.status(takerPub, t + 2).cooldownUntil, t + 2 + 7200);

  // Case 3: Taker sends `refused` after receiving bundle -> ghost #3 (24h)!
  t = guard.status(takerPub, t + 2).cooldownUntil;
  const s3 = startAcceptedSell(t);
  const addrTxt = HV2.signingTextV2("addresses", {
    order_d: ORDER_D,
    swap: s3.swap,
    maker: makerPub,
    taker: takerPub,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    target: SOL_PROGRAM_DEVNET,
    fill_noid_micro: "10000000",
    locked_quote_units: "5000000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: SOL_BOB_SWAP.address,
  });
  s3.m.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({
      swap: s3.swap,
      taker: takerPub,
      seq: 2,
      type: "bob_addresses",
      body: { bob_noid: BOB_NOID_ADDR, bob_counter_addr: SOL_BOB_SWAP.address, sig: signSolEd25519(addrTxt, SOL_BOB_SWAP.privKey) },
    }),
    at: t + 2,
  });
  s3.m.helperResult("wallet_setup_alice", { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address }, t + 3);
  const b3 = buildBundleFor(orderSell, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "5000000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: SOL_BOB_SWAP.address,
    pinnedProgram: SOL_PROGRAM_DEVNET,
  });
  s3.m.helperResult("prepare_alice", { bundle_text: b3.text, digest: b3.digest }, t + 4);
  s3.m.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({ swap: s3.swap, taker: takerPub, seq: 3, type: "refused", body: { code: "terms", exit: null } }),
    at: t + 5,
  });
  assert.equal(guard.status(takerPub, t + 5).ghostCount, 3);
  assert.equal(guard.status(takerPub, t + 5).cooldownUntil, t + 5 + 86400);

  // Case 4: Maker=Bob (buy-noid) refuses Taker-Alice's tampered bundle -> records ghost on Taker-Alice!
  const buyGuard = new HV2.TakerGuard();
  const buyTaker = N.getPublicKey(N.generateSecretKey());
  const buyOrder = { ...orderSell, side: "buy-noid", maker_noid: BOB_NOID_ADDR, maker_quote_addr: SOL_BOB_SWAP.address };
  const mb = new HV2.HandoverV2({
    maker: true,
    order: buyOrder,
    ourKey: makerPub,
    own: { bobNoid: BOB_NOID_ADDR },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    hcLeadMax: 50,
    minTakePowBits: 16,
    takerGuard: buyGuard,
  });
  mb.fact("nothing_funded", true, NOW);
  mb.start(NOW);
  const buySwap = HV2.newSwapId();
  const buyPow = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: buySwap,
      taker: buyTaker,
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      side: "buy-noid",
      fill_noid_micro: "10000000",
      quote_units: "5000000",
    },
    16,
  );
  mb.receive({
    from: buyTaker,
    content: HV2.serializeMessageV2({
      swap: buySwap,
      taker: buyTaker,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        side: "buy-noid",
        fill_noid_micro: "10000000",
        quote_units: "5000000",
        pow_nonce: buyPow.pow_nonce,
      },
    }),
    at: NOW,
  });
  const wOut = mb.helperResult("wallet_setup_bob", { bob_counter_addr: SOL_BOB_SWAP.address }, NOW + 1);
  const signAct = wOut.actions.find((a) => a.action === "sign_message");
  mb.helperResult("sign_message", { purpose: "addresses", signature: signSolEd25519(signAct.args.text, SOL_BOB_SWAP.privKey) }, NOW + 2);
  const badBundle = JSON.stringify({ h_create: 1010, bob_noid: BOB_NOID_ADDR, amount_micronoid: 999 });
  mb.receive({
    from: buyTaker,
    content: HV2.serializeMessageV2({ swap: buySwap, taker: buyTaker, seq: 2, type: "bundle", body: { bundle: badBundle, digest: sha256Hex(badBundle) } }),
    at: NOW + 3,
  });
  assert.equal(buyGuard.status(buyTaker, NOW + 3).ghostCount, 1);
});

// ------------------------------------------------------------------ 15. [HIGH-4] Canonical swap-cli Bundles & Fail-Closed Missing Fields

test("15. [HIGH-4] Canonical swap-cli bundle validation (ETH, ERC-20 amount_wei, SOL flat, BTC flat) & fail-closed omitted fields", () => {
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());

  function driveBobToAddressesSent({ order, bobWallet, signFn, pinnedPrograms }) {
    const swap = HV2.newSwapId();
    const bob = new HV2.HandoverV2({
      maker: false,
      order: { ...order, pubkey: makerPub },
      ourKey: takerPub,
      own: { bobNoid: BOB_NOID_ADDR },
      pinnedPrograms,
      hcLeadMax: 50,
      minTakePowBits: 16,
      swapId: swap,
    });
    bob.fact("nothing_funded", true, NOW);
    bob.start(NOW);
    bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({
        swap,
        taker: takerPub,
        seq: 1,
        type: "accept",
        body: {
          locked_quote_units: String(order.quote_units),
          valid_until_ts: NOW + 120,
          maker_noid: order.maker_noid,
          maker_counter_addr: order.maker_quote_addr,
        },
      }),
      at: NOW + 1,
    });
    const wOut = bob.helperResult("wallet_setup_bob", bobWallet, NOW + 2);
    const signAct = wOut.actions.find((a) => a.action === "sign_message");
    bob.helperResult("sign_message", { purpose: "addresses", signature: signFn(signAct.args.text) }, NOW + 3);
    assert.equal(bob.phase, "addresses_sent");
    return { bob, swap };
  }

  function sendBundle(bob, swap, bundleObj) {
    const text = JSON.stringify(bundleObj);
    return bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({ swap, taker: takerPub, seq: 2, type: "bundle", body: { bundle: text, digest: sha256Hex(text) } }),
      at: NOW + 4,
    });
  }

  // 15a. ERC-20 USDT bundle: omitting ANY required field or mismatching `eth.amount_wei` fails closed!
  const usdtOrder = {
    d: ORDER_D,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
    noid_micro: "10000000",
    quote_units: "2500000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: ETH_ALICE_PAYOUT,
  };
  const validUsdtBundle = buildBundleFor(usdtOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "2500000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: ETH_BOB_SWAP.address,
    pinnedContract: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedErc20Contract,
    tokenAddress: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress,
  }).obj;

  const usdtMutations = [
    ["omitted amount_micronoid", (o) => delete o.params.amount_micronoid],
    ["omitted eth.contract", (o) => delete o.params.eth.contract],
    ["omitted eth.amount_wei", (o) => delete o.params.eth.amount_wei],
    ["mismatched eth.amount_wei", (o) => { o.params.eth.amount_wei = "2500001"; }],
    ["omitted eth.asset", (o) => delete o.params.eth.asset],
    ["wrong eth.asset", (o) => { o.params.eth.asset = "usdc"; }],
    ["omitted eth.token", (o) => delete o.params.eth.token],
    ["wrong eth.token", (o) => { o.params.eth.token = ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDC.tokenAddress; }],
  ];
  for (const [label, mutate] of usdtMutations) {
    const clone = JSON.parse(JSON.stringify(validUsdtBundle));
    mutate(clone);
    const { bob, swap } = driveBobToAddressesSent({
      order: usdtOrder,
      bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
      signFn: (txt) => signEthEip191(txt, ETH_BOB_SWAP.priv),
    });
    const out = sendBundle(bob, swap, clone);
    assert.equal(out.send[0].type, "refused", `USDT must refuse ${label}`);
    assert.equal(bob.phase, "stopped");
  }

  // 15b. Native ETH bundle must refuse if `eth.token` is smuggled in
  const nativeEthOrder = { ...usdtOrder, asset: "ETH", quote_units: "1000000000000000" };
  const badNativeEth = buildBundleFor(nativeEthOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "1000000000000000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: ETH_BOB_SWAP.address,
    pinnedContract: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedContract,
  }).obj;
  badNativeEth.params.eth.token = ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress;
  {
    const { bob, swap } = driveBobToAddressesSent({
      order: nativeEthOrder,
      bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
      signFn: (txt) => signEthEip191(txt, ETH_BOB_SWAP.priv),
    });
    const out = sendBundle(bob, swap, badNativeEth);
    assert.equal(JSON.parse(out.send[0].content).body.code, "terms");
  }

  // 15c. Solana flat SolSwapPublic: omitting program_id / amount_units / asset / mint / amount_micronoid fails closed!
  const solOrder = {
    d: ORDER_D,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "2500000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: SOL_ALICE_PAYOUT.address,
  };
  const validSolBundle = buildBundleFor(solOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "2500000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: SOL_BOB_SWAP.address,
    pinnedProgram: SOL_PROGRAM_DEVNET,
    mint: ob.CHAIN_SPECS.sol.networks.devnet.assets.USDC.mint,
  }).obj;

  for (const [label, mutate] of [
    ["omitted amount_micronoid", (o) => delete o.amount_micronoid],
    ["omitted sol.program_id", (o) => delete o.sol.program_id],
    ["omitted sol.amount_units", (o) => delete o.sol.amount_units],
    ["omitted sol.asset", (o) => delete o.sol.asset],
    ["omitted sol.mint", (o) => delete o.sol.mint],
    ["wrong sol.mint", (o) => { o.sol.mint = solInv.NATIVE_SOL_MINT_B58; }],
  ]) {
    const clone = JSON.parse(JSON.stringify(validSolBundle));
    mutate(clone);
    const { bob, swap } = driveBobToAddressesSent({
      order: solOrder,
      bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
      signFn: (txt) => signSolEd25519(txt, SOL_BOB_SWAP.privKey),
      pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    });
    const out = sendBundle(bob, swap, clone);
    assert.equal(out.send[0].type, "refused", `SOL must refuse ${label}`);
  }

  // 15d. Bitcoin flat BtcSwapPublic: omitting sats / network / bob_btc_pubkey / amount_micronoid fails closed!
  const btcOrder = {
    d: ORDER_D,
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: BTC_ALICE_PAYOUT.compressedPubkey,
  };
  const validBtcBundle = buildBundleFor(btcOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "100000",
    bobNoid: BOB_NOID_ADDR,
    bobBtcPubkey: BTC_BOB_SWAP.compressedPubkey,
  }).obj;

  for (const [label, mutate] of [
    ["omitted sats", (o) => delete o.sats],
    ["wrong sats", (o) => { o.sats = 99999; }],
    ["omitted network", (o) => delete o.network],
    ["wrong network", (o) => { o.network = "regtest"; }],
    ["omitted bob_btc_pubkey", (o) => delete o.bob_btc_pubkey],
    ["omitted amount_micronoid", (o) => delete o.amount_micronoid],
  ]) {
    const clone = JSON.parse(JSON.stringify(validBtcBundle));
    mutate(clone);
    const { bob, swap } = driveBobToAddressesSent({
      order: btcOrder,
      bobWallet: { bob_counter_addr: BTC_SIGNET_P2WPKH, bob_btc_pubkey: BTC_BOB_SWAP.compressedPubkey },
      signFn: (txt) => signBtcBip340(txt, BTC_BOB_SWAP.priv),
    });
    const out = sendBundle(bob, swap, clone);
    assert.equal(out.send[0].type, "refused", `BTC must refuse ${label}`);
  }
});

// ------------------------------------------------------------------ 16. [MEDIUM-1 & MEDIUM-2] TakerGuard Cap/Prune, Local Timeout Attribution & Zero-PoW Flood

test("16. [MEDIUM-1 & MEDIUM-2] TakerGuard maxTakers/prune, local-helper timeout innocence & zero-PoW/foreign flood silent drop", () => {
  // 16a. [MEDIUM-1] TakerGuard maxTakers + prune(at) preserves active inFlight & active cooldowns
  const tg = new HV2.TakerGuard({ maxTakers: 3 });
  const p1 = N.getPublicKey(N.generateSecretKey());
  const p2 = N.getPublicKey(N.generateSecretKey());
  const p3 = N.getPublicKey(N.generateSecretKey());
  const p4 = N.getPublicKey(N.generateSecretKey());

  // p1: active inFlight; p2: active cooldown; p3: completed & expired idle
  assert.equal(tg.beginSwap(p1, HV2.newSwapId(), NOW).ok, true);
  tg.recordGhost(p2, HV2.newSwapId(), NOW); // cooldown until NOW + 900
  const s3 = HV2.newSwapId();
  assert.equal(tg.beginSwap(p3, s3, NOW).ok, true);
  tg.completeSwap(p3, s3); // idle, cooldownUntil=0

  // Adding p4 evicts idle p3 while preserving p1 & p2!
  assert.equal(tg.canAccept(p4, NOW + 10).ok, true);
  assert.equal(tg.beginSwap(p4, HV2.newSwapId(), NOW + 10).ok, true);
  assert.equal(tg.size, 3);
  assert.equal(tg.status(p1, NOW + 10).inFlightCount, 1);
  assert.equal(tg.status(p2, NOW + 10).coolingDown, true);
  assert.equal(tg.status(p3, NOW + 10).inFlightCount, 0);

  // [H-5] p2 is a non-inFlight cooldown entry, so honest new taker p5 MUST evict p2 (never Sybil-locked out)!
  const p5 = N.getPublicKey(N.generateSecretKey());
  assert.equal(tg.canAccept(p5, NOW + 20).ok, true);
  assert.equal(tg.beginSwap(p5, HV2.newSwapId(), NOW + 20).ok, true);
  assert.equal(tg.size, 3);
  assert.equal(tg.status(p1, NOW + 20).inFlightCount, 1);
  assert.equal(tg.status(p4, NOW + 20).inFlightCount, 1);
  assert.equal(tg.status(p5, NOW + 20).inFlightCount, 1);

  // ONLY when ALL 3 slots (p1, p4, p5) have active inFlight > 0 does p6 return GUARD_FULL!
  const p6 = N.getPublicKey(N.generateSecretKey());
  const full = tg.canAccept(p6, NOW + 25);
  assert.equal(full.ok, false);
  assert.equal(full.code, "GUARD_FULL");

  // Completing p5 + explicit prune(NOW + 1000) evicts p5 while preserving p1 & p4 (inFlight)!
  tg.completeSwap(p5, tg.status(p5, NOW + 25).inFlight[0]);
  assert.equal(tg.prune(NOW + 1000), 1);
  assert.equal(tg.size, 2);

  // 16b. [MEDIUM-1] Timeout during Maker's OWN local helper phase (`alice_setup`) does NOT ghost-penalize innocent Taker!
  const localGuard = new HV2.TakerGuard();
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());
  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "5000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: SOL_ALICE_PAYOUT.address,
  };
  const mLocal = new HV2.HandoverV2({
    maker: true,
    order,
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    minTakePowBits: 16,
    acceptValidS: 60,
    takerGuard: localGuard,
  });
  mLocal.fact("nothing_funded", true, NOW);
  mLocal.start(NOW);
  const swapLocal = HV2.newSwapId();
  const powLocal = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: swapLocal,
      taker: takerPub,
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "5000000",
    },
    16,
  );
  mLocal.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({
      swap: swapLocal,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: { order_d: ORDER_D, chain: "sol", network: "devnet", asset: "SOL", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "5000000", pow_nonce: powLocal.pow_nonce },
    }),
    at: NOW,
  });
  const addrTxt = HV2.signingTextV2("addresses", {
    order_d: ORDER_D,
    swap: swapLocal,
    maker: makerPub,
    taker: takerPub,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    target: SOL_PROGRAM_DEVNET,
    fill_noid_micro: "10000000",
    locked_quote_units: "5000000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: SOL_BOB_SWAP.address,
  });
  mLocal.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({
      swap: swapLocal,
      taker: takerPub,
      seq: 2,
      type: "bob_addresses",
      body: { bob_noid: BOB_NOID_ADDR, bob_counter_addr: SOL_BOB_SWAP.address, sig: signSolEd25519(addrTxt, SOL_BOB_SWAP.privKey) },
    }),
    at: NOW + 5,
  });
  assert.equal(mLocal.phase, "alice_setup"); // Maker's OWN local helper phase!
  mLocal.tick(NOW + 61); // Commitment window expires while Maker's own wallet_setup stalled
  assert.equal(mLocal.phase, "stopped");
  assert.equal(localGuard.status(takerPub, NOW + 61).ghostCount, 0, "local helper timeout must NOT penalize innocent taker");
  assert.equal(localGuard.status(takerPub, NOW + 61).inFlightCount, 0);

  // 16c. [MEDIUM-2] 100 zero-PoW / wrong-order_d takes are silently dropped without emitting declines or consuming MAX_DECLINES!
  const mFlood = new HV2.HandoverV2({
    maker: true,
    order,
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    minTakePowBits: 16,
  });
  mFlood.start(NOW);
  for (let i = 0; i < 60; i++) {
    const attacker = N.getPublicKey(N.generateSecretKey());
    const badPow = HV2.serializeMessageV2({
      swap: HV2.newSwapId(),
      taker: attacker,
      seq: 1,
      type: "take",
      body: { order_d: ORDER_D, chain: "sol", network: "devnet", asset: "SOL", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "5000000", pow_nonce: "zero" },
    });
    const out1 = mFlood.receive({ from: attacker, content: badPow, at: NOW });
    assert.equal(out1.send.length, 0, "zero-PoW take must be silently dropped");

    const foreignD = HV2.serializeMessageV2({
      swap: HV2.newSwapId(),
      taker: attacker,
      seq: 1,
      type: "take",
      body: { order_d: "ff".repeat(16), chain: "sol", network: "devnet", asset: "SOL", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "5000000", pow_nonce: "zero" },
    });
    const out2 = mFlood.receive({ from: attacker, content: foreignD, at: NOW });
    assert.equal(out2.send.length, 0, "foreign order_d take must be silently dropped");
  }
  assert.equal(mFlood.snapshot().declined.length, 0, "MAX_DECLINES must remain untouched after zero-PoW flood");

  // Legitimate taker with real PoW still gets accepted, and a second real-PoW taker still gets polite `busy` decline!
  const leg1 = N.getPublicKey(N.generateSecretKey());
  const sw1 = HV2.newSwapId();
  const pw1 = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: sw1,
      taker: leg1,
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "5000000",
    },
    16,
  );
  const accOut = mFlood.receive({
    from: leg1,
    content: HV2.serializeMessageV2({
      swap: sw1,
      taker: leg1,
      seq: 1,
      type: "take",
      body: { order_d: ORDER_D, chain: "sol", network: "devnet", asset: "SOL", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "5000000", pow_nonce: pw1.pow_nonce },
    }),
    at: NOW,
  });
  assert.equal(accOut.send[0].type, "accept");

  // Zero-PoW take AFTER peerKey is set is ALSO silently dropped (no `busy` amplification!)
  const spm = N.getPublicKey(N.generateSecretKey());
  const spmOut = mFlood.receive({
    from: spm,
    content: HV2.serializeMessageV2({
      swap: HV2.newSwapId(),
      taker: spm,
      seq: 1,
      type: "take",
      body: { order_d: ORDER_D, chain: "sol", network: "devnet", asset: "SOL", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "5000000", pow_nonce: "nope" },
    }),
    at: NOW + 1,
  });
  assert.equal(spmOut.send.length, 0);

  // Legitimate PoW second taker receives `busy`
  const leg2 = N.getPublicKey(N.generateSecretKey());
  const sw2 = HV2.newSwapId();
  const pw2 = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: sw2,
      taker: leg2,
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "5000000",
    },
    16,
  );
  const busyOut = mFlood.receive({
    from: leg2,
    content: HV2.serializeMessageV2({
      swap: sw2,
      taker: leg2,
      seq: 1,
      type: "take",
      body: { order_d: ORDER_D, chain: "sol", network: "devnet", asset: "SOL", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "5000000", pow_nonce: pw2.pow_nonce },
    }),
    at: NOW + 1,
  });
  assert.equal(busyOut.send[0].type, "decline");
  assert.equal(JSON.parse(busyOut.send[0].content).body.reason, "busy");
});

// ------------------------------------------------------------------ 17. [LOW-1] BuyCapTracker & State Machine Hardening

test("17. [LOW-1] BuyCapTracker idempotency, non-destructive rollingUsed, restore dedup/u128, validateProductionGate conflicts & BTC pubkey collision", () => {
  // 17a. [C-6] Duplicate swapId fails closed by default; explicit allowIdempotent: true requires exact amount match
  const caps = new HV2.BuyCapTracker({ maxSingleBuyNoidMicro: "5000000", maxDailyBuyNoidMicro: "5000000" });
  const sw = HV2.newSwapId();
  assert.equal(caps.hasSwapId(sw), false);
  assert.equal(caps.record(sw, "5000000", NOW).ok, true);
  assert.equal(caps.hasSwapId(sw), true);
  // Implicit duplicate swapId MUST fail closed (even with same amount)!
  const dupSame = caps.record(sw, "5000000", NOW + 1);
  assert.equal(dupSame.ok, false);
  assert.equal(dupSame.reason, "cap_exceeded");
  assert.equal(dupSame.code, "DUPLICATE_SWAP_ID");
  // Duplicate swapId with different amount MUST fail closed EVEN with allowIdempotent: true!
  const dupDiff = caps.record(sw, "1000000", NOW + 1, { allowIdempotent: true });
  assert.equal(dupDiff.ok, false);
  assert.equal(dupDiff.reason, "cap_exceeded");
  assert.equal(dupDiff.code, "DUPLICATE_SWAP_ID");
  // Explicit allowIdempotent: true with exact same amount succeeds idempotently even at 100% cap.
  const idem = caps.record(sw, "5000000", NOW + 1, { allowIdempotent: true });
  assert.equal(idem.ok, true);
  assert.equal(idem.idempotent, true);
  assert.equal(caps.rollingUsed(NOW + 1), 5_000_000n);
  // Probing rollingUsed at a far-future timestamp MUST NOT wipe history!
  assert.equal(caps.rollingUsed(NOW + 1_000_000), 0n);
  assert.equal(caps.rollingUsed(NOW + 10), 5_000_000n);

  // Restore deduplicates swapId, accepts >u64 u128 strings, rejects negative at
  const bigCap = new HV2.BuyCapTracker({
    maxSingleBuyNoidMicro: "100000000000000000000",
    maxDailyBuyNoidMicro: "200000000000000000000",
    state: {
      entries: [
        { swapId: sw, noidMicro: "100000000000000000000", at: NOW },
        { swapId: sw, noidMicro: "100000000000000000000", at: NOW }, // dup
        { swapId: HV2.newSwapId(), noidMicro: "5000", at: -5 }, // negative at
      ],
    },
  });
  assert.equal(bigCap.entries.length, 1);
  assert.equal(bigCap.rollingUsed(NOW), 100_000_000_000_000_000_000n);

  // 17b. validateProductionGate rejects non-object cfg and conflicting order/cfg pins
  assert.equal(HV2.validateProductionGate({ chain: "eth", network: "sepolia", asset: "ETH" }, null).code, "INVALID_CONFIG");
  assert.equal(
    HV2.validateProductionGate(
      { chain: "eth", network: "sepolia", asset: "ETH", contract: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedContract },
      { contract: "0x1111111111111111111111111111111111111111" },
    ).code,
    "CONTRACT_MISMATCH",
  );
  assert.equal(
    HV2.validateProductionGate(
      { chain: "eth", network: "sepolia", asset: "USDT", token: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress },
      { token: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDC.tokenAddress },
    ).code,
    "TOKEN_MISMATCH",
  );

  // 17c. checkPartialFill rejects invalid order/side cleanly
  assert.equal(HV2.checkPartialFill(null, "10000", "10000").code, "INVALID_ORDER");
  assert.equal(HV2.checkPartialFill({ side: "bad" }, "10000", "10000").code, "INVALID_ORDER");

  // 17d. BTC bob_btc_pubkey colliding with Alice's own payout compressed pubkey (when bob_counter_addr is Bech32) is refused!
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());
  const btcOrder = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: BTC_ALICE_PAYOUT.compressedPubkey,
  };
  const aliceM = new HV2.HandoverV2({
    maker: true,
    order: btcOrder,
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: BTC_ALICE_PAYOUT.compressedPubkey },
    minTakePowBits: 16,
  });
  aliceM.fact("nothing_funded", true, NOW);
  aliceM.start(NOW);
  const swBtc = HV2.newSwapId();
  const pwBtc = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: swBtc,
      taker: takerPub,
      chain: "btc",
      network: "signet",
      asset: "BTC",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "100000",
    },
    16,
  );
  aliceM.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({
      swap: swBtc,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: { order_d: ORDER_D, chain: "btc", network: "signet", asset: "BTC", side: "sell-noid", fill_noid_micro: "10000000", quote_units: "100000", pow_nonce: pwBtc.pow_nonce },
    }),
    at: NOW,
  });
  const colText = HV2.signingTextV2("addresses", {
    order_d: ORDER_D,
    swap: swBtc,
    maker: makerPub,
    taker: takerPub,
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    target: HV2.BTC_SIGNING_TARGET,
    fill_noid_micro: "10000000",
    locked_quote_units: "100000",
    bob_noid: BOB_NOID_ADDR,
    bob_counter_addr: BTC_SIGNET_P2WPKH,
    bob_btc_pubkey: BTC_ALICE_PAYOUT.compressedPubkey, // collides with Alice's payout pubkey!
  });
  const colOut = aliceM.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({
      swap: swBtc,
      taker: takerPub,
      seq: 2,
      type: "bob_addresses",
      body: {
        bob_noid: BOB_NOID_ADDR,
        bob_counter_addr: BTC_SIGNET_P2WPKH,
        bob_btc_pubkey: BTC_ALICE_PAYOUT.compressedPubkey,
        sig: signBtcBip340(colText, BTC_ALICE_PAYOUT.priv),
      },
    }),
    at: NOW + 1,
  });
  assert.ok(colOut.stopped);
  assert.match(colOut.stopped.reason, /collides|equals Alice's payout/i);
});

// ------------------------------------------------------------------ 18. [C-6] T21 Daily Buy-Cap Bypass via swapId Reuse

test("18. [C-6] BuyCapTracker rejects duplicate swapId without allowIdempotent; HandoverV2.onTake rejects reused swapId before accepting", () => {
  const buyCaps = new HV2.BuyCapTracker({
    maxSingleBuyNoidMicro: "5000000",
    maxDailyBuyNoidMicro: "6000000",
  });
  const guard = new HV2.TakerGuard();
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const attackerPub = N.getPublicKey(N.generateSecretKey());
  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "10000000",
    min_noid_micro: "10000",
    maker_noid: BOB_NOID_ADDR,
    maker_quote_addr: ETH_BOB_SWAP.address,
  };

  const reusedSwap = HV2.newSwapId();
  const mkMaker = () =>
    new HV2.HandoverV2({
      maker: true,
      order,
      ourKey: makerPub,
      own: { bobNoid: BOB_NOID_ADDR },
      hcLeadMax: 50,
      minTakePowBits: 16,
      buyCaps,
      takerGuard: guard,
    });

  // Step 1: Attacker takes tiny 0.01 NOID fill with swapId = reusedSwap.
  const m1 = mkMaker();
  m1.start(NOW);
  const powSmall = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: reusedSwap,
      taker: attackerPub,
      chain: "eth",
      network: "sepolia",
      asset: "USDC",
      side: "buy-noid",
      fill_noid_micro: "10000",
      quote_units: "10000",
    },
    16,
  );
  const acc1 = m1.receive({
    from: attackerPub,
    content: HV2.serializeMessageV2({
      swap: reusedSwap,
      taker: attackerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        side: "buy-noid",
        fill_noid_micro: "10000",
        quote_units: "10000",
        pow_nonce: powSmall.pow_nonce,
      },
    }),
    at: NOW,
  });
  assert.equal(acc1.send[0].type, "accept");
  assert.equal(buyCaps.hasSwapId(reusedSwap), true);
  assert.equal(buyCaps.rollingUsed(NOW), 10_000n);
  // Complete guard slot so attacker can try another take (simulating completed/checked swap #1).
  guard.completeSwap(attackerPub, reusedSwap);

  // Step 2: Attacker attempts to reuse `reusedSwap` at `maxSingle` (5 NOID) on a fresh HandoverV2 sharing `buyCaps`!
  const m2 = mkMaker();
  m2.start(NOW + 10);
  const powBig = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: reusedSwap,
      taker: attackerPub,
      chain: "eth",
      network: "sepolia",
      asset: "USDC",
      side: "buy-noid",
      fill_noid_micro: "5000000",
      quote_units: "5000000",
    },
    16,
  );
  const dec = m2.receive({
    from: attackerPub,
    content: HV2.serializeMessageV2({
      swap: reusedSwap,
      taker: attackerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "eth",
        network: "sepolia",
        asset: "USDC",
        side: "buy-noid",
        fill_noid_micro: "5000000",
        quote_units: "5000000",
        pow_nonce: powBig.pow_nonce,
      },
    }),
    at: NOW + 10,
  });
  assert.equal(dec.send[0].type, "decline");
  assert.equal(JSON.parse(dec.send[0].content).body.reason, "cap_exceeded");
  assert.equal(m2.phase, "open");
  assert.equal(buyCaps.rollingUsed(NOW + 10), 10_000n);
  assert.equal(guard.status(attackerPub, NOW + 10).inFlightCount, 0, "rejected duplicate swapId must not consume TakerGuard slot");

  // Direct BuyCapTracker.record() duplicate checks (same & different amount)
  assert.deepEqual(buyCaps.record(reusedSwap, "10000", NOW + 11), {
    ok: false,
    reason: "cap_exceeded",
    code: "DUPLICATE_SWAP_ID",
  });
  assert.deepEqual(buyCaps.record(reusedSwap, "5000000", NOW + 11, { allowIdempotent: true }), {
    ok: false,
    reason: "cap_exceeded",
    code: "DUPLICATE_SWAP_ID",
  });
  const okIdem = buyCaps.record(reusedSwap, "10000", NOW + 11, { allowIdempotent: true });
  assert.equal(okIdem.ok, true);
  assert.equal(okIdem.idempotent, true);

  // Release removes swapId from hasSwapId
  buyCaps.release(reusedSwap);
  assert.equal(buyCaps.hasSwapId(reusedSwap), false);
});

// ------------------------------------------------------------------ 19. [C-1] Built-in Canonical EIP-191 defaultEthVerify

test("19. [C-1] Built-in defaultEthVerify cross-checked against eth/scripts/live.js EIP-191 vectors, malleability/bad-v rejected, and default in HandoverV2", () => {
  // Real EIP-191 vectors generated by `eth/scripts/live.js sign-message` (ethers.js v6):
  const vectors = [
    {
      label: "v=27 ASCII",
      message: `no1d-swap-v2 addresses\n${ORDER_D}\n${"11".repeat(32)}`,
      address: "0xfcCbF1e0127028bC84c0C1937ed782c280C61e93",
      signature:
        "0xdec35a7683882196191723f315161361d7be6c84fda8f01e21530963c145b9af624adacf3585bac74fe7abc35c7cbe8e095d96d0e394c68cb9c241b6eecb17c41b",
    },
    {
      label: "v=28 ASCII",
      message: "no1d-swap-v2 checked\nvector-6\nascii",
      address: "0x284590073a04Fd1e84FD3294e5fcB5031085d8b7",
      signature:
        "0xd38a487fe6882b66c3813d4e90430504b6898755fab1517d09e7d3d06ef0fa546863106fccaa568b8f029355a95c2fadebdd897de6921566081285e29ce3706c1c",
    },
    {
      label: "v=27 multi-byte UTF-8 (byte length != UTF-16 length)",
      message: "no1d-swap-v2 checked\nvector-5\ncafé-Ω",
      address: "0x284590073a04Fd1e84FD3294e5fcB5031085d8b7",
      signature:
        "0x9805c0b5247af02e1c1433f233310f1f8ad7848f6070546fecad5f917ec193e16ecc2aa16c15521345e61c007c55473b1e77aa01d8a0e142b09d843e1cc206d21b",
    },
  ];

  for (const vec of vectors) {
    // Both object-arg form and positional-arg form succeed
    assert.equal(HV2.defaultEthVerify(vec), true, `object form must accept ${vec.label}`);
    assert.equal(HV2.defaultEthVerify(vec.message, vec.signature, vec.address), true, `positional form must accept ${vec.label}`);
    assert.equal(HV2.defaultEthVerify(vec.message, vec.signature, vec.address.toLowerCase()), true, `lowercase address must accept ${vec.label}`);
  }

  const v0 = vectors[0];
  // Negative 1: High-S malleability (s' = n - s, flipped v 27 <-> 28) MUST be rejected!
  const rHex = v0.signature.slice(2, 66);
  const sBig = BigInt("0x" + v0.signature.slice(66, 130));
  const highSHex = (SECP_N - sBig).toString(16).padStart(64, "0");
  const flippedVHex = (parseInt(v0.signature.slice(130), 16) === 27 ? 28 : 27).toString(16);
  const malleableSig = "0x" + rHex + highSHex + flippedVHex;
  assert.equal(HV2.defaultEthVerify({ message: v0.message, signature: malleableSig, address: v0.address }), false, "high-S malleable sig must fail");

  // Negative 2: Non-canonical v (0x00, 0x01, 0x1a, 0x1d) MUST be rejected
  for (const badV of ["00", "01", "1a", "1d", "ff"]) {
    assert.equal(
      HV2.defaultEthVerify({ message: v0.message, signature: v0.signature.slice(0, 130) + badV, address: v0.address }),
      false,
      `bad v=0x${badV} must fail`,
    );
  }

  // Negative 3: Flipped bit in r or s, wrong address, mutated message, zero address, bad EIP-55 checksum
  const flippedR = "0x" + (v0.signature[2] === "d" ? "c" : "d") + v0.signature.slice(3);
  assert.equal(HV2.defaultEthVerify({ message: v0.message, signature: flippedR, address: v0.address }), false);
  assert.equal(HV2.defaultEthVerify({ message: v0.message + "!", signature: v0.signature, address: v0.address }), false);
  assert.equal(HV2.defaultEthVerify({ message: v0.message, signature: v0.signature, address: ETH_ALICE_SWAP.address }), false);
  assert.equal(HV2.defaultEthVerify({ message: v0.message, signature: v0.signature, address: "0x" + "00".repeat(20) }), false);
  assert.equal(HV2.defaultEthVerify({ message: v0.message, signature: v0.signature, address: "0xFCCBF1e0127028bC84c0C1937ed782c280C61e93" }), false);
  assert.equal(HV2.defaultEthVerify({ message: v0.message, signature: "0x" + "00".repeat(64) + "1b", address: v0.address }), false);

  // HandoverV2 defaults to built-in defaultEthVerify when cfg.ethVerify is omitted (and fails closed on non-function)
  const makerSk = N.generateSecretKey();
  const makerPub = N.getPublicKey(makerSk);
  const takerSk = N.generateSecretKey();
  const takerPub = N.getPublicKey(takerSk);
  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
    noid_micro: "10000000",
    quote_units: "2500000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: ETH_ALICE_PAYOUT,
  };

  assert.throws(
    () =>
      new HV2.HandoverV2({
        maker: true,
        order,
        ourKey: makerPub,
        own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
        ethVerify: "not-a-function",
      }),
    /ethVerify must be a function/i,
  );
  assert.throws(
    () =>
      new HV2.HandoverV2({
        maker: true,
        order,
        ourKey: makerPub,
        own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
        ethVerify: {},
      }),
    /ethVerify must be a function/i,
  );

  // Full ETH handover with cfg.ethVerify COMPLETELY OMITTED succeeds using built-in defaultEthVerify!
  const maker = new HV2.HandoverV2({
    maker: true,
    order,
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    minTakePowBits: 16,
  });
  const taker = new HV2.HandoverV2({
    maker: false,
    order,
    ourKey: takerPub,
    own: { bobNoid: BOB_NOID_ADDR },
    hcLeadMax: 50,
    minTakePowBits: 16,
  });
  maker.fact("nothing_funded", true, NOW);
  taker.fact("nothing_funded", true, NOW);
  maker.start(NOW);
  const takeOut = taker.start(NOW);
  const accOut = maker.receive({ from: takerPub, content: takeOut.send[0].content, at: NOW + 1 });
  const tAcc = taker.receive({ from: makerPub, content: accOut.send[0].content, at: NOW + 2 });
  assert.ok(tAcc.actions.some((a) => a.action === "wallet_setup"));
  const bobW = taker.helperResult("wallet_setup_bob", { bob_counter_addr: ETH_BOB_SWAP.address }, NOW + 3);
  const signAddr = bobW.actions.find((a) => a.action === "sign_message");
  const bobAddrMsg = taker.helperResult(
    "sign_message",
    { purpose: "addresses", signature: signEthEip191(signAddr.args.text, ETH_BOB_SWAP.priv) },
    NOW + 4,
  );
  const mBobAddr = maker.receive({ from: takerPub, content: bobAddrMsg.send[0].content, at: NOW + 5 });
  assert.equal(maker.phase, "alice_setup", "omitted cfg.ethVerify must verify real EIP-191 bob_addresses via defaultEthVerify");
  assert.ok(mBobAddr.actions.some((a) => a.action === "wallet_setup"));
});

// ------------------------------------------------------------------ 20. [H-2] Amendment F: Post-checked / Post-funded nothingFunded

test("20. [H-2] Amendment F: checked & funded flip nothingFunded from true to unknown; post-checked cancel/violation never reports nothingFunded===true", () => {
  // 20a. buy-noid (Maker=Bob, Taker=Alice): post-checked cancel & malformed message
  const buyRun = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: "USDC",
      noid_micro: "10000000",
      quote_units: "5000000",
      maker_noid: BOB_NOID_ADDR,
      maker_quote_addr: ETH_BOB_SWAP.address,
    },
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
    signFn: (text) => signEthEip191(text, ETH_BOB_SWAP.priv),
  });
  buyRun.bobReady(); // Maker=Bob signs & emits checked; Taker=Alice receives checked
  assert.equal(buyRun.bob.snapshot().checkedReached, true);
  assert.equal(buyRun.bob.snapshot().facts.nothingFunded, "unknown", "Bob nothingFunded must flip to unknown on checked");
  assert.equal(buyRun.alice.snapshot().checkedReached, true);
  assert.equal(buyRun.alice.snapshot().facts.nothingFunded, "unknown", "Alice nothingFunded must flip to unknown on checked");

  // Re-sending fact("nothing_funded", true) after checkedReached cannot revert to true
  buyRun.bob.fact("nothing_funded", true, buyRun.now() + 1);
  assert.equal(buyRun.bob.snapshot().facts.nothingFunded, "unknown");

  // Malformed v2 message addressed to this swap after checked MUST be ignored (NOT stop the board!)
  const swapIdBuy = buyRun.bob.snapshot().swapId;
  const badV2Buy = JSON.stringify({
    body: { code: "not-a-valid-code" },
    seq: 3,
    swap: swapIdBuy,
    taker: buyRun.takerPub,
    type: "cancel",
    v: 2,
  });
  const vioOut = buyRun.bob.receive({ from: buyRun.takerPub, content: badV2Buy, at: buyRun.now() + 2 });
  assert.equal(vioOut.stopped, null, "post-checked violation must not stop board");
  assert.equal(buyRun.bob.phase, "checked_sent");

  // Counterparty cancel after checked MUST NOT produce out.stopped.nothingFunded === true!
  const cancelOut = buyRun.bob.receive({
    from: buyRun.takerPub,
    content: HV2.serializeMessageV2({
      swap: swapIdBuy,
      taker: buyRun.takerPub,
      seq: 3,
      type: "cancel",
      body: { code: "user" },
    }),
    at: buyRun.now() + 3,
  });
  assert.ok(cancelOut.stopped);
  assert.equal(cancelOut.stopped.nothingFunded, "unknown");
  assert.notEqual(cancelOut.stopped.nothingFunded, true);
  assert.equal(cancelOut.stopped.endsSwap, false);
  assert.equal(cancelOut.stopped.keepWatching, true);

  // 20b. sell-noid (Maker=Alice, Taker=Bob): post-checked cancel & violation
  const sellRun = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "sell-noid",
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      noid_micro: "10000000",
      quote_units: "5000000",
      maker_noid: ALICE_NOID_PAYOUT,
      maker_quote_addr: SOL_ALICE_PAYOUT.address,
    },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address },
    signFn: (text) => signSolEd25519(text, SOL_BOB_SWAP.privKey),
  });
  sellRun.bobReady();
  assert.equal(sellRun.alice.snapshot().facts.nothingFunded, "unknown");
  const swapIdSell = sellRun.alice.snapshot().swapId;
  const sellVio = sellRun.alice.receive({
    from: sellRun.takerPub,
    content: JSON.stringify({
      body: { code: "bogus" },
      seq: 4,
      swap: swapIdSell,
      taker: sellRun.takerPub,
      type: "cancel",
      v: 2,
    }),
    at: sellRun.now() + 1,
  });
  assert.equal(sellVio.stopped, null);
  const sellCancel = sellRun.alice.receive({
    from: sellRun.takerPub,
    content: HV2.serializeMessageV2({
      swap: swapIdSell,
      taker: sellRun.takerPub,
      seq: 4,
      type: "cancel",
      body: { code: "user" },
    }),
    at: sellRun.now() + 2,
  });
  assert.ok(sellCancel.stopped);
  assert.equal(sellCancel.stopped.nothingFunded, "unknown");

  // 20c. `funded` arriving while Bob is in `await_ready` (before checkedReached) flips nothingFunded from true -> unknown
  const earlyFundedRun = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "buy-noid",
      chain: "sol",
      network: "devnet",
      asset: "SOL",
      noid_micro: "10000000",
      quote_units: "5000000",
      maker_noid: BOB_NOID_ADDR,
      maker_quote_addr: SOL_BOB_SWAP.address,
    },
    pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: SOL_ALICE_PAYOUT.address },
    bobWallet: { bob_counter_addr: SOL_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: SOL_ALICE_SWAP.address },
    signFn: (text) => signSolEd25519(text, SOL_BOB_SWAP.privKey),
  });
  assert.equal(earlyFundedRun.bob.phase, "await_ready");
  assert.equal(earlyFundedRun.bob.snapshot().facts.nothingFunded, true);
  earlyFundedRun.bob.receive({
    from: earlyFundedRun.takerPub,
    content: HV2.serializeMessageV2({
      swap: earlyFundedRun.bob.snapshot().swapId,
      taker: earlyFundedRun.takerPub,
      seq: 3,
      type: "funded",
      body: { txid: "99".repeat(32) },
    }),
    at: earlyFundedRun.now() + 1,
  });
  assert.equal(earlyFundedRun.bob.snapshot().facts.nothingFunded, "unknown");
});

// ------------------------------------------------------------------ 21. [H-4] Full Economic Context in takePowPreimage

test("21. [H-4] Single take PoW cannot be replayed across different quote_units, asset, network, chain, or side", () => {
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());
  const swap = HV2.newSwapId();
  const order = {
    d: ORDER_D,
    pubkey: makerPub,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
    noid_micro: "10000000",
    quote_units: "5000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: ETH_ALICE_PAYOUT,
  };
  const maker = new HV2.HandoverV2({
    maker: true,
    order,
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    minTakePowBits: 16,
  });
  maker.start(NOW);

  // Mine PoW for quote_units = 5000000, then replay the SAME pow_nonce with quote_units = 1 (bad_amount)!
  const powGood = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap,
      taker: takerPub,
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "5000000",
    },
    16,
  );
  const replayedBadQuote = HV2.serializeMessageV2({
    swap,
    taker: takerPub,
    seq: 1,
    type: "take",
    body: {
      order_d: ORDER_D,
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "1",
      pow_nonce: powGood.pow_nonce,
    },
  });
  const out = maker.receive({ from: takerPub, content: replayedBadQuote, at: NOW });
  // Must be silently dropped at PoW check (NOT accepted and NOT emitting a decline)!
  assert.equal(out.send.length, 0);
  assert.equal(maker.phase, "open");
});

// ------------------------------------------------------------------ 22. [H-5] TakerGuard Sybil Eviction, Bounds & Duplicate swapId

test("22. [H-5] TakerGuard evicts soonest/lowest-ghost cooldowns under Sybil flood, bounds recordGhost, and rejects duplicate swapId in beginSwap", () => {
  const tg = new HV2.TakerGuard({ maxTakers: 3, maxInFlight: 2 });
  const sybilA = N.getPublicKey(N.generateSecretKey());
  const sybilB = N.getPublicKey(N.generateSecretKey());
  const sybilC = N.getPublicKey(N.generateSecretKey());
  const honest = N.getPublicKey(N.generateSecretKey());

  // Fill all 3 slots with active cooldowns of varying expiry & ghostCount:
  // sybilA: ghostCount=2 -> cooldown 2h (NOW + 7200)
  tg.recordGhost(sybilA, HV2.newSwapId(), NOW);
  tg.recordGhost(sybilA, HV2.newSwapId(), NOW);
  // sybilB: ghostCount=1 at NOW+10 -> cooldown NOW + 910
  tg.recordGhost(sybilB, HV2.newSwapId(), NOW + 10);
  // sybilC: ghostCount=1 at NOW+5 -> cooldown NOW + 905 (soonest-expiring!)
  tg.recordGhost(sybilC, HV2.newSwapId(), NOW + 5);
  assert.equal(tg.size, 3);

  // Honest taker MUST NOT get GUARD_FULL: soonest-expiring sybilC is evicted!
  assert.equal(tg.canAccept(honest, NOW + 20).ok, true);
  const swH1 = HV2.newSwapId();
  assert.equal(tg.beginSwap(honest, swH1, NOW + 20).ok, true);
  assert.equal(tg.size, 3);
  assert.equal(tg.status(sybilC, NOW + 20).ghostCount, 0, "soonest-expiring sybilC must be evicted first");
  assert.equal(tg.status(sybilA, NOW + 20).ghostCount, 2, "higher-cooldown sybilA must remain");
  assert.equal(tg.status(sybilB, NOW + 20).ghostCount, 1, "later-expiring sybilB must remain");

  // Duplicate swapId in beginSwap MUST fail closed even when maxInFlight = 2!
  const dup = tg.beginSwap(honest, swH1, NOW + 21);
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, "rate_limited");
  assert.equal(dup.code, "DUPLICATE_SWAP_ID");
  assert.equal(tg.status(honest, NOW + 21).inFlightCount, 1);

  // Distinct second swapId succeeds up to maxInFlight = 2
  const swH2 = HV2.newSwapId();
  assert.equal(tg.beginSwap(honest, swH2, NOW + 22).ok, true);
  assert.equal(tg.status(honest, NOW + 22).inFlightCount, 2);

  // Fill remaining 2 slots with active inFlight takers so ALL 3 slots are active inFlight
  const honest2 = N.getPublicKey(N.generateSecretKey());
  const honest3 = N.getPublicKey(N.generateSecretKey());
  assert.equal(tg.beginSwap(honest2, HV2.newSwapId(), NOW + 25).ok, true);
  assert.equal(tg.beginSwap(honest3, HV2.newSwapId(), NOW + 26).ok, true);
  assert.equal(tg.size, 3);

  // Now ALL 3 slots have active inFlight > 0 -> new taker returns GUARD_FULL and recordGhost NEVER exceeds maxTakers!
  const stranger = N.getPublicKey(N.generateSecretKey());
  assert.equal(tg.canAccept(stranger, NOW + 30).code, "GUARD_FULL");
  const ghostRes = tg.recordGhost(stranger, HV2.newSwapId(), NOW + 30);
  assert.equal(ghostRes.dropped, true);
  assert.equal(tg.size, 3, "recordGhost must never grow TakerGuard beyond maxTakers");
});

// ------------------------------------------------------------------ 23. [H-12] Strict validateHandoverState on Restore & rollbackTo

test("23. [H-12] validateHandoverState enforces strict schema, bounds, and Amendment F invariants on restore and rollbackTo", () => {
  const run = runNip59Pair({
    order: {
      d: ORDER_D,
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "5000000",
      min_noid_micro: "2000000",
      maker_noid: ALICE_NOID_PAYOUT,
      maker_quote_addr: ETH_ALICE_PAYOUT,
    },
    fillNoidMicro: "5000000",
    bobOwn: { bobNoid: BOB_NOID_ADDR },
    aliceOwn: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    bobWallet: { bob_counter_addr: ETH_BOB_SWAP.address },
    aliceWallet: { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
    signFn: (text) => signEthEip191(text, ETH_BOB_SWAP.priv),
  });
  run.bobReady();
  const validSnap = run.maker.snapshot();
  const cfg = run.maker.cfg;
  const spec = run.maker.spec;

  // Genuine snapshot restores cleanly via constructor & rollbackTo
  assert.equal(HV2.validateHandoverState(validSnap, cfg, spec), true);
  const restored = new HV2.HandoverV2(cfg, validSnap);
  assert.equal(restored.phase, "checked");
  restored.rollbackTo(validSnap);

  const corruptCases = [
    ["unknown top-level key", (s) => { s.extraField = 1; }],
    ["missing required key", (s) => { delete s.peerDone; }],
    ["unknown phase", (s) => { s.phase = "invented_phase"; }],
    ["mismatched orderD", (s) => { s.orderD = "ff".repeat(16); }],
    ["invalid swapId", (s) => { s.swapId = "../escape"; }],
    ["self-take peerKey", (s) => { s.peerKey = cfg.ourKey; s.takeKey = cfg.ourKey; }],
    ["tampered fillNoidMicro out of pro-rata", (s) => { s.fillNoidMicro = "6000000"; }],
    ["tampered fillNoidMicro below min", (s) => { s.fillNoidMicro = "1000000"; s.lockedQuoteUnits = "500000"; }],
    ["NaN validUntilTs", (s) => { s.validUntilTs = Number.NaN; }],
    ["checkedReached with nothingFunded===true", (s) => { s.checkedReached = true; s.facts.nothingFunded = true; }],
    ["checked phase with checkedReached===false", (s) => { s.phase = "checked"; s.checkedReached = false; }],
    ["pending exceeds MAX_PENDING", (s) => {
      for (let i = 10; i < 10 + HV2.MAX_PENDING + 1; i++) s.pending[String(i)] = { canon: "{}" };
    }],
    ["pending exceeds MAX_HELD_BYTES", (s) => {
      s.pending["10"] = { canon: "a".repeat(HV2.MAX_CONTENT_CHARS) };
      s.pending["11"] = { canon: "a".repeat(HV2.MAX_CONTENT_CHARS) };
      s.pending["12"] = { canon: "a".repeat(HV2.MAX_CONTENT_CHARS) };
    }],
    ["pending extra key", (s) => { s.pending["10"] = { canon: "{}", extra: 1 }; }],
    ["malformed bob object", (s) => { s.bob = { noid: BOB_NOID_ADDR, counterAddr: "0x0000000000000000000000000000000000000000", btcPubkey: null }; }],
    ["non-null bob.btcPubkey on ETH", (s) => { s.bob.btcPubkey = BTC_BOB_SWAP.compressedPubkey; }],
    ["malformed bundle digest", (s) => { s.bundle.digest = "not-hex"; }],
    ["stopped phase without stopped record", (s) => { s.phase = "stopped"; s.stopped = null; }],
    ["non-null stopped in active phase", (s) => { s.stopped = { reason: "x", at: NOW, nothingFunded: "unknown" }; }],
    ["unknown sent message type", (s) => { s.sent.push("evil_msg"); }],
  ];

  for (const [label, mutate] of corruptCases) {
    const bad = JSON.parse(JSON.stringify(validSnap));
    mutate(bad);
    assert.throws(() => HV2.validateHandoverState(bad, cfg, spec), /invalid HandoverV2 state/i, `validateHandoverState must reject ${label}`);
    assert.throws(() => new HV2.HandoverV2(cfg, bad), /invalid HandoverV2 state/i, `constructor must reject ${label}`);
    assert.throws(() => restored.rollbackTo(bad), /invalid HandoverV2 state/i, `rollbackTo must reject ${label}`);
  }
});

// ------------------------------------------------------------------ 24. [M-1, M-5, LOW-1, LOW-2, LOW-3, LOW-6] Hardening Suite

test("24. [M-1, M-5, LOW-1, LOW-2, LOW-3, LOW-6] Bundle fields, secret-key guard in onPrepared, prepArgs Alice addrs, unparseable peer msg, self-take, ETH token gate & note.js zeroing", () => {
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());

  // 24a. [M-1] onBundle rejects missing/wrong eth.chain_id, sol.profile, btc.profile, hashlock, and invalid/colliding Alice addrs
  function driveBob(order, bobWallet, signFn, pinnedPrograms) {
    const swap = HV2.newSwapId();
    const bob = new HV2.HandoverV2({
      maker: false,
      order: { ...order, pubkey: makerPub },
      ourKey: takerPub,
      own: { bobNoid: BOB_NOID_ADDR },
      pinnedPrograms,
      hcLeadMax: 50,
      minTakePowBits: 16,
      swapId: swap,
    });
    bob.fact("nothing_funded", true, NOW);
    bob.start(NOW);
    bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({
        swap,
        taker: takerPub,
        seq: 1,
        type: "accept",
        body: {
          locked_quote_units: String(order.quote_units),
          valid_until_ts: NOW + 120,
          maker_noid: order.maker_noid,
          maker_counter_addr: order.maker_quote_addr,
        },
      }),
      at: NOW + 1,
    });
    const wOut = bob.helperResult("wallet_setup_bob", bobWallet, NOW + 2);
    const sAct = wOut.actions.find((a) => a.action === "sign_message");
    bob.helperResult("sign_message", { purpose: "addresses", signature: signFn(sAct.args.text) }, NOW + 3);
    return { bob, swap };
  }

  // ETH M-1 checks
  const ethOrder = {
    d: ORDER_D,
    side: "sell-noid",
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
    noid_micro: "10000000",
    quote_units: "2500000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: ETH_ALICE_PAYOUT,
  };
  const validEthBundle = buildBundleFor(ethOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "2500000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: ETH_BOB_SWAP.address,
    pinnedContract: ob.CHAIN_SPECS.eth.networks.sepolia.pinnedErc20Contract,
    tokenAddress: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress,
  }).obj;

  for (const [label, mutate] of [
    ["wrong eth.chain_id (mainnet on sepolia)", (o) => { o.params.eth.chain_id = 1; }],
    ["missing eth.chain_id", (o) => { delete o.params.eth.chain_id; }],
    ["missing hashlock", (o) => { delete o.hashlock; }],
    ["all-zero hashlock", (o) => { o.hashlock = "0x" + "00".repeat(32); }],
    ["malformed hashlock", (o) => { o.hashlock = "0x1234"; }],
    ["missing alice_noid", (o) => { delete o.params.alice_noid; }],
    ["colliding alice_noid === bob_noid", (o) => { o.params.alice_noid = BOB_NOID_ADDR; }],
    ["missing eth.alice_receiver", (o) => { delete o.params.eth.alice_receiver; }],
    ["zero eth.alice_receiver", (o) => { o.params.eth.alice_receiver = "0x" + "00".repeat(20); }],
    ["colliding eth.alice_receiver === bob_sender", (o) => { o.params.eth.alice_receiver = ETH_BOB_SWAP.address; }],
  ]) {
    const clone = JSON.parse(JSON.stringify(validEthBundle));
    mutate(clone);
    const { bob, swap } = driveBob(ethOrder, { bob_counter_addr: ETH_BOB_SWAP.address }, (t) => signEthEip191(t, ETH_BOB_SWAP.priv));
    const text = JSON.stringify(clone);
    const out = bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({ swap, taker: takerPub, seq: 2, type: "bundle", body: { bundle: text, digest: sha256Hex(text) } }),
      at: NOW + 4,
    });
    assert.equal(out.send[0].type, "refused", `ETH onBundle must refuse ${label}`);
  }

  // SOL M-1 checks
  const solOrder = {
    d: ORDER_D,
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "5000000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: SOL_ALICE_PAYOUT.address,
  };
  const validSolBundle = buildBundleFor(solOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "5000000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: SOL_BOB_SWAP.address,
    pinnedProgram: SOL_PROGRAM_DEVNET,
  }).obj;

  for (const [label, mutate] of [
    ["wrong sol.profile", (o) => { o.sol.profile = "sol-mainnet"; }],
    ["missing sol.profile", (o) => { delete o.sol.profile; }],
    ["colliding sol.alice_receiver === bob_sender", (o) => { o.sol.alice_receiver = SOL_BOB_SWAP.address; }],
    ["off-curve sol.alice_receiver", (o) => { o.sol.alice_receiver = SOL_OFF_CURVE_PDA; }],
  ]) {
    const clone = JSON.parse(JSON.stringify(validSolBundle));
    mutate(clone);
    const { bob, swap } = driveBob(
      solOrder,
      { bob_counter_addr: SOL_BOB_SWAP.address },
      (t) => signSolEd25519(t, SOL_BOB_SWAP.privKey),
      { devnet: SOL_PROGRAM_DEVNET },
    );
    const text = JSON.stringify(clone);
    const out = bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({ swap, taker: takerPub, seq: 2, type: "bundle", body: { bundle: text, digest: sha256Hex(text) } }),
      at: NOW + 4,
    });
    assert.equal(out.send[0].type, "refused", `SOL onBundle must refuse ${label}`);
  }

  // BTC M-1 checks
  const btcOrder = {
    d: ORDER_D,
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: ALICE_NOID_PAYOUT,
    maker_quote_addr: BTC_ALICE_PAYOUT.compressedPubkey,
  };
  const validBtcBundle = buildBundleFor(btcOrder, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "100000",
    bobNoid: BOB_NOID_ADDR,
    bobBtcPubkey: BTC_BOB_SWAP.compressedPubkey,
  }).obj;

  for (const [label, mutate] of [
    ["wrong btc profile", (o) => { o.profile = "btc-regtest"; }],
    ["missing btc profile", (o) => { delete o.profile; }],
    ["colliding alice_btc_pubkey === bob_btc_pubkey", (o) => { o.alice_btc_pubkey = BTC_BOB_SWAP.compressedPubkey; }],
    ["missing alice_btc_pubkey", (o) => { delete o.alice_btc_pubkey; }],
  ]) {
    const clone = JSON.parse(JSON.stringify(validBtcBundle));
    mutate(clone);
    const { bob, swap } = driveBob(
      btcOrder,
      { bob_counter_addr: BTC_SIGNET_P2WPKH, bob_btc_pubkey: BTC_BOB_SWAP.compressedPubkey },
      (t) => signBtcBip340(t, BTC_BOB_SWAP.priv),
    );
    const text = JSON.stringify(clone);
    const out = bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({ swap, taker: takerPub, seq: 2, type: "bundle", body: { bundle: text, digest: sha256Hex(text) } }),
      at: NOW + 4,
    });
    assert.equal(out.send[0].type, "refused", `BTC onBundle must refuse ${label}`);
  }

  // 24b. [M-1 & M-5] onAliceWallet passes alice_noid / alice_counter_addr / alice_btc_pubkey in prepArgs,
  // and onPrepared blocks any secret-key field or term mismatch from ever being emitted over Nostr!
  function driveAliceToPreparing(order, bobWallet, aliceWallet, signFn, pinnedPrograms) {
    const swap = HV2.newSwapId();
    const alice = new HV2.HandoverV2({
      maker: true,
      order: { ...order, pubkey: makerPub },
      ourKey: makerPub,
      own: {
        noidPayout: ALICE_NOID_PAYOUT,
        counterPayout:
          order.chain === "eth"
            ? ETH_ALICE_PAYOUT
            : order.chain === "sol"
              ? SOL_ALICE_PAYOUT.address
              : BTC_ALICE_PAYOUT.compressedPubkey,
      },
      pinnedPrograms,
      minTakePowBits: 16,
    });
    alice.fact("nothing_funded", true, NOW);
    alice.start(NOW);
    const pow = HV2.computeTakePow(
      {
        order_d: ORDER_D,
        swap,
        taker: takerPub,
        chain: order.chain,
        network: order.network,
        asset: order.asset,
        side: order.side,
        fill_noid_micro: order.noid_micro,
        quote_units: order.quote_units,
      },
      16,
    );
    alice.receive({
      from: takerPub,
      content: HV2.serializeMessageV2({
        swap,
        taker: takerPub,
        seq: 1,
        type: "take",
        body: {
          order_d: ORDER_D,
          chain: order.chain,
          network: order.network,
          asset: order.asset,
          side: order.side,
          fill_noid_micro: order.noid_micro,
          quote_units: order.quote_units,
          pow_nonce: pow.pow_nonce,
        },
      }),
      at: NOW,
    });
    const addrText = HV2.signingTextV2("addresses", {
      order_d: ORDER_D,
      swap,
      maker: makerPub,
      taker: takerPub,
      side: order.side,
      chain: order.chain,
      network: order.network,
      asset: order.asset,
      target: alice.signingTarget,
      fill_noid_micro: order.noid_micro,
      locked_quote_units: order.quote_units,
      bob_noid: BOB_NOID_ADDR,
      bob_counter_addr: bobWallet.bob_counter_addr,
      ...(bobWallet.bob_btc_pubkey ? { bob_btc_pubkey: bobWallet.bob_btc_pubkey } : {}),
    });
    alice.receive({
      from: takerPub,
      content: HV2.serializeMessageV2({
        swap,
        taker: takerPub,
        seq: 2,
        type: "bob_addresses",
        body: {
          bob_noid: BOB_NOID_ADDR,
          bob_counter_addr: bobWallet.bob_counter_addr,
          ...(bobWallet.bob_btc_pubkey ? { bob_btc_pubkey: bobWallet.bob_btc_pubkey } : {}),
          sig: signFn(addrText),
        },
      }),
      at: NOW + 1,
    });
    const wOut = alice.helperResult("wallet_setup_alice", aliceWallet, NOW + 2);
    return { alice, swap, prepAction: wOut.actions.find((a) => a.action === "prepare_alice") };
  }

  // [M-5] Check ETH prepArgs include alice_noid & alice_counter_addr
  const ethPrep = driveAliceToPreparing(
    ethOrder,
    { bob_counter_addr: ETH_BOB_SWAP.address },
    { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
    (t) => signEthEip191(t, ETH_BOB_SWAP.priv),
  );
  assert.equal(ethPrep.prepAction.args.alice_noid, ALICE_NOID_SWAP);
  assert.equal(ethPrep.prepAction.args.alice_counter_addr, ETH_ALICE_SWAP.address);

  // [M-5] Check BTC prepArgs include alice_noid, alice_counter_addr, AND alice_btc_pubkey
  const btcPrep = driveAliceToPreparing(
    btcOrder,
    { bob_counter_addr: BTC_SIGNET_P2WPKH, bob_btc_pubkey: BTC_BOB_SWAP.compressedPubkey },
    { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: BTC_ALICE_SWAP.compressedPubkey },
    (t) => signBtcBip340(t, BTC_BOB_SWAP.priv),
  );
  assert.equal(btcPrep.prepAction.args.alice_noid, ALICE_NOID_SWAP);
  assert.equal(btcPrep.prepAction.args.alice_counter_addr, BTC_ALICE_SWAP.compressedPubkey);
  assert.equal(btcPrep.prepAction.args.alice_btc_pubkey, BTC_ALICE_SWAP.compressedPubkey);

  // [M-1] onPrepared blocks secret-key fields (top-level & nested) so swap secrets NEVER leak over Nostr!
  for (const [label, inject] of [
    ["top-level secret", (o) => { o.secret = "aa".repeat(32); }],
    ["nested private_key", (o) => { o.params.eth.private_key = "0x" + "bb".repeat(32); }],
    ["nested preimage", (o) => { o.params.preimage = "cc".repeat(32); }],
    ["nested swap_key", (o) => { o.params.swap_key = "dd".repeat(32); }],
    ["nested seed_hex", (o) => { o.nested = [{ seed_hex: "ee".repeat(32) }]; }],
    ["wrong amount_wei in prepared bundle", (o) => { o.params.eth.amount_wei = "9999999"; }],
    ["wrong alice_receiver in prepared bundle", (o) => { o.params.eth.alice_receiver = ETH_MAKER_ALT.address; }],
  ]) {
    const { alice } = driveAliceToPreparing(
      ethOrder,
      { bob_counter_addr: ETH_BOB_SWAP.address },
      { alice_noid: ALICE_NOID_SWAP, alice_counter_addr: ETH_ALICE_SWAP.address },
      (t) => signEthEip191(t, ETH_BOB_SWAP.priv),
    );
    const badObj = JSON.parse(JSON.stringify(validEthBundle));
    inject(badObj);
    const badText = JSON.stringify(badObj);
    const out = alice.helperResult("prepare_alice", { bundle_text: badText, digest: sha256Hex(badText) }, NOW + 3);
    assert.ok(out.stopped, `onPrepared must stop on ${label}`);
    assert.equal(
      out.send.some((m) => m.type === "bundle"),
      false,
      `onPrepared must NEVER emit bundle containing ${label}`,
    );
  }

  // 24c. [LOW-1] Unparseable JSON, wrong version, or malformed v2 message for another swapId from peerKey does NOT kill current swap
  const activeAlice = new HV2.HandoverV2({
    maker: true,
    order: { ...ethOrder, pubkey: makerPub },
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    minTakePowBits: 16,
  });
  activeAlice.fact("nothing_funded", true, NOW);
  activeAlice.start(NOW);
  const activeSwap = HV2.newSwapId();
  const activePow = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: activeSwap,
      taker: takerPub,
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "2500000",
    },
    16,
  );
  activeAlice.receive({
    from: takerPub,
    content: HV2.serializeMessageV2({
      swap: activeSwap,
      taker: takerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "eth",
        network: "sepolia",
        asset: "USDT",
        side: "sell-noid",
        fill_noid_micro: "10000000",
        quote_units: "2500000",
        pow_nonce: activePow.pow_nonce,
      },
    }),
    at: NOW,
  });
  assert.equal(activeAlice.phase, "await_addresses");

  // Garbage non-JSON from peerKey -> ignored
  assert.equal(activeAlice.receive({ from: takerPub, content: "{not valid json", at: NOW + 1 }).stopped, null);
  // Wrong version (v: 1) from peerKey -> ignored
  assert.equal(
    activeAlice.receive({
      from: takerPub,
      content: JSON.stringify({ body: { code: "user" }, seq: 2, swap: activeSwap, taker: takerPub, type: "cancel", v: 1 }),
      at: NOW + 2,
    }).stopped,
    null,
  );
  // Malformed v2 message addressed to ANOTHER swapId -> ignored
  assert.equal(
    activeAlice.receive({
      from: takerPub,
      content: JSON.stringify({ body: { code: "bogus" }, seq: 2, swap: HV2.newSwapId(), taker: takerPub, type: "cancel", v: 2 }),
      at: NOW + 3,
    }).stopped,
    null,
  );
  assert.equal(activeAlice.phase, "await_addresses", "cross-swap/unparseable messages must not kill current swap");

  // Malformed v2 message explicitly addressed to THIS (swapId, takeKey) -> DOES trigger violation pre-checked!
  const ownMalformed = activeAlice.receive({
    from: takerPub,
    content: JSON.stringify({ body: { code: "bogus" }, seq: 2, swap: activeSwap, taker: takerPub, type: "cancel", v: 2 }),
    at: NOW + 4,
  });
  assert.ok(ownMalformed.stopped);
  assert.equal(activeAlice.phase, "stopped");

  // 24d. [LOW-2] Self-take (from === makerPub) is silently rejected in onTake
  const selfMaker = new HV2.HandoverV2({
    maker: true,
    order: { ...ethOrder, pubkey: makerPub },
    ourKey: makerPub,
    own: { noidPayout: ALICE_NOID_PAYOUT, counterPayout: ETH_ALICE_PAYOUT },
    minTakePowBits: 16,
  });
  selfMaker.start(NOW);
  const selfSwap = HV2.newSwapId();
  const selfPow = HV2.computeTakePow(
    {
      order_d: ORDER_D,
      swap: selfSwap,
      taker: makerPub,
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      side: "sell-noid",
      fill_noid_micro: "10000000",
      quote_units: "2500000",
    },
    16,
  );
  const selfOut = selfMaker.receive({
    from: makerPub,
    content: HV2.serializeMessageV2({
      swap: selfSwap,
      taker: makerPub,
      seq: 1,
      type: "take",
      body: {
        order_d: ORDER_D,
        chain: "eth",
        network: "sepolia",
        asset: "USDT",
        side: "sell-noid",
        fill_noid_micro: "10000000",
        quote_units: "2500000",
        pow_nonce: selfPow.pow_nonce,
      },
    }),
    at: NOW,
  });
  assert.equal(selfOut.send.length, 0);
  assert.equal(selfMaker.phase, "open");
  assert.equal(selfMaker.snapshot().peerKey, null);

  // 24e. [LOW-3] validateProductionGate rejects non-null order.token / cfg.token when asset === "ETH"
  const ethOrderTok = HV2.validateProductionGate(
    { chain: "eth", network: "sepolia", asset: "ETH", token: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress },
    {},
  );
  assert.equal(ethOrderTok.ok, false);
  assert.equal(ethOrderTok.code, "TOKEN_NOT_ALLOWED");

  const ethCfgTok = HV2.validateProductionGate(
    { chain: "eth", network: "sepolia", asset: "ETH" },
    { token: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress },
  );
  assert.equal(ethCfgTok.ok, false);
  assert.equal(ethCfgTok.code, "TOKEN_NOT_ALLOWED");

  // 24f. [LOW-6] note.js getPublicKey & finalizeEvent zero internal sk copy in finally without mutating caller buffer
  const callerSk = N.generateSecretKey();
  const callerCopy = Buffer.from(callerSk);
  const pub = N.getPublicKey(callerSk);
  assert.equal(N.isHex64(pub), true);
  assert.equal(Buffer.compare(callerSk, callerCopy), 0, "getPublicKey must not mutate caller secret buffer");
  const ev = N.finalizeEvent({ created_at: NOW, kind: 1, tags: [], content: "hello" }, callerSk);
  assert.equal(N.verifyEvent(ev), true);
  assert.equal(Buffer.compare(callerSk, callerCopy), 0, "finalizeEvent must not mutate caller secret buffer");
  assert.throws(() => N.finalizeEvent({ created_at: NOW, kind: 1, tags: [], content: "bad", extra: 1 }, callerSk));
  const noteSrc = fs.readFileSync(path.join(__dirname, "..", "lib", "board", "note.js"), "utf8");
  assert.match(noteSrc, /function getPublicKey[\s\S]*finally\s*\{\s*sk\.fill\(0\);/);
  assert.match(noteSrc, /function finalizeEvent[\s\S]*finally\s*\{\s*sk\.fill\(0\);/);
});


test("25. [Track 3B Audit LOW-3] isProductionNetwork derives strictly from CHAIN_SPECS[chain].networks[network].isMainnet across all 8 chains & 18 networks", () => {
  const ob = require("../lib/orderbook");
  for (const [chain, chainSpec] of Object.entries(ob.CHAIN_SPECS)) {
    for (const [network, netSpec] of Object.entries(chainSpec.networks)) {
      assert.equal(typeof netSpec.isMainnet, "boolean", `${chain}/${network} must expose boolean isMainnet`);
      assert.equal(
        HV2.isProductionNetwork(chain, network),
        netSpec.isMainnet,
        `isProductionNetwork(${chain}, ${network}) must match CHAIN_SPECS.isMainnet`,
      );
    }
  }
  assert.equal(HV2.isProductionNetwork("eth", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("base", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("optimism", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("arbitrum", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("polygon", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("bsc", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("sol", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("btc", "mainnet"), true);
  assert.equal(HV2.isProductionNetwork("eth", "sepolia"), false);
  assert.equal(HV2.isProductionNetwork("sol", "devnet"), false);
  assert.equal(HV2.isProductionNetwork("btc", "signet"), false);
  assert.equal(HV2.isProductionNetwork("unknown", "mainnet"), false);
  assert.equal(HV2.isProductionNetwork("__proto__", "mainnet"), false);
  assert.equal(HV2.isProductionNetwork("eth", "constructor"), false);
});

test("v0.8.0 L2 maker: Base and Arbitrum orders pass the production gate on their own pins; no pin, no unlisted asset, no other L2", () => {
  for (const [chain, asset] of [["base", "ETH"], ["base", "USDC"], ["arbitrum", "ETH"], ["arbitrum", "USDC"], ["arbitrum", "USDT"]]) {
    const net = ob.CHAIN_SPECS[chain].networks.mainnet;
    const noOptIn = HV2.validateProductionGate({ chain, network: "mainnet", asset }, {});
    assert.equal(noOptIn.code, "PRODUCTION_OPT_IN_REQUIRED", `${chain}/${asset}`);
    const r = HV2.validateProductionGate({ chain, network: "mainnet", asset }, { allowProduction: true });
    assert.equal(r.ok, true, `${chain}/${asset}: ${r.why}`);
    assert.equal(r.pinnedContract, asset === "ETH" ? net.pinnedContract : net.pinnedErc20Contract);
    // the Ethereum mainnet contract is not Base's or Arbitrum's: a rogue contract is refused by the chain's own pin
    const rogue = HV2.validateProductionGate({ chain, network: "mainnet", asset, contract: "0x3333333333333333333333333333333333333333" }, { allowProduction: true });
    assert.equal(rogue.code, "CONTRACT_MISMATCH");
  }
  assert.equal(HV2.validateProductionGate({ chain: "base", network: "mainnet", asset: "USDT" }, { allowProduction: true }).code, "UNSUPPORTED_ASSET");
  // the L2 test networks have no pinned contract in this build: refused, never mapped to another network's
  for (const chain of ["base", "arbitrum"]) assert.equal(HV2.validateProductionGate({ chain, network: "sepolia", asset: "ETH" }, {}).code, "UNPINNED_CONTRACT");
  assert.equal(HV2.validateProductionGate({ chain: "optimism", network: "mainnet", asset: "ETH" }, { allowProduction: true }).code, "UNSUPPORTED_CHAIN");
});

test("v0.8.0 L2: a taker's Base bundle must name Base's chain id (8453), never Ethereum's or another L2's", () => {
  const makerPub = N.getPublicKey(N.generateSecretKey());
  const takerPub = N.getPublicKey(N.generateSecretKey());
  const order = { d: ORDER_D, side: "sell-noid", chain: "base", network: "mainnet", asset: "USDC", noid_micro: "10000000", quote_units: "2500000", maker_noid: ALICE_NOID_PAYOUT, maker_quote_addr: ETH_ALICE_PAYOUT };
  const net = ob.CHAIN_SPECS.base.networks.mainnet;
  // the EVM bundle shape is the same on every EVM chain: build it as Ethereum's, then name the chain id under test
  const valid = buildBundleFor({ ...order, chain: "eth" }, {
    hCreate: 1010,
    fillNoidMicro: "10000000",
    lockedQuoteUnits: "2500000",
    bobNoid: BOB_NOID_ADDR,
    bobCounterAddr: ETH_BOB_SWAP.address,
    pinnedContract: net.pinnedErc20Contract,
    tokenAddress: net.assets.USDC.tokenAddress,
  }).obj;
  const answer = (chainId) => {
    const swap = HV2.newSwapId();
    const bob = new HV2.HandoverV2({ maker: false, allowProduction: true, order: { ...order, pubkey: makerPub }, ourKey: takerPub, own: { bobNoid: BOB_NOID_ADDR }, hcLeadMax: 50, minTakePowBits: 16, swapId: swap });
    bob.fact("nothing_funded", true, NOW);
    bob.start(NOW);
    bob.receive({
      from: makerPub,
      content: HV2.serializeMessageV2({ swap, taker: takerPub, seq: 1, type: "accept", body: { locked_quote_units: order.quote_units, valid_until_ts: NOW + 120, maker_noid: order.maker_noid, maker_counter_addr: order.maker_quote_addr } }),
      at: NOW + 1,
    });
    const wOut = bob.helperResult("wallet_setup_bob", { bob_counter_addr: ETH_BOB_SWAP.address }, NOW + 2);
    const sAct = wOut.actions.find((a) => a.action === "sign_message");
    bob.helperResult("sign_message", { purpose: "addresses", signature: signEthEip191(sAct.args.text, ETH_BOB_SWAP.priv) }, NOW + 3);
    const clone = JSON.parse(JSON.stringify(valid));
    clone.params.eth.chain_id = chainId;
    const text = JSON.stringify(clone);
    return bob.receive({ from: makerPub, content: HV2.serializeMessageV2({ swap, taker: takerPub, seq: 2, type: "bundle", body: { bundle: text, digest: sha256Hex(text) } }), at: NOW + 4 });
  };
  const ok = answer(8453);
  assert.equal((ok.send || []).some((m) => m.type === "refused"), false, JSON.stringify(ok.send));
  for (const id of [1, 11155111, 84532, 42161]) assert.equal(answer(id).send[0].type, "refused", `chain id ${id} on Base`);
});
