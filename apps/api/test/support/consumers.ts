import { JoinApprovalGrant, MemberInvitationRequest } from '@propsquare/application-identity';
import { MemberInvitationCorrelator } from '@propsquare/application-residency';
import { HmacSecretHasher, PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import { randomBytes } from 'node:crypto';
import type { Harness } from './harness';

/** The pepper the API uses outside production (composition root, DEV_PEPPER). */
const DEV_PEPPER = 'dev-only-pepper-not-a-secret';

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

/**
 * M6 (IAM-04, MEM-05, MEM-07): the consumer invitations of residency members leave the database through the outbox.
 * Tests drive the two consumers as the worker would: each unconsumed `residency.member.invitation-requested.v1` row
 * goes to identity's request consumer (creates and sends the invitation), then each `identity.invitation.created.v1`
 * row with a member correlation goes to residency's correlator. Both are idempotent, so draining twice is harmless.
 */
export async function drainMemberInvitations(h: Harness): Promise<number> {
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  // The audit key the API uses in tests (DEV_KEK in the composition root), so audit rows written here decrypt there.
  const kek = Buffer.alloc(32, 7);
  const tenancy = h.built.services.tenancyQueries;
  const requests = new MemberInvitationRequest({
    uow: new PgIdentityUnitOfWork({ pool: h.built.pool, kek, ids, clock }),
    ids,
    clock,
    hasher: new HmacSecretHasher(DEV_PEPPER),
    sender: h.invites,
    tenancy: {
      staffUserLimit: async (t) => (await tenancy.getPlanLimits(t))?.staffUsers ?? null,
      tenantSettings: (t) => tenancy.getTenantSettings(t),
      tenantName: async (t) => (await tenancy.getTenantBrief(t))?.legalName ?? null,
      existingPropertyIds: async (t, ids2) =>
        ids2.length ? (await tenancy.getProperties(t, ids2)).filter((p) => p.status === 'active').map((p) => p.id) : [],
      properties: (t, ids2) => tenancy.getProperties(t, ids2),
      flagEnabled: async (t, key) => (await tenancy.getFlags(t))[key as never] === true,
    },
    targets: { invitationTargetOfMember: (i) => h.built.services.residencyQueries.invitationTargetOfMember(i) },
  });
  const correlator = new MemberInvitationCorrelator({
    uow: new PgResidencyUnitOfWork({ pool: h.built.pool, kek, ids, clock }),
  });

  const requested = await h.db.superPool.query<{
    id: string;
    tenant_id: string;
    property_id: string;
    payload: { memberId: string; invitedByUserId: string | null; requestId: string };
  }>(
    `SELECT id, tenant_id, property_id, payload FROM residency.outbox_event
      WHERE type = 'residency.member.invitation-requested.v1' ORDER BY occurred_at, id`,
  );
  for (const row of requested.rows) {
    await requests.request({
      eventId: row.id,
      tenantId: row.tenant_id,
      propertyId: row.property_id,
      memberId: row.payload.memberId,
      invitedByUserId: row.payload.invitedByUserId,
      requestId: row.payload.requestId,
    });
  }

  const created = await h.db.superPool.query<{
    id: string;
    tenant_id: string;
    aggregate_id: string;
    payload: { role: string; correlationId?: string | null };
  }>(
    `SELECT id, tenant_id, aggregate_id, payload FROM identity.outbox_event
      WHERE type = 'identity.invitation.created.v1' ORDER BY occurred_at, id`,
  );
  for (const row of created.rows) {
    if (row.payload.role !== 'CONSUMER' || !row.payload.correlationId) continue;
    await correlator.correlate({
      consumer: 'residency.invitation-created-linker',
      eventId: row.id,
      tenantId: row.tenant_id,
      memberId: row.payload.correlationId,
      invitationId: row.aggregate_id,
    });
  }
  return requested.rows.length;
}
