import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as app from './index';

/**
 * I5 slice 1 review m6 (CLAUDE.md sections 4 and 8): the application layer returns the credential id; the webhook route shape
 * (`/api/v1/webhooks/payments/razorpay/{credentialId}`) is built by the presentation layer from the contracts. No transport
 * path is written in an application source file.
 */
describe('PAY-08 the webhook path is not an application concern', () => {
  it('PAY-08: the application exports no webhook path builder', () => {
    expect('webhookPathOf' in app).toBe(false);
  });

  it('PAY-08: no application source file names an /api/v1 route', () => {
    const dir = __dirname;
    const offenders = readdirSync(dir)
      .filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))
      .filter((n) => readFileSync(join(dir, n), 'utf8').includes('/api/v1/'));
    expect(offenders).toEqual([]);
  });
});
