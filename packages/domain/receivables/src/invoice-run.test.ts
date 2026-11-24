import { describe, expect, it } from 'vitest';
import {
  INVOICE_RUN_STATES,
  RUN_ITEM_STATES,
  runItemMachine,
  invoiceRunMachine,
  previewAccount,
  unitBillingRule,
  danglingAssignments,
  runSnapshotText,
  batchesOf,
  DEFAULT_RUN_BATCH_SIZE,
  type InvoiceRunState,
  type RunItemState,
  type PreviewAccountInput,
  type RunItemSnapshot,
} from './invoice-run';
import { DEFAULT_BILLING_SETTINGS } from './billing-settings';

const UNIT_A = { kind: 'unit' as const, unit: { unitTypeId: 'type-1', areaX100: 100000n, areaUom: 'sqft' as const } };
const HEADS = new Map([
  ['head-1', { chargeHeadId: 'head-1', taxRateBp: 1800n, hsnSac: '9963', ledgerCode: 'L1', allocationPriority: 1 }],
  ['head-0', { chargeHeadId: 'head-0', taxRateBp: 0n, hsnSac: null, ledgerCode: 'L0', allocationPriority: 2 }],
]);

const base = (over: Partial<PreviewAccountInput> = {}): PreviewAccountInput => ({
  subject: UNIT_A,
  resolution: { ok: true, feePlanId: 'plan-1', feePlanVersion: 1 },
  planCycle: 'monthly',
  propertyCycle: 'monthly',
  lines: [{ kind: 'fixed', chargeHeadId: 'head-1', amountMinor: 100000n }],
  heads: HEADS,
  alreadyInvoiced: false,
  roundOffEnabled: false,
  vacant: false,
  skipVacantUnits: false,
  ...over,
});

const RUN_LEGAL: [InvoiceRunState, InvoiceRunState][] = [
  ['previewed', 'posting'],
  ['previewed', 'discarded'],
  ['awaiting_approval', 'posting'],
  ['awaiting_approval', 'discarded'],
  ['posting', 'posted'],
  ['posting', 'failed'],
  ['failed', 'posting'],
];
const ALL_RUN_PAIRS = INVOICE_RUN_STATES.flatMap((f) => INVOICE_RUN_STATES.map((t) => [f, t] as const));
const RUN_ILLEGAL = ALL_RUN_PAIRS.filter(([f, t]) => !RUN_LEGAL.some(([lf, lt]) => lf === f && lt === t));

