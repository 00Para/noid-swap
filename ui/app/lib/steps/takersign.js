"use strict";
/*
 * Bob's two signed answers of the v2 hand-over, for a run folder the in-app v2 taker made (lib/board/taker-v2.js). Signs one personal message with the swap key
 * that will lock Bob's coins; sends nothing to any chain and prints no key. The program's executor runs it (never a page: it is in no action table).
 *
 * The text is built HERE from files of the run folder, never from an argument (the only argument is one of the two words), with the hand-over's own builder
 * (lib/board/handover-v2.js signingTextV2):
 *   addresses  the take's public context (taker-v2.json, written with run.json when the folder was made), bob_noid (run.json) and bob_counter_addr (the swap
 *              key's own address, wallet-addresses.txt); the key is the sealed stand-alone file wallet-setup/eth-key.json, so this is signed before the join
 *   checked    the same context, bob_counter_addr and the digest of Bob's own swap file (`swap-cli bundle`, exactly one `bundle digest:` line); the key is the
 *              swap key sealed in bob/bob.swap.json
 * The context's amounts must be run.json's (the fill and the quote): a folder whose terms were changed is refused. The key goes from `swap-cli ethkey emit` into
 * `live.js sign-message --key-stdin` over a pipe; live.js signs only a text that starts with `no1d-swap-v2 ` and prints the signer's address, which must be
 * Bob's swap key, else nothing is reported. The caller compares the reported text-sha256 with the text its hand-over asked for.
 *
 * stdout: taker-sign: purpose P / text-sha256 <64 hex> / address 0x.. / signature 0x<130 hex> / done
 * Codes as steps/boardsign.js: 0 signed; 2 refused before any child; 3 nothing reported; null live.js did not run to its end.
 */

const crypto = require("crypto");
const path = require("path");
const C = require("./common");
const S = require("./spendcommon");
const HV2 = require("../board/handover-v2");
const takerOrigin = require("../board/taker-origin");

const { Refusal } = C;
const SIG_RE = /^0x[0-9a-fA-F]{130}$/;

/**
 * @param {object} ctx the step context (README.md)
 * @param {"addresses"|"checked"} kind
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, files:string[]}>}
 */
function takerSign(ctx, kind) {
  return S.spendGuard("taker-sign", async (out, st) => {
    if (kind !== "addresses" && kind !== "checked") throw new Refusal(2, "usage: taker-sign addresses|checked");
    C.checkRole(ctx, "bob");
    const { ctx: pctx, pass } = S.pinPassphrase(ctx);
    C.checkTool(ctx, "swapCli");
    C.checkTool(ctx, "liveJs");
    const origin = takerOrigin.readOrigin(ctx.runDir);
    if (!origin) throw new Refusal(2, `this run folder was not made by a take of an offer (no valid ${takerOrigin.FILE})`);
    const s = ctx.settings || {};
    const quote = s.eth_token_amount !== undefined && s.eth_token_amount !== null ? s.eth_token_amount : s.amount_wei;
    if (String(s.amount_micronoid) !== origin.sign.fill_noid_micro || String(quote) !== origin.sign.locked_quote_units) {
      throw new Refusal(2, "run.json's amounts are not the take's: nothing signed");
    }
    const wa = C.loadWalletAddresses(ctx);
    for (const w of wa.warnings) out.warn(w);
    const bobEth = C.parties(ctx.settings, wa.addrs).bob_eth;
    if (!C.ETH_RE.test(bobEth)) throw new Refusal(2, "bob_eth is not set (the wallet setup writes it to the addresses file)");
    let keySrc;
    let text;
    try {
      if (kind === "addresses") {
        const bobNoid = s.bob_noid;
        if (!bobNoid || !C.NOID_RE.test(bobNoid)) throw new Refusal(2, "bob_noid in run.json is not an o1... address");
        keySrc = path.join(ctx.runDir, "wallet-setup", "eth-key.json");
        if (!C.isRegularFile(keySrc)) throw new Refusal(2, `the sealed key file ${keySrc} is not there (the wallet setup makes it; the join deletes it): the addresses are signed before the join`);
        text = HV2.signingTextV2("addresses", { ...origin.sign, bob_noid: bobNoid, bob_counter_addr: bobEth });
      } else {
        keySrc = S.requireSwapFile(ctx, "bob", "join");
        const b = await C.runChild(pctx, { tool: "swapCli", args: ["bundle", keySrc] });
        const digests = [...new Set(String(b.stderr || "").split("\n").filter((l) => /^bundle digest: [0-9a-f]{64}$/.test(l)))];
        if (b.error || b.timedOut || b.signal || b.code !== 0 || digests.length !== 1) {
          throw new Refusal(3, "swap-cli bundle did not print exactly one 'bundle digest:' line for Bob's swap file; nothing signed");
        }
        text = HV2.signingTextV2("checked", { ...origin.sign, bob_counter_addr: bobEth, digest: digests[0].slice("bundle digest: ".length) });
      }
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal(2, "the take's signing context does not make a valid text; nothing signed");
    }
    const bytes = Buffer.from(text, "utf8");
    const hex = `0x${bytes.toString("hex")}`;
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const args = ["sign-message", "--key-stdin", "--message-hex", hex];
    st.sender = true; // live.js signs: nothing is sent to any chain, but a signature is made and the rule is the same
    const res = await C.runPipeline(pctx, { passphrase: pass, emitters: [{ args: ["ethkey", "emit", keySrc] }], live: { args } });
    const l = res.live;
    const abnormal = S.liveAbnormal(l);
    if (abnormal) {
      out.say(`taker-sign: live.js did not run to its end (${abnormal}): nothing is reported`);
      return out.done(null);
    }
    if (l.code !== 0 || res.emitFailed) {
      const em = res.emitters[res.emitters.length - 1];
      out.say(`taker-sign: nothing signed (${res.emitFailed ? "the swap key could not be emitted" : `live.js sign-message exit ${l.code}`}):`);
      out.raw(`${C.san(C.headBytes(em ? em.stderr : "", 400))}${C.san(C.headBytes(l.stderr, 400))}\n`);
      out.say("taker-sign REFUSED, nothing sent: nothing was signed and nothing is reported");
      return out.done(3);
    }
    const addr = S.jsonString(l.stdout, "address");
    const sig = S.jsonString(l.stdout, "signature");
    if (!addr || !sig || !C.ETH_RE.test(addr) || !SIG_RE.test(sig)) {
      out.say("taker-sign: the signer's answer is not in the shape live.js prints; nothing reported");
      out.say("taker-sign REFUSED, nothing sent: nothing is reported");
      return out.done(3);
    }
    if (addr.toLowerCase() !== bobEth.toLowerCase()) {
      out.say("taker-sign: the key that signed is not bob_eth; nothing reported");
      out.say("taker-sign REFUSED, nothing sent: nothing is reported");
      return out.done(3);
    }
    out.say(`taker-sign: purpose ${kind}`);
    out.say(`taker-sign: text-sha256 ${sha}`);
    out.say(`taker-sign: address ${addr}`);
    out.say(`taker-sign: signature ${sig}`);
    out.say("taker-sign: done");
    return out.done(0);
  });
}

module.exports = { takerSign };
