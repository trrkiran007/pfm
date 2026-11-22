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
  firstFreeDefaultPrefix,
  initialSeriesYear,
  maskBankDetails,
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
  addDays,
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
import { toEntityDto, type CollectingEntityDto } from './dto';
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
  /** Prefixes of the two series of the entity's financial year (OQ-69). Absent: the first free default (OQ-83). */
  readonly invoicePrefix?: string | undefined;
  readonly openingPrefix?: string | undefined;
  /** OQ-86: a change names the entity it replaces and that entity's version. Required once an entity exists. */
  readonly replacesEntityId?: string | undefined;
  readonly replacesVersion?: number | undefined;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

/** The stored form of a created entity: the bank fields stay sealed, so the stored response holds no bank value in clear (OQ-85). */
export interface StoredCollectingEntity extends Omit<CollectingEntityDto, 'bank'> {
  readonly sealedBank: { readonly wrappedDek: readonly number[]; readonly sealed: readonly number[] };
}

/** OQ-83: how many times a default prefix is re-chosen after a racing property took it (the unique index decides). */
const MAX_DEFAULT_ATTEMPTS = 8;
const PREFIX_CONSTRAINT_FIELD = 'prefix';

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
   * RWA-01 / OQ-67 / OQ-86: create the first entity (back-dated allowed) or schedule a change for the next property-local
   * day, naming the entity it replaces. One transaction under the idempotency ledger (ADR-0007): the posting gate first,
   * then the entities and the change guard, then the rows, the two series of the financial year, audit and event.
   * Default prefixes (OQ-83) are chosen from a tenant-wide read first; a racing property that takes one makes the
   * unique index refuse the write, and the default is re-chosen (never a 500).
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
      return ok({
        status: stored.statusCode,
        body: await this.unseal(stored.response as StoredCollectingEntity),
        replayed: true,
      });
    }

    for (let attempt = 1; ; attempt++) {
      const prefixes = await this.choosePrefixes(actor, propertyId, e.value, checked.value, input);
      if (!prefixes.ok) return prefixes;
      const writing: SeriesWrite = { kind: null };
      const result = await this.createOnce(
        actor,
        propertyId,
        e.value,
        checked.value,
        input,
        prefixes.value,
        writing,
        meta,
      );
      if (result.ok || attempt >= MAX_DEFAULT_ATTEMPTS || !isDefaultClash(result.error, prefixes.value, writing)) {
        if (!result.ok) return result;
        return ok({
          status: result.value.status,
          body: await this.unseal(result.value.body),
          replayed: result.value.replayed,
        });
      }
    }
  }

  private async createOnce(
    actor: Actor,
    propertyId: string,
    e: Entered,
    checked: ValidCreate,
    input: CreateCollectingEntityInput,
    prefixes: ChosenPrefixes,
    writing: SeriesWrite,
    meta: RequestMeta,
  ): R<IdempotentResponse<StoredCollectingEntity>> {
    return auditDenialAfter(this.d, actor, 'billing_setup:create', e, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: actor.userId }, async (tx) =>
          ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: input.idempotency.key,
                tenantId: e.tenantId,
                actorId: actor.userId,
                requestHash: input.idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                const created = must(
                  await this.insertEntity(tx, actor, propertyId, e, meta, {
                    legalName: checked.legalName,
                    taxRegistration: checked.taxRegistration,
                    bank: checked.bank,
                    effectiveFrom: input.effectiveFrom,
                    prefixes,
                    writing,
                    replacesEntityId: input.replacesEntityId,
                    replacesVersion: input.replacesVersion,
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

  /**
   * OQ-83 / OQ-69: the prefixes of the new series. A prefix the user gives is kept (a clash is 409); an omitted one is the
   * first free default of the tenant under the same registration and financial year. The read is tenant-wide (no
   * property scope), taken before the write transaction opens.
   */
  private async choosePrefixes(
    actor: Actor,
    propertyId: string,
    e: Entered,
    checked: ValidCreate,
    input: CreateCollectingEntityInput,
  ): R<ChosenPrefixes> {
    if (checked.invoicePrefix !== undefined && checked.openingPrefix !== undefined)
      return ok({
        invoice: checked.invoicePrefix,
        opening: checked.openingPrefix,
        chosen: { invoice: false, opening: false },
      });
    const planned = await this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const settings = await tx.settings.get();
      const rows = await tx.entities.listForProperty();
      return { startMonth: settings?.settings.financialYearStartMonth ?? DEFAULT_START_MONTH, rows };
    });
    const today = localDateInZone(this.d.clock.now(), e.timezone);
    const live = planned.rows.filter((r) => r.cancelledAt === null);
    const effectiveFrom = live.length === 0 ? (input.effectiveFrom ?? today) : addDays(today, 1);
    const year = initialSeriesYear({ effectiveFrom, today, financialYearStartMonth: planned.startMonth });
    const taken = await this.d.uow.takenPrefixes(e.tenantId, checked.taxRegistration, year);
    for (const p of [checked.invoicePrefix, checked.openingPrefix]) if (p !== undefined) taken.add(p);
    const invoice = checked.invoicePrefix ?? firstFreeDefaultPrefix('invoice', taken);
    const opening = checked.openingPrefix ?? firstFreeDefaultPrefix('opening', taken);
    if (invoice === null || opening === null)
      // OQ-82 keeps NUMBER_SERIES_EXHAUSTED for the sequence: no free default is a conflict on the prefix (OQ-83).
      return err(
        domainError(AppErrorCodes.CONFLICT, 'No default prefix is free for this registration and year; enter one', [
          { field: PREFIX_CONSTRAINT_FIELD },
        ]),
      );
    return ok({
      invoice,
      opening,
      chosen: { invoice: checked.invoicePrefix === undefined, opening: checked.openingPrefix === undefined },
    });
  }

  /** OQ-85: the stored response is sealed; the answer shows the masked view, opened from the seal (never stored in clear). */
  private async unseal(stored: StoredCollectingEntity): Promise<CollectingEntityDto> {
    const { sealedBank, ...rest } = stored;
    const bank = await this.d.bank.open(
      { wrappedDek: Uint8Array.from(sealedBank.wrappedDek), sealed: Uint8Array.from(sealedBank.sealed) },
      stored.id,
    );
    return { ...rest, bank: maskBankDetails(bank) };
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
          await tx.settings.lockGateForUpdate();
          const rows = await tx.entities.listForProperty();
          const row = await tx.entities.get(id, { forUpdate: true });
          if (!row) return deny({ type: 'collecting_entity', id });
          if (row.version !== expectedVersion) abort(versionConflict());
          const used = await tx.entities.usedIds(rows.map((r) => r.id));
          const isFirst = rows.find((r) => r.cancelledAt === null)?.id === id;
          const fields = must(editableFields(toFacts(row, used), { isFirst }));
          const today = localDateInZone(this.d.clock.now(), e.value.timezone);
          // OQ-04 / OQ-67 (M4): a PATCH is refused while any usage blocker exists; the gate is held (FOR UPDATE).
          const blockers = blockersOfChange(await tx.usage.usage());
          if (blockers.length > 0)
            abort(
              domainError(
                ReceivablesErrorCodes.ENTITY_CHANGE_BLOCKED,
                'The collecting entity cannot change while the property has open balances, advances or unfinished runs',
                [{ blockers }],
              ),
            );

          let effectiveFrom = row.effectiveFrom;
          if (checked.value.effectiveFrom !== undefined) {
            if (!fields.effectiveFrom)
              abort(invalidState('Only the first collecting entity can change its start date'));
            effectiveFrom = must(planFirstEntity({ today, requested: checked.value.effectiveFrom }));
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
      prefixes: ChosenPrefixes;
      writing: SeriesWrite;
      replacesEntityId: string | undefined;
      replacesVersion: number | undefined;
    },
  ): Promise<Result<StoredCollectingEntity, DomainError>> {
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
      if (input.replacesEntityId !== undefined)
        return err(invalid('replacesEntityId', 'the property has no collecting entity to replace'));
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
      // OQ-86: the change must name the entity in force and its version; otherwise a create is refused.
      if (input.replacesEntityId === undefined)
        return err(
          domainError(
            AppErrorCodes.CONFLICT,
            'A change must name the collecting entity it replaces (replacesEntityId and replacesVersion)',
            [{ field: 'replacesEntityId' }],
          ),
        );
      if (input.replacesEntityId !== inForce.id)
        abort(invalidState('The named collecting entity is not the one in force'));
      const replaced = rows.find((r) => r.id === inForce.id);
      if (!replaced || input.replacesVersion !== replaced.version) abort(versionConflict());
      predecessor = replaced ?? null;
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

    // OQ-66 / BR-MNY-05: the series are for the financial year of the later of the start date and today.
    const year = initialSeriesYear({
      effectiveFrom,
      today,
      financialYearStartMonth: gate.settings.financialYearStartMonth,
    });
    const { prefixes, writing } = input;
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
    // A3 / OQ-83: typed prefixes are written first and one at a time, so a clash names the series that met it: a typed
    // one is 409 at once and only one the service chose is chosen again.
    for (const row of [...series].sort(
      (x, y) => Number(prefixes.chosen[x.series]) - Number(prefixes.chosen[y.series]),
    )) {
      writing.kind = row.series;
      await tx.series.insert([row]);
    }
    writing.kind = null;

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
    const { bank: _masked, ...dto } = toEntityDto(row, input.bank, false, today);
    return ok({
      ...dto,
      sealedBank: { wrappedDek: Array.from(sealed.wrappedDek), sealed: Array.from(sealed.sealed) },
    });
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

interface ValidCreate {
  readonly legalName: string;
  readonly taxRegistration: string | null;
  readonly bank: BankDetails;
  readonly invoicePrefix: string | undefined;
  readonly openingPrefix: string | undefined;
}

interface ChosenPrefixes {
  readonly invoice: string;
  readonly opening: string;
  /** True for a prefix the service chose (a default), false for one the caller typed. */
  readonly chosen: Readonly<Record<SeriesKind, boolean>>;
}

/** The series whose row is being written, so a failed write can be told apart by who chose its prefix. */
interface SeriesWrite {
  kind: SeriesKind | null;
}

/** BRD-free default until the property's setting is read: the start month of the property (BIL-04, OQ-68). */
const DEFAULT_START_MONTH = 4;

/** OQ-69 / OQ-83: a clash on a prefix that the service chose itself is re-chosen; a clash on a prefix the user typed is 409. */
function isDefaultClash(error: DomainError, prefixes: ChosenPrefixes, writing: SeriesWrite): boolean {
  const detail = (error.details?.[0] ?? {}) as { field?: unknown };
  return (
    error.code === AppErrorCodes.CONFLICT &&
    detail.field === PREFIX_CONSTRAINT_FIELD &&
    writing.kind !== null &&
    prefixes.chosen[writing.kind]
  );
}

function validateCreate(input: CreateCollectingEntityInput): Result<ValidCreate, DomainError> {
  const legal = validateLegalName(input.legalName);
  if (!legal.ok) return legal;
  const tax = validateTaxRegistration(input.taxRegistration);
  if (!tax.ok) return tax;
  const bank = validateBankDetails(input.bank);
  if (!bank.ok) return bank;
  const invoice = input.invoicePrefix === undefined ? undefined : normalizePrefix(input.invoicePrefix);
  if (invoice && !invoice.ok) return invoice;
  const opening = input.openingPrefix === undefined ? undefined : normalizePrefix(input.openingPrefix);
  if (opening && !opening.ok) return opening;
  // OQ-69 / OQ-82 (M5): the two series of one registration and year need distinct prefixes.
  if (invoice?.ok && opening?.ok && invoice.value === opening.value)
    return err(
      domainError(AppErrorCodes.CONFLICT, 'The invoice and opening prefixes must differ', [
        { field: PREFIX_CONSTRAINT_FIELD },
      ]),
    );
  if (input.effectiveFrom !== undefined && !isLocalDate(input.effectiveFrom))
    return err(invalid('effectiveFrom', 'must be a date YYYY-MM-DD'));
  if (input.replacesVersion !== undefined && (!Number.isInteger(input.replacesVersion) || input.replacesVersion < 1))
    return err(invalid('replacesVersion', 'must be a whole number of 1 or more'));
  return ok({
    legalName: legal.value,
    taxRegistration: tax.value,
    bank: bank.value,
    invoicePrefix: invoice?.ok ? invoice.value : undefined,
    openingPrefix: opening?.ok ? opening.value : undefined,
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
