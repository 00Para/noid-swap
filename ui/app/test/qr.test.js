"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const qr = require("../lib/qr");

// ------------------------------------------------------------------ Independent ISO/IEC 18004 verifier & round-trip decoder

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(ecLen) {
  let g = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], GF_EXP[i]);
    }
    g = next;
  }
  return g;
}

/** Polynomial long division of full codeword block `[...data, ...ec]` by RS generator `g(x)`. */
function polyMod(codewordBlock, gen) {
  const work = Array.from(codewordBlock);
  const ecLen = gen.length - 1;
  for (let i = 0; i <= work.length - gen.length; i++) {
    const coef = work[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        work[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return work.slice(work.length - ecLen);
}

/** Evaluate codeword polynomial C(x) at alpha^rootIdx via Horner's method. */
function evalSyndrome(codewordBlock, rootIdx) {
  const x = GF_EXP[rootIdx];
  let acc = 0;
  for (let i = 0; i < codewordBlock.length; i++) {
    acc = gfMul(acc, x) ^ codewordBlock[i];
  }
  return acc;
}

function bchRemainder(bits, poly, polyDegree) {
  let rem = bits;
  for (let shift = 17; shift >= polyDegree; shift--) {
    if ((rem >>> shift) & 1) {
      rem ^= poly << (shift - polyDegree);
    }
  }
  return rem;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    case 7: return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0;
    default: throw new Error(`bad mask ${mask}`);
  }
}

/**
 * Fully verify structural patterns, BCH format/version bits, RS syndromes, and round-trip decode the payload.
 */
function verifyAndDecodeMatrix(res) {
  const { version, size, modules } = res;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 10);
  assert.equal(size, 21 + 4 * (version - 1));
  assert.ok(ArrayBuffer.isView(modules) && modules.BYTES_PER_ELEMENT === 1, "modules must be a Uint8Array");
  assert.equal(modules.length, size * size);
  for (let i = 0; i < modules.length; i++) {
    assert.ok(modules[i] === 0 || modules[i] === 1, `module[${i}] must be 0 or 1`);
  }

  const get = (r, c) => modules[r * size + c];
  const isFunc = new Uint8Array(size * size);
  const markFunc = (r, c) => { isFunc[r * size + c] = 1; };

  // 1. Finder patterns (7x7) + 1-module white separators at all 3 corners
  const finders = [[3, 3], [3, size - 4], [size - 4, 3]];
  for (const [cr, cc] of finders) {
    for (let dr = -4; dr <= 4; dr++) {
      const r = cr + dr;
      if (r < 0 || r >= size) continue;
      for (let dc = -4; dc <= 4; dc++) {
        const c = cc + dc;
        if (c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        const expected = dist !== 2 && dist !== 4 ? 1 : 0;
        assert.equal(get(r, c), expected, `finder mismatch at (${r},${c}) for V${version}`);
        markFunc(r, c);
      }
    }
  }

  // 2. Timing patterns (row 6 and col 6)
  for (let i = 8; i < size - 8; i++) {
    assert.equal(get(6, i), i % 2 === 0 ? 1 : 0, `horizontal timing at (6,${i})`);
    assert.equal(get(i, 6), i % 2 === 0 ? 1 : 0, `vertical timing at (${i},6)`);
    markFunc(6, i);
    markFunc(i, 6);
  }

  // 3. Alignment patterns (ISO Table E.1)
  const spec = qr.VERSION_TABLE[version];
  if (spec.align.length > 0) {
    const last = spec.align[spec.align.length - 1];
    for (const cr of spec.align) {
      for (const cc of spec.align) {
        if ((cr === 6 && cc === 6) || (cr === 6 && cc === last) || (cr === last && cc === 6)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const expected = Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0;
            assert.equal(get(cr + dr, cc + dc), expected, `alignment mismatch at (${cr + dr},${cc + dc}) V${version}`);
            markFunc(cr + dr, cc + dc);
          }
        }
      }
    }
  }

  // 4. Dark module at (4*V + 9, 8)
  assert.equal(get(4 * version + 9, 8), 1, `dark module at (${4 * version + 9},8)`);
  markFunc(4 * version + 9, 8);

  // 5. Format info: extract BOTH copies, verify identity and BCH(15,5)
  let fmt1 = 0;
  for (let i = 0; i <= 5; i++) { fmt1 |= get(i, 8) << i; markFunc(i, 8); }
  fmt1 |= get(7, 8) << 6; markFunc(7, 8);
  fmt1 |= get(8, 8) << 7; markFunc(8, 8);
  fmt1 |= get(8, 7) << 8; markFunc(8, 7);
  for (let i = 9; i < 15; i++) { fmt1 |= get(8, 14 - i) << i; markFunc(8, 14 - i); }

  let fmt2 = 0;
  for (let i = 0; i < 8; i++) { fmt2 |= get(8, size - 1 - i) << i; markFunc(8, size - 1 - i); }
  for (let i = 8; i < 15; i++) { fmt2 |= get(size - 15 + i, 8) << i; markFunc(size - 15 + i, 8); }

  assert.equal(fmt1, fmt2, `format info copies must match for V${version}`);
  const unmaskedFmt = fmt1 ^ 0x5412;
  assert.equal(bchRemainder(unmaskedFmt, 0x537, 10), 0, `BCH(15,5) format check failed for V${version}`);
  const ecLevelBits = (unmaskedFmt >>> 13) & 3;
  const mask = (unmaskedFmt >>> 10) & 7;
  assert.equal(ecLevelBits, 0, "EC level must be M (00)");

  // 6. Version info for V >= 7: extract BOTH copies, verify identity and BCH(18,6)
  if (version >= 7) {
    let v1 = 0;
    let v2 = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      v1 |= get(a, b) << i;
      v2 |= get(b, a) << i;
      markFunc(a, b);
      markFunc(b, a);
    }
    assert.equal(v1, v2, `version info copies must match for V${version}`);
    assert.equal(bchRemainder(v1, 0x1f25, 12), 0, `BCH(18,6) version check failed for V${version}`);
    assert.equal(v1 >>> 12, version, `decoded version info must equal V${version}`);
  }

  // 7. Read data bits in zigzag order and unmask
  const rawBits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r * size + c]) continue;
        let bit = get(r, c);
        if (maskBit(mask, r, c)) bit ^= 1;
        rawBits.push(bit);
      }
    }
    upward = !upward;
  }

  assert.equal(Math.floor(rawBits.length / 8), spec.totalCodewords, `total codeword count for V${version}`);
  for (let i = spec.totalCodewords * 8; i < rawBits.length; i++) {
    assert.equal(rawBits[i], 0, "remainder bits must be 0");
  }

  const allCw = new Uint8Array(spec.totalCodewords);
  for (let i = 0; i < spec.totalCodewords; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | rawBits[i * 8 + k];
    allCw[i] = b;
  }

  // 8. De-interleave data & EC blocks and verify Reed-Solomon division + syndromes
  const totalBlocks = spec.g1Blocks + spec.g2Blocks;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.g1Blocks; b++) dataBlocks.push(new Uint8Array(spec.g1Data));
  for (let b = 0; b < spec.g2Blocks; b++) dataBlocks.push(new Uint8Array(spec.g2Data));
  for (let b = 0; b < totalBlocks; b++) ecBlocks.push(new Uint8Array(spec.ecPerBlock));

  let idx = 0;
  const maxDataLen = spec.g2Blocks > 0 ? spec.g2Data : spec.g1Data;
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < totalBlocks; b++) {
      if (i < dataBlocks[b].length) dataBlocks[b][i] = allCw[idx++];
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < totalBlocks; b++) {
      ecBlocks[b][i] = allCw[idx++];
    }
  }
  assert.equal(idx, spec.totalCodewords);

  const gen = buildRsGenerator(spec.ecPerBlock);
  for (let b = 0; b < totalBlocks; b++) {
    const fullBlock = new Uint8Array(dataBlocks[b].length + spec.ecPerBlock);
    fullBlock.set(dataBlocks[b], 0);
    fullBlock.set(ecBlocks[b], dataBlocks[b].length);
    const rem = polyMod(fullBlock, gen);
    assert.deepEqual(rem, new Array(spec.ecPerBlock).fill(0), `RS polynomial remainder must be all-zero for V${version} block ${b}`);
    for (let r = 0; r < spec.ecPerBlock; r++) {
      assert.equal(evalSyndrome(fullBlock, r), 0, `RS syndrome[${r}] must be 0 for V${version} block ${b}`);
    }
  }

  // 9. Reassemble data bitstream and decode Byte mode
  const dataBits = [];
  for (const blk of dataBlocks) {
    for (const byte of blk) {
      for (let k = 7; k >= 0; k--) dataBits.push((byte >>> k) & 1);
    }
  }
  let pos = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dataBits[pos++];
    return v;
  };
  assert.equal(readBits(4), 0b0100, "mode indicator must be Byte (0100)");
  const byteLen = readBits(spec.countBits);
  const outBytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) outBytes[i] = readBits(8);

  // Verify terminator bits (up to 4 zeros) and 0xEC / 0x11 padding
  const termBits = Math.min(4, dataBits.length - pos);
  for (let i = 0; i < termBits; i++) assert.equal(readBits(1), 0, "terminator bit must be 0");
  while (pos % 8 !== 0) assert.equal(readBits(1), 0, "byte-align pad bit must be 0");
  let padIdx = 0;
  while (pos < dataBits.length) {
    assert.equal(readBits(8), padIdx % 2 === 0 ? 0xec : 0x11, "pad codeword mismatch");
    padIdx += 1;
  }

  return {
    mask,
    decoded: Buffer.from(outBytes).toString("utf8"),
  };
}

