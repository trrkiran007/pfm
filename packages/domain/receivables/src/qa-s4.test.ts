import { describe, expect, it } from 'vitest';
import { assignmentValues, DEFAULT_BILLING_SETTINGS, mergeBillingSettings } from './index';

describe('BIL-04 mergeBillingSettings', () => {
  it('BIL-04: a patch key that is undefined means "not named" and leaves the stored value (the service treats undefined as absent in its no-op check)', () => {
    const merged = mergeBillingSettings(DEFAULT_BILLING_SETTINGS, { invoiceDay: 5, cycle: undefined });
    expect(merged.ok).toBe(true);
    if (merged.ok) expect(merged.value).toMatchObject({ invoiceDay: 5, cycle: 'monthly' });
  });
});

describe('BIL-03 assignment targets', () => {
  it('BIL-03: the property default for members is the property itself whatever the case of the id (the id pattern is case-insensitive, so the comparison must be)', () => {
    const p = '0196f3a0-1111-7aaa-8bbb-00000000000a';
    expect(assignmentValues({ targetType: 'property_members', targetId: p.toUpperCase() }, p).ok).toBe(true);
  });
});
