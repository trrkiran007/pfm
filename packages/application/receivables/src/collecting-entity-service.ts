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
import {
  blockersOfChange,
  cancelPendingChange,
  editableFields,
  effectiveOn,
  normalizePrefix,
  planChange,
  planFirstEntity,
  ReceivablesErrorCodes,
  SERIES_KINDS,
  validateBankDetails,
  validateLegalName,
  validateTaxRegistration,
  type BankDetails,
  type CollectingEntityFacts,
  type SeriesKind,
} from '@propsquare/domain-receivables';
import {
  domainError,
  err,
  isLocalDate,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, invalidState, requireTenantAdmin, versionConflict, type Entered } from './access';
import { COLLECTING_ENTITY_CHANGED, type CollectingEntityChange, type CollectingEntityChangedPayload } from './events';
import { startYearOn, toEntityDto, type CollectingEntityDto } from './dto';
import type { CollectingEntityRow, NumberSeriesRow, R, ReceivablesDeps, ReceivablesTx } from './ports';

export interface BankDetailsInput {
  readonly accountHolderName: string;
  readonly accountNumber: string;
  readonly ifsc: string;
  readonly bankName: string;
}

export interface CreateCollectingEntityInput {
  readonly legalName: string;
  readonly taxRegistration?: string | null | undefined;
  readonly bank: BankDetailsInput;
  /** Only for the first entity; a change takes effect the next property-local day (OQ-67). */
  readonly effectiveFrom?: LocalDate | undefined;
  /** Prefixes of the two series of the entity's first financial year (OQ-69; defaults INV and OPN). */
  readonly invoicePrefix?: string | undefined;
  readonly openingPrefix?: string | undefined;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

export interface UpdateCollectingEntityPatch {
  readonly legalName?: string | undefined;
  readonly taxRegistration?: string | null | undefined;
  readonly bank?: BankDetailsInput | undefined;
  readonly effectiveFrom?: LocalDate | undefined;
}

const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

const toFacts = (row: CollectingEntityRow, used: Set<string>): CollectingEntityFacts => ({
  id: row.id,
  effectiveFrom: row.effectiveFrom,
  cancelled: row.cancelledAt !== null,
  used: used.has(row.id),
});

/** Stable audit and event fields. Bank details are never in an audit entry or an event (ADR-0014, RWA-01). */
const auditFields = (row: CollectingEntityRow) => ({
  legalName: row.legalName,
  taxRegistration: row.taxRegistration,
  effectiveFrom: row.effectiveFrom,
  effectiveTo: row.effectiveTo,
});

/** RWA-01 / OQ-67 / OQ-73: the collecting entity of a property (create, edit while unused, cancel a change, read). */
export class CollectingEntityService {
  constructor(private readonly d: ReceivablesDeps) {}

