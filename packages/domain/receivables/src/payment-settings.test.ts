import { describe, expect, it } from 'vitest';
import { DEFAULT_PAYMENT_SETTINGS, mergePaymentSettings, type PaymentSettings } from './payment-settings';

/**
 * PAY-02, BR-PAY-05 (credit on receipt), BR-PAY-06 (back-dating, default 30 days), BR-PAY-07 (front-desk cash limit, default
 * INR 20,000 in the BRD and 2,000,000 paise in the owner's brief for this slice), OQ-05, OQ-08 and OQ-103. The settings are data
 * with BRD defaults (CLAUDE.md section 1.12).
 */
describe('settings defaults (CLAUDE.md 1.12, BR-PAY-06, BR-PAY-07, OQ-05, OQ-103)', () => {
  it('PAY-02: partial payments are off by default and no minimum is configured', () => {
    expect(DEFAULT_PAYMENT_SETTINGS.partialPaymentsEnabled).toBe(false);
    expect(DEFAULT_PAYMENT_SETTINGS.partialMinimumMinor).toBeNull();
  });

  it('OQ-05: credit on receipt is off by default', () => {
    expect(DEFAULT_PAYMENT_SETTINGS.creditOnReceipt).toBe(false);
  });

  it('BR-PAY-07: the front-desk cash limit defaults to 2,000,000 paise and the back-dating limit to 30 days', () => {
    expect(DEFAULT_PAYMENT_SETTINGS.frontDeskCashLimitMinor).toBe(2_000_000n);
    expect(DEFAULT_PAYMENT_SETTINGS.backdateLimitDays).toBe(30);
  });

  it('OQ-103: no bounce charge head or amount is configured by default, so no bounce is charged', () => {
    expect(DEFAULT_PAYMENT_SETTINGS.bounceChargeHeadId).toBeNull();
    expect(DEFAULT_PAYMENT_SETTINGS.bounceChargeMinor).toBeNull();
  });
});

describe('settings merge: a named setting changes, an unnamed one stays (BR-PAY-02, OQ-08)', () => {
  it('PAY-02: a patch changes only the named settings', () => {
    const r = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, {
      partialPaymentsEnabled: true,
      partialMinimumMinor: 50_000n,
    });
    expect(r).toEqual({
      ok: true,
      value: { ...DEFAULT_PAYMENT_SETTINGS, partialPaymentsEnabled: true, partialMinimumMinor: 50_000n },
    });
  });

  it('OQ-05: a key present with the value undefined is not named', () => {
    const r = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { creditOnReceipt: undefined, backdateLimitDays: 10 });
    expect(r.ok && r.value.creditOnReceipt).toBe(false);
    expect(r.ok && r.value.backdateLimitDays).toBe(10);
  });
});

describe('settings validation and limits', () => {
  const refused = (patch: Partial<PaymentSettings>, field: string) => {
    const r = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, patch);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(r.error.details?.[0]).toMatchObject({ field });
    }
  };

  it('PAY-02: the minimum is a whole number of paise of at least 1, or none', () => {
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { partialMinimumMinor: null }).ok).toBe(true);
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { partialMinimumMinor: 1n }).ok).toBe(true);
    refused({ partialMinimumMinor: 0n }, 'partialMinimumMinor');
  });

  it('BR-PAY-06: the back-dating limit is a whole number of days from 0 to 365', () => {
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { backdateLimitDays: 0 }).ok).toBe(true);
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { backdateLimitDays: 365 }).ok).toBe(true);
    refused({ backdateLimitDays: 366 }, 'backdateLimitDays');
    refused({ backdateLimitDays: -1 }, 'backdateLimitDays');
  });

  it('BR-PAY-07: the front-desk cash limit is zero or more paise, never a fraction', () => {
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { frontDeskCashLimitMinor: 0n }).ok).toBe(true);
    refused({ frontDeskCashLimitMinor: -1n }, 'frontDeskCashLimitMinor');
    refused({ frontDeskCashLimitMinor: 2n ** 53n }, 'frontDeskCashLimitMinor');
  });

  it('PAY-02: the switches are true or false, nothing else', () => {
    refused({ partialPaymentsEnabled: 'yes' as unknown as boolean }, 'partialPaymentsEnabled');
    refused({ creditOnReceipt: 1 as unknown as boolean }, 'creditOnReceipt');
  });

  it('OQ-103: a bounce charge needs both a charge head and an amount, or neither', () => {
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { bounceChargeHeadId: 'head-1' }).ok).toBe(false);
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { bounceChargeMinor: 50_000n }).ok).toBe(false);
    const both = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, {
      bounceChargeHeadId: 'head-1',
      bounceChargeMinor: 50_000n,
    });
    expect(both.ok && both.value.bounceChargeMinor).toBe(50_000n);
    refused({ bounceChargeHeadId: 'head-1', bounceChargeMinor: 0n }, 'bounceChargeMinor');
  });
});

describe('review m2: money in the payment settings is bigint paise (BR-MNY-01)', () => {
  it('BR-MNY-01: a JavaScript number where paise are expected is refused; the API seam converts first', () => {
    const asNumber = (v: number) => v as unknown as bigint;
    const r = mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { frontDeskCashLimitMinor: asNumber(1_000) });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'frontDeskCashLimitMinor' });
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { partialMinimumMinor: asNumber(1) }).ok).toBe(false);
    expect(
      mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { bounceChargeHeadId: 'head-1', bounceChargeMinor: asNumber(1) })
        .ok,
    ).toBe(false);
  });

  it('BR-MNY-01: the largest accepted amount is 2^53-1 paise, as everywhere in receivables', () => {
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { frontDeskCashLimitMinor: 2n ** 53n - 1n }).ok).toBe(true);
    expect(mergePaymentSettings(DEFAULT_PAYMENT_SETTINGS, { partialMinimumMinor: 2n ** 53n }).ok).toBe(false);
  });
});
