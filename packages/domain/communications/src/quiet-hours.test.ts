import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUIET_HOURS,
  DEFAULT_QUIET_HOURS_BYPASS,
  NotificationTypes,
  QUIET_HOURS_HELD_FOR,
  decideChannels,
  parseQuietTime,
  quietHoursHoldFor,
  quietWindowEnd,
  validateQuietHours,
  type ChannelDecision,
  type PolicyInput,
  type QuietHoursInput,
} from './index';

/**
 * I7 slice 8 (COM-09, BR-COM-05, OQ-325; P1 behind `com.quiet_hours`): the quiet-hours window of a property in its timezone and
 * the hold of the policy's last step. Start inclusive, end exclusive; a window may cross midnight. Pure: the instant and the zone
 * are passed in. The flag itself is read by the application: with it off the input is null and nothing is held.
 */

const IST = 'Asia/Kolkata';
const NY = 'America/New_York';
const at = (iso: string) => new Date(iso);
const night = (timeZone: string, start = '22:00', end = '07:00') => ({ start, end, timeZone });

describe('COM-09 / OQ-325 the quiet-hours setting (stored data, validated in the domain)', () => {
  it('OQ-325: the default window is 22:00 to 07:00 property time, off until a property sets it', () => {
    expect(DEFAULT_QUIET_HOURS).toEqual({ enabled: false, start: '22:00', end: '07:00' });
  });

  it('COM-09: a time is HH:MM on the 24-hour clock (00:00 to 23:59), as minutes after local midnight', () => {
    expect(parseQuietTime('00:00')).toBe(0);
    expect(parseQuietTime('07:00')).toBe(420);
    expect(parseQuietTime('22:00')).toBe(1320);
    expect(parseQuietTime('23:59')).toBe(1439);
    for (const bad of ['7:00', '24:00', '23:60', '2200', '22:00:00', ' 22:00', '', 'ab:cd', 22, null, undefined])
      expect(parseQuietTime(bad), String(bad)).toBeNull();
  });

  it('COM-09: a valid setting is returned as given (enabled or not); any minute of the day is accepted (no grid: OQ-449)', () => {
    expect(validateQuietHours({ enabled: true, start: '22:00', end: '07:00' })).toEqual({
      ok: true,
      value: { enabled: true, start: '22:00', end: '07:00' },
    });
    expect(validateQuietHours({ enabled: false, start: '13:07', end: '13:08' })).toEqual({
      ok: true,
      value: { enabled: false, start: '13:07', end: '13:08' },
    });
  });

  it('COM-09: a bad HH:MM is VALIDATION_FAILED on its field; start equal to end is VALIDATION_FAILED on end', () => {
    const field = (r: ReturnType<typeof validateQuietHours>) =>
      r.ok ? null : [r.error.code, (r.error.details as { field: string }[])[0]?.field];
    expect(field(validateQuietHours({ enabled: true, start: '7:00', end: '07:00' }))).toEqual([
      'VALIDATION_FAILED',
      'quietHours.start',
    ]);
    expect(field(validateQuietHours({ enabled: true, start: '22:00', end: '24:00' }))).toEqual([
      'VALIDATION_FAILED',
      'quietHours.end',
    ]);
    expect(field(validateQuietHours({ enabled: true, start: '22:00', end: '22:00' }))).toEqual([
      'VALIDATION_FAILED',
      'quietHours.end',
    ]);
    expect(field(validateQuietHours({ enabled: 'yes', start: '22:00', end: '07:00' }))).toEqual([
      'VALIDATION_FAILED',
      'quietHours.enabled',
    ]);
  });
});

