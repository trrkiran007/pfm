import type {
  CommunicationsScope,
  CommunicationsTx,
  CommunicationsUnitOfWork,
  StoredIdempotency,
} from '@propsquare/application-communications';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { PgIdempotencyLedger, withRequestTransaction, type Pool } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { DrizzleNotificationTemplateRepository, DrizzleWhatsAppMappingRepository } from './repositories';
import { COMMUNICATIONS_SCHEMA } from './schema';

/** ADR-0007 retention of communications idempotency claims (a day): a repeated key after that is a new request. */
export const COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface CommunicationsInfraDeps {
  readonly pool: Pool;
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Every communications unit of work is one PostgreSQL transaction with the RLS context of its scope (ADR-0004). */
export class PgCommunicationsUnitOfWork implements CommunicationsUnitOfWork {
  constructor(private readonly d: CommunicationsInfraDeps) {}

  /** Same key layout as PgIdempotencyLedger: `<actor>:<key>` under the tenant; an expired claim is not a record. */
  storedIdempotency(
    scope: { tenantId: string; propertyId: string },
    actorId: string,
    key: string,
  ): Promise<StoredIdempotency | null> {
    return withRequestTransaction(
      this.d.pool,
      { tenantId: scope.tenantId, propertyId: scope.propertyId, userId: actorId },
      async ({ client }) => {
        const { rows } = await client.query<{
          request_hash: string;
          status_code: number | null;
          response: unknown;
          created_at: Date;
        }>(
          `SELECT request_hash, status_code, response, created_at FROM communications.idempotency_key WHERE tenant_id = $1 AND key = $2`,
          [scope.tenantId, `${actorId}:${key}`],
        );
        const row = rows[0];
        if (!row) return null;
        if (
          this.d.clock.now().getTime() - new Date(row.created_at).getTime() >=
          COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS
        )
          return null;
        return { requestHash: row.request_hash, statusCode: row.status_code, response: row.response };
      },
    );
  }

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
          whatsapp: new DrizzleWhatsAppMappingRepository(db, actor),
          audit: new PgAuditRecorder(client, this.d),
          idempotency: new PgIdempotencyLedger(client, {
            schema: COMMUNICATIONS_SCHEMA,
            retentionMs: COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS,
          }),
        }),
    );
  }
}
