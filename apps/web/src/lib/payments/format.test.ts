import { describe, expect, it } from 'vitest';
import { formatSignedMinor } from './format';

describe('BR-MNY-01 / PAY-10 signed amounts (reversal lines are negative)', () => {
  it('formats integer paise with a sign, never through floating point', () => {
    expect(formatSignedMinor(-50000, 'INR')).toBe('−₹500.00');
    expect(formatSignedMinor(118000, 'INR')).toBe('₹1,180.00');
    expect(formatSignedMinor(0, 'INR')).toBe('₹0.00');
    expect(formatSignedMinor('-9007199254740993', 'INR')).toBe('−₹9,00,71,99,25,47,409.93');
  });
});
