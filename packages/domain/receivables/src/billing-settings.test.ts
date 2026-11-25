import { describe, expect, it } from 'vitest';
import {
  CYCLES,
  DEFAULT_BILLING_SETTINGS,
  RUN_MODES,
  changeFinancialYearStart,
  cycleMonths,
  mergeBillingSettings,
} from './billing-settings';

describe('BIL-04 / ADM-04 billing settings defaults are stored data', () => {
  it('BIL-04 / OQ-81: the defaults for a new property (invoice day 1, due offset 15, batch 100, parking included)', () => {
    expect(DEFAULT_BILLING_SETTINGS).toEqual({
      cycle: 'monthly',
      invoiceDay: 1,
      dueOffsetDays: 15,
      skipVacantUnits: false,
      roundOffEnabled: false,
      runMode: 'wait_for_approval',
      batchSize: 100,
      proRataEnabled: false,
      parkingIncluded: true,
      financialYearStartMonth: 4,
    });
  });

  it('BIL-04: the cycle is one of monthly, quarterly, half-yearly or yearly, with its length in months', () => {
    expect(CYCLES).toEqual(['monthly', 'quarterly', 'half_yearly', 'yearly']);
    expect([
      cycleMonths('monthly'),
      cycleMonths('quarterly'),
      cycleMonths('half_yearly'),
      cycleMonths('yearly'),
    ]).toEqual([1, 3, 6, 12]);
  });

  it('BIL-04: the run mode is wait for approval or auto post, per property', () => {
    expect(RUN_MODES).toEqual(['wait_for_approval', 'auto_post']);
  });
});

describe('BIL-04 settings validation', () => {
  it.each([
    ['cycle', { cycle: 'weekly' }],
    ['invoiceDay 0', { invoiceDay: 0 }],
    ['invoiceDay 29 (must fall in the first month of the period, OQ-63)', { invoiceDay: 29 }],
    ['dueOffsetDays -1', { dueOffsetDays: -1 }],
    ['dueOffsetDays 91', { dueOffsetDays: 91 }],
    ['batchSize 0', { batchSize: 0 }],
    ['batchSize 1001', { batchSize: 1001 }],
    ['runMode', { runMode: 'manual' }],
    ['financialYearStartMonth 0', { financialYearStartMonth: 0 }],
    ['financialYearStartMonth 13', { financialYearStartMonth: 13 }],
    ['skipVacantUnits as text', { skipVacantUnits: 'yes' }],
  ])('BIL-04: rejects %s', (_label, patch) => {
    expect(mergeBillingSettings(DEFAULT_BILLING_SETTINGS, patch as never).ok).toBe(false);
  });

  it('BIL-04: a patch changes only the fields it names', () => {
    const r = mergeBillingSettings(DEFAULT_BILLING_SETTINGS, { cycle: 'quarterly', invoiceDay: 5 });
    expect(r.ok && r.value).toEqual({ ...DEFAULT_BILLING_SETTINGS, cycle: 'quarterly', invoiceDay: 5 });
  });

  it('BIL-04: the limits themselves are accepted at their edges', () => {
    expect(mergeBillingSettings(DEFAULT_BILLING_SETTINGS, { invoiceDay: 28, dueOffsetDays: 0, batchSize: 1 }).ok).toBe(
      true,
    );
    expect(mergeBillingSettings(DEFAULT_BILLING_SETTINGS, { dueOffsetDays: 90, batchSize: 1000 }).ok).toBe(true);
  });
});

describe('ADM-04 / OQ-68 the financial year start locks after first use', () => {
  it('ADM-04: before any series is used the start month may change', () => {
    expect(changeFinancialYearStart({ from: 4, to: 1, anySeriesUsed: false }).ok).toBe(true);
  });

  it('OQ-68: once any series has issued a number, a different start month is refused (NUMBER_SERIES_IN_USE)', () => {
    const r = changeFinancialYearStart({ from: 4, to: 1, anySeriesUsed: true });
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('OQ-68: restating the stored start month after use is not a change', () => {
    expect(changeFinancialYearStart({ from: 4, to: 4, anySeriesUsed: true }).ok).toBe(true);
  });
});
