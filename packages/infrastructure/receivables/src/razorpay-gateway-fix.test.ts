import type { GatewayCredentialRow } from '@propsquare/application-receivables';
import { describe, expect, it } from 'vitest';
import { FakePaymentGateway } from './fake-payment-gateway';
import { ReceivablesGatewayVault } from './gateway-vault';
import { RazorpayPaymentGateway, readRazorpayEvent } from './razorpay-gateway';

/**
 * I5 slice 4 fix pass (OQ-141, OQ-144, OQ-146, BR-PAY-09, CLAUDE.md section 10): the wider projection of a verified event (method,
 * error code and reason, fee and tax, the captured flag and our own order reference; never contact, email, VPA, card, bank or a
 * name), the order's payments for the sweep over an injected fetch (no network), and the fake gateway echoing our order notes
 * as Razorpay does. Synthetic values only.
 */
const vault = new ReceivablesGatewayVault(Buffer.alloc(32, 4));
const CREDENTIAL_ID = '0196f4e0-7777-7fff-8aaa-0000000000d1';
const PAYMENT = '0196f4e0-7777-7fff-8aaa-0000000000d2';
const PROPERTY = '0196f4e0-7777-7fff-8aaa-0000000000d3';

async function credential(): Promise<GatewayCredentialRow> {
  const sealed = await vault.seal(
    { keySecret: 'SYNTH-KEY-SECRET-0010', webhookSecret: 'SYNTH-WEBHOOK-SECRET-0010' },
    CREDENTIAL_ID,
  );
  return {
    id: CREDENTIAL_ID,
    collectingEntityId: '0196f4e0-7777-7fff-8aaa-0000000000d4',
    provider: 'razorpay',
    keyId: 'rzp_test_SYNTH0010',
    ...sealed,
    status: 'live',
    replacedBy: null,
    updatedAt: new Date('2026-11-27T10:00:00Z'),
    version: 1,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const entity = (extra: Record<string, unknown> = {}) => ({
  id: 'pay_SYNTH00000010',
  entity: 'payment',
  amount: 118000,
  currency: 'INR',
  status: 'failed',
  order_id: 'order_SYNTH0000010',
  method: 'card',
  captured: false,
  fee: 2360,
  tax: 360,
  error_code: 'BAD_REQUEST_ERROR',
  error_reason: 'payment_failed',
  error_description: 'Synthetic description that is not kept',
  email: 'payer@example.invalid',
  contact: '+910000000000',
  vpa: 'payer@upi',
  card: { last4: '0000', name: 'Synthetic Payer' },
  bank: 'SYNTHBANK',
  bank_account: { account_number: '000000000000' },
  notes: { paymentId: PAYMENT, propertyId: PROPERTY, comment: 'Synthetic Payer Name' },
  ...extra,
});

describe('OQ-144 the stored projection of a verified event', () => {
  it('OQ-144: method, error code and reason, fee and tax, the captured flag and our order reference are kept', () => {
    const e = readRazorpayEvent(
      new TextEncoder().encode(
        JSON.stringify({
          event: 'payment.failed',
          account_id: 'acc_SYNTH0010',
          payload: { payment: { entity: entity() } },
        }),
      ),
    );
    expect(e?.body.payment).toEqual({
      id: 'pay_SYNTH00000010',
      orderId: 'order_SYNTH0000010',
      amount: 118000,
      currency: 'INR',
      status: 'failed',
      method: 'card',
      errorCode: 'BAD_REQUEST_ERROR',
      errorReason: 'payment_failed',
      fee: 2360,
      tax: 360,
      captured: false,
      orderRef: { paymentId: PAYMENT, propertyId: PROPERTY },
    });
    expect(e?.payment?.orderRef).toEqual({ paymentId: PAYMENT, propertyId: PROPERTY });
  });

  it('BR-PAY-09 / CLAUDE.md section 10: contact, email, VPA, card, bank, names and free text never reach the projection', () => {
    const e = readRazorpayEvent(
      new TextEncoder().encode(JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: entity() } } })),
    );
    const kept = JSON.stringify(e?.body);
    for (const gone of [
      'payer@example.invalid',
      '+910000000000',
      'payer@upi',
      '000000000000',
      'Synthetic Payer',
      'SYNTHBANK',
      'last4',
      'Synthetic description',
      'comment',
      'vpa',
      'email',
      'contact',
    ])
      expect(kept, gone).not.toContain(gone);
  });

  it('OQ-146: notes that are not ours (no UUID payment id, or none) give no order reference; order notes count too', () => {
    const read = (notes: unknown, order?: unknown) =>
      readRazorpayEvent(
        new TextEncoder().encode(
          JSON.stringify({
            event: 'order.paid',
            payload: {
              payment: { entity: entity({ notes, status: 'captured' }) },
              ...(order ? { order: { entity: order } } : {}),
            },
          }),
        ),
      );
    expect(read({ paymentId: 'synthetic' })?.body.payment?.orderRef).toBeNull();
    expect(read([])?.body.payment?.orderRef).toBeNull();
    const viaOrder = read(
      {},
      {
        id: 'order_SYNTH0000010',
        amount: 118000,
        currency: 'INR',
        status: 'paid',
        notes: { paymentId: PAYMENT, propertyId: PROPERTY },
      },
    );
    expect(viaOrder?.payment?.orderRef).toEqual({ paymentId: PAYMENT, propertyId: PROPERTY });
  });
});

