import { describe, expect, it } from 'vitest';
import { BookingErrorCodes } from './errors';
import { defaultPriceTable, requireChargeHeadForPaidRule, validatePriceTable, type PriceTable } from './pricing';

/**
 * I6 slice 1 domain (AMN-04, OQ-208, OQ-11): a paid price rule names the receivables charge head its fee is taxed under
 * (a cross-context UUID). A free rule needs none and carries none; the deposit is untaxed and never needs a head.
 */
const HEAD = '0196f3c0-5555-7aaa-8bbb-000000000005';

const paid: PriceTable = {
  basis: 'per_slot',
  standardMinor: 150_000n,
  peak: null,
  weekendMinor: null,
  depositMinor: 500_000n,
  currency: 'INR',
  chargeHeadId: HEAD,
};

describe('AMN-04 / OQ-208 a price rule and its charge head', () => {
  it('AMN-04: the default (free) table has no charge head', () => {
    expect(defaultPriceTable().chargeHeadId).toBeNull();
  });

  it('AMN-04: a paid rule with a charge head is valid and keeps the head', () => {
    const r = validatePriceTable(paid);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.chargeHeadId).toBe(HEAD);
    const required = requireChargeHeadForPaidRule(paid);
    expect(required.ok).toBe(true);
  });

  it.each(['per_slot', 'per_hour', 'per_head'] as const)(
    'OQ-208: a paid %s rule without a charge head is refused with CHARGE_HEAD_REQUIRED (422)',
    (basis) => {
      for (const chargeHeadId of [null, undefined]) {
        const r = requireChargeHeadForPaidRule({ ...paid, basis, chargeHeadId });
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.code).toBe(BookingErrorCodes.CHARGE_HEAD_REQUIRED);
          expect(r.error.code).toBe('CHARGE_HEAD_REQUIRED');
        }
      }
    },
  );

  it('AMN-04: a free rule needs no charge head, with or without a deposit (the deposit is untaxed, OQ-11)', () => {
    expect(requireChargeHeadForPaidRule(defaultPriceTable()).ok).toBe(true);
    const freeWithDeposit = { ...defaultPriceTable(), depositMinor: 100_000n };
    expect(validatePriceTable(freeWithDeposit).ok).toBe(true);
    expect(requireChargeHeadForPaidRule(freeWithDeposit).ok).toBe(true);
    // A table written before I6 has no chargeHeadId property at all: free stays free.
    const { chargeHeadId: _omit, ...legacy } = defaultPriceTable();
    expect(requireChargeHeadForPaidRule(legacy).ok).toBe(true);
  });

  it('AMN-04: a free rule cannot carry a charge head (400, field chargeHeadId)', () => {
    const r = validatePriceTable({ ...defaultPriceTable(), chargeHeadId: HEAD });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(r.error.details).toEqual([{ field: 'chargeHeadId', message: 'a free amenity has no charge head' }]);
    }
  });

  it('AMN-04: a charge head id that is not a UUID is a validation failure (400), never a lookup', () => {
    for (const bad of ['', 'not-a-uuid', '0196f3c0-5555-7aaa-8bbb-00000000000', `${HEAD} `]) {
      const r = validatePriceTable({ ...paid, chargeHeadId: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.details).toEqual([{ field: 'chargeHeadId', message: 'must be a UUID' }]);
    }
  });

  it('AMN-04: the field problems of a table are reported first; the head rule does not hide them', () => {
    const r = validatePriceTable({ ...paid, standardMinor: 0n, chargeHeadId: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});
