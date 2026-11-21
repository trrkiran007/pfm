import { InMemoryRateLimiter } from '@propsquare/platform';
import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { authRateLimit } from './rate-limit.middleware';

async function hit(mw: ReturnType<typeof authRateLimit>, method: string, path: string, ip = '10.0.0.1') {
  const next = vi.fn() as unknown as NextFunction;
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const setHeader = vi.fn();
  await mw(
    { method, path, ip, [Symbol.for('propsquare.requestId')]: 'rid' } as unknown as Request,
    { status, setHeader } as unknown as Response,
    next,
  );
  return {
    allowed: (next as unknown as ReturnType<typeof vi.fn>).mock.calls.length === 1,
    status: status.mock.calls[0]?.[0] as number | undefined,
    body: json.mock.calls[0]?.[0] as { error: { code: string } } | undefined,
    setHeader,
  };
}

describe('NFR-07 auth rate limit middleware', () => {
  it('NFR-07: 20 POSTs per minute per IP on /auth and /invitations are allowed, the 21st is 429 RATE_LIMITED with Retry-After', async () => {
    const mw = authRateLimit(new InMemoryRateLimiter());
    for (let i = 0; i < 20; i++) expect((await hit(mw, 'POST', '/api/v1/auth/login')).allowed, `#${i + 1}`).toBe(true);
    const blocked = await hit(mw, 'POST', '/api/v1/auth/otp/request');
    expect(blocked.allowed).toBe(false);
    expect(blocked.status).toBe(429);
    expect(blocked.body?.error.code).toBe('RATE_LIMITED');
    expect(blocked.setHeader).toHaveBeenCalledWith('retry-after', '60');
  });

  it('NFR-07: the budget is shared across /auth and /invitations but per IP', async () => {
    const mw = authRateLimit(new InMemoryRateLimiter());
    for (let i = 0; i < 10; i++) await hit(mw, 'POST', '/api/v1/auth/login');
    for (let i = 0; i < 10; i++) await hit(mw, 'POST', '/api/v1/invitations/accept');
    expect((await hit(mw, 'POST', '/api/v1/auth/login')).status).toBe(429);
    expect((await hit(mw, 'POST', '/api/v1/auth/login', '10.0.0.2')).allowed).toBe(true);
  });

  it('NFR-07: GETs and other paths are never limited and do not consume the budget', async () => {
    const mw = authRateLimit(new InMemoryRateLimiter());
    for (let i = 0; i < 50; i++) {
      expect((await hit(mw, 'GET', '/api/v1/auth/login')).allowed).toBe(true);
      expect((await hit(mw, 'POST', '/api/v1/properties')).allowed).toBe(true);
    }
    expect((await hit(mw, 'POST', '/api/v1/auth/login')).allowed).toBe(true);
  });

  it('NFR-07: limit and window are configurable', async () => {
    const mw = authRateLimit(new InMemoryRateLimiter(), 2, 10);
    await hit(mw, 'POST', '/api/v1/auth/login');
    await hit(mw, 'POST', '/api/v1/auth/login');
    const third = await hit(mw, 'POST', '/api/v1/auth/login');
    expect(third.status).toBe(429);
    expect(third.setHeader).toHaveBeenCalledWith('retry-after', '10');
  });
});
