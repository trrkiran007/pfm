import {
  addDays,
  domainError,
  err,
  ok,
  parseLocalDate,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import { bypassesQuietHours, type QuietHoursBypass } from './categories';
import type { ChannelKind } from './channels';
import type { NotificationType } from './notice-catalogue';
import { localClockIn } from './reminders';

/**
 * I7 slice 8 (COM-09, BR-COM-05, OQ-325; P1 behind the flag `com.quiet_hours`): the quiet-hours window of a property and the hold
 * it puts on a message. Pure and deterministic: the instant, the window and the zone are passed in (Intl is pure computation).
 *
 * - The window is two local wall-clock times `HH:MM` of the property's timezone. The start is inclusive, the end exclusive; a
 *   start later than the end crosses midnight (22:00 to 07:00).
 * - A held message waits until the first instant after `now` at which the property's wall clock reads the end time. DST gap (the
 *   end time is skipped): the instant the clock jumps past it. DST overlap (the end time occurs twice): its next occurrence after
 *   `now` (ADR-0018 Addendum G).
 * - Only external channels are held: the in-app item is written at intake with no `not_before` (I7.md "Intake"; OQ-447).
 */

/** COM-09: one property's stored setting (`property_channel_setting.quiet_hours_*`). */
export interface QuietHoursSetting {
  readonly enabled: boolean;
  readonly start: string;
  readonly end: string;
}

/** OQ-325: 22:00 to 07:00 property time, off until a property sets it (the column defaults of migration 0143). */
export const DEFAULT_QUIET_HOURS: QuietHoursSetting = { enabled: false, start: '22:00', end: '07:00' };

/** The stored reason a queued message waits (`message.held_for`); a retry's backoff carries none. */
export const QUIET_HOURS_HELD_FOR = 'quiet_hours';

/** COM-09: the property's window in its timezone. */
export interface QuietWindow {
  readonly start: string;
  readonly end: string;
  readonly timeZone: string;
}

/** COM-09: the property's quiet-hours window ('HH:MM' local times) and the stored bypass list (OQ-325). */
export interface QuietHoursInput {
  readonly bypass: QuietHoursBypass;
  readonly window: QuietWindow | null;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** COM-09: `HH:MM` on the 24-hour clock (00:00 to 23:59) as minutes after local midnight; anything else is null. */
export function parseQuietTime(text: unknown): number | null {
  const m = typeof text === 'string' ? TIME_RE.exec(text) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field: `quietHours.${field}`, message }]);

/** COM-09: a setting as the API stores it; the first problem is reported. No minute grid or length bound (OQ-449). */
export function validateQuietHours(input: {
  readonly enabled: unknown;
  readonly start: unknown;
  readonly end: unknown;
}): Result<QuietHoursSetting, DomainError> {
  if (typeof input.enabled !== 'boolean') return err(invalid('enabled', 'must be true or false'));
  const start = parseQuietTime(input.start);
  if (start === null) return err(invalid('start', 'must be HH:MM on the 24-hour clock'));
  const end = parseQuietTime(input.end);
  if (end === null) return err(invalid('end', 'must be HH:MM on the 24-hour clock'));
  if (start === end) return err(invalid('end', 'must differ from the start'));
  return ok({ enabled: input.enabled, start: input.start as string, end: input.end as string });
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/**
 * R56 n3: a memo of one formatter per zone. It holds no time and no outcome, only the zone's formatter, so every answer is still
 * a pure function of the instant, the window and the zone (deterministic; nothing read from the clock or the environment).
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(zone, f);
  }
  return f;
}

/** The zone's offset at an instant (wall clock minus UTC), in milliseconds. */
function offsetMs(instantMs: number, zone: string): number {
  const ms = Math.floor(instantMs / 1000) * 1000;
  const parts = formatterFor(zone).formatToParts(new Date(ms));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - ms;
}

/**
 * The first instant after `afterMs` at which the wall clock of `zone` reads `minuteOfDay` on `date`; in a DST gap, the instant the
 * clock jumps past it. Null when every occurrence is at or before `afterMs`.
 */
function wallInstantAfter(date: string, minuteOfDay: number, zone: string, afterMs: number): number | null {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const localMs = Date.UTC(y, m - 1, d) + minuteOfDay * MINUTE_MS;
  const before = offsetMs(localMs - DAY_MS, zone);
  const after = offsetMs(localMs + DAY_MS, zone);
  const candidates = [...new Set([localMs - before, localMs - after])]
    .filter((c) => offsetMs(c, zone) === localMs - c)
    .sort((a, b) => a - b);
  if (candidates.length > 0) return candidates.find((c) => c > afterMs) ?? null;
  // DST gap: the wall time never occurs; the clock jumps past it at the transition, between the two readings of it.
  let lo = localMs - after;
  let hi = localMs - before;
  if (lo > hi) [lo, hi] = [hi, lo];
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (offsetMs(mid, zone) === after) hi = mid;
    else lo = mid;
  }
  return hi > afterMs ? hi : null;
}

/**
 * COM-09: when `now` falls inside the window (start inclusive, end exclusive, in the property's wall clock), the instant the window
 * ends; otherwise null. An invalid zone throws a RangeError (the application checks the zone first).
 *
 * R56 n3: the RangeError is kept rather than a Result. The zone is not user input here: every caller has already validated it
 * (`isValidTimeZone`, the 422 PROPERTY_TIMEZONE_INVALID of the settings PUT, OQ-453 at intake, fan-out and dispatch), so the
 * throw marks a defect in a caller, not a business outcome; a Result would put an unreachable branch in every caller.
 */
export function quietWindowEnd(now: Date, window: QuietWindow): Date | null {
  const start = parseQuietTime(window.start);
  const end = parseQuietTime(window.end);
  if (start === null || end === null || start === end) return null;
  formatterFor(window.timeZone);
  const local = localClockIn(now, window.timeZone);
  const today = parseLocalDate(local.date);
  let endDate: string;
  if (start < end) {
    if (local.minutes < start || local.minutes >= end) return null;
    endDate = today;
  } else if (local.minutes >= start) endDate = addDays(today, 1);
  else if (local.minutes < end) endDate = today;
  else return null;
  const at = wallInstantAfter(endDate, end, window.timeZone, now.getTime());
  return at === null ? null : new Date(at);
}

/**
 * COM-09 / BR-COM-05 (the policy's last step, and dispatch's send-time re-check): the instant one message on one channel is held
 * until, or null to send now. Nothing is held without input (the flag `com.quiet_hours` off, or the property's quiet hours off),
 * on in-app, or for a notice the stored bypass list names (OQ-325: payment confirmations and the OTP).
 */
export function quietHoursHoldFor(input: {
  readonly type: NotificationType | null;
  readonly templateKey: string;
  readonly channel: ChannelKind;
  readonly quietHours: QuietHoursInput | null;
  readonly now: Date;
}): Date | null {
  const q = input.quietHours;
  if (!q?.window || input.channel === 'in_app') return null;
  if (bypassesQuietHours(q.bypass, input.type, input.templateKey)) return null;
  return quietWindowEnd(input.now, q.window);
}