describe('OQ-141 the payments of an order, asked by the sweep', () => {
  it('OQ-141: GET /orders/{id}/payments with basic auth; items read like any payment; 404 is null; a failure throws', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let answer: Response = json(200, {
      entity: 'collection',
      count: 2,
      items: [entity(), entity({ id: 'pay_SYNTH00000011', status: 'captured' })],
    });
    const gw = new RazorpayPaymentGateway(vault, {
      baseUrl: 'https://gateway.invalid/v1',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return answer;
      }) as unknown as typeof fetch,
    });
    const list = await gw.fetchOrderPayments(await credential(), 'order_SYNTH0000010');
    expect(calls[0]!.url).toBe('https://gateway.invalid/v1/orders/order_SYNTH0000010/payments');
    expect(calls[0]!.init.method).toBe('GET');
    expect(list?.map((p) => [p.paymentId, p.status])).toEqual([
      ['pay_SYNTH00000010', 'failed'],
      ['pay_SYNTH00000011', 'captured'],
    ]);
    answer = json(404, {});
    expect(await gw.fetchOrderPayments(await credential(), 'order_SYNTH0000010')).toBeNull();
    answer = json(500, { error: 'x' });
    await expect(gw.fetchOrderPayments(await credential(), 'order_SYNTH0000010')).rejects.toThrow();
  });

  it('OQ-141 / OQ-146: the fake keeps the order notes, lists the order’s attempts and echoes the notes on each payment', async () => {
    const gw = new FakePaymentGateway(vault);
    const cred = await credential();
    const order = await gw.createOrder(cred, {
      amountMinor: 118_000n,
      currency: 'INR',
      receipt: PAYMENT,
      notes: { paymentId: PAYMENT, propertyId: PROPERTY },
    });
    const failed = await gw.checkout(order.orderId, { status: 'failed' });
    const paid = await gw.checkout(order.orderId);
    expect(failed.payment.orderRef).toEqual({ paymentId: PAYMENT, propertyId: PROPERTY });
    const list = await gw.fetchOrderPayments(cred, order.orderId);
    expect(list?.map((p) => p.paymentId)).toEqual([failed.payment.paymentId, paid.payment.paymentId]);
    expect(await gw.fetchOrderPayments(cred, 'order_UNKNOWN00001')).toBeNull();
    const d = gw.webhook('payment.captured', paid.payment, 'SYNTH-WEBHOOK-SECRET-0010');
    const read = readRazorpayEvent(d.rawBody);
    expect(read?.payment?.orderRef).toEqual({ paymentId: PAYMENT, propertyId: PROPERTY });
  });
});
