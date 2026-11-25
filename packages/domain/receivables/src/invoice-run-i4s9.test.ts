import { describe, expect, it } from 'vitest';
import { parkingBilling, previewAccount, type PreviewAccountInput } from './invoice-run';
import { occupiedDaysInPeriod, type Period } from './pro-rata';
import type { LocalDate } from '@propsquare/shared-kernel';

/** I4 slice 9 (BIL-14 pro-rata, PRK-09 parking billing). Pure rules; the application decides the facts. */
const UNIT = { kind: 'unit' as const, unit: { unitTypeId: 'type-1', areaX100: 100000n, areaUom: 'sqft' as const } };
const HEADS = new Map([
  ['head-1', { chargeHeadId: 'head-1', taxRateBp: 1800n, hsnSac: '9963', ledgerCode: 'L1', allocationPriority: 1 }],
  ['head-p', { chargeHeadId: 'head-p', taxRateBp: 1800n, hsnSac: '9965', ledgerCode: 'LP', allocationPriority: 2 }],
]);
const NOVEMBER: Period = { start: '2026-11-01' as LocalDate, end: '2026-11-30' as LocalDate };

const base = (over: Partial<PreviewAccountInput> = {}): PreviewAccountInput => ({
  subject: UNIT,
  resolution: { ok: true, feePlanId: 'plan-1', feePlanVersion: 1 },
  planCycle: 'monthly',
  propertyCycle: 'monthly',
  lines: [
    { kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 50000n },
    { kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 100001n },
  ],
  heads: HEADS,
  alreadyInvoiced: false,
  roundOffEnabled: false,
  vacant: false,
  skipVacantUnits: false,
  ...over,
});

describe('BIL-14 pro-rata of a move-in: every recurring line is pro-rated by occupied days over days in the period', () => {
  it('BIL-14: a move-in on the 16th of a 30-day period bills 15/30 of each line, half-up per line, then tax per line', () => {
    const occupied = occupiedDaysInPeriod('2026-11-16' as LocalDate, NOVEMBER);
    expect(occupied).toBe(15);
    const r = previewAccount(base({ proRata: { occupiedDays: occupied, daysInCycle: 30 } }));
    expect(r.state).toBe('ready');
    // 50000 x 15/30 = 25000; 100001 x 15/30 = 50000.5 -> 50001 (half-up). Tax 18%: 4500 and 9000 (9000.18 -> 9000).
    expect(r.lines.map((l) => l.amountMinor)).toEqual([25000n, 50001n]);
    expect(r.subtotalMinor).toBe(75001n);
    expect(r.taxMinor).toBe(13500n);
    expect(r.totalMinor).toBe(88501n);
  });

  it('BIL-14: a move-in on or before the first day of the period is the whole period (no change to the lines)', () => {
    const whole = occupiedDaysInPeriod('2026-10-20' as LocalDate, NOVEMBER);
    expect(whole).toBe(30);
    const r = previewAccount(base({ proRata: { occupiedDays: whole, daysInCycle: 30 } }));
    expect(r.lines.map((l) => l.amountMinor)).toEqual([50000n, 100001n]);
    expect(r.totalMinor).toBe(previewAccount(base()).totalMinor);
  });

  it('BIL-14: without pro-rata the lines are the plan lines, as before slice 9', () => {
    const r = previewAccount(base());
    expect(r.lines.map((l) => l.amountMinor)).toEqual([50000n, 100001n]);
  });

  it('BIL-14: a pro-rated line that rounds to zero is dropped with LINE_AMOUNT_ZERO and the rest of the account is billed', () => {
    const r = previewAccount(
      base({
        lines: [
          { kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 1n },
          { kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 50000n },
        ],
        proRata: { occupiedDays: 1, daysInCycle: 30 },
      }),
    );
    expect(r.state).toBe('ready');
    expect(r.lines.map((l) => l.amountMinor)).toEqual([1667n]);
    expect(r.warnings).toContain('LINE_AMOUNT_ZERO');
  });

  it('BIL-14: a pro-rata that leaves no billable line is ZERO_TOTAL, never a zero invoice', () => {
    const r = previewAccount(
      base({
        lines: [{ kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 1n }],
        proRata: { occupiedDays: 1, daysInCycle: 30 },
      }),
    );
    expect(r).toMatchObject({ state: 'exception', code: 'ZERO_TOTAL' });
  });
});

