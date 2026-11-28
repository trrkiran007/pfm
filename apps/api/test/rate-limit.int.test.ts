import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEVICE, startHarness, type Harness } from './support/harness';
import { freshRateWindow } from './support/rate-window';

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ rateLimiter: true });
}, 240_000);
afterAll(async () => {
  await h?.close();
});

describe('NFR-07 rate limits on auth endpoints (full pipeline)', () => {
  it('NFR-07: the 21st sign-in attempt within a minute from one IP is 429 RATE_LIMITED with Retry-After; reads are not limited', async () => {
    const statuses: number[] = [];
    await freshRateWindow();
    for (let i = 0; i < 20; i++)
      statuses.push(
        (await h.post('/auth/login', null, { email: 'nobody@example.test', password: 'x', device: DEVICE })).status,
      );
    expect(new Set(statuses)).toEqual(new Set([401]));
    const blocked = await h
      .post('/auth/login', null, { email: 'nobody@example.test', password: 'x', device: DEVICE })
      .expect(429);
    expect(blocked.body.error).toMatchObject({ code: 'RATE_LIMITED', details: [] });
    expect(blocked.headers['retry-after']).toBe('60');
    expect(blocked.body.error.requestId).toBe(blocked.headers['x-request-id']);
    // The same budget covers OTP, refresh and invitation endpoints.
    await h.post('/auth/otp/request', null, { email: 'nobody@example.test' }).expect(429);
    await h.post('/auth/refresh', null, { refreshToken: 'x'.repeat(40) }).expect(429);
    await h.post('/invitations/accept', null, {}).expect(429);
    // GETs and non-auth routes are unaffected.
    await h.get('/health').expect(200);
    await h.get('/properties').expect(401);
  });
});
