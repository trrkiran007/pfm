import { createHmac } from 'node:crypto';
import type { GatewayCredentialRow } from '@propsquare/application-receivables';
import { describe, expect, it } from 'vitest';
import { ReceivablesGatewayVault } from './gateway-vault';
import {
  RazorpayGatewayError,
  RazorpayPaymentGateway,
  razorpayCheckoutSignature,
  razorpayWebhookSignature,
  readRazorpayEvent,
  readWebhookWith,
  signatureMatches,
} from './razorpay-gateway';

/**
 * I5 slice 4 (PAY-03, PAY-08, BR-PAY-09, OQ-101): Razorpay's two signatures, the minimal event, and the adapter's requests over an
 * injected fetch (no network). Synthetic secrets only.
 */
const vault = new ReceivablesGatewayVault(Buffer.alloc(32, 3));
const CREDENTIAL_ID = '0196f4e0-7777-7fff-8aaa-0000000000c1';
const KEY_SECRET = 'SYNTH-KEY-SECRET-0009';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-0009';

async function credential(): Promise<GatewayCredentialRow> {
  const sealed = await vault.seal({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET }, CREDENTIAL_ID);
  return {
    id: CREDENTIAL_ID,
    collectingEntityId: '0196f4e0-7777-7fff-8aaa-0000000000c2',
    provider: 'razorpay',
    keyId: 'rzp_test_SYNTH0009',
    ...sealed,
    status: 'live',
    replacedBy: null,
    updatedAt: new Date('2026-11-27T10:00:00Z'),
    version: 1,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('PAY-03 Razorpay signatures (infrastructure, never the domain)', () => {
  it('PAY-03: the webhook signature is HMAC-SHA256 hex of the raw body under the webhook secret', () => {
    const body = new TextEncoder().encode('{"event":"payment.captured"}');
    expect(razorpayWebhookSignature(body, WEBHOOK_SECRET)).toBe(
      createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex'),
    );
  });

  it('PAY-03: the checkout signature is HMAC-SHA256 hex of order_id|payment_id under the key secret', () => {
    expect(razorpayCheckoutSignature('order_SYNTH00000001', 'pay_SYNTH00000001', KEY_SECRET)).toBe(
      createHmac('sha256', KEY_SECRET).update('order_SYNTH00000001|pay_SYNTH00000001').digest('hex'),
    );
  });

  it('PAY-03: a missing, malformed or different signature never matches', () => {
    const good = razorpayWebhookSignature(new Uint8Array([1, 2]), WEBHOOK_SECRET);
    expect(signatureMatches(good, good)).toBe(true);
    const flipped = `${good.slice(0, 63)}${good.endsWith('0') ? '1' : '0'}`;
    for (const given of [null, '', 'xyz', good.toUpperCase(), good.slice(0, 63), flipped])
      expect(signatureMatches(good, given)).toBe(false);
  });

  it('PAY-03 / NFR-13: a reading of a body changed by one byte is invalid and keeps only the hash', () => {
    const body = new TextEncoder().encode('{"event":"payment.captured"}');
    const sig = razorpayWebhookSignature(body, WEBHOOK_SECRET);
    const tampered = new TextEncoder().encode('{"event":"payment.capturee"}');
    const r = readWebhookWith(WEBHOOK_SECRET, tampered, sig);
    expect(r.valid).toBe(false);
    expect(Object.keys(r).sort()).toEqual(['payloadHash', 'valid']);
    expect(r.payloadHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('BR-PAY-09 / ADR-0016 what is kept of a Razorpay event', () => {
  it('BR-PAY-09: the payment and order ids, amounts, currencies and statuses only; payer and instrument fields are dropped', () => {
    const raw = new TextEncoder().encode(
      JSON.stringify({
        event: 'payment.captured',
        account_id: 'acc_SYNTH0009',
        created_at: 1,
        payload: {
          payment: {
            entity: {
              id: 'pay_SYNTH00000009',
              amount: 118000,
              currency: 'INR',
              status: 'captured',
              order_id: 'order_SYNTH0000009',
              email: 'payer@example.invalid',
              contact: '+910000000000',
              vpa: 'payer@upi',
              card: { last4: '0000' },
              notes: { a: 'b' },
            },
          },
        },
      }),
    );
    const e = readRazorpayEvent(raw);
    expect(e?.payment).toEqual({
      paymentId: 'pay_SYNTH00000009',
      orderId: 'order_SYNTH0000009',
      amountMinor: 118_000n,
      currency: 'INR',
      status: 'captured',
    });
    const kept = JSON.stringify(e?.body);
    for (const gone of ['payer@example.invalid', '+910000000000', 'payer@upi', 'last4', 'notes'])
      expect(kept).not.toContain(gone);
  });

  it('PAY-03: a body that is not JSON or names no event reads as no event', () => {
    expect(readRazorpayEvent(new TextEncoder().encode('not json'))).toBeNull();
    expect(readRazorpayEvent(new TextEncoder().encode('{"payload":{}}'))).toBeNull();
    expect(readRazorpayEvent(new TextEncoder().encode('[1]'))).toBeNull();
  });
});

describe('PAY-01 / PAY-08 the adapter over an injected fetch (no network, no SDK)', () => {
  it('PAY-01: an order is POSTed with basic auth from the opened key secret, the paise as a number and our id as receipt', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const gateway = new RazorpayPaymentGateway(vault, {
      baseUrl: 'https://razorpay.invalid/v1/',
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return json(200, { id: 'order_SYNTH00000009', amount: 118000, currency: 'INR', status: 'created' });
      }) as unknown as typeof fetch,
    });
    const order = await gateway.createOrder(await credential(), {
      amountMinor: 118_000n,
      currency: 'INR',
      receipt: 'r-1',
      notes: { paymentId: 'r-1' },
    });
    expect(order).toEqual({
      orderId: 'order_SYNTH00000009',
      amountMinor: 118_000n,
      currency: 'INR',
      status: 'created',
    });
    expect(seen[0]!.url).toBe('https://razorpay.invalid/v1/orders');
    const headers = seen[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Basic ${Buffer.from(`rzp_test_SYNTH0009:${KEY_SECRET}`).toString('base64')}`);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      amount: 118000,
      currency: 'INR',
      receipt: 'r-1',
      notes: { paymentId: 'r-1' },
    });
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('PAY-03: a payment the gateway does not know is null; a refusal or a network failure throws without the body', async () => {
    const answers = [json(404, { error: 'not found' }), json(500, { error: `secret ${KEY_SECRET}` })];
    const gateway = new RazorpayPaymentGateway(vault, {
      fetch: (async () => answers.shift() ?? Promise.reject(new Error('ECONNRESET'))) as unknown as typeof fetch,
    });
    const c = await credential();
    expect(await gateway.fetchPayment(c, 'pay_SYNTH00000009')).toBeNull();
    const refused = await gateway.fetchPayment(c, 'pay_SYNTH00000009').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RazorpayGatewayError);
    expect(String((refused as Error).message)).not.toContain(KEY_SECRET);
    await expect(gateway.fetchOrder(c, 'order_SYNTH0000009')).rejects.toBeInstanceOf(RazorpayGatewayError);
  });

  it('PAY-03: the adapter verifies a webhook and a checkout signature with the credential’s own secrets', async () => {
    const gateway = new RazorpayPaymentGateway(vault, {
      fetch: (async () => json(500, {})) as unknown as typeof fetch,
    });
    const c = await credential();
    const body = new TextEncoder().encode('{"event":"payment.failed","payload":{}}');
    const ok = await gateway.readWebhook(c, body, razorpayWebhookSignature(body, WEBHOOK_SECRET));
    expect(ok.valid && ok.event?.eventType).toBe('payment.failed');
    expect((await gateway.readWebhook(c, body, razorpayWebhookSignature(body, 'OTHER-SECRET-0001'))).valid).toBe(false);
    const sig = razorpayCheckoutSignature('order_SYNTH0000009', 'pay_SYNTH00000009', KEY_SECRET);
    expect(await gateway.checkoutSignatureValid(c, 'order_SYNTH0000009', 'pay_SYNTH00000009', sig)).toBe(true);
    expect(await gateway.checkoutSignatureValid(c, 'order_SYNTH0000009', 'pay_OTHER00000009', sig)).toBe(false);
  });
});
