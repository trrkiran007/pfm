import { describe, expect, it } from 'vitest';
import {
  DEFAULT_QUIET_HOURS_BYPASS,
  QUIET_HOURS_BYPASS_FLOOR,
  FINANCIAL_TYPES,
  NOTIFICATION_TYPE_CATEGORY,
  NotificationTypes,
  POLICY_SKIP_ORDER,
  bypassesQuietHours,
  categoryOf,
  decideChannels,
  type ChannelDecision,
  type PolicyInput,
} from './index';

/**
 * I7 slice 2 (BR-COM-01, BR-COM-05, COM-06, COM-08, OQ-324, OQ-325, OQ-330): the pure channel policy. Per channel, the first
 * failing check is the skip reason, in this order: the property enables the channel, the plan allows it, the property's template
 * offers the type (COM-08), the recipient opted in, WhatsApp consent, a contact. Quiet hours come last and are a stub that never
 * holds until slice 8 (COM-09).
 */
const NOW = new Date('2026-12-11T05:00:00.000Z');

/** Everything passes for every MVP channel. Each row below breaks exactly the checks it names. */
const pass = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  type: 'booking_confirmed',
  templateKey: 'booking.confirmed',
  channels: ['in_app', 'email', 'whatsapp'],
  property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: ['booking_confirmed'] },
  plan: { enabledChannels: ['in_app', 'email', 'whatsapp'] },
  preferences: [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
  consent: { whatsapp: true },
  contacts: { email: true, whatsapp: true },
  quietHours: null,
  now: NOW,
  ...over,
});

const of = (decisions: readonly ChannelDecision[], channel: string) => {
  const d = decisions.find((x) => x.channel === channel);
  if (!d) throw new Error(`no decision for ${channel}`);
  return d;
};
const reason = (d: ChannelDecision) => (d.outcome === 'skipped' ? d.reason : d.outcome);

describe('BR-COM-01 channel policy order table', () => {
  it('BR-COM-01: the skip reasons are checked in the order of the rule (property, plan, type offered, opt-in, consent, contact)', () => {
    expect([...POLICY_SKIP_ORDER]).toEqual([
      'channel_disabled_property',
      'channel_not_in_plan',
      'type_not_offered',
      'opted_out',
      'no_consent',
      'no_contact',
    ]);
  });

  it('BR-COM-01: row 0, every check passes: each channel is allowed', () => {
    const d = decideChannels(pass());
    expect(d.map((x) => [x.channel, x.outcome])).toEqual([
      ['in_app', 'allowed'],
      ['email', 'allowed'],
      ['whatsapp', 'allowed'],
    ]);
  });

  it('BR-COM-01: row 1, the property disables the channel: channel_disabled_property, even when every later check fails too', () => {
    const d = decideChannels(
      pass({
        property: { enabledChannels: ['in_app'], notificationTypes: [] },
        plan: { enabledChannels: ['in_app'] },
        preferences: [
          { type: 'booking_confirmed', channel: 'email', enabled: false },
          { type: 'booking_confirmed', channel: 'whatsapp', enabled: false },
        ],
        consent: { whatsapp: false },
        contacts: { email: false, whatsapp: false },
      }),
    );
    expect(reason(of(d, 'email'))).toBe('channel_disabled_property');
    expect(reason(of(d, 'whatsapp'))).toBe('channel_disabled_property');
  });

  it('BR-COM-01: row 2, the plan does not allow the channel: channel_not_in_plan before type, opt-in, consent and contact', () => {
    const d = decideChannels(
      pass({
        plan: { enabledChannels: ['in_app', 'email'] },
        property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: [] },
        consent: { whatsapp: false },
        contacts: { email: true, whatsapp: false },
      }),
    );
    expect(reason(of(d, 'whatsapp'))).toBe('channel_not_in_plan');
  });

  it('BR-COM-01 / COM-08: row 3, the property template does not offer the type: type_not_offered on every channel', () => {
    const d = decideChannels(
      pass({
        property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: ['invoice_posted'] },
        preferences: [{ type: 'booking_confirmed', channel: 'email', enabled: false }],
        contacts: { email: false, whatsapp: false },
      }),
    );
    for (const c of ['in_app', 'email', 'whatsapp']) expect(reason(of(d, c)), c).toBe('type_not_offered');
  });

  it('BR-COM-01 / COM-06: row 4, the recipient opted out of the channel for the type: opted_out before consent and contact', () => {
    const d = decideChannels(
      pass({
        preferences: [
          { type: 'booking_confirmed', channel: 'email', enabled: false },
          { type: 'booking_confirmed', channel: 'in_app', enabled: false },
          { type: 'booking_confirmed', channel: 'whatsapp', enabled: false },
        ],
        consent: { whatsapp: false },
        contacts: { email: false, whatsapp: false },
      }),
    );
    for (const c of ['in_app', 'email', 'whatsapp']) expect(reason(of(d, c)), c).toBe('opted_out');
  });

  it('BR-COM-01 / OQ-330: row 5, WhatsApp opted in without a recorded consent: no_consent before no_contact', () => {
    const d = decideChannels(pass({ consent: { whatsapp: false }, contacts: { email: true, whatsapp: false } }));
    expect(reason(of(d, 'whatsapp'))).toBe('no_consent');
    expect(reason(of(d, 'email'))).toBe('allowed');
  });

  it('BR-COM-01: row 6, no contact for the channel: no_contact (in-app needs none)', () => {
    const d = decideChannels(pass({ contacts: { email: false, whatsapp: false } }));
    expect(reason(of(d, 'email'))).toBe('no_contact');
    expect(reason(of(d, 'whatsapp'))).toBe('no_contact');
    expect(reason(of(d, 'in_app'))).toBe('allowed');
  });

  it('BR-COM-01: row 7, a channel outside MVP (SMS, push) is never allowed: the property cannot enable it', () => {
    const d = decideChannels(pass({ channels: ['sms', 'push'] }));
    expect(d.map(reason)).toEqual(['channel_disabled_property', 'channel_disabled_property']);
  });

  it('BR-COM-01: only the candidate channels are decided, in the order given (a producer restriction narrows them)', () => {
    expect(decideChannels(pass({ channels: ['email'] })).map((x) => x.channel)).toEqual(['email']);
    expect(decideChannels(pass({ channels: [] }))).toEqual([]);
  });
});

