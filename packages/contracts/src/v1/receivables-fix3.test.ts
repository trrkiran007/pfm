import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';

/**
 * I4 slice 7 fix pass 3, m9 (contracts): the consumer documents name their closed value sets (the statement line's ledger
 * entry types and the consumer invoice's settlement states) and the PDF link documents the property query it parses.
 */
const doc = generateOpenApiDocument('0.0.0-test');
type Schema = { properties?: Record<string, { enum?: string[]; description?: string }> };
const schemas = (doc.components as unknown as { schemas: Record<string, Schema> }).schemas;

describe('m9 (fix 3, BIL-13, BR-BIL-06): closed value sets of the consumer documents', () => {
  it('m9: StatementLine.entryType is the ledger entry types, nothing else', () => {
    expect(schemas.StatementLine!.properties!.entryType!.enum).toEqual([
      'opening_due',
      'opening_advance',
      'invoice_posted',
      'invoice_cancelled',
      'credit_applied',
      'credit_reversed',
      // OQ-117 (I5 slice 2 fix pass): the payment entry types, appended; the values above are unchanged.
      'payment_received',
      'payment_reversed',
      'cheque_bounced',
      'allocation_cleared',
      // OQ-271 (owner ruling R23, I6 slice 5 fix F9): a booking refund credited as a lot, appended.
      'booking_refund',
      'deposit_released',
    ]);
  });

  it('m9: ConsumerInvoice.status is the settlement states a consumer can see (drafts are never listed)', () => {
    expect(schemas.ConsumerInvoice!.properties!.status!.enum).toEqual([
      'posted',
      'partially_paid',
      'paid',
      'cancelled',
    ]);
  });

  it('m9: the consumer PDF link documents the propertyId query it parses', () => {
    const op = (doc.paths?.[`${API_BASE_PATH}/me/invoices/{invoiceId}/pdf`] as Record<string, unknown>)['get'] as {
      parameters: { name: string; in: string; description?: string; schema?: { description?: string } }[];
    };
    const q = op.parameters.find((p) => p.name === 'propertyId' && p.in === 'query');
    // The generator carries a schema's description on the parameter or on its schema, whichever it writes.
    const text = q?.description ?? q?.schema?.description ?? '';
    expect(text).toMatch(/property/);
    expect(text).toMatch(/active/i);
  });
});
