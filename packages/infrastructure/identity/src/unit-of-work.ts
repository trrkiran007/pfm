import type { DbScope, EventOutbox, OutboxEvent } from '@propsquare/application-kernel';
import type { IdentityInboxRepository, IdentityTx, IdentityUnitOfWork } from '@propsquare/application-identity';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { appendOutboxEvent, withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  DrizzleDeviceRepository,
  DrizzleInvitationIssuanceRepository,
  DrizzleInvitationRepository,
  DrizzleOtpRepository,
  DrizzlePlatformAdminRepository,
  DrizzleRoleAssignmentRepository,
  DrizzleSessionRepository,
  DrizzleUserRepository,
} from './repositories';

export const IDENTITY_SCHEMA = 'identity';

class IdentityOutbox implements EventOutbox {
  constructor(
    private readonly client: PoolClient,
    private readonly deps: { ids: IdGenerator; clock: Clock },
  ) {}
  async append(event: OutboxEvent) {
    await appendOutboxEvent(this.client, IDENTITY_SCHEMA, event, this.deps);
  }
}

/** ADR-0006 inbox of the identity consumers (migration 0005): one row per (consumer, event). */
class IdentityInbox implements IdentityInboxRepository {
  constructor(private readonly db: NodePgDatabase) {}
  async seen(consumer: string, eventId: string): Promise<boolean> {
    const res = await this.db.execute(
      sql`SELECT 1 FROM identity.inbox_event WHERE consumer = ${consumer} AND event_id = ${eventId}`,
    );
    return res.rows.length > 0;
  }
  async record(consumer: string, eventId: string, tenantId: string): Promise<void> {
    await this.db.execute(
      sql`INSERT INTO identity.inbox_event (consumer, event_id, tenant_id) VALUES (${consumer}, ${eventId}, ${tenantId})`,
    );
  }
}

export class PgIdentityUnitOfWork implements IdentityUnitOfWork {
  constructor(private readonly d: { pool: Pool; kek: Buffer; ids: IdGenerator; clock: Clock }) {}

  run<T>(scope: DbScope, fn: (tx: IdentityTx) => Promise<T>): Promise<T> {
    return withRequestTransaction(this.d.pool, scope, ({ client, db }) =>
      fn({
        users: new DrizzleUserRepository(db),
        platformAdmins: new DrizzlePlatformAdminRepository(db),
        otps: new DrizzleOtpRepository(db),
        sessions: new DrizzleSessionRepository(db),
        devices: new DrizzleDeviceRepository(db),
        assignments: new DrizzleRoleAssignmentRepository(db),
        invitations: new DrizzleInvitationRepository(db),
        issuances: new DrizzleInvitationIssuanceRepository(db),
        inbox: new IdentityInbox(db),
        audit: new PgAuditRecorder(client, this.d),
        outbox: new IdentityOutbox(client, this.d),
      }),
    );
  }
}
