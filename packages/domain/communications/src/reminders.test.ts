import { describe, expect, it } from 'vitest';
import {
  DUES_REMINDER_RULE_KIND,
  REMINDER_OFFSET_MAX,
  REMINDER_OFFSET_MIN,
  REMINDER_OFFSETS_MAX,
  duesReminderSendDecision,
  formatSendTime,
  isReminderOccurrenceKey,
  localClockIn,
  parseSendTime,
  reminderDueDates,
  reminderOccurrenceDate,
  reminderOccurrenceKey,
  reminderRequestKey,
  reminderRunDue,
  validateDuesReminderRule,
  validateReminderChannels,
  validateReminderOffsets,
} from './index';

/**
 * I7 slice 6 (COM-03, BR-COM-03, OQ-323, OQ-337; I7.md "Dues reminders"): the pure rules of the dues reminders. The schedule is a
 * stored setting (CLAUDE.md 1.12: the BRD default -3, 0, 3, 7, 15 at 10:00 lives in the platform default rule row, never here);
 * these functions check a schedule, compute the occurrence dates (month and year ends), decide whether today's run is due in the
 * property timezone on an injected instant, build the deterministic BR-COM-02 key of an occurrence and decide at send time.
 */
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';

describe('COM-03 the reminder schedule (offsets in days)', () => {
  it('COM-03: the BRD schedule -3, 0, 3, 7, 15 is valid and kept in ascending order', () => {
    expect(validateReminderOffsets([-3, 0, 3, 7, 15])).toEqual({ ok: true, value: [-3, 0, 3, 7, 15] });
    expect(validateReminderOffsets([15, -3, 7, 0, 3])).toEqual({ ok: true, value: [-3, 0, 3, 7, 15] });
  });

  it('COM-03: offsets are whole days, unique, between the bounds, one to the maximum count', () => {
    expect(REMINDER_OFFSET_MIN).toBe(-30);
    expect(REMINDER_OFFSET_MAX).toBe(90);
    expect(REMINDER_OFFSETS_MAX).toBe(10);
    expect(validateReminderOffsets([REMINDER_OFFSET_MIN, REMINDER_OFFSET_MAX]).ok).toBe(true);
    for (const bad of [
      [],
      [0, 0],
      [1.5],
      [REMINDER_OFFSET_MIN - 1],
      [REMINDER_OFFSET_MAX + 1],
      ['3'],
      [Number.NaN],
      Array.from({ length: REMINDER_OFFSETS_MAX + 1 }, (_, i) => i),
    ] as unknown[][]) {
      const r = validateReminderOffsets(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(r.error.details?.[0]).toMatchObject({ field: 'offsetsDays' });
      }
    }
    expect(validateReminderOffsets('3' as unknown as number[]).ok).toBe(false);
  });

  it('COM-03: the local send time is HH:mm on the 24-hour clock', () => {
    expect(parseSendTime('10:00')).toEqual({ ok: true, value: 600 });
    expect(parseSendTime('00:00')).toEqual({ ok: true, value: 0 });
    expect(parseSendTime('23:59')).toEqual({ ok: true, value: 1439 });
    for (const bad of ['24:00', '9:00', '10:0', '10:60', '1000', '', ' 10:00', '10:00:00', 600]) {
      const r = parseSendTime(bad as string);
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'sendTime' });
    }
    expect(formatSendTime(600)).toBe('10:00');
    expect(formatSendTime(0)).toBe('00:00');
    expect(formatSendTime(1439)).toBe('23:59');
  });

  it('COM-03: the channels are a non-empty set of in-app, email and WhatsApp, in the canonical order', () => {
    expect(validateReminderChannels(['whatsapp', 'in_app', 'email'])).toEqual({
      ok: true,
      value: ['in_app', 'email', 'whatsapp'],
    });
    expect(validateReminderChannels(['email'])).toEqual({ ok: true, value: ['email'] });
    for (const bad of [[], ['sms'], ['push'], ['email', 'email'], ['EMAIL'], [1]] as unknown[][]) {
      const r = validateReminderChannels(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'channels' });
    }
  });

  it('COM-03: a rule is checked whole (offsets, send time, channels, enabled); the first problem is reported', () => {
    expect(DUES_REMINDER_RULE_KIND).toBe('dues_reminder');
    expect(
      validateDuesReminderRule({
        offsetsDays: [7, -3],
        sendTime: '09:30',
        channels: ['email', 'in_app'],
        enabled: false,
      }),
    ).toEqual({
      ok: true,
      value: { offsetsDays: [-3, 7], sendTimeMinutes: 570, channels: ['in_app', 'email'], enabled: false },
    });
    const r = validateDuesReminderRule({ offsetsDays: [0], sendTime: '25:00', channels: ['email'], enabled: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.details?.[0]).toMatchObject({ field: 'sendTime' });
    const e = validateDuesReminderRule({ offsetsDays: [0], sendTime: '10:00', channels: ['email'], enabled: 'yes' });
    expect(e.ok).toBe(false);
    if (!e.ok) expect(e.error.details?.[0]).toMatchObject({ field: 'enabled' });
  });
});

