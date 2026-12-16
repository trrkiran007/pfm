import {
  addDays,
  domainError,
  err,
  isUuid,
  ok,
  parseLocalDate,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import { MvpChannels, type ChannelKind } from './channels';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03, OQ-323, OQ-337; I7.md "Dues reminders"): the pure rules of the dues reminders. The
 * schedule itself is a stored setting (CLAUDE.md 1.12): the BRD default (-3, 0, 3, 7, 15 days at 10:00 property time, every MVP
 * channel) is the platform default `notification_rule` row of migration 0135, and a property may store its own. Nothing here holds
 * that default. Pure and deterministic: the instant and the timezone are passed in.
 */

/** The kind of the one rule MVP stores (`notification_rule.kind`). */
export const DUES_REMINDER_RULE_KIND = 'dues_reminder';

/** COM-03 bounds of an offset in days relative to the due date (negative: before it). */
export const REMINDER_OFFSET_MIN = -30;
export const REMINDER_OFFSET_MAX = 90;
/** COM-03: at most this many offsets in one schedule. */
export const REMINDER_OFFSETS_MAX = 10;

export interface DuesReminderRuleValue {
  /** Ascending, unique whole days. */
  readonly offsetsDays: readonly number[];
  /** Minutes after local midnight (0..1439). */
  readonly sendTimeMinutes: number;
  /** In the canonical channel order. */
  readonly channels: readonly ChannelKind[];
  readonly enabled: boolean;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/** COM-03: whole days, unique, between the bounds, one to REMINDER_OFFSETS_MAX of them; returned ascending. */
export function validateReminderOffsets(values: unknown): Result<number[], DomainError> {
  if (!Array.isArray(values) || values.length === 0 || values.length > REMINDER_OFFSETS_MAX)
    return err(invalid('offsetsDays', `between 1 and ${REMINDER_OFFSETS_MAX} offsets are required`));
  for (const v of values)
    if (typeof v !== 'number' || !Number.isInteger(v) || v < REMINDER_OFFSET_MIN || v > REMINDER_OFFSET_MAX)
      return err(
        invalid(
          'offsetsDays',
          `each offset is a whole number of days from ${REMINDER_OFFSET_MIN} to ${REMINDER_OFFSET_MAX}`,
        ),
      );
  if (new Set(values).size !== values.length) return err(invalid('offsetsDays', 'offsets must be unique'));
  return ok([...(values as number[])].sort((a, b) => a - b));
}

const SEND_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * R40 / OQ-405: the tenant job ticks every 5 minutes on slots aligned to the epoch, so a property's ticks fall on whole 5-minute
 * marks of its local clock (every IANA offset in use is a multiple of 15 minutes). A send time off that grid could never be reached.
 */
export const REMINDER_SEND_TIME_STEP_MINUTES = 5;

/** COM-03 / R40: the local send time `HH:mm` (24-hour clock, on the 5-minute grid, 00:00..23:55) as minutes after local midnight. */
export function parseSendTime(text: unknown): Result<number, DomainError> {
  const m = typeof text === 'string' ? SEND_TIME_RE.exec(text) : null;
  if (!m) return err(invalid('sendTime', 'must be HH:mm on the 24-hour clock'));
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  if (minutes % REMINDER_SEND_TIME_STEP_MINUTES !== 0)
    return err(invalid('sendTime', 'must be on a 5-minute step, from 00:00 to 23:55'));
  return ok(minutes);
}

/** Minutes after local midnight as `HH:mm`. */
export function formatSendTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** COM-03: a non-empty set of the MVP channels (in-app, email, WhatsApp), returned in the canonical order. */
export function validateReminderChannels(values: unknown): Result<ChannelKind[], DomainError> {
  if (!Array.isArray(values) || values.length === 0)
    return err(invalid('channels', 'at least one channel is required'));
  for (const v of values)
    if (typeof v !== 'string' || !(MvpChannels as readonly string[]).includes(v))
      return err(invalid('channels', 'each channel is one of in_app, email, whatsapp'));
  if (new Set(values).size !== values.length) return err(invalid('channels', 'channels must be unique'));
  return ok(MvpChannels.filter((c) => (values as string[]).includes(c)));
}

/** COM-03: a whole rule as the API stores it; the first problem is reported. */
export function validateDuesReminderRule(input: {
  readonly offsetsDays: unknown;
  readonly sendTime: unknown;
  readonly channels: unknown;
  readonly enabled: unknown;
}): Result<DuesReminderRuleValue, DomainError> {
  const offsets = validateReminderOffsets(input.offsetsDays);
  if (!offsets.ok) return offsets;
  const time = parseSendTime(input.sendTime);
  if (!time.ok) return time;
  const channels = validateReminderChannels(input.channels);
  if (!channels.ok) return channels;
  if (typeof input.enabled !== 'boolean') return err(invalid('enabled', 'must be true or false'));
  return ok({
    offsetsDays: offsets.value,
    sendTimeMinutes: time.value,
    channels: channels.value,
    enabled: input.enabled,
  });
}

/** COM-03: the date a reminder of this offset falls on (the due date plus the offset), across month and year ends. */
export function reminderOccurrenceDate(dueDate: string, offsetDays: number): string {
  return addDays(parseLocalDate(dueDate), offsetDays);
}

/** COM-03: on `localDate`, the due date each offset asks Receivables for (the local date minus the offset). */
export function reminderDueDates(
  localDate: string,
  offsetsDays: readonly number[],
): { readonly offsetDays: number; readonly dueDate: string }[] {
  const today = parseLocalDate(localDate);
  return offsetsDays.map((offsetDays) => ({ offsetDays, dueDate: addDays(today, -offsetDays) }));
}

/** The local calendar date and minute of the day of `instant` in `timeZone` (Intl is pure computation). */
export function localClockIn(instant: Date, timeZone: string): { readonly date: string; readonly minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    date: parseLocalDate(`${get('year')}-${get('month')}-${get('day')}`),
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

/** COM-03: today's run of a property is due once its local time has reached the send time (until local midnight). */
export function reminderRunDue(
  now: Date,
  timeZone: string,
  sendTimeMinutes: number,
): { readonly due: boolean; readonly localDate: string } {
  const local = localClockIn(now, timeZone);
  return { due: local.minutes >= sendTimeMinutes, localDate: local.date };
}

/**
 * R40 / OQ-405: the dates a tick may run for a property: today once its local send time is reached, and yesterday (run by the
 * scheduler only when yesterday never ran: a catch-up after a late tick or an outage). An invalid IANA timezone is an error result
 * (OQ-409: the property is counted and skipped, never failing the tenant's tick).
 */
export function reminderRunWindow(
  now: Date,
  timeZone: string,
  sendTimeMinutes: number,
): Result<{ readonly today: string; readonly yesterday: string; readonly todayDue: boolean }, DomainError> {
  let local: { readonly date: string; readonly minutes: number };
  try {
    local = localClockIn(now, timeZone);
  } catch {
    return err(invalid('timezone', 'must be an IANA timezone'));
  }
  return ok({
    today: local.date,
    yesterday: addDays(parseLocalDate(local.date), -1),
    todayDue: local.minutes >= sendTimeMinutes,
  });
}

/** R40 / OQ-405: how far back before yesterday a date that never ran is still reported as missed. */
export const REMINDER_MISSED_LOOKBACK_DAYS = 30;

/**
 * R40 / OQ-405: the local dates after the property's last run date and before yesterday (ascending, the most recent
 * `lookbackDays` of them): their reminders are never sent late; each is recorded and alerted once. A property that never ran misses
 * nothing.
 */
export function missedReminderDates(
  lastRunDate: string | null,
  yesterday: string,
  lookbackDays: number = REMINDER_MISSED_LOOKBACK_DAYS,
): string[] {
  if (lastRunDate === null) return [];
  const last = parseLocalDate(lastRunDate);
  const end = parseLocalDate(yesterday);
  const out: string[] = [];
  for (let back = 1; back <= lookbackDays; back += 1) {
    const d = addDays(end, -back);
    if (d <= last) break;
    out.push(d);
  }
  return out.reverse();
}

const KEY_PREFIX = 'dues-reminder';
const OCCURRENCE_KEY_RE = /^dues-reminder:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:-?\d{1,3}$/;

/**
 * BR-COM-02 / ADR-0008: the deterministic key of the reminder of one invoice at one offset (`dues-reminder:<invoice id>:<offset>`):
 * the source key of its notice, so a repeated run or a second replica requests the same notice. Ids only, never a number.
 */
export function reminderOccurrenceKey(invoiceId: string, offsetDays: number): string {
  if (!isUuid(invoiceId)) throw new TypeError('reminder occurrence: the invoice id must be a UUID');
  if (!Number.isInteger(offsetDays) || offsetDays < REMINDER_OFFSET_MIN || offsetDays > REMINDER_OFFSET_MAX)
    throw new RangeError('reminder occurrence: the offset must be a whole number of days within the bounds');
  return `${KEY_PREFIX}:${invoiceId.toLowerCase()}:${offsetDays}`;
}

export const isReminderOccurrenceKey = (value: unknown): value is string =>
  typeof value === 'string' && OCCURRENCE_KEY_RE.test(value);

/** BR-COM-02: the request of one channel of an occurrence (one message per invoice, offset and channel). */
export function reminderRequestKey(occurrenceKey: string, channel: ChannelKind): string {
  return `${occurrenceKey}:${channel}`;
}

const SOURCE_KEY_RE =
  /^dues-reminder:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(-?\d{1,3})(?::(in_app|email|whatsapp))?$/;

/** R43 / OQ-407: the invoice, offset and channel (null: every channel) a dues reminder's source key names; null for anything else. */
export function parseReminderSourceKey(
  key: unknown,
): { readonly invoiceId: string; readonly offsetDays: number; readonly channel: ChannelKind | null } | null {
  const m = typeof key === 'string' ? SOURCE_KEY_RE.exec(key) : null;
  if (!m) return null;
  return { invoiceId: m[1]!, offsetDays: Number(m[2]), channel: (m[3] as ChannelKind | undefined) ?? null };
}

/**
 * R43 / OQ-407: the rule re-check of a queued or held dues reminder at send time. The property's effective rule still enabled and
 * still naming the reminder's offset sends; a disabled rule, an offset no longer in it, no rule or no offset cancels the message
 * (`rule_disabled`, one reason for all of them). In-app items already written stay.
 */
export function duesReminderRuleDecision(
  rule: { readonly enabled: boolean; readonly offsetsDays: readonly number[] } | null,
  offsetDays: number | null,
): { readonly kind: 'send' } | { readonly kind: 'cancel'; readonly reason: 'rule_disabled' } {
  if (rule && rule.enabled && offsetDays !== null && rule.offsetsDays.includes(offsetDays)) return { kind: 'send' };
  return { kind: 'cancel', reason: 'rule_disabled' };
}

export type DuesReminderSendDecision =
  | { readonly kind: 'send' }
  | { readonly kind: 'cancel'; readonly reason: 'invoice_settled' }
  | { readonly kind: 'unavailable' };

/**
 * BR-COM-03: the decision at send time from the invoice's settlement state as Receivables answers it now. Posted or partially paid
 * is reminded; paid or cancelled cancels the message (`invoice_settled`); anything else (no answer) is unavailable: the attempt is
 * retried under BR-COM-04 and never sent or cancelled on a guess. `overdue` is not a state (CLAUDE.md section 12).
 */
export function duesReminderSendDecision(state: string | null): DuesReminderSendDecision {
  if (state === 'posted' || state === 'partially_paid') return { kind: 'send' };
  if (state === 'paid' || state === 'cancelled') return { kind: 'cancel', reason: 'invoice_settled' };
  return { kind: 'unavailable' };
}
