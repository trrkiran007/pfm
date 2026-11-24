import { describe, expect, it } from 'vitest';
import { INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS, NOTIFICATION_ATTEMPTS } from '../bookings/notification-attempts';
import { INVOICE_PDF_CONSUMER, InvoicePdfHandler } from './invoice-pdf.handler';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000c001';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-00000000c002';
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-00000000c003';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-00000000c004';

const event = (payload: Record<string, unknown>): EventEnvelope => ({
  id: EVENT,
  type: INVOICE_POSTED_V1,
  occurredAt: '2026-04-01T04:30:00.000Z',
  tenantId: TENANT,
  propertyId: PROPERTY,
  aggregateId: INVOICE,
  payload,
  traceparent: null,
});

const payload = {
  invoiceId: INVOICE,
  accountId: '0193a1c2-7b4e-7c1d-9f00-00000000c005',
  collectingEntityId: '0193a1c2-7b4e-7c1d-9f00-00000000c006',
  issueDate: '2026-04-01',
  dueDate: '2026-04-16',
  subtotalMinor: '7000',
  taxMinor: '0',
  roundOffMinor: '0',
  totalMinor: '7000',
  state: 'posted',
  source: 'ad_hoc',
};

describe('BIL-07 invoice PDF consumer (its own retry policy, ids-only log, the stored invoice only)', () => {
  it('BIL-07: the PDF consumer has its own consumer name and keeps its own attempt budget, apart from the notifier', () => {
    const handler = new InvoicePdfHandler({ service: { renderPosted: async () => 'rendered' }, log: () => undefined });
    expect(handler.consumer).toBe(INVOICE_PDF_CONSUMER);
    expect(handler.consumer).not.toBe('receivables.notifier');
    expect(handler.eventType).toBe(INVOICE_POSTED_V1);
    expect(handler.attempts).toBe(DEFAULT_EVENT_ATTEMPTS);
    expect(handler.attempts).not.toBe(NOTIFICATION_ATTEMPTS);
  });

  it('BIL-07: a malformed invoice.posted payload is refused before any render (the queue retries it)', async () => {
    let calls = 0;
    const handler = new InvoicePdfHandler({
      service: {
        renderPosted: async () => {
          calls += 1;
          return 'rendered';
        },
      },
      log: () => undefined,
    });
    await expect(handler.handle(event({ invoiceId: 'not-a-uuid' }))).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('BIL-07 / ADR-0008: the render log line carries ids, the outcome and the render time, and nothing else', async () => {
    const lines: Record<string, unknown>[] = [];
    const handler = new InvoicePdfHandler({
      service: { renderPosted: async () => 'rendered' },
      log: (line) => lines.push(line),
    });
    await handler.handle(event(payload));
    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line).toMatchObject({
      tenantId: TENANT,
      propertyId: PROPERTY,
      invoiceId: INVOICE,
      eventId: EVENT,
      outcome: 'rendered',
    });
    expect(typeof line.renderMs).toBe('number');
    expect(JSON.stringify(line)).not.toMatch(/INV\/|@|Resident/);
  });
});
