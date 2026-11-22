import { describe, expect, it } from 'vitest';
import { newBlackout, overlapsAnyBlackout, validateWeeklyWindows } from './schedule';

const at = (iso: string) => new Date(iso);

describe('AMN-03 weekly opening hours', () => {
  it('AMN-03: several windows per weekday are accepted and returned in weekday order', () => {
    const r = validateWeeklyWindows([
      { weekday: 2, openMinute: 18 * 60, closeMinute: 22 * 60 },
      { weekday: 1, openMinute: 6 * 60, closeMinute: 9 * 60 },
      { weekday: 1, openMinute: 17 * 60, closeMinute: 21 * 60 },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.value.map((w) => [w.weekday, w.openMinute])).toEqual([
        [1, 6 * 60],
        [1, 17 * 60],
        [2, 18 * 60],
      ]);
  });

  it('AMN-03: overlapping windows on the same weekday are refused', () => {
    const r = validateWeeklyWindows([
      { weekday: 1, openMinute: 6 * 60, closeMinute: 10 * 60 },
      { weekday: 1, openMinute: 9 * 60, closeMinute: 12 * 60 },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it('AMN-03: windows that touch (close equals next open) do not overlap', () => {
    expect(
      validateWeeklyWindows([
        { weekday: 3, openMinute: 6 * 60, closeMinute: 9 * 60 },
        { weekday: 3, openMinute: 9 * 60, closeMinute: 12 * 60 },
      ]).ok,
    ).toBe(true);
  });

  it('AMN-03: a window must open before it closes, inside the day, on a real weekday', () => {
    expect(validateWeeklyWindows([{ weekday: 1, openMinute: 600, closeMinute: 600 }]).ok).toBe(false);
    expect(validateWeeklyWindows([{ weekday: 1, openMinute: -1, closeMinute: 600 }]).ok).toBe(false);
    expect(validateWeeklyWindows([{ weekday: 1, openMinute: 0, closeMinute: 1441 }]).ok).toBe(false);
    expect(validateWeeklyWindows([{ weekday: 8 as never, openMinute: 0, closeMinute: 60 }]).ok).toBe(false);
  });

  it('AMN-03: a schedule may be empty (the amenity is closed all week)', () => {
    expect(validateWeeklyWindows([])).toEqual({ ok: true, value: [] });
  });

  it('AMN-03: at most six windows per weekday', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      weekday: 4 as const,
      openMinute: i * 60,
      closeMinute: i * 60 + 30,
    }));
    expect(validateWeeklyWindows(many).ok).toBe(false);
  });
});

describe('AMN-03 blackout periods', () => {
  it('AMN-03: a blackout has a start before its end and a reason', () => {
    const ok = newBlackout({
      id: '0193a1c2-7b4e-7c1d-9f00-000000000001',
      startsAt: at('2026-12-10T04:00:00Z'),
      endsAt: at('2026-12-10T06:00:00Z'),
      reason: 'Pump servicing',
      closure: false,
    });
    expect(ok.ok).toBe(true);
    expect(
      newBlackout({
        id: '0193a1c2-7b4e-7c1d-9f00-000000000001',
        startsAt: at('2026-12-10T06:00:00Z'),
        endsAt: at('2026-12-10T04:00:00Z'),
        reason: 'x',
        closure: false,
      }).ok,
    ).toBe(false);
    expect(
      newBlackout({
        id: '0193a1c2-7b4e-7c1d-9f00-000000000001',
        startsAt: at('2026-12-10T04:00:00Z'),
        endsAt: at('2026-12-10T06:00:00Z'),
        reason: '   ',
        closure: false,
      }).ok,
    ).toBe(false);
  });

  it('AMN-03: a slot is blocked when it overlaps a blackout (half-open periods)', () => {
    const blackouts = [
      {
        id: '0193a1c2-7b4e-7c1d-9f00-000000000001',
        startsAt: at('2026-12-10T04:00:00Z'),
        endsAt: at('2026-12-10T06:00:00Z'),
        reason: 'Maintenance',
        closure: false,
      },
    ];
    expect(overlapsAnyBlackout(at('2026-12-10T05:30:00Z'), at('2026-12-10T06:30:00Z'), blackouts)).toBe(true);
    expect(overlapsAnyBlackout(at('2026-12-10T06:00:00Z'), at('2026-12-10T07:00:00Z'), blackouts)).toBe(false);
    expect(overlapsAnyBlackout(at('2026-12-10T03:00:00Z'), at('2026-12-10T04:00:00Z'), blackouts)).toBe(false);
  });
});
