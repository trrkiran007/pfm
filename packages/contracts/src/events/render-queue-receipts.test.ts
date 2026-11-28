import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from './envelope';
import { RECEIPT_CANCELLED_V1, RECEIPT_ISSUED_V1 } from './receivables';
import { RENDER_KINDS, RenderRequestSchema, renderRequestFor } from './render-queue';

const TENANT = '0195f3a0-0000-7000-8000-0000000000b1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000b2';
const RECEIPT = '0195f3a0-0000-7000-8000-0000000000b3';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000b4';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000b5';
const EVENT = '0195f3a0-0000-7000-8000-0000000000b6';

const envelope = (type: string, payload: Record<string, unknown>): EventEnvelope => ({
  id: EVENT,
  type,
  occurredAt: '2026-11-27T10:00:00.000Z',
  tenantId: TENANT,
  propertyId: PROPERTY,
  aggregateId: RECEIPT,
  payload,
  traceparent: null,
});

/**
 * I5 slice 6 (RCT-01, RCT-06, OQ-128; ADR-0006): a receipt issued (provisional or issued, so a cheque clearing renders again)
 * or cancelled asks the render queue for a render of that receipt. The job names the receipt by its id; the processor renders
 * the receipt's current state, never the state named by the event.
 */
describe('RCT-01 render requests of receipt events', () => {
  it('RCT-01: the render kinds gain receipt_issued and receipt_cancelled (appended)', () => {
    expect([...RENDER_KINDS]).toEqual([
      'invoice_posted',
      'invoice_cancelled',
      'statement',
      'receipt_issued',
      'receipt_cancelled',
      // I5 slice 9 fix (owner ruling R5): a duplicate copy, its own lower-priority kind (appended).
      'receipt_copy',
    ]);
  });

  it('RCT-01: receipt.issued.v1 (issued or provisional) asks for a receipt_issued render of the receipt', () => {
    for (const state of ['issued', 'provisional'])
      expect(
        renderRequestFor(
          envelope(RECEIPT_ISSUED_V1, {
            receiptId: RECEIPT,
            paymentId: PAYMENT,
            accountId: ACCOUNT,
            state,
            amountMinor: '100',
            issueDate: '2026-11-27',
            receiptVersion: 1,
          }),
        ),
      ).toEqual({ kind: 'receipt_issued', tenantId: TENANT, propertyId: PROPERTY, subjectId: RECEIPT, eventId: EVENT });
  });

  it('RCT-06: receipt.cancelled.v1 asks for a receipt_cancelled render of the receipt', () => {
    expect(
      renderRequestFor(
        envelope(RECEIPT_CANCELLED_V1, {
          receiptId: RECEIPT,
          paymentId: PAYMENT,
          accountId: ACCOUNT,
          state: 'cancelled',
          amountMinor: '100',
          cancelledOn: '2026-11-27',
          cause: 'payment_reversed',
          receiptVersion: 2,
        }),
      ),
    ).toEqual({
      kind: 'receipt_cancelled',
      tenantId: TENANT,
      propertyId: PROPERTY,
      subjectId: RECEIPT,
      eventId: EVENT,
    });
  });

  it('ADR-0008: a receipt event without a receipt id asks for nothing; the request keeps ids and a kind only', () => {
    expect(renderRequestFor(envelope(RECEIPT_ISSUED_V1, { number: 'RCT/2627/000001' }))).toBeNull();
    const ok = { kind: 'receipt_issued', tenantId: TENANT, propertyId: PROPERTY, subjectId: RECEIPT, eventId: EVENT };
    expect(RenderRequestSchema.safeParse(ok).success).toBe(true);
    expect(RenderRequestSchema.safeParse({ ...ok, kind: 'receipt_cancelled' }).success).toBe(true);
    expect(RenderRequestSchema.safeParse({ ...ok, number: 'RCT/2627/000001' }).success).toBe(false);
    expect(RenderRequestSchema.safeParse({ ...ok, token: 'AbCdEfGhIjKlMnOpQrSt_-' }).success).toBe(false);
  });
});
