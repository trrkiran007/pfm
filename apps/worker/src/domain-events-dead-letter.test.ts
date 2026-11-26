import { INVOICE_POSTED_V1 } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { deadLetterOnExhausted, domainEventDeadLetterOnFailed, type DomainEventFailedJob } from './event-processor';

/**
 * I5 slice 1 carry-over A1 (BR-COM-04, CLAUDE.md sections 10 and 1.14): the domain-events dead letter stores the event
 * envelope's id fields only, like the render dead letter. A payload never reaches platform.dead_letter, nor the alert.
 * Synthetic ids and a synthetic name only.
 */
const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const AGGREGATE = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-0000000000e1';
const SYNTHETIC_NAME = 'Zorblat Quimby';
const envelope = {
  id: EVENT,
  type: INVOICE_POSTED_V1,
  occurredAt: '2026-12-01T10:00:00.000Z',
  tenantId: TENANT,
  propertyId: PROPERTY,
  aggregateId: AGGREGATE,
  payload: { payerName: SYNTHETIC_NAME },
  traceparent: null,
};
const ids = { next: () => '0193a1c2-7b4e-7c1d-9f00-0000000000f1' } as unknown as IdGenerator;

function fakeJob(data: unknown, state = 'failed', attemptsMade = 5): DomainEventFailedJob {
  return {
    id: EVENT,
    name: INVOICE_POSTED_V1,
    data,
    attemptsMade,
    getState: vi.fn(async () => state),
  };
}

function fakeSystemPool() {
  const query = vi.fn(async () => ({ rows: [] }));
  return { pool: { query } as never, query };
}

const storedPayload = (query: ReturnType<typeof fakeSystemPool>['query']): unknown => {
  const params = (query.mock.calls as unknown as Array<[string, unknown[]]>)[0]![1];
  return JSON.parse(String(params[5]));
};

describe('A1 (CLAUDE.md 10): the domain-events dead letter keeps the envelope ids, never the payload', () => {
  it('A1: an exhausted event stores its id fields only; a synthetic name in the payload reaches neither the dead letter nor the alert', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const onFailed = domainEventDeadLetterOnFailed({ systemPool: pool, ids, alerts });
    onFailed(fakeJob(envelope), new Error('consumer failed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(storedPayload(query)).toEqual({
      id: EVENT,
      type: INVOICE_POSTED_V1,
      tenantId: TENANT,
      propertyId: PROPERTY,
      aggregateId: AGGREGATE,
    });
    expect(JSON.stringify([query.mock.calls, alerts.alert.mock.calls])).not.toContain(SYNTHETIC_NAME);
  });

  it('A1: a job whose data does not parse is stored as a fixed marker and its byte length, with no content', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const onFailed = domainEventDeadLetterOnFailed({ systemPool: pool, ids, alerts });
    const bad = { type: 'x.y.z.v1', payerName: SYNTHETIC_NAME };
    onFailed(fakeJob(bad), new Error('malformed'));
    await new Promise((r) => setTimeout(r, 0));
    expect(storedPayload(query)).toEqual({ malformed: true, bytes: Buffer.byteLength(JSON.stringify(bad)) });
    expect(JSON.stringify([query.mock.calls, alerts.alert.mock.calls])).not.toContain(SYNTHETIC_NAME);
  });

  it('A1: a job still scheduled for retry is not dead-lettered', async () => {
    const { pool, query } = fakeSystemPool();
    const onFailed = domainEventDeadLetterOnFailed({ systemPool: pool, ids, alerts: { alert: vi.fn() } });
    onFailed(fakeJob(envelope, 'delayed', 1), new Error('retry pending'));
    await new Promise((r) => setTimeout(r, 0));
    expect(query).not.toHaveBeenCalled();
  });
});

describe('m12 (CLAUDE.md 10): an exhausted consumer is dead-lettered with the envelope ids, never the payload', () => {
  it('BR-COM-04: a consumer whose budget ran out stores the id fields only; a synthetic name in the payload reaches neither the dead letter nor the alert', async () => {
    const { pool, query } = fakeSystemPool();
    const alerts = { alert: vi.fn() };
    const record = deadLetterOnExhausted({ systemPool: pool, queue: 'domain-events', ids, alerts });
    await record({ event: envelope, consumer: 'receivables.notifier', attempts: 3, error: 'consumer failed' });
    expect(storedPayload(query)).toEqual({
      id: EVENT,
      type: INVOICE_POSTED_V1,
      tenantId: TENANT,
      propertyId: PROPERTY,
      aggregateId: AGGREGATE,
    });
    expect(JSON.stringify([query.mock.calls, alerts.alert.mock.calls])).not.toContain(SYNTHETIC_NAME);
  });
});
