import { activeTenant, guard, type AccessDenialLog, type Page, type RequestMeta } from '@propsquare/application-kernel';
import { ok, permissionScope, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';

/** Row visibility for scoped readers: property ids (null = all) with optional action-prefix limit. */
export interface AuditScope {
  readonly propertyIds: readonly string[] | null;
  readonly actionPrefixes?: readonly string[];
}

export interface AuditFilters {
  /** OR-combined visibility scopes (M1); absent = whole tenant. */
  readonly scopes?: readonly AuditScope[];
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
    // M1: scope and qualifiers come only from grants that carry audit:read, resolved per property.
    const scope = permissionScope(actor, tid.value, 'audit:read');
    const finance = (q: ReadonlySet<string>, unrestricted: boolean) => !unrestricted && q.has('finance_events_only');
    let scopes: AuditScope[] | null;
    if (scope.tenantWide) {
      scopes = finance(scope.tenantWide.qualifiers, scope.tenantWide.unrestricted)
        ? [{ propertyIds: null, actionPrefixes: FINANCE_ACTION_PREFIXES }]
        : null;
    } else {
      const visible = scope.properties.filter((p) => !filters.propertyId || p.propertyId === filters.propertyId);
      if (visible.length === 0) return ok({ items: [], nextCursor: null });
      const full = visible.filter((p) => !finance(p.qualifiers, p.unrestricted)).map((p) => p.propertyId);
      const fin = visible.filter((p) => finance(p.qualifiers, p.unrestricted)).map((p) => p.propertyId);
      scopes = [
        ...(full.length ? [{ propertyIds: full }] : []),
        ...(fin.length ? [{ propertyIds: fin, actionPrefixes: FINANCE_ACTION_PREFIXES }] : []),
      ];
    }
    return ok(await this.reader.search(tid.value, actor.userId, scopes ? { ...filters, scopes } : filters, page));
  }

  async exportCsv(actor: Actor, filters: AuditFilters, meta: RequestMeta): Promise<Result<string, DomainError>> {
    const r = await this.search(actor, filters, { limit: EXPORT_ROW_CAP }, meta);
    if (!r.ok) return r;
    await this.reader.recordExport(actor, actor.activeTenantId as string, r.value.items.length, filters, meta);
    return ok(this.reader.toCsv(r.value.items));
  }
}
