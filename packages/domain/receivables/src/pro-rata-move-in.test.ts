import { describe, expect, it } from 'vitest';
import type { LocalDate } from '@propsquare/shared-kernel';
import { memberMoveInOf, unitMoveInOf, type OccupancySpan, type Period } from './pro-rata';

/** BIL-14 / OQ-75 (pure): a move-in is a genuine start inside the period; no occupancy covering the period start, no future start. */
const d = (s: string) => s as LocalDate;
const NOVEMBER: Period = { start: d('2026-11-01'), end: d('2026-11-30') };
const TODAY = d('2026-11-25');
const span = (over: Partial<OccupancySpan>): OccupancySpan => ({
  unitId: 'flat-a',
  memberId: 'member-1',
  isPrimary: true,
  startDate: d('2026-06-01'),
  endDate: null,
  ...over,
});

describe('BIL-14 OQ-75 a member is pro-rated only for a genuine move-in', () => {
  it('BIL-14 (OQ-75): the first move-in of a member inside the period is pro-rated from its start', () => {
    const spans = [span({ unitId: 'flat-a', startDate: d('2026-11-16'), isPrimary: false })];
    expect(memberMoveInOf(spans, 'member-1', NOVEMBER, TODAY)).toBe('2026-11-16');
  });

  it('BIL-14 (OQ-75): a member already active at the period start with a second flat starting in the period is not pro-rated', () => {
    const spans = [
      span({ unitId: 'flat-a', startDate: d('2026-03-01'), isPrimary: false }),
      span({ unitId: 'flat-b', startDate: d('2026-11-16'), isPrimary: false }),
    ];
    expect(memberMoveInOf(spans, 'member-1', NOVEMBER, TODAY)).toBeUndefined();
  });

  it('BIL-14 (OQ-75): a member transferred mid-period (the first flat covers the period start) is not pro-rated', () => {
    const spans = [
      span({ unitId: 'flat-a', startDate: d('2026-03-01'), endDate: d('2026-11-16'), isPrimary: false }),
      span({ unitId: 'flat-b', startDate: d('2026-11-16'), isPrimary: false }),
    ];
    expect(memberMoveInOf(spans, 'member-1', NOVEMBER, TODAY)).toBeUndefined();
  });

  it('BIL-14 (OQ-75): an occupancy that ends before the period start does not cover it, so the next start in the period is a move-in', () => {
    const spans = [
      span({ unitId: 'flat-a', startDate: d('2026-03-01'), endDate: d('2026-10-31'), isPrimary: false }),
      span({ unitId: 'flat-b', startDate: d('2026-11-16'), isPrimary: false }),
    ];
    expect(memberMoveInOf(spans, 'member-1', NOVEMBER, TODAY)).toBe('2026-11-16');
  });
});

describe('BIL-14 OQ-75 a unit with skip vacant on is pro-rated only when it was vacant at the period start', () => {
  it('BIL-14 (OQ-75): a unit vacant at the period start whose primary occupant starts in the period is pro-rated from that start', () => {
    const spans = [span({ startDate: d('2026-11-16') })];
    expect(unitMoveInOf(spans, 'flat-a', NOVEMBER, TODAY)).toBe('2026-11-16');
  });

  it('BIL-14 (OQ-75): a unit with a primary occupant covering the period start whose primary changes mid-period is billed in full', () => {
    const spans = [
      span({ memberId: 'member-1', startDate: d('2026-03-01'), endDate: d('2026-11-16') }),
      span({ memberId: 'member-2', startDate: d('2026-11-16') }),
    ];
    expect(unitMoveInOf(spans, 'flat-a', NOVEMBER, TODAY)).toBeUndefined();
  });

  it('BIL-14 (OQ-75): a primary occupancy starting after the run day (a future-dated start on invoice day) is not a move-in yet', () => {
    const spans = [span({ startDate: d('2026-11-28') })];
    expect(unitMoveInOf(spans, 'flat-a', NOVEMBER, TODAY)).toBeUndefined();
  });

  it('BIL-14 (OQ-75): a non-primary occupancy does not pro-rate the unit', () => {
    const spans = [span({ startDate: d('2026-11-16'), isPrimary: false })];
    expect(unitMoveInOf(spans, 'flat-a', NOVEMBER, TODAY)).toBeUndefined();
  });

  it('BIL-14 (OQ-75): a future-dated member move-in is not pro-rated on invoice day either', () => {
    const spans = [span({ unitId: 'flat-a', startDate: d('2026-11-28'), isPrimary: false })];
    expect(memberMoveInOf(spans, 'member-1', NOVEMBER, TODAY)).toBeUndefined();
  });
});
