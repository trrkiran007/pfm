import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import type { EventEnvelope } from '@propsquare/contracts';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher } from '../src/composition/build';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';

/**
 * B1 / IAM-04 (ADR-0006): a join approval grants CONSUMER through the outbox. The identity consumer is idempotent
 * (identity inbox, same transaction as the grant), so a redelivered event grants once.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const clock = new SystemClock();
const kek = randomBytes(32);
const consumer = 'identity.join-approval-grant';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

function approved(opts: { tenantId: string; propertyId: string; userId: string; requestId: string }): EventEnvelope {
  return {
    id: ids.next(),
    type: 'residency.join-request.approved.v1',
    occurredAt: clock.now().toISOString(),
    tenantId: opts.tenantId,
    propertyId: opts.propertyId,
    aggregateId: opts.requestId,
    payload: { memberId: ids.next(), unitId: null, userId: opts.userId },
    traceparent: null,
  };
}

/** A global identity user (identity.user has no tenant): the grant's foreign key target. */
async function user(): Promise<string> {
  const id = ids.next();
  await db.superPool.query(`INSERT INTO identity."user" (id, email, status) VALUES ($1, $2, 'active')`, [
    id,
    `grant.${id}@example.test`,
  ]);
  return id;
}

async function consumerGrants(tenantId: string, userId: string, propertyId: string): Promise<number> {
  const r = await db.superPool.query(
    `SELECT count(*)::int AS n FROM identity.role_assignment
      WHERE tenant_id = $1 AND user_id = $2 AND property_id = $3 AND role = 'CONSUMER' AND status = 'active'`,
    [tenantId, userId, propertyId],
  );
  return r.rows[0].n as number;
}

describe('B1 / IAM-04: join approval grants CONSUMER through the outbox, idempotently', () => {
  it('B1 / IAM-04: a redelivered residency.join-request.approved event grants CONSUMER once and is recorded once', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const tenantId = ids.next();
    const propertyId = ids.next();
    const userId = await user();
    const event = approved({ tenantId, propertyId, userId, requestId: ids.next() });

    const first = await dispatcher.dispatch(event);
    const second = await dispatcher.dispatch(event);

    expect(first).toEqual({ handled: [consumer], unrouted: false });
    expect(second).toEqual({ handled: [consumer], unrouted: false });
    expect(await consumerGrants(tenantId, userId, propertyId)).toBe(1);
    const inbox = await db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [consumer, event.id],
    );
    expect(inbox.rows[0].n).toBe(1);
  });

  it('B1 / IAM-04: a different approval event for a user who already holds CONSUMER in the property adds no second grant', async () => {
    const dispatcher = buildDispatcher(workerDeps(db, kek));
    const tenantId = ids.next();
    const propertyId = ids.next();
    const userId = await user();
    await dispatcher.dispatch(approved({ tenantId, propertyId, userId, requestId: ids.next() }));
    await dispatcher.dispatch(approved({ tenantId, propertyId, userId, requestId: ids.next() }));
    expect(await consumerGrants(tenantId, userId, propertyId)).toBe(1);
  });
});
