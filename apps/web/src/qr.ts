/**
 * Dependency-free QR code encoder (ISO/IEC 18004), byte mode only.
 *
 * qrMatrix() returns a square boolean matrix (true = dark module) without a quiet zone;
 * qrSvg() renders it as a compact SVG with one <path> for the dark modules.
 */

export type QrEcc = "L" | "M" | "Q" | "H";

const ECC_INDEX: Record<QrEcc, number> = { L: 0, M: 1, Q: 2, H: 3 };
/** Two-bit format-information indicator per level (L=01, M=00, Q=11, H=10). */
const ECC_FORMAT_BITS = [1, 0, 3, 2];

// Error-correction codewords per block, indexed [ecc][version - 1].
const EC_PER_BLOCK: number[][] = [
  [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
];

// Number of error-correction blocks, indexed [ecc][version - 1].
const NUM_BLOCKS: number[][] = [
  [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
];

/* ---------------- GF(256) arithmetic, primitive polynomial x^8+x^4+x^3+x^2+1 (0x11D) ---------------- */

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

const generatorCache = new Map<number, Uint8Array>();

/** Generator polynomial g(x) = Π (x - α^i), i = 0..degree-1; coefficients highest power first, leading 1 omitted. */
function generator(degree: number): Uint8Array {
  let g = generatorCache.get(degree);
  if (g) return g;
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  g = Uint8Array.from(poly.slice(1));
  generatorCache.set(degree, g);
  return g;
}

/** Remainder of data(x)·x^degree divided by the generator: the error-correction codewords. */
function reedSolomon(data: ArrayLike<number>, degree: number): Uint8Array {
  const gen = generator(degree);
  const rem = new Uint8Array(degree);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    if (factor) for (let j = 0; j < degree; j++) rem[j] ^= gfMul(gen[j], factor);
  }
  return rem;
}

/* ---------------- Capacity ---------------- */

/** Modules available for data + EC codewords (including remainder bits) in a version. */
function rawDataModules(ver: number): number {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (ver >= 7) n -= 36;
  }
  return n;
}

