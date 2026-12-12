import { describe, expect, it } from 'vitest';
import {
  MERGE_FIELDS,
  SAMPLE_MERGE_VALUES,
  catalogueEntry,
  noticeLinks,
  noticeMergeValues,
  renderTemplate,
  type NoticeFacts,
} from './index';

/**
 * I7 slice 3 (COM-05, ADR-0008, ADR-0018): the merge values of a notice at dispatch (and of an in-app item on read), built from
 * the request's template data (ids, dates, paise, codes) and the facts read at that moment through published queries (names,
 * document numbers, amenity names: fetched, never stored). Links carry ids only, never a document number.
 */
const BASE = 'https://app.propsquare.test';
const INVOICE_ID = '01950000-0000-7000-8000-000000000001';
const BOOKING_ID = '01950000-0000-7000-8000-000000000004';

const facts = (over: Partial<NoticeFacts> = {}): NoticeFacts => ({
  webBaseUrl: BASE,
  recipientName: 'Asha Example',
  property: { name: 'Sample Residency', terminology: { unit: 'Flat' } },
  tenantName: null,
  unitCode: 'A-101',
  invoice: null,
  receipt: null,
  payment: null,
  booking: null,
  ...over,
});

describe('COM-05 / ADR-0018 notice merge values', () => {
  it('COM-05: the common fields come from the facts; terminology labels fall back to the platform words', () => {
    const v = noticeMergeValues({}, facts());
    expect(v['recipient.name']).toBe('Asha Example');
    expect(v['property.name']).toBe('Sample Residency');
    expect(v['term.unit']).toBe('Flat');
    expect(v['term.member']).toBe('Member');
    expect(v['term.amenity']).toBe('Amenity');
    expect(v['term.maintenance']).toBe('Maintenance');
    expect(v['unit.code']).toBe('A-101');
  });

  it('ADR-0008: links are built from ids on the web origin, never from a document number', () => {
    const v = noticeMergeValues({ invoiceId: INVOICE_ID, bookingId: BOOKING_ID }, facts());
    expect(v['invoice.link']).toBe(`${BASE}/me/invoices/${INVOICE_ID}`);
    expect(v['booking.link']).toBe(`${BASE}/me/bookings/${BOOKING_ID}`);
    expect(noticeLinks(`${BASE}/`, { receiptId: INVOICE_ID })['receipt.link']).toBe(
      `${BASE}/me/receipts/${INVOICE_ID}`,
    );
  });

  it('BIL-06: the invoice notice renders from its data and the invoice display facts', () => {
    const v = noticeMergeValues(
      { invoiceId: INVOICE_ID, dueDate: '2026-12-15', totalMinor: '1250000' },
      facts({
        invoice: { number: 'GM/2026-27/000042', totalMinor: '1250000', balanceMinor: '450000', dueDate: '2026-12-15' },
      }),
    );
    const entry = catalogueEntry('receivables.invoice.issued')!;
    const r = renderTemplate(
      entry,
      {
        templateKey: entry.templateKey,
        channel: 'in_app',
        subject: 'Invoice {{invoice.number}} for {{term.unit}} {{unit.code}}',
        body: 'Invoice {{invoice.number}} of {{invoice.total}} is due on {{invoice.dueDate}}: {{invoice.link}}',
      },
      v,
      { timeZone: 'Asia/Kolkata' },
    );
    expect(r).toEqual({
      ok: true,
      value: {
        channel: 'in_app',
        title: 'Invoice GM/2026-27/000042 for Flat A-101',
        body: `Invoice GM/2026-27/000042 of ₹12,500.00 is due on 15-12-2026: ${BASE}/me/invoices/${INVOICE_ID}`,
      },
    });
  });

  it('BKG-10: booking times come from the data; the amenity name from the booking display facts', () => {
    const v = noticeMergeValues(
      { bookingId: BOOKING_ID, startsAt: '2026-12-20T12:30:00.000Z', endsAt: '2026-12-20T15:30:00.000Z' },
      facts({
        booking: {
          amenityName: 'Party Hall',
          startsAt: '2026-12-20T12:30:00.000Z',
          endsAt: '2026-12-20T15:30:00.000Z',
        },
      }),
    );
    expect(v['booking.amenity']).toBe('Party Hall');
    expect(v['booking.start']).toBe('2026-12-20T12:30:00.000Z');
    expect(v['booking.end']).toBe('2026-12-20T15:30:00.000Z');
  });

  it('BKG-10: the booking display facts fill the times a money notice does not carry', () => {
    const v = noticeMergeValues(
      { bookingId: BOOKING_ID, amountMinor: '50000' },
      facts({
        booking: { amenityName: 'Pool', startsAt: '2026-12-20T12:30:00.000Z', endsAt: '2026-12-20T13:30:00.000Z' },
      }),
    );
    expect(v['booking.start']).toBe('2026-12-20T12:30:00.000Z');
    expect(v['payment.amount']).toBe('50000');
  });

  it('BKG-10 / OQ-296: refund and deposit amounts map from their paise keys', () => {
    expect(noticeMergeValues({ refundMinor: '5000' }, facts())['refund.amount']).toBe('5000');
    expect(noticeMergeValues({ creditedMinor: '7000' }, facts())['refund.amount']).toBe('7000');
    const d = noticeMergeValues({ heldMinor: '500000', creditedMinor: '400000', deductedMinor: '100000' }, facts());
    expect([d['deposit.held'], d['deposit.released'], d['deposit.deducted']]).toEqual(['500000', '400000', '100000']);
  });

  it('BR-PAY-03 / RCT-05: payment and receipt facts', () => {
    const p = noticeMergeValues(
      { advanceMinor: '2500' },
      facts({ payment: { amountMinor: '9900', date: '2026-12-05' } }),
    );
    expect(p['payment.amount']).toBe('2500');
    expect(p['payment.date']).toBe('2026-12-05');
    const r = noticeMergeValues({}, facts({ receipt: { number: 'GM/RC/1', amountMinor: '9900', date: '2026-12-05' } }));
    expect([r['receipt.number'], r['receipt.amount'], r['receipt.date']]).toEqual(['GM/RC/1', '9900', '2026-12-05']);
  });

  it('BR-COM-06: the plan-limit notice carries the month and counts', () => {
    const v = noticeMergeValues(
      { usageMonth: '2026-12', limitCount: 100, totalCount: 101 },
      facts({ tenantName: 'Demo Estates' }),
    );
    expect(v['usage.month']).toBe('2026-12');
    expect(v['usage.limit']).toBe(100);
    expect(v['usage.sent']).toBe(101);
    expect(v['tenant.name']).toBe('Demo Estates');
  });

  it('COM-05: an absent fact stays absent (the renderer refuses it, never a blank)', () => {
    const v = noticeMergeValues({}, facts({ recipientName: null, unitCode: null, property: null }));
    expect(v['recipient.name']).toBeUndefined();
    expect(v['unit.code']).toBeUndefined();
    expect(v['property.name']).toBeUndefined();
    expect(v['invoice.number']).toBeUndefined();
  });

  it('CLAUDE.md section 10: a data value of the wrong shape is ignored, not passed to a template', () => {
    const v = noticeMergeValues({ invoiceId: 'not-a-uuid', totalMinor: '12.5', startsAt: 'yesterday' }, facts());
    expect(v['invoice.link']).toBeUndefined();
    expect(v['invoice.total']).toBeUndefined();
    expect(v['booking.start']).toBeUndefined();
  });
});

