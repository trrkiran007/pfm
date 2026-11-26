import { describe, expect, it } from 'vitest';
import { amountInWords } from './amount-words';

/**
 * QA probe, I5 slice 1 (RCT-03, OQ-104, BR-MNY-01): the amount in words against an implementation of our own that works on the
 * decimal string (last three digits, then pairs for thousand and lakh, everything above a crore read again as a number of
 * crores). Format per OQ-104: "Rupees … and … paise only", "Rupees … only" without paise; words in title case, no "and"
 * inside the rupee words. Input 0 to 2^53-1 paise as bigint.
 */
const MAX = 9_007_199_254_740_991n;

const SMALL =
  'Zero One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve Thirteen Fourteen Fifteen Sixteen Seventeen Eighteen Nineteen'.split(
    ' ',
  );
const DECADES = {
  2: 'Twenty',
  3: 'Thirty',
  4: 'Forty',
  5: 'Fifty',
  6: 'Sixty',
  7: 'Seventy',
  8: 'Eighty',
  9: 'Ninety',
} as Record<number, string>;

function two(s: string): string {
  const n = parseInt(s, 10);
  if (n < 20) return SMALL[n]!;
  const d = DECADES[Math.trunc(n / 10)]!;
  return n % 10 ? `${d} ${SMALL[n % 10]}` : d;
}

function three(s: string): string {
  const padded = s.padStart(3, '0');
  const h = Number(padded[0]);
  const rest = padded.slice(1);
  const restWords = Number(rest) === 0 ? '' : two(rest);
  if (h === 0) return restWords;
  return restWords ? `${SMALL[h]} Hundred ${restWords}` : `${SMALL[h]} Hundred`;
}

function words(digits: string): string {
  const s = digits.replace(/^0+/, '');
  if (s === '') return 'Zero';
  const out: string[] = [];
  const below = s.slice(-7).padStart(7, '0');
  const above = s.slice(0, -7);
  if (above.replace(/^0+/, '') !== '') out.push(`${words(above)} Crore`);
  const lakh = below.slice(0, 2);
  const thousand = below.slice(2, 4);
  const units = below.slice(4);
  if (Number(lakh)) out.push(`${two(lakh)} Lakh`);
  if (Number(thousand)) out.push(`${two(thousand)} Thousand`);
  if (Number(units)) out.push(three(units));
  return out.join(' ');
}

function expected(paise: bigint): string {
  const str = paise.toString().padStart(3, '0');
  const rupees = str.slice(0, -2);
  const p = Number(str.slice(-2));
  const head = `Rupees ${words(rupees)}`;
  return p ? `${head} and ${two(String(p))} paise only` : `${head} only`;
}

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('RCT-03 / OQ-104 QA probe: amount in words against an independent implementation', () => {
  it('OQ-104: the oracle itself reads the documented examples', () => {
    expect(expected(0n)).toBe('Rupees Zero only');
    expect(expected(1n)).toBe('Rupees Zero and One paise only');
    expect(expected(10_000_000n)).toBe('Rupees One Lakh only');
    expect(expected(1_000_000_000n)).toBe('Rupees One Crore only');
    expect(expected(12_345_678_90n)).toBe(
      'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Ninety paise only',
    );
  });

  it('OQ-104: every lakh and crore boundary (±1 rupee, ±1 paisa) matches', () => {
    const anchors: bigint[] = [];
    for (let e = 0n; e <= 15n; e++) anchors.push(10n ** e);
    const rupeeBoundaries = [
      99n,
      100n,
      999n,
      1_000n,
      9_999n,
      10_000n,
      99_999n,
      1_00_000n,
      9_99_999n,
      10_00_000n,
      99_99_999n,
      1_00_00_000n,
      99_99_99_999n,
      1_00_00_00_000n,
      1_00_000_00_00_000n,
      1_00_00_000_00_00_000n,
    ];
    for (const r of rupeeBoundaries) anchors.push(r * 100n);
    const values = new Set<bigint>();
    for (const a of anchors) for (const d of [-101n, -100n, -1n, 0n, 1n, 99n, 100n, 101n]) values.add(a + d);
    for (const v of [...values].filter((x) => x >= 0n && x <= MAX))
      expect(amountInWords(v), String(v)).toEqual({ ok: true, value: expected(v) });
  });

  it('BR-MNY-01: 0, 1 paisa, 2^53-1 and its neighbours match', () => {
    for (const v of [0n, 1n, 99n, 100n, 101n, MAX, MAX - 1n, MAX - 99n, MAX - 100n, 2n ** 52n])
      expect(amountInWords(v), String(v)).toEqual({ ok: true, value: expected(v) });
    expect(amountInWords(MAX)).toEqual({
      ok: true,
      value:
        'Rupees Ninety Lakh Seven Thousand One Hundred Ninety Nine Crore Twenty Five Lakh Forty Seven Thousand Four Hundred Nine and Ninety One paise only',
    });
  });

  it('RCT-03: 20000 seeded amounts across every magnitude match', () => {
    const rnd = prng(0xc0ffee);
    const bad: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      const digits = 1 + Math.floor(rnd() * 16);
      let v = 0n;
      for (let d = 0; d < digits; d++) v = v * 10n + BigInt(Math.floor(rnd() * 10));
      if (rnd() < 0.2) v = (v / 100_000n) * 100_000n;
      if (v > MAX) v %= MAX + 1n;
      const got = amountInWords(v);
      if (!got.ok || got.value !== expected(v)) bad.push(`${v}: ${got.ok ? got.value : got.error.code}`);
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('BR-MNY-01: no word is doubled, empty or lower-case, and "and" appears only before the paise', () => {
    const rnd = prng(42);
    for (let i = 0; i < 5000; i++) {
      const v = BigInt(Math.floor(rnd() * Number.MAX_SAFE_INTEGER));
      const r = amountInWords(v);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.value, String(v)).not.toMatch(/\s{2}|^\s|\s$/);
      const body = r.value.replace(/^Rupees /, '').replace(/ only$/, '');
      const [rupees, paise] = body.split(' and ');
      expect(rupees!.split(' '), String(v)).not.toContain('and');
      expect(body.split(' and ').length, String(v)).toBeLessThanOrEqual(2);
      if (paise !== undefined) expect(paise, String(v)).toMatch(/ paise$/);
      for (const w of body.split(' ')) if (w !== 'and' && w !== 'paise') expect(w, String(v)).toMatch(/^[A-Z][a-z]+$/);
    }
  });

  it('BR-MNY-01: out of range and non-bigint inputs are refused (VALIDATION_FAILED)', () => {
    for (const bad of [-1n, MAX + 1n, 2n ** 64n, 100, 1.5, '100', null, undefined]) {
      const r = amountInWords(bad as never);
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });
});
