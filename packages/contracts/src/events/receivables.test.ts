import { describe, expect, it } from 'vitest';
import { EVENT_TYPE_RE } from './envelope';
import {
  CollectingEntityChangedPayloadSchema,
  InvoiceCancelledPayloadSchema,
  InvoicePostedPayloadSchema,
  InvoiceSettlementChangedPayloadSchema,
  RECEIVABLES_EVENT_SCHEMAS,
  STATEMENT_EVENT_SCHEMAS,
  STATEMENT_REQUESTED_V1,
  StatementRequestedPayloadSchema,
} from './receivables';

const ID = '0195f3a0-0000-7000-8000-000000000001';

describe('RWA-01 receivables event payloads (ADR-0006, CLAUDE.md section 9)', () => {
  it('RWA-01: collecting-entity.changed.v1 carries ids and dates only, and its type follows the envelope rule', () => {
    expect(EVENT_TYPE_RE.test('receivables.collecting-entity.changed.v1')).toBe(true);
    // M3 (I4 slice 3 fix): the settlement event is registered too, so the list gains one name.
    expect(Object.keys(RECEIVABLES_EVENT_SCHEMAS).sort()).toEqual([
      'receivables.collecting-entity.changed.v1',
      'receivables.invoice.cancelled.v1',
      'receivables.invoice.posted.v1',
      'receivables.invoice.settlement-changed.v1',
    ]);
  });

  it('RWA-01: a scheduled change parses with its dates', () => {
    const p = { collectingEntityId: ID, change: 'scheduled', effectiveFrom: '2026-11-23', effectiveTo: null };
    expect(CollectingEntityChangedPayloadSchema.parse(p)).toEqual(p);
  });

  it('RWA-01 / ADR-0008: a payload with a bank, name or number field is stripped, never carried on the event', () => {
    const parsed = CollectingEntityChangedPayloadSchema.parse({
      collectingEntityId: ID,
      change: 'created',
      effectiveFrom: '2026-11-22',
      effectiveTo: null,
      legalName: 'Green Meadows Maintenance Trust',
      accountNumber: '123456789012',
    });
    expect(parsed).not.toHaveProperty('legalName');
    expect(parsed).not.toHaveProperty('accountNumber');
  });

  it('RWA-01: the schema has no personal, bank or document-number fields at all', () => {
    const keys = Object.keys(CollectingEntityChangedPayloadSchema.shape);
    expect(keys.filter((k) => /name|bank|account|ifsc|number|tax|email|phone/i.test(k))).toEqual([]);
  });

  it('RWA-01: a date that is not a calendar date is rejected', () => {
    expect(() =>
      CollectingEntityChangedPayloadSchema.parse({
        collectingEntityId: ID,
        change: 'updated',
        effectiveFrom: '2026-13-01',
        effectiveTo: null,
      }),
    ).toThrow();
  });
});

/** R4 (CLAUDE.md section 9): the invoice events carry ids, dates, paise and states only; money is digit strings of paise. */
const FORBIDDEN_FIELD = /number|name|text|description|bank|taxRegistration|gstin|email|phone|mobile/i;

