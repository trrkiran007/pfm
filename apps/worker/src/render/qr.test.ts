import { describe, expect, it } from 'vitest';
import { qrFormatBits, qrMatrix, qrReedSolomon, qrVersionBits, qrVersionFor } from './qr';

/**
 * I5 slice 6 (RCT-08): the hand-written QR encoder of the receipt PDF (byte mode, error correction M, the smallest version 1 to
 * 10 that fits). No QR library is locked (brief), so the encoder is checked against published reference values and against an
 * independent reader written here: the Reed-Solomon codewords of ISO/IEC 18004 Annex I and of the well-known "HELLO WORLD" 1-M
 * example, the BCH format strings of level M for all eight masks, the version information of versions 7 to 10, and a full read
 * back (format copies agree, every block's syndromes are zero, the byte-mode payload is the input) at several versions.
 */

// ---------- An independent reader (GF(256) with the QR polynomial 0x11d) ----------
const EXP: number[] = [];
const LOG: number[] = new Array(256).fill(0);
for (let i = 0, x = 1; i < 255; i += 1) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[(LOG[a]! + LOG[b]!) % 255]!);

/** ISO/IEC 18004 table 9, level M, versions 1 to 10: [EC codewords per block, blocks]. */
const M_TABLE: Record<number, [number, number]> = {
  1: [10, 1],
  2: [16, 1],
  3: [26, 1],
  4: [18, 2],
  5: [24, 2],
  6: [16, 4],
  7: [18, 4],
  8: [22, 4],
  9: [22, 5],
  10: [26, 5],
};
const ALIGN: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

function functionModules(version: number): boolean[][] {
  const n = version * 4 + 17;
  const f = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const box = (x0: number, y0: number, w: number) => {
    for (let y = y0; y < y0 + w; y += 1)
      for (let x = x0; x < x0 + w; x += 1) if (x >= 0 && y >= 0 && x < n && y < n) f[y]![x] = true;
  };
  box(-1, -1, 9);
  box(n - 8, -1, 9);
  box(-1, n - 8, 9);
  for (let i = 0; i < n; i += 1) {
    f[6]![i] = true;
    f[i]![6] = true;
  }
  const a = ALIGN[version]!;
  for (const cy of a)
    for (const cx of a) {
      if ((cx === 6 && cy === 6) || (cx === 6 && cy === a[a.length - 1]) || (cy === 6 && cx === a[a.length - 1]))
        continue;
      box(cx - 2, cy - 2, 5);
    }
  for (let i = 0; i < 9; i += 1) {
    f[8]![i] = true;
    f[i]![8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    f[8]![n - 1 - i] = true;
    f[n - 1 - i]![8] = true;
  }
  if (version >= 7)
    for (let i = 0; i < 18; i += 1) {
      f[Math.floor(i / 3)]![n - 11 + (i % 3)] = true;
      f[n - 11 + (i % 3)]![Math.floor(i / 3)] = true;
    }
  return f;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function read(rows: readonly string[]): { text: string; mask: number; version: number } {
  const n = rows.length;
  const version = (n - 17) / 4;
  const dark = (x: number, y: number) => rows[y]![x] === '1';
  // Format information: both copies, each unmasked with 0x5412, must agree; level M is 00.
  let first = 0;
  const firstAt: [number, number][] = [];
  for (let i = 0; i <= 5; i += 1) firstAt.push([8, i]);
  firstAt.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i += 1) firstAt.push([14 - i, 8]);
  firstAt.forEach(([x, y], i) => (first |= (dark(x, y) ? 1 : 0) << i));
  let second = 0;
  for (let i = 0; i < 8; i += 1) second |= (dark(n - 1 - i, 8) ? 1 : 0) << i;
  for (let i = 8; i < 15; i += 1) second |= (dark(8, n - 15 + i) ? 1 : 0) << i;
  expect(second, 'the two format copies agree').toBe(first);
  const data = (first ^ 0x5412) >> 10;
  expect(data >> 3, 'error correction level M').toBe(0);
  const mask = data & 7;
  expect(dark(8, n - 8), 'the dark module').toBe(true);
  // The data modules in the zigzag order, unmasked.
  const f = functionModules(version);
  const bits: number[] = [];
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert += 1)
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? n - 1 - vert : vert;
        if (f[y]![x]) continue;
        bits.push((dark(x, y) ? 1 : 0) ^ (MASKS[mask]!(x, y) ? 1 : 0));
      }
  }
  const raw = Math.floor(bits.length / 8);
  const codewords: number[] = [];
  for (let i = 0; i < raw; i += 1) codewords.push(bits.slice(i * 8, i * 8 + 8).reduce((acc, b) => (acc << 1) | b, 0));
  // De-interleave the blocks and check that every block's syndromes are zero.
  const [ec, blocks] = M_TABLE[version]!;
  const short = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks);
  const dataLens = Array.from({ length: blocks }, (_, b) => shortLen - ec + (b < short ? 0 : 1));
  const per: number[][] = Array.from({ length: blocks }, () => []);
  let k = 0;
  for (let i = 0; i < Math.max(...dataLens); i += 1)
    for (let b = 0; b < blocks; b += 1) if (i < dataLens[b]!) per[b]!.push(codewords[k++]!);
  for (let i = 0; i < ec; i += 1) for (let b = 0; b < blocks; b += 1) per[b]!.push(codewords[k++]!);
  for (const block of per)
    for (let r = 0; r < ec; r += 1) {
      let s = 0;
      for (const c of block) s = mul(s, EXP[r]!) ^ c;
      expect(s, 'a Reed-Solomon syndrome').toBe(0);
    }
  const payload = per.flatMap((block, b) => block.slice(0, dataLens[b]));
  const stream = payload.flatMap((c) => [7, 6, 5, 4, 3, 2, 1, 0].map((s) => (c >> s) & 1));
  const take = (count: number) => stream.splice(0, count).reduce((acc, b) => (acc << 1) | b, 0);
  expect(take(4), 'byte mode').toBe(0b0100);
  const length = take(version < 10 ? 8 : 16);
  const bytes = Array.from({ length }, () => take(8));
  return { text: Buffer.from(bytes).toString('utf8'), mask, version };
}

