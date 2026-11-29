import { describe, expect, it } from 'vitest';
import { readFragmentToken, tokenFromHash, verifyOutcomeOf } from './verify';

const TOKEN = 'AQAbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt';

describe('RCT-08 / OQ-160 the public verification page reads its token from the fragment', () => {
  it('OQ-160: the token is the fragment (printed codes may carry spaces); none or an oversized one is no token', () => {
    expect(tokenFromHash(`#${TOKEN}`)).toBe(TOKEN);
    expect(tokenFromHash(`#${TOKEN.slice(0, 11)} ${TOKEN.slice(11, 22)} ${TOKEN.slice(22)}`)).toBe(TOKEN);
    expect(tokenFromHash(`#${encodeURIComponent(TOKEN)}`)).toBe(TOKEN);
    expect(tokenFromHash('')).toBeNull();
    expect(tokenFromHash('#')).toBeNull();
    expect(tokenFromHash(`#${'A'.repeat(300)}`)).toBeNull();
    expect(tokenFromHash('#%E0%A4%A')).toBeNull();
  });
});

describe('RCT-08 / ADR-0008 A2 the verification answer', () => {
  const body = {
    number: 'RCT/2627/000001',
    date: '2026-11-26',
    amount: { minor: 150000, currency: 'INR' },
    propertyName: 'Green Meadows',
    status: 'VALID',
  };

  it('ADR-0008 A2: a 200 shows exactly the five fields and the status; any other field is dropped', () => {
    expect(verifyOutcomeOf(200, { ...body, payer: 'Someone', id: 'x' })).toEqual({ kind: 'result', ...body });
    for (const status of ['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION'])
      expect(verifyOutcomeOf(200, { ...body, status })).toMatchObject({ kind: 'result', status });
  });

  it('RCT-08: 404 (and any malformed answer) is the single not-found message; 429 and 426 have their own; anything else is an error', () => {
    expect(verifyOutcomeOf(404, { error: { code: 'NOT_FOUND' } })).toEqual({ kind: 'not_found' });
    expect(verifyOutcomeOf(200, { ...body, status: 'UNKNOWN' })).toEqual({ kind: 'not_found' });
    expect(verifyOutcomeOf(200, { ...body, amount: { minor: 1.5, currency: 'INR' } })).toEqual({ kind: 'not_found' });
    expect(verifyOutcomeOf(429, {})).toEqual({ kind: 'rate_limited' });
    expect(verifyOutcomeOf(426, { error: { code: 'CLIENT_UPDATE_REQUIRED' } })).toEqual({ kind: 'update_required' });
    expect(verifyOutcomeOf(500, {})).toEqual({ kind: 'error' });
    expect(verifyOutcomeOf(0, null)).toEqual({ kind: 'error' });
  });
});

describe('RCT-08 / OQ-160 (architect m6) the fragment is cleared once read', () => {
  it('OQ-160: the token is read, then the fragment is replaced away with history.replaceState (path and query kept)', () => {
    const calls: unknown[][] = [];
    const win = {
      location: { hash: `#${TOKEN}`, pathname: '/verify/receipts', search: '' },
      history: { replaceState: (...args: unknown[]) => calls.push(args) },
    };
    expect(readFragmentToken(win)).toBe(TOKEN);
    expect(calls).toEqual([[null, '', '/verify/receipts']]);
  });

  it('OQ-160: with no fragment nothing is replaced; a malformed one is still cleared', () => {
    const calls: unknown[][] = [];
    const win = (hash: string) => ({
      location: { hash, pathname: '/verify/receipts', search: '?x=1' },
      history: { replaceState: (...args: unknown[]) => calls.push(args) },
    });
    expect(readFragmentToken(win(''))).toBeNull();
    expect(calls).toEqual([]);
    expect(readFragmentToken(win('#%E0%A4%A'))).toBeNull();
    expect(calls).toEqual([[null, '', '/verify/receipts?x=1']]);
  });
});