describe('COM-09 quiet-hour window in the property timezone (IST, no DST)', () => {
  it('COM-09: 23:30 IST inside 22:00 to 07:00 is held until 07:00 IST the next morning (across midnight)', () => {
    expect(quietWindowEnd(at('2026-12-14T18:00:00Z'), night(IST))).toEqual(at('2026-12-15T01:30:00Z'));
  });

  it('COM-09: 02:00 IST after midnight is held until 07:00 IST the same morning', () => {
    expect(quietWindowEnd(at('2026-12-14T20:30:00Z'), night(IST))).toEqual(at('2026-12-15T01:30:00Z'));
  });

  it('COM-09: the start is inclusive (22:00 IST held) and the end exclusive (07:00 IST not held)', () => {
    expect(quietWindowEnd(at('2026-12-14T16:30:00Z'), night(IST))).toEqual(at('2026-12-15T01:30:00Z'));
    expect(quietWindowEnd(at('2026-12-15T01:30:00Z'), night(IST))).toBeNull();
    expect(quietWindowEnd(at('2026-12-15T01:29:59Z'), night(IST))).toEqual(at('2026-12-15T01:30:00Z'));
  });

  it('COM-09: outside the window nothing is held (21:59 and noon IST)', () => {
    expect(quietWindowEnd(at('2026-12-14T16:29:00Z'), night(IST))).toBeNull();
    expect(quietWindowEnd(at('2026-12-14T06:30:00Z'), night(IST))).toBeNull();
  });

  it('COM-09: across the year end: 23:00 IST on 31 December is held until 07:00 IST on 1 January', () => {
    expect(quietWindowEnd(at('2026-12-31T17:30:00Z'), night(IST))).toEqual(at('2027-01-01T01:30:00Z'));
  });

  it('COM-09: a window within one day (13:00 to 15:00) holds only inside it', () => {
    const w = night(IST, '13:00', '15:00');
    expect(quietWindowEnd(at('2026-12-14T08:30:00Z'), w)).toEqual(at('2026-12-14T09:30:00Z'));
    expect(quietWindowEnd(at('2026-12-14T09:30:00Z'), w)).toBeNull();
    expect(quietWindowEnd(at('2026-12-14T07:29:00Z'), w)).toBeNull();
  });

  it('COM-09: a one-minute window and a window of all but one minute behave at their edges', () => {
    expect(quietWindowEnd(at('2026-12-14T07:37:00Z'), night(IST, '13:07', '13:08'))).toEqual(
      at('2026-12-14T07:38:00Z'),
    );
    // 00:00 to 23:59: only 23:59 is outside.
    expect(quietWindowEnd(at('2026-12-14T18:29:00Z'), night(IST, '00:00', '23:59'))).toBeNull();
    expect(quietWindowEnd(at('2026-12-14T18:30:00Z'), night(IST, '00:00', '23:59'))).toEqual(
      at('2026-12-15T18:29:00Z'),
    );
  });

  it('COM-09: an invalid timezone is a RangeError (the application checks the zone first and never asks with a bad one)', () => {
    expect(() => quietWindowEnd(at('2026-12-14T18:00:00Z'), night('Mars/Olympus'))).toThrow(RangeError);
  });
});

