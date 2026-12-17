"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ET = require("../lib/errortranslate");

test("browser UMD loads window.NoidErrorTranslate and translate() is pure & deterministic", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "errortranslate.js"), "utf8");
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "lib/errortranslate.js" });

  assert.equal(typeof sandbox.NoidErrorTranslate, "object");
  assert.equal(typeof sandbox.NoidErrorTranslate.translate, "function");
  assert.equal(typeof sandbox.NoidErrorTranslate.sanitizeErrorText, "function");

  const sample = "curl: (7) Failed to connect to 127.0.0.1 port 8545: Connection refused";
  const a = ET.translate(sample, { nextRetryS: 12 });
  const b = ET.translate(sample, { nextRetryS: 12 });
  assert.deepEqual(a, b);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.NoidErrorTranslate.translate(sample, { nextRetryS: 12 }))), a);
});

test("curl / HTTP / RPC transport & timeout errors translate to calm 1-line guidance with autoRetry", () => {
  const cases = [
    "curl: (7) Failed to connect to 127.0.0.1 port 8545: Connection refused",
    "/usr/bin/curl failed with exit code 28: Operation timed out",
    "exit 7",
    "exit 28",
    "ECONNREFUSED 127.0.0.1:9601",
    "request failed: ETIMEDOUT",
    "watcher timed out waiting for eth RPC",
    "NotSent: connection refused before broadcast",
    "connection refused by upstream",
    "failed to connect to sepolia rpc",
    "HTTP 429 Too Many Requests",
    "HTTP 502 Bad Gateway",
    "HTTP 503 Service Unavailable",
    "HTTP 504 Gateway Timeout",
    "rate limit exceeded on RPC endpoint",
    "Could not resolve host: rpc.example.invalid",
    "The tick's stderr says: curl: (7) Failed to connect to http://127.0.0.1:8545",
  ];
  for (const raw of cases) {
    const r = ET.translate(raw);
    assert.equal(r.category, "rpc_transport", raw);
    assert.equal(r.autoRetry, true, raw);
    assert.equal(r.retryLabel, "Retrying automatically", raw);
    assert.equal(r.failClosed, false, raw);
    assert.equal(r.tone, "warn", raw);
    assert.match(r.summary, /Could not reach a blockchain node just now/i, raw);
    assert.doesNotMatch(r.summary, /curl:|ECONNREFUSED|ETIMEDOUT|exit code|\/usr\/bin/i, raw);
  }
});

test("Ethereum log / getLock lag translates to calm 1-line indexing wait with autoRetry", () => {
  const cases = [
    "eth watcher: eth_getLogs failed with code 4444: pruned history",
    "pruned history unavailable for block range",
    "getLock reverted right after lock mined",
    "execution reverted while calling getLock()",
    "log index lags behind head block",
    "missing trie node 0xabcdef",
    "header error: block not found",
  ];
  for (const raw of cases) {
    const r = ET.translate(raw);
    assert.equal(r.category, "eth_index_lag", raw);
    assert.equal(r.autoRetry, true, raw);
    assert.equal(r.retryLabel, "Auto-retrying", raw);
    assert.equal(r.failClosed, false, raw);
    assert.equal(r.tone, "warn", raw);
    assert.match(r.summary, /Waiting for the Ethereum node to index the latest block/i, raw);
  }
});

