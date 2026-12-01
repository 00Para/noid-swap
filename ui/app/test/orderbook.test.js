"use strict";
/**
 * Exhaustive offline unit & adversarial tests for `ui/app/lib/orderbook.js`
 * and the additive two-sided bridge in `ui/app/lib/offerpost.js`.
 *
 * Uses `powBits: 4` for fast unit/adversarial tests plus an explicit `MIN_POW_BITS = 18`
 * verification test. Opens zero network sockets.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ob = require("../lib/orderbook");
const op = require("../lib/offerpost");
const note = require("../lib/board/note");
const pow = require("../lib/board/pow");
const inv = require("../lib/invitation");
const solInv = require("../lib/sol-invitation");
const marketref = require("../lib/marketref");
const { toChecksum } = require("../lib/walletrun");
const { makeSettings, noidAddress, ALICE_NOID, BOB_NOID, ALICE_ETH, BOB_ETH } = require("./steps-fixtures/settings");

const NOW = 1_800_000_000;
const SEPOLIA_CONTRACT = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const MAINNET_CONTRACT = "0x4e364cC86EdBF307CC6F336F3a72e1a24d284D70";

// Deterministic valid on-curve Ed25519 pubkeys & off-curve PDA (zero external deps).
function findSolKey(label, wantOnCurve) {
  for (let i = 0; i < 1000; i++) {
    const buf = crypto.createHash("sha256").update(`${label}:${i}`).digest();
    const b58 = solInv.encodePubkey(buf);
    if (solInv.isReservedSolanaPubkey(b58)) continue;
    if (solInv.isOnEd25519Curve(buf) === wantOnCurve) return b58;
  }
  throw new Error(`failed to derive test Solana key for ${label}`);
}

const SOL_PROGRAM_DEVNET = findSolKey("sol-program-devnet", true);
const SOL_PROGRAM_LOCALNET = findSolKey("sol-program-localnet", true);
const SOL_PROGRAM_MAINNET_TEST = findSolKey("sol-program-mainnet-verified-test", true);
const SOL_MAKER_BOB = findSolKey("sol-maker-bob", true);
const SOL_MAKER_ALICE = findSolKey("sol-maker-alice", true);
const SOL_OFF_CURVE_PDA = findSolKey("sol-off-curve-pda", false);

const ETH_BOB_CHECK = toChecksum(BOB_ETH);
const ETH_ALICE_CHECK = toChecksum(ALICE_ETH);
const ZERO_NOID = noidAddress(0x00);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-ob-"));
}

function makeOrderParams(overrides = {}) {
  return {
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    noid_micro: "10000000",
    quote_units: "1000000000000000",
    maker_noid: BOB_NOID,
    maker_quote_addr: ETH_BOB_CHECK,
    contract_version: 2,
    note: "fast swap",
    ...overrides,
  };
}

function buildSignedRaw(secret, template, bits = 4) {
  const pub = note.getPublicKey(secret);
  const mined = pow.mine(template, pub, bits, { maxIterations: 2 ** 20 });
  return note.finalizeEvent(mined, secret);
}

// ------------------------------------------------------------------ 1. Policy, Self-Containment & Tables

test("1. Self-containment, protocol constants, and frozen null-prototype lookup tables", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "orderbook.js"), "utf8");
  const requires = [...src.matchAll(/\brequire\(\s*(["'])([^"'\n]+)\1\s*\)/g)].map((m) => m[2]);
  for (const r of requires) {
    assert.ok(
      r.startsWith("node:") || r.startsWith("./"),
      `orderbook.js must only depend on Node built-ins or ./lib modules, found "${r}"`,
    );
  }

  assert.equal(ob.ORDERBOOK_KIND, 32871);
  assert.equal(ob.ORDERBOOK_TAG, "no1d-swap-orderbook-v2");
  assert.equal(ob.LEGACY_BOARD_TAG, "no1d-swap-web-v1");
  assert.equal(ob.DELETE_KIND, 5);
  assert.equal(ob.MIN_POW_BITS, 18);
  assert.equal(ob.MAX_EXPIRY_S, 24 * 3600);
  assert.equal(ob.EVENT_MAX_BYTES, 4096);
  assert.equal(ob.NOTE_MAX, 120);
  assert.deepEqual(ob.SIDES, ["buy-noid", "sell-noid"]);

  // Null-prototype + frozen checks prevent prototype-pollution lookups.
  assert.equal(Object.getPrototypeOf(ob.CHAIN_SPECS), null);
  assert.equal(Object.isFrozen(ob.CHAIN_SPECS), true);
  assert.equal("__proto__" in ob.CHAIN_SPECS, false);
  assert.equal("constructor" in ob.CHAIN_SPECS, false);
  assert.equal("toString" in ob.CHAIN_SPECS, false);
  for (const chain of ["eth", "sol"]) {
    const nets = ob.CHAIN_SPECS[chain].networks;
    assert.equal(Object.getPrototypeOf(nets), null);
    assert.equal(Object.isFrozen(nets), true);
    for (const net of Object.keys(nets)) {
      assert.equal(Object.getPrototypeOf(nets[net].assets), null);
      assert.equal(Object.isFrozen(nets[net].assets), true);
    }
  }
});

// ------------------------------------------------------------------ 2. Round-Trip Two-Sided Codec & Offerpost Bridge

test("2. Round-trip buy-noid & sell-noid across ETH/USDT/USDC/SOL (Mainnet/Sepolia/Devnet/Localnet) + offerpost bridge", async () => {
  const cases = [
    { chain: "eth", network: "mainnet", asset: "ETH", noid: "5000000000", quote: "500000000000000000", addr: ETH_BOB_CHECK, cv: 1 },
    { chain: "eth", network: "mainnet", asset: "ETH", noid: "20000000000", quote: "1000000000000000000", addr: ETH_ALICE_CHECK, cv: 2 },
    { chain: "eth", network: "mainnet", asset: "USDT", noid: "100000000", quote: "5000000", addr: ETH_BOB_CHECK, cv: 2 },
    { chain: "eth", network: "mainnet", asset: "USDC", noid: "100000000", quote: "5000000", addr: ETH_ALICE_CHECK, cv: 2 },
    { chain: "eth", network: "sepolia", asset: "ETH", noid: "10000000", quote: "1000000000000000", addr: ETH_BOB_CHECK, cv: 2 },
    { chain: "eth", network: "sepolia", asset: "USDC", noid: "10000000", quote: "2000000", addr: ETH_ALICE_CHECK, cv: 2 },
    { chain: "sol", network: "devnet", asset: "SOL", noid: "10000000", quote: "100000000", addr: SOL_MAKER_BOB, cv: 2, pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET } },
    { chain: "sol", network: "devnet", asset: "USDC", noid: "10000000", quote: "5000000", addr: SOL_MAKER_ALICE, cv: 2, pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET } },
    { chain: "sol", network: "localnet", asset: "SOL", noid: "20000000", quote: "500000000", addr: SOL_MAKER_BOB, cv: 2, pinnedPrograms: { localnet: SOL_PROGRAM_LOCALNET } },
    { chain: "sol", network: "localnet", asset: "USDC", noid: "20000000", quote: "25000000", addr: SOL_MAKER_ALICE, cv: 2, pinnedPrograms: { localnet: SOL_PROGRAM_LOCALNET } },
  ];

  for (const c of cases) {
    for (const side of ob.SIDES) {
      const sk = note.generateSecretKey();
      const params = {
        side,
        chain: c.chain,
        network: c.network,
        asset: c.asset,
        noid_micro: c.noid,
        quote_units: c.quote,
        min_noid_micro: "10000",
        maker_noid: side === "buy-noid" ? BOB_NOID : ALICE_NOID,
        maker_quote_addr: c.addr,
        contract_version: c.cv,
        note: `test ${side} ${c.chain}/${c.network}/${c.asset}`,
      };
      const buildParams = { ...params, secret: sk, now: NOW, powBits: 4 };
      const trustedOpts = c.pinnedPrograms ? { pinnedPrograms: c.pinnedPrograms } : {};

      // Sync build + parse
      const evSync = ob.buildOrderEvent(buildParams, trustedOpts);
      const parsedSync = ob.parseAnyBoardEvent(evSync, { now: NOW, minPowBits: 4, pinnedPrograms: c.pinnedPrograms });
      assert.equal(parsedSync.ok, true, `${side} ${c.chain}/${c.network}/${c.asset}: ${parsedSync.reason}`);
      assert.equal(parsedSync.order.side, side);
      assert.equal(parsedSync.order.chain, c.chain);
      assert.equal(parsedSync.order.network, c.network);
      assert.equal(parsedSync.order.asset, c.asset);
      assert.equal(parsedSync.order.noid_micro, BigInt(c.noid));
      assert.equal(parsedSync.order.quote_units, BigInt(c.quote));
      assert.equal(parsedSync.order.min_noid_micro, 10_000n);
      assert.equal(parsedSync.order.contract_version, c.cv);
      assert.equal(parsedSync.order.legacy, false);
      assert.equal(
        parsedSync.order.priceQuoteUnitsPerNoidScaled,
        (BigInt(c.quote) * 1_000_000n) / BigInt(c.noid),
      );
      assert.equal(
        parsedSync.order.priceRemainder,
        (BigInt(c.quote) * 1_000_000n) % BigInt(c.noid),
      );

      // Async build + offerpost additive bridge parity
      const evAsync = await op.buildTwoSidedEventAsync(buildParams, trustedOpts);
      const parsedAsync = ob.parseOrderEvent(evAsync, { now: NOW, minPowBits: 4, pinnedPrograms: c.pinnedPrograms });
      assert.equal(parsedAsync.ok, true);
      assert.equal(parsedAsync.order.side, side);
      const pv = op.previewTwoSided(params, trustedOpts);
      assert.equal(pv.digest.length, 32);
      assert.equal(pv.side, side);
    }
  }
  // Verify offerpost additive exports delegate directly to orderbook.js
  assert.equal(op.previewTwoSided, ob.previewOrder);
  assert.equal(op.buildTwoSidedEvent, ob.buildOrderEvent);
  assert.equal(op.buildTwoSidedEventAsync, ob.buildOrderEventAsync);
});

// ------------------------------------------------------------------ 3. Explicit MIN_POW_BITS = 18 Verification

test("3. Default MIN_POW_BITS = 18 PoW mining and strict parser enforcement", async () => {
  const sk = note.generateSecretKey();
  const ev18 = await ob.buildOrderEventAsync({
    ...makeOrderParams({ side: "sell-noid", maker_noid: ALICE_NOID, maker_quote_addr: ETH_ALICE_CHECK }),
    secret: sk,
    now: NOW,
    // default powBits = MIN_POW_BITS (18)
  });
  const nonceTag = ev18.tags.find((t) => t[0] === "nonce");
  assert.deepEqual(nonceTag[2], "18");
  assert.ok(pow.difficultyOf(ev18) >= 18);

  const ok = ob.parseOrderEvent(ev18, { now: NOW }); // default minPowBits = 18
  assert.equal(ok.ok, true, ok.reason);
  assert.ok(ok.order.pow_bits >= 18);

  // An event mined with 16 bits fails default 18-bit verification.
  const ev16 = await ob.buildOrderEventAsync({
    ...makeOrderParams(),
    secret: sk,
    now: NOW,
    powBits: 16,
  });
  const low = ob.parseOrderEvent(ev16, { now: NOW });
  assert.equal(low.ok, false);
  assert.match(low.reason, /proof of work/i);
});

// ------------------------------------------------------------------ 4. Legacy offerpost.js Ingestion (ETH v1 + SOL v3)

test("4. Legacy offerpost.js v1 ETH and v3 Solana offers ingest seamlessly as buy-noid bids + tombstone withdrawal", () => {
  const sepoliaBob = makeSettings({
    role: "bob",
    contract: SEPOLIA_CONTRACT,
    amount_micronoid: "10000000",
    amount_wei: "2000000000000000",
    alice_noid: null,
    alice_eth: null,
    bob_eth: null,
  });
  const ethCode = inv.encodeCode(sepoliaBob, BOB_ETH);
  const skEth = note.generateSecretKey();
  const dEth = ob.newOrderId();
  const legacyEthEv = op.buildEvent({
    secret: skEth,
    d: dEth,
    status: "open",
    code: ethCode,
    note: "legacy bob eth offer",
    now: NOW,
    expiresAt: NOW + 3600,
    powBits: 16,
  });

  // Default parseAnyBoardEvent accepts 16-bit legacy events without lowering v2's 18-bit requirement.
  const pEth = ob.parseAnyBoardEvent(legacyEthEv, { now: NOW });
  assert.equal(pEth.ok, true, pEth.reason);
  assert.equal(pEth.order.side, "buy-noid");
  assert.equal(pEth.order.legacy, true);
  assert.equal(pEth.order.chain, "eth");
  assert.equal(pEth.order.network, "sepolia");
  assert.equal(pEth.order.asset, "ETH");
  assert.equal(pEth.order.noid_micro, 10_000_000n);
  assert.equal(pEth.order.quote_units, 2_000_000_000_000_000n);
  assert.equal(pEth.order.maker_noid, BOB_NOID);
  assert.equal(pEth.order.maker_quote_addr, BOB_ETH);
  assert.equal(pEth.order.note, "legacy bob eth offer");

  // Also test legacy wrapper carrying a v3 Solana invite.
  const solInviteObj = solInv.buildSolInvitation({
    network: "devnet",
    asset: "SOL",
    program: SOL_PROGRAM_DEVNET,
    noid_micronoid: "10000000",
    sol_amount_units: "100000000",
    bob_noid: BOB_NOID,
    bob_sol: SOL_MAKER_BOB,
  });
  const solCode = solInv.encodeSolInvite(solInviteObj);
  const skSol = note.generateSecretKey();
  const legacySolEv = op.buildEvent({
    secret: skSol,
    d: ob.newOrderId(),
    status: "open",
    code: solCode,
    note: "legacy sol offer",
    now: NOW,
    expiresAt: NOW + 3600,
    powBits: 4,
  });
  const pSol = ob.parseAnyBoardEvent(legacySolEv, { now: NOW, minPowBits: 4 });
  assert.equal(pSol.ok, true, pSol.reason);
  assert.equal(pSol.order.side, "buy-noid");
  assert.equal(pSol.order.legacy, true);
  assert.equal(pSol.order.chain, "sol");
  assert.equal(pSol.order.network, "devnet");
  assert.equal(pSol.order.asset, "SOL");
  assert.equal(pSol.order.quote_units, 100_000_000n);

  // Legacy bid integrates into two-sided book alongside a v2 ask, and legacy closed tombstone removes it.
  const skAsk = note.generateSecretKey();
  const askEv = ob.buildOrderEvent({
    ...makeOrderParams({
      side: "sell-noid",
      noid_micro: "10000000",
      quote_units: "2500000000000000",
      maker_noid: ALICE_NOID,
      maker_quote_addr: ETH_ALICE_CHECK,
    }),
    secret: skAsk,
    now: NOW,
    powBits: 4,
  });

  const book = ob.createOrderbook({ minPowBits: 4, now: () => NOW });
  book.ingestMany([legacyEthEv, askEv, legacySolEv]);
  const snap1 = book.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" });
  assert.equal(snap1.bids.length, 1);
  assert.equal(snap1.bids[0].legacy, true);
  assert.equal(snap1.asks.length, 1);
  assert.equal(snap1.crossed, false);

  // Legacy closed tombstone with same (pubkey, d) suppresses legacy open bid.
  const closedLegacy = op.buildEvent({
    secret: skEth,
    d: dEth,
    status: "closed",
    now: NOW + 5,
    expiresAt: NOW + 3600,
    powBits: 4,
  });
  book.ingest(closedLegacy, { now: NOW + 5 });
  const snap2 = book.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 5 });
  assert.equal(snap2.bids.length, 0);
  assert.equal(snap2.asks.length, 1);
});

// ------------------------------------------------------------------ 5. Solana Gates, Caps, Rent Floor, Addresses & Cross-Checked Invites

test("5. Solana v3 cross-checked invite, Mainnet fail-closed, Devnet USDT refusal, 890880 rent floor, dust/caps & address checks", () => {
  const sk = note.generateSecretKey();

  // Valid attached v3 Solana SOL + USDC invites on devnet.
  for (const [asset, quote] of [["SOL", "890880"], ["USDC", "1500000"]]) {
    const solCode = solInv.encodeSolInvite(
      solInv.buildSolInvitation({
        network: "devnet",
        asset,
        program: SOL_PROGRAM_DEVNET,
        noid_micronoid: "10000",
        sol_amount_units: quote,
        bob_noid: BOB_NOID,
        bob_sol: SOL_MAKER_BOB,
      }),
      { pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET } },
    );
    const ev = ob.buildOrderEvent(
      {
        secret: sk,
        side: "buy-noid",
        chain: "sol",
        network: "devnet",
        asset,
        noid_micro: "10000",
        quote_units: quote,
        maker_noid: BOB_NOID,
        maker_quote_addr: SOL_MAKER_BOB,
        contract_version: 2,
        invite: solCode,
        now: NOW,
        powBits: 4,
      },
      { pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET } },
    );
    const parsed = ob.parseOrderEvent(ev, {
      now: NOW,
      minPowBits: 4,
      pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
    });
    assert.equal(parsed.ok, true, `${asset}: ${parsed.reason}`);
    assert.equal(parsed.order.invite, solCode);
  }

  // Valid attached v1 ETH invite on Sepolia.
  const ethCode = inv.encodeCode(
    makeSettings({
      role: "bob",
      contract: SEPOLIA_CONTRACT,
      contract_version: 2,
      amount_micronoid: "10000000",
      amount_wei: "1000000000000000",
      alice_noid: null,
      alice_eth: null,
      bob_eth: null,
    }),
    ETH_BOB_CHECK,
  );
  const evWithEthInv = ob.buildOrderEvent({
    ...makeOrderParams({ invite: ethCode, contract_version: 2 }),
    secret: sk,
    now: NOW,
    powBits: 4,
  });
  assert.equal(ob.parseOrderEvent(evWithEthInv, { now: NOW, minPowBits: 4 }).ok, true);

  // [MEDIUM-10] Solana Mainnet MUST fail closed unconditionally (even when opts.pinnedPrograms.mainnet is supplied!).
  for (const asset of ["SOL", "USDT", "USDC"]) {
    for (const overrideOpts of [
      {},
      { pinnedPrograms: { mainnet: SOL_PROGRAM_MAINNET_TEST } },
      { pinnedPrograms: { mainnet: solInv.SYSTEM_PROGRAM_ID_B58 } },
    ]) {
      assert.throws(
        () =>
          ob.previewOrder(
            {
              side: "buy-noid",
              chain: "sol",
              network: "mainnet",
              asset,
              noid_micro: "10000000",
              quote_units: "10000000",
              maker_noid: BOB_NOID,
              maker_quote_addr: SOL_MAKER_BOB,
            },
            overrideOpts,
          ),
        (e) => e instanceof ob.OrderbookError && e.code === "MAINNET_NOT_DEPLOYED",
      );
    }
  }
  // Invalid / reserved devnet pinnedPrograms override MUST be rejected.
  for (const badPin of [solInv.SYSTEM_PROGRAM_ID_B58, solInv.SPL_TOKEN_PROGRAM_ID_B58, "not-base58!"]) {
    assert.throws(
      () =>
        ob.previewOrder(
          {
            side: "buy-noid",
            chain: "sol",
            network: "devnet",
            asset: "SOL",
            noid_micro: "10000000",
            quote_units: "10000000",
            maker_noid: BOB_NOID,
            maker_quote_addr: SOL_MAKER_BOB,
          },
          { pinnedPrograms: { devnet: badPin } },
        ),
      /Invalid pinnedPrograms\.devnet/i,
    );
  }

  // USDT strictly refused on sol/devnet and sol/localnet (Solana USDT is mainnet-only).
  for (const [chain, network, addr] of [
    ["sol", "devnet", SOL_MAKER_BOB],
    ["sol", "localnet", SOL_MAKER_BOB],
  ]) {
    assert.throws(
      () =>
        ob.previewOrder({
          side: "buy-noid",
          chain,
          network,
          asset: "USDT",
          noid_micro: "10000000",
          quote_units: "1000000",
          maker_noid: BOB_NOID,
          maker_quote_addr: addr,
        }),
      /USDT is mainnet-only/i,
    );
  }

  // 890,880 lamport rent-exemption floor for native SOL.
  assert.throws(
    () =>
      ob.previewOrder({
        side: "buy-noid",
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        noid_micro: "10000000",
        quote_units: "890879",
        maker_noid: BOB_NOID,
        maker_quote_addr: SOL_MAKER_BOB,
      }),
    /890880/,
  );

  // Dust floor (< 10,000 micro-NOID) and caps (1 unit over).
  assert.throws(() => ob.previewOrder(makeOrderParams({ noid_micro: "9999" })), /dust floor/i);
  assert.throws(() => ob.previewOrder(makeOrderParams({ noid_micro: "20000001" })), /cap/i);
  assert.throws(() => ob.previewOrder(makeOrderParams({ quote_units: "10000000000000001" })), /cap/i);
  assert.throws(
    () => ob.previewOrder(makeOrderParams({ min_noid_micro: "9999" })),
    /min_noid_micro.*10000/i,
  );
  assert.throws(
    () => ob.previewOrder(makeOrderParams({ noid_micro: "100000", min_noid_micro: "100001" })),
    /cannot exceed noid_micro/i,
  );

  // Contract version enforcement: sol must be 2 only; eth allows 1 or 2.
  assert.throws(
    () =>
      ob.previewOrder({
        side: "buy-noid",
        chain: "sol",
        network: "devnet",
        asset: "SOL",
        noid_micro: "10000000",
        quote_units: "10000000",
        maker_noid: BOB_NOID,
        maker_quote_addr: SOL_MAKER_BOB,
        contract_version: 1,
      }),
    /contract_version/i,
  );
  assert.throws(() => ob.previewOrder(makeOrderParams({ contract_version: 3 })), /contract_version/i);

  // Off-curve PDA and reserved Solana pubkeys refused.
  for (const badSol of [
    SOL_OFF_CURVE_PDA,
    solInv.SYSTEM_PROGRAM_ID_B58,
    solInv.SPL_TOKEN_PROGRAM_ID_B58,
    solInv.DEVNET_USDC_MINT_B58,
    "SysvarC1ock11111111111111111111111111111111",
    SOL_PROGRAM_DEVNET,
  ]) {
    assert.throws(
      () =>
        ob.previewOrder(
          {
            side: "buy-noid",
            chain: "sol",
            network: "devnet",
            asset: "SOL",
            noid_micro: "10000000",
            quote_units: "10000000",
            maker_noid: BOB_NOID,
            maker_quote_addr: badSol,
          },
          { pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET } },
        ),
      /off the Ed25519 curve|reserved|System Program|program ID/i,
    );
  }

  // Bad ETH and Parano1d addresses refused.
  const badMixedCaseEth = ETH_BOB_CHECK.slice(0, 2) + (ETH_BOB_CHECK[2] === ETH_BOB_CHECK[2].toUpperCase() ? ETH_BOB_CHECK[2].toLowerCase() : ETH_BOB_CHECK[2].toUpperCase()) + ETH_BOB_CHECK.slice(3);
  for (const badEth of [
    "0x0000000000000000000000000000000000000000",
    SEPOLIA_CONTRACT,
    "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", // Sepolia USDC token contract
    badMixedCaseEth,
    "0x1234",
  ]) {
    assert.throws(() => ob.previewOrder(makeOrderParams({ maker_quote_addr: badEth })), /Ethereum|zero|HTLC|ERC-20/i);
  }
  for (const badNoid of [ZERO_NOID, BOB_NOID.toUpperCase(), "to1" + BOB_NOID.slice(2), BOB_NOID.slice(0, -1) + (BOB_NOID.endsWith("q") ? "p" : "q")]) {
    assert.throws(() => ob.previewOrder(makeOrderParams({ maker_noid: badNoid })), /Parano1d|all-zero/i);
  }
});

// ------------------------------------------------------------------ 6. Exact BigInt Price Sorting, Spread, Crossed Book & Market Reference

test("6. Exact BigInt 18-decimal Wei sorting, tie-breakers, midpoint, spread bps, crossed book & marketref deviationBps", () => {
  const mk = (side, noid, quote, createdAt, sk = note.generateSecretKey()) =>
    ob.buildOrderEvent({
      secret: sk,
      side,
      chain: "eth",
      network: "mainnet",
      asset: "ETH",
      noid_micro: noid,
      quote_units: quote,
      maker_noid: side === "buy-noid" ? BOB_NOID : ALICE_NOID,
      maker_quote_addr: side === "buy-noid" ? ETH_BOB_CHECK : ETH_ALICE_CHECK,
      contract_version: 2,
      now: createdAt,
      powBits: 4,
    });

  // 18-decimal precision test: these Wei values exceed 2^53 and collide in IEEE-754 double!
  assert.equal(Number("100000000000000001"), Number("100000000000000002"), "sanity: IEEE-754 double loses 1-wei precision");
  const bidWeiLow = mk("buy-noid", "1000000", "100000000000000001", NOW);
  const bidWeiHigh = mk("buy-noid", "1000000", "100000000000000002", NOW);
  // Same exact price as bidWeiHigh (2x amounts -> larger noid_micro wins tie-break!)
  const bidWeiHighBigger = mk("buy-noid", "2000000", "200000000000000004", NOW + 10);
  // Same price & size as bidWeiHighBigger, earlier created_at wins tie-break!
  const bidWeiHighBiggerEarlier = mk("buy-noid", "2000000", "200000000000000004", NOW - 10);

  // Asks: lowest price first, exact fractional precision (1/3 ETH vs 1/3.000001 ETH)
  const askHigher = mk("sell-noid", "3000000", "1000000000000000000", NOW); // 0.3333333333... ETH/NOID
  const askLower = mk("sell-noid", "3000001", "1000000000000000000", NOW); // slightly cheaper per NOID!

  const snap = ob.aggregateOrderbook(
    [bidWeiLow, bidWeiHigh, bidWeiHighBigger, bidWeiHighBiggerEarlier, askHigher, askLower],
    { chain: "eth", network: "mainnet", asset: "ETH", now: NOW + 20, minPowBits: 4 },
  );
  assert.equal(snap.rejected.length, 0);
  assert.deepEqual(
    snap.bids.map((b) => b.id),
    [bidWeiHighBiggerEarlier.id, bidWeiHighBigger.id, bidWeiHigh.id, bidWeiLow.id],
  );
  assert.deepEqual(
    snap.asks.map((a) => a.id),
    [askLower.id, askHigher.id],
  );
  assert.equal(snap.crossed, false);
  assert.equal(snap.totalBidNoidMicro, 6_000_000n);
  assert.equal(snap.totalAskNoidMicro, 6_000_001n);

  // Clean integer spread & midpoint + SafeTrade marketref integration on USDC pair
  // Ref: 1 NOID = 0.05 USDC -> refPriceScaled = 50_000n micro-USDC / NOID
  const refParsed = marketref.parse(
    {
      v: 1,
      generated_at: new Date(NOW * 1000).toISOString(),
      eth_usd: 2500,
      noid_usd: 0.05,
      noid_usd_venue: "SafeTrade",
      noid_volume_24h_usd: 50000,
      noid_price_ts: new Date(NOW * 1000).toISOString(),
      noid_price_stale: false,
    },
    NOW * 1000,
  );
  assert.equal(refParsed.ok, true);
  const refUsdc = ob.refPriceFromMarketRef(refParsed.ref, { asset: "USDC", nowMs: NOW * 1000 });
  assert.equal(refUsdc.ok, true);
  assert.equal(refUsdc.refPriceScaled, 50_000n);
  const refEth = ob.refPriceFromMarketRef(refParsed.ref, { asset: "ETH", nowMs: NOW * 1000 });
  assert.equal(refEth.ok, true);
  assert.equal(refEth.refPriceScaled, 20_000_000_000_000n); // 0.05 / 2500 = 0.00002 ETH = 2e13 wei

  const mkUsdc = (side, noid, quote) =>
    ob.buildOrderEvent({
      secret: note.generateSecretKey(),
      side,
      chain: "eth",
      network: "mainnet",
      asset: "USDC",
      noid_micro: noid,
      quote_units: quote,
      maker_noid: side === "buy-noid" ? BOB_NOID : ALICE_NOID,
      maker_quote_addr: side === "buy-noid" ? ETH_BOB_CHECK : ETH_ALICE_CHECK,
      now: NOW,
      powBits: 4,
    });

  // Bid at 0.0495 USDC/NOID (-100 bps, on-market)
  const bidOn = mkUsdc("buy-noid", "100000000", "4950000");
  // Bid at 0.0300 USDC/NOID (-4000 bps, off-market > 2000 bps)
  const bidOff = mkUsdc("buy-noid", "100000000", "3000000");
  // Ask at 0.0505 USDC/NOID (+100 bps, on-market)
  const askOn = mkUsdc("sell-noid", "100000000", "5050000");
  // Ask at 0.0700 USDC/NOID (+4000 bps, off-market > 2000 bps)
  const askOff = mkUsdc("sell-noid", "100000000", "7000000");

  const usdcSnap = ob.aggregateOrderbook([bidOn, bidOff, askOn, askOff], {
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    now: NOW,
    minPowBits: 4,
    refPriceScaled: refUsdc.refPriceScaled,
    warnDeviationBps: 2000,
  });
  assert.equal(usdcSnap.bestBid.id, bidOn.id);
  assert.equal(usdcSnap.bestAsk.id, askOn.id);
  assert.equal(usdcSnap.midPriceScaled, 50_000n);
  assert.equal(usdcSnap.spreadBps, 200); // (50500 - 49500) / 50000 = 2.00% = 200 bps
  assert.equal(usdcSnap.crossed, false);
  assert.equal(usdcSnap.bids[0].deviationBps, -100);
  assert.equal(usdcSnap.bids[0].offMarket, false);
  assert.equal(usdcSnap.bids[1].deviationBps, -4000);
  assert.equal(usdcSnap.bids[1].offMarket, true);
  assert.equal(usdcSnap.asks[0].deviationBps, 100);
  assert.equal(usdcSnap.asks[0].offMarket, false);
  assert.equal(usdcSnap.asks[1].deviationBps, 4000);
  assert.equal(usdcSnap.asks[1].offMarket, true);
  assert.equal(usdcSnap.staleOrOffMarketCount, 2);

  // Crossed book detection: locked (bid === ask) and inverted (bid > ask).
  const bid50 = mkUsdc("buy-noid", "100000000", "5000000");
  const ask50 = mkUsdc("sell-noid", "100000000", "5000000");
  const locked = ob.aggregateOrderbook([bid50, ask50], {
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    now: NOW,
    minPowBits: 4,
  });
  assert.equal(locked.crossed, true);
  assert.equal(locked.spreadBps, 0);

  const bid51 = mkUsdc("buy-noid", "100000000", "5100000");
  const ask49 = mkUsdc("sell-noid", "100000000", "4900000");
  const inverted = ob.aggregateOrderbook([bid51, ask49], {
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    now: NOW,
    minPowBits: 4,
  });
  assert.equal(inverted.crossed, true);
  assert.equal(inverted.spreadBps, -400);
});

// ------------------------------------------------------------------ 7. Adversarial Parsing & Validation Tests

test("7. Adversarial events: forged sig, bad PoW, unknown/dup/proto tags, oversize > 4096 B, bad timestamps, note bidi/invite, invite mismatch", () => {
  const sk = note.generateSecretKey();
  const goodEv = ob.buildOrderEvent({ ...makeOrderParams(), secret: sk, now: NOW, powBits: 4 });
  assert.equal(ob.parseOrderEvent(goodEv, { now: NOW, minPowBits: 4 }).ok, true);

  // 7a. Forged Schnorr signature (flip last hex char)
  const forgedSig = {
    ...goodEv,
    sig: goodEv.sig.slice(0, -1) + (goodEv.sig.endsWith("0") ? "1" : "0"),
  };
  assert.equal(ob.parseOrderEvent(forgedSig, { now: NOW, minPowBits: 4 }).ok, false);

  // 7b. Tampered tag after signing
  const tamperedTag = {
    ...goodEv,
    tags: goodEv.tags.map((t) => (t[0] === "noid_micro" ? ["noid_micro", "9999999"] : t)),
  };
  assert.equal(ob.parseOrderEvent(tamperedTag, { now: NOW, minPowBits: 4 }).ok, false);

  // 7c. Insufficient PoW / missing nonce / forged low target
  const noPow = note.finalizeEvent(
    { kind: ob.ORDERBOOK_KIND, created_at: NOW, tags: goodEv.tags.filter((t) => t[0] !== "nonce"), content: "" },
    sk,
  );
  assert.equal(ob.parseOrderEvent(noPow, { now: NOW, minPowBits: 4 }).ok, false);

  const lowTarget = buildSignedRaw(
    sk,
    { kind: ob.ORDERBOOK_KIND, created_at: NOW, tags: goodEv.tags.filter((t) => t[0] !== "nonce"), content: "" },
    2,
  );
  assert.equal(ob.parseOrderEvent(lowTarget, { now: NOW, minPowBits: 4 }).ok, false);

  // 7d. Unknown tag, duplicate tag, prototype-pollution tag, non-empty content
  const baseTags = goodEv.tags.filter((t) => t[0] !== "nonce");
  for (const extraTag of [
    ["evil", "1"],
    ["side", "buy-noid"], // duplicate
    ["__proto__", "polluted"],
    ["constructor", "x"],
    ["prototype", "y"],
    ["min_noid_micro", ""], // empty string tag
    ["invite", ""], // empty string invite tag
  ]) {
    const ev = buildSignedRaw(
      sk,
      { kind: ob.ORDERBOOK_KIND, created_at: NOW, tags: [...baseTags, extraTag], content: "" },
      4,
    );
    const res = ob.parseOrderEvent(ev, { now: NOW, minPowBits: 4 });
    assert.equal(res.ok, false, `must reject tag ${JSON.stringify(extraTag)}`);
  }
  assert.equal(({}).polluted, undefined);

  const nonEmptyContent = buildSignedRaw(
    sk,
    { kind: ob.ORDERBOOK_KIND, created_at: NOW, tags: baseTags, content: "smuggled" },
    4,
  );
  assert.equal(ob.parseOrderEvent(nonEmptyContent, { now: NOW, minPowBits: 4 }).ok, false);

  // 7e. Prototype-pollution params object rejected
  const protoParams = JSON.parse(JSON.stringify(makeOrderParams()).replace("{", '{"__proto__":{"polluted":true},'));
  assert.throws(() => ob.previewOrder(protoParams), /Forbidden key|prototype/i);
  assert.equal(({}).polluted, undefined);

  // 7f. Oversize > 4096 bytes rejected
  const hugeEv = {
    ...goodEv,
    tags: [...baseTags, ["note", "a".repeat(4100)]],
  };
  const hugeRes = ob.parseOrderEvent(hugeEv, { now: NOW, minPowBits: 4 });
  assert.equal(hugeRes.ok, false);
  assert.match(hugeRes.reason, /4096/);

  // 7g. Timestamp attacks: expired, future-dated, overly-long expiry, expiration <= created_at, created_at = 0
  assert.equal(ob.parseOrderEvent(goodEv, { now: NOW + ob.MAX_EXPIRY_S, minPowBits: 4 }).ok, false); // expired
  assert.equal(ob.parseOrderEvent(goodEv, { now: NOW - 301, minPowBits: 4, clockSkewS: 300 }).ok, false); // future
  const tooLongExp = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: baseTags.map((t) => (t[0] === "expiration" ? ["expiration", String(NOW + ob.MAX_EXPIRY_S + 301)] : t)),
      content: "",
    },
    4,
  );
  assert.equal(ob.parseOrderEvent(tooLongExp, { now: NOW, minPowBits: 4, clockSkewS: 300 }).ok, false);

  const expBeforeCreated = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: baseTags.map((t) => (t[0] === "expiration" ? ["expiration", String(NOW)] : t)),
      content: "",
    },
    4,
  );
  assert.equal(ob.parseOrderEvent(expBeforeCreated, { now: NOW - 10, minPowBits: 4 }).ok, false);

  // 7h. Bidi / control char sanitization in notes + hidden no1dinv1: refusal + 120-char cap
  assert.equal(ob.cleanOrderNote("  hi\u202e\u200b\n\tthere  "), "hi there");
  assert.equal(ob.cleanOrderNote("a\u0301\u0301\u0301\u0301"), "a\u0301\u0301");
  assert.equal(ob.cleanOrderNote("x".repeat(120)), "x".repeat(120));
  assert.throws(() => ob.cleanOrderNote("x".repeat(121)), /120 characters/);
  for (const sneaky of ["no1dinv1:abc", "NO1DINV1:xyz", "no1d\u200binv1:xyz", "no1dinv\u202e1:xyz"]) {
    assert.throws(() => ob.cleanOrderNote(sneaky), /invitation code/i);
  }
  // Even a raw untrusted event carrying bidi RLO in `note` has bidi stripped on parse!
  const rawBidiNoteEv = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: baseTags.map((t) => (t[0] === "note" ? ["note", "safe\u202e\u200b note"] : t)),
      content: "",
    },
    4,
  );
  const bidiParsed = ob.parseOrderEvent(rawBidiNoteEv, { now: NOW, minPowBits: 4 });
  assert.equal(bidiParsed.ok, true, bidiParsed.reason);
  assert.equal(bidiParsed.order.note, "safe note");
  assert.equal(bidiParsed.order.note.includes("\u202e"), false);

  // 7i. Invite term mismatches (side, network, asset, amounts, addresses, contract_version)
  const solCode = solInv.encodeSolInvite(
    solInv.buildSolInvitation({
      network: "devnet",
      asset: "SOL",
      program: SOL_PROGRAM_DEVNET,
      noid_micronoid: "10000000",
      sol_amount_units: "100000000",
      bob_noid: BOB_NOID,
      bob_sol: SOL_MAKER_BOB,
    }),
  );
  const solBase = {
    side: "buy-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: "10000000",
    quote_units: "100000000",
    maker_noid: BOB_NOID,
    maker_quote_addr: SOL_MAKER_BOB,
    contract_version: 2,
    invite: solCode,
  };
  assert.ok(ob.previewOrder(solBase).digest);
  const badVariants = [
    { ...solBase, side: "sell-noid" }, // Bob invite on Alice ask
    { ...solBase, network: "localnet" }, // network mismatch
    { ...solBase, asset: "USDC", quote_units: "1000000" }, // asset mismatch
    { ...solBase, noid_micro: "10000001" }, // amount mismatch
    { ...solBase, quote_units: "100000001" }, // quote mismatch
    { ...solBase, maker_noid: ALICE_NOID }, // noid addr mismatch
    { ...solBase, maker_quote_addr: SOL_MAKER_ALICE }, // sol addr mismatch
  ];
  for (const variant of badVariants) {
    assert.throws(
      () => ob.previewOrder(variant),
      (e) =>
        e instanceof ob.OrderbookError &&
        (e.code === "INVITE_MISMATCH" || e.code === "INVITE_SIDE_MISMATCH") &&
        /does not match|only valid on buy-noid/i.test(e.message),
    );
  }

  // Raw signed Nostr event with mismatched `invite` tag is also rejected by `parseOrderEvent`!
  const rawMismatchInvite = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: [
        ["d", ob.newOrderId()],
        ["t", ob.ORDERBOOK_TAG],
        ["side", "buy-noid"],
        ["chain", "sol"],
        ["network", "devnet"],
        ["asset", "SOL"],
        ["status", "open"],
        ["expiration", String(NOW + 3600)],
        ["contract_version", "2"],
        ["noid_micro", "10000001"], // 1 micro-NOID off from solCode!
        ["quote_units", "100000000"],
        ["maker_noid", BOB_NOID],
        ["maker_quote_addr", SOL_MAKER_BOB],
        ["invite", solCode],
      ],
      content: "",
    },
    4,
  );
  const rawMismatchRes = ob.parseOrderEvent(rawMismatchInvite, { now: NOW, minPowBits: 4 });
  assert.equal(rawMismatchRes.ok, false);
  assert.match(rawMismatchRes.reason, /does not match/i);

  // Raw signed tombstone carrying forbidden open-only tags (`noid_micro`, `invite`, `note`) is rejected!
  const dirtyTomb = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: [
        ["d", ob.newOrderId()],
        ["t", ob.ORDERBOOK_TAG],
        ["side", "buy-noid"],
        ["chain", "eth"],
        ["network", "sepolia"],
        ["asset", "ETH"],
        ["status", "closed"],
        ["expiration", String(NOW + 3600)],
        ["contract_version", "2"],
        ["note", "should not be on tombstone"],
      ],
      content: "",
    },
    4,
  );
  assert.equal(ob.parseOrderEvent(dirtyTomb, { now: NOW, minPowBits: 4 }).ok, false);

  // Raw signed event with created_at = 0 or wrong kind is rejected!
  const zeroTs = buildSignedRaw(
    sk,
    { kind: ob.ORDERBOOK_KIND, created_at: 0, tags: baseTags, content: "" },
    4,
  );
  assert.equal(ob.parseOrderEvent(zeroTs, { now: NOW, minPowBits: 4 }).ok, false);

  const wrongKind = buildSignedRaw(
    sk,
    { kind: 1, created_at: NOW, tags: baseTags, content: "" },
    4,
  );
  assert.equal(ob.parseOrderEvent(wrongKind, { now: NOW, minPowBits: 4 }).ok, false);

  // Legacy event carrying an unpinned ETH contract is rejected!
  const unpinnedEthCode = inv.encodeCode(
    makeSettings({
      role: "bob",
      contract: "0x" + "ab".repeat(20),
      amount_micronoid: "10000000",
      amount_wei: "1000000000000000",
      alice_noid: null,
      alice_eth: null,
      bob_eth: null,
    }),
    BOB_ETH,
  );
  const rawUnpinnedLegacy = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: [
        ["d", ob.newOrderId()],
        ["t", ob.LEGACY_BOARD_TAG],
        ["expiration", String(NOW + 3600)],
        ["status", "open"],
        ["invite", unpinnedEthCode],
      ],
      content: "",
    },
    4,
  );
  assert.equal(ob.parseAnyBoardEvent(rawUnpinnedLegacy, { now: NOW, minPowBits: 4 }).ok, false);
});

// ------------------------------------------------------------------ 8. NIP-33 Replacement, NIP-09 Deletion, Tombstone Immunity, Sybil Cap & Pruning

test("8. NIP-33 replacement & id tie-break, NIP-09 owner vs forged deletion, closed tombstone immunity, Sybil cap & expiry pruning", () => {
  const skOwner = note.generateSecretKey();
  const pubOwner = note.getPublicKey(skOwner);
  const skAttacker = note.generateSecretKey();
  const d = ob.newOrderId();

  // 8a. NIP-33 replacement: newer created_at wins regardless of arrival order; same-second tie-break uses smallest id.
  const openT1 = ob.buildOrderEvent({ ...makeOrderParams({ quote_units: "1000000000000000" }), secret: skOwner, d, now: NOW, powBits: 4 });
  const openT2 = ob.buildOrderEvent({ ...makeOrderParams({ quote_units: "2000000000000000" }), secret: skOwner, d, now: NOW + 10, powBits: 4 });

  // Arrival order [T2, T1] still picks T2!
  const bookOrder = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 10 });
  bookOrder.ingestMany([openT2, openT1]);
  assert.equal(bookOrder.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids[0].id, openT2.id);

  // Same-second tie-break: build two distinct events at exact same `created_at` and verify smaller `id` wins both orders.
  const sameA = ob.buildOrderEvent({ ...makeOrderParams({ note: "alpha" }), secret: skOwner, d, now: NOW + 20, powBits: 4 });
  const sameB = ob.buildOrderEvent({ ...makeOrderParams({ note: "beta" }), secret: skOwner, d, now: NOW + 20, powBits: 4 });
  assert.notEqual(sameA.id, sameB.id);
  const wantWinner = sameA.id < sameB.id ? sameA.id : sameB.id;
  for (const seq of [[sameA, sameB], [sameB, sameA]]) {
    const snap = ob.aggregateOrderbook(seq, { chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 20, minPowBits: 4 });
    assert.equal(snap.bids.length, 1);
    assert.equal(snap.bids[0].id, wantWinner);
  }

  // 8b. NIP-09 forged deletion by attacker is completely ignored!
  const forgedDelE = note.finalizeEvent(
    {
      kind: ob.DELETE_KIND,
      created_at: NOW + 30,
      tags: [["e", openT1.id], ["a", `${ob.ORDERBOOK_KIND}:${pubOwner}:${d}`], ["k", String(ob.ORDERBOOK_KIND)]],
      content: "forged",
    },
    skAttacker,
  );
  const bookDel = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 30 });
  bookDel.ingest(openT1);
  bookDel.ingest(forgedDelE);
  assert.equal(bookDel.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids.length, 1);

  // 8c. NIP-09 older deletion (created_at < target) does NOT delete newer open offer; newer owner deletion DOES!
  const oldDel = ob.buildOrderDeleteEvent({ secret: skOwner, pub: pubOwner, d, ids: [openT2.id], now: NOW + 5 });
  bookDel.ingest(openT2);
  bookDel.ingest(oldDel);
  assert.equal(bookDel.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids.length, 1);

  const validDel = ob.buildOrderDeleteEvent({ secret: skOwner, pub: pubOwner, d, ids: [openT2.id], now: NOW + 30 });
  bookDel.ingest(validDel);
  assert.equal(bookDel.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids.length, 0);

  // Out-of-order deletion arriving BEFORE the open event still suppresses it!
  const bookPreDel = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 30 });
  bookPreDel.ingest(validDel);
  bookPreDel.ingest(openT1);
  assert.equal(bookPreDel.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids.length, 0);

  // 8d. Closed tombstone immunity: NIP-09 deletion NEVER strips a closed tombstone from suppressing older open notes!
  const dClosed = ob.newOrderId();
  const openOld = ob.buildOrderEvent({ ...makeOrderParams(), secret: skOwner, d: dClosed, now: NOW, expirySeconds: 7200, powBits: 4 });
  const openMid = ob.buildOrderEvent({ ...makeOrderParams(), secret: skOwner, d: dClosed, now: NOW + 50, expirySeconds: 7200, powBits: 4 });
  const closedTomb = ob.buildOrderEvent({
    secret: skOwner,
    d: dClosed,
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    status: "closed",
    now: NOW + 100,
    expirySeconds: 600,
    powBits: 4,
  });
  // Even an explicit deletion naming BOTH `a` AND `closedTomb.id` cannot let `openOld` or `openMid` resurrect!
  const delTargetingTomb = ob.buildOrderDeleteEvent({
    secret: skOwner,
    pub: pubOwner,
    d: dClosed,
    ids: [openOld.id, openMid.id, closedTomb.id],
    now: NOW + 120,
  });
  const bookImmune = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 120 });
  bookImmune.ingestMany([openOld, closedTomb, delTargetingTomb]);
  // Replayed older open event (and even after pruning at NOW + 1000 while openOld hasn't expired yet) stays suppressed!
  bookImmune.prune(NOW + 1000);
  bookImmune.ingest(openMid, { now: NOW + 1000 });
  bookImmune.ingest(openOld, { now: NOW + 1000 });
  assert.equal(bookImmune.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 1000 }).bids.length, 0);

  // 8e. Per-pubkey Sybil spam cap (default 12) + deterministic order independence
  const skSybil = note.generateSecretKey();
  const sybilEvents = [];
  for (let i = 0; i < 20; i++) {
    sybilEvents.push(
      ob.buildOrderEvent({
        ...makeOrderParams({ quote_units: String(1_000_000_000_000_000n + BigInt(i)) }),
        secret: skSybil,
        now: NOW + i,
        powBits: 4,
      }),
    );
  }
  const honestEv = ob.buildOrderEvent({ ...makeOrderParams(), secret: note.generateSecretKey(), now: NOW, powBits: 4 });
  const snapFwd = ob.aggregateOrderbook([...sybilEvents, honestEv], {
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    now: NOW + 30,
    minPowBits: 4,
  });
  const snapRev = ob.aggregateOrderbook([...sybilEvents.slice().reverse(), honestEv], {
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    now: NOW + 30,
    minPowBits: 4,
  });
  assert.equal(snapFwd.bids.length, 13); // 12 from Sybil + 1 from honest pubkey
  assert.deepEqual(snapFwd.bids.map((b) => b.id), snapRev.bids.map((b) => b.id));

  // 8f. Expiry pruning
  const bookExp = ob.createOrderbook({ minPowBits: 4, now: () => NOW });
  const shortEv = ob.buildOrderEvent({ ...makeOrderParams(), secret: note.generateSecretKey(), now: NOW, expirySeconds: 60, powBits: 4 });
  bookExp.ingest(shortEv);
  assert.equal(bookExp.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 59 }).bids.length, 1);
  assert.equal(bookExp.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 60 }).bids.length, 0);
  assert.equal(bookExp.prune(NOW + 60), 1);
});

// ------------------------------------------------------------------ 9. Preview, Digest & createOrderbookPoster Lifecycle + Key Zeroization

test("9. previewOrder, digestOrder, and createOrderbookPoster atomic 0600 sidecar, confirm gate, key zeroization & full lifecycle", async () => {
  const dir = tmpDir();
  const clock = { now: NOW };
  const sent = [];
  let sidecarExistedBeforePublish = false;

  const poster = ob.createOrderbookPoster({
    publish: async (ev) => {
      // Verify sidecar was atomically persisted BEFORE publish ran!
      if (sent.length === 0) {
        const p = path.join(dir, ob.ORDERBOOK_FILE);
        sidecarExistedBeforePublish = fs.existsSync(p);
      }
      sent.push(ev);
      return { accepted: 3, total: 3 };
    },
    now: () => clock.now,
    powBits: 4,
  });

  // Preview lines check (both Buy NOID and Sell NOID + freeze warning on USDC)
  const orderBuy = {
    side: "buy-noid",
    chain: "sol",
    network: "devnet",
    asset: "USDC",
    noid_micro: "10000000",
    quote_units: "500000",
    min_noid_micro: "1000000",
    maker_noid: BOB_NOID,
    maker_quote_addr: SOL_MAKER_BOB,
    note: "evenings UTC",
    markTaken: true,
  };
  const pvBuy = ob.previewOrder(orderBuy);
  const lineMap = Object.fromEntries(pvBuy.lines.map((l) => [l.k, l.v]));
  assert.equal(lineMap["Side"], "Buy NOID");
  assert.equal(lineMap["Network"], "Solana Devnet (testnet)");
  assert.equal(lineMap["You give"], "0.5 USDC");
  assert.equal(lineMap["You get"], "10 NOID");
  assert.equal(lineMap["Minimum fill"], "1 NOID");
  assert.equal(lineMap["Price"], "0.05 USDC per NOID");
  assert.equal(lineMap["Contract version"], "v2");
  assert.equal(lineMap["Your NOID address"], BOB_NOID);
  assert.equal(lineMap["Your USDC address"], SOL_MAKER_BOB);
  assert.equal(lineMap["Note"], "evenings UTC");
  assert.equal(lineMap["Marked taken"], "automatically when funding is seen");
  assert.equal(lineMap["Stays up"], "24h");
  assert.equal(pvBuy.warnings.length, 1);
  assert.match(pvBuy.warnings[0], /Circle.*freeze authority/i);

  const pvSell = ob.previewOrder(makeOrderParams({ side: "sell-noid", maker_noid: ALICE_NOID, maker_quote_addr: ETH_ALICE_CHECK }));
  const sellMap = Object.fromEntries(pvSell.lines.map((l) => [l.k, l.v]));
  assert.equal(sellMap["Side"], "Sell NOID");
  assert.equal(sellMap["You give"], "10 NOID");
  assert.equal(sellMap["You get"], "0.001 ETH");

  // Digest changes when any field changes
  assert.notEqual(pvBuy.digest, ob.previewOrder({ ...orderBuy, note: "other" }).digest);
  assert.notEqual(pvBuy.digest, ob.previewOrder({ ...orderBuy, quote_units: "500001" }).digest);
  assert.notEqual(pvBuy.digest, ob.previewOrder({ ...orderBuy, markTaken: false }).digest);

  // Refuses missing or mismatched confirm BEFORE touching disk or network
  for (const badConfirm of [undefined, "", "0".repeat(32), pvSell.digest]) {
    await assert.rejects(
      () => poster.post({ dir, order: orderBuy, confirm: badConfirm }),
      (e) => e.status === 409 && e.code === "CONFIRM_MISMATCH",
    );
  }
  assert.equal(sent.length, 0);
  assert.equal(fs.existsSync(path.join(dir, ob.ORDERBOOK_FILE)), false);

  // Spy on note.generateSecretKey to prove the ephemeral key Buffer is zeroed in `finally`!
  const realGen = note.generateSecretKey;
  let capturedBuf = null;
  note.generateSecretKey = () => {
    capturedBuf = realGen();
    return capturedBuf;
  };
  let view1;
  try {
    view1 = await poster.post({ dir, order: orderBuy, confirm: pvBuy.digest });
  } finally {
    note.generateSecretKey = realGen;
  }

  assert.ok(capturedBuf instanceof Buffer && capturedBuf.length === 32);
  assert.equal(capturedBuf.every((b) => b === 0), true, "ephemeral secret key Buffer must be zeroed in finally");
  assert.equal(sidecarExistedBeforePublish, true, "sidecar must be written before publish");
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(dir, ob.ORDERBOOK_FILE)).mode & 0o077, 0, "sidecar must be 0600 owner-only");
  }

  // `view()` NEVER exposes private key!
  const rawState = ob.readOrderbookState(dir);
  assert.ok(note.isHex64(rawState.secret));
  assert.equal(JSON.stringify(view1).includes(rawState.secret), false);
  assert.equal(JSON.stringify(poster.view(dir)).includes(rawState.secret), false);
  assert.equal(view1.status, "open");
  assert.equal(view1.published_status, "open");

  // Duplicate post while active is refused.
  await assert.rejects(
    () => poster.post({ dir, order: orderBuy, confirm: pvBuy.digest }),
    (e) => e.status === 409 && e.code === "ALREADY_OPEN",
  );

  // Republish -> setStatus("taken") -> setStatus("closed", { withdraw: true })
  clock.now = NOW + 60;
  const viewRepub = await poster.republish({ dir });
  assert.equal(viewRepub.status, "open");
  assert.equal(sent.length, 2);

  clock.now = NOW + 120;
  const viewTaken = await poster.setStatus({ dir, status: "taken" });
  assert.equal(viewTaken.status, "taken");
  assert.equal(sent.length, 3);

  clock.now = NOW + 180;
  const viewClosed = await poster.setStatus({ dir, status: "closed", withdraw: true });
  assert.equal(viewClosed.status, "closed");
  assert.equal(viewClosed.withdraw_requested, true);
  assert.match(viewClosed.delete_line, /3 of 3/);
  assert.equal(sent.length, 5); // open, republish, taken, closed, kind:5 delete

  const [evOpen, evRepub, evTaken, evClosed, evDel] = sent;
  // All 4 order events parse cleanly and use the same ephemeral pubkey & d.
  for (const ev of [evOpen, evRepub, evTaken, evClosed]) {
    const r = ob.parseOrderEvent(ev, { now: clock.now, minPowBits: 4 });
    assert.equal(r.ok, true, r.reason);
    assert.equal(ev.pubkey, rawState.pub);
  }
  // Taken and closed tombstones carry no amounts, addresses, invite, or note.
  for (const tomb of [evTaken, evClosed]) {
    assert.equal(tomb.tags.some((t) => ["noid_micro", "quote_units", "maker_noid", "maker_quote_addr", "invite", "note"].includes(t[0])), false);
  }
  // NIP-09 deletion names prior open/repub/taken ids and NEVER includes the closed tombstone id!
  assert.equal(evDel.kind, ob.DELETE_KIND);
  const delEIds = evDel.tags.filter((t) => t[0] === "e").map((t) => t[1]);
  assert.deepEqual(delEIds, [evOpen.id, evRepub.id, evTaken.id]);
  assert.equal(delEIds.includes(evClosed.id), false);

  // Aggregator fed the entire history (even reversed!) produces 0 live bids.
  const finalSnap = ob.aggregateOrderbook(sent.slice().reverse(), {
    chain: "sol",
    network: "devnet",
    asset: "USDC",
    now: clock.now,
    minPowBits: 4,
  });
  assert.equal(finalSnap.bids.length, 0);

  // Cannot mark taken after closed.
  await assert.rejects(
    () => poster.setStatus({ dir, status: "taken" }),
    (e) => e.status === 409 && e.code === "ALREADY_CLOSED",
  );
});

// ------------------------------------------------------------------ 10. Poster Failure Resilience, Key Zeroization on Throw, Marketref Edge Cases & Filters

test("10. Poster zeroes key even when publish throws, supports flat post args, marketref gates, and orderbookFilters", async () => {
  const dir = tmpDir();
  const poster = ob.createOrderbookPoster({
    publish: async () => {
      throw new Error("relay unreachable");
    },
    now: () => NOW,
    powBits: 4,
  });

  const params = makeOrderParams({ side: "sell-noid", maker_noid: ALICE_NOID, maker_quote_addr: ETH_ALICE_CHECK });
  const pv = ob.previewOrder(params);

  const realGen = note.generateSecretKey;
  let captured = null;
  note.generateSecretKey = () => {
    captured = realGen();
    return captured;
  };
  let view;
  try {
    // Flat arguments form: { dir, ...params, confirm }
    view = await poster.post({ dir, ...params, confirm: pv.digest });
  } finally {
    note.generateSecretKey = realGen;
  }

  assert.ok(captured instanceof Buffer && captured.every((b) => b === 0), "key buffer zeroed even when publish throws");
  assert.equal(view.status, "open");
  assert.equal(view.published_status, null);
  assert.equal(view.pending, true);
  assert.equal(view.accepted, 0);
  assert.match(view.error, /relay unreachable/);
  assert.equal(JSON.stringify(view).includes(ob.readOrderbookState(dir).secret), false);

  // Market reference edge cases (SOL, stale, expired, low volume, source stale)
  const baseRef = {
    v: 1,
    generated_at: new Date(NOW * 1000).toISOString(),
    eth_usd: 2500,
    noid_usd: 0.05,
    noid_usd_venue: "SafeTrade",
    noid_volume_24h_usd: 25000,
    noid_price_ts: new Date(NOW * 1000).toISOString(),
    noid_price_stale: false,
  };
  const parsedRef = marketref.parse(baseRef, NOW * 1000).ref;
  const solRef = ob.refPriceFromMarketRef(parsedRef, { asset: "SOL", solUsd: "200", nowMs: NOW * 1000 });
  assert.equal(solRef.ok, true);
  assert.equal(solRef.refPriceScaled, 250_000n); // 0.05 / 200 = 0.00025 SOL = 250,000 lamports
  assert.equal(solRef.stale, false);

  // 45 minutes old -> stale: true (still returns refPriceScaled for caller awareness)
  const staleRef = ob.refPriceFromMarketRef(parsedRef, { asset: "USDC", nowMs: NOW * 1000 + 45 * 60 * 1000 });
  assert.equal(staleRef.ok, true);
  assert.equal(staleRef.stale, true);

  // > 6h old -> rejected
  assert.equal(
    ob.refPriceFromMarketRef(parsedRef, { asset: "USDC", nowMs: NOW * 1000 + 7 * 3600 * 1000 }).ok,
    false,
  );
  // Low volume -> rejected
  assert.equal(
    ob.refPriceFromMarketRef({ ...parsedRef, volume: 9999 }, { asset: "USDC", nowMs: NOW * 1000 }).ok,
    false,
  );
  // Source stale -> rejected
  assert.equal(
    ob.refPriceFromMarketRef({ ...parsedRef, noid_stale: true }, { asset: "USDC", nowMs: NOW * 1000 }).ok,
    false,
  );

  // orderbookFilters shape
  const filters = ob.orderbookFilters({ now: NOW });
  assert.equal(filters.length, 2);
  assert.deepEqual(filters[0].kinds, [ob.ORDERBOOK_KIND]);
  assert.deepEqual(filters[0]["#t"], [ob.ORDERBOOK_TAG, ob.LEGACY_BOARD_TAG]);
  assert.deepEqual(filters[1].kinds, [ob.DELETE_KIND]);
  assert.deepEqual(filters[1]["#k"], [String(ob.ORDERBOOK_KIND)]);
});

// ------------------------------------------------------------------ 11. Audit [HIGH-6]: Taken Tombstone Prune Retention

test("11. [HIGH-6] prune() retains taken tombstones until full 24h+skew suppression window expires (prevents replay resurrection)", () => {
  const sk = note.generateSecretKey();
  const d = ob.newOrderId();
  const openEv = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: sk,
    d,
    now: NOW,
    expirySeconds: 7200,
    powBits: 4,
  });
  const takenTomb = ob.buildOrderEvent({
    secret: sk,
    d,
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    status: "taken",
    now: NOW + 100,
    expirySeconds: 600, // expires at NOW + 700, well before openEv's NOW + 7200!
    powBits: 4,
  });

  const book = ob.createOrderbook({ minPowBits: 4, clockSkewS: 300, now: () => NOW + 100 });
  book.ingestMany([openEv, takenTomb]);

  // At NOW + 1000, takenTomb's own expiration (NOW + 700) has passed, while openEv is still unexpired (NOW + 7200).
  // prune() MUST retain takenTomb so replaying openEv cannot resurrect it!
  assert.equal(book.prune(NOW + 1000), 0);
  book.ingest(openEv, { now: NOW + 1000 });
  const snap = book.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 1000 });
  assert.equal(snap.bids.length, 0);

  // Once past takenTomb.created_at + MAX_EXPIRY_S + clockSkewS, openEv is mathematically expired and prune() evicts takenTomb.
  const pastWindow = NOW + 100 + ob.MAX_EXPIRY_S + 300;
  assert.equal(book.prune(pastWindow), 1);
  assert.equal(book.stats().slots, 0);
});

// ------------------------------------------------------------------ 12. Audit [HIGH-7]: Bounded Memory, Deletion Pruning & Validation

test("12. [HIGH-7] NIP-09 deletion k=32871 + 25-ref cap + expiry pruning + hard maxSlots/maxSlotsPerPubkey/maxDeletions caps", () => {
  const sk = note.generateSecretKey();
  const pub = note.getPublicKey(sk);
  const d = ob.newOrderId();
  const book = ob.createOrderbook({ minPowBits: 4, clockSkewS: 300, now: () => NOW });

  // Unrelated kind:5 deletion missing ["k", "32871"] is rejected.
  const delNoK = note.finalizeEvent(
    { kind: ob.DELETE_KIND, created_at: NOW, tags: [["a", `${ob.ORDERBOOK_KIND}:${pub}:${d}`]], content: "" },
    sk,
  );
  const resNoK = book.ingest(delNoK);
  assert.equal(resNoK.ok, false);
  assert.match(resNoK.reason, /k.*32871/i);

  // Deletion with > 25 e/a references is rejected.
  const tooManyETags = Array.from({ length: 26 }, (_, i) => ["e", i.toString(16).padStart(64, "0")]);
  const delTooMany = note.finalizeEvent(
    { kind: ob.DELETE_KIND, created_at: NOW, tags: [...tooManyETags, ["k", String(ob.ORDERBOOK_KIND)]], content: "" },
    sk,
  );
  const resTooMany = book.ingest(delTooMany);
  assert.equal(resTooMany.ok, false);
  assert.match(resTooMany.reason, /25/);

  // Already-expired deletion (created_at + MAX_EXPIRY_S + clockSkewS <= now) is rejected.
  const ancientDel = ob.buildOrderDeleteEvent({ secret: sk, pub, d, ids: ["a".repeat(64)], now: NOW });
  assert.equal(book.ingest(ancientDel, { now: NOW + ob.MAX_EXPIRY_S + 300 }).ok, false);

  // Valid deletion is ingested, then evicted by prune() once its suppression window passes.
  assert.equal(book.ingest(ancientDel, { now: NOW }).ok, true);
  assert.equal(book.stats().aDeletions, 1);
  assert.equal(book.stats().eDeletions, 1);
  assert.equal(book.prune(NOW + 100), 0);
  assert.equal(book.prune(NOW + ob.MAX_EXPIRY_S + 300), 2);
  assert.equal(book.stats().aDeletions, 0);
  assert.equal(book.stats().eDeletions, 0);

  // Hard maxSlotsPerPubkey cap: rejects excess brand-new slots from one pubkey while allowing updates/tombstones on existing slots.
  const boundedPub = ob.createOrderbook({ minPowBits: 4, maxOpenPerPubkey: 2, maxSlotsPerPubkey: 3, maxSlots: 10, now: () => NOW });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const di = ob.newOrderId();
    ids.push(di);
    const ev = ob.buildOrderEvent({ ...makeOrderParams(), secret: sk, d: di, now: NOW + i, powBits: 4 });
    assert.equal(boundedPub.ingest(ev, { now: NOW + i }).ok, true);
  }
  // 4th distinct d from same pubkey fails closed.
  const ev4 = ob.buildOrderEvent({ ...makeOrderParams(), secret: sk, now: NOW + 3, powBits: 4 });
  const res4 = boundedPub.ingest(ev4, { now: NOW + 3 });
  assert.equal(res4.ok, false);
  assert.match(res4.reason, /per-pubkey slot capacity/i);
  // Closing an EXISTING slot still succeeds even at per-pubkey capacity!
  const close0 = ob.buildOrderEvent({
    secret: sk,
    d: ids[0],
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    status: "closed",
    now: NOW + 4,
    powBits: 4,
  });
  assert.equal(boundedPub.ingest(close0, { now: NOW + 4 }).ok, true);

  // Hard global maxSlots cap: prunes expired slots when near capacity and fails closed when full.
  const boundedGlobal = ob.createOrderbook({ minPowBits: 4, maxSlots: 2, now: () => NOW });
  const s1 = ob.buildOrderEvent({ ...makeOrderParams(), secret: note.generateSecretKey(), now: NOW, expirySeconds: 60, powBits: 4 });
  const s2 = ob.buildOrderEvent({ ...makeOrderParams(), secret: note.generateSecretKey(), now: NOW, expirySeconds: 3600, powBits: 4 });
  const s3 = ob.buildOrderEvent({ ...makeOrderParams(), secret: note.generateSecretKey(), now: NOW, expirySeconds: 3600, powBits: 4 });
  assert.equal(boundedGlobal.ingest(s1, { now: NOW }).ok, true);
  assert.equal(boundedGlobal.ingest(s2, { now: NOW }).ok, true);
  const fullRes = boundedGlobal.ingest(s3, { now: NOW });
  assert.equal(fullRes.ok, false);
  assert.match(fullRes.reason, /slot capacity/i);
  // Once s1 expires at NOW + 60, ingesting s3 automatically prunes s1 and succeeds!
  assert.equal(boundedGlobal.ingest(s3, { now: NOW + 60 }).ok, true);

  // Hard maxDeletions cap: atomic fail-closed when full, auto-prunes once expired.
  const boundedDel = ob.createOrderbook({ minPowBits: 4, maxDeletions: 2, clockSkewS: 300, now: () => NOW });
  const del1 = ob.buildOrderDeleteEvent({ secret: sk, pub, d: ob.newOrderId(), ids: ["1".repeat(64)], now: NOW });
  const del2 = ob.buildOrderDeleteEvent({ secret: sk, pub, d: ob.newOrderId(), ids: ["2".repeat(64)], now: NOW });
  assert.equal(boundedDel.ingest(del1, { now: NOW }).ok, true); // uses 2 deletion keys (1 a + 1 e)
  const delFull = boundedDel.ingest(del2, { now: NOW });
  assert.equal(delFull.ok, false);
  assert.match(delFull.reason, /deletion capacity/i);
  assert.equal(boundedDel.stats().aDeletions + boundedDel.stats().eDeletions, 2);
});

// ------------------------------------------------------------------ 13. Audit [MEDIUM-10] & [MEDIUM-11]: Mainnet Pin Lock & MarketRef NaN/DoS Hardening

test("13. [MEDIUM-10] & [MEDIUM-11] pinnedPrograms rejected in build params, Solana Mainnet unconditionally fail-closed, marketref NaN/future/DoS rejected", async () => {
  const sk = note.generateSecretKey();
  // [MEDIUM-10]: `pinnedPrograms` injected inside params object is rejected as unknown parameter!
  assert.throws(
    () =>
      ob.buildOrderEvent({
        ...makeOrderParams({
          chain: "sol",
          network: "devnet",
          asset: "SOL",
          quote_units: "10000000",
          maker_quote_addr: SOL_MAKER_BOB,
        }),
        secret: sk,
        now: NOW,
        powBits: 4,
        pinnedPrograms: { devnet: SOL_PROGRAM_DEVNET },
      }),
    (e) => e instanceof ob.OrderbookError && e.code === "UNKNOWN_KEY",
  );
  await assert.rejects(
    () =>
      ob.buildOrderEventAsync(
        {
          side: "buy-noid",
          chain: "sol",
          network: "mainnet",
          asset: "SOL",
          noid_micro: "10000000",
          quote_units: "10000000",
          maker_noid: BOB_NOID,
          maker_quote_addr: SOL_MAKER_BOB,
          secret: sk,
          now: NOW,
          powBits: 4,
        },
        { pinnedPrograms: { mainnet: SOL_PROGRAM_MAINNET_TEST } },
      ),
    (e) => e instanceof ob.OrderbookError && e.code === "MAINNET_NOT_DEPLOYED",
  );

  // Even a manually signed raw Solana Mainnet order event fails parseOrderEvent even with pinnedPrograms.mainnet!
  const rawSolMain = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: [
        ["d", ob.newOrderId()],
        ["t", ob.ORDERBOOK_TAG],
        ["side", "buy-noid"],
        ["chain", "sol"],
        ["network", "mainnet"],
        ["asset", "SOL"],
        ["status", "open"],
        ["expiration", String(NOW + 3600)],
        ["contract_version", "2"],
        ["noid_micro", "10000000"],
        ["quote_units", "10000000"],
        ["maker_noid", BOB_NOID],
        ["maker_quote_addr", SOL_MAKER_BOB],
      ],
      content: "",
    },
    4,
  );
  const parsedMain = ob.parseOrderEvent(rawSolMain, {
    now: NOW,
    minPowBits: 4,
    pinnedPrograms: { mainnet: SOL_PROGRAM_MAINNET_TEST },
  });
  assert.equal(parsedMain.ok, false);
  assert.match(parsedMain.reason, /Solana Mainnet is disabled/i);

  // [MEDIUM-11]: NaN, Infinity, future timestamps, and huge string DoS rejected in refPriceFromMarketRef.
  const goodRef = {
    eth_usd: 2500,
    noid_usd: 0.05,
    volume: 50000,
    generated_ms: NOW * 1000,
    noid_ts_ms: NOW * 1000,
    noid_stale: false,
  };
  assert.equal(ob.refPriceFromMarketRef({ ...goodRef, volume: NaN }, { asset: "USDC", nowMs: NOW * 1000 }).ok, false);
  assert.equal(ob.refPriceFromMarketRef({ ...goodRef, volume: Infinity }, { asset: "USDC", nowMs: NOW * 1000 }).ok, false);
  assert.equal(ob.refPriceFromMarketRef({ ...goodRef, generated_ms: NaN }, { asset: "USDC", nowMs: NOW * 1000 }).ok, false);
  assert.equal(ob.refPriceFromMarketRef({ ...goodRef, noid_ts_ms: NaN }, { asset: "USDC", nowMs: NOW * 1000 }).ok, false);
  assert.equal(
    ob.refPriceFromMarketRef({ ...goodRef, generated_ms: NOW * 1000 + 300_001 }, { asset: "USDC", nowMs: NOW * 1000 }).ok,
    false,
  );
  assert.equal(
    ob.refPriceFromMarketRef({ ...goodRef, noid_ts_ms: NOW * 1000 + 300_001 }, { asset: "USDC", nowMs: NOW * 1000 }).ok,
    false,
  );
  assert.equal(ob.refPriceFromMarketRef(goodRef, { asset: "USDC", nowMs: NaN }).ok, false);
  // Huge string DoS inputs rejected instantaneously without BigInt memory blowup.
  assert.equal(
    ob.refPriceFromMarketRef({ ...goodRef, noid_usd: "1" + "0".repeat(10_000) }, { asset: "USDC", nowMs: NOW * 1000 }).ok,
    false,
  );
  assert.equal(
    ob.refPriceFromMarketRef(goodRef, { asset: "SOL", solUsd: "0." + "0".repeat(80) + "1", nowMs: NOW * 1000 }).ok,
    false,
  );
  assert.equal(
    ob.refPriceFromMarketRef(goodRef, { asset: "SOL", solUsd: "1e99999", nowMs: NOW * 1000 }).ok,
    false,
  );
});

// ------------------------------------------------------------------ 14. Audit [LOW-1], [LOW-2], [LOW-3] & [INFO-2]: Poster Guard, Proto Safety, Sidecar Hardening & Fixed-Invite Partial Fill

test("14. [LOW-1..3] & [INFO-2] normalized busy guard, uniform Promise rejections, proto/extra-key guards, symlink/corrupt sidecar refusal & fixed-invite partial-fill check", async () => {
  const dir = tmpDir();
  let releasePublish;
  const publishStarted = new Promise((resolve) => {
    releasePublish = resolve;
  });
  let unlockPublish;
  const publishGate = new Promise((resolve) => {
    unlockPublish = resolve;
  });

  const poster = ob.createOrderbookPoster({
    publish: async () => {
      releasePublish();
      await publishGate;
      return { accepted: 3, total: 3 };
    },
    now: () => NOW,
    powBits: 4,
  });

  // [LOW-1]: Invalid dir always rejects as a Promise (never synchronous throw).
  for (const badDir of ["", null, undefined, `${dir}\0evil`]) {
    const p = poster.post({ dir: badDir, order: makeOrderParams(), confirm: "0".repeat(32) });
    assert.ok(p && typeof p.then === "function", "post() must return a Promise even on invalid dir");
    await assert.rejects(p, (e) => e instanceof ob.OrderbookError && e.code === "INVALID_DIR");
  }

  // [LOW-2]: Prototype pollution, symbol keys, and extra keys alongside `order` are rejected as Promises.
  const params = makeOrderParams();
  const pv = ob.previewOrder(params);
  await assert.rejects(
    poster.post({ dir, order: params, confirm: pv.digest, extraJunk: 1 }),
    (e) => e instanceof ob.OrderbookError && e.code === "UNKNOWN_KEY",
  );
  const symArg = { dir, order: params, confirm: pv.digest, [Symbol("x")]: 1 };
  await assert.rejects(
    poster.post(symArg),
    (e) => e instanceof ob.OrderbookError && e.code === "UNKNOWN_KEY",
  );
  const protoArg = JSON.parse(
    `{"__proto__":{"pollutedLow2":true},"dir":${JSON.stringify(dir)},"confirm":${JSON.stringify(pv.digest)}}`,
  );
  await assert.rejects(
    poster.post(protoArg),
    (e) => e instanceof ob.OrderbookError && e.code === "PROTOTYPE_POLLUTION",
  );
  assert.equal(({}).pollutedLow2, undefined);

  // [LOW-1]: Normalized dir busy mutex blocks concurrent post via `dir + "/."` alias!
  const first = poster.post({ dir, order: params, confirm: pv.digest });
  await publishStarted;
  const second = poster.post({ dir: path.join(dir, "."), order: params, confirm: pv.digest });
  assert.ok(second && typeof second.then === "function");
  await assert.rejects(second, (e) => e instanceof ob.OrderbookError && e.code === "BUSY");
  unlockPublish();
  await first;

  // [LOW-3]: Symlink sidecar and corrupted timestamp sidecar are refused by readOrderbookState.
  const validState = ob.readOrderbookState(dir);
  assert.ok(validState);

  if (process.platform !== "win32") {
    const symDir = tmpDir();
    fs.symlinkSync(path.join(dir, ob.ORDERBOOK_FILE), path.join(symDir, ob.ORDERBOOK_FILE));
    assert.equal(ob.readOrderbookState(symDir), null, "O_NOFOLLOW must refuse symlinked sidecar");
  }

  for (const corruptPatch of [
    { created_at: 0 },
    { created_at: -5 },
    { expires_at: validState.created_at },
    { expires_at: validState.created_at - 1 },
    { last_created_at: validState.created_at - 1 },
    { last_created_at: "1800000000" },
  ]) {
    const badDir = tmpDir();
    fs.writeFileSync(
      path.join(badDir, ob.ORDERBOOK_FILE),
      JSON.stringify({ ...validState, ...corruptPatch }) + "\n",
      { mode: 0o600 },
    );
    assert.equal(ob.readOrderbookState(badDir), null, `must reject corrupt state ${JSON.stringify(corruptPatch)}`);
  }

  // [INFO-2]: Partial fill (min_noid_micro < noid_micro) rejected when fixed-amount invite is attached; exact fill allowed!
  const ethCode = inv.encodeCode(
    makeSettings({
      role: "bob",
      contract: SEPOLIA_CONTRACT,
      contract_version: 2,
      amount_micronoid: "10000000",
      amount_wei: "1000000000000000",
      alice_noid: null,
      alice_eth: null,
      bob_eth: null,
    }),
    ETH_BOB_CHECK,
  );
  assert.throws(
    () => ob.previewOrder(makeOrderParams({ invite: ethCode, min_noid_micro: "5000000" })),
    (e) => e instanceof ob.OrderbookError && e.code === "PARTIAL_FILL_WITH_FIXED_INVITE",
  );
  assert.ok(ob.previewOrder(makeOrderParams({ invite: ethCode, min_noid_micro: "10000000" })).digest);
});

// ------------------------------------------------------------------ 15. Step 3B Audit (H-1, L-1, L-2, I-5)

test("15. [H-1, L-1, L-2, I-5] eth/sepolia USDT alignment, multi-pair grouping & spread suppression, allowReplaceClosed & atomic expectedD", async () => {
  const SEPOLIA_USDT = "0x1adE36a1905c705CE492c4889c0509D4F2e64467";

  // [H-1] eth/sepolia USDT matches swapform.js & params.rs (SepoliaMockUSDT, 6 dec, cap 25_000_000n, USDT before USDC).
  const sepAssets = Object.keys(ob.CHAIN_SPECS.eth.networks.sepolia.assets);
  assert.deepEqual(sepAssets, ["ETH", "USDT", "USDC"]);
  assert.equal(ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress, SEPOLIA_USDT);
  assert.equal(ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.maxQuoteUnits, 25_000_000n);
  const sepUsdtPreview = ob.previewOrder(
    makeOrderParams({
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "25000000",
    }),
  );
  assert.equal(sepUsdtPreview.asset, "USDT");
  assert.equal(sepUsdtPreview.quote_amount, "25");
  assert.ok(sepUsdtPreview.warnings.some((w) => /Tether/i.test(w)));

  // Collision with SepoliaMockUSDT token address is refused (ADDRESS_COLLISION).
  assert.throws(
    () =>
      ob.previewOrder(
        makeOrderParams({
          chain: "eth",
          network: "sepolia",
          asset: "USDT",
          quote_units: "1000000",
          maker_quote_addr: SEPOLIA_USDT,
        }),
      ),
    (e) => e instanceof ob.OrderbookError && e.code === "ADDRESS_COLLISION",
  );

  // [L-1] Multi-pair snapshot groups by (chain, network, asset) before sorting and suppresses mid/spread/crossed.
  const ethBid = ob.buildOrderEvent({
    ...makeOrderParams({ chain: "eth", network: "sepolia", asset: "ETH", noid_micro: "10000000", quote_units: "1000000000000000" }),
    secret: note.generateSecretKey(),
    now: NOW,
    powBits: 4,
  });
  const usdcBid = ob.buildOrderEvent({
    ...makeOrderParams({ chain: "eth", network: "sepolia", asset: "USDC", noid_micro: "10000000", quote_units: "500000" }),
    secret: note.generateSecretKey(),
    now: NOW,
    powBits: 4,
  });
  const ethAsk = ob.buildOrderEvent({
    ...makeOrderParams({
      side: "sell-noid",
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_micro: "10000000",
      quote_units: "1000000000000000",
      maker_noid: ALICE_NOID,
      maker_quote_addr: ETH_ALICE_CHECK,
    }),
    secret: note.generateSecretKey(),
    now: NOW,
    powBits: 4,
  });
  const multiSnap = ob.aggregateOrderbook([usdcBid, ethBid, ethAsk], { now: NOW + 10, minPowBits: 4 });
  // Grouped deterministically by (chain, network, asset): ETH before USDC (never comparing 10^15 wei against 5e5 micro-USDC!)
  assert.deepEqual(
    multiSnap.bids.map((b) => b.asset),
    ["ETH", "USDC"],
  );
  assert.equal(multiSnap.midPriceScaled, null);
  assert.equal(multiSnap.spreadBps, null);
  assert.equal(multiSnap.crossed, false);

  // Single-pair snapshot (filtered) still computes exact mid/spread/crossed.
  const singleSnap = ob.aggregateOrderbook([usdcBid, ethBid, ethAsk], {
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    now: NOW + 10,
    minPowBits: 4,
  });
  assert.equal(singleSnap.crossed, true);
  assert.equal(singleSnap.spreadBps, 0);
  assert.ok(singleSnap.midPriceScaled > 0n);

  // [L-2] allowReplaceClosed: true permits replacing confirmed closed sidecar, still refuses pending-close or open;
  // default allowReplaceClosed: false keeps refusing closed sidecar replacement.
  let clock = NOW;
  let relayAccepted = 3;
  const dirStrict = tmpDir();
  const dirGlobal = tmpDir();
  const makePoster = (allowReplaceClosed) =>
    ob.createOrderbookPoster({
      publish: async () => ({ accepted: relayAccepted, total: 3 }),
      now: () => clock,
      powBits: 4,
      allowReplaceClosed,
    });
  const pStrict = makePoster(false);
  const pGlobal = makePoster(true);
  const order = makeOrderParams({ chain: "eth", network: "sepolia", asset: "USDT", noid_micro: "10000000", quote_units: "1000000" });
  const pv = ob.previewOrder(order);

  // Strict poster refuses replacing closed sidecar before expiry
  const s1 = await pStrict.post({ dir: dirStrict, order, confirm: pv.digest });
  clock += 30;
  await pStrict.setStatus({ dir: dirStrict, status: "closed", withdraw: true, expectedD: s1.d });
  await assert.rejects(
    () => pStrict.post({ dir: dirStrict, order, confirm: pv.digest }),
    (e) => e instanceof ob.OrderbookError && e.code === "ALREADY_CLOSED",
  );

  // Global poster (allowReplaceClosed: true):
  const g1 = await pGlobal.post({ dir: dirGlobal, order, confirm: pv.digest });
  // [I-5] Wrong expectedD inside setStatus is rejected 409 ORDER_MISMATCH inside the per-directory lock
  await assert.rejects(
    () => pGlobal.setStatus({ dir: dirGlobal, status: "closed", withdraw: true, expectedD: "0".repeat(32) }),
    (e) => e instanceof ob.OrderbookError && e.code === "ORDER_MISMATCH",
  );
  // Pending close (0 relays accepted -> published_status !== "closed") still blocks replacement!
  relayAccepted = 0;
  clock += 30;
  const pendingClose = await pGlobal.setStatus({ dir: dirGlobal, status: "closed", withdraw: true, expectedD: g1.d });
  assert.equal(pendingClose.pending, true);
  assert.equal(pendingClose.accepted, 0);
  await assert.rejects(
    () => pGlobal.post({ dir: dirGlobal, order, confirm: pv.digest }),
    (e) => e instanceof ob.OrderbookError && e.code === "ALREADY_CLOSED",
  );
  // Confirmed close (accepted > 0 -> published_status === "closed") allows posting a fresh order!
  relayAccepted = 3;
  clock += 30;
  const confirmedClose = await pGlobal.setStatus({ dir: dirGlobal, status: "closed", withdraw: true, expectedD: g1.d });
  assert.equal(confirmedClose.pending, false);
  assert.equal(confirmedClose.published_status, "closed");
  clock += 30;
  const g2 = await pGlobal.post({ dir: dirGlobal, order, confirm: pv.digest });
  assert.equal(g2.status, "open");
  assert.notEqual(g2.d, g1.d);
});
