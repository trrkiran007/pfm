import { describe, expect, it } from 'vitest';
import { assertVerificationLinkFitsQr, qrFormatBits, qrMatrix, qrReedSolomon, qrVersionBits, qrVersionFor } from './qr';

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

/**
 * OQ-163 (coordinator default): golden full-matrix vectors from an external encoder. Source: Apple Core Image's
 * CIQRCodeGenerator (macOS 26, Swift 6.3, inputMessage = the UTF-8 bytes, inputCorrectionLevel = "M"), run offline on this
 * machine in the I5 slice 6 fix pass; its one-module quiet zone is stripped and dark modules are '1'. Core Image chose byte mode,
 * the smallest version and its own mask for each; this encoder must produce the same modules exactly. The physical-scanner check
 * stays on the launch checklist (OQ-163).
 */
const GOLDEN_V6_TEXT = 'https://app.example.test/verify/receipts#AQAbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt';
const GOLDEN_V6 = [
  '11111110100111110110110101011001101111111',
  '10000010110010101010100111000100001000001',
  '10111010000001110101100110011010001011101',
  '10111010100011101001010010110010001011101',
  '10111010011111001101001111110111001011101',
  '10000010010011111011100001000001101000001',
  '11111110101010101010101010101010101111111',
  '00000000101011010101001000110111100000000',
  '10110111010100010101111000100111001001011',
  '11110000101011110111110100001001101110100',
  '00110011010101010100010101101110010010110',
  '11000000001000110000000011100010101110001',
  '01110010100010001000101110111101010001110',
  '11001001011001101000110110100100000100101',
  '01100111100001011011101100000010001101111',
  '10101000010001000000010100110011101001001',
  '01110010000001110010101001000111000010001',
  '00110100100001010000111011010111110100110',
  '10001110011101101010101010011100001010000',
  '10010100111110000111110010000001111101110',
  '01110111011010111000000001000011011111011',
  '11111000010110111100100100101011101110011',
  '01100010000000100010111110100100000011110',
  '11001000101110100010101001100001101000011',
  '10111110100101101100101011110100000011100',
  '01100000010110100011001010111011110001111',
  '00100111110001000001100001001001110011011',
  '00100100001000011000110010101001111101001',
  '01110111100100001010101110010011011011011',
  '01101100100111101101111001100111001101101',
  '10011111001000100101010000100100111001000',
  '00011101001010101101001100111110101001101',
  '01011111100111100010010001111101111111100',
  '00000000111010110110110101011011100011111',
  '11111110110111111010100111001101101011110',
  '10000010100110110100000010000010100010000',
  '10111010001110101001010010101010111110100',
  '10111010110100110001001111111111100010110',
  '10111010111001010001100011101001000101111',
  '10000010011100101100110010110010110011010',
  '11111110101001011010111111000001101001110',
];
const GOLDEN_V8_TEXT =
  'https://propsquare-receipts.verification.example.test/a-long-path-for-the-golden-vector/verify/receipts#AQAbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt';
const GOLDEN_V8 = [
  '1111111010110110010000101011001110110000101111111',
  '1000001001110100111000101001100010000011101000001',
  '1011101011101010111010001001011101110101101011101',
  '1011101000001000101101010010011101010101001011101',
  '1011101001111101000111111110001010110000001011101',
  '1000001010001001110101100010001101100010001000001',
  '1111111010101010101010101010101010101010101111111',
  '0000000001111100111001100010110011101100000000000',
  '1010001101101011110100111111100010011010100100101',
  '0100100111111011100100001100000011000001010011101',
  '0011101100011111000001011001010001001101011001101',
  '0111110010000000100101001110100010101110001111011',
  '0010011000100100100111101011100010101001010011000',
  '1010110001111111111110010101110101010101000100111',
  '0000101101001111010100011101110011001001110001001',
  '1011110101100101011111001000101010001001000011000',
  '1010101011100110100110011000101010001001001011110',
  '1110010001001101000101001101010111010101010001001',
  '1010001110011000111101011110010011011001110101101',
  '0101010011010011000101001111110010011111110111010',
  '0110011001100001010101001000101011001000010110010',
  '0001000011010101111101001100010011010101010111101',
  '1010111111111101000011111110110111001001111111001',
  '0101100011110010111110100010111010011110100010011',
  '1111101011110000011001101010101010101101101011000',
  '1011100010100100100101100010010110011100100011001',
  '1110111110001000011010111110100001011000111111101',
  '0001110011111001110000000111110011011001101001010',
  '0110101011001000011010100010101011001101000101010',
  '1101110010111100101000110010010011010000011100101',
  '1000111001010000010010001010110110011101001010001',
  '1101010110110011111000000010001001000101111111000',
  '1110101000110010011101011010110011101111000101001',
  '0000110011110011110100010010010011010101011001000',
  '0010001101010110011011101010011011100011111101101',
  '1111000000010101000101000011101111001001101111000',
  '1000011011111111101101100110101010101111100000010',
  '1011100000100001001000110100010110001100010101101',
  '0100011000000011011010000011100001001001001011001',
  '0111000011100000000101011101100011111101111101011',
  '1110001111100011001101111110111010101111111111001',
  '0000000010110000011100100011010001010101100011001',
  '1111111010111100110001101011110001001100101010101',
  '1000001001001101100000100011101110111111100011000',
  '1011101001101001001110111110101010101000111111001',
  '1011101001011110001110111000010100011101010111110',
  '1011101011100011010100101111100001011000101011110',
  '1000001000001000110110010100101011001110010001000',
  '1111111011001011101110101010100010111001110111101',
];

describe('OQ-163 the QR matrix equals an external encoder module for module', () => {
  it('OQ-163: a verification link of the fragment form (86 bytes, version 6) equals Core Image’s matrix', () => {
    expect(GOLDEN_V6).toHaveLength(41);
    expect(qrMatrix(GOLDEN_V6_TEXT)).toEqual(GOLDEN_V6);
  });

  it('OQ-163: a long link (148 bytes, version 8, with version information) equals Core Image’s matrix', () => {
    expect(GOLDEN_V8).toHaveLength(49);
    expect(qrMatrix(GOLDEN_V8_TEXT)).toEqual(GOLDEN_V8);
  });
});

describe('architect m5 the longest verification link fits the QR (the worker refuses to start otherwise)', () => {
  it('m5: a usual web origin fits; an origin that leaves no room for the 44-character token in version 10 is refused', () => {
    expect(() => assertVerificationLinkFitsQr('https://app.example.test')).not.toThrow();
    expect(() => assertVerificationLinkFitsQr('https://app.example.test/')).not.toThrow();
    // 213 bytes is the level M capacity of version 10; the link adds "/verify/receipts#" and 44 characters to the origin.
    const room = 213 - '/verify/receipts#'.length - 44;
    expect(() => assertVerificationLinkFitsQr(`https://${'a'.repeat(room - 'https://'.length)}`)).not.toThrow();
    expect(() => assertVerificationLinkFitsQr(`https://${'a'.repeat(room - 'https://'.length + 1)}`)).toThrow(
      /WEB_BASE_URL/,
    );
  });
});
