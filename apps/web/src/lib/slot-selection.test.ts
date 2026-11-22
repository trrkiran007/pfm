import { describe, expect, it } from 'vitest';
import { toggleConsecutive, type SelectableSlot } from './slot-selection';

const slot = (n: number, free = true): SelectableSlot => ({ startsAt: `2026-12-07T0${n}:00:00Z`, free });
const day: SelectableSlot[] = [slot(1), slot(2), slot(3), slot(4, false), slot(5), slot(6)];
const at = (n: number) => `2026-12-07T0${n}:00:00Z`;

describe('BKG-01 consecutive slot selection', () => {
  it('BKG-01: the first click selects that slot', () => {
    expect(toggleConsecutive(day, [], at(2))).toEqual([at(2)]);
  });

  it('BKG-01: a slot next to the selection extends it, on either side, and the run stays in time order', () => {
    expect(toggleConsecutive(day, [at(2)], at(3))).toEqual([at(2), at(3)]);
    expect(toggleConsecutive(day, [at(2), at(3)], at(1))).toEqual([at(1), at(2), at(3)]);
  });

  it('BKG-01: a slot that is not next to the run starts a new run instead of making a gap', () => {
    expect(toggleConsecutive(day, [at(1), at(2)], at(6))).toEqual([at(6)]);
  });

  it('BKG-01: a taken slot cannot be selected; the selection is unchanged', () => {
    expect(toggleConsecutive(day, [at(3)], at(4))).toEqual([at(3)]);
  });

  it('BKG-01: clicking a selected slot releases it and the slots after it, so the run stays consecutive', () => {
    expect(toggleConsecutive(day, [at(1), at(2), at(3)], at(2))).toEqual([at(1)]);
    expect(toggleConsecutive(day, [at(1), at(2), at(3)], at(1))).toEqual([]);
  });

  it('BKG-01: a slot the day does not list is ignored', () => {
    expect(toggleConsecutive(day, [at(2)], '2030-01-01T00:00:00Z')).toEqual([at(2)]);
  });
});
