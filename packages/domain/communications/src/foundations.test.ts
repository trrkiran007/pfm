import { describe, expect, it } from 'vitest';
import {
  ChannelKinds,
  MvpChannels,
  isChannelKind,
  isExternalChannel,
  isRecipient,
  isTemplateKey,
  messageDedupeKey,
  recipientKey,
  audienceKey,
  type Recipient,
} from './index';

/**
 * I7 slice 0 (ADR-0018, COM-01, BR-COM-02, OQ-332): the pure foundations of the communications domain. Channel kinds, the
 * recipient and its key, the template key and the BR-COM-02 dedupe key. No clock, randomness or I/O.
 */
const MEMBER = '0195f3a0-0000-7000-8000-000000000001';
const USER = '0195f3a0-0000-7000-8000-000000000002';
const EVENT = '0195f3a0-0000-7000-8000-000000000003';

describe('COM-01 channel kinds', () => {
  it('COM-01: MVP channels are in-app, email and WhatsApp; SMS and push are R1 shape only (COM-10, COM-11)', () => {
    expect([...MvpChannels]).toEqual(['in_app', 'email', 'whatsapp']);
    expect([...ChannelKinds]).toEqual(['in_app', 'email', 'whatsapp', 'sms', 'push']);
  });

  it('COM-01: isChannelKind accepts each kind and refuses anything else', () => {
    for (const c of ChannelKinds) expect(isChannelKind(c)).toBe(true);
    for (const v of ['WhatsApp', 'telegram', '', null, 1, undefined]) expect(isChannelKind(v)).toBe(false);
  });

  it('COM-01: in-app is internal; every other channel goes through a provider', () => {
    expect(isExternalChannel('in_app')).toBe(false);
    for (const c of ['email', 'whatsapp', 'sms', 'push'] as const) expect(isExternalChannel(c)).toBe(true);
  });
});

describe('OQ-332 recipients: a member, a user, or a staff audience named by a permission', () => {
  it('OQ-332: each person recipient has a stable key; a staff audience has an audience key', () => {
    expect(recipientKey({ kind: 'member', memberId: MEMBER })).toBe(`member:${MEMBER}`);
    expect(recipientKey({ kind: 'user', userId: USER })).toBe(`user:${USER}`);
    expect(audienceKey({ kind: 'staff', permission: 'booking:update' })).toBe('staff:booking:update');
  });

  it('OQ-332: isRecipient accepts well-formed recipients only', () => {
    const good: Recipient[] = [
      { kind: 'member', memberId: MEMBER },
      { kind: 'user', userId: USER },
      { kind: 'staff', permission: 'payment.reversal:approve' },
      { kind: 'staff', permission: 'booking.deposit_deduction:update' },
    ];
    for (const r of good) expect(isRecipient(r)).toBe(true);
    const bad: unknown[] = [
      null,
      'member',
      { kind: 'member', memberId: 'not-a-uuid' },
      { kind: 'member', memberId: MEMBER.toUpperCase() },
      { kind: 'user' },
      { kind: 'staff', permission: 'booking' },
      { kind: 'staff', permission: 'booking:fly' },
      { kind: 'staff', permission: 'Booking:update' },
      { kind: 'group', id: MEMBER },
    ];
    for (const r of bad) expect(isRecipient(r)).toBe(false);
  });
});

describe('ADR-0018 template keys', () => {
  it('ADR-0018: every key of the I7 notice catalogue is a template key', () => {
    for (const key of [
      'identity.invitation',
      'identity.otp',
      'receivables.invoice.issued',
      'receivables.receipt.provisional',
      'receivables.payment.paid-meanwhile',
      'booking.reminder',
      'booking.cancelled.property',
      'booking.rejected.not_decided_before_start',
      'booking.deposit_forfeited',
      'staff.invoice_run.awaiting_approval',
      'communications.plan_limit_reached',
    ])
      expect(isTemplateKey(key), key).toBe(true);
  });

  it('ADR-0018: a template key is lower-case dotted, at least two segments, at most 100 characters', () => {
    for (const v of ['booking', 'Booking.confirmed', 'booking..x', '.booking', 'booking.', 'booking confirmed', '', 7])
      expect(isTemplateKey(v), String(v)).toBe(false);
    expect(isTemplateKey(`a.${'b'.repeat(98)}`)).toBe(true);
    expect(isTemplateKey(`a.${'b'.repeat(99)}`)).toBe(false);
  });
});

describe('BR-COM-02 one message per (event, recipient, channel)', () => {
  it('BR-COM-02: the dedupe key is the source event, the recipient key and the channel', () => {
    const r = recipientKey({ kind: 'member', memberId: MEMBER });
    expect(messageDedupeKey({ sourceEventId: EVENT, recipientKey: r, channel: 'email' })).toBe(
      `${EVENT}|member:${MEMBER}|email`,
    );
  });

  it('BR-COM-02: another channel or another recipient is another message; the same triple is the same message', () => {
    const member = recipientKey({ kind: 'member', memberId: MEMBER });
    const user = recipientKey({ kind: 'user', userId: USER });
    const a = messageDedupeKey({ sourceEventId: EVENT, recipientKey: member, channel: 'email' });
    expect(messageDedupeKey({ sourceEventId: EVENT, recipientKey: member, channel: 'email' })).toBe(a);
    expect(messageDedupeKey({ sourceEventId: EVENT, recipientKey: member, channel: 'whatsapp' })).not.toBe(a);
    expect(messageDedupeKey({ sourceEventId: EVENT, recipientKey: user, channel: 'email' })).not.toBe(a);
  });
});