describe('BIL-05 invoice run state machine: each legal transition', () => {
  it.each(RUN_LEGAL)('BIL-05: run %s -> %s is legal', (from, to) => {
    expect(invoiceRunMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });
});

describe('BIL-05 invoice run state machine: each illegal transition is INVALID_STATE', () => {
  it.each(RUN_ILLEGAL)('BIL-05: run %s -> %s is refused with INVALID_STATE', (from, to) => {
    const r = invoiceRunMachine.transition(from, to);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BIL-05: posted and discarded are terminal', () => {
    expect(invoiceRunMachine.isTerminal('posted')).toBe(true);
    expect(invoiceRunMachine.isTerminal('discarded')).toBe(true);
  });
});

const ITEM_LEGAL: [RunItemState, RunItemState][] = [
  ['ready', 'posted'],
  ['ready', 'skipped'],
  // A3 (D1): the poster marks a ready item an exception when one item is refused deterministically; the run continues.
  ['ready', 'exception'],
];
const ITEM_ILLEGAL = RUN_ITEM_STATES.flatMap((f) => RUN_ITEM_STATES.map((t) => [f, t] as const)).filter(
  ([f, t]) => !ITEM_LEGAL.some(([lf, lt]) => lf === f && lt === t),
);

describe('BR-BIL-01 run item state machine', () => {
  it.each(ITEM_LEGAL)('BR-BIL-01: item %s -> %s is legal', (from, to) => {
    expect(runItemMachine.transition(from, to)).toEqual({ ok: true, value: to });
  });
  it.each(ITEM_ILLEGAL)('BR-BIL-01: item %s -> %s is refused', (from, to) => {
    const r = runItemMachine.transition(from, to);
    expect(r.ok).toBe(false);
  });
});

describe('BIL-05 preview of one account (pure)', () => {
  it('BIL-05: a unit with a plan is ready with its tax and total', () => {
    const r = previewAccount(base());
    expect(r.state).toBe('ready');
    expect(r.totalMinor).toBe(118000n);
    expect(r.taxMinor).toBe(18000n);
    expect(r.lines[0]).toMatchObject({ chargeHeadId: 'head-1', amountMinor: 100000n, taxMinor: 18000n });
  });

  it('BIL-05 sample: a unit without a plan is the exception NO_FEE_PLAN', () => {
    const r = previewAccount(base({ resolution: { ok: false, code: 'NO_FEE_PLAN' } }));
    expect(r.state).toBe('exception');
    expect(r.code).toBe('NO_FEE_PLAN');
  });

  it('BR-BIL-02: a plan whose cycle is not the property cycle is the exception PLAN_CYCLE_MISMATCH (OQ-63)', () => {
    const r = previewAccount(base({ planCycle: 'yearly' }));
    expect(r.state).toBe('exception');
    expect(r.code).toBe('PLAN_CYCLE_MISMATCH');
  });

  it('BR-BIL-02: a per-area line on a unit with no area is NO_AREA', () => {
    const r = previewAccount(
      base({
        subject: { kind: 'unit', unit: { unitTypeId: 'type-1', areaX100: null, areaUom: null } },
        lines: [{ kind: 'per_area', chargeHeadId: 'head-1', ratePerUnitMinor: 500n, rateUom: 'sqft' }],
      }),
    );
    expect(r.code).toBe('NO_AREA');
  });

  it('BR-BIL-02: a per-area line in another unit of measure is UNIT_OF_MEASURE_MISMATCH', () => {
    const r = previewAccount(
      base({ lines: [{ kind: 'per_area', chargeHeadId: 'head-1', ratePerUnitMinor: 500n, rateUom: 'sqm' }] }),
    );
    expect(r.code).toBe('UNIT_OF_MEASURE_MISMATCH');
  });

  it('BR-BIL-02: a unit with no applicable line is NO_APPLICABLE_LINE (M2)', () => {
    const r = previewAccount(
      base({
        lines: [{ kind: 'per_unit_type', chargeHeadId: 'head-1', unitTypeId: 'other-type', amountMinor: 5000n }],
      }),
    );
    expect(r.code).toBe('NO_APPLICABLE_LINE');
  });

  it('BR-BIL-02: a member priced by a per-area line is LINE_NEEDS_UNIT (m5)', () => {
    const r = previewAccount(
      base({
        subject: { kind: 'member', memberId: 'member-1' },
        lines: [{ kind: 'per_area', chargeHeadId: 'head-1', ratePerUnitMinor: 500n, rateUom: 'sqft' }],
      }),
    );
    expect(r.code).toBe('LINE_NEEDS_UNIT');
  });

  it('OQ-72: a total of zero is the exception ZERO_TOTAL, never a zero invoice', () => {
    const r = previewAccount(base({ lines: [{ kind: 'fixed', chargeHeadId: 'head-0', amountMinor: 0n }] }));
    expect(r.state).toBe('exception');
    expect(r.code).toBe('ZERO_TOTAL');
  });

  it('BIL-05 / 0034: a charge head without a ledger code is the exception LEDGER_CODE_MISSING (the line snapshot needs it)', () => {
    const noCode = new Map([
      ['head-1', { chargeHeadId: 'head-1', taxRateBp: 1800n, hsnSac: '9963', ledgerCode: null, allocationPriority: 1 }],
    ]);
    const r = previewAccount(base({ heads: noCode }));
    expect(r.state).toBe('exception');
    expect(r.code).toBe('LEDGER_CODE_MISSING');
  });

  it('BR-MNY-01: an amount above 2^53-1 paise is the exception AMOUNT_OUT_OF_RANGE', () => {
    const r = previewAccount(
      base({ lines: [{ kind: 'fixed', chargeHeadId: 'head-0', amountMinor: 9007199254740993n }] }),
    );
    expect(r.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('BR-BIL-01: an account already invoiced for this plan and period is skipped with ALREADY_INVOICED', () => {
    const r = previewAccount(base({ alreadyInvoiced: true }));
    expect(r.state).toBe('skipped');
    expect(r.code).toBe('ALREADY_INVOICED');
    expect(r.lines).toEqual([]);
  });

  it('BR-BIL-04: a vacant unit is a warning, and is skipped when the skip-vacant setting is on', () => {
    expect(previewAccount(base({ vacant: true })).warnings).toContain('VACANT_UNIT');
    const skipped = previewAccount(base({ vacant: true, skipVacantUnits: true }));
    expect(skipped.state).toBe('skipped');
    expect(skipped.code).toBe('VACANT_SKIPPED');
  });

  it('BR-BIL-04 (C5): a vacant unit skipped by the setting is skipped before its plan is looked up, even with no plan', () => {
    const r = previewAccount(
      base({ resolution: { ok: false, code: 'NO_FEE_PLAN' }, vacant: true, skipVacantUnits: true }),
    );
    expect(r.state).toBe('skipped');
    expect(r.code).toBe('VACANT_SKIPPED');
  });

  it('BR-MNY-02: round-off on a run is its own untaxed line when enabled', () => {
    const r = previewAccount(
      base({ roundOffEnabled: true, lines: [{ kind: 'fixed', chargeHeadId: 'head-0', amountMinor: 1040n }] }),
    );
    expect(r.state).toBe('ready');
    expect(r.roundOffMinor).toBe(-40n);
    expect(r.totalMinor).toBe(1000n);
  });

  it('NFR-02: the batch size default is the OQ-81 value of 100', () => {
    expect(DEFAULT_RUN_BATCH_SIZE).toBe(100);
    expect(DEFAULT_BILLING_SETTINGS.batchSize).toBe(DEFAULT_RUN_BATCH_SIZE);
  });
});

describe('BR-BIL-04 unit billing rule (pure)', () => {
  it('BR-BIL-04: a blocked unit is never invoiced', () => {
    expect(unitBillingRule({ status: 'blocked', isParkingSpace: false }, false)).toBe('blocked');
  });
  it('BR-PRK-08: a parking space is never invoiced on its own', () => {
    expect(unitBillingRule({ status: 'occupied', isParkingSpace: true }, false)).toBe('parking');
  });
  it('BR-BIL-04: a vacant unit is billable unless the skip-vacant setting is on', () => {
    expect(unitBillingRule({ status: 'vacant', isParkingSpace: false }, false)).toBe('billable');
    expect(unitBillingRule({ status: 'vacant', isParkingSpace: false }, true)).toBe('vacant_skipped');
  });
});

describe('m11 dangling assignments (pure)', () => {
  it('m11: an assignment naming a target the property no longer holds is reported, never dropped', () => {
    const dangling = danglingAssignments(
      [
        { id: 'a1', feePlanId: 'p1', targetType: 'unit', targetId: 'gone' },
        { id: 'a2', feePlanId: 'p1', targetType: 'unit', targetId: 'here' },
      ],
      {
        unit: new Set(['here']),
        structure_node: new Set(),
        unit_type: new Set(),
        member: new Set(),
        property_members: new Set(),
      },
    );
    expect(dangling.map((d) => d.assignmentId)).toEqual(['a1']);
  });
});

describe('BIL-05 snapshot content (pure)', () => {
  const item = (over: Partial<RunItemSnapshot> = {}): RunItemSnapshot => ({
    subjectKey: 'unit:u1',
    occupantMemberId: null,
    parkingSpaceIds: [],
    feePlanId: 'plan-1',
    feePlanVersion: 1,
    headValues: [{ chargeHeadId: 'head-1', taxRateBp: 1800n, hsnSac: '9963', ledgerCode: 'L1', allocationPriority: 1 }],
    lines: [{ chargeHeadId: 'head-1', kind: 'charge', amountMinor: 100000n, taxRateBp: 1800n, taxMinor: 18000n }],
    totalMinor: 118000n,
    ...over,
  });

  it('A6: a change of the primary occupant or of a parking allotment alters the snapshot', () => {
    expect(runSnapshotText([item({ occupantMemberId: 'member-1' })])).not.toBe(
      runSnapshotText([item({ occupantMemberId: 'member-2' })]),
    );
    expect(runSnapshotText([item()])).not.toBe(runSnapshotText([item({ parkingSpaceIds: ['space-1'] })]));
  });

  it('BIL-05: the snapshot text does not depend on the order of the items', () => {
    const a = item({ subjectKey: 'unit:a' });
    const b = item({ subjectKey: 'unit:b' });
    expect(runSnapshotText([a, b])).toBe(runSnapshotText([b, a]));
  });

  it('BIL-05: a change of the plan version alters the snapshot', () => {
    expect(runSnapshotText([item()])).not.toBe(runSnapshotText([item({ feePlanVersion: 2 })]));
  });

  it('BIL-05: a change of a charge head tax rate alters the snapshot', () => {
    const changed = item({
      headValues: [
        { chargeHeadId: 'head-1', taxRateBp: 1200n, hsnSac: '9963', ledgerCode: 'L1', allocationPriority: 1 },
      ],
    });
    expect(runSnapshotText([item()])).not.toBe(runSnapshotText([changed]));
  });

  it('BIL-05: the snapshot text carries no line ids', () => {
    expect(runSnapshotText([item()])).not.toMatch(/"id"/);
  });
});

describe('NFR-02 batches (pure)', () => {
  it('NFR-02: 250 items in batches of 100 give 100, 100 and 50', () => {
    const items = Array.from({ length: 250 }, (_, i) => i);
    expect(batchesOf(items, 100).map((b) => b.length)).toEqual([100, 100, 50]);
  });
  it('OQ-81: a batch size outside 1 to 1000 is refused', () => {
    expect(() => batchesOf([1], 0)).toThrow();
    expect(() => batchesOf([1], 1001)).toThrow();
  });
});
