import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { MessagingWebhookParams, MessagingWebhookReceipt } from './communications';
import { V1_ROUTES } from './routes';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018, OQ-333, R12): the provider status webhook contract. Appended after the slice 3 routes,
 * unauthenticated and exempt from the client-version check, documented with its stable codes (401 for a bad signature) and a
 * synthetic example; the answer carries only how many callbacks were received.
 */
describe('COM-07 / COM-15 POST /webhooks/messaging/{provider} contract', () => {
  const route = V1_ROUTES.find((r) => r.operationId === 'receiveMessagingWebhook');

  it('R12: appended right after the slice 3 routes (getPropertyMessage), as the last route', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === 'getPropertyMessage');
    expect(V1_ROUTES[at + 1]?.operationId).toBe('receiveMessagingWebhook');
    expect(V1_ROUTES.at(-1)?.operationId).toBe('receiveMessagingWebhook');
  });

  it('ADR-0018: unauthenticated, client-version exempt, POST on /webhooks/messaging/{provider}', () => {
    expect(route).toMatchObject({
      method: 'post',
      path: '/webhooks/messaging/{provider}',
      auth: false,
      clientVersionExempt: true,
      tag: 'communications',
    });
  });

  it('OQ-333: the documented codes: 400 VALIDATION_FAILED, 401 MESSAGING_WEBHOOK_SIGNATURE_INVALID, 404 NOT_FOUND, 429 RATE_LIMITED', () => {
    expect(route?.codes).toEqual({
      400: ['VALIDATION_FAILED'],
      401: ['MESSAGING_WEBHOOK_SIGNATURE_INVALID'],
      404: ['NOT_FOUND'],
      429: ['RATE_LIMITED'],
    });
    const op = (
      generateOpenApiDocument('0.0.0-test').paths as Record<
        string,
        Record<string, { responses: Record<string, unknown> }>
      >
    )['/api/v1/webhooks/messaging/{provider}']?.post;
    expect(Object.keys(op?.responses ?? {}).sort()).toEqual(['200', '400', '401', '404', '413', '429']);
    expect(JSON.stringify(op)).toContain('MESSAGING_WEBHOOK_SIGNATURE_INVALID');
  });

  it('COM-07: the provider is any short string (an unknown one is 404 at the server, not 400); the receipt is a count only', () => {
    expect(MessagingWebhookParams.parse({ provider: 'ses' })).toEqual({ provider: 'ses' });
    expect(MessagingWebhookParams.safeParse({ provider: 'twilio' }).success).toBe(true);
    expect(MessagingWebhookParams.safeParse({ provider: '' }).success).toBe(false);
    expect(MessagingWebhookReceipt.parse({ received: 2 })).toEqual({ received: 2 });
    expect(MessagingWebhookReceipt.safeParse({ received: 1, tenantId: 'x' }).success).toBe(false);
  });

  it('COM-07: the example is synthetic and carries no address or number', () => {
    const text = JSON.stringify(route?.examples);
    expect(text).not.toMatch(/@|\+91/);
  });
});
