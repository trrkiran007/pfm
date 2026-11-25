import { describe, expect, it } from 'vitest';
import { buildBulkAdHocBody, type BulkLineRow } from './bulk';

const UNIT_A = '0196f4f0-0000-7aaa-8bbb-00000000000a';
const UNIT_B = '0196f4f0-0000-7aaa-8bbb-00000000000b';
const HEAD = '0196f4f0-0000-7aaa-8bbb-0000000000c1';
const HEAD_2 = '0196f4f0-0000-7aaa-8bbb-0000000000c2';

const line = (over: Partial<BulkLineRow> = {}): BulkLineRow => ({
  chargeHeadId: HEAD,
  amount: '500',
  description: '  Lift repair levy  ',
  ...over,
});

describe('BIL-08 bulk ad-hoc body', () => {
  it('BIL-08: targets and lines become the ad_hoc preview body with integer paise and a trimmed description', () => {
    const built = buildBulkAdHocBody(
      'unit',
      [UNIT_A, UNIT_B],
      [line(), line({ chargeHeadId: HEAD_2, amount: '12.5' })],
    );
    expect(built).toEqual({
      ok: true,
      body: {
        kind: 'ad_hoc',
        targets: [
          { kind: 'unit', id: UNIT_A },
          { kind: 'unit', id: UNIT_B },
        ],
        lines: [
          { chargeHeadId: HEAD, amountMinor: 50000, description: 'Lift repair levy' },
          { chargeHeadId: HEAD_2, amountMinor: 1250, description: 'Lift repair levy' },
        ],
      },
    });
  });

  it('BIL-08: a blank description is left out, not sent as an empty string', () => {
    const built = buildBulkAdHocBody('member', [UNIT_A], [line({ description: '   ' })]);
    expect(built.ok && built.body.lines[0]).toEqual({ chargeHeadId: HEAD, amountMinor: 50000 });
    expect(built.ok && built.body.targets[0]).toEqual({ kind: 'member', id: UNIT_A });
  });

  it('BIL-08: no target is refused before anything is sent', () => {
    expect(buildBulkAdHocBody('unit', [], [line()])).toEqual({ ok: false, messageKey: 'billing.bulk.targetsRequired' });
  });

  it('BIL-08: a target named twice is refused (a target appears once)', () => {
    expect(buildBulkAdHocBody('unit', [UNIT_A, UNIT_A], [line()])).toEqual({
      ok: false,
      messageKey: 'billing.bulk.duplicateTarget',
    });
  });

  it('BIL-08: more than 5000 targets is refused, the server limit', () => {
    const many = Array.from({ length: 5001 }, (_, i) => `0196f4f0-0000-7aaa-8bbb-${String(i).padStart(12, '0')}`);
    expect(buildBulkAdHocBody('unit', many, [line()])).toEqual({
      ok: false,
      messageKey: 'billing.bulk.tooManyTargets',
    });
  });

  it('BIL-08: a line needs a charge head and a positive amount; the first bad line is named by its message only', () => {
    expect(buildBulkAdHocBody('unit', [UNIT_A], [line({ chargeHeadId: '' })])).toEqual({
      ok: false,
      messageKey: 'billing.form.chargeHeadRequired',
    });
    expect(buildBulkAdHocBody('unit', [UNIT_A], [line({ amount: '0' })])).toEqual({
      ok: false,
      messageKey: 'billing.form.invalidAmount',
    });
  });

  it('BIL-08: a charge head appears once across the lines', () => {
    expect(buildBulkAdHocBody('unit', [UNIT_A], [line(), line()])).toEqual({
      ok: false,
      messageKey: 'billing.bulk.duplicateHead',
    });
  });

  it('BIL-08: at least one line is required', () => {
    expect(buildBulkAdHocBody('unit', [UNIT_A], [])).toEqual({ ok: false, messageKey: 'billing.form.linesRequired' });
  });
});