  /** RWA-01: list with status and masked bank details. Reads write nothing. */
  async list(actor: Actor, propertyId: string, meta: RequestMeta): R<CollectingEntityDto[]> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'collecting_entity' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const rows = await tx.entities.listForProperty();
      return ok(await this.view(tx, rows, e.value));
    });
  }

  async get(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<CollectingEntityDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'collecting_entity', id });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'billing_setup:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.entities.get(id);
          if (!row) return deny({ type: 'collecting_entity', id });
          const [dto] = await this.view(tx, [row as CollectingEntityRow], e.value);
          return ok(dto as CollectingEntityDto);
        }),
      ),
    );
  }

  /**
   * RWA-01 / OQ-67: create the first entity (back-dated allowed) or schedule a change for the next property-local day.
   * One transaction under the idempotency ledger (ADR-0007): the posting gate first, then the entities and the change
   * guard, then the rows, the two default series of the financial year, audit and event.
   */
  async create(
    actor: Actor,
    propertyId: string,
    input: CreateCollectingEntityInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<CollectingEntityDto>> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:create', meta, { type: 'collecting_entity' });
    if (!e.ok) return e;
    const admin = requireTenantAdmin(e.value, 'billing_setup:create');
    if (!admin.ok) return admin;
    const checked = validateCreate(input);
    if (!checked.ok) return checked;
    const { legalName, taxRegistration, bank, invoicePrefix, openingPrefix } = checked.value;

    const stored = await this.d.uow.storedIdempotency(
      { tenantId: e.value.tenantId, propertyId },
      actor.userId,
      input.idempotency.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== input.idempotency.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as CollectingEntityDto, replayed: true });
    }

    return auditDenialAfter(this.d, actor, 'billing_setup:create', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) =>
          ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: input.idempotency.key,
                tenantId: e.value.tenantId,
                actorId: actor.userId,
                requestHash: input.idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                const created = must(
                  await this.insertEntity(tx, actor, propertyId, e.value, meta, {
                    legalName,
                    taxRegistration,
                    bank,
                    effectiveFrom: input.effectiveFrom,
                    invoicePrefix,
                    openingPrefix,
                  }),
                );
                return { status: 201, body: created };
              },
            ),
          ),
        ),
      ),
    );
  }

  /** RWA-01: edit an unused entity. Only the first entity may move its start date (OQ-67). Optimistic version. */
  async update(
    actor: Actor,
    propertyId: string,
    id: string,
    patch: UpdateCollectingEntityPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<CollectingEntityDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'collecting_entity', id });
    if (!e.ok) return e;
    const admin = requireTenantAdmin(e.value, 'billing_setup:update');
    if (!admin.ok) return admin;
    const checked = validatePatch(patch);
    if (!checked.ok) return checked;

    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const gate = await tx.settings.lockGateForUpdate();
          const rows = await tx.entities.listForProperty();
          const row = await tx.entities.get(id, { forUpdate: true });
          if (!row) return deny({ type: 'collecting_entity', id });
          if (row.version !== expectedVersion) abort(versionConflict());
          const used = await tx.entities.usedIds(rows.map((r) => r.id));
          const isFirst = rows.find((r) => r.cancelledAt === null)?.id === id;
          const fields = must(editableFields(toFacts(row, used), { isFirst }));
          const today = localDateInZone(this.d.clock.now(), e.value.timezone);

          let effectiveFrom = row.effectiveFrom;
          if (checked.value.effectiveFrom !== undefined) {
            if (!fields.effectiveFrom)
              abort(invalidState('Only the first collecting entity can change its start date'));
            effectiveFrom = must(planFirstEntity({ today, requested: checked.value.effectiveFrom }));
            const series = await tx.series.forEntity(id);
            const yearNow = series[0]?.financialYear;
            if (yearNow !== undefined && startYearOn(effectiveFrom, gate.settings.financialYearStartMonth) !== yearNow)
              abort(invalidState('The start date must stay in the financial year of the entity series'));
          }
          const bank = checked.value.bank;
          const sealed = bank ? await this.d.bank.seal(bank, id) : row.sealed;
          const taxRegistration =
            checked.value.taxRegistration !== undefined ? checked.value.taxRegistration : row.taxRegistration;
          const legalName = checked.value.legalName ?? row.legalName;
          const next: CollectingEntityRow = {
            ...row,
            legalName,
            taxRegistration,
            effectiveFrom,
            sealed,
            accountLast4: bank ? bank.accountNumber.slice(-4) : row.accountLast4,
            version: row.version + 1,
          };
          if (taxRegistration !== row.taxRegistration) await tx.series.setTaxRegistrationForEntity(id, taxRegistration);
          if (!(await tx.entities.update(next, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.collecting_entity.updated',
            entityType: 'collecting_entity',
            entityId: id,
            tenantId: e.value.tenantId,
            propertyId,
            before: auditFields(row),
            after: { ...auditFields(next), bankDetailsChanged: bank !== undefined },
          });
          await this.event(tx, e.value.tenantId, propertyId, id, 'updated', next);
          const bankNow = await this.d.bank.open(sealed, id);
          return ok(toEntityDto(next, bankNow, used.has(id), today));
        }),
      ),
    );
  }

  /** OQ-67: cancel a scheduled change before its date. Its unused series are retired, the predecessor runs on. */
  async cancelChange(
    actor: Actor,
    propertyId: string,
    id: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<CollectingEntityDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'collecting_entity', id });
    if (!e.ok) return e;
    const admin = requireTenantAdmin(e.value, 'billing_setup:update');
    if (!admin.ok) return admin;

    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          await tx.settings.lockGateForUpdate();
          const rows = await tx.entities.listForProperty();
          const row = await tx.entities.get(id, { forUpdate: true });
          if (!row) return deny({ type: 'collecting_entity', id });
          if (row.version !== expectedVersion) abort(versionConflict());
          const used = await tx.entities.usedIds([id]);
          const today = localDateInZone(this.d.clock.now(), e.value.timezone);
          if (used.has(id)) abort(invalidState('The collecting entity is in use and its change cannot be cancelled'));
          must(cancelPendingChange(toFacts(row, used), today));
          const predecessor = rows.find(
            (r) => r.cancelledAt === null && r.id !== id && r.effectiveTo === row.effectiveFrom,
          );
          const now = this.d.clock.now();
          const next: CollectingEntityRow = { ...row, cancelledAt: now, version: row.version + 1 };
          // The change is cancelled first: a live change would overlap the predecessor's open period (OQ-67).
          if (!(await tx.entities.update(next, expectedVersion))) abort(versionConflict());
          if (predecessor) await tx.entities.setEffectiveTo(predecessor.id, null);
          await tx.series.retireUnusedForEntity(id, now);
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.collecting_entity.change_cancelled',
            entityType: 'collecting_entity',
            entityId: id,
            tenantId: e.value.tenantId,
            propertyId,
            before: auditFields(row),
            after: { cancelledAt: now.toISOString() },
          });
          await this.event(tx, e.value.tenantId, propertyId, id, 'cancelled', next);
          const bank = await this.d.bank.open(row.sealed, id);
          return ok(toEntityDto(next, bank, false, today));
        }),
      ),
    );
  }

  /** The write of a new entity (inside the idempotent write): gate, guard, rows, series, audit, event. */
  private async insertEntity(
    tx: ReceivablesTx,
    actor: Actor,
    propertyId: string,
    e: Entered,
    meta: RequestMeta,
    input: {
      legalName: string;
      taxRegistration: string | null;
      bank: BankDetails;
      effectiveFrom: LocalDate | undefined;
      invoicePrefix: string;
      openingPrefix: string;
    },
  ): Promise<Result<CollectingEntityDto, DomainError>> {
    const gate = await tx.settings.lockGateForUpdate();
    const now = this.d.clock.now();
    const today = localDateInZone(now, e.timezone);
    const rows = await tx.entities.listForProperty();
    const used = await tx.entities.usedIds(rows.map((r) => r.id));
    const facts = rows.map((r) => toFacts(r, used));
    const live = facts.filter((f) => !f.cancelled);

    let effectiveFrom: LocalDate;
    let change: CollectingEntityChange;
    let predecessor: CollectingEntityRow | null = null;
    if (live.length === 0) {
      const first = planFirstEntity({ today, requested: input.effectiveFrom });
      if (!first.ok) return first;
      effectiveFrom = first.value;
      change = 'created';
    } else {
      if (input.effectiveFrom !== undefined)
        return err(invalid('effectiveFrom', 'a change takes effect the next property-local day and cannot be dated'));
      const planned = planChange({ today, live: facts });
      if (!planned.ok) return planned;
      const blockers = blockersOfChange(await tx.usage.usage());
      if (blockers.length > 0)
        return err(
          domainError(
            ReceivablesErrorCodes.ENTITY_CHANGE_BLOCKED,
            'The collecting entity cannot change while the property has open balances, advances or unfinished runs',
            [{ blockers }],
          ),
        );
      const inForce = effectiveOn(live, today);
      if (!inForce) abort(invalidState('No collecting entity is in force to change'));
      predecessor = rows.find((r) => r.id === inForce.id) ?? null;
      effectiveFrom = planned.value.effectiveFrom;
      change = 'scheduled';
    }

    const id = this.d.ids.next();
    const sealed = await this.d.bank.seal(input.bank, id);
    const row: CollectingEntityRow = {
      id,
      tenantId: e.tenantId,
      propertyId,
      legalName: input.legalName,
      taxRegistration: input.taxRegistration,
      effectiveFrom,
      effectiveTo: null,
      cancelledAt: null,
      accountLast4: input.bank.accountNumber.slice(-4),
      sealed,
      version: 1,
    };
    // The predecessor's open period ends before the new one starts: the no-overlap constraint (OQ-67) sees both at once.
    if (predecessor) await tx.entities.setEffectiveTo(predecessor.id, effectiveFrom);
    await tx.entities.insert(row);

    const year = startYearOn(effectiveFrom, gate.settings.financialYearStartMonth);
    const prefixes: Record<SeriesKind, string> = { invoice: input.invoicePrefix, opening: input.openingPrefix };
    const series: NumberSeriesRow[] = SERIES_KINDS.map((kind) => ({
      id: this.d.ids.next(),
      tenantId: e.tenantId,
      propertyId,
      collectingEntityId: id,
      series: kind,
      financialYear: year,
      taxRegistration: input.taxRegistration,
      prefix: prefixes[kind],
      nextNumber: 1,
      firstUsedAt: null,
      retiredAt: null,
      version: 1,
    }));
    await tx.series.insert(series);

    await tx.audit.record({
      ...auditBy(actor, meta),
      action: 'receivables.collecting_entity.created',
      entityType: 'collecting_entity',
      entityId: id,
      tenantId: e.tenantId,
      propertyId,
      after: { ...auditFields(row), change, bankDetailsSet: true },
    });
    await this.event(tx, e.tenantId, propertyId, id, change, row);
    return ok(toEntityDto(row, input.bank, false, today));
  }

  private async event(
    tx: ReceivablesTx,
    tenantId: string,
    propertyId: string,
    aggregateId: string,
    change: CollectingEntityChange,
    row: CollectingEntityRow,
  ): Promise<void> {
    const payload: CollectingEntityChangedPayload = {
      collectingEntityId: aggregateId,
      change,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: row.effectiveTo,
    };
    await tx.outbox.append({ type: COLLECTING_ENTITY_CHANGED, tenantId, propertyId, aggregateId, payload });
  }

  /** Masked views of rows (bank details are opened here, never returned in clear). */
  private async view(tx: ReceivablesTx, rows: CollectingEntityRow[], e: Entered): Promise<CollectingEntityDto[]> {
    const used = await tx.entities.usedIds(rows.map((r) => r.id));
    const today = localDateInZone(this.d.clock.now(), e.timezone);
    const out: CollectingEntityDto[] = [];
    for (const row of rows) {
      const bank = await this.d.bank.open(row.sealed, row.id);
      out.push(toEntityDto(row, bank, used.has(row.id), today));
    }
    return out;
  }
}

