import { longestVerificationLinkOf } from '@propsquare/application-receivables';

/**
 * I5 slice 6 (RCT-08): a small QR Code encoder for the receipt PDF's verification link (ISO/IEC 18004). Byte mode, error
 * correction level M, versions 1 to 10 (up to 213 bytes, far more than the link needs), the smallest version that fits, and the
 * mask with the lowest penalty. No library is locked for this (no install), so it is hand-written and checked in qr.test.ts
 * against published reference codewords and format and version strings and an independent reader. Pure and deterministic.
 */

// ---------- GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1 ----------
const EXP: number[] = new Array<number>(512);
const LOG: number[] = new Array<number>(256).fill(0);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]!;
}
const gfMul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);

/** The Reed-Solomon error correction codewords of `data` (the generator with roots α^0 .. α^(ecCount-1)). */
export function qrReedSolomon(data: readonly number[], ecCount: number): number[] {
  // Generator polynomial coefficients, highest degree first, the leading 1 dropped.
  let gen = [1];
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array<number>(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j += 1) {
      next[j] = next[j]! ^ gen[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(gen[j]!, EXP[i]!);
    }
    gen = next;
  }
  const divisor = gen.slice(1);
  const rem = new Array<number>(ecCount).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift()!;
    rem.push(0);
    for (let i = 0; i < ecCount; i += 1) rem[i] = rem[i]! ^ gfMul(divisor[i]!, factor);
  }
  return rem;
}

// ---------- Level M tables, versions 1 to 10 (ISO/IEC 18004 tables 1, 9 and E.1) ----------
const MAX_VERSION = 10;
/** EC codewords per block and the number of blocks, level M. */
const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

/** The number of data and EC modules' bytes a version holds (all codewords, before EC is taken out). */
function rawCodewords(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const n = Math.floor(version / 7) + 2;
    bits -= (25 * n - 10) * n - 55;
    if (version >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

const dataCodewords = (version: number): number => rawCodewords(version) - EC_PER_BLOCK[version]! * BLOCKS[version]!;

/** The smallest version 1 to 10 whose level M capacity holds `bytes` bytes in byte mode; throws beyond version 10. */
export function qrVersionFor(bytes: number): number {
  for (let v = 1; v <= MAX_VERSION; v += 1) {
    const countBits = v < 10 ? 8 : 16;
    if (4 + countBits + bytes * 8 <= dataCodewords(v) * 8) return v;
  }
  throw new Error(`a QR of level M up to version ${MAX_VERSION} holds at most 213 bytes`);
}

/** The 15-bit format information of level M (00) with `mask`, BCH(15,5) and the 0x5412 mask applied. */
export function qrFormatBits(mask: number): number {
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** The 18-bit version information of a version 7 or more, BCH(18,6). */
export function qrVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

// ---------- The matrix ----------

type Grid = boolean[][];

function codewordsOf(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; data.length < dataCodewords(version); pad ^= 0xec ^ 0x11) data.push(pad);
  // Split into blocks (short blocks first), add EC, interleave.
  const blocks = BLOCKS[version]!;
  const ec = EC_PER_BLOCK[version]!;
  const raw = rawCodewords(version);
  const shortBlocks = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks);
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i += 1) {
    const len = shortLen - ec + (i < shortBlocks ? 0 : 1);
    const block = data.slice(k, k + len);
    k += len;
    dataBlocks.push(block);
    ecBlocks.push(qrReedSolomon(block, ec));
  }
  const out: number[] = [];
  const longest = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < longest; i += 1) for (const b of dataBlocks) if (i < b.length) out.push(b[i]!);
  for (let i = 0; i < ec; i += 1) for (const b of ecBlocks) out.push(b[i]!);
  return out;
}