describe('RCT-08 the QR encoder against reference values', () => {
  it('RCT-08: Reed-Solomon codewords equal ISO/IEC 18004 Annex I (1-M "01234567") and the "HELLO WORLD" 1-M example', () => {
    expect(qrReedSolomon([16, 32, 12, 86, 97, 128, 236, 17, 236, 17, 236, 17, 236, 17, 236, 17], 10)).toEqual([
      165, 36, 212, 193, 237, 54, 199, 135, 44, 85,
    ]);
    expect(qrReedSolomon([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10)).toEqual([
      196, 35, 39, 119, 235, 215, 231, 226, 93, 23,
    ]);
  });

  it('RCT-08: the format strings of level M for masks 0 to 7 are the published BCH(15,5) values', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((m) => qrFormatBits(m).toString(2).padStart(15, '0'))).toEqual([
      '101010000010010',
      '101000100100101',
      '101111001111100',
      '101101101001011',
      '100010111111001',
      '100000011001110',
      '100111110010111',
      '100101010100000',
    ]);
  });

  it('RCT-08: the version information of versions 7 to 10 is the published BCH(18,6) value', () => {
    expect([7, 8, 9, 10].map((v) => qrVersionBits(v).toString(2).padStart(18, '0'))).toEqual([
      '000111110010010100',
      '001000010110111100',
      '001001101010011001',
      '001010010011010011',
    ]);
  });

  it('RCT-08: the smallest version that fits at level M in byte mode; beyond version 10 it refuses', () => {
    const cases: [number, number][] = [
      [14, 1],
      [15, 2],
      [26, 2],
      [27, 3],
      [42, 3],
      [43, 4],
      [62, 4],
      [63, 5],
      [84, 5],
      [85, 6],
      [106, 6],
      [107, 7],
      [122, 7],
      [123, 8],
      [152, 8],
      [153, 9],
      [180, 9],
      [181, 10],
      [213, 10],
    ];
    for (const [bytes, version] of cases) expect(qrVersionFor(bytes), String(bytes)).toBe(version);
    expect(() => qrVersionFor(214)).toThrow();
  });
});

describe('RCT-08 the QR matrix reads back', () => {
  it.each([
    ['https://x.test', 1],
    ['https://x.test/v', 2],
    [`https://app.example.test/verify/receipts/AbCdEfGhIjKlMnOpQrSt_-`, 5],
    [`https://propsquare.example.test/verify/receipts/AbCdEfGhIjKlMnOpQrSt_-?ref=receipt-pdf&lang=en-IN&v=1`, 6],
    ['x'.repeat(130), 8],
    ['y'.repeat(200), 10],
  ])('RCT-08: %s is encoded at version %i and reads back exactly', (text, version) => {
    const rows = qrMatrix(text);
    expect(rows).toHaveLength(version * 4 + 17);
    expect(rows.every((r) => r.length === rows.length && /^[01]+$/.test(r))).toBe(true);
    // The three finder patterns.
    for (const [x0, y0] of [
      [0, 0],
      [rows.length - 7, 0],
      [0, rows.length - 7],
    ] as const satisfies readonly (readonly [number, number])[])
      expect(rows.slice(y0, y0 + 7).map((r) => r.slice(x0, x0 + 7))).toEqual([
        '1111111',
        '1000001',
        '1011101',
        '1011101',
        '1011101',
        '1000001',
        '1111111',
      ]);
    // The timing patterns alternate.
    for (let i = 8; i < rows.length - 8; i += 1) {
      expect(rows[6]![i]).toBe(i % 2 === 0 ? '1' : '0');
      expect(rows[i]![6]).toBe(i % 2 === 0 ? '1' : '0');
    }
    const back = read(rows);
    expect(back.text).toBe(text);
    expect(back.version).toBe(version);
  });

  it('RCT-08: the same text always gives the same matrix (deterministic)', () => {
    expect(qrMatrix('https://x.test/verify/receipts/AbCdEfGhIjKlMnOpQrSt_-')).toEqual(
      qrMatrix('https://x.test/verify/receipts/AbCdEfGhIjKlMnOpQrSt_-'),
    );
  });
});
