import { describe, expect, it } from 'vitest';
import { identifierKey, parseIdentifier } from './identifier';
import {
  isLocked,
  LOCKOUT_POLICY,
  markVerified,
  newUser,
  PASSWORD_POLICY,
  recordFailedLogin,
  recordSuccessfulLogin,
  USER_PII_FIELDS,
  validatePassword,
  type User,
} from './user';

const T0 = new Date('2026-04-01T10:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const email = { kind: 'email', value: 'a@example.test' } as const;
const user = (): User => newUser('0193a1c2-7b4e-7c1d-9f00-0000000000a1', email, ' Asha ', null);

describe('IAM-01 parseIdentifier', () => {
  it('IAM-01: an E.164 mobile is accepted as-is', () => {
    expect(parseIdentifier({ mobile: ' +919876543210 ' })).toEqual({
      ok: true,
      value: { kind: 'mobile', value: '+919876543210' },
    });
  });

  it('IAM-01: an email is trimmed and lower-cased', () => {
    expect(parseIdentifier({ email: '  Asha.K@Example.TEST ' })).toEqual({
      ok: true,
      value: { kind: 'email', value: 'asha.k@example.test' },
    });
  });

  it.each(['9876543210', '+0123456789', '+91 98765 43210', '+12345', '+1234567890123456', 'abc'])(
    'IAM-01: mobile %s is rejected (must be E.164)',
    (m) => {
      const r = parseIdentifier({ mobile: m });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error.details).toEqual([{ field: 'mobile', message: expect.stringContaining('E.164') }]);
    },
  );

  it.each(['plain', 'a@b', '@b.test', 'a b@c.test', 'a@b.c'])('IAM-01: email %s is rejected', (e) => {
    const r = parseIdentifier({ email: e });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('IAM-01: both or neither identifier is a validation error', () => {
    const both = parseIdentifier({ mobile: '+919876543210', email: 'a@b.test' });
    expect(!both.ok && both.error.code).toBe('VALIDATION_FAILED');
    const none = parseIdentifier({});
    expect(!none.ok && none.error.details).toEqual([{ field: 'identifier', message: expect.any(String) }]);
    expect(parseIdentifier({ mobile: null, email: '' }).ok).toBe(false);
  });

  it('IAM-01: identifierKey separates kinds so an email can never collide with a mobile hash input', () => {
    expect(identifierKey(email)).toBe('email:a@example.test');
    expect(identifierKey({ kind: 'mobile', value: '+919876543210' })).toBe('mobile:+919876543210');
  });
});

describe('IAM-01 user identity', () => {
  it('IAM-01: a new user is active, unverified unless proven, one identity (email or mobile)', () => {
    const u = user();
    expect(u).toMatchObject({
      email: 'a@example.test',
      mobile: null,
      emailVerifiedAt: null,
      mobileVerifiedAt: null,
      status: 'active',
      displayName: 'Asha',
      mfaEnabled: false,
      version: 1,
    });
    const m = newUser('x', { kind: 'mobile', value: '+919876543210' }, '  ', T0);
    expect(m).toMatchObject({ mobile: '+919876543210', mobileVerifiedAt: T0, email: null, displayName: null });
  });

  it('IAM-01: markVerified stamps only the matching identifier, once', () => {
    const u = user();
    const v = markVerified(u, email, T0);
    expect(v.emailVerifiedAt).toEqual(T0);
    expect(v.version).toBe(2);
    const again = markVerified(v, email, at(5));
    expect(again.emailVerifiedAt).toEqual(T0);
    expect(markVerified(u, { kind: 'email', value: 'other@example.test' }, T0)).toBe(u);
    expect(markVerified(u, { kind: 'mobile', value: '+919876543210' }, T0)).toBe(u);
    const withMobile = { ...u, mobile: '+919876543210' };
    expect(markVerified(withMobile, { kind: 'mobile', value: '+919876543210' }, T0).mobileVerifiedAt).toEqual(T0);
  });

  it('ADM-01: user PII fields are named for audit separation', () => {
    expect(USER_PII_FIELDS).toEqual(['email', 'mobile', 'displayName']);
  });
});

describe('NFR-07 lockout policy', () => {
  it('NFR-07: policy is 10 failures in 15 minutes, locking for 15 minutes', () => {
    expect(LOCKOUT_POLICY).toEqual({ maxFailures: 10, windowMs: 900_000, lockMs: 900_000 });
  });

  it('NFR-07: failures below the threshold count but do not lock', () => {
    let u = user();
    for (let i = 1; i <= 9; i++) {
      u = recordFailedLogin(u, at(i * 0.1));
      expect(u.failedLoginCount).toBe(i);
      expect(isLocked(u, at(i * 0.1))).toBe(false);
    }
  });

  it('NFR-07: the 10th failure within the window locks for 15 minutes and resets the counter', () => {
    let u = user();
    for (let i = 0; i < 10; i++) u = recordFailedLogin(u, at(i * 0.5));
    const lockedAt = at(4.5);
    expect(u.lockedUntil).toEqual(new Date(lockedAt.getTime() + 15 * 60_000));
    expect(u.failedLoginCount).toBe(0);
    expect(u.failedLoginWindowStart).toBeNull();
    expect(isLocked(u, lockedAt)).toBe(true);
    expect(isLocked(u, at(4.5 + 14.9))).toBe(true);
    expect(isLocked(u, at(4.5 + 15))).toBe(false);
  });

  it('NFR-07: failures spread over more than 15 minutes never lock (window resets)', () => {
    let u = user();
    for (let i = 0; i < 9; i++) u = recordFailedLogin(u, at(i * 0.1));
    expect(u.failedLoginCount).toBe(9);
    u = recordFailedLogin(u, at(20)); // window started at minute 0 has expired
    expect(u.failedLoginCount).toBe(1);
    expect(u.failedLoginWindowStart).toEqual(at(20));
    expect(isLocked(u, at(20))).toBe(false);
  });

  it('NFR-07: a failure exactly at the window boundary opens a new window', () => {
    let u = recordFailedLogin(user(), T0);
    u = recordFailedLogin(u, at(15));
    expect(u.failedLoginCount).toBe(1);
  });

  it('NFR-07: a successful login clears counters and lock; a clean user is returned unchanged', () => {
    const clean = user();
    expect(recordSuccessfulLogin(clean)).toBe(clean);
    const hurt = recordFailedLogin(clean, T0);
    const ok = recordSuccessfulLogin(hurt);
    expect(ok).toMatchObject({ failedLoginCount: 0, failedLoginWindowStart: null, lockedUntil: null });
    const locked = { ...clean, lockedUntil: at(10) };
    expect(recordSuccessfulLogin(locked).lockedUntil).toBeNull();
  });

  it('NFR-07: isLocked is false when never locked', () => {
    expect(isLocked(user(), T0)).toBe(false);
  });
});

describe('NFR-07 password rules', () => {
  const ids = ['a@example.test', '+919876543210', null];

  it('NFR-07: policy is 10-128 characters', () => {
    expect(PASSWORD_POLICY).toEqual({ minLength: 10, maxLength: 128 });
  });

  it('NFR-07: a strong password is accepted', () => {
    expect(validatePassword('correct-Horse-battery-9', ids)).toEqual({ ok: true, value: 'correct-Horse-battery-9' });
    expect(validatePassword('x'.repeat(9) + 'y', ids).ok).toBe(true);
    expect(validatePassword('p'.repeat(127) + 'q', ids).ok).toBe(true);
  });

  it.each([
    ['too short', 'short-pw', 'at least 10'],
    ['too long', 'a1'.repeat(65), 'at most 128'],
    ['single repeated character', 'aaaaaaaaaaaa', 'repeat'],
    ['contains the email', 'my-a@example.test-pass', 'email or mobile'],
    ['contains the mobile without +', 'pass919876543210word', 'email or mobile'],
    ['contains the email in other case', 'A@EXAMPLE.TEST12345', 'email or mobile'],
  ])('NFR-07: %s is rejected', (_n, pw, words) => {
    const r = validatePassword(pw, ids);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(r.error.details)).toContain(words);
    }
  });

  it('NFR-07: a non-string password is rejected', () => {
    for (const bad of [undefined, null, 12345678901, {}]) {
      const r = validatePassword(bad, ids);
      expect(!r.ok && r.error.details).toEqual([{ field: 'password', message: 'is required' }]);
    }
  });
});
