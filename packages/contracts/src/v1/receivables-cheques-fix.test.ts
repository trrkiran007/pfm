import { describe, expect, it } from 'vitest';
import {
  CHEQUE_BOUNCE_CHARGE_SKIPPED_V1,
  CHEQUE_ALERT_EVENT_SCHEMAS,
  CHEQUE_EVENT_SCHEMAS,
  ChequeBounceChargeSkippedPayloadSchema,
  ChequeBouncedPayloadSchema,
  parseEventPayloadLeniently,
  PaymentSucceededPayloadSchema,
  ReceiptCancelledPayloadSchema,
  ReceiptIssuedPayloadSchema,
} from '../events/receivables';
import { ChequeStatusBody, PaymentView } from './receivables-payments';
import { examples } from './receivables-payments-docs';
import { V1_ROUTES } from './routes';

/**
 * I5 slice 3 fix pass, contracts (OQ-126 to OQ-131, OQ-133, ADR-0006, ADR-0008, architect M3, M4, contract-tester gaps): the
 * event v1 contracts settled before the tag (the realisation marker and posting date, the receipt version, the widened
 * cancellation cause, the credit a bounce reversed, the bounce-charge alert), lenient consumer parsing, the waiver on the
 * bounce body, the split outcome labels and the duplicate cheque warning in the views, and the route documentation.
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const succeeded = {
  paymentId: ID,
  accountId: ID,
  collectingEntityId: ID,
  channel: 'offline',
  mode: 'cheque',
  paymentDate: '2026-11-20',
  amountMinor: '150000',
  allocatedMinor: '118000',
  advanceMinor: '32000',
  allocations: [{ invoiceId: ID, amountMinor: '118000', state: 'paid' }],
  receiptId: ID,
  realisation: 'subject_to_realisation',
  postedOn: '2026-11-23',
};
const cancelled = {
  receiptId: ID,
  paymentId: ID,
  accountId: ID,
  state: 'cancelled',
  amountMinor: '150000',
  cancelledOn: '2026-11-29',
  cause: 'payment_reversed',
  receiptVersion: 3,
};

describe('OQ-128 the payment and receipt event v1 contracts', () => {
  it('OQ-128: payment.succeeded.v1 requires its realisation (final or subject_to_realisation) and its posting date', () => {
    expect(PaymentSucceededPayloadSchema.parse(succeeded)).toEqual(succeeded);
    expect(PaymentSucceededPayloadSchema.safeParse({ ...succeeded, realisation: 'final' }).success).toBe(true);
    for (const drop of ['realisation', 'postedOn']) {
      const { [drop]: _gone, ...rest } = succeeded as Record<string, unknown>;
      expect(PaymentSucceededPayloadSchema.safeParse(rest).success, drop).toBe(false);
    }
    expect(PaymentSucceededPayloadSchema.safeParse({ ...succeeded, realisation: 'provisional' }).success).toBe(false);
  });

  it('OQ-128: the receipt events carry the receipt version (a positive integer)', () => {
    const issued = {
      receiptId: ID,
      paymentId: ID,
      accountId: ID,
      state: 'issued',
      amountMinor: '150000',
      issueDate: '2026-11-26',
      receiptVersion: 2,
    };
    expect(ReceiptIssuedPayloadSchema.parse(issued)).toEqual(issued);
    expect(ReceiptCancelledPayloadSchema.parse(cancelled)).toEqual(cancelled);
    for (const v of [undefined, 0, 1.5, '2'])
      expect(ReceiptIssuedPayloadSchema.safeParse({ ...issued, receiptVersion: v }).success, String(v)).toBe(false);
  });

  it('OQ-128: receipt.cancelled.v1 is caused by a bounced cheque or a reversed payment, nothing else', () => {
    expect(ReceiptCancelledPayloadSchema.safeParse({ ...cancelled, cause: 'cheque_bounced' }).success).toBe(true);
    expect(ReceiptCancelledPayloadSchema.safeParse({ ...cancelled, cause: 'staff_cancelled' }).success).toBe(false);
  });

  it('OQ-126: cheque.bounced.v1 carries the credit of the lot reversed first and the invoices it had paid', () => {
    const bounced = {
      paymentId: ID,
      accountId: ID,
      collectingEntityId: ID,
      bouncedOn: '2026-11-29',
      amountMinor: '250000',
      moneyReversed: true,
      reversedMinor: '236000',
      advanceReversedMinor: '14000',
      invoices: [{ invoiceId: ID, amountMinor: '118000', state: 'posted' }],
      receiptId: ID,
      bounceChargeInvoiceId: null,
      creditReversedMinor: '14000',
      creditInvoices: [{ invoiceId: ID, amountMinor: '14000', state: 'partially_paid' }],
    };
    expect(ChequeBouncedPayloadSchema.parse(bounced)).toEqual(bounced);
    const { creditInvoices: _c, ...withoutInvoices } = bounced;
    expect(ChequeBouncedPayloadSchema.safeParse(withoutInvoices).success).toBe(false);
  });

  it('OQ-127 / OQ-133: cheque.bounce-charge-skipped.v1 is registered, strict, and carries ids, the outcome and a code only', () => {
    expect(CHEQUE_BOUNCE_CHARGE_SKIPPED_V1).toBe('receivables.cheque.bounce-charge-skipped.v1');
    expect(CHEQUE_ALERT_EVENT_SCHEMAS[CHEQUE_BOUNCE_CHARGE_SKIPPED_V1]).toBe(ChequeBounceChargeSkippedPayloadSchema);
    expect(Object.keys(CHEQUE_EVENT_SCHEMAS)).not.toContain(CHEQUE_BOUNCE_CHARGE_SKIPPED_V1);
    const skipped = {
      paymentId: ID,
      accountId: ID,
      outcome: 'charge_not_postable',
      errorCode: 'TAX_REGISTRATION_REQUIRED',
    };
    expect(ChequeBounceChargeSkippedPayloadSchema.parse(skipped)).toEqual(skipped);
    for (const outcome of ['charge_head_inactive', 'unit_not_billable', 'member_archived', 'party_mismatch'])
      expect(ChequeBounceChargeSkippedPayloadSchema.safeParse({ ...skipped, outcome, errorCode: null }).success).toBe(
        true,
      );
    for (const outcome of ['charged', 'none', 'waived'])
      expect(ChequeBounceChargeSkippedPayloadSchema.safeParse({ ...skipped, outcome }).success, outcome).toBe(false);
    expect(ChequeBounceChargeSkippedPayloadSchema.safeParse({ ...skipped, reason: 'Funds insufficient' }).success).toBe(
      false,
    );
  });

  it('OQ-128: a consumer parses leniently: unknown keys are ignored at any depth, a missing or malformed field still fails', () => {
    const later = {
      ...succeeded,
      addedLater: 'x',
      allocations: [{ ...succeeded.allocations[0], addedLater: 1 }],
    };
    expect(PaymentSucceededPayloadSchema.safeParse(later).success).toBe(false);
    const parsed = parseEventPayloadLeniently(PaymentSucceededPayloadSchema, later);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual(succeeded);
    expect(parseEventPayloadLeniently(PaymentSucceededPayloadSchema, { ...later, amountMinor: 1 }).success).toBe(false);
  });
});

describe('OQ-131 / OQ-133 / OQ-130 the cheque status body and the views', () => {
  it('OQ-131: a bounce may carry waiveCharge (a boolean); anything else is refused', () => {
    const body = { version: 2, status: 'bounced', date: '2026-11-29', reason: 'Funds insufficient' };
    expect(ChequeStatusBody.safeParse({ ...body, waiveCharge: true }).success).toBe(true);
    expect(ChequeStatusBody.safeParse({ ...body, waiveCharge: false }).success).toBe(true);
    expect(ChequeStatusBody.safeParse({ ...body, waiveCharge: 'yes' }).success).toBe(false);
  });

  it('OQ-127 / OQ-131 / OQ-133: the history names every bounce-charge outcome', () => {
    const history = (PaymentView.shape.cheque.unwrap().shape as Record<string, unknown>).history as {
      element: { shape: { bounceChargeOutcome: { unwrap: () => { options: string[] } } } };
    };
    expect(history.element.shape.bounceChargeOutcome.unwrap().options).toEqual([
      'none',
      'charged',
      'charge_head_inactive',
      'unit_not_billable',
      'member_archived',
      'party_mismatch',
      'charge_not_postable',
      'waived',
    ]);
  });

  it('OQ-130: a recorded cheque may carry a duplicateCheque warning with the matching payment ids', () => {
    expect(Object.keys(PaymentView.shape)).toContain('duplicateCheque');
  });
});

describe('contract-tester gaps: the route documentation', () => {
  const route = (op: string) => V1_ROUTES.find((r) => r.operationId === op)!;

  it('PAY-04: the record route summary names the cheque among the offline modes', () => {
    expect(route('recordOfflinePayment').summary).toMatch(/cheque/i);
  });

  it('OQ-126: the cheque status route documents the reversal of the lot’s applied credit, not a refusal', () => {
    const d = route('changeChequeStatus').description ?? '';
    expect(d).not.toContain('advance_applied');
    expect(d).toMatch(/OQ-126/);
    expect(d).toMatch(/OQ-127/);
    expect(d).toMatch(/waiveCharge/);
  });

  it('OQ-127: a bounce no longer answers the bounce charge’s posting refusals; the settings save answers TAX_REGISTRATION_REQUIRED', () => {
    const codes = Object.values(route('changeChequeStatus').codes ?? {}).flat();
    expect(codes).not.toContain('TAX_REGISTRATION_REQUIRED');
    expect(codes).not.toContain('NUMBER_SERIES_EXHAUSTED');
    expect((route('updatePaymentSettings').codes ?? {})[422]).toContain('TAX_REGISTRATION_REQUIRED');
  });

  it('API-07: the upload route answers 429 when limited; its example key names a tenant, then the property', () => {
    expect(route('requestPaymentInstrumentUpload').errors).toContain(429);
    const key = (examples.requestPaymentInstrumentUpload.response as { key: string }).key;
    const [, tenant, property] = key.split('/');
    expect(tenant).not.toBe(property);
  });
});
