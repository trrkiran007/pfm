import { describe, expect, it } from 'vitest';
import { razorpayWebhookPath } from './receivables';

/**
 * I5 slice 1 review m6 (PAY-03, PAY-08, CLAUDE.md section 8): the route a Razorpay webhook calls is a transport shape, so it
 * is built in the contracts (used by the presentation layer), never in the application layer. Synthetic id only.
 */
const CREDENTIAL = '0196f4e0-7777-7fff-8aaa-00000000000c';
const TENANT = '0196f4e0-7777-7fff-8aaa-00000000000a';

describe('PAY-08 the webhook path of a gateway credential', () => {
  it('PAY-08 / OQ-143: the path is /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId}, keyed by the credential id', () => {
    expect(razorpayWebhookPath(TENANT, CREDENTIAL)).toBe(`/api/v1/webhooks/payments/razorpay/${TENANT}/${CREDENTIAL}`);
  });
});
