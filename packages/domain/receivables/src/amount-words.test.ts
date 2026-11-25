import { describe, expect, it } from 'vitest';
import { amountInWords } from './amount-words';

/**
 * RCT-03 and OQ-104: the amount in words in the Indian system (lakh, crore), in English, "Rupees … and … paise only". Integer
 * paise from 0 to 2^53-1. Table tests across the lakh and crore boundaries.
 */
const TABLE: [number, string][] = [
  [0, 'Rupees Zero only'],
  [1, 'Rupees Zero and One paise only'],
  [5_050, 'Rupees Fifty and Fifty paise only'],
  [100, 'Rupees One only'],
  [1_900, 'Rupees Nineteen only'],
  [100_000, 'Rupees One Thousand only'],
  [1_000_000, 'Rupees Ten Thousand only'],
  [9_999_900, 'Rupees Ninety Nine Thousand Nine Hundred Ninety Nine only'],
  [9_999_999, 'Rupees Ninety Nine Thousand Nine Hundred Ninety Nine and Ninety Nine paise only'],
  [10_000_000, 'Rupees One Lakh only'],
  [120_000_000, 'Rupees Twelve Lakh only'],
  [1_000_000_000, 'Rupees One Crore only'],
  [100_000_000_000, 'Rupees One Hundred Crore only'],
  [
    1_234_567_890,
    'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Ninety paise only',
  ],
  [
    1_234_567_890_00,
    'Rupees One Hundred Twenty Three Crore Forty Five Lakh Sixty Seven Thousand Eight Hundred Ninety only',
  ],
  [
    9_007_199_254_740_991,
    'Rupees Ninety Lakh Seven Thousand One Hundred Ninety Nine Crore Twenty Five Lakh Forty Seven Thousand Four Hundred Nine and Ninety One paise only',
  ],
];

describe('RCT-03 / OQ-104 amount in words, Indian system in English', () => {
  it.each(TABLE)('RCT-03: %i paise reads "%s"', (paise, words) => {
    expect(amountInWords(paise)).toEqual({ ok: true, value: words });
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY])('BR-MNY-01: %s paise is refused', (paise) => {
    const r = amountInWords(paise);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});