describe('COM-03 occurrence dates (due date + offset), month and year ends', () => {
  it('COM-03: an occurrence falls on the due date plus its offset, across month and year ends and in leap years', () => {
    expect(reminderOccurrenceDate('2027-01-31', -3)).toBe('2027-01-28');
    expect(reminderOccurrenceDate('2027-01-31', 3)).toBe('2027-02-03');
    expect(reminderOccurrenceDate('2027-01-31', 15)).toBe('2027-02-15');
    expect(reminderOccurrenceDate('2026-12-31', 7)).toBe('2027-01-07');
    expect(reminderOccurrenceDate('2027-01-02', -3)).toBe('2026-12-30');
    expect(reminderOccurrenceDate('2028-02-28', 1)).toBe('2028-02-29');
    expect(reminderOccurrenceDate('2027-02-28', 1)).toBe('2027-03-01');
    expect(reminderOccurrenceDate('2027-03-01', -3)).toBe('2027-02-26');
    expect(reminderOccurrenceDate('2028-03-01', -3)).toBe('2028-02-27');
    expect(reminderOccurrenceDate('2027-04-30', 0)).toBe('2027-04-30');
  });

  it('COM-03: on a local date, each offset asks for the invoices due on that date minus the offset (the inverse)', () => {
    expect(reminderDueDates('2027-02-03', [-3, 0, 3, 7, 15])).toEqual([
      { offsetDays: -3, dueDate: '2027-02-06' },
      { offsetDays: 0, dueDate: '2027-02-03' },
      { offsetDays: 3, dueDate: '2027-01-31' },
      { offsetDays: 7, dueDate: '2027-01-27' },
      { offsetDays: 15, dueDate: '2027-01-19' },
    ]);
    expect(reminderDueDates('2027-01-01', [-3, 7])).toEqual([
      { offsetDays: -3, dueDate: '2027-01-04' },
      { offsetDays: 7, dueDate: '2026-12-25' },
    ]);
    for (const offset of [-3, 0, 3, 7, 15])
      for (const due of ['2027-01-31', '2026-12-31', '2028-02-29', '2027-02-28']) {
        const on = reminderOccurrenceDate(due, offset);
        expect(reminderDueDates(on, [offset])).toEqual([{ offsetDays: offset, dueDate: due }]);
      }
  });
});

