import { describe, expect, expectTypeOf, it } from 'vitest';
import * as published from './public';
import {
  SecretMessagePurposes,
  isSecretMessagePurpose,
  type SecretMessageCommand,
  type SecretMessageOutcome,
  type SecretMessageRequest,
} from './public';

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

  it('OQ-343: a tenantless request (a sign-in OTP) leaves no message row, so its outcome carries no message id', () => {
    // Type-level: checked by tsc on this file (tsconfig.test.json), not at run time.
    expectTypeOf<SecretMessageRequest['tenantId']>().toEqualTypeOf<string | null>();
    expectTypeOf<Extract<SecretMessageOutcome, { messageId: null }>>().toEqualTypeOf<{
      readonly status: 'sent';
      readonly messageId: null;
    }>();
    expectTypeOf<Extract<SecretMessageOutcome, { messageId: string }>['status']>().toEqualTypeOf<
      'sent' | 'duplicate'
    >();
    expectTypeOf<SecretMessageCommand['send']>().returns.resolves.toEqualTypeOf<SecretMessageOutcome>();
  });
});
