import { INVOICE_POSTED_V1, RENDER_QUEUE, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { FanOutPublisher, RenderQueuePublisher, renderJobOptions, type RenderQueueAdder } from './publisher';

const TENANT = '0195f3a0-0000-7000-8000-0000000000b1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000b2';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000b3';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000b4';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000b5';
const EVENT = '0195f3a0-0000-7000-8000-0000000000b6';
const OTHER_EVENT = '0195f3a0-0000-7000-8000-0000000000b7';

function posted(id: string): EventEnvelope {
  return {
    id,
    type: INVOICE_POSTED_V1,
    occurredAt: '2026-11-25T10:00:00.000Z',
    tenantId: TENANT,
    propertyId: PROPERTY,
    aggregateId: INVOICE,
    payload: {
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
    },
    traceparent: null,
  };
}

function settlement(id: string): EventEnvelope {
  return { ...posted(id), type: 'receivables.invoice.settlement-changed.v1', payload: { invoiceId: INVOICE } };
}

/** A queue stand-in that records what would be added (no Redis in a unit test). */
function recordingQueue(): RenderQueueAdder & { added: { name: string; data: unknown; opts: { jobId: string } }[] } {
  const added: { name: string; data: unknown; opts: { jobId: string } }[] = [];
  return {
    added,
    async addBulk(jobs) {
      for (const j of jobs) added.push({ name: j.name, data: j.data, opts: { jobId: j.opts.jobId } });
    },
  };
}

describe('BIL-07 render queue publisher (ADR-0006: enqueued from the relay, jobId = event id)', () => {
  it('BIL-07: an invoice.posted.v1 event adds one render job, keyed by the event id, carrying ids only', async () => {
    const queue = recordingQueue();
    await new RenderQueuePublisher(queue).publish([posted(EVENT)]);
    expect(queue.added).toEqual([
      {
        name: 'invoice_posted',
        data: { kind: 'invoice_posted', tenantId: TENANT, propertyId: PROPERTY, subjectId: INVOICE, eventId: EVENT },
        opts: { jobId: EVENT },
      },
    ]);
  });

  it('BIL-07: a relay batch adds render jobs only for the events that render, and nothing for the others', async () => {
    const queue = recordingQueue();
    await new RenderQueuePublisher(queue).publish([settlement(EVENT), posted(OTHER_EVENT)]);
    expect(queue.added.map((j) => j.opts.jobId)).toEqual([OTHER_EVENT]);
  });

  it('BIL-07: an empty or non-rendering batch adds no job at all', async () => {
    const queue = recordingQueue();
    await new RenderQueuePublisher(queue).publish([]);
    await new RenderQueuePublisher(queue).publish([settlement(EVENT)]);
    expect(queue.added).toEqual([]);
  });

  it('BIL-07 / ADR-0006: the fan-out publishes to the domain queue first, then to the render queue, from the same batch', async () => {
    const calls: string[] = [];
    const domain = { publish: async () => void calls.push('domain') };
    const queue = recordingQueue();
    const render = {
      publish: async (events: readonly EventEnvelope[]) => {
        calls.push('render');
        await new RenderQueuePublisher(queue).publish(events);
      },
    };
    await new FanOutPublisher([domain, render]).publish([posted(EVENT)]);
    expect(calls).toEqual(['domain', 'render']);
    expect(queue.added.map((j) => j.opts.jobId)).toEqual([EVENT]);
  });

  it('BIL-07 / ADR-0006: when the domain publish fails the render job is not added, so the relay rolls the batch back whole', async () => {
    const queue = recordingQueue();
    const domain = {
      publish: async () => {
        throw new Error('redis unavailable');
      },
    };
    const render = new RenderQueuePublisher(queue);
    await expect(new FanOutPublisher([domain, render]).publish([posted(EVENT)])).rejects.toThrow(/redis unavailable/);
    expect(queue.added).toEqual([]);
  });

  it('BIL-07: render jobs keep five attempts with exponential backoff (ADR-0006 default) and are not removed on failure', () => {
    expect(RENDER_QUEUE).toBe('receivables-render');
    expect(renderJobOptions()).toMatchObject({ attempts: 5, backoff: { type: 'exponential' } });
    expect(renderJobOptions().removeOnFail).toBe(false);
  });
});
