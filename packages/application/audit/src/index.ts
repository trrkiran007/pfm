import { activeTenant, guard, type AccessDenialLog, type Page, type RequestMeta } from '@propsquare/application-kernel';
import { ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';

export interface AuditFilters {
  readonly actorUserId?: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly action?: string;
  readonly actionPrefixes?: readonly string[];
  readonly propertyId?: string;
  readonly from?: Date;
  readonly to?: Date;
}

export interface AuditRecordView {
  readonly id: string;
  readonly propertyId: string | null;
  readonly actorUserId: string | null;
  readonly actorKind: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly requestId: string | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
  readonly occurredAt: string;
}

/** Port: reads the audit log under the tenant's RLS context (infrastructure-audit). */
export interface AuditReader {
  search(
    tenantId: string,
    userId: string,
    filters: AuditFilters,
    page: { limit: number; cursor?: string },
  ): Promise<Page<AuditRecordView>>;
  toCsv(records: readonly AuditRecordView[]): string;
  /** ADM-01: exports are audited events themselves. */
  recordExport(actor: Actor, tenantId: string, rows: number, filters: AuditFilters, meta: RequestMeta): Promise<void>;
}

/** Action prefixes counted as finance events for ACCOUNTANT `finance_events_only` (section 4). */
export const FINANCE_ACTION_PREFIXES = ['receivables.'] as const;
export const EXPORT_ROW_CAP = 10_000;

/** ADM-01 / ADM-02: search and export the audit log. Exports are themselves audited. */
export class AuditService {
  constructor(
    private readonly reader: AuditReader,
    private readonly denials: AccessDenialLog,
  ) {}

  async search(
    actor: Actor,
    filters: AuditFilters,
    page: { limit: number; cursor?: string },
    meta: RequestMeta,
  ): Promise<Result<Page<AuditRecordView>, DomainError>> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.denials,
      actor,
      'audit:read',
      { tenantId: tid.value, propertyId: filters.propertyId ?? null, entityType: 'audit_log' },
      meta,
    );
    if (!g.ok) return g;
    const scoped: AuditFilters = g.value.qualifiers.has('finance_events_only')
      ? { ...filters, actionPrefixes: FINANCE_ACTION_PREFIXES }
      : filters;
    // Property-scoped staff see only their properties' records.
    const props = actor.grants.filter((x) => x.tenantId === tid.value);
    if (!props.some((x) => x.role === 'TENANT_ADMIN') && !filters.propertyId) {
      const own = [...new Set(props.map((x) => x.propertyId).filter((x): x is string => !!x))];
      if (own.length === 1)
        return ok(await this.reader.search(tid.value, actor.userId, { ...scoped, propertyId: own[0] as string }, page));
      if (own.length === 0) return ok({ items: [], nextCursor: null });
      // Several properties: query each and merge newest first (bounded by the page size).
      const pages = await Promise.all(
        own.map((p) =>
          this.reader.search(tid.value, actor.userId, { ...scoped, propertyId: p }, { limit: page.limit }),
        ),
      );
      const items = pages
        .flatMap((p) => p.items)
        .sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : -1))
        .slice(0, page.limit);
      return ok({ items, nextCursor: null });
    }
    return ok(await this.reader.search(tid.value, actor.userId, scoped, page));
  }

  async exportCsv(actor: Actor, filters: AuditFilters, meta: RequestMeta): Promise<Result<string, DomainError>> {
    const r = await this.search(actor, filters, { limit: EXPORT_ROW_CAP }, meta);
    if (!r.ok) return r;
    await this.reader.recordExport(actor, actor.activeTenantId as string, r.value.items.length, filters, meta);
    return ok(this.reader.toCsv(r.value.items));
  }
}