// ------------------------------------------------------------------ Tests

test("ISO/IEC 18004 Table 9 invariants hold for Versions 1..10 Level M", () => {
  const expectedMax = [null, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
  for (let v = 1; v <= 10; v++) {
    const s = qr.VERSION_TABLE[v];
    assert.equal(s.version, v);
    assert.equal(s.size, 21 + 4 * (v - 1));
    assert.equal(s.g1Blocks * (s.g1Data + s.ecPerBlock) + s.g2Blocks * (s.g2Data + s.ecPerBlock), s.totalCodewords, `V${v} total codewords`);
    const totalData = s.g1Blocks * s.g1Data + s.g2Blocks * s.g2Data;
    const capBytes = Math.floor((totalData * 8 - 4 - s.countBits) / 8);
    assert.equal(capBytes, expectedMax[v], `V${v} byte capacity`);
    assert.equal(s.maxBytes, expectedMax[v]);
  }
  assert.equal(qr.MAX_BYTES, 213);
});

test("version scaling, structural patterns, BCH format/version, RS remainder, and round-trip decode across Versions 1..10", () => {
  const vectors = [
    { name: "1-byte short text", text: "A", expectedVersion: 1 },
    { name: "exact V1 cap (14 B)", text: "0123456789abcd", expectedVersion: 1 },
    { name: "exact V2 min (15 B)", text: "0123456789abcde", expectedVersion: 2 },
    { name: "exact V2 cap (26 B)", text: "a".repeat(26), expectedVersion: 2 },
    { name: "42-char ETH address (V3)", text: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F", expectedVersion: 3 },
    { name: "44-char Solana Base58 address (V4)", text: "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU", expectedVersion: 4 },
    { name: "exact V4 cap (62 B)", text: "s".repeat(62), expectedVersion: 4 },
    { name: "exact V5 cap (84 B)", text: "x".repeat(84), expectedVersion: 5 },
    { name: "94-char Parano1d address (V6)", text: "o1" + "qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(2) + "qpzry9x8gf2tvdw0s3jn54khce6m", expectedVersion: 6 },
    { name: "exact V7 cap (122 B, has version info)", text: "v7:" + "9".repeat(119), expectedVersion: 7 },
    { name: "V8 mixed G1+G2 blocks (140 B)", text: "v8:" + "k".repeat(137), expectedVersion: 8 },
    { name: "V9 mixed G1+G2 blocks (175 B)", text: "v9:" + "m".repeat(172), expectedVersion: 9 },
    { name: "200-char payment URI (V10, 16-bit length)", text: "solana:5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU?amount=1.25&spl-token=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v&label=No1dSwap&memo=" + "z".repeat(63), expectedVersion: 10 },
    { name: "exact V10 max cap (213 B)", text: "Q".repeat(213), expectedVersion: 10 },
    { name: "preserves leading/trailing spaces (no trim)", text: "  0x1234  ", expectedVersion: 1 },
    { name: "multi-byte UTF-8 (2-, 3-, 4-byte code points)", text: "Marché € 🔒", expectedVersion: 2 },
  ];

  for (const v of vectors) {
    const res = qr.encodeMatrix(v.text);
    assert.equal(res.version, v.expectedVersion, `${v.name}: version`);
    assert.equal(res.size, 21 + 4 * (v.expectedVersion - 1), `${v.name}: size`);
    const { decoded } = verifyAndDecodeMatrix(res);
    assert.equal(decoded, v.text, `${v.name}: exact round-trip decode`);
  }
});

test("rejects non-strings, empty input, oversized UTF-8 payloads, and ASCII control characters", () => {
  for (const bad of [null, undefined, 123, {}, [], true]) {
    assert.throws(() => qr.encodeMatrix(bad), TypeError);
    assert.equal(qr.renderSvgMarkup(bad), null);
  }
  for (const bad of [
    "",
    "a".repeat(214),
    "é".repeat(107), // 107 * 2 = 214 UTF-8 bytes > 213
    "🔒".repeat(54), // 54 * 4 = 216 UTF-8 bytes > 213
    "hello\nworld",
    "hello\rworld",
    "hello\tworld",
    "hello\x00world",
    "hello\x1fworld",
    "hello\x7fworld",
  ]) {
    assert.throws(() => qr.encodeMatrix(bad), RangeError, `should reject ${JSON.stringify(bad).slice(0, 30)}`);
    assert.equal(qr.renderSvgMarkup(bad), null);
  }
});

test("renderSvgElement uses createElementNS (zero innerHTML, zero style) and reconstructs exact matrix with quiet zone", () => {
  const createdNs = [];
  const makeFakeDoc = () => ({
    createElementNS(ns, tag) {
      createdNs.push([ns, tag]);
      const el = {
        ns,
        tag,
        attrs: Object.create(null),
        children: [],
        setAttribute(k, v) {
          assert.notEqual(String(k).toLowerCase(), "style", "CSP forbids inline style attribute");
          this.attrs[k] = String(v);
        },
        appendChild(child) {
          this.children.push(child);
          return child;
        },
      };
      Object.defineProperty(el, "innerHTML", {
        set() { throw new Error("CSP forbids innerHTML"); },
      });
      return el;
    },
  });

  const addr = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F";
  const m = qr.encodeMatrix(addr);
  const doc = makeFakeDoc();
  const svg = qr.renderSvgElement(doc, addr, { margin: 4, label: "Deposit address QR" });

  assert.ok(svg);
  assert.equal(createdNs.length, 3);
  for (const [ns] of createdNs) assert.equal(ns, "http://www.w3.org/2000/svg");
  assert.equal(svg.tag, "svg");
  assert.equal(svg.attrs.class, "qr-svg");
  assert.equal(svg.attrs.viewBox, `0 0 ${m.size + 8} ${m.size + 8}`);
  assert.equal(svg.attrs.role, "img");
  assert.equal(svg.attrs["aria-label"], "Deposit address QR");
  assert.equal(svg.attrs.style, undefined);

  assert.equal(svg.children.length, 2);
  const [bg, fg] = svg.children;
  assert.equal(bg.tag, "rect");
  assert.equal(bg.attrs.class, "qr-bg");
  assert.equal(bg.attrs.width, String(m.size + 8));
  assert.equal(bg.attrs.height, String(m.size + 8));
  assert.equal(fg.tag, "path");
  assert.equal(fg.attrs.class, "qr-fg");

  // Reconstruct matrix from SVG path commands and verify exact quiet zone & dark module match
  const total = m.size + 8;
  const grid = new Uint8Array(total * total);
  const cmdRe = /M(\d+) (\d+)h(\d+)v1h-(\d+)z/g;
  let match;
  let count = 0;
  while ((match = cmdRe.exec(fg.attrs.d)) !== null) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    const w = Number(match[3]);
    assert.equal(w, Number(match[4]));
    for (let dx = 0; dx < w; dx++) grid[y * total + (x + dx)] = 1;
    count += 1;
  }
  assert.ok(count > 0);
  // Check quiet zone (4-module border all light)
  for (let y = 0; y < total; y++) {
    for (let x = 0; x < total; x++) {
      const inCore = x >= 4 && x < 4 + m.size && y >= 4 && y < 4 + m.size;
      const expected = inCore ? m.modules[(y - 4) * m.size + (x - 4)] : 0;
      assert.equal(grid[y * total + x], expected, `SVG pixel (${x},${y})`);
    }
  }

  // Invalid inputs & invalid doc return null cleanly
  assert.equal(qr.renderSvgElement(null, addr), null);
  assert.equal(qr.renderSvgElement({}, addr), null);
  assert.equal(qr.renderSvgElement(doc, ""), null);
  assert.equal(qr.renderSvgElement(doc, "x".repeat(214)), null);
});

test("renderSvgMarkup XML-escapes aria-label and emits zero style=, <script>, or event handlers", () => {
  const cleanMarkup = qr.renderSvgMarkup("5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU", { margin: 2, label: "Solana address" });
  assert.equal(typeof cleanMarkup, "string");
  assert.ok(cleanMarkup.startsWith('<svg xmlns="http://www.w3.org/2000/svg" class="qr-svg" viewBox="0 0 37 37"'));
  assert.ok(cleanMarkup.endsWith("</svg>"));
  assert.ok(!/style\s*=/i.test(cleanMarkup), "clean SVG must never contain style= attribute");
  assert.ok(!/<script/i.test(cleanMarkup), "clean SVG must never contain <script>");
  assert.ok(!/\son[a-z]+\s*=/i.test(cleanMarkup), "clean SVG must never contain inline event handlers");

  const maliciousLabel = '"><script>alert(1)</script><img onerror="x" style="color:red">\'&';
  const markup = qr.renderSvgMarkup("5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU", { margin: 2, label: maliciousLabel });
  assert.equal(typeof markup, "string");
  assert.ok(markup.includes('aria-label="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img onerror=&quot;x&quot; style=&quot;color:red&quot;&gt;&#39;&amp;"'));
  // Strip the safely quoted aria-label value and confirm zero stray attributes/tags exist
  const withoutLabel = markup.replace(/aria-label="[^"]*"/, 'aria-label=""');
  assert.ok(!/style\s*=/i.test(withoutLabel), "must never contain style= attribute");
  assert.ok(!/<script/i.test(withoutLabel), "must never contain raw <script> tag");
  assert.ok(!/\son[a-z]+\s*=/i.test(withoutLabel), "must never contain inline event handlers");
});

test("dual browser loading exposes globalThis.No1dQr without Node Buffer or TextEncoder", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "qr.js"), "utf8");
  const sandbox = {};
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "qr.js" });

  assert.ok(sandbox.No1dQr && typeof sandbox.No1dQr.encodeMatrix === "function");
  assert.equal(vm.runInContext("No1dQr.encodeMatrix('A').modules instanceof Uint8Array", sandbox), true);
  const res = sandbox.No1dQr.encodeMatrix("Marché € 🔒");
  const { decoded } = verifyAndDecodeMatrix(res);
  assert.equal(decoded, "Marché € 🔒");
  const svgStr = sandbox.No1dQr.renderSvgMarkup("o1testaddress");
  assert.ok(typeof svgStr === "string" && svgStr.startsWith("<svg "));

  // Shorthand renderSvgElement(text) uses global document in browser context
  sandbox.document = {
    createElementNS(ns, tag) {
      return {
        ns,
        tag,
        attrs: {},
        children: [],
        setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(c) { this.children.push(c); return c; },
      };
    },
  };
  const shorthandSvg = sandbox.No1dQr.renderSvgElement("5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU");
  assert.ok(shorthandSvg && shorthandSvg.tag === "svg" && shorthandSvg.attrs.class === "qr-svg");
});