describe('R4 invoice event payloads (BIL-07, BIL-09, BR-MNY-01, CLAUDE.md sections 9 and 10)', () => {
  const posted = {
    invoiceId: ID,
    accountId: ID,
    collectingEntityId: ID,
    issueDate: '2026-11-23',
    dueDate: '2026-12-08',
    subtotalMinor: '100000',
    taxMinor: '18000',
    roundOffMinor: '-40',
    totalMinor: '117960',
    state: 'posted',
  };

  it('R4: invoice.posted.v1 and invoice.cancelled.v1 are registered with their schemas', () => {
    expect(EVENT_TYPE_RE.test('receivables.invoice.posted.v1')).toBe(true);
    expect(EVENT_TYPE_RE.test('receivables.invoice.cancelled.v1')).toBe(true);
    expect(RECEIVABLES_EVENT_SCHEMAS['receivables.invoice.posted.v1']).toBe(InvoicePostedPayloadSchema);
    expect(RECEIVABLES_EVENT_SCHEMAS['receivables.invoice.cancelled.v1']).toBe(InvoiceCancelledPayloadSchema);
  });

  it('R4: a posted invoice payload parses; a negative round-off is a valid signed paise string', () => {
    expect(InvoicePostedPayloadSchema.parse(posted)).toEqual(posted);
  });

  it('R4 / BR-MNY-01: money is a digit string of paise, never a number, a decimal or a sign on the total', () => {
    for (const bad of [117960, '1179.60', '-5', '', ' 5'])
      expect(InvoicePostedPayloadSchema.safeParse({ ...posted, totalMinor: bad }).success, String(bad)).toBe(false);
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, roundOffMinor: 40 }).success).toBe(false);
  });

  it('R4 / ADR-0008: the posted payload has no number, name, description, bank or contact field at all', () => {
    const keys = Object.keys(InvoicePostedPayloadSchema.shape);
    expect(keys.filter((k) => FORBIDDEN_FIELD.test(k))).toEqual([]);
    const stripped = InvoicePostedPayloadSchema.parse({
      ...posted,
      number: 'INV/2627/000001',
      billTo: { name: 'Synthetic Resident' },
      cancelReason: 'free text',
    });
    expect(stripped).not.toHaveProperty('number');
    expect(stripped).not.toHaveProperty('billTo');
    expect(stripped).not.toHaveProperty('cancelReason');
  });

  it('R4: a cancelled payload carries the total and the state, never the reason', () => {
    const cancelled = { invoiceId: ID, accountId: ID, totalMinor: '117960', state: 'cancelled' };
    expect(InvoiceCancelledPayloadSchema.parse(cancelled)).toEqual(cancelled);
    const stripped = InvoiceCancelledPayloadSchema.parse({ ...cancelled, cancelReason: 'Synthetic reason' });
    expect(stripped).not.toHaveProperty('cancelReason');
    expect(InvoiceCancelledPayloadSchema.safeParse({ ...cancelled, state: 'posted' }).success).toBe(false);
  });

  // I4 slice 3 fix (M3, CLAUDE.md sections 5 and 9): additive fields on v1, and the settlement event that I5 will reuse.
  it('M3: invoice.posted.v1 gains optional source, creditAppliedMinor and amountDueMinor (digit strings of paise); the state stays posted', () => {
    const extended = { ...posted, source: 'ad_hoc', creditAppliedMinor: '30000', amountDueMinor: '87960' };
    expect(InvoicePostedPayloadSchema.parse(extended)).toEqual(extended);
    expect(InvoicePostedPayloadSchema.parse(posted)).toEqual(posted);
    // R1 (authorised): a recurring run posts recurring invoices, so the source admits 'recurring' on v1 (unreleased).
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, source: 'recurring' }).success).toBe(true);
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, source: 'bogus' }).success).toBe(false);
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, creditAppliedMinor: 30000 }).success).toBe(false);
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, state: 'partially_paid' }).success).toBe(false);
  });

  it('M3: invoice.settlement-changed.v1 is registered, carries ids, paise and the new state and its cause, and nothing else', () => {
    expect(EVENT_TYPE_RE.test('receivables.invoice.settlement-changed.v1')).toBe(true);
    expect(RECEIVABLES_EVENT_SCHEMAS['receivables.invoice.settlement-changed.v1']).toBe(
      InvoiceSettlementChangedPayloadSchema,
    );
    const ev = {
      invoiceId: ID,
      accountId: ID,
      state: 'posted',
      cause: 'credit_reversal',
      amountPaidMinor: '0',
      amountDueMinor: '117960',
    };
    expect(InvoiceSettlementChangedPayloadSchema.parse(ev)).toEqual(ev);
    expect(InvoiceSettlementChangedPayloadSchema.safeParse({ ...ev, cause: 'payment' }).success).toBe(false);
    expect(InvoiceSettlementChangedPayloadSchema.safeParse({ ...ev, state: 'cancelled' }).success).toBe(false);
    expect(InvoiceSettlementChangedPayloadSchema.safeParse({ ...ev, amountPaidMinor: 0 }).success).toBe(false);
    // Unknown keys are stripped, never carried: a number handed in is not on the parsed event.
    expect(InvoiceSettlementChangedPayloadSchema.parse({ ...ev, invoiceNumber: 'OPN/2627/000001' })).not.toHaveProperty(
      'invoiceNumber',
    );
    expect(Object.keys(InvoiceSettlementChangedPayloadSchema.shape).filter((k) => FORBIDDEN_FIELD.test(k))).toEqual([]);
  });
});

describe('BIL-13 receivables.statement.requested.v1 (ids and dates only, ADR-0006)', () => {
  it('BIL-13: the statement request event is named by the envelope rule and carries ids and property-local dates only', () => {
    expect(STATEMENT_REQUESTED_V1).toBe('receivables.statement.requested.v1');
    expect(EVENT_TYPE_RE.test(STATEMENT_REQUESTED_V1)).toBe(true);
    expect(Object.keys(STATEMENT_EVENT_SCHEMAS)).toEqual([STATEMENT_REQUESTED_V1]);
    const payload = {
      statementExportId: ID,
      accountId: '0195f3a0-0000-7000-8000-000000000002',
      periodFrom: '2026-04-01',
      periodTo: '2026-04-30',
    };
    expect(StatementRequestedPayloadSchema.parse(payload)).toEqual(payload);
    // No name, number, unit code or e-mail rides on the event (CLAUDE.md section 10).
    expect(StatementRequestedPayloadSchema.safeParse({ ...payload, accountName: 'Asha Rao' }).success).toBe(false);
    expect(StatementRequestedPayloadSchema.safeParse({ ...payload, periodTo: '30/04/2026' }).success).toBe(false);
    expect(StatementRequestedPayloadSchema.safeParse({ ...payload, statementExportId: 'INV/2627/000001' }).success).toBe(
      false,
    );
  });
});

