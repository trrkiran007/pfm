import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import {
  SETTLEMENT_UNMATCHED_V1,
  SETTLEMENT_ALERT_EVENT_SCHEMAS,
  SettlementUnmatchedPayloadSchema,
} from '../events/receivables-p1';
import { RENDER_KINDS, renderRequestFor } from '../events/render-queue';
import { generateOpenApiDocument } from '../openapi-registry';
import { DailyCollectionsView } from './receivables-collections';
import { OnlinePaymentView } from './receivables-online';
import { PaymentDetailView } from './receivables-payments';
import {
  PatchSettlementLagBody,
  ReceiptReprintView,
  SettlementImportBody,
  SettlementImportView,
  SettlementLagView,
  SettlementLineView,
} from './receivables-p1';
import { examples } from './receivables-p1-docs';
import { codesOf, idempotencyHeaderOf, V1_ROUTES } from './routes';

/**
 * I5 slice 9 fix pass, contracts (owner rulings R3 to R7, coordinator defaults C1 to C7, 2026-11-29). Additive only: the settlement
 * outcomes awaiting_settlement and non_payment_entry, the period as settlement days, the stored lag and its routes, the 409 of a
 * re-import and the 404 of another entity, the import limit, the optional Idempotency-Key and the per-receipt cap of the copies,
 * the optional fee fields and checkout restriction of the order answer and the daily summary, method_mismatch, the receipt_copy
 * render kind and the unmatched alert event. Synthetic values only.
 */
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<
    string,
    Record<
      string,
      { responses: Record<string, unknown>; parameters?: { name: string; in: string; required?: boolean }[] }
    >
  >;
};
const ID = '0196f4e0-0000-7000-8000-0000000000c1';

describe('PAY-11 R6 R7 the outcomes and the settlement days', () => {
  it('R6 / R7: the line outcome enum gains awaiting_settlement and non_payment_entry, described', () => {
    const outcome = SettlementLineView.shape.outcome;
    for (const o of ['awaiting_settlement', 'non_payment_entry', 'missing', 'ignored'])
      expect(outcome.safeParse(o).success, o).toBe(true);
    const text = JSON.stringify(generateOpenApiDocument('0.0.0-test'));
    expect(text).toMatch(/awaiting_settlement: ours captured within the settlement lag/);
    expect(text).toMatch(/non_payment_entry: a refund, adjustment, dispute or chargeback line/);
  });

  it('R6: the import counts every outcome and names the lag it was matched with; the period is settlement days', () => {
    expect(Object.keys(SettlementImportView.shape.counts.shape)).toEqual([
      'matched',
      'amount_mismatch',
      'unknown',
      'missing',
      'duplicate_line',
      'ignored',
      'awaiting_settlement',
      'non_payment_entry',
    ]);
    expect(Object.keys(SettlementImportView.shape)).toContain('settlementLagDays');
    expect(SettlementImportView.parse(examples.importSettlementReport.response)).toBeDefined();
    expect(SettlementImportBody.shape.periodFrom.description).toMatch(/settlement day/);
    expect(SettlementImportBody.shape.periodTo.description).toMatch(/settlement day/);
    expect(route('importSettlementReport').description).toMatch(/settlement days/);
  });

  it('R6: the lag is read and changed under payment settings at the shared version, behind pay.settlement_import', () => {
    const get = route('getSettlementLag');
    const patch = route('updateSettlementLag');
    expect([get.method, get.path]).toEqual(['get', '/properties/{propertyId}/payment-settings/settlement-lag']);
    expect([patch.method, patch.path]).toEqual(['patch', '/properties/{propertyId}/payment-settings/settlement-lag']);
    for (const r of [get, patch]) {
      expect(r.description).toContain('pay.settlement_import');
      expect(codesOf(r)[404]).toEqual(expect.arrayContaining(['NOT_FOUND', 'FEATURE_DISABLED']));
      expect(r.idempotent ?? false).toBe(false);
    }
    expect(codesOf(patch)[409]).toEqual(['VERSION_CONFLICT']);
    expect(SettlementLagView.parse(examples.getSettlementLag.response)).toEqual({ settlementLagDays: 3, version: 4 });
    expect(PatchSettlementLagBody.safeParse({ version: 4, settlementLagDays: 0 }).success).toBe(true);
    for (const bad of [31, -1, 1.5])
      expect(PatchSettlementLagBody.safeParse({ version: 4, settlementLagDays: bad }).success).toBe(false);
    expect(PatchSettlementLagBody.safeParse({ settlementLagDays: 2 }).success).toBe(false);
  });
});

describe('PAY-11 C2 C3 C4 C5 the import codes', () => {
  it('C2 / C3 / C4 / C5: the import documents 409 INVALID_STATE (re-import with other parameters, used key), 404 NOT_FOUND (another entity) and 429', () => {
    const r = route('importSettlementReport');
    expect(codesOf(r)[409]).toEqual(['INVALID_STATE']);
    expect(codesOf(r)[429]).toEqual(['RATE_LIMITED']);
    expect(codesOf(r)[404]).toEqual(expect.arrayContaining(['NOT_FOUND', 'FEATURE_DISABLED']));
    expect(r.description).toMatch(/file_imported_with_other_parameters/);
    expect(r.description).toMatch(/upload_key_used/);
    expect(Object.keys(doc.paths[`${API_BASE_PATH}${r.path}`]!.post!.responses)).toEqual(
      expect.arrayContaining(['200', '201', '400', '403', '404', '409', '429']),
    );
  });
});

