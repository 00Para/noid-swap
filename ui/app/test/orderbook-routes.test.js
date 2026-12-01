"use strict";
/**
 * Comprehensive unit & live-HTTP tests for:
 *   - `ui/app/lib/orderbook-view.js` (BigInt formatting, view DTOs, strict `swap-cli maker --quotes-out` reader)
 *   - `ui/app/lib/orderbook-routes.js` (`/api/orderbook/*` route handlers, containment, lock & body guards)
 *   - `ui/app/server.js` wiring in both terminal/console HTTP mode (`127.0.0.1:0`) and program mode (`no1d://app`)
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const ob = require("../lib/orderbook");
const obView = require("../lib/orderbook-view");
const obRoutes = require("../lib/orderbook-routes");
const note = require("../lib/board/note");
const solInv = require("../lib/sol-invitation");
const marketref = require("../lib/marketref");
const { AuditLog, FILE: AUDIT_FILE } = require("../lib/audit");
const { FILE: LOCK_FILE } = require("../lib/runlock");
const { toChecksum } = require("../lib/walletrun");
const { createServer, CSP_SCHEME } = require("../server");
const { makeEnv, request: programReq } = require("./program-harness");
const { ALICE_NOID, BOB_NOID, ALICE_ETH, BOB_ETH } = require("./steps-fixtures/settings");

const APP = path.join(__dirname, "..");
const NOW = 1_800_000_000;
const ETH_BOB_CHECK = toChecksum(BOB_ETH);
const ETH_ALICE_CHECK = toChecksum(ALICE_ETH);

function findSolKey(label, wantOnCurve) {
  for (let i = 0; i < 1000; i++) {
    const buf = crypto.createHash("sha256").update(`${label}:${i}`).digest();
    const b58 = solInv.encodePubkey(buf);
    if (solInv.isReservedSolanaPubkey(b58)) continue;
    if (solInv.isOnEd25519Curve(buf) === wantOnCurve) return b58;
  }
  throw new Error(`failed to derive Solana test key for ${label}`);
}

const SOL_MAKER_BOB = findSolKey("stage3b-bob", true);
const SOL_PROGRAM_MAINNET_TEST = findSolKey("stage3b-mainnet-test", true);

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "no1d-ob-routes-"));
}

function makeOrder(overrides = {}) {
  return {
    side: "buy-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    noid_micro: "100000000", // 100 NOID
    quote_units: "5000000", // 5 USDC (0.05 USDC/NOID)
    maker_noid: BOB_NOID,
    maker_quote_addr: ETH_BOB_CHECK,
    contract_version: 2,
    note: "clean quote",
    ...overrides,
  };
}

function makeMakerQuotesDoc(overrides = {}) {
  return {
    version: 1,
    mode: "dry-run",
    simulated: true,
    generated_at: NOW,
    halted: false,
    halt_reasons: [],
    quotes: [
      {
        quote_id: "q-eth-buy-0",
        side: "buy-noid",
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: "10000000",
        quote_units: "1000000000000000",
        tier_index: 0,
        tier_usd_cents: 10000,
        eff_price_e8: "5000000",
        expires_at: NOW + 300,
      },
      {
        quote_id: "q-sol-sell-0",
        side: "sell-noid",
        chain: "sol",
        network: "devnet",
        asset: "sol", // verifies lowercase Rust MakerAsset normalization
        noid_micro: "10000000",
        quote_units: "890880",
        tier_index: 1,
        tier_usd_cents: 25000,
        eff_price_e8: "5050000",
        expires_at: NOW + 300,
      },
    ],
    withdraw_quote_ids: ["q-old-1"],
    ...overrides,
  };
}

function rawHttp(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { host: `127.0.0.1:${port}`, ...headers };
    for (const k of Object.keys(reqHeaders)) {
      if (reqHeaders[k] === undefined) delete reqHeaders[k];
    }
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* not JSON */
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function withConsoleServer(opts, fn) {
  const server = createServer({
    mock: true,
    port: 0,
    host: "127.0.0.1",
    config: path.join(APP, "swaps.json"),
    mockDir: path.join(APP, "mock"),
    ...opts,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fn({ port, token: server.runToken, server });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withActionsConsoleServer(opts, fn) {
  const root = tmpDir();
  const runDir = path.join(root, "live-run-5");
  const pubDir = path.join(root, "pub");
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(pubDir, { recursive: true });
  const server = createServer({
    mock: true,
    port: 0,
    host: "127.0.0.1",
    config: path.join(APP, "swaps.json"),
    mockDir: path.join(APP, "mock"),
    runDirs: [runDir, pubDir],
    allowActions: true,
    skipFolderCheck: true,
    wslDistro: "Ubuntu-24.04",
    wslRunDir: "/home/u/live-run-5",
    helpersDir: "/home/u/live-run-5/bin",
    repoLiveDir: "/mnt/c/repo/scripts/live",
    autopilotIntervalMs: 0,
    actionsDeps: {
      exec: (a, b, c, cb) => cb(null, "", ""),
      spawnDetached: () => ({ unref() {}, on() {} }),
      pollWatch: false,
    },
    ...opts,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fn({ port, token: server.runToken, server, runDir, pubDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ 1. Self-containment & Exact BigInt Formatting

test("1. Self-containment (zero external deps) and exact BigInt formatAssetUnits / formatQuoteSummary", () => {
  for (const file of ["orderbook-view.js", "orderbook-routes.js"]) {
    const src = fs.readFileSync(path.join(APP, "lib", file), "utf8");
    const reqs = [...src.matchAll(/\brequire\(\s*(["'])([^"'\n]+)\1\s*\)/g)].map((m) => m[2]);
    for (const r of reqs) {
      assert.ok(r.startsWith("node:") || r.startsWith("./"), `${file} has disallowed require "${r}"`);
    }
  }

  // Exact formatting across NOID (6), ETH (18), USDT/USDC (6), SOL (9) with zero float rounding!
  assert.equal(obView.formatAssetUnits(10_000n, 6), "0.01"); // NOID dust
  assert.equal(obView.formatAssetUnits(20_000_000_000n, 6), "20000"); // 20,000 NOID
  assert.equal(obView.formatAssetUnits(890_880n, 9), "0.00089088"); // SOL rent floor
  assert.equal(obView.formatAssetUnits(2_500_000_000n, 6), "2500"); // USDT/USDC
  // 18-decimal wei precision where IEEE-754 double fails!
  assert.equal(obView.formatAssetUnits("100000000000000001", 18), "0.100000000000000001");
  assert.equal(obView.formatAssetUnits(100_000_000_000_000_002n, 18), "0.100000000000000002");
  // Exact BigInt half-up maxFrac rounding
  assert.equal(obView.formatAssetUnits(123_456_789n, 9, 4), "0.1235");
  assert.equal(obView.formatAssetUnits(123_450_000n, 9, 4), "0.1235");
  assert.equal(obView.formatAssetUnits(123_449_999n, 9, 4), "0.1234");
  assert.equal(obView.formatAssetUnits(0n, 18), "0");

  assert.throws(() => obView.formatAssetUnits(-1n, 6));
  assert.throws(() => obView.formatAssetUnits("1.5", 6));
  assert.throws(() => obView.formatAssetUnits(1n, 19));

  const buySummary = obView.formatQuoteSummary({
    side: "buy-noid",
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    noid_micro: 100_000_000n,
    quote_units: 5_000_000n,
  });
  assert.equal(buySummary.side_label, "Buy NOID");
  assert.equal(buySummary.noid_display, "100 NOID");
  assert.equal(buySummary.quote_display, "5 USDC");
  assert.equal(buySummary.price_display, "0.05 USDC/NOID");
  assert.equal(buySummary.summary, "Buy 100 NOID for 5 USDC (0.05 USDC/NOID)");

  const sellSummary = obView.formatQuoteSummary({
    side: "sell-noid",
    chain: "sol",
    network: "devnet",
    asset: "SOL",
    noid_micro: 10_000_000n,
    quote_units: 100_000_000n,
  });
  assert.equal(sellSummary.side_label, "Sell NOID");
  assert.equal(sellSummary.summary, "Sell 10 NOID for 0.1 SOL (0.01 SOL/NOID)");
});

// ------------------------------------------------------------------ 2. buildOrderbookView DTO (Crossed, Off-Market, Partial Fill, Sanitization)

test("2. buildOrderbookView produces JSON-safe DTOs with crossed, off_market, partial_fill, expires_in_secs & sanitized text", () => {
  const sk1 = note.generateSecretKey();
  const sk2 = note.generateSecretKey();
  const sk3 = note.generateSecretKey();

  // Reference: 1 NOID = 0.05 USDC -> 50_000n micro-USDC
  const bidHigh = ob.buildOrderEvent({
    ...makeOrder({ side: "buy-noid", noid_micro: "100000000", quote_units: "5200000", min_noid_micro: "10000000", note: "partial\u202e ok" }),
    secret: sk1,
    now: NOW,
    expirySeconds: 600,
    powBits: 4,
  });
  const bidOff = ob.buildOrderEvent({
    ...makeOrder({ side: "buy-noid", noid_micro: "100000000", quote_units: "3000000" }),
    secret: sk2,
    now: NOW,
    expirySeconds: 1200,
    powBits: 4,
  });
  const askCrossed = ob.buildOrderEvent({
    ...makeOrder({
      side: "sell-noid",
      noid_micro: "100000000",
      quote_units: "5000000",
      maker_noid: ALICE_NOID,
      maker_quote_addr: ETH_ALICE_CHECK,
    }),
    secret: sk3,
    now: NOW,
    expirySeconds: 900,
    powBits: 4,
  });

  const snap = ob.aggregateOrderbook([bidHigh, bidOff, askCrossed], {
    chain: "eth",
    network: "mainnet",
    asset: "USDC",
    now: NOW + 100,
    minPowBits: 4,
    refPriceScaled: 50_000n,
    warnDeviationBps: 2000,
  });
  const view = obView.buildOrderbookView(snap, { now: NOW + 100 });

  // Must serialize cleanly with JSON.stringify (zero BigInt leaks!).
  const serialized = JSON.stringify(view);
  assert.ok(serialized.length > 0);
  assert.equal(serialized.includes("\u202e"), false);

  assert.equal(view.pair.symbol, "NOID/USDC");
  assert.equal(view.pair.asset_decimals, 6);
  assert.equal(view.crossed, true);
  assert.equal(view.spread_bps < 0, true);
  assert.equal(view.mid_price_display, "0.051 USDC/NOID");
  assert.equal(view.totals.bid_noid_display, "200");
  assert.equal(view.totals.ask_noid_display, "100");
  assert.equal(view.totals.bid_noid_micro, "200000000");
  assert.equal(view.totals.ask_noid_micro, "100000000");
  assert.equal(view.off_market_count, 1);

  assert.equal(view.sides.bids.length, 2);
  assert.equal(view.sides.bids[0].partial_fill, true);
  assert.equal(view.sides.bids[0].legacy, false);
  assert.equal(view.sides.bids[0].expires_in_secs, 500);
  assert.equal(view.sides.bids[0].deviation_bps, 400);
  assert.equal(view.sides.bids[0].off_market, false);
  assert.equal(view.sides.bids[0].note, "partial ok");
  assert.equal(view.sides.bids[1].off_market, true);
  assert.equal(view.sides.bids[1].deviation_bps, -4000);

  assert.equal(view.best_bid.id, bidHigh.id);
  assert.equal(view.best_ask.id, askCrossed.id);
  // Warnings include crossed book, off-market count, and USDC freeze advisory.
  assert.ok(view.warnings.some((w) => /crossed/i.test(w)));
  assert.ok(view.warnings.some((w) => /deviate/i.test(w)));
  assert.ok(view.warnings.some((w) => /Circle/i.test(w)));
});

// ------------------------------------------------------------------ 3. parseMakerQuotesJson & parseMakerQuotesFile

test("3. parseMakerQuotesJson & parseMakerQuotesFile: valid round-trip + fail-closed adversarial rejections", () => {
  const dir = tmpDir();
  const doc = makeMakerQuotesDoc();
  const filePath = path.join(dir, "maker-quotes.json");
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });

  const okFile = obView.parseMakerQuotesFile(filePath);
  assert.equal(okFile.ok, true, okFile.reason);
  assert.equal(okFile.data.version, 1);
  assert.equal(okFile.data.mode, "dry-run");
  assert.equal(okFile.data.simulated, true);
  assert.equal(okFile.data.halted, false);
  assert.equal(okFile.data.quotes.length, 2);
  assert.equal(okFile.data.quotes[0].asset, "ETH");
  assert.equal(okFile.data.quotes[0].noid_display, "10");
  assert.equal(okFile.data.quotes[0].quote_display, "0.001");
  assert.equal(okFile.data.quotes[0].tier_usd_display, "$100");
  assert.equal(okFile.data.quotes[0].eff_price_usd_display, "$0.05");
  assert.equal(okFile.data.quotes[1].asset, "SOL");
  assert.equal(okFile.data.quotes[1].quote_display, "0.00089088");
  assert.deepEqual(okFile.data.withdraw_quote_ids, ["q-old-1"]);
  // Fully JSON-serializable
  assert.ok(JSON.stringify(okFile.data).length > 0);

  // Symlink refusal (O_NOFOLLOW)
  if (process.platform !== "win32") {
    const symPath = path.join(dir, "sym-quotes.json");
    fs.symlinkSync(filePath, symPath);
    const symRes = obView.parseMakerQuotesFile(symPath);
    assert.equal(symRes.ok, false);
    assert.equal(symRes.code, "SYMLINK_REFUSED");
  }

  // Oversize > 512 KiB refusal
  const hugePath = path.join(dir, "huge.json");
  fs.writeFileSync(hugePath, " ".repeat(obView.MAX_MAKER_QUOTES_BYTES + 10));
  const hugeFileRes = obView.parseMakerQuotesFile(hugePath);
  assert.equal(hugeFileRes.ok, false);
  assert.equal(hugeFileRes.code, "TOO_LARGE");

  // UTF-8 BOM refusal
  const bomPath = path.join(dir, "bom.json");
  fs.writeFileSync(bomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(doc), "utf8")]));
  assert.equal(obView.parseMakerQuotesFile(bomPath).code, "BOM");

  // Unconditional sol/mainnet refusal (even when pinnedPrograms.mainnet is passed!)
  const solMainDoc = makeMakerQuotesDoc({
    quotes: [{ ...doc.quotes[1], network: "mainnet", quote_units: "10000000" }],
  });
  assert.equal(obView.parseMakerQuotesJson(JSON.stringify(solMainDoc)).code, "MAINNET_NOT_DEPLOYED");
  assert.equal(
    obView.parseMakerQuotesJson(JSON.stringify(solMainDoc), { pinnedPrograms: { mainnet: SOL_PROGRAM_MAINNET_TEST } }).code,
    "MAINNET_NOT_DEPLOYED",
  );

  // Solana devnet / localnet USDT refusal (Solana USDT is mainnet-only)
  for (const [chain, network] of [["sol", "devnet"], ["sol", "localnet"]]) {
    const usdtBad = makeMakerQuotesDoc({
      quotes: [{ ...doc.quotes[0], chain, network, asset: "USDT", quote_units: "1000000" }],
    });
    const r = obView.parseMakerQuotesJson(JSON.stringify(usdtBad));
    assert.equal(r.ok, false);
    assert.equal(r.code, "UNSUPPORTED_ASSET");
  }
  // Ethereum Sepolia USDT (SepoliaMockUSDT) is supported in v0.3.0!
  const sepUsdtDoc = makeMakerQuotesDoc({
    quotes: [{ ...doc.quotes[0], chain: "eth", network: "sepolia", asset: "USDT", quote_units: "1000000" }],
  });
  const sepUsdtRes = obView.parseMakerQuotesJson(JSON.stringify(sepUsdtDoc));
  assert.equal(sepUsdtRes.ok, true, sepUsdtRes.reason);
  assert.equal(sepUsdtRes.data.quotes[0].asset, "USDT");

  // Native SOL < 890,880 lamports rent-floor refusal
  const lowSol = makeMakerQuotesDoc({
    quotes: [{ ...doc.quotes[1], quote_units: "890879" }],
  });
  assert.equal(obView.parseMakerQuotesJson(JSON.stringify(lowSol)).code, "BELOW_RENT_FLOOR");

  // NOID < 10,000 micro-NOID dust-floor refusal
  const lowNoid = makeMakerQuotesDoc({
    quotes: [{ ...doc.quotes[0], noid_micro: "9999" }],
  });
  assert.equal(obView.parseMakerQuotesJson(JSON.stringify(lowNoid)).code, "BELOW_DUST_FLOOR");

  // Numeric (float) noid_micro instead of base-10 string refused!
  const numAmount = makeMakerQuotesDoc({
    quotes: [{ ...doc.quotes[0], noid_micro: 10000000 }],
  });
  assert.equal(obView.parseMakerQuotesJson(JSON.stringify(numAmount)).code, "INVALID_AMOUNT");

  // Prototype pollution (raw & unicode-escaped), duplicate keys, secret keys, unknown keys refused!
  const protoRaw = JSON.stringify(doc).replace("{", '{"__proto__":{"pollutedMaker":true},');
  assert.equal(obView.parseMakerQuotesJson(protoRaw).code, "PROTOTYPE_POLLUTION");
  const protoEsc = JSON.stringify(doc).replace("{", '{"\\u005f_proto__":{"pollutedMaker":true},');
  assert.equal(obView.parseMakerQuotesJson(protoEsc).code, "PROTOTYPE_POLLUTION");
  assert.equal(({}).pollutedMaker, undefined);

  const dupRaw = JSON.stringify(doc).replace('"version":1', '"version":1,"version":1');
  assert.equal(obView.parseMakerQuotesJson(dupRaw).code, "DUPLICATE_KEY");

  const secretRaw = JSON.stringify(doc).replace("{", '{"private_key":"deadbeef",');
  assert.equal(obView.parseMakerQuotesJson(secretRaw).code, "FORBIDDEN_SECRET_KEY");
});

// ------------------------------------------------------------------ 4. Live HTTP /api/orderbook/* Auth, Cross-Site, Ingest & Snapshot

test("4. Live HTTP /api/orderbook/*: 401 auth, 403 cross-site, ingest -> snapshot sorted two-sided book + marketref deviation", async () => {
  const dataDir = tmpDir();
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

  await withActionsConsoleServer(
    {
      orderbookNow: () => NOW,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookDataDir: dataDir,
      orderbookMarketRef: () => ({ state: "ok", ref: refParsed.ref }),
      orderbookPublisher: async () => ({ accepted: 3, total: 3 }),
    },
    async ({ port, token }) => {
      const origin = `http://127.0.0.1:${port}`;
      const authGet = { "x-swap-token": token };
      const authPost = { "x-swap-token": token, origin, "content-type": "application/json" };

      // 401 missing / wrong token on GET & POST
      assert.equal((await rawHttp(port, { path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC" })).status, 401);
      assert.equal(
        (await rawHttp(port, { path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC", headers: { "x-swap-token": "wrong" } })).status,
        401,
      );
      assert.equal(
        (await rawHttp(port, { method: "POST", path: "/api/orderbook/ingest", headers: { origin, "content-type": "application/json" }, body: { events: [] } })).status,
        401,
      );

      // 403 cross-site / foreign origin on GET & POST
      assert.equal(
        (
          await rawHttp(port, {
            path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC",
            headers: { ...authGet, "sec-fetch-site": "cross-site" },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await rawHttp(port, {
            path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC",
            headers: { ...authGet, origin: "http://evil.example" },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await rawHttp(port, {
            method: "POST",
            path: "/api/orderbook/ingest",
            headers: { "x-swap-token": token, origin: "http://evil.example", "content-type": "application/json" },
            body: { events: [] },
          })
        ).status,
        403,
      );
      // 415 wrong content-type
      assert.equal(
        (
          await rawHttp(port, {
            method: "POST",
            path: "/api/orderbook/ingest",
            headers: { "x-swap-token": token, origin, "content-type": "text/plain" },
            body: "{}",
          })
        ).status,
        415,
      );

      // Build 2 bids + 2 asks and ingest via single + batch POST /api/orderbook/ingest
      const bidGood = ob.buildOrderEvent({
        ...makeOrder({ side: "buy-noid", noid_micro: "100000000", quote_units: "4950000" }),
        secret: note.generateSecretKey(),
        now: NOW,
        powBits: 4,
      });
      const bidOff = ob.buildOrderEvent({
        ...makeOrder({ side: "buy-noid", noid_micro: "100000000", quote_units: "3000000" }),
        secret: note.generateSecretKey(),
        now: NOW,
        powBits: 4,
      });
      const askGood = ob.buildOrderEvent({
        ...makeOrder({
          side: "sell-noid",
          noid_micro: "100000000",
          quote_units: "5050000",
          maker_noid: ALICE_NOID,
          maker_quote_addr: ETH_ALICE_CHECK,
        }),
        secret: note.generateSecretKey(),
        now: NOW,
        powBits: 4,
      });
      const askHigh = ob.buildOrderEvent({
        ...makeOrder({
          side: "sell-noid",
          noid_micro: "100000000",
          quote_units: "7000000",
          maker_noid: ALICE_NOID,
          maker_quote_addr: ETH_ALICE_CHECK,
        }),
        secret: note.generateSecretKey(),
        now: NOW,
        powBits: 4,
      });

      const ing1 = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/ingest",
        headers: authPost,
        body: { event: bidGood },
      });
      assert.equal(ing1.status, 200);
      assert.equal(ing1.json.ok, true);
      assert.equal(ing1.json.results.length, 1);
      assert.equal(ing1.json.results[0].ok, true);

      const ingBatch = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/ingest",
        headers: authPost,
        body: { events: [bidOff, askHigh, askGood] },
      });
      assert.equal(ingBatch.status, 200);
      assert.equal(ingBatch.json.results.every((r) => r.ok), true);

      // Batch > 10 events refused 400
      const tooMany = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/ingest",
        headers: authPost,
        body: { events: Array.from({ length: 11 }, () => bidGood) },
      });
      assert.equal(tooMany.status, 400);

      // GET /api/orderbook/snapshot returns sorted two-sided book + SafeTrade deviation
      const snapRes = await rawHttp(port, {
        path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC&warn_bps=2000",
        headers: authGet,
      });
      assert.equal(snapRes.status, 200);
      assert.equal(snapRes.json.ok, true);
      const v = snapRes.json.view;
      assert.deepEqual(v.sides.bids.map((b) => b.id), [bidGood.id, bidOff.id]);
      assert.deepEqual(v.sides.asks.map((a) => a.id), [askGood.id, askHigh.id]);
      assert.equal(v.spread_bps, 200);
      assert.equal(v.mid_price_display, "0.05 USDC/NOID");
      assert.equal(v.crossed, false);
      assert.equal(v.off_market_count, 2);
      assert.equal(v.sides.bids[0].deviation_bps, -100);
      assert.equal(v.sides.bids[1].off_market, true);

      // warn_bps clamping: 10 -> 50, 99999 -> 5000
      const clampedLow = await rawHttp(port, {
        path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC&warn_bps=10",
        headers: authGet,
      });
      assert.equal(clampedLow.json.view.warn_deviation_bps, 50);
      const clampedHigh = await rawHttp(port, {
        path: "/api/orderbook/snapshot?chain=eth&network=mainnet&asset=USDC&warn_bps=99999",
        headers: authGet,
      });
      assert.equal(clampedHigh.json.view.warn_deviation_bps, 5000);

      // Fail-closed sol/mainnet and devnet USDT rejected 409 on snapshot
      assert.equal(
        (await rawHttp(port, { path: "/api/orderbook/snapshot?chain=sol&network=mainnet&asset=SOL", headers: authGet })).status,
        409,
      );
      assert.equal(
        (await rawHttp(port, { path: "/api/orderbook/snapshot?chain=sol&network=devnet&asset=USDT", headers: authGet })).status,
        409,
      );
    },
  );
});

// ------------------------------------------------------------------ 5. Live HTTP Preview -> Post -> Status, Traversal, Oversize 413, Proto Pollution & Lock Enforcement

test("5. Live HTTP preview -> post -> status lifecycle, path traversal 403, oversize 413, prototype pollution 400 & assertLock 409", async () => {
  const baseDir = tmpDir();
  const subDir = path.join(baseDir, "swap-1");
  fs.mkdirSync(subDir);
  const outsideDir = tmpDir();
  const published = [];
  const audits = [];
  let locked = false;
  const clock = { now: NOW };

  await withActionsConsoleServer(
    {
      orderbookNow: () => clock.now,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookDataDir: baseDir,
      orderbookAssertLock: (action) => {
        if (locked) throw Object.assign(new Error(`lock held by another console during ${action}`), { status: 409 });
      },
      orderbookAuditLog: (entry) => audits.push(entry),
      orderbookPublisher: async (ev) => {
        published.push(ev);
        return { accepted: 3, total: 3 };
      },
    },
    async ({ port, token }) => {
      const origin = `http://127.0.0.1:${port}`;
      const authPost = { "x-swap-token": token, origin, "content-type": "application/json" };

      const orderInput = makeOrder({
        chain: "sol",
        network: "devnet",
        asset: "USDC",
        noid_micro: "10000000",
        quote_units: "500000",
        maker_quote_addr: SOL_MAKER_BOB,
        note: "evening desk",
      });

      // 5a. Preview
      const pvRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/preview",
        headers: authPost,
        body: orderInput,
      });
      assert.equal(pvRes.status, 200);
      assert.equal(pvRes.json.ok, true);
      const digest = pvRes.json.preview.digest;
      assert.equal(digest.length, 32);
      assert.equal(typeof pvRes.json.preview.priceQuoteUnitsPerNoidScaled, "string");

      // 5b. Wrong confirm digest refused 409 before sidecar or publish
      const badConfirm = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/post",
        headers: authPost,
        body: { dir: "swap-1", order: orderInput, confirm: "0".repeat(32) },
      });
      assert.equal(badConfirm.status, 409);
      assert.equal(published.length, 0);
      assert.equal(fs.existsSync(path.join(subDir, ob.ORDERBOOK_FILE)), false);

      // 5c. Path traversal & symlink escape refused 403 (never leaking paths!)
      const symEscape = path.join(baseDir, "sym-escape");
      if (process.platform !== "win32") fs.symlinkSync(outsideDir, symEscape);
      for (const badDir of ["../outside", path.join(baseDir, "..", "escape"), outsideDir, "/etc", ...(process.platform !== "win32" ? ["sym-escape"] : [])]) {
        const tr = await rawHttp(port, {
          method: "POST",
          path: "/api/orderbook/post",
          headers: authPost,
          body: { dir: badDir, order: orderInput, confirm: digest },
        });
        assert.equal(tr.status, 403, `expected 403 for dir=${badDir}, got ${tr.status} ${tr.text}`);
        assert.equal(tr.text.includes(baseDir), false, "error must not leak baseDir");
        assert.equal(tr.text.includes(outsideDir), false, "error must not leak outsideDir");
      }

      // 5d. assertLock enforcement blocks /post when lock is not held
      locked = true;
      const lockedPost = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/post",
        headers: authPost,
        body: { dir: "swap-1", order: orderInput, confirm: digest },
      });
      assert.equal(lockedPost.status, 409);
      assert.equal(published.length, 0);
      locked = false;

      // 5e. Valid post succeeds -> writes atomic 0600 sidecar, zero secrets in response/audit
      const postRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/post",
        headers: authPost,
        body: { dir: "swap-1", order: orderInput, confirm: digest },
      });
      assert.equal(postRes.status, 200, postRes.text);
      assert.equal(postRes.json.ok, true);
      const activeD = postRes.json.posted.d;
      const onDisk = ob.readOrderbookState(subDir);
      assert.ok(onDisk && onDisk.d === activeD);
      assert.equal(postRes.text.includes(onDisk.secret), false, "HTTP response must never leak secret");
      assert.equal(JSON.stringify(audits).includes(onDisk.secret), false, "audit log must never leak secret");
      assert.equal(JSON.stringify(audits).includes(baseDir), false, "audit log must not leak paths");
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(path.join(subDir, ob.ORDERBOOK_FILE)).mode & 0o077, 0);
      }

      // 5f. /status rejects mismatched `d` (409) and respects assertLock (409)
      const wrongD = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/status",
        headers: authPost,
        body: { dir: "swap-1", status: "taken", d: "0".repeat(32) },
      });
      assert.equal(wrongD.status, 409);

      locked = true;
      const lockedStatus = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/status",
        headers: authPost,
        body: { dir: "swap-1", status: "taken", d: activeD },
      });
      assert.equal(lockedStatus.status, 409);
      locked = false;

      // 5g. Valid /status taken -> closed + withdraw: true
      clock.now = NOW + 60;
      const takenRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/status",
        headers: authPost,
        body: { dir: "swap-1", status: "taken", d: activeD },
      });
      assert.equal(takenRes.status, 200);
      assert.equal(takenRes.json.posted.status, "taken");

      clock.now = NOW + 120;
      const closedRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/status",
        headers: authPost,
        body: { dir: "swap-1", status: "closed", withdraw: true, d: activeD },
      });
      assert.equal(closedRes.status, 200);
      assert.equal(closedRes.json.posted.status, "closed");
      assert.equal(closedRes.json.posted.withdraw_requested, true);
      assert.equal(published.length, 4); // open, taken, closed, kind:5 delete

      // 5h. Oversize body 413 checks for all four POST endpoints
      assert.equal(
        (await rawHttp(port, { method: "POST", path: "/api/orderbook/status", headers: authPost, body: JSON.stringify({ dir: "swap-1", status: "closed", d: "a".repeat(1200) }) })).status,
        413,
      );
      assert.equal(
        (await rawHttp(port, { method: "POST", path: "/api/orderbook/preview", headers: authPost, body: JSON.stringify({ note: "x".repeat(4200) }) })).status,
        413,
      );
      assert.equal(
        (await rawHttp(port, { method: "POST", path: "/api/orderbook/post", headers: authPost, body: JSON.stringify({ note: "x".repeat(4200) }) })).status,
        413,
      );
      assert.equal(
        (await rawHttp(port, { method: "POST", path: "/api/orderbook/ingest", headers: authPost, body: JSON.stringify({ events: ["x".repeat(16500)] }) })).status,
        413,
      );

      // 5i. Prototype-pollution key rejected 400
      const protoPost = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/preview",
        headers: authPost,
        body: '{"__proto__":{"pollutedHttp":true},"side":"buy-noid"}',
      });
      assert.equal(protoPost.status, 400);
      assert.equal(({}).pollutedHttp, undefined);
    },
  );
});

