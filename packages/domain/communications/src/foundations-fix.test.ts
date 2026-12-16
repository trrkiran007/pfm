import { describe, expect, it } from 'vitest';
import {
  PERMISSION_RE,
  TEMPLATE_KEY_RE,
  audienceKey,
  isRecipient,
  isTemplateKey,
  messageDedupeKey,
  recipientKey,
  staffAudienceSkipReason,
} from './index';

/**
 * I7 slice 0 fix pass (architect m11, m12; contract-tester minors): a staff audience is validated against the shared-kernel
 * permission list (an unknown one is a skip reason, never a dead letter), its key is an audience key that can never stand in for
 * a person's recipient key in the BR-COM-02 dedupe key, and the shape regexes are exported for the contract parity test.
 */
const USER = '0195f3a0-0000-7000-8000-000000000002';
const EVENT = '0195f3a0-0000-7000-8000-000000000003';

describe('OQ-332 / m11 staff permissions come from the shared-kernel list', () => {
  it('OQ-332: a known permission needs no skip; an unknown resource or a well-shaped unknown permission is skipped', () => {
    for (const p of [
      'booking:update',
      'payment.reversal:approve',
      'booking.deposit_deduction:update',
      'invoice:approve',
    ])
      expect(staffAudienceSkipReason(p), p).toBeNull();
    for (const p of ['widget:update', 'booking.widget:read', 'booking:fly', 'booking', ''])
      expect(staffAudienceSkipReason(p), p).toBe('unknown_permission');
  });

  it('OQ-332: the permission and template-key shapes are exported for the contract parity test', () => {
    expect(PERMISSION_RE.test('payment.reversal:approve')).toBe(true);
    expect(PERMISSION_RE.test('booking:fly')).toBe(false);
    expect(TEMPLATE_KEY_RE.test('booking.confirmed')).toBe(true);
    expect(TEMPLATE_KEY_RE.test('booking.Confirmed')).toBe(false);
  });
});

describe('BR-COM-02 / m12 an audience key is not a recipient key', () => {
  it('BR-COM-02: the dedupe key accepts a person recipient key; an audience key is a type error', () => {
    const person = recipientKey({ kind: 'user', userId: USER });
    expect(messageDedupeKey({ sourceEventId: EVENT, recipientKey: person, channel: 'email' })).toBe(
      `${EVENT}|user:${USER}|email`,
    );
    const audience = audienceKey({ kind: 'staff', permission: 'booking:update' });
    expect(audience).toBe('staff:booking:update');
    // Never called: these lines only have to fail the type check.
    const _typeChecks = () => {
      // @ts-expect-error an audience key never stands in for a person's recipient key (staff are expanded at intake)
      messageDedupeKey({ sourceEventId: EVENT, recipientKey: audience, channel: 'email' });
      // @ts-expect-error a staff audience has no person recipient key
      recipientKey({ kind: 'staff', permission: 'booking:update' });
      // @ts-expect-error a plain string is not a recipient key
      messageDedupeKey({ sourceEventId: EVENT, recipientKey: `user:${USER}`, channel: 'email' });
    };
    expect(typeof _typeChecks).toBe('function');
  });
});

describe('contract-tester minors: malformed ids and keys', () => {
  it('OQ-332: a user recipient needs a UUID', () => {
    expect(isRecipient({ kind: 'user', userId: 'u-1' })).toBe(false);
  });

  it('ADR-0018: upper case in a later template-key segment is refused', () => {
    expect(isTemplateKey('booking.Confirmed')).toBe(false);
    expect(isTemplateKey('booking.confirmed.Property')).toBe(false);
  });
});