describe('COM-09 quiet-hour window across DST (America/New_York; the code is not DST-blind)', () => {
  it('COM-09: a winter night (EST) ends at 07:00 EST', () => {
    expect(quietWindowEnd(at('2026-12-15T04:00:00Z'), night(NY))).toEqual(at('2026-12-15T12:00:00Z'));
  });

  it('COM-09: the night clocks go forward (14 March 2027) ends at 07:00 EDT: 8 hours after 22:00 EST, not 9', () => {
    expect(quietWindowEnd(at('2027-03-14T03:00:00Z'), night(NY))).toEqual(at('2027-03-14T11:00:00Z'));
  });

  it('COM-09: the night clocks go back (1 November 2026) ends at 07:00 EST: 10 hours after 22:00 EDT', () => {
    expect(quietWindowEnd(at('2026-11-01T02:00:00Z'), night(NY))).toEqual(at('2026-11-01T12:00:00Z'));
  });

  it('COM-09: DST gap: an end time the clocks skip (02:30 on 14 March 2027) ends when the clock jumps past it (03:00 EDT)', () => {
    // 01:30 EST is inside 22:00 to 02:30; the local clock goes 01:59:59 EST -> 03:00:00 EDT at 07:00Z.
    expect(quietWindowEnd(at('2027-03-14T06:30:00Z'), night(NY, '22:00', '02:30'))).toEqual(at('2027-03-14T07:00:00Z'));
  });

  it('COM-09: DST overlap: an end time that occurs twice (01:30 on 1 November 2026) ends at its next occurrence after now', () => {
    const w = night(NY, '22:00', '01:30');
    // 01:00 EDT (first pass): ends at 01:30 EDT.
    expect(quietWindowEnd(at('2026-11-01T05:00:00Z'), w)).toEqual(at('2026-11-01T05:30:00Z'));
    // 01:45 EDT is outside; at 01:10 EST (the second pass) the wall clock is inside again, until 01:30 EST.
    expect(quietWindowEnd(at('2026-11-01T05:45:00Z'), w)).toBeNull();
    expect(quietWindowEnd(at('2026-11-01T06:10:00Z'), w)).toEqual(at('2026-11-01T06:30:00Z'));
  });

  it('COM-09: DST gap on the start: a start time the clocks skip (02:15) holds from the jump (03:00 EDT is inside)', () => {
    expect(quietWindowEnd(at('2027-03-14T07:00:00Z'), night(NY, '02:15', '07:00'))).toEqual(at('2027-03-14T11:00:00Z'));
    expect(quietWindowEnd(at('2027-03-14T06:59:00Z'), night(NY, '02:15', '07:00'))).toBeNull();
  });
});

const NOW_IN_WINDOW = at('2026-12-14T18:00:00Z'); // 23:30 IST
const WINDOW_END = at('2026-12-15T01:30:00Z'); // 07:00 IST
const quiet = (over: Partial<QuietHoursInput> = {}): QuietHoursInput => ({
  bypass: DEFAULT_QUIET_HOURS_BYPASS,
  window: night(IST),
  ...over,
});
const pass = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  type: 'booking_confirmed',
  templateKey: 'booking.confirmed',
  channels: ['in_app', 'email', 'whatsapp'],
  property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: [...NotificationTypes] },
  plan: { enabledChannels: ['in_app', 'email', 'whatsapp'] },
  preferences: [
    { type: 'booking_confirmed', channel: 'whatsapp', enabled: true },
    { type: 'payment_received', channel: 'whatsapp', enabled: true },
    { type: 'announcement', channel: 'whatsapp', enabled: true },
  ],
  consent: { whatsapp: true },
  contacts: { email: true, whatsapp: true },
  quietHours: quiet(),
  now: NOW_IN_WINDOW,
  ...over,
});
const outcome = (d: ChannelDecision) =>
  d.outcome === 'held' ? `held:${d.heldUntil.toISOString()}` : d.outcome === 'skipped' ? d.reason : d.outcome;

