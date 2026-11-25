import { UnrecoverableError } from 'bullmq';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { describe, expect, it, vi } from 'vitest';
import { renderDeadLetterOnFailed, renderProcessor, type RenderFailedJob, type RenderJobLike } from './processor';

/**
 * I5 slice 0 fix F3-F5 (BIL-07, BR-COM-04, CLAUDE.md section 10): a malformed render payload is unrecoverable (no retry); a render
 * job is dead-lettered once when BullMQ says it has ended failed (not while it is still scheduled for retry); the dead letter keeps
 * the known id fields only, or a fixed marker and the byte length of a payload that does not parse.
 */
const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const PII = 'Zorblat Quimby';
const valid = {
  kind: 'invoice_posted',
  tenantId: TENANT,
  propertyId: PROPERTY,
  subjectId: INVOICE,
  eventId: EVENT,
} as const;
const ids = { next: () => EVENT } as unknown as IdGenerator;

function fakeJob(data: unknown, state = 'failed', attemptsMade = 1, attempts = 5) {
  return {
    id: EVENT,
    name: 'invoice_posted',
    data,
    attemptsMade,
    opts: { attempts },
    getState: vi.fn(async () => state),
  } satisfies RenderFailedJob & { getState: () => Promise<string> };
}

function fakeSystemPool() {
  const query = vi.fn(async () => ({ rows: [] }));
  return { pool: { query } as never, query };
}

function storedPayload(query: ReturnType<typeof fakeSystemPool>['query']): unknown {
  return JSON.parse(String(query.mock.calls[0]![1]![5]));
}

describe('F4 malformed render payload is unrecoverable', () => {
  it('F4 (BIL-07 / ADR-0006): a payload that fails the render contract throws UnrecoverableError and renders nothing', async () => {
    const invoices = { renderPosted: vi.fn(), renderCancelled: vi.fn() };
    const process = renderProcessor({ invoices: invoices as never, log: () => undefined });
    const job: RenderJobLike = {
      data: { ...valid, kind: 'not_a_kind', memberName: PII },
      moveToDelayed: vi.fn(async () => undefined),
    };
    await expect(process(job)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(invoices.renderPosted).not.toHaveBeenCalled();
    expect(invoices.renderCancelled).not.toHaveBeenCalled();
  });
});

describe('F3 final failure comes from BullMQ state', () => {
  it('F3 (BR-COM-04): a job still scheduled for retry is not dead-lettered', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const onFailed = renderDeadLetterOnFailed({ systemPool: pool, ids, alerts });
    onFailed(fakeJob(valid, 'delayed', 1, 5), new Error('renderer crashed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(query).not.toHaveBeenCalled();
    expect(alerts.alert).not.toHaveBeenCalled();
  });

  it('F3 (BR-COM-04): an unrecoverable job that ends failed with attempts left is dead-lettered once, with one alert', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const onFailed = renderDeadLetterOnFailed({ systemPool: pool, ids, alerts });
    onFailed(fakeJob(valid, 'failed', 1, 5), new UnrecoverableError('render payload is malformed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(query).toHaveBeenCalledTimes(1);
    expect(alerts.alert.mock.calls.filter(([name]) => name === 'job_dead_lettered')).toHaveLength(1);
  });

  it('F3 (NFR-13): a job that stalled past its limit and ends failed is dead-lettered (the stall is a final failure)', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const onFailed = renderDeadLetterOnFailed({ systemPool: pool, ids, alerts });
    onFailed(fakeJob(valid, 'failed', 1, 5), new Error('job stalled more than allowable limit'));
    await new Promise((r) => setTimeout(r, 0));
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('F5 the dead letter keeps ids, never the payload', () => {
  it('F5 (CLAUDE.md 10): a valid job that exhausted its attempts stores its known id fields only', async () => {
    const { pool, query } = fakeSystemPool();
    const onFailed = renderDeadLetterOnFailed({ systemPool: pool, ids, alerts: { alert: vi.fn() } });
    onFailed(fakeJob(valid, 'failed', 5, 5), new Error('renderer crashed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(storedPayload(query)).toEqual(valid);
  });

  it('F5 (CLAUDE.md 10): a payload that does not parse is stored as a fixed marker and its byte length, with no content', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const onFailed = renderDeadLetterOnFailed({ systemPool: pool, ids, alerts });
    const bad = { kind: 'invoice_posted', memberName: PII };
    onFailed(fakeJob(bad, 'failed', 1, 5), new UnrecoverableError('render payload is malformed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(storedPayload(query)).toEqual({ malformed: true, bytes: Buffer.byteLength(JSON.stringify(bad)) });
    expect(JSON.stringify([query.mock.calls, alerts.alert.mock.calls])).not.toContain(PII);
  });
});

describe('F7 the render continues the trace of the event that asked for it', () => {
  it('F7 (CLAUDE.md 10): a render of a request that carries a traceparent logs its trace id; the job data is not logged', async () => {
    const logs: Record<string, unknown>[] = [];
    const invoices = { renderPosted: vi.fn(async () => 'rendered'), renderCancelled: vi.fn() };
    const process = renderProcessor({ invoices: invoices as never, log: (l) => logs.push(l) });
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    await process({ data: { ...valid, traceparent }, moveToDelayed: vi.fn(async () => undefined) });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ outcome: 'rendered', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
    expect(JSON.stringify(logs)).not.toContain(traceparent);
  });
});
