"use strict";
/*
 * A loopback Parano1d JSON-RPC-over-HTTP node for the Wave 4 real-binary E2E suite.
 *
 * It speaks to the REAL `swap-cli` (both `--transport tcp` and `--transport curl`). It is stateful: a tip, canonical block
 * hashes (so an empty-block reorg can be staged), object instances per opening, a transaction index, and a mempool.
 * It never verifies proofs and never computes a txid itself: on `paranoid_submitTxIntent` it looks the submitted bytes up in
 * the VAULT STATE FILES the test registered (`pending_tx.intent_hex` -> `txid`), which also proves the CLI persisted the
 * pending record BEFORE it broadcast. Nothing here touches the network beyond 127.0.0.1.
 */

const http = require("node:http");
const fs = require("node:fs");
const crypto = require("node:crypto");

const WIRE_SLOT = (s) => ({ slot_index: s.slot_index, value: s.value, creation_id: s.creation_id, owner: s.owner, empty: false });

class MockParano1d {
  constructor({ tip = 300_100, nowFn = () => Math.floor(Date.now() / 1000) } = {}) {
    this.tip = tip;
    this.nowFn = nowFn;
    this.synced = true;
    this.peers = 8;
    this.hashSalt = new Map(); // height -> salt (an empty-block fork changes the canonical hash of a height)
    this.slots = new Map(); // openingHex -> [{slot_index,value,creation_id,owner}]
    this.txs = new Map(); // txid -> { height }
    this.mempool = new Map(); // txid -> { vaultPath, intentHex }
    this.vaults = new Set(); // vault state files whose pending_tx the mock may resolve
    this.htlcs = new Map(); // contract_root (bech32) -> { opening_hex, contract_root }
    this.epochAnchor = "42".repeat(32);
    this.nextSlotHint = 500;
    // Chaos/soak suites: hand out slot hints per RECIPIENT (the first 32 bytes of the `[count, recipient_32B + salt_16B]` salt), so a
    // dry-run + real claim pair of one swap stays deterministic while other swaps and the vault keep spending hints of their own.
    this.perRecipientHints = false;
    this.hintCursors = new Map();
    this.nextCreationId = 9000;
    this.fee12 = 12_000;
    this.fee11 = 5_800;
    this.calls = []; // [{method, params}]
    /** `(method, params, ctx) -> undefined | "accept" | "close_after_read" | "reset_after_read" | "hang_after_read"` for submitTxIntent. */
    this.onSubmit = null;
    this.submitted = []; // intent hexes that were accepted
    this.server = null;
    this.port = null;
  }

  get url() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Per-recipient hint cursors (see `perRecipientHints`): a snapshot, and a rewind of only the cursors that moved since it. */
  hintSnapshot() {
    return new Map(this.hintCursors);
  }

  rewindHintsSince(snapshot) {
    for (const [k, v] of [...this.hintCursors]) {
      if (snapshot.has(k)) this.hintCursors.set(k, snapshot.get(k));
      else if (v !== undefined) this.hintCursors.delete(k);
    }
  }

  count(method) {
    return this.calls.filter((c) => c.method === method).length;
  }

  hashAt(height) {
    const salt = this.hashSalt.get(height) || "";
    return crypto.createHash("sha256").update(`mock-p1d-block:${height}:${salt}`).digest("hex");
  }

  /** Stage an empty-block fork: the block at `height` is replaced by a different (empty) one. */
  reorgBlock(height) {
    this.hashSalt.set(height, `fork-${this.hashSalt.size + 1}`);
  }

  setSlot(openingHex, owner, slotIndex, value, creationId) {
    this.slots.set(openingHex, [{ slot_index: slotIndex, value, creation_id: creationId, owner }]);
  }

  addSlot(openingHex, owner, slotIndex, value, creationId, authority = undefined) {
    const cur = this.slots.get(openingHex) || [];
    cur.push({ slot_index: slotIndex, value, creation_id: creationId, owner, authority });
    this.slots.set(openingHex, cur);
  }

  clearSlots(openingHex) {
    this.slots.delete(openingHex);
  }

  registerVault(vaultPath) {
    this.vaults.add(vaultPath);
  }

  registerHtlc(bundleObj) {
    this.htlcs.set(bundleObj.contract_root, {
      opening_hex: bundleObj.opening_hex,
      contract_root: bundleObj.contract_root,
      // before the deadline D the active authority of an HTLC instance is the CLAIM authority (the engine aborts otherwise)
      claim_authority: bundleObj.claim_authority,
    });
  }

  confirmTx(txid, height) {
    this.txs.set(txid.toLowerCase(), { height });
  }

