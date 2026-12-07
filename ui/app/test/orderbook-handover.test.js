"use strict";
/*
 * Comprehensive E2E & adversarial tests for `ui/app/lib/board/orderbook-handover.js`.
 *
 * Runs REAL NIP-59 giftwraps (`giftwrap.js`), REAL `RelayPool` (`relay.js`) over `FakeNetwork`
 * (`board-fake-relay.js`) on fixed `orderbook.RELAYS`, REAL AES-256-GCM vault-sealed `KeyStore`
 * (`keys.js`), REAL atomic `handoverfile.js` persistence, REAL EVM EIP-191 signatures (`ethers.Wallet`
 * verified offline by vendored secp256k1), and REAL Solana Ed25519 signatures (Node `crypto`).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("../../../eth/node_modules/ethers");

const N = require("../lib/board/note");
const G = require("../lib/board/giftwrap");
const ob = require("../lib/orderbook");
const inv = require("../lib/invitation");
const solInv = require("../lib/sol-invitation");
const { FILE: KEYS_FILE } = require("../lib/board/keys");
const {
  OrderbookHandoverManager,
  LEASE_MS,
  MAX_SESSIONS,
  HANDOVER_RELAYS,
  verifyEvmSignature,
  verifySolanaSignature,
  verifyHandoverSignature,
  defaultWriteBundleOnce,
} = require("../lib/board/orderbook-handover");
const { FakeNetwork, until, settle } = require("./board-fake-relay");
const { noidAddress } = require("./board-handover-harness");
const { makeSettings } = require("./steps-fixtures/settings");

const dirs = [];
function tmpDir(prefix = "no1d-ob-ho-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function makeVaultSealer(key = crypto.randomBytes(32)) {
  return {
    seal(plain, fileName) {
      const nonce = crypto.randomBytes(12);
      const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
      c.setAAD(Buffer.from(fileName));
      const ct = Buffer.concat([c.update(plain), c.final()]);
      return Buffer.from(
        JSON.stringify({
          v: 1,
          alg: "AES-256-GCM",
          nonce: nonce.toString("hex"),
          ct: ct.toString("hex"),
          tag: c.getAuthTag().toString("hex"),
        }) + "\n",
      );
    },
    open(sealed, fileName) {
      const o = JSON.parse(sealed.toString("utf8"));
      const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(o.nonce, "hex"));
      d.setAAD(Buffer.from(fileName));
      d.setAuthTag(Buffer.from(o.tag, "hex"));
      return Buffer.concat([d.update(Buffer.from(o.ct, "hex")), d.final()]);
    },
  };
}

function makeEd25519Key() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  const address = solInv.encodePubkey(rawPub);
  return {
    address,
    sign: (text) => "0x" + crypto.sign(null, Buffer.from(text, "utf8"), privateKey).toString("hex"),
  };
}

function setupFakeOrderbookRelays() {
  const net = new FakeNetwork();
  const relays = HANDOVER_RELAYS.map((url) => net.add(url));
  return { net, relays };
}

const BASE_NOW_S = 1_800_000_000;
const SEPOLIA_HTLC = "0x48Ce4D6cf3c175737532017e82B9261b51F8E5eF";
const MAINNET_ERC20_HTLC = "0x921f6A054D99cAf681D74Ca1508476B914F98507";
const MAINNET_USDC_TOKEN = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

const ALICE_NOID_PAYOUT = noidAddress("alice-ob-payout");
const ALICE_NOID_WALLET = noidAddress("alice-ob-wallet");
const BOB_NOID = noidAddress("bob-ob-receive");

// ------------------------------------------------------------------ 1. EVM Native & ERC-20 Full E2E

test("1. E2E EVM (native ETH + ERC-20 USDC): companion cap join -> NIP-59 giftwrap handshake -> real EIP-191 sigs -> verified 16-hex checkLine", async () => {
  for (const mode of ["native-eth", "erc20-usdc"]) {
    const { net, relays } = setupFakeOrderbookRelays();
    let clockMs = BASE_NOW_S * 1000;
    const nowFn = () => clockMs;

    const bobWallet = ethers.Wallet.createRandom();
    const alicePayoutWallet = ethers.Wallet.createRandom();
    const aliceSwapWallet = ethers.Wallet.createRandom();

    const bobDir = tmpDir(`bob-evm-${mode}-`);
    const aliceDir = tmpDir(`alice-evm-${mode}-`);
    const bobSealer = makeVaultSealer();
    const aliceSealer = makeVaultSealer();

    // Build verified v1 ETH or v2 ERC-20 USDC invitation + v2 orderbook offer
    const isErc20 = mode === "erc20-usdc";
    const inviteCode = isErc20
      ? inv.encodeCode(
          {
            ...makeSettings({
              role: "bob",
              profile: "production",
              chain_id: 1,
              contract: MAINNET_ERC20_HTLC,
              contract_version: 1,
              amount_micronoid: "100000000",
              amount_wei: "0",
              bob_noid: BOB_NOID,
              alice_noid: null,
              alice_eth: null,
              bob_eth: null,
            }),
            v: 2,
            contract_version: 1,
            eth_asset: "USDC",
            eth_token: MAINNET_USDC_TOKEN,
            eth_token_amount: "5000000",
          },
          bobWallet.address,
        )
      : inv.encodeCode(
          makeSettings({
            role: "bob",
            contract: SEPOLIA_HTLC,
            contract_version: 2,
            amount_micronoid: "10000000",
            amount_wei: "2000000000000000",
            bob_noid: BOB_NOID,
            alice_noid: null,
            alice_eth: null,
            bob_eth: null,
          }),
          bobWallet.address,
        );

    const offerSk = N.generateSecretKey();
    const offerD = ob.newOrderId();
    const offerEv = ob.buildOrderEvent({
      secret: offerSk,
      d: offerD,
      side: "buy-noid",
      chain: "eth",
      network: isErc20 ? "mainnet" : "sepolia",
      asset: isErc20 ? "USDC" : "ETH",
      contract_version: isErc20 ? 1 : 2,
      noid_micro: isErc20 ? "100000000" : "10000000",
      quote_units: isErc20 ? "5000000" : "2000000000000000",
      maker_noid: BOB_NOID,
      maker_quote_addr: bobWallet.address,
      invite: inviteCode,
      now: BASE_NOW_S,
      powBits: 4,
    });

    const makerEvents = { checked: [], funded: [] };
    const takerEvents = { checked: [], prepareCount: 0 };

    const makerMgr = new OrderbookHandoverManager({
      sealer: bobSealer,
      WebSocket: net.WebSocket,
      now: nowFn,
      poolOpts: { backoff: { baseMs: 5, maxMs: 40, factor: 2, jitter: 0 }, publishTimeoutMs: 500 },
    });
    const takerMgr = new OrderbookHandoverManager({
      sealer: aliceSealer,
      WebSocket: net.WebSocket,
      now: nowFn,
      poolOpts: { backoff: { baseMs: 5, maxMs: 40, factor: 2, jitter: 0 }, publishTimeoutMs: 500 },
    });

    const reg = makerMgr.registerOfferHandover({
      offerId: offerEv.id,
      d: offerD,
      dir: bobDir,
      chainFamily: "evm",
      bobNoid: BOB_NOID,
      bobSender: bobWallet.address,
      terms: { htlc: isErc20 ? MAINNET_ERC20_HTLC : SEPOLIA_HTLC },
      callbacks: {
        signAddresses: (_offer, text) => bobWallet.signMessage(text),
        readTip: async () => 5000,
        joinSwap: async (_offer, bundlePath, bundleJson) => {
          assert.ok(fs.existsSync(bundlePath), "bundle file written atomically before joinSwap");
          assert.equal(fs.readFileSync(bundlePath, "utf8"), bundleJson);
          return { exit_code: 0, digest: sha256(bundleJson) };
        },
        signChecked: (_offer, text) => bobWallet.signMessage(text),
        onChecked: (_offer, info) => makerEvents.checked.push(info),
        onFunded: (_offer, info) => makerEvents.funded.push(info),
      },
    });

    // Publish companion capability note and join in orderbook
    const capEv = await ob.buildHandoverCapEventAsync({
      privkeyHex: offerSk.toString("hex"),
      d: offerD,
      offerId: offerEv.id,
      hpub: reg.hpub,
      expiration: BASE_NOW_S + 3600,
      nowSec: BASE_NOW_S + 1,
      powBits: 4,
    });
    const book = ob.createOrderbook({ minPowBits: 4, now: () => BASE_NOW_S + 2 });
    book.ingestMany([offerEv, capEv]);
    const order = book.snapshot({ chain: "eth", network: isErc20 ? "mainnet" : "sepolia", asset: isErc20 ? "USDC" : "ETH" }).bids[0];
    assert.deepEqual(order.handover, { v: 1, pub: reg.hpub });

    await makerMgr.ready(3);

    const take = takerMgr.startTake({
      order,
      dir: aliceDir,
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: alicePayoutWallet.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: aliceSwapWallet.address },
      callbacks: {
        prepareAlice: async (session) => {
          takerEvents.prepareCount++;
          assert.equal(session.bobNoid, BOB_NOID);
          assert.equal(session.bobSender.toLowerCase(), bobWallet.address.toLowerCase());
          const bundleText = JSON.stringify({
            params: {
              h_create: 5030,
              bob_noid: session.bobNoid,
              eth: { bob_sender: session.bobSender, alice_receiver: aliceSwapWallet.address },
            },
          });
          return { bundle_text: bundleText, digest: sha256(bundleText) };
        },
        onChecked: (_session, check) => takerEvents.checked.push(check),
      },
    });

    // Wait until Bob joins and enters await_ready (still NO onChecked before readiness!)
    await until(() => makerMgr.getStatus(offerEv.id).phase === "await_ready", 5000, `${mode}: bob await_ready`);
    assert.equal(makerEvents.checked.length, 0, "maker must NOT mark checked/taken before readiness + approval");
    assert.equal(takerEvents.prepareCount, 1, "Alice prepared exactly once (Amendment E)");

    // Maker readiness + approval -> signs checked -> Alice verifies offline & records 16-hex checkLine
    makerMgr.setMakerReadiness(offerEv.id, { depositCovered: true, approvalInForce: true });
    await until(() => takerMgr.getStatus(take.takeId).phase === "checked", 5000, `${mode}: alice checked`);

    const aliceSt = takerMgr.getStatus(take.takeId);
    assert.ok(aliceSt.check);
    assert.equal(aliceSt.check.sigVerified, true);
    assert.equal(aliceSt.check.sig_verified, true);
    assert.equal(aliceSt.check.checkLine.length, 16);
    assert.equal(aliceSt.check.checkLine, aliceSt.check.digest.slice(0, 16));
    assert.equal(takerEvents.checked.length, 1);
    assert.equal(makerEvents.checked.length, 1);
    assert.equal(makerEvents.checked[0].digest, aliceSt.check.digest);

    // Alice reports funding -> Bob sees `funded` -> watching
    const txid = "0x" + "ab".repeat(32);
    takerMgr.reportTakerFunding(take.takeId, txid);
    await until(() => makerMgr.getStatus(offerEv.id).phase === "watching", 5000, `${mode}: bob watching`);
    assert.equal(makerEvents.funded.length, 1);
    assert.equal(makerEvents.funded[0].txid, txid);

    // Security audit: vault-sealed board-keys.json holds NO plaintext keys; handover-*.json holds NO secrets;
    // relays hold ONLY encrypted kind 1059 wraps (zero addresses in relay payloads).
    for (const dir of [bobDir, aliceDir]) {
      const rawKeys = fs.readFileSync(path.join(dir, KEYS_FILE), "utf8");
      const sealedObj = JSON.parse(rawKeys);
      assert.ok(sealedObj.ct && sealedObj.tag && sealedObj.nonce, "board-keys.json must be vault-sealed");
      assert.equal(rawKeys.includes('"keys"'), false);
      assert.equal(rawKeys.includes(reg.hpub), false);
      assert.equal(rawKeys.includes(take.takePub), false);
    }
    for (const r of relays) {
      for (const ev of r.eventList) {
        assert.equal(ev.kind, N.KINDS.WRAP);
        const s = JSON.stringify(ev);
        assert.equal(s.includes(BOB_NOID), false);
        assert.equal(s.includes(bobWallet.address), false);
        assert.equal(s.includes(aliceSwapWallet.address), false);
      }
    }

    makerMgr.stop();
    takerMgr.stop();
  }
});

// ------------------------------------------------------------------ 2. Solana SOL & SPL USDC Full E2E

test("2. E2E Solana (SOL & USDC): real Ed25519 signing/verification (no1d-swap-sol-v1) -> SolSwapPublic bundle -> verified 16-hex checkLine", async () => {
  const solProgram = makeEd25519Key().address;
  for (const asset of ["SOL", "USDC"]) {
    const { net, relays } = setupFakeOrderbookRelays();
    let clockMs = BASE_NOW_S * 1000;
    const nowFn = () => clockMs;

    const bobSol = makeEd25519Key();
    const alicePayoutSol = makeEd25519Key();
    const aliceSwapSol = makeEd25519Key();

    const bobDir = tmpDir(`bob-sol-${asset}-`);
    const aliceDir = tmpDir(`alice-sol-${asset}-`);

    const solInvite = solInv.encodeSolInvite(
      solInv.buildSolInvitation({
        network: "devnet",
        asset,
        program: solProgram,
        noid_micronoid: "10000000",
        sol_amount_units: asset === "SOL" ? "100000000" : "5000000",
        bob_noid: BOB_NOID,
        bob_sol: bobSol.address,
      }),
      { pinnedPrograms: { devnet: solProgram } },
    );

    const offerSk = N.generateSecretKey();
    const offerD = ob.newOrderId();
    const offerEv = ob.buildOrderEvent(
      {
        secret: offerSk,
        d: offerD,
        side: "buy-noid",
        chain: "sol",
        network: "devnet",
        asset,
        contract_version: 2,
        noid_micro: "10000000",
        quote_units: asset === "SOL" ? "100000000" : "5000000",
        maker_noid: BOB_NOID,
        maker_quote_addr: bobSol.address,
        invite: solInvite,
        now: BASE_NOW_S,
        powBits: 4,
      },
      { pinnedPrograms: { devnet: solProgram } },
    );

    const signedDomains = [];
    const makerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: nowFn,
      poolOpts: { backoff: { baseMs: 5, maxMs: 40, factor: 2, jitter: 0 }, publishTimeoutMs: 500 },
    });
    const takerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: nowFn,
      poolOpts: { backoff: { baseMs: 5, maxMs: 40, factor: 2, jitter: 0 }, publishTimeoutMs: 500 },
    });

    const reg = makerMgr.registerOfferHandover({
      offerId: offerEv.id,
      d: offerD,
      dir: bobDir,
      chainFamily: "sol",
      bobNoid: BOB_NOID,
      bobSender: bobSol.address,
      terms: { program: solProgram, ...(asset === "USDC" ? { mint: solInv.DEVNET_USDC_MINT_B58 } : {}) },
      callbacks: {
        signAddresses: (_offer, text) => {
          signedDomains.push(text.split("\n")[0]);
          return bobSol.sign(text);
        },
        readTip: async () => 9000,
        joinSwap: async (_offer, bundlePath, bundleJson) => {
          assert.ok(fs.existsSync(bundlePath));
          return { exit_code: 0, digest: sha256(bundleJson) };
        },
        signChecked: (_offer, text) => {
          signedDomains.push(text.split("\n")[0]);
          return bobSol.sign(text);
        },
      },
    });

    const capEv = await ob.buildHandoverCapEventAsync({
      privkeyHex: offerSk.toString("hex"),
      d: offerD,
      offerId: offerEv.id,
      hpub: reg.hpub,
      expiration: BASE_NOW_S + 3600,
      nowSec: BASE_NOW_S + 1,
      powBits: 4,
    });
    const book = ob.createOrderbook({ minPowBits: 4, pinnedPrograms: { devnet: solProgram }, now: () => BASE_NOW_S + 2 });
    book.ingestMany([offerEv, capEv]);
    const order = book.snapshot({ chain: "sol", network: "devnet", asset }).bids[0];
    assert.deepEqual(order.handover, { v: 1, pub: reg.hpub });

    await makerMgr.ready(3);

    const take = takerMgr.startTake({
      order,
      dir: aliceDir,
      pinnedPrograms: { devnet: solProgram },
      own: { noidPayout: ALICE_NOID_PAYOUT, solPayout: alicePayoutSol.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_sol: aliceSwapSol.address },
      callbacks: {
        prepareAlice: async (session) => {
          assert.equal(session.bobSender, bobSol.address);
          const bundleText = JSON.stringify({
            public: {
              h_create: 9020,
              bob_noid: session.bobNoid,
              sol: { bob_sender: session.bobSender, alice_receiver: aliceSwapSol.address, program_id: solProgram },
            },
          });
          return { bundle_text: bundleText, digest: sha256(bundleText) };
        },
      },
    });

    await until(() => makerMgr.getStatus(offerEv.id).phase === "await_ready", 5000, `sol ${asset} await_ready`);
    makerMgr.setMakerReadiness(offerEv.id, { depositCovered: true, approvalInForce: true });
    await until(() => takerMgr.getStatus(take.takeId).phase === "checked", 5000, `sol ${asset} checked`);

    const st = takerMgr.getStatus(take.takeId);
    assert.equal(st.check.sigVerified, true);
    assert.equal(st.check.sig_verified, true);
    assert.equal(st.check.bobSender, bobSol.address);
    assert.equal(st.check.checkLine, st.check.digest.slice(0, 16));
    assert.deepEqual(signedDomains, ["no1d-swap-sol-v1 addresses", "no1d-swap-sol-v1 checked"]);

    // Confirm Solana pubkeys never appeared in plaintext on relays
    for (const r of relays) {
      for (const ev of r.eventList) {
        assert.equal(JSON.stringify(ev).includes(bobSol.address), false);
      }
    }

    makerMgr.stop();
    takerMgr.stop();
  }
});

// ------------------------------------------------------------------ 3. Bait-and-Switch expectedBob Attack

test("3. Bait-and-switch expectedBob attack (EVM & Solana): attacker signs with own key -> Alice immediately rejects bad_addresses, zero prepare", async () => {
  // 3a. EVM bait-and-switch
  {
    const { net } = setupFakeOrderbookRelays();
    const realBob = ethers.Wallet.createRandom();
    const attackerBob = ethers.Wallet.createRandom();
    const alicePayout = ethers.Wallet.createRandom();
    const offerId = sha256("evm-bait-offer");
    const offerD = ob.newOrderId();

    const makerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: () => BASE_NOW_S * 1000,
    });
    const takerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: () => BASE_NOW_S * 1000,
    });

    // Attacker responds on hpub with attackerBob's address (validly signed by attackerBob!)
    const reg = makerMgr.registerOfferHandover({
      offerId,
      d: offerD,
      dir: tmpDir("atk-bob-evm-"),
      chainFamily: "evm",
      bobNoid: BOB_NOID,
      bobSender: attackerBob.address,
      callbacks: {
        signAddresses: (_o, text) => attackerBob.signMessage(text),
      },
    });
    await makerMgr.ready(3);

    let prepared = 0;
    let revoked = 0;
    const take = takerMgr.startTake({
      order: { id: offerId, chain: "eth", handover: { v: 1, pub: reg.hpub } },
      dir: tmpDir("vic-alice-evm-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: realBob.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: alicePayout.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
      callbacks: {
        prepareAlice: async () => {
          prepared++;
          return { bundle_text: "{}", digest: "0".repeat(64) };
        },
        revokeUnstarted: () => {
          revoked++;
        },
      },
    });

    await until(() => takerMgr.getStatus(take.takeId).phase === "stopped", 5000, "alice stops on bait-and-switch");
    const st = takerMgr.getStatus(take.takeId);
    assert.equal(st.stopped.code, "bad_addresses");
    assert.equal(st.stopped.endsSwap, false);
    assert.equal(st.stopped.keepWatching, true);
    assert.equal(st.stopped.keepRecovery, true);
    assert.equal(prepared, 0, "Alice MUST NOT prepare a bundle for a bait-and-switched address");
    assert.equal(revoked, 1);

    makerMgr.stop();
    takerMgr.stop();
  }

  // 3b. Solana bait-and-switch
  {
    const { net } = setupFakeOrderbookRelays();
    const realBob = makeEd25519Key();
    const attackerBob = makeEd25519Key();
    const alicePayout = makeEd25519Key();
    const offerId = sha256("sol-bait-offer");
    const offerD = ob.newOrderId();

    const makerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: () => BASE_NOW_S * 1000,
    });
    const takerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: () => BASE_NOW_S * 1000,
    });

    const reg = makerMgr.registerOfferHandover({
      offerId,
      d: offerD,
      dir: tmpDir("atk-bob-sol-"),
      chainFamily: "sol",
      bobNoid: BOB_NOID,
      bobSender: attackerBob.address,
      callbacks: {
        signAddresses: (_o, text) => attackerBob.sign(text),
      },
    });
    await makerMgr.ready(3);

    let prepared = 0;
    const take = takerMgr.startTake({
      order: { id: offerId, chain: "sol", handover: { v: 1, pub: reg.hpub } },
      dir: tmpDir("vic-alice-sol-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: realBob.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, solPayout: alicePayout.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_sol: makeEd25519Key().address },
      callbacks: {
        prepareAlice: async () => {
          prepared++;
          return { bundle_text: "{}", digest: "0".repeat(64) };
        },
      },
    });

    await until(() => takerMgr.getStatus(take.takeId).phase === "stopped", 5000, "sol alice stops on bait-and-switch");
    assert.equal(takerMgr.getStatus(take.takeId).stopped.code, "bad_addresses");
    assert.equal(prepared, 0);

    makerMgr.stop();
    takerMgr.stop();
  }
});

// ------------------------------------------------------------------ 4. Forged / Wrong-Signer Signatures

test("4. Forged / wrong-signer bob_addresses AND wrong-signer checked signatures are strictly rejected (EVM & Solana)", async () => {
  // 4a. Wrong signer on bob_addresses (Solana Ed25519)
  {
    const { net } = setupFakeOrderbookRelays();
    const realBob = makeEd25519Key();
    const wrongSigner = makeEd25519Key();
    const alicePayout = makeEd25519Key();
    const offerId = sha256("forged-addr-sol");
    const makerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });
    const takerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });

    const reg = makerMgr.registerOfferHandover({
      offerId,
      d: ob.newOrderId(),
      dir: tmpDir("forged-addr-bob-"),
      chainFamily: "sol",
      bobNoid: BOB_NOID,
      bobSender: realBob.address,
      callbacks: {
        // Claims realBob.address, but signs with wrongSigner's key!
        signAddresses: (_o, text) => wrongSigner.sign(text),
      },
    });
    await makerMgr.ready(3);

    let prepared = 0;
    const take = takerMgr.startTake({
      order: { id: offerId, chain: "sol", handover: { v: 1, pub: reg.hpub } },
      dir: tmpDir("forged-addr-alice-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: realBob.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, solPayout: alicePayout.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_sol: makeEd25519Key().address },
      callbacks: {
        prepareAlice: async () => {
          prepared++;
          return { bundle_text: "{}", digest: "0".repeat(64) };
        },
      },
    });

    await until(() => takerMgr.getStatus(take.takeId).phase === "stopped", 5000, "alice rejects forged bob_addresses sig");
    assert.equal(takerMgr.getStatus(take.takeId).stopped.code, "bad_signature");
    assert.equal(prepared, 0);
    makerMgr.stop();
    takerMgr.stop();
  }

  // 4b. Valid bob_addresses, forged/wrong-signer checked signature (EVM EIP-191)
  {
    const { net } = setupFakeOrderbookRelays();
    const realBob = ethers.Wallet.createRandom();
    const wrongSigner = ethers.Wallet.createRandom();
    const alicePayout = ethers.Wallet.createRandom();
    const aliceSwap = ethers.Wallet.createRandom();
    const offerId = sha256("forged-checked-evm");

    const makerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });
    const takerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });

    const reg = makerMgr.registerOfferHandover({
      offerId,
      d: ob.newOrderId(),
      dir: tmpDir("forged-chk-bob-"),
      chainFamily: "evm",
      bobNoid: BOB_NOID,
      bobSender: realBob.address,
      callbacks: {
        signAddresses: (_o, text) => realBob.signMessage(text),
        readTip: async () => 5000,
        joinSwap: async (_o, _p, text) => ({ exit_code: 0, digest: sha256(text) }),
        // Signs `checked` with WRONG Ethereum key!
        signChecked: (_o, text) => wrongSigner.signMessage(text),
      },
    });
    await makerMgr.ready(3);

    let onCheckedCalled = 0;
    const take = takerMgr.startTake({
      order: { id: offerId, chain: "eth", handover: { v: 1, pub: reg.hpub } },
      dir: tmpDir("forged-chk-alice-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: realBob.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: alicePayout.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: aliceSwap.address },
      callbacks: {
        prepareAlice: async (s) => {
          const text = JSON.stringify({ params: { h_create: 5020, bob_noid: s.bobNoid, eth: { bob_sender: s.bobSender } } });
          return { bundle_text: text, digest: sha256(text) };
        },
        onChecked: () => {
          onCheckedCalled++;
        },
      },
    });

    await until(() => makerMgr.getStatus(offerId).phase === "await_ready", 5000, "bob await_ready");
    makerMgr.setMakerReadiness(offerId, { depositCovered: true, approvalInForce: true });
    await until(() => takerMgr.getStatus(take.takeId).phase === "stopped", 5000, "alice rejects forged checked sig");

    const st = takerMgr.getStatus(take.takeId);
    assert.equal(st.stopped.code, "bad_signature");
    assert.equal(st.check, null);
    assert.equal(onCheckedCalled, 0);

    makerMgr.stop();
    takerMgr.stop();
  }
});

// ------------------------------------------------------------------ 5. Take-Spam Concurrent Taker & Bounded Lease Auto-Release

test("5. Take-spam DoS defense: concurrent taker declined busy, public offer NOT delisted on bare take, lease releases on cancel & 10-min timeout", async () => {
  const { net } = setupFakeOrderbookRelays();
  let clockMs = BASE_NOW_S * 1000;
  const nowFn = () => clockMs;

  const bobWallet = ethers.Wallet.createRandom();
  const offerId = sha256("take-spam-offer");
  const offerD = ob.newOrderId();

  const onCheckedLog = [];
  const onFundedLog = [];
  const leaseReleases = [];

  const makerMgr = new OrderbookHandoverManager({
    sealer: makeVaultSealer(),
    WebSocket: net.WebSocket,
    now: nowFn,
    leaseMs: LEASE_MS,
  });
  const spammer1Mgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: nowFn });
  const concurrent2Mgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: nowFn });
  const spammer3Mgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: nowFn });
  const legit4Mgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: nowFn });

  const reg = makerMgr.registerOfferHandover({
    offerId,
    d: offerD,
    dir: tmpDir("lease-bob-"),
    chainFamily: "evm",
    bobNoid: BOB_NOID,
    bobSender: bobWallet.address,
    callbacks: {
      signAddresses: (_o, text) => bobWallet.signMessage(text),
      readTip: async () => 5000,
      joinSwap: async (_o, _p, text) => ({ exit_code: 0, digest: sha256(text) }),
      signChecked: (_o, text) => bobWallet.signMessage(text),
      onChecked: (_o, info) => onCheckedLog.push(info),
      onFunded: (_o, info) => onFundedLog.push(info),
      onLeaseReleased: (_o, info) => leaseReleases.push(info),
    },
  });
  await makerMgr.ready(3);

  const order = { id: offerId, chain: "eth", handover: { v: 1, pub: reg.hpub } };
  const makeTakerOpts = (dirPrefix, prepareFn) => ({
    order,
    dir: tmpDir(dirPrefix),
    expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
    own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: ethers.Wallet.createRandom().address },
    aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
    callbacks: { prepareAlice: prepareFn },
  });

  // Spammer 1 takes and stalls inside prepareAlice (never sends bundle)
  const take1 = spammer1Mgr.startTake(makeTakerOpts("spam1-", () => new Promise(() => {})));
  await until(() => makerMgr.getStatus(offerId).phase === "addresses_sent", 5000, "maker leased to spammer 1");
  assert.equal(makerMgr.getStatus(offerId).lease.active, true);
  assert.equal(makerMgr.getStatus(offerId).lease.taker, take1.takePub);
  assert.equal(onCheckedLog.length, 0, "bare take must NEVER trigger onChecked / public taken delisting");
  assert.equal(onFundedLog.length, 0);

  // Concurrent Taker 2 tries to take while lease is active -> declined "busy"
  const take2 = concurrent2Mgr.startTake(makeTakerOpts("conc2-", async () => ({ bundle_text: "{}", digest: "0".repeat(64) })));
  await until(() => concurrent2Mgr.getStatus(take2.takeId).phase === "stopped", 5000, "concurrent taker 2 declined busy");
  assert.equal(concurrent2Mgr.getStatus(take2.takeId).stopped.code, "declined");
  assert.match(concurrent2Mgr.getStatus(take2.takeId).stopped.reason, /busy/);

  // 5a. Spammer 1 cancels -> Maker auto-releases lease back to "open"
  spammer1Mgr.cancelTake(take1.takeId, "user");
  await until(() => makerMgr.getStatus(offerId).phase === "open", 5000, "maker lease auto-released on cancel");
  assert.equal(makerMgr.getStatus(offerId).lease, null);
  assert.equal(leaseReleases.length, 1);
  assert.equal(leaseReleases[0].taker, take1.takePub);

  // 5b. Spammer 3 takes and vanishes -> advance clock past LEASE_MS (10 min) -> step() auto-releases lease!
  const take3 = spammer3Mgr.startTake(makeTakerOpts("spam3-", () => new Promise(() => {})));
  await until(() => makerMgr.getStatus(offerId).phase === "addresses_sent", 5000, "maker leased to spammer 3");
  clockMs += LEASE_MS + 1000;
  makerMgr.step();
  await until(() => makerMgr.getStatus(offerId).phase === "open", 5000, "maker lease auto-released on 10-min timeout");
  await until(() => spammer3Mgr.getStatus(take3.takeId).phase === "stopped", 5000, "spammer 3 receives timeout cancel");
  assert.equal(leaseReleases.length, 2);
  assert.equal(leaseReleases[1].taker, take3.takePub);

  // Legitimate Taker 4 now takes cleanly and completes full handshake!
  const take4 = legit4Mgr.startTake(
    makeTakerOpts("legit4-", async (s) => {
      const text = JSON.stringify({ params: { h_create: 5025, bob_noid: s.bobNoid, eth: { bob_sender: s.bobSender } } });
      return { bundle_text: text, digest: sha256(text) };
    }),
  );
  await until(() => makerMgr.getStatus(offerId).phase === "await_ready", 5000, "legit taker 4 joined");
  makerMgr.setMakerReadiness(offerId, { depositCovered: true, approvalInForce: true });
  await until(() => legit4Mgr.getStatus(take4.takeId).phase === "checked", 5000, "legit taker 4 checked");
  assert.equal(onCheckedLog.length, 1);
  assert.equal(legit4Mgr.getStatus(take4.takeId).check.sigVerified, true);

  for (const m of [makerMgr, spammer1Mgr, concurrent2Mgr, spammer3Mgr, legit4Mgr]) m.stop();
});

// ------------------------------------------------------------------ 6. Amendment E Equivocation & Amendment F Post-Funding Safety

test("6. Amendment E equivocation (second differing bundle rejected + wx refuses overwrite) & Amendment F (cancel after funding keeps watch/recovery)", async () => {
  // 6a. Amendment E: defaultWriteBundleOnce refuses overwriting with different content (`wx`)
  const wxDir = tmpDir("am-e-wx-");
  const tk = "a".repeat(64);
  const p1 = defaultWriteBundleOnce(wxDir, tk, '{"bundle":1}');
  assert.equal(defaultWriteBundleOnce(wxDir, tk, '{"bundle":1}'), p1, "idempotent same content");
  assert.throws(() => defaultWriteBundleOnce(wxDir, tk, '{"bundle":2}'), /EEXIST|Amendment E|different content/);

  // 6b. Amendment E E2E: Alice sends bundle #1 -> Bob joins -> hostile 2nd differing bundle for step 2 arrives -> rejected as equivocation!
  {
    const { net, relays } = setupFakeOrderbookRelays();
    const bobWallet = ethers.Wallet.createRandom();
    const offerId = sha256("am-e-equivocation");
    const bobDir = tmpDir("am-e-bob-");
    const aliceDir = tmpDir("am-e-alice-");
    const aliceSealer = makeVaultSealer();

    const revokedMaker = [];
    const leaseReleases = [];
    const makerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });
    const takerMgr = new OrderbookHandoverManager({ sealer: aliceSealer, WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });

    const reg = makerMgr.registerOfferHandover({
      offerId,
      d: ob.newOrderId(),
      dir: bobDir,
      chainFamily: "evm",
      bobNoid: BOB_NOID,
      bobSender: bobWallet.address,
      callbacks: {
        signAddresses: (_o, text) => bobWallet.signMessage(text),
        readTip: async () => 5000,
        joinSwap: async (_o, _p, text) => ({ exit_code: 0, digest: sha256(text) }),
        signChecked: (_o, text) => bobWallet.signMessage(text),
        revokeUnstarted: (_o, info) => revokedMaker.push(info),
        onLeaseReleased: (_o, info) => leaseReleases.push(info),
      },
    });
    await makerMgr.ready(3);

    const bundle1Text = JSON.stringify({ params: { h_create: 5030, bob_noid: BOB_NOID, eth: { bob_sender: bobWallet.address } } });
    const take = takerMgr.startTake({
      order: { id: offerId, chain: "eth", handover: { v: 1, pub: reg.hpub } },
      dir: aliceDir,
      expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: ethers.Wallet.createRandom().address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
      callbacks: {
        prepareAlice: async () => ({ bundle_text: bundle1Text, digest: sha256(bundle1Text) }),
      },
    });

    await until(() => makerMgr.getStatus(offerId).phase === "await_ready", 5000, "bob joined bundle #1");
    const writtenPath = path.join(bobDir, "board", `bundle-${take.takePub.slice(0, 16)}.json`);
    assert.equal(fs.readFileSync(writtenPath, "utf8"), bundle1Text);

    // Inject a hostile second differing bundle for seq=2 signed by Alice's takeKey over NIP-59!
    const { KeyStore } = require("../lib/board/keys");
    const aliceKeys = new KeyStore(aliceDir, { sealer: aliceSealer });
    const takeSecret = aliceKeys.secretFor(take.takePub);
    const bundle2Text = JSON.stringify({ params: { h_create: 5031, bob_noid: BOB_NOID, eth: { bob_sender: bobWallet.address } }, equivocated: true });
    const equivMsg = JSON.stringify({
      v: 1,
      swap: offerId,
      taker: take.takePub,
      seq: 2,
      type: "bundle",
      body: { bundle: bundle2Text, digest: sha256(bundle2Text) },
    });
    const wrap = G.wrap({ kind: N.KINDS.HANDOVER, content: equivMsg }, takeSecret, reg.hpub, { now: BASE_NOW_S, backdateS: 0 }).wrap;
    takeSecret.fill(0);
    // Publish directly to relays
    await takerMgr.pool.publish(wrap);

    await until(() => leaseReleases.length === 1, 5000, "maker stops & revokes on equivocation");
    await until(() => takerMgr.getStatus(take.takeId).phase === "stopped", 5000, "taker stopped by maker cancel");
    assert.match(leaseReleases[0].reason, /two different messages for step 2/);
    assert.equal(revokedMaker.length, 1);
    assert.equal(revokedMaker[0].endsSwap, false);
    assert.equal(revokedMaker[0].keepWatching, true);
    assert.equal(revokedMaker[0].keepRecovery, true);
    // Original bundle file on disk was NEVER overwritten!
    assert.equal(fs.readFileSync(writtenPath, "utf8"), bundle1Text);

    makerMgr.stop();
    takerMgr.stop();
  }

  // 6c. Amendment F: cancel AFTER funding started keeps keepWatching: true, keepRecovery: true and NEVER releases committed maker lease!
  {
    const { net } = setupFakeOrderbookRelays();
    const bobWallet = ethers.Wallet.createRandom();
    const offerId = sha256("am-f-post-funding");
    const makerRevoked = [];
    const takerRevoked = [];
    const leaseReleases = [];

    const makerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });
    const takerMgr = new OrderbookHandoverManager({ sealer: makeVaultSealer(), WebSocket: net.WebSocket, now: () => BASE_NOW_S * 1000 });

    const reg = makerMgr.registerOfferHandover({
      offerId,
      d: ob.newOrderId(),
      dir: tmpDir("am-f-bob-"),
      chainFamily: "evm",
      bobNoid: BOB_NOID,
      bobSender: bobWallet.address,
      callbacks: {
        signAddresses: (_o, text) => bobWallet.signMessage(text),
        readTip: async () => 5000,
        joinSwap: async (_o, _p, text) => ({ exit_code: 0, digest: sha256(text) }),
        signChecked: (_o, text) => bobWallet.signMessage(text),
        revokeUnstarted: (_o, info) => makerRevoked.push(info),
        onLeaseReleased: (_o, info) => leaseReleases.push(info),
      },
    });
    await makerMgr.ready(3);

    const take = takerMgr.startTake({
      order: { id: offerId, chain: "eth", handover: { v: 1, pub: reg.hpub } },
      dir: tmpDir("am-f-alice-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: ethers.Wallet.createRandom().address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
      callbacks: {
        prepareAlice: async (s) => {
          const text = JSON.stringify({ params: { h_create: 5030, bob_noid: s.bobNoid, eth: { bob_sender: s.bobSender } } });
          return { bundle_text: text, digest: sha256(text) };
        },
        revokeUnstarted: (_s, info) => takerRevoked.push(info),
      },
    });

    await until(() => makerMgr.getStatus(offerId).phase === "await_ready", 5000, "am-f bob ready");
    makerMgr.setMakerReadiness(offerId, { depositCovered: true, approvalInForce: true });
    await until(() => takerMgr.getStatus(take.takeId).phase === "checked", 5000, "am-f alice checked");

    // Funding starts on Alice's side -> nothingFunded becomes false monotonically
    takerMgr.reportTakerFunding(take.takeId, "0x" + "cd".repeat(32));
    await until(() => makerMgr.getStatus(offerId).phase === "watching", 5000, "am-f bob watching");
    makerMgr.reportMakerFunding(offerId, false);

    // Alice cancels AFTER funding started -> Amendment F invariants!
    const aliceCancel = takerMgr.cancelTake(take.takeId, "user");
    assert.equal(aliceCancel.stopped, true);
    assert.equal(aliceCancel.endsSwap, false);
    assert.equal(aliceCancel.keepWatching, true);
    assert.equal(aliceCancel.keepRecovery, true);
    assert.equal(aliceCancel.nothingFunded, false);
    assert.equal(takerRevoked.length, 1);

    await until(() => makerMgr.getStatus(offerId).phase === "stopped", 5000, "am-f bob receives cancel and stops board only");
    const bobSt = makerMgr.getStatus(offerId);
    assert.equal(bobSt.stopped.endsSwap, false);
    assert.equal(bobSt.stopped.keepWatching, true);
    assert.equal(bobSt.stopped.keepRecovery, true);
    assert.equal(bobSt.stopped.nothingFunded, false);
    assert.equal(makerRevoked.length, 1);
    assert.equal(leaseReleases.length, 0, "committed/funded maker lease MUST NEVER auto-release to another taker");

    makerMgr.stop();
    takerMgr.stop();
  }
});

// ------------------------------------------------------------------ 7. Security Guards: Sealer Required, Zero SSRF, Rollback-on-Persist-Error

test("7. Security guards: mandatory vault sealer, zero SSRF (untrusted order.relays ignored), rollback-on-persist-error & offline verifiers", async () => {
  // 7a. Mandatory vault sealer (never plaintext board-keys.json!)
  assert.throws(() => new OrderbookHandoverManager({}), /sealer/);
  assert.throws(() => new OrderbookHandoverManager({ sealer: null }), /sealer/);

  // 7b. Zero SSRF: untrusted relays on order are NEVER dialed; RelayPool only dials orderbook.RELAYS!
  const dialedUrls = [];
  const { net } = setupFakeOrderbookRelays();
  class TrackingWS extends net.WebSocket {
    constructor(url) {
      dialedUrls.push(url);
      super(url);
    }
  }
  const bobWallet = ethers.Wallet.createRandom();
  const hpub = N.getPublicKey(N.generateSecretKey());
  const takerMgr = new OrderbookHandoverManager({
    sealer: makeVaultSealer(),
    WebSocket: TrackingWS,
    now: () => BASE_NOW_S * 1000,
  });
  takerMgr.startTake({
    order: {
      id: sha256("ssrf-offer"),
      chain: "eth",
      relays: ["wss://127.0.0.1:1337", "http://169.254.169.254/latest/meta-data", "wss://evil.attacker.invalid"],
      handover: { v: 1, pub: hpub },
    },
    dir: tmpDir("ssrf-alice-"),
    expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
    own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: ethers.Wallet.createRandom().address },
  });
  await settle(30);
  assert.deepEqual([...new Set(dialedUrls)].sort(), [...HANDOVER_RELAYS].sort());
  takerMgr.stop();

  // 7c. Rollback on persist error: if writeHandover throws, machine + state roll back and NO message is sent!
  let failWrites = false;
  const { net: net2 } = setupFakeOrderbookRelays();
  const makerMgr = new OrderbookHandoverManager({
    sealer: makeVaultSealer(),
    WebSocket: net2.WebSocket,
    now: () => BASE_NOW_S * 1000,
    writeHandover: (dir, role, obj) => {
      if (failWrites) {
        const e = new Error("ENOSPC");
        e.code = "ENOSPC";
        throw e;
      }
      return require("../lib/board/handoverfile").writeHandover(dir, role, obj);
    },
  });
  const offerId = sha256("rollback-offer");
  makerMgr.registerOfferHandover({
    offerId,
    d: ob.newOrderId(),
    dir: tmpDir("rollback-bob-"),
    chainFamily: "evm",
    bobNoid: BOB_NOID,
    bobSender: bobWallet.address,
  });
  assert.equal(makerMgr.getStatus(offerId).phase, "open");
  failWrites = true;
  makerMgr.cancelMaker(offerId, "user");
  // State rolled back cleanly to "open" because persist threw ENOSPC!
  assert.equal(makerMgr.getStatus(offerId).phase, "open");
  assert.equal(makerMgr.getStatus(offerId).error, "ENOSPC");
  makerMgr.stop();

  // 7d. Offline verifier sanity checks (EIP-191 + Ed25519)
  const w = ethers.Wallet.createRandom();
  const sigEvm = await w.signMessage("test-evm");
  assert.equal(verifyEvmSignature("test-evm", sigEvm, w.address), true);
  assert.equal(verifyEvmSignature("other-evm", sigEvm, w.address), false);
  assert.equal(verifyHandoverSignature("evm", "test-evm", sigEvm, w.address), true);
  assert.equal(verifyHandoverSignature("sol", "test-evm", sigEvm, w.address), false);

  const solKey = makeEd25519Key();
  const sigSol = solKey.sign("test-sol");
  assert.equal(verifySolanaSignature("test-sol", sigSol, solKey.address), true);
  assert.equal(verifySolanaSignature("other-sol", sigSol, solKey.address), false);
  assert.equal(verifyHandoverSignature("sol", "test-sol", sigSol, solKey.address), true);
  assert.equal(verifyHandoverSignature("evm", "test-sol", sigSol, solKey.address), false);
});

// ------------------------------------------------------------------ 8. [H-1 & L-4] Retry-After-Cancel, Active Duplicate Guard, Post-Stop Hygiene, Ed25519 S<L, Symlink EEXIST

test("8. [H-1] Retry-after-cancel evicts terminal take, findTaker returns live take #2, parallel take throws 409, cancelTake cancels live take #2, and MAX_SESSIONS prunes terminal history", async () => {
  const { net } = setupFakeOrderbookRelays();
  const bobWallet = ethers.Wallet.createRandom();
  const alicePayout = ethers.Wallet.createRandom();
  const offerId = sha256("retry-after-cancel-offer");
  const hpub = N.getPublicKey(N.generateSecretKey());

  const takerMgr = new OrderbookHandoverManager({
    sealer: makeVaultSealer(),
    WebSocket: net.WebSocket,
    now: () => BASE_NOW_S * 1000,
  });

  const makeSpec = (id = offerId) => ({
    order: { id, chain: "eth", handover: { v: 1, pub: hpub } },
    dir: tmpDir("retry-alice-"),
    expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
    own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: alicePayout.address },
    aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
  });

  // 1. Start take #1 -> parallel live take MUST be blocked with status 409
  const take1 = takerMgr.startTake(makeSpec());
  const entry1 = takerMgr.findTaker(offerId);
  assert.equal(entry1.takeId, take1.takeId);
  assert.ok(entry1.sub, "active take #1 has an open subscription");

  assert.throws(
    () => takerMgr.startTake(makeSpec()),
    (err) => err && err.status === 409 && err.code === "HANDOVER_ALREADY_ACTIVE",
    "parallel active take for the same offer must be blocked",
  );

  // 2. Cancel take #1 -> subscription is closed immediately on stop (L-4)
  const cancel1 = takerMgr.cancelTake(offerId, "user");
  assert.equal(cancel1.stopped, true);
  assert.equal(entry1.sub, null, "entry.sub must be closed on stop");
  assert.equal(takerMgr.getStatus(offerId).phase, "stopped");

  // 3. Retry startTake for the same offerId -> evicts terminal take #1 cleanly; findTaker returns live take #2!
  const take2 = takerMgr.startTake(makeSpec());
  assert.notEqual(take2.takeId, take1.takeId);
  assert.equal(takerMgr.takers.has(take1.takeId), false, "terminal take #1 must be evicted on retry");
  assert.equal(takerMgr.byPub.has(take1.takePub), false, "terminal take #1 pubkey must be evicted on retry");
  assert.equal(takerMgr.findTaker(offerId).takeId, take2.takeId);
  assert.equal(takerMgr.getStatus(offerId).takeId, take2.takeId);
  assert.notEqual(takerMgr.getStatus(offerId).phase, "stopped");

  // 4. Active duplicate check blocks take #3 while take #2 is live!
  assert.throws(
    () => takerMgr.startTake(makeSpec()),
    (err) => err && err.status === 409 && err.code === "HANDOVER_ALREADY_ACTIVE",
    "parallel live take #3 must be blocked while take #2 is active",
  );

  // 5. cancelTake(offerId) cancels LIVE take #2 cleanly (NOT stale take #1!)
  const cancel2 = takerMgr.cancelTake(offerId, "user");
  assert.equal(cancel2.stopped, true);
  assert.equal(takerMgr.getStatus(take2.takeId).phase, "stopped");
  assert.equal(takerMgr.findTaker(take2.takeId).sub, null);

  // 6. Reverse preference check on findTaker: even if a stopped entry precedes an active entry in map order, findTaker returns the active one!
  const take3 = takerMgr.startTake(makeSpec());
  const fakeOldStopped = {
    kind: "taker",
    role: "alice",
    takeId: "0".repeat(64),
    offerId,
    ourPub: "0".repeat(64),
    machine: { stopped: { reason: "old" } },
    state: { finished: false },
  };
  const reordered = new Map([[fakeOldStopped.takeId, fakeOldStopped], ...takerMgr.takers.entries()]);
  takerMgr.takers = reordered;
  assert.equal(takerMgr.findTaker(offerId).takeId, take3.takeId, "findTaker must prefer live active entry over older stopped entry");
  takerMgr.cancelTake(take3.takeId, "user");
  assert.equal(takerMgr.findTaker(offerId).takeId, take3.takeId, "findTaker must fall back to newest terminal entry when all are terminal");

  // 7. Terminal history can NEVER permanently exhaust MAX_SESSIONS!
  takerMgr.takers.clear();
  takerMgr.byPub.clear();
  for (let i = 0; i < MAX_SESSIONS; i++) {
    const tid = sha256(`term-session-${i}`);
    const oid = sha256(`term-offer-${i}`);
    const fakeTerm = {
      kind: "taker",
      role: "alice",
      takeId: tid,
      offerId: oid,
      ourPub: tid,
      machine: { stopped: { reason: "cancelled here" } },
      state: { finished: false },
      sub: null,
      inbox: [],
    };
    takerMgr.takers.set(tid, fakeTerm);
    takerMgr.byPub.set(tid, fakeTerm);
  }
  assert.equal(takerMgr.takers.size, MAX_SESSIONS);
  const freshOffer = sha256("after-max-terminal-sessions");
  const takeAfterFull = takerMgr.startTake(makeSpec(freshOffer));
  assert.equal(takerMgr.findTaker(freshOffer).takeId, takeAfterFull.takeId);
  assert.equal(takerMgr.takers.size, MAX_SESSIONS, "oldest terminal session pruned to stay within MAX_SESSIONS");

  takerMgr.stop();
});

test("9. [L-4] Post-stop/post-finish sub close & onWrap ignore, non-canonical Ed25519 S>=L rejection, and defaultWriteBundleOnce symlink EEXIST refusal", async () => {
  // 9a. Post-stop & post-finish sub close and post-stop wraps ignored
  {
    const { net } = setupFakeOrderbookRelays();
    const bobWallet = ethers.Wallet.createRandom();
    const alicePayout = ethers.Wallet.createRandom();
    const offerId = sha256("l4-post-stop-offer");
    const hsec = N.generateSecretKey();
    const hpub = N.getPublicKey(hsec);

    const takerMgr = new OrderbookHandoverManager({
      sealer: makeVaultSealer(),
      WebSocket: net.WebSocket,
      now: () => BASE_NOW_S * 1000,
    });

    const take = takerMgr.startTake({
      order: { id: offerId, chain: "eth", handover: { v: 1, pub: hpub } },
      dir: tmpDir("l4-stop-alice-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: alicePayout.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
    });

    const entry = takerMgr.findTaker(take.takeId);
    let subClosedCount = 0;
    const origClose = entry.sub.close;
    entry.sub.close = () => {
      subClosedCount++;
      return origClose();
    };

    takerMgr.cancelTake(take.takeId, "user");
    assert.equal(subClosedCount, 1, "entry.sub.close() must be called immediately on stop");
    assert.equal(entry.sub, null, "entry.sub must be cleared on stop");

    // Feed a valid NIP-59 wrap addressed to the stopped takePub -> MUST be ignored immediately!
    const lateWrap = G.wrap(
      {
        kind: N.KINDS.HANDOVER,
        content: JSON.stringify({ v: 1, swap: offerId, taker: take.takePub, seq: 1, type: "accept", body: {} }),
      },
      hsec,
      take.takePub,
      { now: BASE_NOW_S, backdateS: 0 },
    ).wrap;
    const seenBefore = entry.seenWraps.size;
    takerMgr.onWrap(lateWrap);
    assert.equal(entry.inbox.length, 0, "post-stop wraps must never enter inbox");
    assert.equal(entry.seenWraps.size, seenBefore, "post-stop wraps must be dropped before unwrapping");

    // Also verify finish (release_board) closes entry.sub and ignores subsequent wraps!
    const offerId2 = sha256("l4-finish-offer");
    const take2 = takerMgr.startTake({
      order: { id: offerId2, chain: "eth", handover: { v: 1, pub: hpub } },
      dir: tmpDir("l4-finish-alice-"),
      expectedBob: { bob_noid: BOB_NOID, bob_sender: bobWallet.address },
      own: { noidPayout: ALICE_NOID_PAYOUT, ethPayout: alicePayout.address },
      aliceWallet: { alice_noid: ALICE_NOID_WALLET, alice_eth: ethers.Wallet.createRandom().address },
    });
    const entry2 = takerMgr.findTaker(take2.takeId);
    let sub2Closed = 0;
    const origClose2 = entry2.sub.close;
    entry2.sub.close = () => {
      sub2Closed++;
      return origClose2();
    };
    takerMgr.guarded(entry2, () => {
      const out = entry2.machine.finish("settled", BASE_NOW_S);
      takerMgr.applyMachineOut(entry2, out);
    });
    assert.equal(entry2.state.finished, true);
    assert.equal(sub2Closed, 1, "entry.sub.close() must be called on finish/release_board");
    assert.equal(entry2.sub, null);

    const lateWrap2 = G.wrap(
      {
        kind: N.KINDS.HANDOVER,
        content: JSON.stringify({ v: 1, swap: offerId2, taker: take2.takePub, seq: 1, type: "accept", body: {} }),
      },
      hsec,
      take2.takePub,
      { now: BASE_NOW_S, backdateS: 0 },
    ).wrap;
    const seen2Before = entry2.seenWraps.size;
    takerMgr.onWrap(lateWrap2);
    assert.equal(entry2.inbox.length, 0);
    assert.equal(entry2.seenWraps.size, seen2Before);

    takerMgr.stop();
  }

  // 9b. Explicit Ed25519 S < L canonicality check in verifySolanaSignature
  {
    const ED25519_L = 0x1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3edn;
    const solKey = makeEd25519Key();
    const msg = "no1d-swap-sol-v1 checked\n" + "aa".repeat(32) + "\n" + "bb".repeat(32) + "\n" + "cc".repeat(32);
    const validSig = solKey.sign(msg);
    assert.equal(verifySolanaSignature(msg, validSig, solKey.address), true);

    // Construct malleable signature with S' = S + L (little-endian)
    const sigBuf = Buffer.from(validSig.slice(2), "hex");
    let s = 0n;
    for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(sigBuf[i]);
    const sPlusL = s + ED25519_L;
    const malleableBuf = Buffer.from(sigBuf);
    let tmp = sPlusL;
    for (let i = 32; i < 64; i++) {
      malleableBuf[i] = Number(tmp & 0xffn);
      tmp >>= 8n;
    }
    assert.equal(verifySolanaSignature(msg, "0x" + malleableBuf.toString("hex"), solKey.address), false, "S + L malleable Ed25519 signature MUST be rejected");

    // Exact boundary S == L
    const exactLBuf = Buffer.from(sigBuf);
    let tmpL = ED25519_L;
    for (let i = 32; i < 64; i++) {
      exactLBuf[i] = Number(tmpL & 0xffn);
      tmpL >>= 8n;
    }
    assert.equal(verifySolanaSignature(msg, "0x" + exactLBuf.toString("hex"), solKey.address), false, "S == L boundary Ed25519 signature MUST be rejected");

    // High-byte S[31] = 0xff
    const highBuf = Buffer.from(sigBuf);
    highBuf[63] = 0xff;
    assert.equal(verifySolanaSignature(msg, "0x" + highBuf.toString("hex"), solKey.address), false, "S >= L high-byte Ed25519 signature MUST be rejected");
  }

  // 9c. defaultWriteBundleOnce refuses symlink on EEXIST (even if symlink target has identical content!)
  {
    const dir = tmpDir("l4-symlink-eexist-");
    const outsideDir = tmpDir("l4-symlink-outside-");
    const tk = "f".repeat(64);
    const content = '{"bundle":"identical"}';
    const outsideTarget = path.join(outsideDir, "outside.json");
    fs.writeFileSync(outsideTarget, content, { mode: 0o600 });

    const boardDir = path.join(dir, "board");
    fs.mkdirSync(boardDir, { recursive: true, mode: 0o700 });
    const bundlePath = path.join(boardDir, `bundle-${tk.slice(0, 16)}.json`);
    fs.symlinkSync(outsideTarget, bundlePath);

    assert.throws(
      () => defaultWriteBundleOnce(dir, tk, content),
      (err) => err && (err.code === "ELOOP" || /symbolic link|non-regular/i.test(err.message)),
      "defaultWriteBundleOnce must refuse symlink on EEXIST before reading",
    );
  }
});
