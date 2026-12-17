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
const btcInv = require("../lib/btc-invitation");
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

test("4b. A USDT or USDC offer posted from a swap card (legacy board, v: 2 invite) shows on the book; a wrong token, contract or cap is refused", () => {
  const ERC20_HTLC = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
  const TOK = { USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7", USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" };
  const mk = (asset, over = {}) => {
    const { eth_token, eth_token_amount, eth_asset, contract, ...rest } = {
      ...makeSettings({ role: "bob", profile: "production", chain_id: 1, contract: MAINNET_CONTRACT, amount_micronoid: "100000000", amount_wei: "0", alice_noid: null, alice_eth: null, bob_eth: null }),
      eth_asset: asset,
      eth_token: TOK[asset],
      eth_token_amount: "5000000",
      ...over,
    };
    return { ...rest, v: 2, contract: over.contract || ERC20_HTLC, eth_asset, eth_token, eth_token_amount };
  };
  const post = (settings, d) =>
    op.buildEvent({ secret: note.generateSecretKey(), d, status: "open", code: inv.encodeCode(settings, BOB_ETH), note: "from a card", now: NOW, expiresAt: NOW + 3600, powBits: 16 });
  const evUsdc = post(mk("USDC"), ob.newOrderId());
  const evUsdt = post(mk("USDT", { eth_token_amount: "64000000" }), ob.newOrderId());
  const pUsdc = ob.parseAnyBoardEvent(evUsdc, { now: NOW });
  assert.equal(pUsdc.ok, true, pUsdc.reason);
  assert.equal(pUsdc.order.legacy, true);
  assert.equal(pUsdc.order.side, "buy-noid");
  assert.equal(pUsdc.order.chain, "eth");
  assert.equal(pUsdc.order.network, "mainnet");
  assert.equal(pUsdc.order.asset, "USDC");
  assert.equal(pUsdc.order.asset_decimals, 6);
  assert.equal(pUsdc.order.noid_micro, 100_000_000n);
  assert.equal(pUsdc.order.quote_units, 5_000_000n);
  assert.equal(pUsdc.order.maker_quote_addr, BOB_ETH);
  assert.ok(pUsdc.order.invite.startsWith("no1dinv1:"), "the invitation travels with the offer, so it can be taken");
  const pUsdt = ob.parseAnyBoardEvent(evUsdt, { now: NOW });
  assert.equal(pUsdt.ok, true, pUsdt.reason);
  assert.equal(pUsdt.order.asset, "USDT");
  assert.equal(pUsdt.order.quote_units, 64_000_000n);

  // both land on their own pair of the book
  const book = ob.createOrderbook({ minPowBits: 4, now: () => NOW });
  book.ingestMany([evUsdc, evUsdt]);
  const snapUsdc = book.snapshot({ chain: "eth", network: "mainnet", asset: "USDC", now: NOW + 5 });
  assert.equal(snapUsdc.bids.length, 1);
  assert.equal(snapUsdc.bids[0].asset, "USDC");
  assert.equal(book.snapshot({ chain: "eth", network: "mainnet", asset: "USDT", now: NOW + 5 }).bids.length, 1);

  // refused: the native-ETH contract for a token invite, the other asset's token, an amount over the 2,500 cap
  const refuse = (settings, why) => {
    let ev;
    try { ev = post(settings, ob.newOrderId()); } catch { return; } // the poster itself refuses this one
    const r = ob.parseAnyBoardEvent(ev, { now: NOW });
    assert.equal(r.ok, false, why);
  };
  refuse(mk("USDC", { contract: MAINNET_CONTRACT }), "token invite on the native-ETH contract");
  refuse(mk("USDC", { eth_token: TOK.USDT }), "USDT token under a USDC invite");
  refuse(mk("USDC", { eth_token_amount: "2500000001" }), "over the 2,500 cap");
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

  // [MEDIUM-10] Solana Mainnet uses the compiled immutable pin and rejects any caller opts.pinnedPrograms.mainnet override!
  for (const asset of ["SOL", "USDT", "USDC"]) {
    const okPreview = ob.previewOrder({
      side: "buy-noid",
      chain: "sol",
      network: "mainnet",
      asset,
      noid_micro: "10000000",
      quote_units: "10000000",
      maker_noid: BOB_NOID,
      maker_quote_addr: SOL_MAKER_BOB,
    });
    assert.equal(okPreview.asset, asset);
    for (const overrideOpts of [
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
        (e) => e instanceof ob.OrderbookError && e.code === "MAINNET_PIN_OVERRIDE_FORBIDDEN",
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
    (e) => e instanceof ob.OrderbookError && e.code === "MAINNET_PIN_OVERRIDE_FORBIDDEN",
  );

  // Even a manually signed raw Solana Mainnet order event rejects caller pinnedPrograms.mainnet overrides,
  // while accepting without override using the compiled immutable Mainnet program pin.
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
  const parsedMainOverride = ob.parseOrderEvent(rawSolMain, {
    now: NOW,
    minPowBits: 4,
    pinnedPrograms: { mainnet: SOL_PROGRAM_MAINNET_TEST },
  });
  assert.equal(parsedMainOverride.ok, false);
  assert.match(parsedMainOverride.reason, /overrides are forbidden on Solana Mainnet/i);
  const parsedMainOk = ob.parseOrderEvent(rawSolMain, { now: NOW, minPowBits: 4 });
  assert.equal(parsedMainOk.ok, true, parsedMainOk.reason);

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

// ------------------------------------------------------------------ 16. Step 4B: Bitcoin (Signet & Regtest) Orderbook Round-Trip, 8-Dec BigInt, v4 Invites & Poster

const BTC_PUB_G = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const BTC_PUB_2G = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
const BTC_OFF_CURVE = "020000000000000000000000000000000000000000000000000000000000000005";
const BTC_SIGNET_P2WPKH = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const BTC_SIGNET_P2WSH = "tb1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt";
const BTC_SIGNET_P2TR = "tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c";
const BTC_REGTEST_P2WSH = "bcrt1qd4h97gj94r5tm8ye9zuyfqnnr0n24nqkljjpnha7az5yunwjd9js53tc55";
const BTC_MAINNET_P2WPKH = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

test("16. [Step 4B] Bitcoin (btc/signet & btc/regtest) round-trip, 8-dec BigInt math, optional btc_pubkey/btc_address, v4 invite cross-check & poster lifecycle", async () => {
  // Frozen null-prototype CHAIN_SPECS.btc + BTC_MAINNET_ENABLED === true (v0.6.0)
  assert.equal(ob.BTC_MAINNET_ENABLED, true);
  const btcNets = ob.CHAIN_SPECS.btc.networks;
  assert.equal(Object.getPrototypeOf(btcNets), null);
  assert.equal(Object.isFrozen(btcNets), true);
  assert.deepEqual(Object.keys(btcNets), ["mainnet", "signet", "regtest"]);
  for (const net of Object.keys(btcNets)) {
    assert.equal(Object.getPrototypeOf(btcNets[net].assets), null);
    assert.equal(Object.isFrozen(btcNets[net].assets), true);
    assert.deepEqual(Object.keys(btcNets[net].assets), ["BTC"]);
    assert.equal(btcNets[net].assets.BTC.decimals, 8);
  }
  assert.equal(btcNets.signet.assets.BTC.minQuoteUnits, 5_000n);
  assert.equal(btcNets.signet.assets.BTC.maxQuoteUnits, 2_000_000n);
  assert.equal(btcNets.regtest.assets.BTC.maxQuoteUnits, 50_000_000n);

  // Exact 8-decimal BigInt formatting (zero float math)
  assert.equal(ob.formatUnits(1n, 8), "0.00000001");
  assert.equal(ob.formatUnits(5_000n, 8), "0.00005");
  assert.equal(ob.formatUnits(100_000n, 8), "0.001");
  assert.equal(ob.formatUnits(12_345_678n, 8), "0.12345678");
  assert.equal(ob.formatUnits(100_000_000n, 8), "1");
  assert.equal(ob.formatPricePerNoid(10_000n, 10_000_000n, 8), "0.00001"); // 10 NOID for 0.0001 BTC -> 0.00001 BTC/NOID

  // Round-trip signet (pubkey, p2wpkh, p2wsh, p2tr) and regtest across buy-noid & sell-noid
  const cases = [
    {
      network: "signet",
      cv: 1,
      noid: "10000000",
      sats: "10000",
      addr: BTC_PUB_G,
      btc_pubkey: BTC_PUB_G,
      btc_address: BTC_SIGNET_P2WPKH,
    },
    {
      network: "signet",
      cv: 2,
      noid: "20000000",
      sats: "2000000",
      addr: BTC_SIGNET_P2WSH,
      btc_pubkey: BTC_PUB_2G,
      btc_address: BTC_SIGNET_P2WSH,
    },
    {
      network: "signet",
      cv: 2,
      noid: "5000000",
      sats: "5000",
      addr: BTC_SIGNET_P2TR,
    },
    {
      network: "regtest",
      cv: 2,
      noid: "20000000",
      sats: "50000000",
      addr: BTC_REGTEST_P2WSH,
      btc_pubkey: BTC_PUB_G,
      btc_address: BTC_REGTEST_P2WSH,
    },
  ];

  for (const c of cases) {
    for (const side of ob.SIDES) {
      const sk = note.generateSecretKey();
      const params = {
        side,
        chain: "btc",
        network: c.network,
        asset: "BTC",
        noid_micro: c.noid,
        quote_units: c.sats,
        maker_noid: side === "buy-noid" ? BOB_NOID : ALICE_NOID,
        maker_quote_addr: c.addr,
        contract_version: c.cv,
        ...(c.btc_pubkey ? { btc_pubkey: c.btc_pubkey } : {}),
        ...(c.btc_address ? { btc_address: c.btc_address } : {}),
        note: `btc ${c.network} ${side}`,
      };
      const ev = ob.buildOrderEvent({ ...params, secret: sk, now: NOW, powBits: 4 });
      const parsed = ob.parseAnyBoardEvent(ev, { now: NOW, minPowBits: 4 });
      assert.equal(parsed.ok, true, `${c.network}/${side}: ${parsed.reason}`);
      assert.equal(parsed.order.chain, "btc");
      assert.equal(parsed.order.network, c.network);
      assert.equal(parsed.order.asset, "BTC");
      assert.equal(parsed.order.asset_decimals, 8);
      assert.equal(parsed.order.quote_units, BigInt(c.sats));
      assert.equal(parsed.order.btc_pubkey, c.btc_pubkey || null);
      assert.equal(parsed.order.btc_address, c.btc_address || null);
    }
  }

  // Exact BigInt sorting, midpoint, spread & marketref BTC reference price ($1 NOID / $100,000 BTC = 1,000 sats/NOID)
  const btcRef = ob.refPriceFromMarketRef(
    {
      eth_usd: 2500,
      btc_usd: 100000,
      noid_usd: 1.0,
      volume: 50000,
      generated_ms: NOW * 1000,
      noid_ts_ms: NOW * 1000,
      noid_stale: false,
    },
    { asset: "BTC", nowMs: NOW * 1000 },
  );
  assert.equal(btcRef.ok, true);
  assert.equal(btcRef.refPriceScaled, 1_000n); // 1,000 sats per 1 NOID

  const btcBid = ob.buildOrderEvent({
    secret: note.generateSecretKey(),
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000", // 10 NOID
    quote_units: "9900", // 990 sats/NOID (-100 bps)
    maker_noid: BOB_NOID,
    maker_quote_addr: BTC_PUB_G,
    btc_pubkey: BTC_PUB_G,
    now: NOW,
    powBits: 4,
  });
  const btcAsk = ob.buildOrderEvent({
    secret: note.generateSecretKey(),
    side: "sell-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    noid_micro: "10000000", // 10 NOID
    quote_units: "10100", // 1010 sats/NOID (+100 bps)
    maker_noid: ALICE_NOID,
    maker_quote_addr: BTC_PUB_2G,
    btc_pubkey: BTC_PUB_2G,
    now: NOW,
    powBits: 4,
  });
  const snap = ob.aggregateOrderbook([btcBid, btcAsk], {
    chain: "btc",
    network: "signet",
    asset: "BTC",
    now: NOW,
    minPowBits: 4,
    refPriceScaled: btcRef.refPriceScaled,
    warnDeviationBps: 2000,
  });
  assert.equal(snap.rejected.length, 0);
  assert.equal(snap.bids.length, 1);
  assert.equal(snap.asks.length, 1);
  assert.equal(snap.midPriceScaled, 1_000n);
  assert.equal(snap.spreadBps, 200);
  assert.equal(snap.crossed, false);
  assert.equal(snap.bids[0].deviationBps, -100);
  assert.equal(snap.asks[0].deviationBps, 100);

  // v4 Bitcoin invite attached to v2 BTC order & legacy offerpost v4 BTC invite ingestion!
  const btcInviteObj = btcInv.buildBtcInvitation({
    network: "signet",
    contract_version: 2,
    noid_micronoid: "10000000",
    btc_sats: "100000",
    bob_noid: BOB_NOID,
    bob_btc_pubkey: BTC_PUB_G,
  });
  const btcCode = btcInv.encodeBtcInvite(btcInviteObj);

  const v2WithInvite = ob.buildOrderEvent({
    secret: note.generateSecretKey(),
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    contract_version: 2,
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: BOB_NOID,
    maker_quote_addr: BTC_SIGNET_P2WPKH,
    btc_pubkey: BTC_PUB_G,
    btc_address: BTC_SIGNET_P2WPKH,
    invite: btcCode,
    now: NOW,
    powBits: 4,
  });
  const parsedV2Inv = ob.parseOrderEvent(v2WithInvite, { now: NOW, minPowBits: 4 });
  assert.equal(parsedV2Inv.ok, true, parsedV2Inv.reason);
  assert.equal(parsedV2Inv.order.invite, btcCode);
  assert.equal(parsedV2Inv.order.btc_pubkey, BTC_PUB_G);
  assert.equal(parsedV2Inv.order.btc_address, BTC_SIGNET_P2WPKH);

  const legacyBtcEv = op.buildEvent({
    secret: note.generateSecretKey(),
    d: ob.newOrderId(),
    status: "open",
    code: btcCode,
    note: "legacy btc v4 invite",
    now: NOW,
    expiresAt: NOW + 3600,
    powBits: 4,
  });
  const parsedLegacy = ob.parseAnyBoardEvent(legacyBtcEv, { now: NOW, minPowBits: 4 });
  assert.equal(parsedLegacy.ok, true, parsedLegacy.reason);
  assert.equal(parsedLegacy.order.chain, "btc");
  assert.equal(parsedLegacy.order.network, "signet");
  assert.equal(parsedLegacy.order.asset, "BTC");
  assert.equal(parsedLegacy.order.quote_units, 100_000n);
  assert.equal(parsedLegacy.order.btc_pubkey, BTC_PUB_G);
  assert.equal(parsedLegacy.order.legacy, true);

  // Preview digest binds btc_pubkey and btc_address; poster persists & republishes them cleanly!
  const btcOrder = {
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    contract_version: 2,
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: BOB_NOID,
    maker_quote_addr: BTC_PUB_G,
    btc_pubkey: BTC_PUB_G,
    btc_address: BTC_SIGNET_P2WPKH,
  };
  const pv1 = ob.previewOrder(btcOrder);
  const pv2 = ob.previewOrder({ ...btcOrder, btc_address: BTC_SIGNET_P2WSH });
  assert.notEqual(pv1.digest, pv2.digest);
  assert.equal(pv1.quote_amount, "0.001");
  assert.equal(pv1.btc_pubkey, BTC_PUB_G);
  assert.equal(pv1.btc_address, BTC_SIGNET_P2WPKH);
  assert.equal(pv1.warnings.length, 0);

  const dir = tmpDir();
  const sent = [];
  let clock = NOW;
  const poster = ob.createOrderbookPoster({
    publish: async (ev) => {
      sent.push(ev);
      return { accepted: 3, total: 3 };
    },
    now: () => clock,
    powBits: 4,
  });
  const posted = await poster.post({ dir, order: btcOrder, confirm: pv1.digest });
  assert.equal(posted.chain, "btc");
  assert.equal(posted.network, "signet");
  assert.equal(posted.asset, "BTC");
  assert.equal(posted.btc_pubkey, BTC_PUB_G);
  assert.equal(posted.btc_address, BTC_SIGNET_P2WPKH);
  clock += 30;
  const repub = await poster.republish({ dir });
  assert.equal(repub.btc_pubkey, BTC_PUB_G);
  assert.equal(ob.parseOrderEvent(sent[1], { now: clock, minPowBits: 4 }).order.btc_address, BTC_SIGNET_P2WPKH);
});

// ------------------------------------------------------------------ 17. Step 4B: Bitcoin Mainnet Fail-Closed & Adversarial Validation

test("17. [Step 4B] Bitcoin Mainnet fail-closed, cross-chain asset refusal, btc_pubkey/btc_address strict checks & tombstone/invite guards", () => {
  const sk = note.generateSecretKey();
  const btcBase = {
    side: "buy-noid",
    chain: "btc",
    network: "signet",
    asset: "BTC",
    contract_version: 2,
    noid_micro: "10000000",
    quote_units: "100000",
    maker_noid: BOB_NOID,
    maker_quote_addr: BTC_PUB_G,
  };

  // 17a. v0.6.0: Bitcoin Mainnet is enabled with strict caps & bc1... validation (min 10,000 sats, max 25,000,000 sats)
  const specRes = ob.resolveOrderSpec("btc", "mainnet", "BTC");
  assert.equal(specRes.ok, true);
  assert.equal(specRes.assetSpec.decimals, 8);
  const mainPv = ob.previewOrder({ ...btcBase, network: "mainnet", btc_address: BTC_MAINNET_P2WPKH });
  assert.equal(mainPv.chain, "btc");
  assert.equal(mainPv.network, "mainnet");
  assert.equal(mainPv.btc_address, BTC_MAINNET_P2WPKH);
  // Raw signed Nostr event for btc/mainnet (open AND closed tombstone) parses cleanly!
  for (const status of ["open", "closed"]) {
    const rawMainEv = buildSignedRaw(
      sk,
      {
        kind: ob.ORDERBOOK_KIND,
        created_at: NOW,
        tags: [
          ["d", ob.newOrderId()],
          ["t", ob.ORDERBOOK_TAG],
          ["side", "buy-noid"],
          ["chain", "btc"],
          ["network", "mainnet"],
          ["asset", "BTC"],
          ["status", status],
          ["expiration", String(NOW + 3600)],
          ["contract_version", "2"],
          ...(status === "open"
            ? [
                ["noid_micro", "10000000"],
                ["quote_units", "100000"],
                ["maker_noid", BOB_NOID],
                ["maker_quote_addr", BTC_PUB_G],
              ]
            : []),
        ],
        content: "",
      },
      4,
    );
    const parsed = ob.parseOrderEvent(rawMainEv, { now: NOW, minPowBits: 4 });
    assert.equal(parsed.ok, true, `btc/mainnet ${status}: ${parsed.reason}`);
  }

  // 17b. Reject non-BTC assets on btc, and reject BTC on eth/sol!
  for (const badAsset of ["ETH", "SOL", "USDC", "USDT"]) {
    assert.throws(
      () => ob.previewOrder({ ...btcBase, asset: badAsset }),
      (e) => e instanceof ob.OrderbookError && e.code === "UNSUPPORTED_ASSET",
    );
  }
  for (const [chain, network, addr] of [
    ["eth", "mainnet", ETH_BOB_CHECK],
    ["eth", "sepolia", ETH_BOB_CHECK],
    ["sol", "devnet", SOL_MAKER_BOB],
    ["sol", "localnet", SOL_MAKER_BOB],
  ]) {
    assert.throws(
      () => ob.previewOrder({ ...btcBase, chain, network, asset: "BTC", maker_quote_addr: addr }),
      (e) => e instanceof ob.OrderbookError && e.code === "UNSUPPORTED_ASSET",
    );
  }

  // 17c. Reject btc_pubkey and btc_address on ETH and SOL orders (params + raw events, including null/empty)!
  for (const [chain, network, asset, addr, quote] of [
    ["eth", "sepolia", "ETH", ETH_BOB_CHECK, "1000000000000000"],
    ["sol", "devnet", "SOL", SOL_MAKER_BOB, "10000000"],
  ]) {
    for (const extra of [
      { btc_pubkey: BTC_PUB_G },
      { btc_address: BTC_SIGNET_P2WPKH },
      { btc_pubkey: null },
      { btc_address: "" },
    ]) {
      assert.throws(
        () => ob.previewOrder(makeOrderParams({ chain, network, asset, maker_quote_addr: addr, quote_units: quote, ...extra })),
        (e) => e instanceof ob.OrderbookError && e.code === "UNSUPPORTED_BTC_FIELD",
      );
    }
    const rawEthWithBtcTag = buildSignedRaw(
      sk,
      {
        kind: ob.ORDERBOOK_KIND,
        created_at: NOW,
        tags: [
          ["d", ob.newOrderId()],
          ["t", ob.ORDERBOOK_TAG],
          ["side", "buy-noid"],
          ["chain", chain],
          ["network", network],
          ["asset", asset],
          ["status", "open"],
          ["expiration", String(NOW + 3600)],
          ["contract_version", "2"],
          ["noid_micro", "10000000"],
          ["quote_units", quote],
          ["maker_noid", BOB_NOID],
          ["maker_quote_addr", addr],
          ["btc_pubkey", BTC_PUB_G],
        ],
        content: "",
      },
      4,
    );
    assert.equal(ob.parseOrderEvent(rawEthWithBtcTag, { now: NOW, minPowBits: 4 }).ok, false);
  }

  // 17d. Strict btc_pubkey & btc_address validation (uncompressed, uppercase, 0x, off-curve, bc1 mainnet, wrong network, legacy, bad checksum, mismatch)
  for (const badPk of [
    "04" + "11".repeat(64),
    "04" + "11".repeat(32),
    BTC_PUB_G.toUpperCase(),
    "0x" + BTC_PUB_G,
    "02" + "00".repeat(32),
    BTC_OFF_CURVE,
    "not-a-pubkey",
    "",
  ]) {
    assert.throws(
      () => ob.previewOrder({ ...btcBase, btc_pubkey: badPk }),
      (e) => e instanceof ob.OrderbookError && e.code === "INVALID_BTC_PUBKEY",
      `must reject bad btc_pubkey ${badPk}`,
    );
  }
  // Mismatched btc_pubkey vs pubkey maker_quote_addr
  assert.throws(
    () => ob.previewOrder({ ...btcBase, maker_quote_addr: BTC_PUB_G, btc_pubkey: BTC_PUB_2G }),
    (e) => e instanceof ob.OrderbookError && e.code === "BTC_PUBKEY_MISMATCH",
  );

  // Mainnet bc1... address on signet is rejected as WRONG_NETWORK_ADDRESS (both in btc_address and maker_quote_addr)!
  assert.throws(
    () => ob.previewOrder({ ...btcBase, btc_address: BTC_MAINNET_P2WPKH }),
    (e) => e instanceof ob.OrderbookError && e.code === "WRONG_NETWORK_ADDRESS",
  );
  assert.throws(
    () => ob.previewOrder({ ...btcBase, maker_quote_addr: BTC_MAINNET_P2WPKH }),
    (e) => e instanceof ob.OrderbookError && e.code === "WRONG_NETWORK_ADDRESS",
  );
  // Wrong network, uppercase Bech32, mixed case, legacy, bad checksum
  assert.throws(
    () => ob.previewOrder({ ...btcBase, network: "signet", btc_address: BTC_REGTEST_P2WSH }),
    (e) => e instanceof ob.OrderbookError && e.code === "WRONG_NETWORK_ADDRESS",
  );
  assert.throws(
    () => ob.previewOrder({ ...btcBase, network: "regtest", btc_address: BTC_SIGNET_P2WPKH }),
    (e) => e instanceof ob.OrderbookError && e.code === "WRONG_NETWORK_ADDRESS",
  );
  for (const badAddr of [
    BTC_SIGNET_P2WPKH.toUpperCase(),
    "Tb1" + BTC_SIGNET_P2WPKH.slice(3),
    "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
    "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn",
    BTC_SIGNET_P2WPKH.slice(0, -1) + "q",
    "",
  ]) {
    assert.throws(
      () => ob.previewOrder({ ...btcBase, btc_address: badAddr }),
      (e) => e instanceof ob.OrderbookError && e.code === "INVALID_BTC_ADDRESS",
      `must reject bad btc_address ${badAddr}`,
    );
  }
  // Mismatched btc_address vs Bech32 maker_quote_addr
  assert.throws(
    () => ob.previewOrder({ ...btcBase, maker_quote_addr: BTC_SIGNET_P2WPKH, btc_address: BTC_SIGNET_P2WSH }),
    (e) => e instanceof ob.OrderbookError && e.code === "BTC_ADDRESS_MISMATCH",
  );

  // 17e. Satoshi lock floor, caps, contract_version, and tombstone tag refusal
  assert.throws(
    () => ob.previewOrder({ ...btcBase, quote_units: "4999" }),
    (e) => e instanceof ob.OrderbookError && e.code === "BELOW_MIN_LOCK",
  );
  assert.throws(
    () => ob.previewOrder({ ...btcBase, quote_units: "2000001" }),
    (e) => e instanceof ob.OrderbookError && e.code === "OVER_CAP",
  );
  assert.throws(
    () => ob.previewOrder({ ...btcBase, noid_micro: "20000001" }),
    (e) => e instanceof ob.OrderbookError && e.code === "OVER_CAP",
  );
  assert.throws(
    () => ob.previewOrder({ ...btcBase, contract_version: 3 }),
    (e) => e instanceof ob.OrderbookError && e.code === "INVALID_CONTRACT_VERSION",
  );

  const dirtyBtcTomb = buildSignedRaw(
    sk,
    {
      kind: ob.ORDERBOOK_KIND,
      created_at: NOW,
      tags: [
        ["d", ob.newOrderId()],
        ["t", ob.ORDERBOOK_TAG],
        ["side", "buy-noid"],
        ["chain", "btc"],
        ["network", "signet"],
        ["asset", "BTC"],
        ["status", "closed"],
        ["expiration", String(NOW + 3600)],
        ["contract_version", "2"],
        ["btc_pubkey", BTC_PUB_G],
      ],
      content: "",
    },
    4,
  );
  assert.equal(ob.parseOrderEvent(dirtyBtcTomb, { now: NOW, minPowBits: 4 }).ok, false);

  // 17f. v4 BTC invite cross-check rejects any mismatch (side, pubkey, sats, noid, network, missing pubkey when addr is tb1...)
  const btcCode = btcInv.encodeBtcInvite(
    btcInv.buildBtcInvitation({
      network: "signet",
      contract_version: 2,
      noid_micronoid: "10000000",
      btc_sats: "100000",
      bob_noid: BOB_NOID,
      bob_btc_pubkey: BTC_PUB_G,
    }),
  );
  for (const variant of [
    { ...btcBase, side: "sell-noid", invite: btcCode },
    { ...btcBase, maker_quote_addr: BTC_PUB_2G, invite: btcCode },
    { ...btcBase, maker_quote_addr: BTC_SIGNET_P2WPKH, invite: btcCode }, // no btc_pubkey matching invite!
    { ...btcBase, quote_units: "100001", invite: btcCode },
    { ...btcBase, noid_micro: "10000001", invite: btcCode },
    { ...btcBase, network: "regtest", invite: btcCode },
    { ...btcBase, contract_version: 1, invite: btcCode },
    { ...btcBase, min_noid_micro: "5000000", invite: btcCode },
  ]) {
    assert.throws(
      () => ob.previewOrder(variant),
      (e) => e instanceof ob.OrderbookError,
    );
  }
});

test("18. v2 Ethereum ERC-20 (USDT/USDC) invites pass crossCheckOrderInvite and fail closed on wrong token/contract/asset", () => {
  const usdtSpec = ob.resolveOrderSpec("eth", "mainnet", "USDT");
  const usdcSpec = ob.resolveOrderSpec("eth", "mainnet", "USDC");
  const ethMain = usdtSpec.netSpec;
  const mkSettings = (over = {}) => ({
    ...makeSettings({ role: "bob", profile: "production", chain_id: 1, contract: ethMain.pinnedErc20Contract, amount_micronoid: "100000000", amount_wei: "0", alice_noid: null, alice_eth: null, bob_eth: null }),
    v: 2,
    contract_version: 1,
    eth_asset: "USDT",
    eth_token: usdtSpec.assetSpec.tokenAddress,
    eth_token_amount: "25000000",
    ...over,
  });
  const usdtCode = inv.encodeCode(mkSettings(), BOB_ETH);
  const baseOrder = {
    side: "buy-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDT",
    contract_version: 1,
    noid_micro: 100_000_000n,
    quote_units: 25_000_000n,
    maker_noid: BOB_NOID,
    maker_quote_addr: BOB_ETH,
  };
  assert.deepEqual(ob.crossCheckOrderInvite(usdtCode, baseOrder), { ok: true });
  const wrongAsset = ob.crossCheckOrderInvite(usdtCode, { ...baseOrder, asset: "USDC" });
  assert.equal(wrongAsset.ok, false);
  assert.equal(wrongAsset.code, "INVITE_ASSET_MISMATCH");
  const usdcCode = inv.encodeCode(mkSettings({ eth_asset: "USDC", eth_token: usdcSpec.assetSpec.tokenAddress }), BOB_ETH);
  assert.deepEqual(ob.crossCheckOrderInvite(usdcCode, { ...baseOrder, asset: "USDC" }), { ok: true });
  assert.equal(ob.crossCheckOrderInvite(usdcCode, baseOrder).code, "INVITE_ASSET_MISMATCH");
  // Wrong amount mismatch
  assert.equal(ob.crossCheckOrderInvite(usdtCode, { ...baseOrder, quote_units: 26_000_000n }).code, "INVITE_MISMATCH");
  // Wrong contract_version
  assert.equal(ob.crossCheckOrderInvite(usdtCode, { ...baseOrder, contract_version: 2 }).code, "INVITE_MISMATCH");
});

// ------------------------------------------------------------------ 19. Track 3B: Companion Handover Capability Note Protocol

test("19. Companion handover capability note: build/parse PoW>=16, order-independent join, spoof rejection, close, adversarial checks, bounded cap map & orderbook-view", async () => {
  const obView = require("../lib/orderbook-view");
  const { FakeNetwork } = require("./board-fake-relay");

  assert.equal(ob.HANDOVER_CAP_KIND, 32872);
  assert.equal(ob.HANDOVER_CAP_TAG, "no1d-swap-handover-v1");
  assert.equal(ob.HANDOVER_CAP_POW_BITS, 16);
  assert.equal(ob.HANDOVER_CAP_MAX_MAP, 2000);

  // Filters: default orderbookFilters stays 2 filters (v0.4.x backward compat); opt-in + orderbookCapFilter target kind 32872.
  const capFilter = ob.orderbookCapFilter({ now: NOW });
  assert.deepEqual(capFilter.kinds, [32872]);
  assert.deepEqual(capFilter["#t"], ["no1d-swap-handover-v1"]);
  const withCaps = ob.orderbookFilters({ now: NOW, includeHandoverCaps: true });
  assert.equal(withCaps.length, 3);
  assert.deepEqual(withCaps[2], capFilter);

  const makerSk = note.generateSecretKey();
  const makerPrivHex = makerSk.toString("hex");
  const hSk = note.generateSecretKey();
  const hpub = note.getPublicKey(hSk);
  const d = ob.newOrderId();

  // Build main v2 offer event (exact unchanged schema, zero handover tags on offer!)
  const offerEv = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: makerSk,
    d,
    now: NOW,
    powBits: 4,
  });
  assert.equal(offerEv.tags.some((t) => t[0] === "hpub" || t[0] === "hv"), false);

  // Build companion capability note with default PoW >= 16 bits!
  const capEv16 = await ob.buildHandoverCapEventAsync({
    privkeyHex: makerPrivHex,
    d,
    offerId: offerEv.id,
    hpub,
    status: "open",
    expiration: NOW + 3600,
    nowSec: NOW + 1,
    // default powBits = 16
  });
  assert.equal(capEv16.kind, 32872);
  assert.equal(capEv16.pubkey, offerEv.pubkey);
  assert.equal(capEv16.content, "");
  assert.ok(pow.difficultyOf(capEv16) >= 16);

  const parsedCap = ob.parseHandoverCapEvent(capEv16, { nowSec: NOW + 1 });
  assert.equal(parsedCap.ok, true, parsedCap.reason);
  assert.equal(parsedCap.cap.d, d);
  assert.equal(parsedCap.cap.offerId, offerEv.id);
  assert.equal(parsedCap.cap.hpub, hpub);
  assert.equal(parsedCap.cap.hv, 1);
  assert.equal(parsedCap.cap.status, "open");
  assert.ok(parsedCap.cap.pow_bits >= 16);

  // Verify NIP-33 relay co-existence: publishing offer (32871) and cap (32872) with SAME pubkey & SAME d keeps BOTH on FakeRelay!
  const fakeNet = new FakeNetwork();
  const relay = fakeNet.add("wss://nos.lol");
  relay.store(offerEv);
  relay.store(capEv16);
  assert.equal(relay.eventList.length, 2, "kind 32872 cap must NEVER overwrite kind 32871 offer on NIP-33 relays");
  assert.ok(relay.events.has(offerEv.id));
  assert.ok(relay.events.has(capEv16.id));

  // Order-independent join: (a) offer then cap, AND (b) cap then offer!
  const bookOfferFirst = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 2 });
  bookOfferFirst.ingest(offerEv);
  assert.equal(bookOfferFirst.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids[0].handover, null);
  bookOfferFirst.ingest(capEv16);
  const snap1 = bookOfferFirst.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" });
  assert.deepEqual(snap1.bids[0].handover, { v: 1, pub: hpub });
  assert.deepEqual(bookOfferFirst.getOrder(offerEv.pubkey, d).handover, { v: 1, pub: hpub });
  // orderbook-view exposes handover cleanly
  const view1 = obView.buildOrderbookView(snap1, { now: NOW + 2 });
  assert.deepEqual(view1.sides.bids[0].handover, { v: 1, pub: hpub });
  assert.ok(JSON.stringify(view1).includes(hpub));

  const bookCapFirst = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 2 });
  bookCapFirst.ingest(capEv16);
  bookCapFirst.ingest(offerEv);
  const snap2 = bookCapFirst.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" });
  assert.deepEqual(snap2.bids[0].handover, { v: 1, pub: hpub });

  // Spoofing attack: DIFFERENT pubkey signs a valid cap referencing maker's exact (d, offerEv.id) -> MUST NOT hijack offer!
  const attackerSk = note.generateSecretKey();
  const attackerHpub = note.getPublicKey(note.generateSecretKey());
  const spoofCap = await ob.buildHandoverCapEventAsync({
    privkeyHex: attackerSk.toString("hex"),
    d,
    offerId: offerEv.id,
    hpub: attackerHpub,
    status: "open",
    expiration: NOW + 3600,
    nowSec: NOW + 10,
    powBits: 4,
  });
  const bookSpoof = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 11 });
  bookSpoof.ingestMany([offerEv, spoofCap]);
  const snapSpoof = bookSpoof.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" });
  assert.equal(snapSpoof.bids[0].handover, null, "spoofed cap from different pubkey must never attach to maker's offer");

  // Mismatched offerId (`e` tag) by SAME pubkey -> does NOT attach!
  const wrongECap = await ob.buildHandoverCapEventAsync({
    privkeyHex: makerPrivHex,
    d,
    offerId: "f".repeat(64),
    hpub,
    status: "open",
    expiration: NOW + 3600,
    nowSec: NOW + 10,
    powBits: 4,
  });
  const bookWrongE = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 11 });
  bookWrongE.ingestMany([offerEv, wrongECap]);
  assert.equal(bookWrongE.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids[0].handover, null);

  // Closing capability note clears order.handover to null, and replaying older open cap cannot resurrect it!
  const closeCap = await ob.buildHandoverCapEventAsync({
    privkeyHex: makerPrivHex,
    d,
    offerId: offerEv.id,
    hpub,
    status: "closed",
    expiration: NOW + 3600,
    nowSec: NOW + 20,
    powBits: 4,
  });
  bookOfferFirst.ingest(closeCap, { now: NOW + 21 });
  assert.equal(bookOfferFirst.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 21 }).bids[0].handover, null);
  const viewClosed = obView.buildOrderbookView(bookOfferFirst.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 21 }), { now: NOW + 21 });
  assert.equal(viewClosed.sides.bids[0].handover, null);
  // Replay older open cap -> superseded
  const replayRes = bookOfferFirst.ingest(capEv16, { now: NOW + 22 });
  assert.equal(replayRes.action, "superseded");
  assert.equal(bookOfferFirst.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 22 }).bids[0].handover, null);

  // Expired capability note clears handover to null
  const shortCap = await ob.buildHandoverCapEventAsync({
    privkeyHex: makerPrivHex,
    d,
    offerId: offerEv.id,
    hpub,
    status: "open",
    expiration: NOW + 60,
    nowSec: NOW + 30,
    powBits: 4,
  });
  const bookExp = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 35 });
  bookExp.ingestMany([offerEv, shortCap]);
  assert.deepEqual(bookExp.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 35 }).bids[0].handover, { v: 1, pub: hpub });
  assert.equal(bookExp.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW + 61 }).bids[0].handover, null);

  // Legacy offer without companion cap -> unchanged with handover: null; legacy offer WITH companion cap -> attaches cleanly!
  const sepoliaBob = makeSettings({
    role: "bob",
    contract: SEPOLIA_CONTRACT,
    amount_micronoid: "10000000",
    amount_wei: "2000000000000000",
    alice_noid: null,
    alice_eth: null,
    bob_eth: null,
  });
  const legacySk = note.generateSecretKey();
  const legacyD = ob.newOrderId();
  const legacyEv = op.buildEvent({
    secret: legacySk,
    d: legacyD,
    status: "open",
    code: inv.encodeCode(sepoliaBob, BOB_ETH),
    note: "legacy untouched",
    now: NOW,
    expiresAt: NOW + 3600,
    powBits: 4,
  });
  const bookLeg = ob.createOrderbook({ minPowBits: 4, now: () => NOW + 5 });
  bookLeg.ingest(legacyEv);
  const legSnap0 = bookLeg.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" });
  assert.equal(legSnap0.bids[0].legacy, true);
  assert.equal(legSnap0.bids[0].handover, null);
  assert.equal(obView.buildOrderbookView(legSnap0, { now: NOW + 5 }).sides.bids[0].handover, null);

  const legacyCap = await ob.buildHandoverCapEventAsync({
    privkeyHex: legacySk.toString("hex"),
    d: legacyD,
    offerId: legacyEv.id,
    hpub,
    status: "open",
    expiration: NOW + 3600,
    nowSec: NOW + 2,
    powBits: 4,
  });
  bookLeg.ingest(legacyCap);
  assert.deepEqual(bookLeg.snapshot({ chain: "eth", network: "sepolia", asset: "ETH" }).bids[0].handover, { v: 1, pub: hpub });

  // Adversarial capability events rejected by parseHandoverCapEvent:
  const baseTags = [
    ["d", d],
    ["t", ob.HANDOVER_CAP_TAG],
    ["e", offerEv.id],
    ["hpub", hpub],
    ["hv", "1"],
    ["status", "open"],
    ["expiration", String(NOW + 3600)],
  ];
  const signCapRaw = (over = {}, bits = 4) =>
    buildSignedRaw(
      makerSk,
      {
        kind: ob.HANDOVER_CAP_KIND,
        created_at: NOW,
        tags: baseTags,
        content: "",
        ...over,
      },
      bits,
    );

  // Unknown tag (e.g. untrusted relay URL!)
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ tags: [...baseTags, ["relay", "wss://evil.example"]] }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  // Duplicate tag
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ tags: [...baseTags, ["hpub", hpub]] }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  // Non-empty content
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ content: "evil" }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  // Wrong kind (32871)
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ kind: ob.ORDERBOOK_KIND }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  // Low PoW (8 bits vs default 16)
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({}, 8), { nowSec: NOW }).ok, false);
  // Invalid hpub: all-zero (not on secp256k1), non-hex, off-curve x=5 (5^3+7=132 -> check known invalid x=0 and x=p)
  for (const badHpub of ["0".repeat(64), "f".repeat(64), "not-hex", hpub.toUpperCase()]) {
    const badTags = baseTags.map((t) => (t[0] === "hpub" ? ["hpub", badHpub] : t));
    assert.equal(ob.parseHandoverCapEvent(signCapRaw({ tags: badTags }), { nowSec: NOW, minPowBits: 4 }).ok, false, `bad hpub ${badHpub}`);
  }
  // Wrong hv ("2") and invalid status ("taken")
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ tags: baseTags.map((t) => (t[0] === "hv" ? ["hv", "2"] : t)) }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ tags: baseTags.map((t) => (t[0] === "status" ? ["status", "taken"] : t)) }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  // Bad e tag
  assert.equal(ob.parseHandoverCapEvent(signCapRaw({ tags: baseTags.map((t) => (t[0] === "e" ? ["e", "short"] : t)) }), { nowSec: NOW, minPowBits: 4 }).ok, false);
  // Forged signature
  const forgedCap = { ...capEv16, sig: capEv16.sig.slice(0, -1) + (capEv16.sig.endsWith("0") ? "1" : "0") };
  assert.equal(ob.parseHandoverCapEvent(forgedCap, { nowSec: NOW + 1 }).ok, false);

  // Bounded capability map prevents memory DoS
  const tinyBook = ob.createOrderbook({ minPowBits: 4, maxHandoverCaps: 2, maxCapsPerPubkey: 2, now: () => NOW });
  for (let i = 0; i < 2; i++) {
    const sk = note.generateSecretKey();
    const ev = await ob.buildHandoverCapEventAsync({
      privkeyHex: sk.toString("hex"),
      d: ob.newOrderId(),
      offerId: crypto.randomBytes(32).toString("hex"),
      hpub,
      expiration: NOW + 3600,
      nowSec: NOW,
      powBits: 4,
    });
    assert.equal(tinyBook.ingest(ev).ok, true);
  }
  const overflowCap = await ob.buildHandoverCapEventAsync({
    privkeyHex: note.generateSecretKey().toString("hex"),
    d: ob.newOrderId(),
    offerId: crypto.randomBytes(32).toString("hex"),
    hpub,
    expiration: NOW + 3600,
    nowSec: NOW,
    powBits: 4,
  });
  const overRes = tinyBook.ingest(overflowCap);
  assert.equal(overRes.ok, false);
  assert.match(overRes.reason, /capacity/i);
  assert.equal(tinyBook.stats().handoverCaps, 2);
});

