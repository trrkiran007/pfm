import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from './envelope';
import { INVOICE_POSTED_V1 } from './receivables';
import { RenderRequestSchema, renderRequestFor } from './render-queue';

/**
 * I5 slice 0 fix F7 (architect m3, CLAUDE.md section 10): the render request carries the outbox event's W3C traceparent (optional,
 * additive) so the render continues the trace of the change that asked for it. A value that is not a W3C traceparent is dropped,
 * never allowed to fail the job.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000a2';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000a3';
const EVENT = '0195f3a0-0000-7000-8000-0000000000a7';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

function posted(traceparent: string | null): EventEnvelope {
  return {
    id: EVENT,
    type: INVOICE_POSTED_V1,
    occurredAt: '2026-11-25T10:00:00.000Z',
    tenantId: TENANT,
    propertyId: PROPERTY,
    aggregateId: INVOICE,
    payload: { invoiceId: INVOICE },
    traceparent,
  };
}

describe('F7 the render request continues the outbox event trace', () => {
  it('F7 (CLAUDE.md 10): a W3C traceparent of the event is carried on the render request', () => {
    expect(renderRequestFor(posted(TRACEPARENT))).toEqual({
      kind: 'invoice_posted',
      tenantId: TENANT,
      propertyId: PROPERTY,
      subjectId: INVOICE,
      eventId: EVENT,
      traceparent: TRACEPARENT,
    });
  });

  it('F7: the schema accepts a render request with or without the traceparent (additive)', () => {
    const base = { kind: 'invoice_posted', tenantId: TENANT, propertyId: PROPERTY, subjectId: INVOICE, eventId: EVENT };
    expect(RenderRequestSchema.safeParse(base).success).toBe(true);
    expect(RenderRequestSchema.safeParse({ ...base, traceparent: TRACEPARENT }).success).toBe(true);
  });

  it('F7: a value that is not a W3C traceparent is dropped and the request is still valid', () => {
    const request = renderRequestFor(posted('not-a-traceparent'));
    expect(request).not.toBeNull();
    expect(request).not.toHaveProperty('traceparent');
    expect(RenderRequestSchema.safeParse(request).success).toBe(true);
  });

  it('F7: an event with no traceparent produces a request without the key (as today)', () => {
    expect(renderRequestFor(posted(null))).not.toHaveProperty('traceparent');
  });
});