// ------------------------------------------------------------------ 6. Program Mode (no1d://app) End-to-End Wiring Verification

test("6. Program mode (startProgramServer) wires /api/orderbook/* cleanly while preserving maxBody=16384 and CSP_SCHEME", async () => {
  const env = makeEnv();
  const published = [];
  try {
    const { srv, api } = await env.start({
      now: () => NOW * 1000,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookPublisher: async (ev) => {
        published.push(ev);
        return { accepted: 3, total: 3 };
      },
    });
    assert.equal(srv.maxBody, 16384);

    // Unauthenticated GET -> 401; cross-site GET -> 403
    assert.equal((await programReq(srv, null, "GET", "/api/orderbook/snapshot?chain=eth&network=sepolia&asset=ETH")).status, 401);
    assert.equal((await api("GET", "/api/orderbook/snapshot?chain=eth&network=sepolia&asset=ETH", undefined, { "sec-fetch-site": "cross-site" })).status, 403);

    const orderParams = makeOrder({
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_micro: "10000000",
      quote_units: "1000000000000000",
    });

    const pv = await api("POST", "/api/orderbook/preview", orderParams);
    assert.equal(pv.status, 200);
    assert.equal(pv.headers["content-security-policy"], CSP_SCHEME);

    const posted = await api("POST", "/api/orderbook/post", {
      order: orderParams,
      confirm: pv.body.preview.digest,
    });
    assert.equal(posted.status, 200);
    assert.equal(published.length, 1);

    // Ingest the published event and read snapshot through program mode!
    const ing = await api("POST", "/api/orderbook/ingest", { event: published[0] });
    assert.equal(ing.status, 200);
    assert.equal(ing.body.results[0].ok, true);

    const snap = await api("GET", "/api/orderbook/snapshot?chain=eth&network=sepolia&asset=ETH");
    assert.equal(snap.status, 200);
    assert.equal(snap.body.view.sides.bids.length, 1);
    assert.equal(snap.body.view.sides.bids[0].d, posted.body.posted.d);
  } finally {
    await env.cleanup();
  }
});