test("20. [M-2] Live-order handover capability evicts oldest PoW-16 orphan cap when handoverCaps is full; rejects when all slots hold live-order caps", async () => {
  const hpub1 = note.getPublicKey(note.generateSecretKey());
  const hpub2 = note.getPublicKey(note.generateSecretKey());
  const hpub3 = note.getPublicKey(note.generateSecretKey());
  const book = ob.createOrderbook({
    minPowBits: 4,
    capMinPowBits: 16,
    maxHandoverCaps: 2,
    maxCapsPerPubkey: 2,
    now: () => NOW + 2,
  });

  // 1. Fill handoverCaps to capacity (2) with PoW-16 orphan caps (no matching orders in slots)
  for (let i = 0; i < 2; i++) {
    const orphanSk = note.generateSecretKey();
    const orphanCap = await ob.buildHandoverCapEventAsync({
      privkeyHex: orphanSk.toString("hex"),
      d: ob.newOrderId(),
      offerId: crypto.randomBytes(32).toString("hex"),
      hpub: hpub1,
      expiration: NOW + 3600,
      nowSec: NOW,
      // default PoW-16
    });
    assert.ok(pow.difficultyOf(orphanCap) >= 16);
    assert.equal(book.ingest(orphanCap).ok, true);
  }
  assert.equal(book.stats().handoverCaps, 2);

  // Another PoW-16 orphan cap must still be rejected while table is full
  const extraOrphan = await ob.buildHandoverCapEventAsync({
    privkeyHex: note.generateSecretKey().toString("hex"),
    d: ob.newOrderId(),
    offerId: crypto.randomBytes(32).toString("hex"),
    hpub: hpub1,
    expiration: NOW + 3600,
    nowSec: NOW,
  });
  const extraOrphanRes = book.ingest(extraOrphan);
  assert.equal(extraOrphanRes.ok, false);
  assert.match(extraOrphanRes.reason, /capacity/i);

  // 2. Legitimate live open order + PoW-16 companion cap evicts oldest orphan and is accepted cleanly!
  const maker1Sk = note.generateSecretKey();
  const d1 = ob.newOrderId();
  const offer1 = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: maker1Sk,
    d: d1,
    now: NOW,
    powBits: 4,
  });
  assert.equal(book.ingest(offer1).ok, true);
  const cap1 = await ob.buildHandoverCapEventAsync({
    privkeyHex: maker1Sk.toString("hex"),
    d: d1,
    offerId: offer1.id,
    hpub: hpub1,
    expiration: NOW + 3600,
    nowSec: NOW + 1,
  });
  assert.ok(pow.difficultyOf(cap1) >= 16);
  const cap1Res = book.ingest(cap1);
  assert.equal(cap1Res.ok, true, cap1Res.reason);
  assert.equal(cap1Res.action, "inserted");
  assert.equal(book.stats().handoverCaps, 2);
  assert.deepEqual(book.getOrder(offer1.pubkey, d1).handover, { v: 1, pub: hpub1 });

  // 3. Second live open order + PoW-16 cap evicts the remaining orphan!
  const maker2Sk = note.generateSecretKey();
  const d2 = ob.newOrderId();
  const offer2 = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: maker2Sk,
    d: d2,
    now: NOW,
    powBits: 4,
  });
  assert.equal(book.ingest(offer2).ok, true);
  const cap2 = await ob.buildHandoverCapEventAsync({
    privkeyHex: maker2Sk.toString("hex"),
    d: d2,
    offerId: offer2.id,
    hpub: hpub2,
    expiration: NOW + 3600,
    nowSec: NOW + 1,
  });
  const cap2Res = book.ingest(cap2);
  assert.equal(cap2Res.ok, true, cap2Res.reason);
  assert.equal(book.stats().handoverCaps, 2);
  assert.deepEqual(book.getOrder(offer1.pubkey, d1).handover, { v: 1, pub: hpub1 });
  assert.deepEqual(book.getOrder(offer2.pubkey, d2).handover, { v: 1, pub: hpub2 });

  // 4. Now ALL maxHandoverCaps=2 entries are bound to live orders -> a 3rd live order's cap fails closed without evicting live caps!
  const maker3Sk = note.generateSecretKey();
  const d3 = ob.newOrderId();
  const offer3 = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: maker3Sk,
    d: d3,
    now: NOW,
    powBits: 4,
  });
  assert.equal(book.ingest(offer3).ok, true);
  const cap3 = await ob.buildHandoverCapEventAsync({
    privkeyHex: maker3Sk.toString("hex"),
    d: d3,
    offerId: offer3.id,
    hpub: hpub3,
    expiration: NOW + 3600,
    nowSec: NOW + 1,
  });
  const cap3Res = book.ingest(cap3);
  assert.equal(cap3Res.ok, false);
  assert.match(cap3Res.reason, /capacity/i);
  assert.equal(book.stats().handoverCaps, 2);
  assert.deepEqual(book.getOrder(offer1.pubkey, d1).handover, { v: 1, pub: hpub1 });
  assert.deepEqual(book.getOrder(offer2.pubkey, d2).handover, { v: 1, pub: hpub2 });
  assert.equal(book.getOrder(offer3.pubkey, d3).handover, null);
});