describe('PRK-09 parking billed separately: one line per allotted space, or a stable exception, never a silent drop', () => {
  it('PRK-09: included in the plan adds no line, whatever the allotments', () => {
    expect(
      parkingBilling({ separate: false, flagOn: true, spaceCount: 2, chargeHeadId: 'head-p', rateMinor: 40000n }),
    ).toEqual({
      kind: 'none',
    });
  });

  it('PRK-09: separate with no allotted space adds nothing', () => {
    expect(
      parkingBilling({ separate: true, flagOn: true, spaceCount: 0, chargeHeadId: 'head-p', rateMinor: 40000n }),
    ).toEqual({
      kind: 'none',
    });
  });

  it('OQ-76: separate while prk.billing is off is a PARKING_FLAG_OFF exception for an account with spaces', () => {
    expect(
      parkingBilling({ separate: true, flagOn: false, spaceCount: 1, chargeHeadId: 'head-p', rateMinor: 40000n }),
    ).toEqual({
      kind: 'exception',
      code: 'PARKING_FLAG_OFF',
    });
  });

  it('OQ-76: separate with the flag on but no charge head or rate is a PARKING_NOT_CONFIGURED exception', () => {
    expect(
      parkingBilling({ separate: true, flagOn: true, spaceCount: 1, chargeHeadId: null, rateMinor: 40000n }),
    ).toEqual({
      kind: 'exception',
      code: 'PARKING_NOT_CONFIGURED',
    });
    expect(
      parkingBilling({ separate: true, flagOn: true, spaceCount: 1, chargeHeadId: 'head-p', rateMinor: null }),
    ).toEqual({
      kind: 'exception',
      code: 'PARKING_NOT_CONFIGURED',
    });
  });

  it('PRK-09: separate with the flag on gives one line per space, each at the configured head and rate', () => {
    const r = parkingBilling({
      separate: true,
      flagOn: true,
      spaceCount: 2,
      chargeHeadId: 'head-p',
      rateMinor: 40000n,
    });
    expect(r).toEqual({
      kind: 'lines',
      lines: [
        { kind: 'fixed', chargeHeadId: 'head-p', amountMinor: 40000n },
        { kind: 'fixed', chargeHeadId: 'head-p', amountMinor: 40000n },
      ],
    });
  });

  it('PRK-09: the parking lines are priced, taxed and totalled with the plan lines of the flat', () => {
    const r = previewAccount(
      base({
        lines: [{ kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 50000n }],
        parking: parkingBilling({
          separate: true,
          flagOn: true,
          spaceCount: 2,
          chargeHeadId: 'head-p',
          rateMinor: 40000n,
        }),
      }),
    );
    expect(r.state).toBe('ready');
    expect(r.lines.map((l) => [l.chargeHeadId, l.amountMinor])).toEqual([
      ['head-1', 50000n],
      ['head-p', 40000n],
      ['head-p', 40000n],
    ]);
    expect(r.subtotalMinor).toBe(130000n);
    expect(r.totalMinor).toBe(153400n);
  });

  it('PRK-09: a parking exception is the account exception, with no line billed', () => {
    const r = previewAccount(base({ parking: { kind: 'exception', code: 'PARKING_FLAG_OFF' } }));
    expect(r).toMatchObject({ state: 'exception', code: 'PARKING_FLAG_OFF', lines: [], totalMinor: 0n });
  });

  it('BIL-14 with PRK-09: the parking lines are pro-rated with the plan lines (all recurring lines)', () => {
    const r = previewAccount(
      base({
        lines: [{ kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 30000n }],
        parking: parkingBilling({
          separate: true,
          flagOn: true,
          spaceCount: 1,
          chargeHeadId: 'head-p',
          rateMinor: 3000n,
        }),
        proRata: { occupiedDays: 15, daysInCycle: 30 },
      }),
    );
    expect(r.lines.map((l) => l.amountMinor)).toEqual([15000n, 1500n]);
  });
});