// ------------------------------------------------------------------ 7. Stage 3 Audit [HIGH-1] & [MEDIUM-2] Terminal Mode Actions Gate, Missing Origin 403 & Default AuditLog

test("7. [HIGH-1 & MEDIUM-2] Terminal read-only console blocks all orderbook POSTs (403); actions mode enforces Origin, RunLock & hash-chained AuditLog", async () => {
  // 7a. Read-only terminal console (no --allow-actions): GET snapshot works, ALL orderbook POST routes return 403.
  await withConsoleServer(
    {
      orderbookNow: () => NOW,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
    },
    async ({ port, token }) => {
      const origin = `http://127.0.0.1:${port}`;
      const authGet = { "x-swap-token": token };
      const authPost = { "x-swap-token": token, origin, "content-type": "application/json" };

      const snap = await rawHttp(port, {
        path: "/api/orderbook/snapshot?chain=eth&network=sepolia&asset=ETH",
        headers: authGet,
      });
      assert.equal(snap.status, 200);
      assert.equal(snap.json.ok, true);

      for (const [p, body] of [
        ["/api/orderbook/ingest", { events: [] }],
        ["/api/orderbook/preview", makeOrder()],
        ["/api/orderbook/post", { order: makeOrder(), confirm: "0".repeat(32) }],
        ["/api/orderbook/status", { status: "closed" }],
      ]) {
        const res = await rawHttp(port, { method: "POST", path: p, headers: authPost, body });
        assert.equal(res.status, 403, `read-only console must return 403 for POST ${p}, got ${res.status}`);
        assert.match(res.json.error, /actions mode is off/i);
      }
    },
  );

  // 7b. Actions-enabled terminal console: missing Origin -> 403; default AuditLog + RunLock enforced automatically.
  const published = [];
  const clock = { now: NOW };
  await withActionsConsoleServer(
    {
      orderbookNow: () => clock.now,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookPublisher: async (ev) => {
        published.push(ev);
        return { accepted: 3, total: 3 };
      },
    },
    async ({ port, token, runDir, pubDir }) => {
      const origin = `http://127.0.0.1:${port}`;
      const authPost = { "x-swap-token": token, origin, "content-type": "application/json" };
      const noOriginPost = { "x-swap-token": token, "content-type": "application/json" };

      // [MEDIUM-2] Missing Origin header is unconditionally refused with 403 on all orderbook POST routes.
      for (const p of ["/api/orderbook/ingest", "/api/orderbook/preview", "/api/orderbook/post", "/api/orderbook/status"]) {
        const res = await rawHttp(port, { method: "POST", path: p, headers: noOriginPost, body: {} });
        assert.equal(res.status, 403, `missing Origin must return 403 for POST ${p}, got ${res.status}`);
        assert.match(res.json.error, /Origin/i);
      }

      const orderInput = makeOrder({
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: "10000000",
        quote_units: "1000000000000000",
      });
      const pv = await rawHttp(port, { method: "POST", path: "/api/orderbook/preview", headers: authPost, body: orderInput });
      assert.equal(pv.status, 200);

      const postRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/post",
        headers: authPost,
        body: { order: orderInput, confirm: pv.json.preview.digest },
      });
      assert.equal(postRes.status, 200, postRes.text);
      const activeD = postRes.json.posted.d;

      clock.now = NOW + 60;
      const statusRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/status",
        headers: authPost,
        body: { status: "closed", withdraw: true, d: activeD },
      });
      assert.equal(statusRes.status, 200, statusRes.text);

      // Default AuditLog in pubDir/ui-audit.jsonl recorded both mutations with intact hash chain & zero secret/path leaks.
      const auditPath = path.join(pubDir, AUDIT_FILE);
      assert.equal(fs.existsSync(auditPath), true);
      const rawAudit = fs.readFileSync(auditPath, "utf8");
      const sidecar = ob.readOrderbookState(runDir);
      assert.ok(sidecar && sidecar.secret);
      assert.equal(rawAudit.includes(sidecar.secret), false, "AuditLog must never contain posting secret");
      assert.equal(rawAudit.includes(runDir), false, "AuditLog must never contain runDir path");
      assert.equal(rawAudit.includes(pubDir), false, "AuditLog must never contain pubDir path");

      const auditReader = new AuditLog(pubDir);
      assert.equal(auditReader.verify().ok, true);
      const recs = auditReader.all();
      assert.deepEqual(
        recs.map((r) => r.action),
        ["orderbook-post", "orderbook-status"],
      );
      assert.equal(recs[0].detail, `d=${activeD}`);
      assert.match(recs[1].result, /withdraw=true/);

      // Losing the RunLock refuses subsequent orderbook writes with 409 without leaking paths.
      fs.unlinkSync(path.join(runDir, LOCK_FILE));
      const lostLock = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/status",
        headers: authPost,
        body: { status: "closed", d: activeD },
      });
      assert.equal(lostLock.status, 409);
      assert.equal(lostLock.text.includes(runDir), false);
    },
  );

  // 7c. Test-injected opts.orderbookDeps.auditLog override still works cleanly.
  const injectedAudits = [];
  await withActionsConsoleServer(
    {
      orderbookDeps: {
        now: () => NOW,
        minPowBits: 4,
        powBits: 4,
        publish: async () => ({ accepted: 3, total: 3 }),
        auditLog: (entry) => injectedAudits.push(entry),
      },
    },
    async ({ port, token }) => {
      const authPost = { "x-swap-token": token, origin: `http://127.0.0.1:${port}`, "content-type": "application/json" };
      const orderInput = makeOrder({
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: "10000000",
        quote_units: "1000000000000000",
      });
      const pv = await rawHttp(port, { method: "POST", path: "/api/orderbook/preview", headers: authPost, body: orderInput });
      const postRes = await rawHttp(port, {
        method: "POST",
        path: "/api/orderbook/post",
        headers: authPost,
        body: { order: orderInput, confirm: pv.json.preview.digest },
      });
      assert.equal(postRes.status, 200);
      assert.equal(injectedAudits.length, 1);
      assert.equal(injectedAudits[0].action, "orderbook-post");
    },
  );
});

