import { abort, abortable, auditBy, must, type RequestMeta } from '@propsquare/application-kernel';
import { changeSeries, normalizePrefix, validateNextNumber } from '@propsquare/domain-receivables';
import { domainError, err, ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import { toSeriesDto, type NumberSeriesDto } from './dto';
import type { NumberSeriesRow, R, ReceivablesDeps } from './ports';

export interface NumberSeriesPatch {
  readonly prefix?: string | undefined;
  readonly nextNumber?: number | undefined;
}

/** ADM-04 / OQ-68 / OQ-69: number series of a property. GET never writes. */
export class NumberSeriesService {
  constructor(private readonly d: ReceivablesDeps) {}

  async list(actor: Actor, propertyId: string, meta: RequestMeta): R<NumberSeriesDto[]> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'number_series' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) =>
      ok((await tx.series.listForProperty()).map(toSeriesDto)),
    );
  }

  /** ADM-04 / OQ-68: the prefix and next number are editable until the series first issues a number. */
  async update(
    actor: Actor,
    propertyId: string,
    seriesId: string,
    patch: NumberSeriesPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<NumberSeriesDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, {
      type: 'number_series',
      id: seriesId,
    });
    if (!e.ok) return e;
    const checked = validatePatch(patch);
    if (!checked.ok) return checked;

    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.series.get(seriesId, { forUpdate: true });
          if (!row) return deny({ type: 'number_series', id: seriesId });
          if (row.version !== expectedVersion) abort(versionConflict());
          const changed = must(
            changeSeries(
              { prefix: row.prefix, nextNumber: row.nextNumber, firstUsedAt: row.firstUsedAt?.toISOString() ?? null },
              checked.value,
            ),
          );
          const next: NumberSeriesRow = {
            ...row,
            prefix: changed.prefix,
            nextNumber: changed.nextNumber,
            version: row.version + 1,
          };
          if (!(await tx.series.update(next, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.number_series.updated',
            entityType: 'number_series',
            entityId: seriesId,
            tenantId: e.value.tenantId,
            propertyId,
            before: { prefix: row.prefix, nextNumber: row.nextNumber },
            after: { prefix: next.prefix, nextNumber: next.nextNumber },
          });
          return ok(toSeriesDto(next));
        }),
      ),
    );
  }
}

function validatePatch(patch: NumberSeriesPatch): Result<{ prefix?: string; nextNumber?: number }, DomainError> {
  const out: { prefix?: string; nextNumber?: number } = {};
  if (patch.prefix !== undefined) {
    const p = normalizePrefix(patch.prefix);
    if (!p.ok) return p;
    out.prefix = p.value;
  }
  if (patch.nextNumber !== undefined) {
    const n = validateNextNumber(patch.nextNumber);
    if (!n.ok) return n;
    out.nextNumber = n.value;
  }
  if (out.prefix === undefined && out.nextNumber === undefined)
    return err(
      domainError('VALIDATION_FAILED', 'Validation failed', [{ field: 'body', message: 'nothing to change' }]),
    );
  return ok(out);
}
