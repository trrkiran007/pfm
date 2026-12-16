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

  // A15 (R34): the in-person share route of the slice 5 fix pass is appended after it (R12); it stays right after slice 3's.
  // A15 (R12, I7 slice 6): slice 6 appends its routes after shareInvitation, so "only shareInvitation follows" became "shareInvitation
  // follows next, and every later route comes after it" (presence plus relative order).
  it('R12: appended right after the slice 3 routes (getPropertyMessage); only later slices follow it', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === 'getPropertyMessage');
    expect(V1_ROUTES[at + 1]?.operationId).toBe('receiveMessagingWebhook');
    expect(V1_ROUTES[at + 2]?.operationId).toBe('shareInvitation');
    expect(V1_ROUTES.slice(at + 3).map((r) => r.operationId)).not.toContain('receiveMessagingWebhook');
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

describe('R34 (M5) POST /tenant/invitations/{invitationId}/share contract', () => {
  // A15 (R12, I7 slice 6): "the last route" became "right after the webhook route" (slice 6 appends after it).
  it('R12 / R34: appended right after the webhook route; authenticated; the version body; 400, 403, 404, 409 documented', () => {
    const at = V1_ROUTES.findIndex((r) => r.operationId === 'receiveMessagingWebhook');
    const share = V1_ROUTES[at + 1]!;
    expect(share.operationId).toBe('shareInvitation');
    expect(share).toMatchObject({ method: 'post', path: '/tenant/invitations/{invitationId}/share', auth: true });
    // A15 (R68): a fresh link counts against the hourly issuance limits, so 429 RATE_LIMITED is documented too.
    expect(share.errors).toEqual([400, 403, 404, 409, 429]);
    expect(share.body?.safeParse({ version: 1 }).success).toBe(true);
    expect(share.body?.safeParse({ version: 0 }).success).toBe(false);
    expect(share.body?.safeParse({ version: 1, token: 'x' }).success).toBe(false);
  });
});
