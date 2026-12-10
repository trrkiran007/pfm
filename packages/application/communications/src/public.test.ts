import { describe, expect, it } from 'vitest';
import * as published from './public';
import { SecretMessagePurposes, isSecretMessagePurpose, type SecretMessageRequest } from './public';

/**
 * I7 slice 0 (ADR-0005, ADR-0018, OQ-331): the published interface of Communications. It holds interfaces and plain DTOs; at
 * run time only the purpose list and its guard exist. `SecretMessageCommand` is the one published command (OTP and invitation
 * delivery); its implementation arrives in slice 5.
 */
describe('ADR-0005 / OQ-331 communications public.ts', () => {
  it('ADR-0005: public.ts exports interfaces and plain DTOs; its only run-time values are the purpose list and guard', () => {
    expect(Object.keys(published).sort()).toEqual(['SecretMessagePurposes', 'isSecretMessagePurpose']);
  });

  it('OQ-331: the secret message purposes are OTP and invitation', () => {
    expect([...SecretMessagePurposes]).toEqual(['otp', 'invitation']);
    expect(isSecretMessagePurpose('otp')).toBe(true);
    expect(isSecretMessagePurpose('invitation')).toBe(true);
    for (const v of ['password_reset', 'OTP', '', null, 3]) expect(isSecretMessagePurpose(v)).toBe(false);
  });

  it('OQ-331: a secret message request names its source, purpose, destination, channel and secret', () => {
    const req: SecretMessageRequest = {
      tenantId: null,
      propertyId: null,
      sourceId: '0195f3a0-0000-7000-8000-0000000000e1',
      purpose: 'otp',
      channel: 'email',
      to: 'user@example.invalid',
      secret: '000000',
      expiresAt: '2026-12-10T10:05:00.000Z',
    };
    expect(req.channel).toBe('email');
  });
});