function functionPatterns(version: number): { modules: Grid; reserved: Grid } {
  const n = version * 4 + 17;
  const modules: Grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const reserved: Grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    modules[y]![x] = dark;
    reserved[y]![x] = true;
  };
  for (let i = 0; i < n; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1)
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
  };
  finder(3, 3);
  finder(n - 4, 3);
  finder(3, n - 4);
  const align = ALIGNMENT[version]!;
  const last = align.length - 1;
  for (let i = 0; i < align.length; i += 1)
    for (let j = 0; j < align.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy += 1)
        for (let dx = -2; dx <= 2; dx += 1)
          set(align[i]! + dx, align[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  // Format areas (filled per mask) and the dark module.
  for (let i = 0; i < 9; i += 1) {
    reserved[8]![i] = true;
    reserved[i]![8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8]![n - 1 - i] = true;
    reserved[n - 1 - i]![8] = true;
  }
  set(8, n - 8, true);
  if (version >= 7) {
    const bits = qrVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  return { modules, reserved };
}

function placeData(modules: Grid, reserved: Grid, codewords: readonly number[]): void {
  const n = modules.length;
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert += 1)
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? n - 1 - vert : vert;
        if (reserved[y]![x]) continue;
        if (i < codewords.length * 8) modules[y]![x] = ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
        i += 1;
      }
  }
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(modules: Grid, reserved: Grid, mask: number): Grid {
  return modules.map((row, y) => row.map((dark, x) => (reserved[y]![x] ? dark : dark !== MASKS[mask]!(x, y))));
}

function drawFormat(modules: Grid, mask: number): void {
  const n = modules.length;
  const bits = qrFormatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i += 1) modules[i]![8] = bit(i);
  modules[7]![8] = bit(6);
  modules[8]![8] = bit(7);
  modules[8]![7] = bit(8);
  for (let i = 9; i < 15; i += 1) modules[8]![14 - i] = bit(i);
  for (let i = 0; i < 8; i += 1) modules[8]![n - 1 - i] = bit(i);
  for (let i = 8; i < 15; i += 1) modules[n - 15 + i]![8] = bit(i);
  modules[n - 8]![8] = true;
}

/** ISO/IEC 18004 7.8.3: the penalty of a masked symbol (N1 = 3, N2 = 3, N3 = 40, N4 = 10). */
function penalty(m: Grid): number {
  const n = m.length;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    for (let i = 1; i <= n; i += 1) {
      if (i < n && get(i) === get(i - 1)) run += 1;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    const pattern = [true, false, true, true, true, false, true];
    for (let i = 0; i + 7 <= n; i += 1) {
      if (!pattern.every((p, k) => get(i + k) === p)) continue;
      const lightBefore = i >= 4 && [1, 2, 3, 4].every((k) => !get(i - k));
      const lightAfter = i + 11 <= n && [7, 8, 9, 10].every((k) => !get(i + k));
      if (lightBefore || lightAfter) score += 40;
    }
  };
  for (let y = 0; y < n; y += 1) line((x) => m[y]![x]!);
  for (let x = 0; x < n; x += 1) line((y) => m[y]![x]!);
  for (let y = 0; y + 1 < n; y += 1)
    for (let x = 0; x + 1 < n; x += 1) {
      const c = m[y]![x];
      if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
    }
  const dark = m.reduce((s, row) => s + row.filter(Boolean).length, 0);
  score += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
  return score;
}

/**
 * RCT-08: the QR of `text` (UTF-8, byte mode, level M), one string of '0' and '1' per row with '1' dark, without the quiet zone
 * (the document draws it). Throws when the text does not fit version 10.
 */
export function qrMatrix(text: string): string[] {
  const bytes = new TextEncoder().encode(text);
  const version = qrVersionFor(bytes.length);
  const { modules, reserved } = functionPatterns(version);
  placeData(modules, reserved, codewordsOf(bytes, version));
  let best: Grid | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = applyMask(modules, reserved, mask);
    drawFormat(candidate, mask);
    const score = penalty(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best!.map((row) => row.map((d) => (d ? '1' : '0')).join(''));
}

/**
 * Architect m5 (RCT-08, OQ-160): the worker refuses to start when the longest verification link of its web origin cannot be drawn
 * as a level M QR of version 10 (the receipts would otherwise fail to render).
 */
export function assertVerificationLinkFitsQr(webBaseUrl: string): void {
  const bytes = new TextEncoder().encode(longestVerificationLinkOf(webBaseUrl)).length;
  try {
    qrVersionFor(bytes);
  } catch {
    throw new Error(
      `WEB_BASE_URL is too long for the receipt QR: its verification link takes ${bytes} bytes, a level M QR holds 213`,
    );
  }
}
