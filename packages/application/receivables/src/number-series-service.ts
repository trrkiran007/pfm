import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { changeSeries, normalizePrefix, validateNextNumber, type SeriesKind } from '@propsquare/domain-receivables';
import { domainError, err, ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, invalidState, versionConflict } from './access';
import { toSeriesDto, type NumberSeriesDto } from './dto';
import type { NumberSeriesRow, R, ReceivablesDeps } from './ports';

export interface OpenSeriesInput {
  readonly collectingEntityId: string;
  readonly series: SeriesKind;
  readonly financialYear: number;
}

export interface OpenSeriesIdempotency {
  readonly key: string;
  readonly requestHash: string;
}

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
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const startMonth = (await tx.settings.get())?.settings.financialYearStartMonth ?? DEFAULT_START_MONTH;
      return ok((await tx.series.listForProperty()).map((r) => toSeriesDto(r, startMonth)));
    });
  }

  /**
   * OQ-84: opens the next financial year's series of one entity and kind, with the prefix of its latest year, number 1 and
   * nothing used. Accountant and tenant administrator (billing_setup:update). Idempotent under the key (ADR-0007).
   */
  async open(
    actor: Actor,
    propertyId: string,
    input: OpenSeriesInput,
    idempotency: OpenSeriesIdempotency,
    meta: RequestMeta,
  ): R<IdempotentResponse<NumberSeriesDto>> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'number_series' });
    if (!e.ok) return e;
    if (!Number.isInteger(input.financialYear) || input.financialYear < 2000 || input.financialYear > 2999)
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'financialYear', message: 'must be a year from 2000 to 2999' },
        ]),
      );

    const stored = await this.d.uow.storedIdempotency(
      { tenantId: e.value.tenantId, propertyId },
      actor.userId,
      idempotency.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idempotency.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as NumberSeriesDto, replayed: true });
    }

    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const settings = await tx.settings.lockGateForUpdate();
          const entity = await tx.entities.get(input.collectingEntityId);
          if (!entity || entity.cancelledAt !== null)
            return deny({ type: 'collecting_entity', id: input.collectingEntityId });
          return ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: idempotency.key,
                tenantId: e.value.tenantId,
                actorId: actor.userId,
                requestHash: idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                const sameKind = (await tx.series.forEntity(entity.id)).filter(
                  (r) => r.series === input.series && r.retiredAt === null,
                );
                const latest = sameKind.reduce<NumberSeriesRow | null>(
                  (best, r) => (best === null || r.financialYear > best.financialYear ? r : best),
                  null,
                );
                if (!latest) abort(invalidState('The collecting entity has no series of this kind to open a year for'));
                if (input.financialYear !== latest.financialYear + 1)
                  abort(
                    domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
                      { field: 'financialYear', message: 'must be the year after the latest year of this series' },
                    ]),
                  );
                const row: NumberSeriesRow = {
                  id: this.d.ids.next(),
                  tenantId: e.value.tenantId,
                  propertyId,
                  collectingEntityId: entity.id,
                  series: input.series,
                  financialYear: input.financialYear,
                  taxRegistration: entity.taxRegistration,
                  prefix: latest.prefix,
                  nextNumber: 1,
                  firstUsedAt: null,
                  retiredAt: null,
                  version: 1,
                };
                await tx.series.insert([row]);
                await tx.audit.record({
                  ...auditBy(actor, meta),
                  action: 'receivables.number_series.opened',
                  entityType: 'number_series',
                  entityId: row.id,
                  tenantId: e.value.tenantId,
                  propertyId,
                  after: { collectingEntityId: entity.id, series: row.series, financialYear: row.financialYear },
                });
                return { status: 201, body: toSeriesDto(row, settings.settings.financialYearStartMonth) };
              },
            ),
          );
        }),
      ),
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
          const settings = await tx.settings.get();
          const row = await tx.series.get(seriesId, { forUpdate: true });
          if (!row) return deny({ type: 'number_series', id: seriesId });
          if (row.version !== expectedVersion) abort(versionConflict());
          const changed = must(
            changeSeries(
              { prefix: row.prefix, nextNumber: row.nextNumber, firstUsedAt: row.firstUsedAt?.toISOString() ?? null },
              checked.value,
            ),
          );
          // OQ-69 / OQ-82 (M5): the other series of the same entity and year keep a different prefix.
          const sibling = (await tx.series.forEntity(row.collectingEntityId)).some(
            (r) =>
              r.id !== row.id &&
              r.retiredAt === null &&
              r.financialYear === row.financialYear &&
              r.prefix === changed.prefix,
          );
          if (sibling)
            abort(
              domainError(
                AppErrorCodes.CONFLICT,
                'The other series of this collecting entity already uses this prefix',
                [{ field: 'prefix' }],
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
          return ok(toSeriesDto(next, settings?.settings.financialYearStartMonth ?? DEFAULT_START_MONTH));
        }),
      ),
    );
  }
}

/** Until the property has a settings row, the BRD default April start applies (OQ-68). */
const DEFAULT_START_MONTH = 4;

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
