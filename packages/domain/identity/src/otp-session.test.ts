import { describe, expect, it } from 'vitest';
import { attemptOtp, canIssueOtp, isOtpPurpose, newChallenge, OTP_POLICY, OtpErrors, type OtpChallenge } from './otp';
import {
  decideRefresh,
  isSessionUsable,
  newSession,
  revokeSession,
  SESSION_POLICY,
  sessionRevoked,
  withContext,
  type RefreshTokenRecord,
  type Session,
} from './session';

const T0 = new Date('2026-04-01T10:00:00Z');
const plus = (ms: number, from = T0) => new Date(from.getTime() + ms);
const MIN = 60_000;
const DAY = 24 * 3600_000;
const challenge = (over: Partial<OtpChallenge> = {}): OtpChallenge => ({
  ...newChallenge('c1', 'idhash', 'login', 'codehash', T0),
  ...over,
});

describe('BR-ACC-03 OTP issue limit', () => {
  it('BR-ACC-03: policy is 5 minutes, 5 attempts, 5 requests per hour, 6 digits', () => {
    expect(OTP_POLICY).toEqual({ ttlMs: 300_000, maxAttempts: 5, maxRequestsPerHour: 5, digits: 6 });
  });

  it.each([0, 1, 4])('BR-ACC-03: %s recent requests may request another code', (n) => {
    expect(canIssueOtp(n).ok).toBe(true);
  });

  it.each([5, 6, 100])('BR-ACC-03: %s recent requests is RATE_LIMITED with a retry hint', (n) => {
    const r = canIssueOtp(n);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('RATE_LIMITED');
      expect(r.error.details).toEqual([{ retryAfterSeconds: 3600 }]);
    }
  });

  it('BR-ACC-03: a new challenge expires 5 minutes after issue with zero attempts', () => {
    const c = challenge();
    expect(c.expiresAt).toEqual(plus(5 * MIN));
    expect(c).toMatchObject({ attempts: 0, consumedAt: null, createdAt: T0 });
  });

  it('BR-ACC-03: purposes', () => {
    expect(isOtpPurpose('invitation')).toBe(true);
    expect(isOtpPurpose('sudo')).toBe(false);
    expect(isOtpPurpose(null)).toBe(false);
  });
});

describe('BR-ACC-03 attemptOtp', () => {
  it('BR-ACC-03: Given the right code within 5 minutes, Then it succeeds, counts the attempt and is consumed', () => {
    const o = attemptOtp(challenge(), 'login', true, plus(MIN));
    expect(o.result.ok).toBe(true);
    expect(o.challenge).toMatchObject({ attempts: 1, consumedAt: plus(MIN) });
  });

  it('BR-ACC-03: the code is valid up to but excluding the 5 minute mark', () => {
    expect(attemptOtp(challenge(), 'login', true, plus(5 * MIN - 1)).result.ok).toBe(true);
    const at5 = attemptOtp(challenge(), 'login', true, plus(5 * MIN));
    expect(!at5.result.ok && at5.result.error.code).toBe(OtpErrors.OTP_EXPIRED);
  });

  it('BR-ACC-03: an expired code fails even when it matches and does not touch the challenge', () => {
    const c = challenge();
    const o = attemptOtp(c, 'login', true, plus(6 * MIN));
    expect(!o.result.ok && o.result.error.code).toBe('OTP_EXPIRED');
    expect(o.challenge).toBe(c);
  });

  it('BR-ACC-03: a wrong code is OTP_INVALID and increments attempts', () => {
    const o = attemptOtp(challenge(), 'login', false, plus(MIN));
    expect(!o.result.ok && o.result.error.code).toBe('OTP_INVALID');
    expect(o.challenge.attempts).toBe(1);
    expect(o.challenge.consumedAt).toBeNull();
  });

  it('BR-ACC-03: 5 attempts are allowed; the 5th wrong one exhausts the challenge (OTP_ATTEMPTS_EXCEEDED)', () => {
    let c = challenge();
    const codes: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const o = attemptOtp(c, 'login', false, plus(MIN));
      codes.push(!o.result.ok ? o.result.error.code : 'ok');
      c = o.challenge;
      expect(c.attempts).toBe(i);
    }
    expect(codes).toEqual(['OTP_INVALID', 'OTP_INVALID', 'OTP_INVALID', 'OTP_INVALID', 'OTP_ATTEMPTS_EXCEEDED']);
  });

  it('BR-ACC-03: after exhaustion even the right code is refused and attempts stop growing', () => {
    const exhausted = challenge({ attempts: 5 });
    const o = attemptOtp(exhausted, 'login', true, plus(MIN));
    expect(!o.result.ok && o.result.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');
    expect(o.challenge.attempts).toBe(5);
    expect(o.challenge.consumedAt).toBeNull();
  });

  it('BR-ACC-03: the 5th attempt can still succeed when the code is right (every attempt counts, incl. success)', () => {
    const o = attemptOtp(challenge({ attempts: 4 }), 'login', true, plus(MIN));
    expect(o.result.ok).toBe(true);
    expect(o.challenge.attempts).toBe(5);
  });

  it('BR-ACC-03: a consumed challenge cannot be reused', () => {
    const first = attemptOtp(challenge(), 'login', true, plus(MIN));
    const second = attemptOtp(first.challenge, 'login', true, plus(2 * MIN));
    expect(!second.result.ok && second.result.error.code).toBe('OTP_INVALID');
    expect(second.challenge).toBe(first.challenge);
  });

  it('BR-ACC-03: a code issued for one purpose cannot be used for another', () => {
    const o = attemptOtp(challenge({ purpose: 'password_reset' }), 'login', true, plus(MIN));
    expect(!o.result.ok && o.result.error.code).toBe('OTP_INVALID');
    expect(o.challenge.attempts).toBe(0);
  });
});

