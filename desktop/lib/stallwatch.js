"use strict";
/**
 * Stall recorder (v0.8.0 soak, "the app freezes sometimes"). Notes, in <data>/logs/stalls.log, every moment the program stops answering:
 *   - main:  the main process's event loop was blocked (a timer fired late by at least `thresholdMs`), with the request then in flight;
 *   - slow:  one console request took at least `slowMs` (its method and path, never its query or body);
 *   - page:  the page itself ran one task of at least 200 ms (reported by the page as a "[stall] " console line).
 * Nothing secret is written: paths only, no query string, no body, no address. The file is capped and starts over when full.
 */
const nodeFs = require("fs");
const nodePath = require("path");

const MAX_BYTES = 256 * 1024;

function createStallWatch({ dataDir, fs = nodeFs, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval, intervalMs = 250, thresholdMs = 400, slowMs = 1500 } = {}) {
  const file = dataDir ? nodePath.join(dataDir, "logs", "stalls.log") : null;
  const inFlight = new Map(); // id -> { label, at }
  let seq = 0;
  let last = now();
  let written = 0;

  function write(rec) {
    if (!file) return;
    try {
      fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0;
      }
      const line = JSON.stringify({ at: new Date(now()).toISOString(), ...rec }) + "\n";
      if (size + line.length > MAX_BYTES) fs.writeFileSync(file, line, { mode: 0o600 });
      else fs.appendFileSync(file, line, { mode: 0o600 });
      written += 1;
    } catch {
      /* a log that cannot be written never stops the program */
    }
  }

  const busy = () => [...inFlight.values()].map((r) => `${r.label} (${now() - r.at} ms)`).slice(0, 4);

  const timer = setIntervalFn(() => {
    const t = now();
    const lag = t - last - intervalMs;
    last = t;
    if (lag >= thresholdMs) write({ kind: "main", ms: lag, during: busy() });
  }, intervalMs);
  if (timer && typeof timer.unref === "function") timer.unref();

  /** A console request starts: returns the function that ends it. */
  function request(method, url) {
    const id = ++seq;
    let p = "?";
    try {
      p = String(url || "").split("?")[0].slice(0, 80);
    } catch {
      p = "?";
    }
    const label = `${String(method || "").slice(0, 8)} ${p}`;
    const at = now();
    inFlight.set(id, { label, at });
    return () => {
      inFlight.delete(id);
      const ms = now() - at;
      if (ms >= slowMs) write({ kind: "slow", ms, request: label });
    };
  }

  /** A "[stall] ..." line the page logged (its long tasks). */
  function pageLine(message) {
    const m = /^\[stall\] (.{0,200})/.exec(String(message || ""));
    if (m) write({ kind: "page", what: m[1] });
  }

  return { request, pageLine, stop: () => clearIntervalFn(timer), file, count: () => written };
}

module.exports = { createStallWatch, MAX_BYTES };
