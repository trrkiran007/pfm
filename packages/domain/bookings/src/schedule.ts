import { isUuid, type DomainError, type Result } from '@propsquare/shared-kernel';
import { Issues } from './errors';
import type { Weekday } from './time';

/** AMN-03: an opening window on one weekday, as minutes of the property-local day. */
export interface WeeklyWindow {
  readonly weekday: Weekday;
  readonly openMinute: number;
  readonly closeMinute: number;
}

export const MAX_WINDOWS_PER_DAY = 6;

/** Non-overlapping windows per weekday (the database repeats this with an exclusion constraint). */
export function validateWeeklyWindows(windows: readonly WeeklyWindow[]): Result<WeeklyWindow[], DomainError> {
  const issues = new Issues();
  windows.forEach((w, i) => {
    if (!Number.isInteger(w.weekday) || w.weekday < 1 || w.weekday > 7)
      issues.add(`windows[${i}].weekday`, 'must be 1 (Monday) to 7 (Sunday)');
    if (!Number.isInteger(w.openMinute) || w.openMinute < 0 || w.openMinute > 1439)
      issues.add(`windows[${i}].opens`, 'must be inside the day');
    if (!Number.isInteger(w.closeMinute) || w.closeMinute < 1 || w.closeMinute > 1440)
      issues.add(`windows[${i}].closes`, 'must be inside the day or 24:00');
    if (w.openMinute >= w.closeMinute) issues.add(`windows[${i}]`, 'must open before it closes');
  });
  if (!issues.failed) {
    for (let day = 1; day <= 7; day++) {
      const sameDay = windows.filter((w) => w.weekday === day).sort((a, b) => a.openMinute - b.openMinute);
      if (sameDay.length > MAX_WINDOWS_PER_DAY)
        issues.add('windows', `at most ${MAX_WINDOWS_PER_DAY} windows a weekday`);
      for (let i = 1; i < sameDay.length; i++) {
        if (sameDay[i]!.openMinute < sameDay[i - 1]!.closeMinute)
          issues.add('windows', 'windows of one weekday must not overlap');
      }
    }
  }
  return issues.result(
    [...windows].sort((a, b) => a.weekday - b.weekday || a.openMinute - b.openMinute).map((w) => ({ ...w })),
  );
}

/** AMN-03 blackout period. `closure` marks AMN-09 maintenance closures (created in I3 slice 4). */
export interface Blackout {
  readonly id: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly reason: string;
  readonly closure: boolean;
}

export function newBlackout(input: Blackout): Result<Blackout, DomainError> {
  const issues = new Issues();
  if (!isUuid(input.id)) issues.add('id', 'must be a UUID');
  if (!(input.startsAt.getTime() < input.endsAt.getTime())) issues.add('endsAt', 'must be after the start');
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 300) issues.add('reason', 'must be 1 to 300 characters');
  return issues.result({ ...input, reason });
}

/** Half-open overlap of a period with any blackout. */
export function overlapsAnyBlackout(
  startsAt: Date,
  endsAt: Date,
  blackouts: readonly Pick<Blackout, 'startsAt' | 'endsAt'>[],
): boolean {
  return blackouts.some((b) => startsAt.getTime() < b.endsAt.getTime() && b.startsAt.getTime() < endsAt.getTime());
}
