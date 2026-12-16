import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROPERTY_CHANNELS,
  reachedLimit,
  isCountedChannel,
  isQuotaExhausted,
  isUsageMonth,
  usageMonth,
  usagePercent,
  validatePropertyChannels,
} from './index';

/**
 * I7 slice 2 (BR-COM-06, OQ-336): metering. External sends accepted by the provider are counted per tenant, Asia/Kolkata
 * calendar month and channel; in-app is not counted. Crossing 100% of the plan's monthly volume raises one alert; a plan without
 * a limit is never exhausted.
 */
describe('BR-COM-06 usage month (Asia/Kolkata)', () => {
  it('BR-COM-06: the month is the Asia/Kolkata calendar month (UTC+05:30), not the UTC one', () => {
    expect(usageMonth(new Date('2026-12-31T18:29:59.999Z'))).toBe('2026-12');
    expect(usageMonth(new Date('2026-12-31T18:30:00.000Z'))).toBe('2027-01');
    expect(usageMonth(new Date('2026-02-28T18:30:00.000Z'))).toBe('2026-03');
    expect(usageMonth(new Date('2026-01-01T00:00:00.000Z'))).toBe('2026-01');
  });

  it('BR-COM-06: a usage month is YYYY-MM with a real month', () => {
    for (const m of ['2026-01', '2026-12', '1999-09']) expect(isUsageMonth(m), m).toBe(true);
    for (const m of ['2026-13', '2026-00', '2026-1', '26-01', '2026/01', '', 7])
      expect(isUsageMonth(m), String(m)).toBe(false);
  });
});

describe('BR-COM-06 / OQ-336 counting and the 100% threshold', () => {
  it('OQ-336: only external channels are counted; in-app is not', () => {
    expect(isCountedChannel('in_app')).toBe(false);
    for (const c of ['email', 'whatsapp', 'sms', 'push'] as const) expect(isCountedChannel(c), c).toBe(true);
  });

  it('R17 / OQ-362: the alert threshold is reached at or above 100% (the once-a-month guard is the stored marker, not the arithmetic)', () => {
    expect(reachedLimit(99, 100)).toBe(false);
    expect(reachedLimit(100, 100)).toBe(true);
    expect(reachedLimit(101, 100)).toBe(true);
    expect(reachedLimit(5, null)).toBe(false);
    expect(reachedLimit(0, 0)).toBe(true);
  });

  it('R17 / OQ-362: after a downgrade mid-month the next send above the new, lower limit reaches it (no "before < limit" condition)', () => {
    // 600 sent under a limit of 1000, then the plan drops to 500: the 601st send is above the new limit and must alert.
    expect(reachedLimit(601, 500)).toBe(true);
  });

  it('OQ-336: the quota is exhausted at or above 100%; never without a limit', () => {
    expect(isQuotaExhausted(99, 100)).toBe(false);
    expect(isQuotaExhausted(100, 100)).toBe(true);
    expect(isQuotaExhausted(150, 100)).toBe(true);
    expect(isQuotaExhausted(10_000_000, null)).toBe(false);
  });

  it('BR-COM-06: the percentage is whole, rounded down; null without a limit', () => {
    expect(usagePercent(0, 100)).toBe(0);
    expect(usagePercent(999, 1000)).toBe(99);
    expect(usagePercent(1000, 1000)).toBe(100);
    expect(usagePercent(2500, 1000)).toBe(250);
    expect(usagePercent(5, null)).toBeNull();
    expect(usagePercent(5, 0)).toBe(100);
  });
});

describe('COM-08 property channel settings', () => {
  it('COM-08 / OQ-330: a property without a setting enables in-app and email (WhatsApp is switched on by staff)', () => {
    expect([...DEFAULT_PROPERTY_CHANNELS]).toEqual(['in_app', 'email']);
  });

  it('COM-08: the channels are answered in canonical order without repeats', () => {
    const r = validatePropertyChannels(['whatsapp', 'email', 'in_app', 'email'], ['in_app', 'email', 'whatsapp']);
    expect(r.ok && r.value).toEqual(['in_app', 'email', 'whatsapp']);
  });

  it('COM-08: a channel the plan does not enable is refused 422 CHANNEL_NOT_IN_PLAN', () => {
    const r = validatePropertyChannels(['in_app', 'whatsapp'], ['in_app', 'email']);
    expect(!r.ok && r.error.code).toBe('CHANNEL_NOT_IN_PLAN');
    expect(!r.ok && r.error.details).toEqual([{ channel: 'whatsapp' }]);
  });

  it('COM-06: in-app cannot be disabled for a property (financial notices keep a channel): 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED', () => {
    const r = validatePropertyChannels(['email'], ['in_app', 'email']);
    expect(!r.ok && r.error.code).toBe('FINANCIAL_NOTICE_CHANNEL_REQUIRED');
  });

  it('COM-08: SMS, push or an unknown channel is 400 VALIDATION_FAILED (not MVP)', () => {
    for (const c of ['sms', 'push', 'fax']) {
      const r = validatePropertyChannels(['in_app', c], ['in_app', 'email', 'whatsapp', 'sms', 'push']);
      expect(!r.ok && r.error.code, c).toBe('VALIDATION_FAILED');
    }
  });
});

describe('R14 m1 in-app is never plan-gated on the property channels', () => {
  it('R14 m1: a plan without in_app still lets a property keep in-app (only email and WhatsApp are checked against the plan)', () => {
    const r = validatePropertyChannels(['in_app', 'email'], ['email']);
    expect(r).toEqual({ ok: true, value: ['in_app', 'email'] });
  });
});