describe('COM-03 the run is due at the local send time in the property timezone (clock injected)', () => {
  it('COM-03: the local date and minute of an instant in the property timezone (IST is UTC+05:30)', () => {
    expect(localClockIn(new Date('2027-01-31T04:30:00Z'), 'Asia/Kolkata')).toEqual({
      date: '2027-01-31',
      minutes: 600,
    });
    expect(localClockIn(new Date('2027-01-31T18:30:00Z'), 'Asia/Kolkata')).toEqual({ date: '2027-02-01', minutes: 0 });
    expect(localClockIn(new Date('2026-12-31T18:29:00Z'), 'Asia/Kolkata')).toEqual({
      date: '2026-12-31',
      minutes: 1439,
    });
  });

  it('COM-03: before 10:00 IST the run is not due; from 10:00 IST until midnight it is due for that local date', () => {
    const at = (iso: string) => reminderRunDue(new Date(iso), 'Asia/Kolkata', 600);
    expect(at('2027-01-31T04:29:59Z')).toEqual({ due: false, localDate: '2027-01-31' });
    expect(at('2027-01-31T04:30:00Z')).toEqual({ due: true, localDate: '2027-01-31' });
    expect(at('2027-01-31T18:29:59Z')).toEqual({ due: true, localDate: '2027-01-31' });
    expect(at('2027-01-31T18:30:00Z')).toEqual({ due: false, localDate: '2027-02-01' });
    // Another zone's 10:00 is another instant.
    expect(reminderRunDue(new Date('2027-01-31T04:30:00Z'), 'Asia/Dubai', 600)).toEqual({
      due: false,
      localDate: '2027-01-31',
    });
    expect(reminderRunDue(new Date('2027-01-31T06:00:00Z'), 'Asia/Dubai', 600)).toEqual({
      due: true,
      localDate: '2027-01-31',
    });
  });
});

describe('BR-COM-02 the deterministic occurrence key (invoice, offset)', () => {
  it('BR-COM-02: the same invoice and offset always give the same key; any other pair another key', () => {
    expect(reminderOccurrenceKey(INVOICE, -3)).toBe(`dues-reminder:${INVOICE}:-3`);
    expect(reminderOccurrenceKey(INVOICE, 15)).toBe(`dues-reminder:${INVOICE}:15`);
    expect(reminderOccurrenceKey(INVOICE, 0)).toBe(reminderOccurrenceKey(INVOICE, 0));
    const other = '0193a1c2-7b4e-7c1d-9f00-0000000000a2';
    const keys = new Set(
      [-3, 0, 3, 7, 15].flatMap((o) => [reminderOccurrenceKey(INVOICE, o), reminderOccurrenceKey(other, o)]),
    );
    expect(keys.size).toBe(10);
  });

  it('BR-COM-02 / ADR-0008: the key is id-like (no number), refuses a non-UUID invoice or a fractional offset, and the request key adds the channel', () => {
    const key = reminderOccurrenceKey(INVOICE, 7);
    expect(key).toMatch(/^[A-Za-z0-9:._-]+$/);
    expect(key.length).toBeLessThanOrEqual(200);
    expect(isReminderOccurrenceKey(key)).toBe(true);
    expect(isReminderOccurrenceKey('dues-reminder:INV-0001:7')).toBe(false);
    expect(() => reminderOccurrenceKey('INV/2026-27/0001', 7)).toThrow();
    expect(() => reminderOccurrenceKey(INVOICE, 1.5)).toThrow();
    expect(reminderRequestKey(key, 'whatsapp')).toBe(`${key}:whatsapp`);
    expect(reminderRequestKey(key, 'in_app')).toMatch(/^[A-Za-z0-9:._-]+$/);
  });
});

describe('BR-COM-03 the send-time decision', () => {
  it('BR-COM-03: a posted or partially paid invoice is reminded (partially paid still is)', () => {
    expect(duesReminderSendDecision('posted')).toEqual({ kind: 'send' });
    expect(duesReminderSendDecision('partially_paid')).toEqual({ kind: 'send' });
  });

  it('BR-COM-03: a paid or cancelled invoice cancels the message with invoice_settled', () => {
    expect(duesReminderSendDecision('paid')).toEqual({ kind: 'cancel', reason: 'invoice_settled' });
    expect(duesReminderSendDecision('cancelled')).toEqual({ kind: 'cancel', reason: 'invoice_settled' });
  });

  it('BR-COM-03: an invoice the published query does not answer is unavailable (retried, never silently cancelled or sent)', () => {
    expect(duesReminderSendDecision(null)).toEqual({ kind: 'unavailable' });
    expect(duesReminderSendDecision('draft')).toEqual({ kind: 'unavailable' });
    expect(duesReminderSendDecision('overdue')).toEqual({ kind: 'unavailable' });
  });
});
