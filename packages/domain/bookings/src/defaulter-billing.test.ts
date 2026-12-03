import { describe, expect, it } from 'vitest';
import { BookingErrorCodes, defaulterBlockApplies, defaulterBlockChange } from './index';

/**
 * I6 slice 7 fix F12 (OQ-289, owner ruling R31, BR-BKG-06, AMN-05): the overdue block needs billing. While billing is switched off
 * for the property, residents cannot see or pay invoices in the app, so (a) the block cannot be turned on (422
 * DEFAULTER_BLOCK_NEEDS_BILLING, on the field and naming the module) and (b) a block already on does not apply. Synthetic.
 */
describe('OQ-289 / R31 the defaulter block applies only while billing is on', () => {
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ] as const)('OQ-289: block %s and billing %s: the block applies: %s', (block, billing, applies) => {
    expect(defaulterBlockApplies(block, billing)).toBe(applies);
  });
});

describe('OQ-289 / R31 turning the block on needs billing', () => {
  it('OQ-289: turning the block on (create or update) while billing is off is 422 DEFAULTER_BLOCK_NEEDS_BILLING', () => {
    for (const before of [null, false] as const) {
      const r = defaulterBlockChange(before, true, false);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe(BookingErrorCodes.DEFAULTER_BLOCK_NEEDS_BILLING);
        expect(r.error.code).toBe('DEFAULTER_BLOCK_NEEDS_BILLING');
        expect(r.error.details).toEqual([
          { field: 'eligibility.blockDefaulters', module: 'billing', message: 'needs the billing module' },
        ]);
      }
    }
  });

  it.each([
    ['created on with billing on', null, true, true],
    ['turned on with billing on', false, true, true],
    ['created off with billing off', null, false, false],
    ['left on while billing is off (not turned on)', true, true, false],
    ['turned off while billing is off', true, false, false],
    ['left off while billing is off', false, false, false],
  ] as const)('OQ-289: %s is allowed', (_label, before, after, billing) => {
    expect(defaulterBlockChange(before, after, billing).ok).toBe(true);
  });
});