function validateCreate(input: CreateCollectingEntityInput): Result<
  {
    legalName: string;
    taxRegistration: string | null;
    bank: BankDetails;
    invoicePrefix: string;
    openingPrefix: string;
  },
  DomainError
> {
  const legal = validateLegalName(input.legalName);
  if (!legal.ok) return legal;
  const tax = validateTaxRegistration(input.taxRegistration);
  if (!tax.ok) return tax;
  const bank = validateBankDetails(input.bank);
  if (!bank.ok) return bank;
  const invoice = normalizePrefix(input.invoicePrefix ?? 'INV');
  if (!invoice.ok) return invoice;
  const opening = normalizePrefix(input.openingPrefix ?? 'OPN');
  if (!opening.ok) return opening;
  if (input.effectiveFrom !== undefined && !isLocalDate(input.effectiveFrom))
    return err(invalid('effectiveFrom', 'must be a date YYYY-MM-DD'));
  return ok({
    legalName: legal.value,
    taxRegistration: tax.value,
    bank: bank.value,
    invoicePrefix: invoice.value,
    openingPrefix: opening.value,
  });
}

function validatePatch(patch: UpdateCollectingEntityPatch): Result<
  {
    legalName?: string;
    taxRegistration?: string | null;
    bank?: BankDetails;
    effectiveFrom?: LocalDate;
  },
  DomainError
> {
  const out: { legalName?: string; taxRegistration?: string | null; bank?: BankDetails; effectiveFrom?: LocalDate } =
    {};
  if (patch.legalName !== undefined) {
    const legal = validateLegalName(patch.legalName);
    if (!legal.ok) return legal;
    out.legalName = legal.value;
  }
  if (patch.taxRegistration !== undefined) {
    const tax = validateTaxRegistration(patch.taxRegistration);
    if (!tax.ok) return tax;
    out.taxRegistration = tax.value;
  }
  if (patch.bank !== undefined) {
    const bank = validateBankDetails(patch.bank);
    if (!bank.ok) return bank;
    out.bank = bank.value;
  }
  if (patch.effectiveFrom !== undefined) {
    if (!isLocalDate(patch.effectiveFrom)) return err(invalid('effectiveFrom', 'must be a date YYYY-MM-DD'));
    out.effectiveFrom = patch.effectiveFrom;
  }
  return ok(out);
}