// ------------------------------------------------------------------ 21-22. [Workstream A] ETH v2 ERC-20 Invites (Orderbook v2 + Legacy web-v1)

function encodeRawNo1dInv(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const csum = crypto.createHash("sha256").update(payload).digest().subarray(0, 4);
  return "no1dinv1:" + Buffer.concat([payload, csum]).toString("base64url");
}

test("21. [Workstream A] classifyEthInviteFields + valid v2 USDT/USDC invites on Mainnet & Sepolia (orderbook-v2 & legacy web-v1)", () => {
  const PIN_ERC20_MAINNET = ob.CHAIN_SPECS.eth.networks.mainnet.pinnedErc20Contract;
  const PIN_ERC20_SEPOLIA = ob.CHAIN_SPECS.eth.networks.sepolia.pinnedErc20Contract;
  const TOKENS = {
    mainnet: {
      USDT: ob.CHAIN_SPECS.eth.networks.mainnet.assets.USDT.tokenAddress,
      USDC: ob.CHAIN_SPECS.eth.networks.mainnet.assets.USDC.tokenAddress,
    },
    sepolia: {
      USDT: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress,
      USDC: ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDC.tokenAddress,
    },
  };

  // 21a. Direct unit tests for classifyEthInviteFields (positive + fail-closed malformed without throwing)
  const v1Ok = ob.classifyEthInviteFields({
    profile: "sepolia",
    contract_version: "2",
    noid_amount: "10",
    eth_amount: "0.001",
    contract: SEPOLIA_CONTRACT,
    bob_noid: BOB_NOID,
    bob_eth: ETH_BOB_CHECK,
  });
  assert.deepEqual(v1Ok, {
    ok: true,
    v: 1,
    asset: "ETH",
    decimals: 18,
    amountDec: "0.001",
    token: null,
    isErc20: false,
  });

  const v2Ok = ob.classifyEthInviteFields({
    profile: "production",
    eth_asset: "USDT",
    eth_token: TOKENS.mainnet.USDT,
    contract_version: "1",
    noid_amount: "100",
    token_amount: "5.25",
    contract: PIN_ERC20_MAINNET,
    bob_noid: BOB_NOID,
    bob_eth: ETH_BOB_CHECK,
  });
  assert.deepEqual(v2Ok, {
    ok: true,
    v: 2,
    asset: "USDT",
    decimals: 6,
    amountDec: "5.25",
    token: TOKENS.mainnet.USDT,
    isErc20: true,
  });

  for (const badFields of [
    null,
    undefined,
    [],
    {},
    { profile: "sepolia", contract_version: "1", noid_amount: "10", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_amount: 123, contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "USDT", eth_token: TOKENS.sepolia.USDT, contract: PIN_ERC20_SEPOLIA, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "USDT", token_amount: "5", contract: PIN_ERC20_SEPOLIA, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "DAI", eth_token: TOKENS.sepolia.USDT, token_amount: "5", contract: PIN_ERC20_SEPOLIA, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "USDC", eth_token: TOKENS.sepolia.USDC, token_amount: "5.1234567", contract: PIN_ERC20_SEPOLIA, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "USDC", eth_token: TOKENS.sepolia.USDC, token_amount: "5", eth_amount: "0.001", contract: PIN_ERC20_SEPOLIA, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "not-a-num", eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "", eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: null, eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: false, eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: 0, eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "0", eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "0.000000", eth_amount: "0.001", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_amount: "0", contract: SEPOLIA_CONTRACT, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
    { profile: "sepolia", contract_version: "1", noid_amount: "10", eth_asset: "USDT", eth_token: TOKENS.sepolia.USDT, token_amount: "0.000000", contract: PIN_ERC20_SEPOLIA, bob_noid: BOB_NOID, bob_eth: ETH_BOB_CHECK },
  ]) {
    const r = ob.classifyEthInviteFields(badFields);
    assert.equal(r.ok, false);
    assert.equal(r.code, "INVITE_MALFORMED");
  }

  // 21b. Valid v2 USDT & USDC invites on mainnet (cv=1) & sepolia (cv=1 and cv=2) in BOTH orderbook-v2 and legacy web-v1
  const cases = [
    { network: "mainnet", profile: "production", asset: "USDT", cv: 1, noid: "100000000", quote: "5250000", contract: PIN_ERC20_MAINNET },
    { network: "mainnet", profile: "production", asset: "USDC", cv: 1, noid: "250000000", quote: "12500000", contract: PIN_ERC20_MAINNET },
    { network: "sepolia", profile: "sepolia", asset: "USDT", cv: 1, noid: "10000000", quote: "2500000", contract: PIN_ERC20_SEPOLIA },
    { network: "sepolia", profile: "sepolia", asset: "USDC", cv: 2, noid: "15000000", quote: "3750000", contract: PIN_ERC20_SEPOLIA },
  ];

  for (const c of cases) {
    const token = TOKENS[c.network][c.asset];
    const code = inv.encodeCode(
      {
        role: "bob",
        profile: c.profile,
        v: 2,
        eth_asset: c.asset,
        eth_token: token,
        contract: c.contract,
        contract_version: c.cv,
        amount_micronoid: c.noid,
        eth_token_amount: c.quote,
        bob_noid: BOB_NOID,
      },
      ETH_BOB_CHECK,
    );

    const skV2 = note.generateSecretKey();
    const evV2 = ob.buildOrderEvent({
      secret: skV2,
      side: "buy-noid",
      chain: "eth",
      network: c.network,
      asset: c.asset,
      noid_micro: c.noid,
      quote_units: c.quote,
      maker_noid: BOB_NOID,
      maker_quote_addr: ETH_BOB_CHECK,
      contract_version: c.cv,
      invite: code,
      now: NOW,
      powBits: 4,
    });
    const parsedV2 = ob.parseAnyBoardEvent(evV2, { now: NOW, minPowBits: 4 });
    assert.equal(parsedV2.ok, true, `v2 ${c.network}/${c.asset}: ${parsedV2.reason}`);
    assert.equal(parsedV2.order.asset, c.asset);
    assert.equal(parsedV2.order.asset_decimals, 6);
    assert.equal(parsedV2.order.quote_units, BigInt(c.quote));
    assert.equal(parsedV2.order.noid_micro, BigInt(c.noid));
    assert.equal(parsedV2.order.invite, code);

    const skLegacy = note.generateSecretKey();
    const legacyEv = op.buildEvent({
      secret: skLegacy,
      d: ob.newOrderId(),
      status: "open",
      code,
      note: `legacy ${c.network} ${c.asset}`,
      now: NOW,
      expiresAt: NOW + 3600,
      powBits: 4,
    });
    const parsedLegacy = ob.parseAnyBoardEvent(legacyEv, { now: NOW, minPowBits: 4 });
    assert.equal(parsedLegacy.ok, true, `legacy ${c.network}/${c.asset}: ${parsedLegacy.reason}`);
    assert.equal(parsedLegacy.order.legacy, true);
    assert.equal(parsedLegacy.order.side, "buy-noid");
    assert.equal(parsedLegacy.order.chain, "eth");
    assert.equal(parsedLegacy.order.network, c.network);
    assert.equal(parsedLegacy.order.asset, c.asset);
    assert.equal(parsedLegacy.order.asset_decimals, 6);
    assert.equal(parsedLegacy.order.contract_version, c.cv);
    assert.equal(parsedLegacy.order.noid_micro, BigInt(c.noid));
    assert.equal(parsedLegacy.order.quote_units, BigInt(c.quote));
    assert.equal(parsedLegacy.order.maker_noid, BOB_NOID);
    assert.equal(parsedLegacy.order.maker_quote_addr, ETH_BOB_CHECK);

    const askEv = ob.buildOrderEvent({
      secret: note.generateSecretKey(),
      side: "sell-noid",
      chain: "eth",
      network: c.network,
      asset: c.asset,
      noid_micro: c.noid,
      quote_units: String(BigInt(c.quote) + 1_000_000n),
      maker_noid: ALICE_NOID,
      maker_quote_addr: ETH_ALICE_CHECK,
      contract_version: c.cv,
      now: NOW,
      powBits: 4,
    });
    const snap = ob.aggregateOrderbook([legacyEv, askEv], {
      chain: "eth",
      network: c.network,
      asset: c.asset,
      now: NOW,
      minPowBits: 4,
    });
    assert.equal(snap.bids.length, 1);
    assert.equal(snap.bids[0].legacy, true);
    assert.equal(snap.bids[0].asset, c.asset);
    assert.equal(snap.asks.length, 1);
    assert.equal(snap.crossed, false);
  }
});

test("22. [Workstream A] Cross-asset mismatch (no BigInt throw!), unpinned Sepolia/Mainnet ERC-20 contract & wrong token refusal", () => {
  const PIN_ERC20_MAINNET = ob.CHAIN_SPECS.eth.networks.mainnet.pinnedErc20Contract;
  const PIN_ERC20_SEPOLIA = ob.CHAIN_SPECS.eth.networks.sepolia.pinnedErc20Contract;
  const MAINNET_USDT = ob.CHAIN_SPECS.eth.networks.mainnet.assets.USDT.tokenAddress;
  const SEPOLIA_USDT = ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDT.tokenAddress;
  const SEPOLIA_USDC = ob.CHAIN_SPECS.eth.networks.sepolia.assets.USDC.tokenAddress;
  const ROGUE_CONTRACT = "0x3333333333333333333333333333333333333333";

  const sepoliaUsdtCode = inv.encodeCode(
    {
      role: "bob",
      profile: "sepolia",
      v: 2,
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      contract: PIN_ERC20_SEPOLIA,
      contract_version: 2,
      amount_micronoid: "10000000",
      eth_token_amount: "2000000",
      bob_noid: BOB_NOID,
    },
    ETH_BOB_CHECK,
  );

  const sepoliaEthCode = inv.encodeCode(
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

  const crossV2OnEth = ob.crossCheckOrderInvite(sepoliaUsdtCode, {
    side: "buy-noid",
    chain: "eth",
    network: "sepolia",
    asset: "ETH",
    contract_version: 2,
    noid_micro: 10_000_000n,
    quote_units: 1_000_000_000_000_000n,
    maker_noid: BOB_NOID,
    maker_quote_addr: ETH_BOB_CHECK,
  });
  assert.equal(crossV2OnEth.ok, false);
  assert.equal(crossV2OnEth.code, "INVITE_ASSET_MISMATCH");

  assert.throws(
    () => ob.previewOrder(makeOrderParams({ asset: "ETH", invite: sepoliaUsdtCode })),
    (e) => e instanceof ob.OrderbookError && e.code === "INVITE_ASSET_MISMATCH",
  );

  assert.throws(
    () =>
      ob.previewOrder(
        makeOrderParams({
          asset: "USDC",
          quote_units: "2000000",
          invite: sepoliaUsdtCode,
        }),
      ),
    (e) => e instanceof ob.OrderbookError && e.code === "INVITE_ASSET_MISMATCH",
  );

  for (const targetAsset of ["USDT", "USDC"]) {
    const r = ob.crossCheckOrderInvite(sepoliaEthCode, {
      side: "buy-noid",
      chain: "eth",
      network: "sepolia",
      asset: targetAsset,
      contract_version: 2,
      noid_micro: 10_000_000n,
      quote_units: 2_000_000n,
      maker_noid: BOB_NOID,
      maker_quote_addr: ETH_BOB_CHECK,
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, "INVITE_ASSET_MISMATCH");
  }

  const rogueSepoliaCode = inv.encodeCode(
    {
      role: "bob",
      profile: "sepolia",
      v: 2,
      eth_asset: "USDT",
      eth_token: SEPOLIA_USDT,
      contract: ROGUE_CONTRACT,
      contract_version: 2,
      amount_micronoid: "10000000",
      eth_token_amount: "2000000",
      bob_noid: BOB_NOID,
    },
    ETH_BOB_CHECK,
  );
  assert.equal(inv.parseCode(rogueSepoliaCode).ok, true, "precondition: invitation.js does not pin Sepolia ERC-20 contract");

  assert.throws(
    () =>
      ob.previewOrder(
        makeOrderParams({
          network: "sepolia",
          asset: "USDT",
          quote_units: "2000000",
          contract_version: 2,
          invite: rogueSepoliaCode,
        }),
      ),
    (e) => e instanceof ob.OrderbookError && e.code === "INVITE_UNPINNED",
  );

  const sk = note.generateSecretKey();
  const rogueLegacyEv = op.buildEvent({
    secret: sk,
    d: ob.newOrderId(),
    status: "open",
    code: rogueSepoliaCode,
    now: NOW,
    expiresAt: NOW + 3600,
    powBits: 4,
  });
  const rogueLegacyRes = ob.parseLegacyOfferEvent(rogueLegacyEv, { now: NOW, minPowBits: 4 });
  assert.equal(rogueLegacyRes.ok, false);
  assert.match(rogueLegacyRes.reason, /pinned ERC-20 HTLC contract/i);

  const rogueMainnetContractCode = encodeRawNo1dInv({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "mainnet",
    asset: "USDT",
    token: MAINNET_USDT,
    contract: ROGUE_CONTRACT,
    contract_version: 1,
    noid_micronoid: "100000000",
    token_amount: "5000000",
    bob_noid: BOB_NOID,
    bob_eth: ETH_BOB_CHECK,
  });
  const wrongTokenSepoliaCode = encodeRawNo1dInv({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "sepolia",
    asset: "USDT",
    token: SEPOLIA_USDC,
    contract: PIN_ERC20_SEPOLIA,
    contract_version: 2,
    noid_micronoid: "10000000",
    token_amount: "2000000",
    bob_noid: BOB_NOID,
    bob_eth: ETH_BOB_CHECK,
  });
  const mainnetCv2Code = encodeRawNo1dInv({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "mainnet",
    asset: "USDT",
    token: MAINNET_USDT,
    contract: PIN_ERC20_MAINNET,
    contract_version: 2,
    noid_micronoid: "100000000",
    token_amount: "5000000",
    bob_noid: BOB_NOID,
    bob_eth: ETH_BOB_CHECK,
  });
  const nativeContractOnErc20Code = encodeRawNo1dInv({
    kind: "no1d-swap-invitation",
    v: 2,
    network: "sepolia",
    asset: "USDT",
    token: SEPOLIA_USDT,
    contract: SEPOLIA_CONTRACT,
    contract_version: 2,
    noid_micronoid: "10000000",
    token_amount: "2000000",
    bob_noid: BOB_NOID,
    bob_eth: ETH_BOB_CHECK,
  });

  for (const [label, network, cv, noid, quote, badCode] of [
    ["rogue mainnet ERC-20 contract", "mainnet", 1, "100000000", "5000000", rogueMainnetContractCode],
    ["wrong token address", "sepolia", 2, "10000000", "2000000", wrongTokenSepoliaCode],
    ["mainnet cv=2", "mainnet", 2, "100000000", "5000000", mainnetCv2Code],
    ["native contract on ERC-20", "sepolia", 2, "10000000", "2000000", nativeContractOnErc20Code],
  ]) {
    assert.throws(
      () =>
        ob.previewOrder(
          makeOrderParams({
            network,
            asset: "USDT",
            contract_version: cv,
            noid_micro: noid,
            quote_units: quote,
            invite: badCode,
          }),
        ),
      (e) => e instanceof ob.OrderbookError,
      `orderbook-v2 must reject ${label}`,
    );

    const legacyBad = op.buildEvent({
      secret: sk,
      d: ob.newOrderId(),
      status: "open",
      code: badCode,
      now: NOW,
      expiresAt: NOW + 3600,
      powBits: 4,
    });
    assert.equal(ob.parseLegacyOfferEvent(legacyBad, { now: NOW, minPowBits: 4 }).ok, false, `legacy web-v1 must reject ${label}`);
  }

  assert.throws(
    () =>
      ob.previewOrder(
        makeOrderParams({
          side: "sell-noid",
          asset: "USDT",
          quote_units: "2000000",
          invite: sepoliaUsdtCode,
        }),
      ),
    (e) => e instanceof ob.OrderbookError && e.code === "INVITE_SIDE_MISMATCH",
  );

  for (const badOrder of [
    null,
    undefined,
    [],
    "not-an-object",
    { side: "buy-noid", chain: "eth", network: "sepolia", asset: "USDT", noid_micro: "not-a-bigint", quote_units: "2000000", maker_noid: BOB_NOID, maker_quote_addr: ETH_BOB_CHECK },
    { side: "buy-noid", chain: "eth", network: "sepolia", asset: "USDT", noid_micro: "10000000", quote_units: undefined, maker_noid: BOB_NOID, maker_quote_addr: ETH_BOB_CHECK },
    { side: "buy-noid", chain: "eth", network: "sepolia", asset: "USDT", noid_micro: "10000000", quote_units: "2000000", maker_noid: BOB_NOID, maker_quote_addr: null },
  ]) {
    const res = ob.crossCheckOrderInvite(sepoliaUsdtCode, badOrder);
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_ORDER");
  }
});

test("orderbookFilters include default limit: 200 and preVerified ingest skips double Schnorr while default ingest strictly verifies", () => {
  const filters = ob.orderbookFilters({ now: NOW, includeHandoverCaps: true });
  assert.equal(filters.length, 3);
  for (const f of filters) assert.equal(f.limit, 200);
  assert.equal(ob.orderbookCapFilter({ now: NOW }).limit, 200);

  const book = ob.createOrderbook({ now: () => NOW, minPowBits: 4 });
  const sk = note.generateSecretKey();
  const ev = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: sk,
    d: ob.newOrderId(),
    now: NOW,
    expirySeconds: 3600,
    powBits: 4,
  });
  // Tampered signature MUST still fail default ingest (HTTP /api/orderbook/ingest path)
  const forged = { ...ev, sig: ev.sig.slice(0, -2) + (ev.sig.endsWith("00") ? "ff" : "00") };
  assert.equal(book.ingest(forged, { now: NOW }).ok, false);
  // Valid event with preVerified: true (RelayPool path after RelayPool.onEvent already verified) succeeds
  const okRes = book.ingest(ev, { now: NOW, preVerified: true });
  assert.equal(okRes.ok, true);
  // Even with preVerified: true, malformed envelope without id/pubkey/sig/tags is still rejected
  assert.equal(book.ingest({ kind: ob.ORDERBOOK_KIND, tags: [] }, { now: NOW, preVerified: true }).ok, false);
});

test("ingestMany processes newest created_at first so fresh open offers are never crowded out by older closed tombstones", () => {
  const sk = note.generateSecretKey();
  const events = [];
  for (let i = 0; i < 30; i++) {
    events.push(
      ob.buildOrderEvent({
        ...makeOrderParams(),
        secret: sk,
        d: ob.newOrderId(),
        status: "closed",
        now: NOW - 1000 + i,
        expirySeconds: 3600,
        powBits: 4,
      }),
    );
  }
  const freshOpen = ob.buildOrderEvent({
    ...makeOrderParams(),
    secret: sk,
    d: ob.newOrderId(),
    status: "open",
    now: NOW,
    expirySeconds: 300,
    powBits: 4,
  });
  // Put all 30 older closed tombstones BEFORE the fresh open offer in relay arrival order,
  // with a tight maxSlotsPerPubkey = 10 to prove newest-first ordering keeps the open offer visible.
  const book = ob.createOrderbook({ now: () => NOW, minPowBits: 4, maxSlotsPerPubkey: 10 });
  book.ingestMany([...events, freshOpen], { now: NOW });
  const snap = book.snapshot({ chain: "eth", network: "sepolia", asset: "ETH", now: NOW });
  assert.equal(snap.bids.length, 1, "fresh open offer must remain visible despite 30 older closed tombstones");
  assert.equal(snap.bids[0].id, freshOpen.id);
});
