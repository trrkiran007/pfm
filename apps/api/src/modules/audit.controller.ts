import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import type { AuditFilters } from '@propsquare/application-audit';
import type { RequestMeta } from '@propsquare/application-kernel';
import { AuditQuerySchema } from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo } from '../http/shape';

function filtersOf(q: ReturnType<typeof AuditQuerySchema.parse>): AuditFilters {
  return {
    ...(q.actorUserId ? { actorUserId: q.actorUserId } : {}),
    ...(q.entityType ? { entityType: q.entityType } : {}),
    ...(q.entityId ? { entityId: q.entityId } : {}),
    ...(q.action ? { action: q.action } : {}),
    ...(q.propertyId ? { propertyId: q.propertyId } : {}),
    ...(q.from ? { from: new Date(q.from) } : {}),
    ...(q.to ? { to: new Date(q.to) } : {}),
  };
}

/** ADM-01 / ADM-02: audit search and CSV export (exports are audited, ADM-01). */
@Controller({ path: 'audit-logs', version: '1' })
export class AuditController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get()
  async search(@CurrentActor() actor: Actor, @Query() q: unknown, @Meta() meta: RequestMeta) {
    const p = parse(AuditQuerySchema, q);
    const r = unwrap(
      await this.s.audit.search(
        actor,
        filtersOf(p),
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    return { items: r.items.map(({ userAgent: _ua, ...rest }) => rest), pageInfo: pageInfo(r.nextCursor) };
  }

  @Get('export')
  @Header('content-type', 'text/csv; charset=utf-8')
  @Header('content-disposition', 'attachment; filename="audit-log.csv"')
  async export(@CurrentActor() actor: Actor, @Query() q: unknown, @Meta() meta: RequestMeta) {
    const p = parse(AuditQuerySchema.omit({ cursor: true, limit: true }), q);
    return unwrap(await this.s.audit.exportCsv(actor, filtersOf({ ...p, limit: 50 }), meta));
  }
}