  mine(n = 1) {
    this.tip += n;
    return this.tip;
  }

  /**
   * "Mine" the vault transaction the CLI persisted as `pending_tx` into block `height` (default: the next block): the vault's
   * input is spent, the successor instance and the HTLC instance appear, and the tx becomes canonical at that height.
   */
  /** Share this node's chain view (instances, tx index, forks, mempool) with `other`; the TIP stays independent (dual-node skew). */
  mirror(other) {
    this.slots = other.slots;
    this.txs = other.txs;
    this.hashSalt = other.hashSalt;
    this.mempool = other.mempool;
    this.vaults = other.vaults;
    this.htlcs = other.htlcs;
    this.submitted = other.submitted;
    return this;
  }

  includeVaultTx(vaultPath, height = this.tip + 1) {
    const v = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
    const p = v.pending_tx;
    if (!p) throw new Error("no pending_tx in the vault to include");
    if (this.tip < height) this.tip = height;
    if (p.kind === "recover") {
      // A recovery close spends ONLY its input coin; any other coin at the root (a 1-UTXO dust griefing coin) stays.
      const keep = (this.slots.get(v.current_opening_hex) || []).filter((s) => s.slot_index !== p.input_slot);
      if (keep.length) this.slots.set(v.current_opening_hex, keep);
      else this.clearSlots(v.current_opening_hex);
      this.confirmTx(p.txid, height);
      this.mempool.delete(p.txid);
      return { txid: p.txid, height };
    }
    const inputBalance = (this.slots.get(v.current_opening_hex) || []).find((s) => s.slot_index === p.input_slot);
    const inputValue = inputBalance ? inputBalance.value : v.current_balance_micronoid;
    this.clearSlots(v.current_opening_hex);
    this.setSlot(p.expected_successor_opening_hex, p.expected_successor_root, p.expected_successor_slot, inputValue - p.payout_micronoid - p.fee_micronoid, this.nextCreationId++);
    const h = this.htlcs.get(p.payout_recipient);
    if (h) this.addSlot(h.opening_hex, h.contract_root, 700 + (this.nextCreationId % 100), p.payout_micronoid, this.nextCreationId++, h.claim_authority);
    this.confirmTx(p.txid, height);
    this.mempool.delete(p.txid);
    return { txid: p.txid, height };
  }