describe('COM-06 / OQ-330 preference defaults inside the policy', () => {
  it('COM-06: with no stored preference, email and in-app are opted in and WhatsApp is not (OQ-330)', () => {
    const d = decideChannels(pass({ preferences: [] }));
    expect(d.map(reason)).toEqual(['allowed', 'allowed', 'opted_out']);
  });

  it('COM-06 / OQ-324: in-app stays on for a financial type even if a stored row says off (the floor)', () => {
    const d = decideChannels(
      pass({
        type: 'invoice_posted',
        templateKey: 'receivables.invoice.issued',
        property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: ['invoice_posted'] },
        preferences: [
          { type: 'invoice_posted', channel: 'in_app', enabled: false },
          { type: 'invoice_posted', channel: 'email', enabled: false },
        ],
      }),
    );
    expect(reason(of(d, 'in_app'))).toBe('allowed');
    expect(reason(of(d, 'email'))).toBe('opted_out');
  });

  it('BR-COM-05 / OQ-324: an announcement respects opt-out per channel like every other category', () => {
    const d = decideChannels(
      pass({
        type: 'announcement',
        templateKey: 'communications.announcement',
        property: { enabledChannels: ['in_app', 'email'], notificationTypes: ['announcement'] },
        preferences: [{ type: 'announcement', channel: 'email', enabled: false }],
      }),
    );
    expect(d.map(reason)).toEqual(['allowed', 'opted_out', 'channel_disabled_property']);
  });
});

describe('COM-09 / BR-COM-05 quiet hours and the stored bypass list (OQ-325)', () => {
  // A15 (I7 slice 8, the I7.md slice 8 row and OQ-325): the slice 2 stub assertion "never holds" is replaced by the built step.
  // Flag off (no input) still holds nothing; a window covering now holds the external channels (in-app is never held, OQ-447).
  it('COM-09: with no quiet-hours input nothing is held; a window covering now holds email and WhatsApp (slice 8)', () => {
    expect(decideChannels(pass()).every((x) => x.outcome === 'allowed')).toBe(true);
    const d = decideChannels(
      pass({
        quietHours: {
          bypass: DEFAULT_QUIET_HOURS_BYPASS,
          window: { start: '00:00', end: '23:59', timeZone: 'Asia/Kolkata' },
        },
      }),
    );
    expect(d.map((x) => [x.channel, x.outcome])).toEqual([
      ['in_app', 'allowed'],
      ['email', 'held'],
      ['whatsapp', 'held'],
    ]);
  });

  // A15 (R53, OQ-448): the stored platform list gains the invitation (migration 0145); the default mirrors it.
  it('OQ-325 / R53: the bypass list is data: payment confirmations (payment_received), the OTP and the invitation; everything else is held', () => {
    expect(DEFAULT_QUIET_HOURS_BYPASS).toEqual({
      notificationTypes: ['payment_received'],
      templateKeys: ['identity.otp', 'identity.invitation'],
    });
    expect(bypassesQuietHours(DEFAULT_QUIET_HOURS_BYPASS, null, 'identity.invitation')).toBe(true);
    expect(bypassesQuietHours(DEFAULT_QUIET_HOURS_BYPASS, 'payment_received', 'receivables.receipt.issued')).toBe(true);
    expect(bypassesQuietHours(DEFAULT_QUIET_HOURS_BYPASS, null, 'identity.otp')).toBe(true);
    for (const t of NotificationTypes.filter((x) => x !== 'payment_received'))
      expect(bypassesQuietHours(DEFAULT_QUIET_HOURS_BYPASS, t, 'x.y'), t).toBe(false);
    expect(bypassesQuietHours({ notificationTypes: ['announcement'], templateKeys: [] }, 'announcement', 'x.y')).toBe(
      true,
    );
  });

  it('BR-COM-05 / R56: payment confirmations and the OTP are a fixed floor: an empty stored list still sends them at once', () => {
    const empty = { notificationTypes: [], templateKeys: [] };
    expect(QUIET_HOURS_BYPASS_FLOOR).toEqual({
      notificationTypes: ['payment_received'],
      templateKeys: ['identity.otp'],
    });
    expect(bypassesQuietHours(empty, 'payment_received', 'receivables.receipt.issued')).toBe(true);
    expect(bypassesQuietHours(empty, null, 'identity.otp')).toBe(true);
    // The stored list only adds: the invitation and every other notice follow it.
    expect(bypassesQuietHours(empty, null, 'identity.invitation')).toBe(false);
    expect(bypassesQuietHours(empty, 'invoice_posted', 'receivables.invoice.posted')).toBe(false);
    const d = decideChannels(
      pass({
        type: 'payment_received',
        templateKey: 'receivables.receipt.issued',
        property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: ['payment_received'] },
        preferences: [{ type: 'payment_received', channel: 'whatsapp', enabled: true }],
        quietHours: { bypass: empty, window: { start: '00:00', end: '23:59', timeZone: 'Asia/Kolkata' } },
      }),
    );
    expect(d.map((x) => x.outcome)).toEqual(['allowed', 'allowed', 'allowed']);
  });
});