describe('BR-COM-05 / COM-09 the quiet-hours step of the policy (last, after every BR-COM-01 skip)', () => {
  it('COM-09: inside the window a non-bypass notice is held on email and WhatsApp until the window ends', () => {
    expect(decideChannels(pass()).map(outcome)).toEqual([
      'allowed',
      `held:${WINDOW_END.toISOString()}`,
      `held:${WINDOW_END.toISOString()}`,
    ]);
  });

  it('COM-09 / OQ-447: the in-app item is never held (I7.md intake: only a message row carries not_before)', () => {
    expect(outcome(decideChannels(pass({ channels: ['in_app'] }))[0]!)).toBe('allowed');
  });

  it('BR-COM-05 / OQ-325: a payment confirmation (payment_received: receipts, paid-meanwhile) is sent at once', () => {
    for (const templateKey of ['receivables.receipt.issued', 'receivables.payment.paid-meanwhile'])
      expect(decideChannels(pass({ type: 'payment_received', templateKey })).map(outcome), templateKey).toEqual([
        'allowed',
        'allowed',
        'allowed',
      ]);
  });

  it('BR-COM-05: every other type is held, announcements and dues reminders included', () => {
    for (const type of NotificationTypes.filter((t) => t !== 'payment_received')) {
      const d = decideChannels(
        pass({
          type,
          templateKey: 'x.y',
          channels: ['email'],
          preferences: [{ type, channel: 'email', enabled: true }],
        }),
      );
      expect(outcome(d[0]!), type).toBe(`held:${WINDOW_END.toISOString()}`);
    }
  });

  it('BR-COM-01 / COM-09: a skipped channel is reported with its skip reason, never as held (quiet hours come last)', () => {
    const d = decideChannels(
      pass({
        preferences: [
          { type: 'booking_confirmed', channel: 'email', enabled: false },
          { type: 'booking_confirmed', channel: 'whatsapp', enabled: true },
        ],
        consent: { whatsapp: false },
      }),
    );
    expect(d.map(outcome)).toEqual(['allowed', 'opted_out', 'no_consent']);
  });

  it('COM-09 / Q-12: with no quiet-hours input (flag off, or the property has none enabled) nothing is held', () => {
    expect(decideChannels(pass({ quietHours: null })).map(outcome)).toEqual(['allowed', 'allowed', 'allowed']);
    expect(decideChannels(pass({ quietHours: quiet({ window: null }) })).map(outcome)).toEqual([
      'allowed',
      'allowed',
      'allowed',
    ]);
  });

  it('OQ-325: the bypass list is the stored data passed in, not a constant (a list naming announcements lets them through)', () => {
    const d = decideChannels(
      pass({
        type: 'announcement',
        templateKey: 'communications.announcement',
        quietHours: quiet({ bypass: { notificationTypes: ['announcement'], templateKeys: [] } }),
      }),
    );
    expect(d.map(outcome)).toEqual(['allowed', 'allowed', 'allowed']);
    const receipt = decideChannels(
      pass({
        type: 'payment_received',
        templateKey: 'receivables.receipt.issued',
        quietHours: quiet({ bypass: { notificationTypes: [], templateKeys: [] } }),
      }),
    );
    expect(receipt.map(outcome)).toEqual([
      'allowed',
      `held:${WINDOW_END.toISOString()}`,
      `held:${WINDOW_END.toISOString()}`,
    ]);
  });

  it('COM-09: outside the window nothing is held', () => {
    expect(decideChannels(pass({ now: at('2026-12-14T06:30:00Z') })).map(outcome)).toEqual([
      'allowed',
      'allowed',
      'allowed',
    ]);
  });
});

describe('COM-09 the send-time re-check (dispatch asks the same rule of one queued message)', () => {
  const base = {
    type: 'booking_confirmed' as const,
    templateKey: 'booking.confirmed',
    channel: 'email' as const,
    quietHours: quiet(),
    now: NOW_IN_WINDOW,
  };

  it('COM-09: a queued external message inside the window is held until its end', () => {
    expect(quietHoursHoldFor(base)).toEqual(WINDOW_END);
    expect(quietHoursHoldFor({ ...base, channel: 'whatsapp' })).toEqual(WINDOW_END);
  });

  it('COM-09: outside the window, without input, for in-app, or for a bypass type or key: null (send now)', () => {
    expect(quietHoursHoldFor({ ...base, now: at('2026-12-15T01:30:00Z') })).toBeNull();
    expect(quietHoursHoldFor({ ...base, quietHours: null })).toBeNull();
    expect(quietHoursHoldFor({ ...base, quietHours: quiet({ window: null }) })).toBeNull();
    expect(quietHoursHoldFor({ ...base, channel: 'in_app' })).toBeNull();
    expect(
      quietHoursHoldFor({ ...base, type: 'payment_received', templateKey: 'receivables.receipt.issued' }),
    ).toBeNull();
  });

  it('BR-COM-05 / OQ-325: the OTP key (no notification type) bypasses by its template key', () => {
    expect(quietHoursHoldFor({ ...base, type: null, templateKey: 'identity.otp' })).toBeNull();
    expect(quietHoursHoldFor({ ...base, type: null, templateKey: 'x.other' })).toEqual(WINDOW_END);
  });

  it('COM-09: a held message is marked by its hold reason (quiet_hours), the stored column value', () => {
    expect(QUIET_HOURS_HELD_FOR).toBe('quiet_hours');
  });
});