test("Parano1d node lag / mempool / stale observation translates to calm sync wait with autoRetry", () => {
  const cases = [
    "transaction abcd1234 not known to this node",
    "NODE_LAG: parano1d tip is behind",
    "the observation is stale",
    "The program has no fresh reading of the chains.",
    "The Ethereum head is 15 min behind the clock: the node lags",
    "The Parano1d tip block is 12 min old: the node may be stuck",
    "tx not in mempool yet",
    "parano1d node is not synced",
    "parano1d daemon is not running",
    "chain_checked: false",
  ];
  for (const raw of cases) {
    const r = ET.translate(raw);
    assert.equal(r.category, "node_sync_lag", raw);
    assert.equal(r.autoRetry, true, raw);
    assert.equal(r.retryLabel, "Auto-retrying", raw);
    assert.equal(r.failClosed, false, raw);
    assert.equal(r.tone, "warn", raw);
    assert.match(r.summary, /Waiting for your chain node to finish syncing/i, raw);
  }

  // Persistent lag / dead watch loop must remain fail-closed (never autoRetry)
  const persistent = ET.translate("NODE_LAG_PERSISTENT: lagged for too long");
  assert.equal(persistent.failClosed, true);
  assert.equal(persistent.autoRetry, false);
  assert.equal(persistent.tone, "danger");

  const deadLoop = ET.translate("The last tick is 15 min old. The loop may have stopped; nothing below is current.", {
    alarmId: "tick-stale",
    level: "danger",
  });
  assert.equal(deadLoop.failClosed, true);
  assert.equal(deadLoop.autoRetry, false);
  assert.equal(deadLoop.tone, "danger");
});

test("Dual-node disagreement and second node unreachable translate cleanly with Checking nodes automatically", () => {
  const secErr = ET.translate(
    "The second Ethereum node could not be read: eth watcher (second node): transport: /usr/bin/curl failed with exit code 28: Operation timed out",
    { alarmId: "second-Ethereum" },
  );
  assert.equal(secErr.category, "dual_node");
  assert.equal(secErr.autoRetry, true);
  assert.equal(secErr.retryLabel, "Checking nodes automatically");
  assert.equal(secErr.failClosed, false);
  assert.equal(secErr.tone, "warn");
  assert.match(secErr.summary, /Waiting for both backup nodes to agree on the same chain state/i);
  assert.doesNotMatch(secErr.summary, /curl|\/usr\/bin|exit code/i);

  const tipDisagree = ET.translate("The two Parano1d nodes disagree on the tip: 280,898 vs 281,000.", {
    alarmId: "noid-disagree",
  });
  assert.equal(tipDisagree.category, "dual_node");
  assert.equal(tipDisagree.autoRetry, true);
  assert.equal(tipDisagree.retryLabel, "Checking nodes automatically");
  assert.equal(tipDisagree.failClosed, false);
  assert.match(tipDisagree.summary, /The two Parano1d nodes disagree on the tip/);
  assert.match(tipDisagree.summary, /waiting for both backup nodes to agree/i);

  const ethLag = ET.translate("The two Ethereum nodes differ in chain time by 4 min: one lags.", {
    alarmId: "eth-lag",
  });
  assert.equal(ethLag.category, "dual_node");
  assert.equal(ethLag.autoRetry, true);
  assert.equal(ethLag.retryLabel, "Checking nodes automatically");
});

test("Generic helper exit / refusal (nothing sent) never sets autoRetry and marks permanent refusals failClosed", () => {
  const refused = ET.translate("Refused, nothing sent (exit 3).");
  assert.equal(refused.category, "nothing_sent");
  assert.equal(refused.autoRetry, false);
  assert.equal(refused.retryLabel, null);
  assert.equal(refused.failClosed, false);
  assert.equal(refused.tone, "warn");
  assert.match(refused.summary, /Refused, nothing sent \(exit 3\)\./);

  const nothing = ET.translate("nothing sent during pre-check");
  assert.equal(nothing.category, "nothing_sent");
  assert.equal(nothing.autoRetry, false);

  const unclean = ET.translate("This step did not end cleanly (exit 1).");
  assert.equal(unclean.category, "nothing_sent");
  assert.equal(unclean.autoRetry, false);
  assert.match(unclean.summary, /nothing was sent/i);

  // When nothingSent is explicitly false on a spend step, did not end cleanly MUST fail closed as MAY_HAVE_SENT
  const uncleanSpend = ET.translate("This step did not end cleanly (exit 1).", { nothingSent: false });
  assert.equal(uncleanSpend.category, "may_have_sent");
  assert.equal(uncleanSpend.failClosed, true);
  assert.equal(uncleanSpend.autoRetry, false);
  assert.equal(uncleanSpend.tone, "danger");

  const retryFunding = ET.translate("FUNDING_REFUSED: vault busy, retry after 30 s", { nextRetryS: 30 });
  assert.equal(retryFunding.category, "nothing_sent");
  assert.equal(retryFunding.autoRetry, false);
  assert.equal(retryFunding.failClosed, false);
  assert.match(retryFunding.summary, /nothing was sent/i);

  const permFunding = ET.translate("FUNDING_REFUSED: the vault permanently refused this funding: does not match vault cold recovery_key");
  assert.equal(permFunding.failClosed, true);
  assert.equal(permFunding.autoRetry, false);
  assert.equal(permFunding.tone, "danger");
});

