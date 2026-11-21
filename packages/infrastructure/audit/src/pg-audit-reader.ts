import type { AuditFilters, AuditReader, AuditRecordView } from '@propsquare/application-audit';
import type { RequestMeta } from '@propsquare/application-kernel';
import type { Actor, Clock, IdGenerator } from '@propsquare/shared-kernel';
import { PgAuditRecorder } from './pg-audit-recorder';
import { withRequestTransaction, type Pool } from '@propsquare/platform';
import { auditRecordsToCsv, searchAuditLog } from './audit-query';

/** AuditReader adapter: one read transaction under the tenant's RLS context. */
export class PgAuditReader implements AuditReader {
  constructor(
    private readonly pool: Pool,
    private readonly kek: Buffer,
    private readonly deps: { ids: IdGenerator; clock: Clock },
  ) {}

  async recordExport(actor: Actor, tenantId: string, rows: number, filters: AuditFilters, meta: RequestMeta) {
    await withRequestTransaction(this.pool, { tenantId, userId: actor.userId }, ({ client }) =>
      new PgAuditRecorder(client, { kek: this.kek, ...this.deps }).record({
        action: 'audit.log.exported',
        entityType: 'audit_log',
        entityId: null,
        tenantId,
        propertyId: filters.propertyId ?? null,
        actorUserId: actor.userId,
        actorKind: 'user',
        meta,
        after: { rows, filters: { ...filters, from: filters.from?.toISOString(), to: filters.to?.toISOString() } },
      }),
    );
  }

  async search(tenantId: string, userId: string, filters: AuditFilters, page: { limit: number; cursor?: string }) {
    const res = await withRequestTransaction(this.pool, { tenantId, userId }, ({ client }) =>
      searchAuditLog(
        client,
        this.kek,
        filters,
        page.cursor ? { limit: page.limit, cursor: page.cursor } : { limit: page.limit },
      ),
    );
    return { items: res.items as AuditRecordView[], nextCursor: res.nextCursor };
  }

  toCsv(records: readonly AuditRecordView[]) {
    return auditRecordsToCsv(records.map((r) => ({ ...r, tenantId: null })));
  }
}