function dataCodewords(ver: number, e: number): number {
  return Math.floor(rawDataModules(ver) / 8) - EC_PER_BLOCK[e][ver - 1] * NUM_BLOCKS[e][ver - 1];
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const count = Math.floor(ver / 7) + 2;
  const size = ver * 4 + 17;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

/* ---------------- Bit buffer ---------------- */

function pushBits(bits: number[], value: number, len: number) {
  for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

/* ---------------- Matrix construction ---------------- */

class Grid {
  readonly size: number;
  readonly dark: boolean[][];
  readonly fn: boolean[][];
  constructor(size: number) {
    this.size = size;
    this.dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.fn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  setFn(x: number, y: number, d: boolean) {
    this.dark[y][x] = d;
    this.fn[y][x] = true;
  }
}

function drawFunctionPatterns(g: Grid, ver: number) {
  const n = g.size;
  // Timing patterns.
  for (let i = 0; i < n; i++) {
    g.setFn(6, i, i % 2 === 0);
    g.setFn(i, 6, i % 2 === 0);
  }
  // Finder patterns with separators.
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        g.setFn(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  finder(3, 3);
  finder(n - 4, 3);
  finder(3, n - 4);
  // Alignment patterns (skipping the three overlapping finder corners).
  const pos = alignmentPositions(ver);
  const last = pos.length - 1;
  for (let i = 0; i <= last; i++) {
    for (let j = 0; j <= last; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) g.setFn(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  // Reserve format areas (real bits written later) and draw version info.
  drawFormat(g, 0, 0);
  drawVersion(g, ver);
}

/** Writes the 15-bit format information (both copies) plus the always-dark module. */
function drawFormat(g: Grid, eccFormatBits: number, mask: number) {
  const data = (eccFormatBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) !== 0;
  const n = g.size;
  // First copy around the top-left finder.
  for (let i = 0; i <= 5; i++) g.setFn(8, i, bit(i));
  g.setFn(8, 7, bit(6));
  g.setFn(8, 8, bit(7));
  g.setFn(7, 8, bit(8));
  for (let i = 9; i < 15; i++) g.setFn(14 - i, 8, bit(i));
  // Second copy split between the top-right and bottom-left finders.
  for (let i = 0; i < 8; i++) g.setFn(n - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) g.setFn(8, n - 15 + i, bit(i));
  g.setFn(8, n - 8, true);
}

function drawVersion(g: Grid, ver: number) {
  if (ver < 7) return;
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (ver << 12) | rem;
  const n = g.size;
  for (let i = 0; i < 18; i++) {
    const d = ((bits >>> i) & 1) !== 0;
    const a = n - 11 + (i % 3);
    const b = Math.floor(i / 3);
    g.setFn(a, b, d);
    g.setFn(b, a, d);
  }
}

function drawCodewords(g: Grid, codewords: Uint8Array) {
  const n = g.size;
  let i = 0;
  const total = codewords.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? n - 1 - vert : vert;
        if (g.fn[y][x]) continue;
        if (i < total) g.dark[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
        // Remainder bits stay light (0).
        i++;
      }
    }
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(g: Grid, mask: number) {
  for (let y = 0; y < g.size; y++)
    for (let x = 0; x < g.size; x++) if (!g.fn[y][x] && maskBit(mask, x, y)) g.dark[y][x] = !g.dark[y][x];
}

/* ---------------- Penalty scoring (ISO/IEC 18004 §7.8.3) ---------------- */

const FINDER_A = [true, false, true, true, true, false, true, false, false, false, false];
const FINDER_B = [false, false, false, false, true, false, true, true, true, false, true];

function lineScore(get: (i: number) => boolean, n: number): number {
  let score = 0;
  // N1: runs of 5+ same-colour modules.
  let run = 1;
  for (let i = 1; i <= n; i++) {
    if (i < n && get(i) === get(i - 1)) run++;
    else {
      if (run >= 5) score += 3 + (run - 5);
      run = 1;
    }
  }
  // N3: 1:1:3:1:1 finder-like pattern with 4 light modules on one side.
  for (let i = 0; i + 11 <= n; i++) {
    let a = true;
    let b = true;
    for (let k = 0; k < 11 && (a || b); k++) {
      const d = get(i + k);
      if (d !== FINDER_A[k]) a = false;
      if (d !== FINDER_B[k]) b = false;
    }
    if (a) score += 40;
    if (b) score += 40;
  }
  return score;
}

function penalty(g: Grid): number {
  const n = g.size;
  const m = g.dark;
  let score = 0;
  for (let y = 0; y < n; y++) score += lineScore((i) => m[y][i], n);
  for (let x = 0; x < n; x++) score += lineScore((i) => m[i][x], n);
  // N2: 2x2 blocks of the same colour.
  for (let y = 0; y < n - 1; y++)
    for (let x = 0; x < n - 1; x++) {
      const c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3;
    }
  // N4: dark/light balance, 10 points per 5% deviation from 50%.
  let dark = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) dark++;
  const total = n * n;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  score += k * 10;
  return score;
}

/* ---------------- Public API ---------------- */

export function qrMatrix(text: string, ecc: QrEcc = "M"): boolean[][] {
  const e = ECC_INDEX[ecc];
  if (e === undefined) throw new Error(`Unknown QR error correction level: ${ecc}`);
  const bytes = new TextEncoder().encode(text);

  // Smallest version whose capacity fits mode(4) + count(8|16) + data.
  let ver = 1;
  for (; ver <= 40; ver++) {
    const countBits = ver <= 9 ? 8 : 16;
    if (bytes.length < 1 << countBits && 4 + countBits + bytes.length * 8 <= dataCodewords(ver, e) * 8) break;
  }
  if (ver > 40) throw new Error("Text is too long for a QR code");

  const capacityBits = dataCodewords(ver, e) * 8;
  const bits: number[] = [];
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(bits, b, 8);
  pushBits(bits, 0, Math.min(4, capacityBits - bits.length)); // terminator
  pushBits(bits, 0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) pushBits(bits, pad, 8);

  const data = new Uint8Array(capacityBits / 8);
  for (let i = 0; i < bits.length; i++) data[i >>> 3] |= bits[i] << (7 - (i & 7));

  // Split into blocks (short blocks first), compute EC, interleave.
  const numBlocks = NUM_BLOCKS[e][ver - 1];
  const ecLen = EC_PER_BLOCK[e][ver - 1];
  const totalCodewords = Math.floor(rawDataModules(ver) / 8);
  const shortLen = Math.floor(data.length / numBlocks);
  const numLong = data.length % numBlocks;
  const blocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0, off = 0; b < numBlocks; b++) {
    const len = shortLen + (b >= numBlocks - numLong ? 1 : 0);
    const block = data.subarray(off, off + len);
    off += len;
    blocks.push(block);
    ecBlocks.push(reedSolomon(block, ecLen));
  }
  const out = new Uint8Array(totalCodewords);
  let k = 0;
  for (let i = 0; i <= shortLen; i++) for (const block of blocks) if (i < block.length) out[k++] = block[i];
  for (let i = 0; i < ecLen; i++) for (const ec of ecBlocks) out[k++] = ec[i];

  const size = ver * 4 + 17;
  const g = new Grid(size);
  drawFunctionPatterns(g, ver);
  drawCodewords(g, out);

  let bestMask = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(g, mask);
    drawFormat(g, ECC_FORMAT_BITS[e], mask);
    const s = penalty(g);
    if (s < bestScore) {
      bestScore = s;
      bestMask = mask;
    }
    applyMask(g, mask); // XOR again to undo
  }
  applyMask(g, bestMask);
  drawFormat(g, ECC_FORMAT_BITS[e], bestMask);
  return g.dark;
}

export interface QrSvgOptions {
  ecc?: QrEcc;
  /** Quiet zone in modules (default 4). */
  margin?: number;
  dark?: string;
  light?: string;
}

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function qrSvg(text: string, opts: QrSvgOptions = {}): string {
  const m = qrMatrix(text, opts.ecc ?? "M");
  const margin = Math.max(0, Math.floor(opts.margin ?? 4));
  const dark = escAttr(opts.dark ?? "#000");
  const light = opts.light === undefined ? "#fff" : opts.light;
  const dim = m.length + margin * 2;
  let d = "";
  for (let y = 0; y < m.length; y++) {
    const row = m[y];
    for (let x = 0; x < row.length; ) {
      if (!row[x]) {
        x++;
        continue;
      }
      let w = 1;
      while (x + w < row.length && row[x + w]) w++;
      d += `M${x + margin} ${y + margin}h${w}v1h-${w}z`;
      x += w;
    }
  }
  const bg = light ? `<rect width="${dim}" height="${dim}" fill="${escAttr(light)}"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">${bg}<path fill="${dark}" d="${d}"/></svg>`;
}
