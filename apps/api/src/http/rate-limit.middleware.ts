import { API_BASE_PATH, PlatformErrorCodes, type ErrorEnvelope } from '@propsquare/contracts';
import type { RateLimiter } from '@propsquare/platform';
import type { NextFunction, Request, Response } from 'express';
import { requestIdOf } from './request-id';

/** NFR-07: 20 requests per minute per IP on sign-in, OTP and invitation endpoints. */
export function authRateLimit(limiter: RateLimiter, limit = 20, windowSeconds = 60) {
  const prefixes = [`${API_BASE_PATH}/auth/`, `${API_BASE_PATH}/invitations/`];
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !prefixes.some((p) => req.path.startsWith(p))) return next();
    const r = await limiter.hit(`auth:${req.ip ?? 'unknown'}`, limit, windowSeconds);
    if (r.allowed) return next();
    res.setHeader('retry-after', String(r.resetSeconds));
    const body: ErrorEnvelope = {
      error: {
        code: PlatformErrorCodes.RATE_LIMITED,
        message: 'Too many requests; slow down',
        details: [],
        requestId: requestIdOf(req),
      },
    };
    res.status(429).json(body);
  };
}