// ------------------------------------------------------------------ 8. Stage 3 Audit [HIGH-2] Program Mode Isolation, RunLock, AuditLog & newSwapNotice

test("8. [HIGH-2] Program mode isolates orderbook in dataDir/orderbook (outside runsDir) with RunLock, AuditLog & newSwapNotice pause guard", async () => {
  const env = makeEnv();
  const published = [];
  let unsafeNotice = false;
  env.program.updateStatus = () =>
    unsafeNotice
      ? { state: "available", latest: "0.9.9", unsafeForNewSwaps: true, unsafeNote: "Critical security pause" }
      : { state: "none", latest: null, unsafeForNewSwaps: false, unsafeNote: null };

  const clock = { nowMs: NOW * 1000 };
  try {
    const { srv, api } = await env.start({
      now: () => clock.nowMs,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookPublisher: async (ev) => {
        published.push(ev);
        return { accepted: 3, total: 3 };
      },
    });

    const orderbookDir = path.join(env.dataDir, "orderbook");
    // Lazy creation: dataDir/orderbook does not exist until first orderbook write.
    assert.equal(fs.existsSync(orderbookDir), false);

    const orderParams = makeOrder({
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_micro: "10000000",
      quote_units: "1000000000000000",
    });
    const pv = await api("POST", "/api/orderbook/preview", orderParams);
    assert.equal(pv.status, 200);
    const digest = pv.body.preview.digest;

    // 8a. Attempting to target program.runsDir or escape orderbook/ is strictly refused 403 (zero path leaks).
    for (const badDir of [env.runsDir, "../runs", "../vault", "/tmp"]) {
      const r = await api("POST", "/api/orderbook/post", { dir: badDir, order: orderParams, confirm: digest });
      assert.equal(r.status, 403, `expected 403 for dir=${badDir}, got ${r.status}`);
      assert.equal(JSON.stringify(r.body).includes(env.dataDir), false);
      assert.equal(JSON.stringify(r.body).includes(env.runsDir), false);
    }
    assert.equal(fs.existsSync(path.join(env.runsDir, ob.ORDERBOOK_FILE)), false, "runsDir must never hold orderbook sidecars");

    // 8b. Signed newSwapNotice emergency pause refuses POST /api/orderbook/post with 409 before publishing.
    unsafeNotice = true;
    const pausedPost = await api("POST", "/api/orderbook/post", { order: orderParams, confirm: digest });
    assert.equal(pausedPost.status, 409);
    assert.match(pausedPost.body.error, /paused.*security notice/i);
    assert.equal(published.length, 0);
    unsafeNotice = false;

    // 8c. Legitimate post creates 0700 dataDir/orderbook, acquires RunLock, writes 0600 sidecar & AuditLog.
    const posted = await api("POST", "/api/orderbook/post", { order: orderParams, confirm: digest });
    assert.equal(posted.status, 200);
    const activeD = posted.body.posted.d;
    assert.equal(fs.existsSync(path.join(env.runsDir, ob.ORDERBOOK_FILE)), false);
    assert.equal(fs.existsSync(path.join(orderbookDir, ob.ORDERBOOK_FILE)), true);
    assert.equal(fs.existsSync(path.join(orderbookDir, LOCK_FILE)), true);
    assert.equal(fs.existsSync(path.join(orderbookDir, AUDIT_FILE)), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(orderbookDir).mode & 0o077, 0, "orderbook dir must be 0700");
      assert.equal(fs.statSync(path.join(orderbookDir, ob.ORDERBOOK_FILE)).mode & 0o077, 0, "sidecar must be 0600");
    }

    // 8d. During an active newSwapNotice pause, withdrawals (/api/orderbook/status) STILL succeed!
    unsafeNotice = true;
    clock.nowMs = (NOW + 60) * 1000;
    const withdrawn = await api("POST", "/api/orderbook/status", { status: "closed", withdraw: true, d: activeD });
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.body.posted.status, "closed");
    assert.equal(withdrawn.body.posted.withdraw_requested, true);
    unsafeNotice = false;

    // Verify hash-chained program orderbook AuditLog (zero secrets, zero paths).
    const sidecar = ob.readOrderbookState(orderbookDir);
    const rawAudit = fs.readFileSync(path.join(orderbookDir, AUDIT_FILE), "utf8");
    assert.equal(rawAudit.includes(sidecar.secret), false);
    assert.equal(rawAudit.includes(env.dataDir), false);
    const auditReader = new AuditLog(orderbookDir);
    assert.equal(auditReader.verify().ok, true);
    assert.deepEqual(
      auditReader.all().map((r) => r.action),
      ["orderbook-post", "orderbook-status"],
    );

    // 8e. Deleting/stealing the orderbook RunLock causes subsequent writes to fail closed with 409.
    fs.unlinkSync(path.join(orderbookDir, LOCK_FILE));
    const afterLockLoss = await api("POST", "/api/orderbook/status", { status: "closed", d: activeD });
    assert.equal(afterLockLoss.status, 409);

    // 8f. Re-verify lock cleanup on srv.stop(): start fresh env, post once, stop, confirm ui-console.lock is unlinked.
    await srv.stop();
  } finally {
    await env.cleanup();
  }

  // Separate clean lifecycle check: RunLock released on srv.stop(), and symlinked orderbook dir refused 403.
  const env2 = makeEnv();
  try {
    const { srv, api } = await env2.start({
      now: () => NOW * 1000,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookPublisher: async () => ({ accepted: 3, total: 3 }),
    });
    const orderbookDir = path.join(env2.dataDir, "orderbook");
    const orderParams = makeOrder({
      chain: "eth",
      network: "sepolia",
      asset: "ETH",
      noid_micro: "10000000",
      quote_units: "1000000000000000",
    });
    const pv = await api("POST", "/api/orderbook/preview", orderParams);
    const posted = await api("POST", "/api/orderbook/post", { order: orderParams, confirm: pv.body.preview.digest });
    assert.equal(posted.status, 200);
    assert.equal(fs.existsSync(path.join(orderbookDir, LOCK_FILE)), true);
    await srv.stop();
    assert.equal(fs.existsSync(path.join(orderbookDir, LOCK_FILE)), false, "stop() must release orderbook RunLock");
  } finally {
    await env2.cleanup();
  }

  if (process.platform !== "win32") {
    const env3 = makeEnv();
    try {
      fs.symlinkSync(env3.runsDir, path.join(env3.dataDir, "orderbook"));
      const { api } = await env3.start({
        now: () => NOW * 1000,
        orderbookMinPowBits: 4,
        orderbookPowBits: 4,
        orderbookPublisher: async () => ({ accepted: 3, total: 3 }),
      });
      const orderParams = makeOrder({
        chain: "eth",
        network: "sepolia",
        asset: "ETH",
        noid_micro: "10000000",
        quote_units: "1000000000000000",
      });
      const pv = await api("POST", "/api/orderbook/preview", orderParams);
      const res = await api("POST", "/api/orderbook/post", { order: orderParams, confirm: pv.body.preview.digest });
      assert.equal(res.status, 403, "symlinked dataDir/orderbook must be refused 403");
    } finally {
      await env3.cleanup();
    }
  }
});

