import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@propsquare/contracts';
import { EventDispatcher } from '../dispatcher';
import { InvoiceRunPostHandler, INVOICE_RUN_POSTER_CONSUMER } from './invoice-run-post.handler';

const TENANT = '0196f3a0-1111-7aaa-8bbb-0000000000aa';
const PROPERTY = '0196f3a0-2222-7aaa-8bbb-0000000000bb';
const RUN = '0196f5a0-1111-7aaa-8bbb-0000000000cc';
const EVENT = '0196f5a0-9999-7aaa-8bbb-0000000000dd';
const USER = '0196f3a0-3333-7aaa-8bbb-0000000000ee';

const envelope = (over: Partial<EventEnvelope> = {}): EventEnvelope =>
  ({
    id: EVENT,
    type: 'receivables.invoice-run.post-requested.v1',
    occurredAt: '2026-11-23T09:00:00.000Z',
    tenantId: TENANT,
    propertyId: PROPERTY,
    aggregateId: RUN,
    payload: { runId: RUN, requestedBy: USER, issueDate: '2026-11-23', dueDate: '2026-12-08' },
    traceparent: null,
    ...over,
  }) as EventEnvelope;

function recorder() {
  const calls: unknown[] = [];
  return {
    calls,
    poster: {
      postRequested: async (job: unknown) => {
        calls.push(job);
        return { status: 'completed' as const, invoices: 2, skipped: 0 };
      },
    },
  };
}

describe('BIL-05 the run poster consumer (ADR-0006)', () => {
  it('BIL-05: the consumer and the event type are the documented names', () => {
    const handler = new InvoiceRunPostHandler(recorder().poster);
    expect(handler.consumer).toBe(INVOICE_RUN_POSTER_CONSUMER);
    expect(handler.eventType).toBe('receivables.invoice-run.post-requested.v1');
  });

  it('BIL-05 / NFR-08: the job carries the event tenant and property, the run, the event id and the requester', async () => {
    const rec = recorder();
    await new InvoiceRunPostHandler(rec.poster).handle(envelope());
    expect(rec.calls).toEqual([
      { tenantId: TENANT, propertyId: PROPERTY, runId: RUN, eventId: EVENT, requestedBy: USER, requestId: EVENT },
    ]);
  });

  it('BIL-05: a request that names no property is refused before the poster is called', async () => {
    const rec = recorder();
    await expect(new InvoiceRunPostHandler(rec.poster).handle(envelope({ propertyId: null }))).rejects.toThrow(
      /property/,
    );
    expect(rec.calls).toHaveLength(0);
  });

  it('BIL-05: a malformed payload is refused before the poster is called', async () => {
    const rec = recorder();
    await expect(
      new InvoiceRunPostHandler(rec.poster).handle(
        envelope({ payload: { requestedBy: USER } } as Partial<EventEnvelope>),
      ),
    ).rejects.toThrow();
    expect(rec.calls).toHaveLength(0);
  });

  it('ADR-0006: the dispatcher routes the post request to the poster consumer', async () => {
    const rec = recorder();
    const dispatcher = new EventDispatcher().register(new InvoiceRunPostHandler(rec.poster));
    const outcome = await dispatcher.dispatch(envelope());
    expect(outcome.handled).toEqual([INVOICE_RUN_POSTER_CONSUMER]);
    expect(rec.calls).toHaveLength(1);
  });
});
