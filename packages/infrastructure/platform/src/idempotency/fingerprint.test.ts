import { describe, expect, it } from 'vitest';
import { canonicalJson, requestFingerprint, validateIdempotencyKey } from './fingerprint';

describe('ADR-0007 request fingerprint', () => {
  it('ADR-0007: Given the same body with keys in another order, Then the canonical JSON and the fingerprint are equal', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } })).toBe(canonicalJson({ a: { c: 'x', d: [1, 2] }, b: 1 }));
    expect(requestFingerprint({ method: 'POST', route: '/bookings', body: { b: 1, a: 2 } })).toBe(
      requestFingerprint({ method: 'POST', route: '/bookings', body: { a: 2, b: 1 } }),
    );
  });

  it('ADR-0007: Given a different body, method or route, Then the fingerprint differs', () => {
    const base = requestFingerprint({ method: 'POST', route: '/bookings', body: { amenityId: 'x', headCount: 1 } });
    expect(requestFingerprint({ method: 'POST', route: '/bookings', body: { amenityId: 'x', headCount: 2 } })).not.toBe(
      base,
    );
    expect(requestFingerprint({ method: 'PUT', route: '/bookings', body: { amenityId: 'x', headCount: 1 } })).not.toBe(
      base,
    );
    expect(
      requestFingerprint({ method: 'POST', route: '/bookings/quote', body: { amenityId: 'x', headCount: 1 } }),
    ).not.toBe(base);
  });

  it('ADR-0007: Given big integer money values, Then they are serialised exactly as decimal strings', () => {
    expect(canonicalJson({ amount: 12345678901234567890n })).toBe('{"amount":"12345678901234567890"}');
  });

  it('ADR-0007: Given an absent body, Then the fingerprint is stable and defined', () => {
    expect(requestFingerprint({ method: 'POST', route: '/x', body: undefined })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('ADR-0007 Idempotency-Key validation', () => {
  it('ADR-0007: Given a UUID or a 16 to 128 character safe token, Then it is accepted and returned unchanged', () => {
    expect(validateIdempotencyKey('0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f')).toEqual({
      ok: true,
      key: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f',
    });
  });

  it('ADR-0007: Given a missing, too short or malformed key, Then IDEMPOTENCY_KEY_REQUIRED or IDEMPOTENCY_KEY_INVALID', () => {
    expect(validateIdempotencyKey(undefined)).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    expect(validateIdempotencyKey('')).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    expect(validateIdempotencyKey('short')).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' });
    expect(validateIdempotencyKey('has spaces in this key')).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' });
  });
});