describe('BR-COM-05 / COM-06 notification categories (data on the type)', () => {
  it('COM-06: every notification type has one category; invoice_posted and payment_received are the financial ones', () => {
    expect(Object.keys(NOTIFICATION_TYPE_CATEGORY).sort()).toEqual([...NotificationTypes].sort());
    expect([...FINANCIAL_TYPES]).toEqual(['invoice_posted', 'payment_received']);
    expect(categoryOf('announcement')).toBe('announcement');
    expect(categoryOf('approval_needed')).toBe('staff');
    expect(categoryOf('staff_operational')).toBe('staff');
    for (const t of ['invitation', 'payment_failed', 'dues_reminder', 'booking_confirmed', 'booking_money'] as const)
      expect(categoryOf(t), t).toBe('transactional');
  });
});

// ---- proposed (kills M02): append to packages/domain/communications/src/policy.test.ts
describe('BR-COM-01 non-MVP channels (proposed)', () => {
  it('BR-COM-01: SMS and push are channel_disabled_property even when the property and plan data list them (MVP gate is code, not data)', () => {
    const d = decideChannels(
      pass({
        channels: ['sms', 'push'],
        property: { enabledChannels: ['in_app', 'email', 'sms', 'push'], notificationTypes: ['booking_confirmed'] },
        plan: { enabledChannels: ['in_app', 'email', 'sms', 'push'] },
        preferences: [
          { type: 'booking_confirmed', channel: 'sms' as never, enabled: true },
          { type: 'booking_confirmed', channel: 'push' as never, enabled: true },
        ],
      }),
    );
    expect(d.map(reason)).toEqual(['channel_disabled_property', 'channel_disabled_property']);
  });
});

describe('R14 / OQ-359 in-app is never plan-gated; OQ-358 after a plan downgrade', () => {
  it('R14 m1: a plan without in_app still allows in-app (in-app is never plan-gated)', () => {
    const d = decideChannels(pass({ plan: { enabledChannels: ['email'] } }));
    expect(reason(of(d, 'in_app'))).toBe('allowed');
    expect(reason(of(d, 'whatsapp'))).toBe('channel_not_in_plan');
  });

  it('R14 m1 / OQ-324: invoice_posted always has in-app, whatever the plan, the property channel row or the stored preferences say', () => {
    const d = decideChannels(
      pass({
        type: 'invoice_posted',
        templateKey: 'receivables.invoice.issued',
        channels: ['in_app'],
        property: { enabledChannels: ['email'], notificationTypes: ['invoice_posted'] },
        plan: { enabledChannels: [] },
        preferences: [{ type: 'invoice_posted', channel: 'in_app', enabled: false }],
        contacts: { email: false, whatsapp: false },
      }),
    );
    expect(reason(of(d, 'in_app'))).toBe('allowed');
  });

  it('R14 / OQ-358: after a plan downgrade a stored property channel the plan no longer has is skipped channel_not_in_plan', () => {
    const d = decideChannels(
      pass({
        property: { enabledChannels: ['in_app', 'email', 'whatsapp'], notificationTypes: ['booking_confirmed'] },
        plan: { enabledChannels: ['in_app', 'email'] },
      }),
    );
    expect(d.map(reason)).toEqual(['allowed', 'allowed', 'channel_not_in_plan']);
  });
});