const session = (over: Partial<Session> = {}): Session => ({ ...newSession('s1', 'u1', 'd1', T0), ...over });
const token = (over: Partial<RefreshTokenRecord> = {}): RefreshTokenRecord => ({
  hash: 'h',
  sessionId: 's1',
  issuedAt: T0,
  rotatedAt: null,
  ...over,
});

describe('IAM-07 sessions and refresh decisions', () => {
  it('IAM-07: ADR-0013 lifetimes: 15 min access, 30 day sliding, 90 day absolute', () => {
    expect(SESSION_POLICY).toEqual({
      accessTokenTtlSeconds: 900,
      refreshSlidingMs: 30 * DAY,
      absoluteMs: 90 * DAY,
    });
  });

  it('IAM-07: a new session is active, tenant-scoped with no context yet, with sliding and absolute expiry', () => {
    const s = newSession('s1', 'u1', 'd1', T0);
    expect(s).toMatchObject({
      status: 'active',
      tenantId: null,
      propertyId: null,
      scope: 'tenant',
      revokedReason: null,
    });
    expect(s.expiresAt).toEqual(plus(30 * DAY));
    expect(s.absoluteExpiresAt).toEqual(plus(90 * DAY));
  });

  it('IAM-07: Given the current token of an active session, Then decideRefresh rotates and slides expiry', () => {
    const now = plus(10 * DAY);
    const d = decideRefresh(token(), session(), now);
    expect(d.kind).toBe('rotate');
    if (d.kind === 'rotate') {
      expect(d.session.lastUsedAt).toEqual(now);
      expect(d.session.expiresAt).toEqual(plus(30 * DAY, now));
    }
  });

  it('IAM-07: sliding expiry is capped by the absolute expiry', () => {
    const now = plus(80 * DAY);
    const s = session({ expiresAt: plus(100 * DAY) });
    const d = decideRefresh(token(), s, now);
    expect(d.kind).toBe('rotate');
    if (d.kind === 'rotate') expect(d.session.expiresAt).toEqual(plus(90 * DAY));
  });

  it('IAM-07: an already rotated token is REUSE (family revoked), even if the session is still active', () => {
    const d = decideRefresh(token({ rotatedAt: plus(MIN) }), session(), plus(2 * MIN));
    expect(d.kind).toBe('reuse');
    if (d.kind === 'reuse') expect(d.session.id).toBe('s1');
  });

  it('IAM-07: reuse is detected even on an already revoked session', () => {
    expect(decideRefresh(token({ rotatedAt: plus(MIN) }), session({ status: 'revoked' }), plus(2 * MIN)).kind).toBe(
      'reuse',
    );
  });

  it('IAM-07: unknown session, revoked session, sliding-expired and absolute-expired sessions are rejected', () => {
    expect(decideRefresh(token(), null, T0)).toEqual({ kind: 'reject' });
    expect(decideRefresh(token(), session({ status: 'revoked' }), T0)).toEqual({ kind: 'reject' });
    expect(decideRefresh(token(), session(), plus(31 * DAY)).kind).toBe('reject');
    expect(decideRefresh(token(), session({ expiresAt: plus(200 * DAY) }), plus(91 * DAY)).kind).toBe('reject');
  });

  it('IAM-07: isSessionUsable needs active status and both expiries in the future', () => {
    expect(isSessionUsable(session(), T0)).toBe(true);
    expect(isSessionUsable(session(), plus(30 * DAY))).toBe(false);
    expect(isSessionUsable(revokeSession(session(), 'logout'), T0)).toBe(false);
  });

  it('IAM-07: revokeSession records the reason and is idempotent (first reason wins)', () => {
    const r = revokeSession(session(), 'reuse_detected');
    expect(r).toMatchObject({ status: 'revoked', revokedReason: 'reuse_detected' });
    expect(revokeSession(r, 'logout')).toBe(r);
  });

  it('IAM-06: withContext moves a session to a tenant/property or the platform console', () => {
    const s = withContext(session(), 't1', 'p1', 'tenant');
    expect(s).toMatchObject({ tenantId: 't1', propertyId: 'p1', scope: 'tenant' });
    expect(withContext(s, null, null, 'platform')).toMatchObject({
      tenantId: null,
      propertyId: null,
      scope: 'platform',
    });
  });

  it('IAM-07: sessionRevoked is the SESSION_REVOKED error', () => {
    const r = sessionRevoked();
    expect(!r.ok && r.error.code).toBe('SESSION_REVOKED');
  });
});