test("known ISO/IEC 18004 Byte-mode V1-M codewords for 'A' match exact RS(26,16) polynomial", () => {
  const res = qr.encodeMatrix("A");
  assert.equal(res.version, 1);
  assert.equal(res.size, 21);
  const { decoded, mask } = verifyAndDecodeMatrix(res);
  assert.equal(decoded, "A");
  assert.ok(mask >= 0 && mask <= 7);
});

test("[AG B-M1] isAllowedQrAddress & SVG renderers enforce strict per-chain address-only grammar", () => {
  const validByChain = {
    noid: "o1myesz750uxepkx3hfekln7pp7h0f7prn2lu5taswn940g3mws0yqedcswg",
    evm: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
    btc: "bc1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajscrlwxt",
    sol: "5EkE2FAs3WyU9DiQAsAngf5X2LCypfCmroDVqXBS8aHU",
  };
  for (const [chain, addr] of Object.entries(validByChain)) {
    assert.equal(qr.isAllowedQrAddress(addr), true, `accepts valid ${chain} address without chain hint`);
    assert.equal(qr.isAllowedQrAddress(addr, chain), true, `accepts valid ${chain} address for chain=${chain}`);
    assert.ok(typeof qr.renderSvgMarkup(addr, { chain }) === "string", `renders SVG for valid ${chain}`);
    // Cross-chain mismatch must fail closed
    for (const other of Object.keys(validByChain)) {
      if (other !== chain) {
        assert.equal(qr.isAllowedQrAddress(addr, other), false, `${chain} address rejected for chain=${other}`);
        assert.equal(qr.renderSvgMarkup(addr, { chain: other }), null, `${chain} SVG rejected for chain=${other}`);
      }
    }
  }
  // Signet and regtest Bitcoin bech32 addresses are accepted under btc
  assert.equal(qr.isAllowedQrAddress("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "btc"), true);
  assert.equal(qr.isAllowedQrAddress("bcrt1q050pzk5rhgck75kyvymgeva80pka5g005mh6fz7vv6qxhaml3ajsw88a7t", "btc"), true);
  // Unknown chain fails closed
  assert.equal(qr.isAllowedQrAddress(validByChain.btc, "doge"), false);
  assert.equal(qr.renderSvgMarkup(validByChain.btc, { chain: "doge" }), null);

  // Payment URIs, query strings, whitespace, control/Bidi chars, and oversized payloads MUST be rejected
  const malicious = [
    `bitcoin:${validByChain.btc}?amount=1.5`,
    `solana:${validByChain.sol}?amount=100`,
    `ethereum:${validByChain.evm}?value=1e18`,
    `https://evil.example/${validByChain.btc}`,
    `${validByChain.btc}?amount=1`,
    `${validByChain.sol} `,
    ` ${validByChain.evm}`,
    `${validByChain.btc}\u202e`,
    `\u202e${validByChain.sol}`,
    `${validByChain.noid}\n`,
    "o1" + "q".repeat(95),
    "not-an-address",
    "javascript:alert(1)",
  ];
  const fakeDoc = {
    createElementNS() {
      throw new Error("createElementNS must NOT be called for rejected QR payload");
    },
  };
  for (const bad of malicious) {
    assert.equal(qr.isAllowedQrAddress(bad), false, `must reject ${JSON.stringify(bad)}`);
    assert.equal(qr.renderSvgMarkup(bad), null, `renderSvgMarkup must return null for ${JSON.stringify(bad)}`);
    assert.equal(qr.renderSvgElement(fakeDoc, bad), null, `renderSvgElement must return null for ${JSON.stringify(bad)}`);
  }
});
