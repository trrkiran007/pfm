import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { clientVersionMiddleware } from './client-version';

function call(path: string, version: string | undefined, minimum = '1.2.0') {
  const next = vi.fn() as unknown as NextFunction;
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const req = {
    path,
    header: (name: string) => (name.toLowerCase() === 'x-client-version' ? version : undefined),
    [Symbol.for('propsquare.requestId')]: 'rid',
  } as unknown as Request;
  clientVersionMiddleware(minimum)(req, { status } as unknown as Response, next);
  return {
    next,
    status: status.mock.calls[0]?.[0] as number | undefined,
    body: json.mock.calls[0]?.[0] as { error: { code: string } } | undefined,
  };
}

describe('H-4 webhooks bypass the client-version check', () => {
  it('H-4 / OQ-143 (D4, m8): the versioned /api/v1/webhooks/ paths are exempt too, however old the client', () => {
    for (const v of ['0.0.1', 'banana', undefined]) {
      const r = call(
        '/api/v1/webhooks/payments/razorpay/0193a1c2-7b4e-7c1d-9f00-0000000000a0/0193a1c2-7b4e-7c1d-9f00-0000000000a1',
        v,
      );
      expect(r.next, String(v)).toHaveBeenCalledOnce();
      expect(r.status).toBeUndefined();
    }
    expect(call('/api/v1/webhooksx/a', '0.0.1').status).toBe(426);
  });

  it.each(['0.0.1', 'banana', '', '1.1.9'])(
    'H-4: /webhooks/payments/razorpay/{id} passes for client version "%s"',
    (v) => {
      const r = call('/webhooks/payments/razorpay/0193a1c2-7b4e-7c1d-9f00-0000000000a1', v);
      expect(r.next).toHaveBeenCalledOnce();
      expect(r.status).toBeUndefined();
    },
  );

  it('H-4: /webhooks/messaging/{provider} passes too, with or without the header', () => {
    expect(call('/webhooks/messaging/twilio', '0.0.1').next).toHaveBeenCalledOnce();
    expect(call('/webhooks/messaging/twilio', undefined).next).toHaveBeenCalledOnce();
  });

  it('H-4: only paths UNDER /webhooks/ are exempt (look-alike prefixes are not)', () => {
    for (const p of ['/webhooks', '/webhooksx/a', '/x/webhooks/a']) {
      const r = call(p, '0.0.1');
      expect(r.status, p).toBe(426);
    }
  });
});

describe('API-05 client version middleware', () => {
  it('API-05: health is exempt for any version, other versioned routes are not', () => {
    expect(call('/api/v1/health', '0.0.1').next).toHaveBeenCalledOnce();
    expect(call('/api/v1/health', 'banana').next).toHaveBeenCalledOnce();
    expect(call('/api/v1/health/ready', '0.0.1').status).toBe(426);
  });

  it('API-05: below the minimum is 426 CLIENT_UPDATE_REQUIRED, malformed is 400, missing is allowed, equal and newer pass', () => {
    const old = call('/api/v1/properties', '1.1.9');
    expect(old.status).toBe(426);
    expect(old.body?.error.code).toBe('CLIENT_UPDATE_REQUIRED');
    expect(call('/api/v1/properties', 'banana').status).toBe(400);
    expect(call('/api/v1/properties', undefined).next).toHaveBeenCalledOnce();
    expect(call('/api/v1/properties', '1.2.0').next).toHaveBeenCalledOnce();
    expect(call('/api/v1/properties', '1.10.0').next).toHaveBeenCalledOnce();
    expect(call('/api/v1/properties', '2.0.0-rc.1').next).toHaveBeenCalledOnce();
  });

  it('API-05: a malformed configured minimum fails at startup', () => {
    expect(() => clientVersionMiddleware('latest')).toThrow(/semver/);
  });
});
