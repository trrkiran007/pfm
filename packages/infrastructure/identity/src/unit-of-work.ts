import type { DbScope, EventOutbox, OutboxEvent } from '@propsquare/application-kernel';
import type { IdentityTx, IdentityUnitOfWork } from '@propsquare/application-identity';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { appendOutboxEvent, withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import {
  DrizzleDeviceRepository,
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
        audit: new PgAuditRecorder(client, this.d),
        outbox: new IdentityOutbox(client, this.d),
      }),
    );
  }
}
