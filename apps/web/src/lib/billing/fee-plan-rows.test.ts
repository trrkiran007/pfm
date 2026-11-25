import { describe, expect, it } from 'vitest';
import { blankLineDraft, buildPlanLines, draftsFromLines, type LineDraft } from './fee-plan-rows';

describe('BIL-02 fee plan line editor', () => {
  it('BIL-02: a stored plan loads into editable rows, amounts as exact rupee text', () => {
    expect(
      draftsFromLines([
        {
          kind: 'fixed',
          chargeHeadId: 'h1',
          amountMinor: 50000,
          ratePerUnitMinor: null,
          rateUom: null,
          unitTypeId: null,
        },
        {
          kind: 'per_area',
          chargeHeadId: 'h2',
          amountMinor: null,
          ratePerUnitMinor: 250,
          rateUom: 'sqft',
          unitTypeId: null,
        },
        {
          kind: 'per_unit_type',
          chargeHeadId: 'h3',
          amountMinor: 120000,
          ratePerUnitMinor: null,
          rateUom: null,
          unitTypeId: 'u1',
        },
      ]),
    ).toEqual([
      { kind: 'fixed', chargeHeadId: 'h1', unitTypeId: '', amount: '500.00', uom: 'sqft' },
      { kind: 'per_area', chargeHeadId: 'h2', unitTypeId: '', amount: '2.50', uom: 'sqft' },
      { kind: 'per_unit_type', chargeHeadId: 'h3', unitTypeId: 'u1', amount: '1200.00', uom: 'sqft' },
    ]);
  });

  it('BIL-02: drafts build the same lines the server takes, or name the bad row', () => {
    const ok: LineDraft[] = [{ ...blankLineDraft(), kind: 'fixed', chargeHeadId: 'h1', amount: '500' }];
    expect(buildPlanLines(ok)).toEqual({
      ok: true,
      lines: [{ kind: 'fixed', chargeHeadId: 'h1', amountMinor: 50000 }],
    });
    expect(buildPlanLines([{ ...blankLineDraft(), kind: 'per_unit_type', chargeHeadId: 'h1', amount: '5' }])).toEqual({
      ok: false,
      rowIndex: 0,
      messageKey: 'billing.form.unitTypeRequired',
    });
  });
});