// ------------------------------------------------------------------ 9. Stage 3 Audit [MEDIUM-1], [LOW-3] & [INFO-4] Maker Quotes Hardening

test("9. [MEDIUM-1, LOW-3 & INFO-4] parseMakerQuotesFile non-blocking FIFO & bounded read, contradictory snapshot flags, pre-scan depth & formatAssetUnits 40-digit cap", () => {
  const dir = tmpDir();
  try {
    // [MEDIUM-1] Real POSIX FIFO must fail immediately with NOT_A_FILE without blocking (O_NONBLOCK).
    if (process.platform !== "win32") {
      const fifoPath = path.join(dir, "maker.fifo");
      const mk = cp.spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
      assert.equal(mk.status, 0, `mkfifo failed: ${mk.stderr}`);
      const t0 = Date.now();
      const fifoRes = obView.parseMakerQuotesFile(fifoPath);
      const elapsed = Date.now() - t0;
      assert.equal(fifoRes.ok, false);
      assert.equal(fifoRes.code, "NOT_A_FILE");
      assert.ok(elapsed < 2000, `FIFO check took ${elapsed}ms (must be non-blocking)`);
    }

    // [MEDIUM-1] Exact boundary: MAX_MAKER_QUOTES_BYTES + 1 bytes returns TOO_LARGE.
    const overPath = path.join(dir, "exact-over.json");
    fs.writeFileSync(overPath, " ".repeat(obView.MAX_MAKER_QUOTES_BYTES + 1));
    assert.equal(obView.parseMakerQuotesFile(overPath).code, "TOO_LARGE");

    // [LOW-3] Contradictory snapshot flags fail closed with CONTRADICTORY_STATE.
    const haltedWithQuotes = makeMakerQuotesDoc({ halted: true });
    assert.equal(obView.parseMakerQuotesJson(JSON.stringify(haltedWithQuotes)).code, "CONTRADICTORY_STATE");

    const liveSimulated = makeMakerQuotesDoc({ mode: "live", simulated: true });
    assert.equal(obView.parseMakerQuotesJson(JSON.stringify(liveSimulated)).code, "CONTRADICTORY_STATE");

    const dryRunNotSimulated = makeMakerQuotesDoc({ mode: "dry-run", simulated: false });
    assert.equal(obView.parseMakerQuotesJson(JSON.stringify(dryRunNotSimulated)).code, "CONTRADICTORY_STATE");

    // Consistent halted live snapshot with empty quotes is accepted.
    const validHaltedLive = makeMakerQuotesDoc({
      mode: "live",
      simulated: false,
      halted: true,
      halt_reasons: ["manual pause"],
      quotes: [],
    });
    const okHalted = obView.parseMakerQuotesJson(JSON.stringify(validHaltedLive));
    assert.equal(okHalted.ok, true, okHalted.reason);
    assert.equal(okHalted.data.halted, true);
    assert.equal(okHalted.data.quotes.length, 0);

    // [LOW-3] Deeply nested JSON rejected during O(1)-stack pre-scan BEFORE JSON.parse (no RangeError stack overflow).
    const deepBrackets = "[".repeat(20000) + "]".repeat(20000);
    const deepRes = obView.parseMakerQuotesJson(deepBrackets);
    assert.equal(deepRes.ok, false);
    assert.equal(deepRes.code, "INVALID_JSON");

    const deepObjects = '{"a":'.repeat(12) + "1" + "}".repeat(12);
    const deepObjRes = obView.parseMakerQuotesJson(deepObjects);
    assert.equal(deepObjRes.ok, false);
    assert.equal(deepObjRes.code, "INVALID_JSON");

    // [INFO-4] formatAssetUnits caps base-10 digit strings at 40 digits.
    const max40 = "1" + "0".repeat(39);
    assert.equal(obView.formatAssetUnits(max40, 6), "1" + "0".repeat(33));
    const over40 = "1" + "0".repeat(40);
    assert.throws(() => obView.formatAssetUnits(over40, 6), TypeError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 10. Stage 3 Audit [LOW-1], [LOW-2] & [INFO-3] Route Hardening

test("10. [LOW-1, LOW-2 & INFO-3] sanitizeErrorMessage path redaction, rejected ev.id sanitization, deep-body fail-closed 400 & duplicate query param 400", async () => {
  // [LOW-1] Broadened path-redaction coverage (delimiters, POSIX, UNC, Windows forward & backslash) + no false positives.
  for (const leaky of [
    "/etc/passwd",
    "ENOENT: open '/Users/cash/noid-swap/secret.json'",
    'failed ("/var/run/lock")',
    "locked (/tmp/no1d/ui-console.lock)",
    "bad[/home/alice/key]",
    "err:/tmp/secret",
    "err;/tmp/secret",
    "cannot open \\\\wsl.localhost\\Ubuntu-24.04\\home\\u\\run",
    "(\\\\server\\share\\file)",
    "open C:\\Users\\alice\\AppData\\Local",
    "open 'C:/Users/alice/AppData/Local'",
    "C:/Windows/System32",
  ]) {
    assert.equal(
      obRoutes.sanitizeErrorMessage(leaky),
      "The orderbook request was refused.",
      `expected path redaction for: ${leaky}`,
    );
  }
  assert.equal(
    obRoutes.sanitizeErrorMessage("USDT is mainnet-only and strictly refused on sol/devnet."),
    "USDT is mainnet-only and strictly refused on sol/devnet.",
  );
  assert.equal(obRoutes.sanitizeErrorMessage("Price 0.05 USDC/NOID is valid."), "Price 0.05 USDC/NOID is valid.");

  const routes = obRoutes.createOrderbookRoutes({ now: () => NOW, minPowBits: 4, powBits: 4 });

  // [LOW-2] Rejected ingest event with hostile ev.id has id sanitized (<= 64 chars, zero bidi/control chars).
  const hostileId = "\u202e\x07evil-id-" + "z".repeat(120);
  const ingRes = await routes.handlePost("/api/orderbook/ingest", {
    event: { id: hostileId, kind: 32871, pubkey: "0".repeat(64), created_at: NOW, tags: [], content: "", sig: "0".repeat(128) },
  });
  assert.equal(ingRes.status, 200);
  assert.equal(ingRes.body.results[0].ok, false);
  assert.equal(typeof ingRes.body.results[0].id, "string");
  assert.ok(ingRes.body.results[0].id.length <= 64);
  assert.equal(ingRes.body.results[0].id.includes("\u202e"), false);
  assert.equal(ingRes.body.results[0].id.includes("\x07"), false);

  // [LOW-2] Deeply nested POST body (> 16 levels) fails closed with 400.
  let nested = { leaf: 1 };
  for (let i = 0; i < 20; i++) nested = { a: nested };
  const deepPost = await routes.handlePost("/api/orderbook/ingest", { event: nested });
  assert.equal(deepPost.status, 400);

  // [INFO-3] Duplicate query parameters on GET /api/orderbook/snapshot return 400.
  const dupChain = await routes.handleGet(
    "/api/orderbook/snapshot",
    new URLSearchParams("chain=eth&chain=eth&network=mainnet&asset=USDC"),
  );
  assert.equal(dupChain.status, 400);
  assert.match(dupChain.body.error, /Duplicate query parameter/i);

  const dupWarn = await routes.handleGet(
    "/api/orderbook/snapshot",
    new URLSearchParams("chain=eth&network=mainnet&asset=USDC&warn_bps=500&warn_bps=1000"),
  );
  assert.equal(dupWarn.status, 400);
  assert.match(dupWarn.body.error, /Duplicate query parameter/i);
});

// ------------------------------------------------------------------ 11. Step 3B Audit [H-1], [M-1], [L-2] & [I-5]

test("11. [H-1, M-1, L-2, I-5] eth/sepolia USDT snapshot, strict normalizeMakerSnapshot adapter, active_order rehydration & program-mode closed replacement", async () => {
  // [M-1] normalizeMakerSnapshot unwraps { ok: true, data }, filters pair + expired, computes stale, and blocks leaks!
  const validMaker = obView.parseMakerQuotesJson(
    JSON.stringify(
      makeMakerQuotesDoc({
        mode: "live",
        simulated: false,
        generated_at: NOW,
        quotes: [
          {
            quote_id: "q-sep-usdt",
            side: "buy-noid",
            chain: "eth",
            network: "sepolia",
            asset: "USDT",
            noid_micro: "10000000",
            quote_units: "1000000",
            tier_index: 0,
            tier_usd_cents: 10000,
            eff_price_e8: "5000000",
            expires_at: NOW + 300,
          },
          {
            quote_id: "q-expired",
            side: "sell-noid",
            chain: "eth",
            network: "sepolia",
            asset: "USDT",
            noid_micro: "10000000",
            quote_units: "1000000",
            tier_index: 1,
            tier_usd_cents: 10000,
            eff_price_e8: "5000000",
            expires_at: NOW + 60,
          },
          {
            quote_id: "q-sol-dev",
            side: "sell-noid",
            chain: "sol",
            network: "devnet",
            asset: "SOL",
            noid_micro: "10000000",
            quote_units: "890880",
            tier_index: 0,
            tier_usd_cents: 10000,
            eff_price_e8: "5000000",
            expires_at: NOW + 300,
          },
        ],
      }),
    ),
  );
  assert.equal(validMaker.ok, true, validMaker.reason);

  // Filter to eth/sepolia/USDT at NOW + 100 -> drops q-expired (60 <= 100) and q-sol-dev, keeps q-sep-usdt, not stale!
  const normOk = obRoutes.normalizeMakerSnapshot(validMaker, {
    now: NOW + 100,
    chain: "eth",
    network: "sepolia",
    asset: "USDT",
  });
  assert.equal(normOk.mode, "live");
  assert.equal(normOk.stale, false);
  assert.deepEqual(
    normOk.quotes.map((q) => q.quote_id),
    ["q-sep-usdt"],
  );

  // All quotes expired (NOW + 400 > 300) -> marks stale: true even though age < 600s!
  const normAllExpired = obRoutes.normalizeMakerSnapshot(validMaker, { now: NOW + 400 });
  assert.equal(normAllExpired.quotes.length, 0);
  assert.equal(normAllExpired.stale, true);

  // Age > 600s (NOW + 700) -> marks stale: true!
  const normOld = obRoutes.normalizeMakerSnapshot({ version: 1, mode: "live", simulated: false, generated_at: NOW, halted: false, quotes: [], withdraw_quote_ids: [], halt_reasons: [] }, { now: NOW + 700 });
  assert.equal(normOld.stale, true);

  // { ok: false, error: "ENOENT '/Users/secret/maker.json'" } -> halted/stale with path redacted!
  const normErr = obRoutes.normalizeMakerSnapshot(
    { ok: false, error: "ENOENT: open '/Users/cash/secret/maker-quotes.json'" },
    { now: NOW },
  );
  assert.equal(normErr.halted, true);
  assert.equal(normErr.stale, true);
  assert.equal(normErr.halt_reasons[0].includes("/Users/cash"), false);

  // Rejects secret keys, prototype-pollution keys, BigInt values, and arrays cleanly (never leaks or throws on JSON.stringify!)
  for (const unsafe of [
    ["not-an-object"],
    { mode: "live", private_key: "deadbeef", quotes: [] },
    JSON.parse('{"mode":"live","__proto__":{"pollutedMakerSnap":true},"quotes":[]}'),
    { mode: "live", amount: 123n, quotes: [] },
  ]) {
    const res = obRoutes.normalizeMakerSnapshot(unsafe, { now: NOW });
    assert.equal(res.halted, true);
    assert.equal(res.stale, true);
    assert.equal(JSON.stringify(res).includes("deadbeef"), false);
  }
  assert.equal(({}).pollutedMakerSnap, undefined);

  // [H-1, L-2, I-5] Program mode: eth/sepolia USDT snapshot works, active_order returned secret-free,
  // and after confirmed withdrawal program mode allows posting a second order (allowReplaceClosed: true)!
  const env = makeEnv();
  const clock = { nowMs: (NOW + 100) * 1000 };
  try {
    const { api } = await env.start({
      now: () => clock.nowMs,
      orderbookMinPowBits: 4,
      orderbookPowBits: 4,
      orderbookMakerQuotes: () => validMaker,
      orderbookPublisher: async () => ({ accepted: 3, total: 3 }),
    });

    const usdtSnap = await api("GET", "/api/orderbook/snapshot?chain=eth&network=sepolia&asset=USDT");
    assert.equal(usdtSnap.status, 200);
    assert.equal(usdtSnap.body.view.pair.asset, "USDT");
    assert.equal(usdtSnap.body.active_order, null);
    assert.equal(usdtSnap.body.maker.quotes.length, 1);
    assert.equal(usdtSnap.body.maker.quotes[0].quote_id, "q-sep-usdt");

    const sepUsdtOrder = makeOrder({
      chain: "eth",
      network: "sepolia",
      asset: "USDT",
      noid_micro: "10000000",
      quote_units: "1000000",
    });
    const pv = await api("POST", "/api/orderbook/preview", sepUsdtOrder);
    assert.equal(pv.status, 200);

    const p1 = await api("POST", "/api/orderbook/post", { order: sepUsdtOrder, confirm: pv.body.preview.digest });
    assert.equal(p1.status, 200);

    // Snapshot returns secret-free active_order for UI re-hydration!
    const snapAfterPost = await api("GET", "/api/orderbook/snapshot");
    assert.equal(snapAfterPost.status, 200);
    assert.ok(snapAfterPost.body.active_order);
    assert.equal(snapAfterPost.body.active_order.d, p1.body.posted.d);
    assert.equal(snapAfterPost.body.active_order.secret, undefined);

    // Withdraw first order -> program mode allows posting a replacement order immediately!
    clock.nowMs = (NOW + 60) * 1000;
    const w1 = await api("POST", "/api/orderbook/status", { order_id: p1.body.posted.d, status: "withdrawn" });
    assert.equal(w1.status, 200);

    clock.nowMs = (NOW + 120) * 1000;
    const p2 = await api("POST", "/api/orderbook/post", { order: sepUsdtOrder, confirm: pv.body.preview.digest });
    assert.equal(p2.status, 200, JSON.stringify(p2.body));
    assert.notEqual(p2.body.posted.d, p1.body.posted.d);
  } finally {
    await env.cleanup();
  }
});
