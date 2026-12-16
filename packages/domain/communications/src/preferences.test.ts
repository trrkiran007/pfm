import { describe, expect, it } from 'vitest';
import {
  FINANCIAL_TYPES,
  PreferenceChannels,
  applyPreferenceChanges,
  currentConsent,
  defaultPreference,
  defaultPreferenceMatrix,
  effectivePreference,
  mirrorLegacyPrefs,
  preferenceTypesFor,
  type PreferenceEntry,
} from './index';

/**
 * I7 slice 2 (COM-06, OQ-324, OQ-329, OQ-330, NFR-10): preferences per channel and type. Email and in-app are on by default,
 * WhatsApp off. In-app cannot be turned off for a financial type (the COM-06 floor), so a financial notice always has a channel.
 * WhatsApp is turned on only with a consent grant in the same request; a revoke turns it off everywhere.
 */
const memberMatrix = (): PreferenceEntry[] => defaultPreferenceMatrix('member');
const find = (m: readonly PreferenceEntry[], type: string, channel: string) =>
  m.find((e) => e.type === type && e.channel === channel)?.enabled;

describe('COM-06 / OQ-330 defaults', () => {
  it('OQ-330: email and in-app default on, WhatsApp off', () => {
    expect([...PreferenceChannels]).toEqual(['in_app', 'email', 'whatsapp']);
    expect(defaultPreference('in_app')).toBe(true);
    expect(defaultPreference('email')).toBe(true);
    expect(defaultPreference('whatsapp')).toBe(false);
  });

  it('COM-06: a member is offered the consumer types; a user (staff) every type; the invitation is never a preference', () => {
    const member = preferenceTypesFor('member');
    expect(member).not.toContain('invitation');
    expect(member).not.toContain('approval_needed');
    expect(member).not.toContain('staff_operational');
    expect(member).toEqual(
      expect.arrayContaining(['invoice_posted', 'payment_received', 'announcement', 'booking_money']),
    );
    const user = preferenceTypesFor('user');
    expect(user).toEqual(expect.arrayContaining([...member, 'approval_needed', 'staff_operational']));
    expect(user).not.toContain('invitation');
  });

  it('COM-06: the default matrix has one entry per offered type and channel, with the channel defaults', () => {
    const m = memberMatrix();
    expect(m).toHaveLength(preferenceTypesFor('member').length * 3);
    for (const e of m) expect(e.enabled, `${e.type}/${e.channel}`).toBe(defaultPreference(e.channel));
  });

  it('OQ-329: the I2 email flag seeds every email entry; sms and push have no MVP channel and change nothing', () => {
    const m = defaultPreferenceMatrix('member', { email: false, sms: true, push: false });
    expect(m.filter((e) => e.channel === 'email').every((e) => !e.enabled)).toBe(true);
    expect(m.filter((e) => e.channel === 'in_app').every((e) => e.enabled)).toBe(true);
    expect(m.filter((e) => e.channel === 'whatsapp').every((e) => !e.enabled)).toBe(true);
  });

  it('COM-06: effectivePreference reads the stored entry, else the default; in-app of a financial type is always on', () => {
    const stored: PreferenceEntry[] = [
      { type: 'announcement', channel: 'email', enabled: false },
      { type: 'invoice_posted', channel: 'in_app', enabled: false },
    ];
    expect(effectivePreference(stored, 'announcement', 'email')).toBe(false);
    expect(effectivePreference(stored, 'announcement', 'in_app')).toBe(true);
    expect(effectivePreference(stored, 'announcement', 'whatsapp')).toBe(false);
    expect(effectivePreference(stored, 'invoice_posted', 'in_app')).toBe(true);
  });
});

describe('COM-06 financial floor (OQ-324)', () => {
  it.each(FINANCIAL_TYPES.map((t) => [t]))(
    'COM-06: turning in-app off for %s is refused 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED',
    (type) => {
      const r = applyPreferenceChanges('member', memberMatrix(), [{ type, channel: 'in_app', enabled: false }], null);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FINANCIAL_NOTICE_CHANNEL_REQUIRED');
    },
  );

  it('COM-06: email and WhatsApp off for a financial type is allowed (in-app keeps the notice)', () => {
    const r = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [
        { type: 'invoice_posted', channel: 'email', enabled: false },
        { type: 'payment_received', channel: 'email', enabled: false },
      ],
      null,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(find(r.value, 'invoice_posted', 'email')).toBe(false);
      expect(find(r.value, 'invoice_posted', 'in_app')).toBe(true);
    }
  });

  it('COM-06: in-app off for a non-financial type is allowed', () => {
    const r = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [{ type: 'announcement', channel: 'in_app', enabled: false }],
      null,
    );
    expect(r.ok && find(r.value, 'announcement', 'in_app')).toBe(false);
  });
});

