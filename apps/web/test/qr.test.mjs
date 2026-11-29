import { test } from "node:test";
import assert from "node:assert/strict";
import jsQRModule from "jsqr";
import { qrMatrix, qrSvg } from "../src/qr.ts";

const jsQR = typeof jsQRModule === "function" ? jsQRModule : jsQRModule.default;

/** Rasterize a module matrix to RGBA (scale px per module, 4-module quiet zone) and decode it with jsQR. */
function decode(matrix, scale = 4, quiet = 4) {
  const n = matrix.length;
  const dim = (n + quiet * 2) * scale;
  const px = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      if (!matrix[y][x]) continue;
      for (let dy = 0; dy < scale; dy++)
        for (let dx = 0; dx < scale; dx++) {
          const o = (((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx) * 4;
          px[o] = px[o + 1] = px[o + 2] = 0;
        }
    }
  return jsQR(px, dim, dim, { inversionAttempts: "dontInvert" });
}

const versionOf = (m) => (m.length - 17) / 4;

function roundTrip(text, ecc) {
  const m = qrMatrix(text, ecc);
  assert.equal(m.length, m[0].length);
  const r = decode(m);
  assert.ok(r, `jsQR failed to decode (ecc ${ecc}, version ${versionOf(m)}, ${text.length} chars)`);
  assert.deepEqual(Array.from(r.binaryData), Array.from(new TextEncoder().encode(text)));
  assert.equal(r.data, text);
  return m;
}

const LEVELS = ["L", "M", "Q", "H"];
const SAMPLES = [
  "",
  "a",
  "Hello, world!",
  "http://192.168.1.23:8790/?code=123456",
  "http://192.168.1.23:8790/?pair=654321",
  "https://example.com/some/really/long/path/that/keeps/going/and/going?with=query&params=1&more=params&even=more&and=finally-the-end#fragment",
  "Grüße aus Köln — naïve café ✓ 日本語テキスト 🚀🎉👍🏽",
  "0123456789".repeat(30),
];

for (const ecc of LEVELS) {
  for (const text of SAMPLES) {
    test(`round-trips ${JSON.stringify(text.slice(0, 40))}${text.length > 40 ? "…" : ""} (${text.length} chars) at ECC ${ecc}`, () => {
      roundTrip(text, ecc);
    });
  }
}

// Byte-mode capacities (ISO/IEC 18004 Table 7) at the boundary: `cap` bytes fit version v exactly, cap+1 needs v+1.
const BOUNDARIES = [
  ["M", 1, 14],
  ["M", 2, 26],
  ["M", 7, 122],
  ["M", 10, 213],
  ["M", 20, 666],
  ["M", 40, 2331],
  ["L", 1, 17],
  ["L", 7, 154],
  ["L", 40, 2953],
  ["Q", 1, 11],
  ["Q", 10, 151],
  ["Q", 40, 1663],
  ["H", 1, 7],
  ["H", 7, 64],
  ["H", 20, 382],
  ["H", 40, 1273],
];

function filler(len, seed) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=% ";
  let s = "";
  let x = seed;
  for (let i = 0; i < len; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    s += chars[x % chars.length];
  }
  return s;
}

for (const [ecc, ver, cap] of BOUNDARIES) {
  test(`version ${ver} at ECC ${ecc}: ${cap} bytes fit, round-trip`, () => {
    const m = roundTrip(filler(cap, ver * 31 + cap), ecc);
    assert.equal(versionOf(m), ver);
  });
  if (ver < 40)
    test(`version ${ver} at ECC ${ecc}: ${cap + 1} bytes bump to version ${ver + 1}, round-trip`, () => {
      const m = roundTrip(filler(cap + 1, ver * 17 + cap), ecc);
      assert.equal(versionOf(m), ver + 1);
    });
}

test("UTF-8 multibyte text forcing version info (v7+) round-trips", () => {
  const text = "Emoji 🚀 und Umlaute äöü — ".repeat(5);
  const m = roundTrip(text, "M");
  assert.ok(versionOf(m) >= 7, `expected version >= 7, got ${versionOf(m)}`);
});

test("every version 1–40 round-trips at ECC M", () => {
  // Byte capacities at ECC M for each version, so each input lands exactly in that version.
  const caps = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666, 711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331];
  for (let v = 1; v <= 40; v++) {
    const m = roundTrip(filler(caps[v - 1], v), "M");
    assert.equal(versionOf(m), v);
  }
});

test("rejects text that is too long", () => {
  assert.throws(() => qrMatrix("x".repeat(2954), "L"), /too long/);
});

test("qrSvg emits a single crisp path with a module viewBox", () => {
  const svg = qrSvg("http://192.168.1.23:8790/?pair=123456", { dark: "#141413", light: "#fff", margin: 4 });
  const n = qrMatrix("http://192.168.1.23:8790/?pair=123456").length + 8;
  assert.match(svg, new RegExp(`viewBox="0 0 ${n} ${n}"`));
  assert.match(svg, /shape-rendering="crispEdges"/);
  assert.equal(svg.match(/<path/g).length, 1);
  assert.match(svg, /fill="#141413"/);
});

test("error correction recovers from damaged modules (ECC H)", () => {
  const text = "http://192.168.1.23:8790/?pair=123456&damage=test";
  const m = qrMatrix(text, "H").map((row) => row.slice());
  const n = m.length;
  // Invert two 4x4 patches of data modules (bottom-right corner, below the alignment pattern, and
  // the middle of the left edge between the finders): several codewords' worth of errors.
  for (let y = n - 4; y < n; y++) for (let x = n - 4; x < n; x++) m[y][x] = !m[y][x];
  const mid = n >> 1;
  for (let y = mid - 2; y < mid + 2; y++) for (let x = 0; x < 4; x++) m[y][x] = !m[y][x];
  assert.notEqual(decode(qrMatrix(text, "H")), null);
  const r = decode(m);
  assert.ok(r, "damaged code should still decode");
  assert.equal(r.data, text);
});
