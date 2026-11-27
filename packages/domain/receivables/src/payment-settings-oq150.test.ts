import { describe, expect, it } from 'vitest';
import { DEFAULT_PAYMENT_SETTINGS, mergePaymentSettings } from './payment-settings';

/**
 * OQ-150 (owner ruling 2026-11-27, OQ-141, CLAUDE.md section 1.12): the online order validity window (migration 0069) is a
 * payment setting like the others: default 1440 minutes, editable from 15 minutes to 7 days (10,080 minutes), whole minutes.
 */
describe('OQ-150 online order validity in the payment settings', () => {
  it('OQ-150: the default validity is 1440 minutes (24 hours)', () => {
    expect(DEFAULT_PAYMENT_SETTINGS.onlineOrderValidityMinutes).toBe(1440);
  });

  it('OQ-150: 15 and 10,080 minutes are accepted and kept; an unnamed validity keeps its value', () => {
    for (const minutes of [15, 60, 10_080]) {
      const r = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { onlineOrderValidityMinutes: minutes });
      expect(r.ok && r.value.onlineOrderValidityMinutes).toBe(minutes);
    }
    const other = mergePaymentSettings(
      { ...DEFAULT_PAYMENT_SETTINGS, onlineOrderValidityMinutes: 30 },
      { backdateLimitDays: 10 },
    );
    expect(other.ok && other.value.onlineOrderValidityMinutes).toBe(30);
  });

  it('OQ-150: below 15, above 10,080, a fraction, null or a string is VALIDATION_FAILED on onlineOrderValidityMinutes', () => {
    for (const bad of [14, 10_081, 0, -1, 1.5, null, '60', Number.NaN]) {
      const r = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { onlineOrderValidityMinutes: bad });
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(r.error.details).toEqual([{ field: 'onlineOrderValidityMinutes', message: expect.any(String) }]);
      }
    }
  });
});
