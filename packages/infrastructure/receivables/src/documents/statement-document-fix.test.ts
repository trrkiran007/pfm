import { describe, expect, it } from 'vitest';
import { renderStatementHtml, type StatementDocumentView } from './statement-document';

/**
 * I6 slice 5 fix pass (OQ-271 / owner ruling R23, F9, BIL-13): the statement PDF names each ledger entry type in words, a
 * booking refund included, instead of its code; a type it does not know is still shown (its code), never dropped.
 */
const line = (seq: number, entryType: string) => ({
  seq,
  businessDate: '2026-12-02',
  entryType,
  balanceDeltaMinor: 0,
  advanceDeltaMinor: 588500,
  runningBalanceMinor: 0,
  runningAdvanceMinor: 588500,
});
const view = (types: string[]): StatementDocumentView => ({
  exportId: '0195f3a0-0000-7000-8000-0000000018d1',
  from: '2026-12-01',
  to: '2026-12-31',
  issuerName: 'Synthetic Trust',
  propertyName: 'Synthetic Meadows',
  accountLabel: 'Unit R-1',
  opening: { balanceMinor: 0, advanceMinor: 0 },
  lines: types.map((t, i) => line(i + 1, t)),
  closing: { balanceMinor: 0, advanceMinor: 588500 },
});

describe('OQ-271 (R23) the statement PDF names entry types in words', () => {
  it('OQ-271: a booking_refund line reads "Booking refund", never its code', () => {
    const html = renderStatementHtml(view(['booking_refund']));
    expect(html).toContain('<td>Booking refund</td>');
    expect(html).not.toContain('booking_refund');
  });

  it('BIL-13: every ledger entry type has its words (as the web statement pages say them)', () => {
    const words: Record<string, string> = {
      opening_due: 'Opening due',
      opening_advance: 'Opening advance',
      invoice_posted: 'Invoice',
      invoice_cancelled: 'Invoice cancelled',
      credit_applied: 'Credit applied',
      credit_reversed: 'Credit reversed',
      payment_received: 'Payment received',
      payment_reversed: 'Payment reversed',
      cheque_bounced: 'Cheque bounced',
      allocation_cleared: 'Cheque cleared',
      booking_refund: 'Booking refund',
    };
    const html = renderStatementHtml(view(Object.keys(words)));
    for (const w of Object.values(words)) expect(html).toContain(`<td>${w}</td>`);
  });

  it('BIL-13: a type the document does not know is shown by its code (escaped), never dropped', () => {
    const html = renderStatementHtml(view(['later_type<x>']));
    expect(html).toContain('<td>later_type&lt;x&gt;</td>');
  });
});
