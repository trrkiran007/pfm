import { describe, expect, it } from 'vitest';
import { STATEMENT_REQUESTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import { STATEMENT_RENDERER_CONSUMER, StatementRenderHandler } from './statement-export.handler';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000e001';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-00000000e002';
const EXPORT = '0193a1c2-7b4e-7c1d-9f00-00000000e003';
const EVENT = '0193a1c2-7b4e-7c1d-9f00-00000000e004';

const event = (payload: Record<string, unknown>): EventEnvelope => ({
  id: EVENT,
  type: STATEMENT_REQUESTED_V1,
  occurredAt: '2026-04-01T04:30:00.000Z',
  tenantId: TENANT,
  propertyId: PROPERTY,
  aggregateId: EXPORT,
  payload,
  traceparent: null,
});

const payload = {
  statementExportId: EXPORT,
  accountId: '0193a1c2-7b4e-7c1d-9f00-00000000e005',
  periodFrom: '2026-04-01',
  periodTo: '2026-04-30',
};

describe('BIL-13 statement export consumer (its own retry policy, ids-only log)', () => {
  it('BIL-13: the statement consumer has its own name and budget, and reads statement.requested.v1 only', () => {
    const handler = new StatementRenderHandler({
      service: { renderRequested: async () => 'rendered' },
      log: () => undefined,
    });
    expect(handler.consumer).toBe(STATEMENT_RENDERER_CONSUMER);
    expect(handler.eventType).toBe(STATEMENT_REQUESTED_V1);
    expect(handler.attempts).toBe(DEFAULT_EVENT_ATTEMPTS);
  });

  it('BIL-13 / CLAUDE.md section 10: a payload carrying a name or a number is refused before any render', async () => {
    let calls = 0;
    const handler = new StatementRenderHandler({
      service: {
        renderRequested: async () => {
          calls += 1;
          return 'rendered';
        },
      },
      log: () => undefined,
    });
    await expect(handler.handle(event({ ...payload, accountName: 'Asha Rao' }))).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('BIL-13 / ADR-0008: the log line carries ids, the outcome and the render time, and nothing else', async () => {
    const lines: Record<string, unknown>[] = [];
    const handler = new StatementRenderHandler({
      service: { renderRequested: async () => 'rendered' },
      log: (line) => lines.push(line),
    });
    await handler.handle(event(payload));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      tenantId: TENANT,
      propertyId: PROPERTY,
      statementExportId: EXPORT,
      eventId: EVENT,
      outcome: 'rendered',
    });
    expect(typeof lines[0]!.renderMs).toBe('number');
    expect(JSON.stringify(lines[0])).not.toMatch(/Asha|INV\/|2026-04/);
  });
});
