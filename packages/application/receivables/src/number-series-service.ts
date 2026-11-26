import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  changeSeries,
  normalizePrefix,
  planOpenYear,
  validateNextNumber,
  type SeriesKind,
} from '@propsquare/domain-receivables';
import {
  domainError,
  err,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import { startMonthOf, toSeriesDto, type NumberSeriesDto } from './dto';
import { datedHolders, holderOf, refusePrefixClash } from './prefix-rules';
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
      const startMonth = startMonthOf(await tx.settings.get());
      // I5 slice 2 (API-03): receipt series are not part of this I4 contract (its series enum is invoice and opening).
      return ok(
        (await tx.series.listForProperty())
          .filter((r) => r.series !== 'receipt')
          .map((r) => toSeriesDto(r, startMonth)),
      );
    });
  }

  /** API-08: one keyset page by id. */
  async page(actor: Actor, propertyId: string, request: PageRequest, meta: RequestMeta): R<Page<NumberSeriesDto>> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'number_series' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const startMonth = startMonthOf(await tx.settings.get());
      const { items, nextCursor } = await tx.series.page(request);
      return ok({ items: items.map((r) => toSeriesDto(r, startMonth)), nextCursor });
    });
  }

  /**
   * OQ-84 / OQ-68: opens the current or the next property-local financial year of one entity and kind when it is absent
   * and the entity is live in it, with the prefix of its latest series, number 1 and nothing used. Accountant and tenant
   * administrator (billing_setup:update). Idempotent under the key (ADR-0007): the claim comes first, as in an entity
   * create, then the posting gate.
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
                const settings = await tx.settings.lockGateForUpdate();
                const entity = await tx.entities.get(input.collectingEntityId);
                if (!entity) return deny({ type: 'collecting_entity', id: input.collectingEntityId });
                const { prefix } = must(
                  planOpenYear({
                    requested: input.financialYear,
                    today: localDateInZone(this.d.clock.now(), e.value.timezone),
                    startMonth: settings.settings.financialYearStartMonth,
                    period: entity,
                    cancelled: entity.cancelledAt !== null,
                    series: (await tx.series.forEntity(entity.id)).filter(
                      (r) => r.series === input.series && r.retiredAt === null,
                    ),
                  }),
                );
                const row: NumberSeriesRow = {
                  id: this.d.ids.next(),
                  tenantId: e.value.tenantId,
                  propertyId,
                  collectingEntityId: entity.id,
                  series: input.series,
                  financialYear: input.financialYear,
                  taxRegistration: entity.taxRegistration,
                  prefix,
                  nextNumber: 1,
                  startNumber: 1,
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
                  after: {
                    collectingEntityId: entity.id,
                    series: row.series,
                    financialYear: row.financialYear,
                    prefix,
                  },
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
          // The gate serialises this with opening a year and with an entity edit: both read the latest prefix.
          const settings = await tx.settings.lockGateForUpdate();
          const found = await tx.series.get(seriesId);
          // I5 slice 2 (API-03): a receipt series is not changed through this I4 route (not found here).
          if (!found || found.series === 'receipt') return deny({ type: 'number_series', id: seriesId });
          // Lock order: the gate, the registration's prefixes, the series row last (ADR-0015).
          const holders =
            checked.value.prefix !== undefined && checked.value.prefix !== found.prefix
              ? await tx.prefixes.lockHolders(found.taxRegistration)
              : null;
          const row = await tx.series.get(seriesId, { forUpdate: true });
          if (!row) return deny({ type: 'number_series', id: seriesId });
          if (row.version !== expectedVersion) abort(versionConflict());
          const changed = must(
            changeSeries(
              { prefix: row.prefix, nextNumber: row.nextNumber, firstUsedAt: row.firstUsedAt?.toISOString() ?? null },
              checked.value,
            ),
          );
          if (holders) {
            // OQ-69 / OQ-84 / M5: free in every year in which this prefix will be held or carried, by either kind.
            const entity = await tx.entities.get(row.collectingEntityId);
            if (!entity) return deny({ type: 'number_series', id: seriesId });
            const now = this.d.clock.now();
            const today = localDateInZone(now, e.value.timezone);
            const after = (await tx.series.forEntity(entity.id)).map((r) =>
              r.id === row.id ? { ...r, prefix: changed.prefix } : r,
            );
            const self = holderOf(entity, after, settings.settings.financialYearStartMonth, today);
            const others = datedHolders(
              holders.filter((h) => h.entityId !== entity.id),
              self,
              now,
            );
            refusePrefixClash(self, others, new Set([changed.prefix]));
          }
          const next: NumberSeriesRow = {
            ...row,
            prefix: changed.prefix,
            nextNumber: changed.nextNumber,
            // M1: before the first use the configured next number is the series' start (the gaps are counted from it).
            startNumber: row.firstUsedAt === null ? changed.nextNumber : row.startNumber,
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
          return ok(toSeriesDto(next, settings.settings.financialYearStartMonth));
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
