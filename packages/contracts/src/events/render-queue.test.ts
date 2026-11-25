import { describe, expect, it } from 'vitest';
import { DOMAIN_EVENTS_QUEUE } from './envelope';
import type { EventEnvelope } from './envelope';
import { INVOICE_CANCELLED_V1, INVOICE_POSTED_V1, STATEMENT_REQUESTED_V1 } from './receivables';
import { RENDER_QUEUE, RenderRequestSchema, renderRequestFor } from './render-queue';

const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000a2';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000a3';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000a4';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000a5';
const EXPORT = '0195f3a0-0000-7000-8000-0000000000a6';
const EVENT = '0195f3a0-0000-7000-8000-0000000000a7';

function envelope(type: string, payload: Record<string, unknown>): EventEnvelope {
  return {
    id: EVENT,
    type,
    occurredAt: '2026-11-25T10:00:00.000Z',
    tenantId: TENANT,
    propertyId: PROPERTY,
    aggregateId: INVOICE,
    payload,
    traceparent: null,
  };
}

const posted = envelope(INVOICE_POSTED_V1, {
  invoiceId: INVOICE,
  accountId: ACCOUNT,
  collectingEntityId: ENTITY,
  issueDate: '2026-12-01',
  dueDate: '2026-12-15',
  subtotalMinor: '100000',
  taxMinor: '0',
  roundOffMinor: '0',
  totalMinor: '100000',
  state: 'posted',
});
const cancelled = envelope(INVOICE_CANCELLED_V1, {
  invoiceId: INVOICE,
  accountId: ACCOUNT,
  totalMinor: '100000',
  state: 'cancelled',
});
const statement = envelope(STATEMENT_REQUESTED_V1, {
  statementExportId: EXPORT,
  accountId: ACCOUNT,
  periodFrom: '2026-11-01',
  periodTo: '2026-11-30',
});

describe('BIL-07 render queue (ADR-0006, CLAUDE.md section 9): the render request of an outbox event', () => {
  it('BIL-07: the render queue is a queue of its own, apart from the domain events queue', () => {
    expect(RENDER_QUEUE).toBe('receivables-render');
    expect(RENDER_QUEUE).not.toBe(DOMAIN_EVENTS_QUEUE);
  });

  it('BIL-07: invoice.posted.v1 asks for a posted-invoice render of its invoice, with the tenant, property and event ids', () => {
    expect(renderRequestFor(posted)).toEqual({
      kind: 'invoice_posted',
      tenantId: TENANT,
      propertyId: PROPERTY,
      subjectId: INVOICE,
      eventId: EVENT,
    });
  });

  it('BIL-07 / O1: invoice.cancelled.v1 asks for the cancelled-invoice render of the same invoice', () => {
    expect(renderRequestFor(cancelled)).toEqual({
      kind: 'invoice_cancelled',
      tenantId: TENANT,
      propertyId: PROPERTY,
      subjectId: INVOICE,
      eventId: EVENT,
    });
  });

  it('BIL-13: statement.requested.v1 asks for a statement render of its export id', () => {
    expect(renderRequestFor(statement)).toEqual({
      kind: 'statement',
      tenantId: TENANT,
      propertyId: PROPERTY,
      subjectId: EXPORT,
      eventId: EVENT,
    });
  });

  it('BIL-07: an event that renders nothing asks for no render', () => {
    expect(renderRequestFor(envelope('receivables.invoice.settlement-changed.v1', {}))).toBeNull();
  });

  it('BIL-07 / CLAUDE.md section 7: a render request carries ids and a kind only; a name, number or content is refused', () => {
    const request = renderRequestFor(posted)!;
    expect(Object.keys(request).sort()).toEqual(['eventId', 'kind', 'propertyId', 'subjectId', 'tenantId']);
    expect(RenderRequestSchema.safeParse({ ...request, number: 'INV/2026/0001' }).success).toBe(false);
    expect(RenderRequestSchema.safeParse({ ...request, billToName: 'Asha Rao' }).success).toBe(false);
    expect(RenderRequestSchema.safeParse({ ...request, subjectId: 'INV/2026/0001' }).success).toBe(false);
    expect(RenderRequestSchema.safeParse({ ...request, kind: 'receipt' }).success).toBe(false);
  });
});