  findPendingByIntent(intentHex) {
    for (const vp of this.vaults) {
      try {
        const v = JSON.parse(fs.readFileSync(vp, "utf8"));
        if (v.pending_tx && v.pending_tx.intent_hex === intentHex) return { vaultPath: vp, pending: v.pending_tx };
      } catch {
        /* a vault file that is mid-rename: ignore */
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- RPC

  handle(method, params, ctx) {
    this.calls.push({ method, params });
    const p = Array.isArray(params) ? params : [];
    switch (method) {
      case "paranoid_blockCount":
        return this.tip;
      case "paranoid_getEpochAnchor":
        return this.epochAnchor;
      case "paranoid_getContractProtocol":
        return {
          tip_height: this.tip,
          activation_height: 100_000,
          active_at_next_block: true,
          runtime_available: true,
          next_block_time_seconds: 30,
          abi_version: 3,
          instructions: 16,
          persistent_registers: 2,
          classes: [{ class: "standard", pages: 8, live_inputs: 64, contract_calls: 4 }],
        };
      case "paranoid_getPeerCount":
        return this.peers;
      case "paranoid_getNodeStatus":
        return {
          synced: this.synced,
          sync_stage: this.synced ? "synced" : "headers",
          testnet: false,
          mining: false,
          mining_ready: false,
          isolated_mining: false,
          p2p_healthy: this.peers > 0,
          p2p_connected_peers: this.peers,
          p2p_dispatchable_peers: this.peers,
        };
      case "paranoid_getChainInfo":
        return { height: this.tip, best_hash: this.hashAt(this.tip), active_slot_count: 100_000, log_slots: 24 };
      case "paranoid_getBlockHeader": {
        const h = Number.isSafeInteger(p[0]) ? p[0] : this.tip;
        return { height: h, hash: this.hashAt(h), prev_hash: this.hashAt(h - 1), timestamp: this.nowFn() - 10 };
      }
      case "paranoid_getBlockHash":
        return this.hashAt(Number.isSafeInteger(p[0]) ? p[0] : this.tip);
      case "paranoid_getTx": {
        const txid = String(p[0] || "").toLowerCase();
        const t = this.txs.get(txid);
        return t ? { tx_hash: txid, height: t.height, block_hash: this.hashAt(t.height), tx_position: 1 } : null;
      }
      case "paranoid_estimateFeeDetailed": {
        const nIn = p[0] || 1;
        const nOut = p[1] || 1;
        const fee = nIn === 1 && nOut === 2 ? this.fee12 : this.fee11;
        return { fee_micronoid: fee, n_inputs: nIn, n_outputs: nOut, breakdown: { required_total: fee, relay_floor: fee } };
      }
      case "paranoid_getMempoolStats":
        return { size: this.mempool.size, capacity: 4096, fee_floor: 5_800 };
      case "paranoid_getMempoolInfo":
        return { txs: [] }; // the mock mempool holds vault transactions only; no contract call of an HTLC is ever pending
      case "paranoid_getMempoolEntry":
        return null;
      case "paranoid_getSlotHintsSalted": {
        const count = p[0] || 1;
        const out = [];
        if (this.perRecipientHints) {
          const key = typeof p[1] === "string" ? p[1].slice(0, 64) : "";
          let cur = this.hintCursors.has(key) ? this.hintCursors.get(key) : 500;
          for (let i = 0; i < count; i++) out.push(cur++);
          this.hintCursors.set(key, cur);
          return out;
        }
        for (let i = 0; i < count; i++) out.push(this.nextSlotHint++);
        return out;
      }
      case "paranoid_getSlotsByOwner":
        return [];
      case "paranoid_getObjectInstances": {
        const slots = this.slots.get(p[0]) || [];
        return {
          address: slots.length ? slots[0].owner : "",
          height: this.tip,
          tip_hash: this.hashAt(this.tip),
          slots: slots.map(WIRE_SLOT),
          next_slot: null,
        };
      }
      case "paranoid_getObjectStatus": {
        const slots = this.slots.get(p[0]) || [];
        const s = slots.find((x) => x.slot_index === p[1]);
        if (!s) return { matches_opening: false, tip_height: this.tip, slot: null };
        return { matches_opening: true, active_authority: s.authority || s.owner, tip_height: this.tip, slot: WIRE_SLOT(s) };
      }
      case "paranoid_submitTxIntent": {
        const intentHex = String(p[0] || "");
        const mode = this.onSubmit ? this.onSubmit(method, params, ctx) : undefined;
        if (mode === "close_after_read" || mode === "reset_after_read" || mode === "hang_after_read") return { __socket: mode };
        const hit = this.findPendingByIntent(intentHex);
        if (!hit && this.plainTxid) {
          // A plain (non-vault) spend, e.g. Bob's HTLC claim: its txid is body-derived, so the test learns it from the CLI's own
          // dry-run plan first and registers it here.
          this.submitted.push(intentHex);
          this.mempool.set(this.plainTxid, { vaultPath: null, intentHex });
          return this.plainTxid;
        }
        if (!hit) {
          const e = new Error("no registered vault holds this intent as pending_tx: the CLI did not persist before it broadcast");
          e.rpcCode = -32000;
          throw e;
        }
        if (!this.submitted.includes(intentHex)) this.submitted.push(intentHex);
        this.mempool.set(hit.pending.txid, { vaultPath: hit.vaultPath, intentHex });
        return hit.pending.txid;
      }
      default: {
        const e = new Error(`unhandled RPC method: ${method}`);
        e.rpcCode = -32601;
        throw e;
      }
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          let body;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
            return;
          }
          const one = (rq) => {
            try {
              const out = this.handle(rq.method, rq.params, { req });
              if (out && typeof out === "object" && out.__socket) return out;
              return { jsonrpc: "2.0", id: rq.id, result: out };
            } catch (e) {
              return { jsonrpc: "2.0", id: rq.id, error: { code: e.rpcCode || -32000, message: e.message } };
            }
          };
          const replies = Array.isArray(body) ? body.map(one) : [one(body)];
          const socketMode = replies.find((r) => r && r.__socket);
          if (socketMode) {
            // The request was fully received AND parsed: now break the connection (after `write_all`, before any reply).
            if (socketMode.__socket === "reset_after_read") req.socket.resetAndDestroy();
            else if (socketMode.__socket === "close_after_read") req.socket.destroy();
            // hang_after_read: leave the socket open and silent (the client's own timeout fires)
            return;
          }
          const payload = JSON.stringify(Array.isArray(body) ? replies : replies[0]);
          res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
          res.end(payload);
        });
      });
      this.server.on("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.port = this.server.address().port;
        resolve(this);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
  }
}

/** A loopback port that nothing listens on (bind, read the port, close). */
function closedLoopbackUrl() {
  return new Promise((resolve, reject) => {
    const s = require("node:net").createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(`http://127.0.0.1:${port}`));
    });
  });
}

module.exports = { MockParano1d, closedLoopbackUrl };
