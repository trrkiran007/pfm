import { describe, expect, it } from 'vitest';
import { amountInWords } from './amount-words';

/**
 * RCT-03 and OQ-104: the amount in words in the Indian system (lakh, crore), in English, "Rupees … and … paise only". Integer
 * paise from 0 to 2^53-1. Table tests across the lakh and crore boundaries.
 */
const TABLE: [bigint, string][] = [
  [0n, 'Rupees Zero only'],
  [1n, 'Rupees Zero and One paise only'],
  [5_050n, 'Rupees Fifty and Fifty paise only'],
  [100n, 'Rupees One only'],
  [1_900n, 'Rupees Nineteen only'],
  [100_000n, 'Rupees One Thousand only'],
  [1_000_000n, 'Rupees Ten Thousand only'],
  [9_999_900n, 'Rupees Ninety Nine Thousand Nine Hundred Ninety Nine only'],
  [9_999_999n, 'Rupees Ninety Nine Thousand Nine Hundred Ninety Nine and Ninety Nine paise only'],
  [10_000_000n, 'Rupees One Lakh only'],
  [120_000_000n, 'Rupees Twelve Lakh only'],
  [1_000_000_000n, 'Rupees One Crore only'],
  [100_000_000_000n, 'Rupees One Hundred Crore only'],
  [
    1_234_567_890n,
    'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Ninety paise only',
  ],
  [
    1_234_567_890_00n,
    'Rupees One Hundred Twenty Three Crore Forty Five Lakh Sixty Seven Thousand Eight Hundred Ninety only',
  ],
  [
    9_007_199_254_740_991n,
    'Rupees Ninety Lakh Seven Thousand One Hundred Ninety Nine Crore Twenty Five Lakh Forty Seven Thousand Four Hundred Nine and Ninety One paise only',
  ],
];

describe('RCT-03 / OQ-104 amount in words, Indian system in English', () => {
  it.each(TABLE)('RCT-03: %i paise reads "%s"', (paise, words) => {
    expect(amountInWords(paise)).toEqual({ ok: true, value: words });
  });

  it.each([-1n, 2n ** 53n])('BR-MNY-01: %s paise is refused', (paise) => {
    const r = amountInWords(paise);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-MNY-01 / review m2: a JavaScript number is refused; the API seam converts paise to bigint first', () => {
    const r = amountInWords(100 as unknown as bigint);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});
