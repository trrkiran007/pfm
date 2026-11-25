import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { firstPrefixClash, liveInYear, prefixesTaken, type PrefixHolder } from './prefix-claims';

const d = parseLocalDate;
const holder = (id: string, over: Partial<PrefixHolder> = {}): PrefixHolder => ({
  entityId: id,
  propertyId: `property-${id}`,
  effectiveFrom: d('2026-04-01'),
  effectiveTo: null,
  financialYearStartMonth: 4,
  today: d('2027-04-05'),
  series: [],
  ...over,
});
const invoice = (financialYear: number, prefix: string) => ({ series: 'invoice' as const, financialYear, prefix });
const opening = (financialYear: number, prefix: string) => ({ series: 'opening' as const, financialYear, prefix });
/** An entity being created on 5 April 2027: it claims a prefix of 2027 and of every later year. */
const created = (over: Partial<PrefixHolder> = {}) =>
  holder('new', { effectiveFrom: d('2027-04-05'), series: [invoice(2027, ''), opening(2027, '')], ...over });

describe('OQ-69 / OQ-84 when an entity is live in a financial year', () => {
  const period = (from: string, to: string | null) => ({ effectiveFrom: d(from), effectiveTo: to ? d(to) : null });
  it('OQ-84: April start: an end on 1 April (exclusive) leaves the new year; one on 2 April is live in it', () => {
    expect(liveInYear(period('2026-04-01', '2027-04-01'), 2027, 4)).toBe(false);
    expect(liveInYear(period('2026-04-01', '2027-04-02'), 2027, 4)).toBe(true);
  });
  it('OQ-84: a start on the last day of the year is live in it, a start on the next day is not', () => {
    expect(liveInYear(period('2027-03-31', null), 2026, 4)).toBe(true);
    expect(liveInYear(period('2027-04-01', null), 2026, 4)).toBe(false);
  });
  it('OQ-84: a January start is one calendar year', () => {
    expect(liveInYear(period('2027-12-31', null), 2027, 1)).toBe(true);
    expect(liveInYear(period('2028-01-01', null), 2027, 1)).toBe(false);
  });
});

describe('OQ-83 / OQ-84 a prefix that will be carried into a year is taken in it', () => {
  it('OQ-83: the latest prefixes of an entity live in the year are taken', () => {
    const a = holder('a', { series: [invoice(2026, 'INV'), opening(2026, 'OPN')] });
    expect(prefixesTaken(created(), [a])).toEqual(new Set(['INV', 'OPN']));
  });
  it('OQ-84: only the latest series is carried: a prefix left behind is free', () => {
    const a = holder('a', { series: [invoice(2026, 'INV'), invoice(2027, 'NXT')] });
    expect(prefixesTaken(created(), [a])).toEqual(new Set(['NXT']));
  });
  it('OQ-84: a prefix that another holds in a later year is taken, because the new one is carried there', () => {
    const a = holder('a', { series: [invoice(2027, 'INV'), invoice(2028, 'NXT')] });
    expect(prefixesTaken(created(), [a])).toEqual(new Set(['INV', 'NXT']));
  });
  it('OQ-67: an entity that ended before the year carries nothing into it', () => {
    const a = holder('a', { effectiveTo: d('2027-03-01'), series: [invoice(2026, 'INV')] });
    expect(prefixesTaken(created(), [a])).toEqual(new Set());
  });
  it('OQ-67: an end still to come can be cancelled, so to another property it still carries', () => {
    const a = holder('a', { effectiveTo: d('2027-04-01'), today: d('2027-03-31'), series: [invoice(2026, 'INV')] });
    expect(prefixesTaken(created({ today: d('2027-03-31') }), [a])).toEqual(new Set(['INV']));
  });
  it('OQ-67: to its own successor the end is real, because cancelling retires the successor', () => {
    const a = holder('a', { effectiveTo: d('2027-04-01'), today: d('2027-03-31'), series: [invoice(2026, 'INV')] });
    const next = created({ propertyId: 'property-a', today: d('2027-03-31'), effectiveFrom: d('2027-04-01') });
    expect(prefixesTaken(next, [a])).toEqual(new Set());
  });
  it('OQ-84: nothing is carried into a year that can no longer be opened', () => {
    const a = holder('a', { effectiveFrom: d('2024-04-01'), series: [invoice(2024, 'OLD'), invoice(2027, 'NOW')] });
    const self = holder('b', { effectiveFrom: d('2024-04-01'), series: [invoice(2025, 'NOW'), invoice(2027, 'B27')] });
    expect(firstPrefixClash(self, [a])).toBeNull();
  });
  it('OQ-68: the years of an entity are those of its own start month', () => {
    const a = holder('a', {
      financialYearStartMonth: 1,
      // Live in January-start 2027; an April-start 2027 begins after this end.
      effectiveTo: d('2027-02-01'),
      today: d('2027-04-05'),
      series: [invoice(2026, 'INV')],
    });
    expect(prefixesTaken(created(), [a])).toEqual(new Set(['INV']));
  });
});

describe('OQ-69 a change of prefix or registration is checked against every year it claims', () => {
  const a = holder('a', { series: [invoice(2026, 'INV'), invoice(2027, 'NXT')], today: d('2027-03-20') });
  it('OQ-69: a prefix carried into the year where another holds it clashes', () => {
    const b = holder('b', { series: [invoice(2026, 'NXT')], today: d('2027-03-20') });
    expect(firstPrefixClash(b, [a])).toBe('NXT');
    expect(firstPrefixClash(a, [b])).toBe('NXT');
  });
  it('OQ-69: the two kinds of one entity clash in a year into which one is carried', () => {
    const own = holder('c', { series: [invoice(2026, 'INV'), opening(2026, 'OPN'), opening(2027, 'INV')] });
    expect(firstPrefixClash({ ...own, today: d('2027-03-20') }, [])).toBe('INV');
  });
  it('OQ-69: only the named prefixes are judged when the caller names them', () => {
    const b = holder('b', { series: [invoice(2026, 'NXT')], today: d('2027-03-20') });
    expect(firstPrefixClash(b, [a], new Set(['OTHER']))).toBeNull();
  });
});
