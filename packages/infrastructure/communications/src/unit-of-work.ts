import type {
  CommunicationsScope,
  CommunicationsTx,
  CommunicationsUnitOfWork,
} from '@propsquare/application-communications';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { PgIdempotencyLedger, withRequestTransaction, type Pool } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import {
  DrizzleNotificationTemplateRepository,
  DrizzleTemplateRevisionRepository,
  DrizzleWhatsAppMappingRepository,
} from './repositories';
import { COMMUNICATIONS_SCHEMA } from './schema';

/** ADR-0007 retention of communications idempotency claims (a day): a repeated key after that is a new request. */
export const COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * OQ-352 (owner ruling R10): a test-send claim commits before the provider call; one left unanswered this long (the request
 * crashed between the claim and its answer) is taken over. A constant, sized like ADR-0018's dispatch lease (the provider timeout
 * plus a margin): two minutes. A racer inside the lease is 409 IDEMPOTENCY_IN_PROGRESS.
 */
export const COMMUNICATIONS_PENDING_CLAIM_LEASE_MS = 2 * 60 * 1000;

export interface CommunicationsInfraDeps {
  readonly pool: Pool;
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Every communications unit of work is one PostgreSQL transaction with the RLS context of its scope (ADR-0004). */
export class PgCommunicationsUnitOfWork implements CommunicationsUnitOfWork {
  constructor(private readonly d: CommunicationsInfraDeps) {}

  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsTx) => Promise<T>): Promise<T> {
    const actor = scope.userId ?? null;
    return withRequestTransaction(
      this.d.pool,
      {
        tenantId: scope.tenantId,
        propertyId: scope.propertyId ?? null,
        userId: actor,
        ...(scope.scope ? { scope: scope.scope } : {}),
      },
      ({ client, db }) =>
        fn({
          templates: new DrizzleNotificationTemplateRepository(db, scope.propertyId ?? null, actor, this.d.clock),
          revisions: new DrizzleTemplateRevisionRepository(db, actor, this.d.clock),
          whatsapp: new DrizzleWhatsAppMappingRepository(db, actor),
          audit: new PgAuditRecorder(client, this.d),
          idempotency: new PgIdempotencyLedger(client, {
            schema: COMMUNICATIONS_SCHEMA,
            retentionMs: COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS,
            pendingLeaseMs: COMMUNICATIONS_PENDING_CLAIM_LEASE_MS,
          }),
        }),
    );
  }
}