test("Retry countdown formatting uses nextRetryS or retryAt + now cleanly", () => {
  const s15 = ET.translate("curl: (7) Connection refused", { nextRetryS: 15 });
  assert.equal(s15.autoRetry, true);
  assert.equal(s15.retryLabel, "Retrying in 15 s");

  const m2 = ET.translate("HTTP 503", { nextRetryS: 90 });
  assert.equal(m2.retryLabel, "Retrying in 2 min");

  const fromAtSec = ET.translate("4444 pruned history", { retryAt: 1700000025, now: 1700000000 });
  assert.equal(fromAtSec.retryLabel, "Retrying in 25 s");

  const fromAtMs = ET.translate("4444 pruned history", { retryAt: 1700000012000, now: 1700000000 });
  assert.equal(fromAtMs.retryLabel, "Retrying in 12 s");

  const nowZero = ET.translate("ETIMEDOUT", { nextRetryS: 0 });
  assert.equal(nowZero.retryLabel, "Retrying now");
});

test("CRITICAL FAIL-CLOSED INVARIANT: safety-critical alerts NEVER downgrade to autoRetry or soften instructions", () => {
  const criticalCases = [
    ["SECRET_PUBLIC_REVERTED", "secret_public_reverted", /SECRET.*PUBLIC|secret is public/i],
    ["the claim was MINED AND REVERTED: it paid nobody and the SECRET IS PUBLIC", "secret_public_reverted", /MINED AND REVERTED.*SECRET IS PUBLIC/],
    ["MAY_HAVE_SENT", "may_have_sent", /may (?:already |still )?have been sent.*Do not send it again/i],
    ["The helper timed out here but may still have sent the transaction. Do not send it again: watch the next ticks.", "may_have_sent", /may still have sent the transaction\. Do not send it again/],
    ["Look at the result. A missing `sent:` line does not prove that nothing was sent: wait for the next status update.", "may_have_sent", /does not prove that nothing was sent/],
    ["ALERT: a reorg removed Bob's NOID claim from the chain and it is not pending. Send it again: `bash $L/bin/claim.sh`", "engine_alert", /ALERT: a reorg removed Bob's NOID claim/],
    ["ANOMALY: our lock was refunded while the secret may be public", "engine_anomaly", /ANOMALY: our lock was refunded/],
    ["ALARM, THE ETHEREUM NODE LAGS: head 900 s old", "engine_alarm", /ALARM, THE ETHEREUM NODE LAGS/],
    ["the lock was decided earlier; do NOT send it: the producer screen refuses it now", "held_intent", /do NOT send it/],
    ["intent reveal_eth pending since 1: its reveal cutoff has passed, so the printed parameters are not to be used", "held_intent", /reveal cutoff has passed.*not to be used/],
    ["The funded instance does not match your opening.", "opening_mismatch", /does not match your opening/],
    ["The Ethereum lock's hashlock differs from the bundle's.", "hashlock_mismatch", /hashlock differs/],
    ["The node reports chain id 1, the terms say 11155111.", "chain_mismatch", /chain id 1, the terms say 11155111/],
    ["2 instances at the contract root. Never normal.", "many_instances", /2 instances at the contract root/],
    ["2 matching Ethereum locks.", "many_locks", /2 matching Ethereum locks/],
    ["This role's file is at \"funded\", but the Ethereum lock of this swap is already claimed. Look at the machine that ran it.", "file_behind_chain", /already claimed/],
    ["funding window is closed: the last height to fund was 969", "deadline_passed", /funding window is closed/],
    ["lock-by 280100 has passed: tip 280150 is 50 blocks beyond it", "deadline_passed", /lock-by 280100 has passed/],
    ["The last tick file cannot be read: the tick file is not JSON", "tick_unreadable", /tick file is not JSON/],
  ];

  for (const [text, expectedCat, mustKeepRe] of criticalCases) {
    // Even if someone passes nextRetryS/retryAt, fail-closed MUST NEVER enable autoRetry
    const r = ET.translate(text, { nextRetryS: 10, retryAt: 1700000010, now: 1700000000 });
    assert.equal(r.category, expectedCat, text);
    assert.equal(r.failClosed, true, text);
    assert.equal(r.autoRetry, false, text);
    assert.equal(r.retryLabel, null, text);
    assert.match(r.summary, mustKeepRe, text);
  }

  // Flagged secretMayBePublic / mayHaveSent / timedOut MUST defeat transient curl/timeout strings
  const timedSend = ET.translate("curl: (28) Operation timed out", { timedOut: true, nextRetryS: 5 });
  assert.equal(timedSend.failClosed, true);
  assert.equal(timedSend.autoRetry, false);
  assert.equal(timedSend.retryLabel, null);
  assert.equal(timedSend.category, "may_have_sent");

  const secretTimed = ET.translate("ETIMEDOUT", { secretMayBePublic: true, nextRetryS: 5 });
  assert.equal(secretTimed.failClosed, true);
  assert.equal(secretTimed.autoRetry, false);
  assert.equal(secretTimed.category, "secret_public_reverted");

  // "the lock is still allowed until" is NOT a deadline-passed failure
  const stillAllowed = ET.translate("nominal lock-by 280100 has passed (tip 280150); the lock is still allowed until the hard limit 280200");
  assert.notEqual(stillAllowed.category, "deadline_passed");
});

test("sanitizeErrorText strips URL user:pass credentials and raw local filesystem paths without harming $L scripts", () => {
  const dirty = "Failed at /Users/alice/.parano1d/wallet.json calling https://alice:superSecretPass@rpc.example.com:8545/v1 (Win: C:\\Users\\alice\\AppData\\Local\\No1d Swap\\k)";
  const clean = ET.sanitizeErrorText(dirty);
  assert.doesNotMatch(clean, /superSecretPass/);
  assert.doesNotMatch(clean, /alice:superSecretPass/);
  assert.doesNotMatch(clean, /\/Users\/alice/);
  assert.doesNotMatch(clean, /C:\\Users\\alice/);
  assert.match(clean, /https:\/\/rpc\.example\.com:8545\/v1/);

  const unknownRes = ET.translate(dirty);
  assert.doesNotMatch(unknownRes.summary, /superSecretPass|\/Users\/alice|C:\\Users\\alice/);

  // $L/bin/claim.sh in ALERT: must remain intact
  const alert = "ALERT: a reorg removed Bob's NOID claim. Run `bash $L/bin/claim.sh --submit`";
  assert.equal(ET.translate(alert).summary, alert);
});

test("errortranslate.js has zero CSP violations or unsafe sinks", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "errortranslate.js"), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\(\s*["']style|XMLHttpRequest/);
  assert.doesNotMatch(code, /https?:\/\//i);
});

test("viewmodel.buildView preserves raw verbatim alarm text while attaching translated metadata", () => {
  const V = require("../lib/viewmodel");
  const { NOW, TERMS, mkTick, input } = require("./helpers");
  const rawStderr = "curl: (7) Failed to connect to http://u:pass123@127.0.0.1:8545";
  const v = V.buildView({
    ...input("alice", mkTick({ phase: "funding_final", eth: { second_error: "curl failed with exit code 28: Operation timed out" } })),
    err_text: rawStderr,
    terms: TERMS,
    now: NOW,
  });

  const tickErr = v.alarms.find((a) => a.id === "tick-err");
  assert.ok(tickErr, "tick-err alarm emitted");
  assert.equal(tickErr.text, `The tick's stderr says: ${rawStderr}`);
  assert.equal(tickErr.raw_text, tickErr.text);
  assert.equal(tickErr.translated.category, "rpc_transport");
  assert.equal(tickErr.translated.autoRetry, true);
  assert.equal(tickErr.translated.retryLabel, "Retrying automatically");
  assert.doesNotMatch(tickErr.translated.summary, /curl:|pass123/);

  const sec = v.alarms.find((a) => a.id === "second-Ethereum");
  assert.ok(sec, "second-Ethereum alarm emitted");
  assert.match(sec.text, /curl failed with exit code 28/);
  assert.equal(sec.raw_text, sec.text);
  assert.equal(sec.translated.category, "dual_node");
  assert.equal(sec.translated.autoRetry, true);
  assert.equal(sec.translated.retryLabel, "Checking nodes automatically");
});

test("audit M3 regressions: halted/oneShot context, producer disagreement, last lock height <N>, mixed refusals/reorg, and connection refused", () => {
  // 1. context.halted & context.oneShot force autoRetry: false and remove "retrying automatically" wording
  for (const ctx of [{ halted: true }, { oneShot: true }]) {
    const r = ET.translate("curl: (28) Operation timed out", { context: ctx, nextRetryS: 5 });
    assert.equal(r.autoRetry, false);
    assert.equal(r.retryLabel, null);
    assert.doesNotMatch(r.summary, /retrying automatically|checking again automatically/i);
  }

  // 2. Producer disagreement is ALWAYS fail-closed (never downgraded to transient DUAL_NODE)
  const prod = ET.translate("the two Parano1d nodes disagree about the producers");
  assert.equal(prod.failClosed, true);
  assert.equal(prod.autoRetry, false);
  assert.equal(prod.retryLabel, null);
  assert.equal(prod.tone, "danger");
  assert.notEqual(prod.category, "dual_node");

  // 3. DEADLINE_PASSED_RE matches exact "the last lock height <N> has passed" forms
  for (const msg of [
    "the last lock height 280200 has passed (nominal lock-by 280100)",
    "lock-by exceeded; the last lock height 280200 has passed too",
  ]) {
    const d = ET.translate(msg);
    assert.equal(d.category, "deadline_passed", msg);
    assert.equal(d.failClosed, true, msg);
    assert.equal(d.autoRetry, false, msg);
  }

  // 4. Mixed refusal / reorg + lag/transport messages MUST NOT downgrade to autoRetry: true
  for (const msg of [
    "refusing to fund while node is stale (NODE_LAG)",
    "swap refused: tip block is 600s old",
    "chain reorg detected while Ethereum node is behind its chain",
    "reorged block caused getLock revert",
  ]) {
    const m = ET.translate(msg);
    assert.equal(m.autoRetry, false, msg);
    assert.equal(m.retryLabel, null, msg);
  }

  // 5. Plain TCP "Connection refused" still translates as transient RPC_TRANSPORT when not halted/oneShot
  const connRef = ET.translate("curl: (7) Failed to connect to 127.0.0.1:8545: Connection refused");
  assert.equal(connRef.category, "rpc_transport");
  assert.equal(connRef.autoRetry, true);
});