describe('RCT-07 C7 the copies honour an optional Idempotency-Key', () => {
  it.each(['requestReceiptReprint', 'resendReceipt'])(
    'C7: %s documents an optional Idempotency-Key and its 400 and 422 codes',
    (id) => {
      const r = route(id);
      expect(idempotencyHeaderOf(r)).toMatchObject({ name: 'Idempotency-Key', required: false });
      const header = (doc.paths[`${API_BASE_PATH}${r.path}`]!.post!.parameters ?? []).find(
        (p) => p.name.toLowerCase() === 'idempotency-key',
      );
      expect(header).toMatchObject({ in: 'header' });
      expect(header?.required ?? false).toBe(false);
      expect(codesOf(r)[400]).toEqual(['IDEMPOTENCY_KEY_INVALID']);
      expect(codesOf(r)[422]).toEqual(['IDEMPOTENCY_KEY_REUSED']);
      expect(codesOf(r)[409]).toEqual(['INVALID_STATE']);
    },
  );

  it('C7 / R3: a re-send names the per-receipt cap; the copies say the auditor reads but does not ask', () => {
    expect(route('resendReceipt').description).toMatch(/5 re-sends of one receipt an hour/);
    for (const id of ['requestReceiptReprint', 'resendReceipt'])
      expect(route(id).description).toMatch(/receipt\.copy:create/);
    expect(Object.keys(ReceiptReprintView.shape)).toContain('renderedReceiptVersion');
    expect(ReceiptReprintView.parse(examples.requestReceiptReprint.response)).toBeDefined();
  });
});

describe('PAY-09 R4 C1 the optional fee fields', () => {
  it('R4 / C1: the order answer may carry the fee line, the order amount and the checkout restriction (a method, never an amount)', () => {
    const shape = OnlinePaymentView.shape;
    for (const k of ['convenienceFee', 'orderAmountMinor', 'checkoutRestriction'] as const)
      expect(shape[k].isOptional(), k).toBe(true);
    expect(Object.keys(shape.checkoutRestriction.unwrap().shape)).toEqual(['method']);
  });

  it('R4: the daily summary may carry the day’s fee line', () => {
    expect(DailyCollectionsView.shape.convenienceFees.isOptional()).toBe(true);
    expect(DailyCollectionsView.shape.convenienceFees.unwrap().safeParse({ count: 1, amountMinor: 2360 }).success).toBe(
      true,
    );
  });

  it('C1: the review of a capture may be method_mismatch', () => {
    const block = PaymentDetailView.shape.gateway;
    expect(block.safeParse({ orderId: null, paymentId: null, captureReview: 'method_mismatch' }).success).toBe(true);
  });
});

describe('RCT-07 R5 the receipt_copy render kind', () => {
  it('R5: receivables.receipt.reprint-requested.v1 asks the render queue for a receipt_copy render of the copy', () => {
    expect(RENDER_KINDS).toContain('receipt_copy');
    const event = {
      id: '0196f4e0-0000-7000-8000-0000000000e9',
      type: 'receivables.receipt.reprint-requested.v1',
      occurredAt: '2026-11-27T10:00:00.000Z',
      tenantId: '0196f4e0-0000-7000-8000-0000000000a1',
      propertyId: '0196f4e0-0000-7000-8000-0000000000a2',
      aggregateId: ID,
      payload: { reprintId: '0196f4e0-0000-7000-8000-0000000000d1', receiptId: ID, kind: 'print' },
      traceparent: null,
    };
    expect(renderRequestFor(event)).toEqual({
      kind: 'receipt_copy',
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      subjectId: '0196f4e0-0000-7000-8000-0000000000d1',
      eventId: event.id,
    });
    expect(renderRequestFor({ ...event, payload: { receiptId: ID } })).toBeNull();
  });
});

describe('PAY-11 C6 the unmatched alert event', () => {
  it('C6: receivables.settlement.unmatched.v1 carries ids and counts only, strict, registered apart', () => {
    expect(SETTLEMENT_UNMATCHED_V1).toBe('receivables.settlement.unmatched.v1');
    expect(Object.keys(SETTLEMENT_ALERT_EVENT_SCHEMAS)).toEqual([SETTLEMENT_UNMATCHED_V1]);
    const payload = {
      importId: ID,
      collectingEntityId: ID,
      flagged: 2,
      counts: { amountMismatch: 1, unknown: 0, missing: 1, duplicateLine: 0, nonPaymentEntry: 0 },
    };
    expect(SettlementUnmatchedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(SettlementUnmatchedPayloadSchema.safeParse({ ...payload, gatewayPaymentId: 'pay_SYNTH1' }).success).toBe(
      false,
    );
    expect(SettlementUnmatchedPayloadSchema.safeParse({ ...payload, flagged: -1 }).success).toBe(false);
  });
});
