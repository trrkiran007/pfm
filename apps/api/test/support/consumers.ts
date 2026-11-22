import { JoinApprovalGrant } from '@propsquare/application-identity';
import { PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import { randomBytes } from 'node:crypto';
import type { Harness } from './harness';

/**
 * The API process does not relay or consume events; the worker does (ADR-0006). Tests that need the consumer's
 * effect drive it explicitly, as the worker would: each unconsumed `residency.join-request.approved.v1` row is
 * delivered to the same identity consumer the worker registers, with the same envelope fields.
 */
export async function drainJoinApprovals(h: Harness): Promise<number> {
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  const grant = new JoinApprovalGrant({
    uow: new PgIdentityUnitOfWork({ pool: h.built.pool, kek: randomBytes(32), ids, clock }),
    ids,
    clock,
  });
  const rows = await h.db.superPool.query<{
    id: string;
    tenant_id: string;
    property_id: string;
    payload: { userId: string; approvedByUserId?: string };
  }>(
    `SELECT id, tenant_id, property_id, payload FROM residency.outbox_event
      WHERE type = 'residency.join-request.approved.v1' ORDER BY occurred_at, id`,
  );
  for (const row of rows.rows) {
    const result = await grant.grant({
      eventId: row.id,
      tenantId: row.tenant_id,
      propertyId: row.property_id,
      userId: row.payload.userId,
      approvedByUserId: row.payload.approvedByUserId ?? null,
      requestId: row.id,
    });
    if (!result.ok) throw new Error(`join approval grant failed: ${result.error.code}`);
  }
  return rows.rows.length;
}