describe('OQ-330 / NFR-10 WhatsApp consent', () => {
  it('OQ-330: turning WhatsApp on without a grant in the same request is 422 WHATSAPP_CONSENT_REQUIRED', () => {
    const r = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
      null,
    );
    expect(!r.ok && r.error.code).toBe('WHATSAPP_CONSENT_REQUIRED');
  });

  it('OQ-330: with a grant in the same request WhatsApp turns on', () => {
    const r = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
      'grant',
    );
    expect(r.ok && find(r.value, 'booking_confirmed', 'whatsapp')).toBe(true);
  });

  it('OQ-330: a revoke turns every WhatsApp entry off; turning WhatsApp on in the same request is refused', () => {
    const on = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [
        { type: 'booking_confirmed', channel: 'whatsapp', enabled: true },
        { type: 'invoice_posted', channel: 'whatsapp', enabled: true },
      ],
      'grant',
    );
    if (!on.ok) throw new Error('grant');
    const off = applyPreferenceChanges('member', on.value, [], 'revoke');
    expect(off.ok && off.value.filter((e) => e.channel === 'whatsapp').every((e) => !e.enabled)).toBe(true);
    const both = applyPreferenceChanges(
      'member',
      on.value,
      [{ type: 'announcement', channel: 'whatsapp', enabled: true }],
      'revoke',
    );
    expect(!both.ok && both.error.code).toBe('WHATSAPP_CONSENT_REQUIRED');
  });

  it('OQ-330: a WhatsApp entry already on stays on without a new grant; turning one off needs none', () => {
    const on = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
      'grant',
    );
    if (!on.ok) throw new Error('grant');
    const keep = applyPreferenceChanges(
      'member',
      on.value,
      [
        { type: 'booking_confirmed', channel: 'whatsapp', enabled: true },
        { type: 'booking_confirmed', channel: 'email', enabled: false },
      ],
      null,
    );
    expect(keep.ok).toBe(true);
    const off = applyPreferenceChanges(
      'member',
      on.value,
      [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: false }],
      null,
    );
    expect(off.ok && find(off.value, 'booking_confirmed', 'whatsapp')).toBe(false);
  });

  it('NFR-10: the current consent is the latest recorded action (append-only history)', () => {
    expect(currentConsent([])).toBe(false);
    const at = (s: string) => new Date(`2026-12-${s}T00:00:00Z`);
    expect(currentConsent([{ action: 'granted', at: at('01') }])).toBe(true);
    expect(
      currentConsent([
        { action: 'granted', at: at('01') },
        { action: 'revoked', at: at('02') },
      ]),
    ).toBe(false);
    expect(
      currentConsent([
        { action: 'revoked', at: at('03') },
        { action: 'granted', at: at('02') },
      ]),
    ).toBe(false);
    expect(
      currentConsent([
        { action: 'revoked', at: at('02') },
        { action: 'granted', at: at('02') },
      ]),
    ).toBe(true);
  });
});

describe('COM-06 validation of a change', () => {
  it('COM-06: an unknown type or channel, a type not offered to the recipient, or a repeated entry is 400 VALIDATION_FAILED', () => {
    for (const changes of [
      [{ type: 'fax_notice', channel: 'email', enabled: false }],
      [{ type: 'announcement', channel: 'sms', enabled: false }],
      [{ type: 'approval_needed', channel: 'email', enabled: false }],
      [{ type: 'invitation', channel: 'email', enabled: false }],
      [
        { type: 'announcement', channel: 'email', enabled: false },
        { type: 'announcement', channel: 'email', enabled: true },
      ],
    ]) {
      const r = applyPreferenceChanges('member', memberMatrix(), changes as never, null);
      expect(!r.ok && r.error.code, JSON.stringify(changes)).toBe('VALIDATION_FAILED');
    }
  });

  it('COM-06: a staff user may set the staff types', () => {
    const r = applyPreferenceChanges(
      'user',
      defaultPreferenceMatrix('user'),
      [{ type: 'staff_operational', channel: 'email', enabled: false }],
      null,
    );
    expect(r.ok && find(r.value, 'staff_operational', 'email')).toBe(false);
  });

  it('COM-06: the change keeps the matrix order and touches only the named entries', () => {
    const before = memberMatrix();
    const r = applyPreferenceChanges(
      'member',
      before,
      [{ type: 'announcement', channel: 'email', enabled: false }],
      null,
    );
    if (!r.ok) throw new Error('apply');
    expect(r.value.map((e) => `${e.type}/${e.channel}`)).toEqual(before.map((e) => `${e.type}/${e.channel}`));
    expect(r.value.filter((e, i) => e.enabled !== before[i]!.enabled)).toEqual([
      { type: 'announcement', channel: 'email', enabled: false },
    ]);
  });
});

describe('OQ-329 mirror of the I2 notificationPrefs', () => {
  it('OQ-329: a changed email flag sets every email entry; an unchanged one changes nothing; sms and push are ignored', () => {
    const m = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [{ type: 'announcement', channel: 'email', enabled: false }],
      null,
    );
    if (!m.ok) throw new Error('apply');
    const off = mirrorLegacyPrefs(
      m.value,
      { email: true, sms: false, push: true },
      { email: false, sms: false, push: true },
    );
    expect(off.filter((e) => e.channel === 'email').every((e) => !e.enabled)).toBe(true);
    const on = mirrorLegacyPrefs(
      off,
      { email: false, sms: false, push: true },
      { email: true, sms: true, push: false },
    );
    expect(on.filter((e) => e.channel === 'email').every((e) => e.enabled)).toBe(true);
    const same = mirrorLegacyPrefs(
      m.value,
      { email: true, sms: false, push: false },
      { email: true, sms: true, push: true },
    );
    expect(same).toEqual(m.value);
    expect(on.filter((e) => e.channel !== 'email')).toEqual(m.value.filter((e) => e.channel !== 'email'));
  });
});

// ---- proposed (kills M10): append to packages/domain/communications/src/preferences.test.ts
describe('OQ-330 revoke together with re-enabling an entry already on (proposed)', () => {
  it('OQ-330: a revoke that also sends enabled:true for a WhatsApp entry already on is 422 WHATSAPP_CONSENT_REQUIRED (not silently turned off)', () => {
    const on = applyPreferenceChanges(
      'member',
      memberMatrix(),
      [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
      'grant',
    );
    if (!on.ok) throw new Error('grant');
    const r = applyPreferenceChanges(
      'member',
      on.value,
      [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
      'revoke',
    );
    expect(!r.ok && r.error.code).toBe('WHATSAPP_CONSENT_REQUIRED');
  });
});