describe('R22 / OQ-369 the account label (COM-05: never render blank)', () => {
  const RECEIVABLES_KEYS = [
    'receivables.invoice.issued',
    'receivables.receipt.issued',
    'receivables.receipt.provisional',
    'receivables.receipt.cancelled',
    'receivables.receipt.duplicate',
    'receivables.payment.paid-meanwhile',
    'receivables.payment.failed',
    'receivables.cheque.bounced',
    'receivables.payment.reversed',
    'receivables.dues.reminder',
  ];

  it('R22 / OQ-369: {{account.label}} is a text merge field allowed on every invoice, receipt, payment and dues key', () => {
    expect(MERGE_FIELDS['account.label']).toBe('text');
    expect(SAMPLE_MERGE_VALUES['account.label']).toBe('A-101');
    for (const key of RECEIVABLES_KEYS) expect(catalogueEntry(key)?.mergeFields, key).toContain('account.label');
    // COM-05 m3: the allowlist only grows; {{unit.code}} stays allowed on a property's own override.
    for (const key of RECEIVABLES_KEYS) expect(catalogueEntry(key)?.mergeFields, key).toContain('unit.code');
  });

  it('R22 / OQ-369: the account label is the unit code when the account has a unit', () => {
    const v = noticeMergeValues({}, facts({ unitCode: 'A-101', memberNumber: 'MC-0007' }));
    expect(v['account.label']).toBe('A-101');
  });

  it('R22 / OQ-369: a member account (no unit, Meadows Club) is labelled by its member number', () => {
    const v = noticeMergeValues({}, facts({ unitCode: null, memberNumber: 'MC-0007' }));
    expect(v['account.label']).toBe('MC-0007');
    expect(v['unit.code']).toBeUndefined();
    const entry = catalogueEntry('receivables.invoice.issued')!;
    const r = renderTemplate(
      entry,
      {
        templateKey: entry.templateKey,
        channel: 'in_app',
        subject: 'Invoice for {{account.label}}',
        body: 'For {{account.label}}',
      },
      v,
      { timeZone: 'Asia/Kolkata' },
    );
    expect(r.ok && r.value.channel === 'in_app' && r.value.title).toBe('Invoice for MC-0007');
  });

  it('R22 / OQ-369: with neither a unit nor a member number the label stays absent (refused, never blank)', () => {
    const v = noticeMergeValues({}, facts({ unitCode: null, memberNumber: null }));
    expect(v['account.label']).toBeUndefined();
  });
});
