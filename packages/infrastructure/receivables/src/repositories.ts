import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  ChangeUsageRepository,
  CollectingEntityRow,
  EntityRepository,
  NumberSeriesRepository,
  NumberSeriesRow,
  PrefixRepository,
  SettingsRecord,
  SettingsRepository,
  StoredPrefixHolder,
} from '@propsquare/application-receivables';
import {
  DEFAULT_BILLING_SETTINGS,
  DEFAULT_SIGNED_LINK_SECONDS,
  type BillingSettings,
  type SeriesKind,
  type SeriesPrefix,
} from '@propsquare/domain-receivables';
import {
  DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR,
  DEFAULT_UNIT_INVOICE_LIMIT,
} from '@propsquare/application-receivables';
import { checkedCursor } from '@propsquare/platform';
import type { IdGenerator, LocalDate } from '@propsquare/shared-kernel';
import { and, asc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as s from './schema';

type Db = NodePgDatabase;

const toEntity = (r: typeof s.collectingEntity.$inferSelect): CollectingEntityRow => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  legalName: r.legalName,
  taxRegistration: r.taxRegistration,
  effectiveFrom: r.effectiveFrom as LocalDate,
  effectiveTo: (r.effectiveTo ?? null) as LocalDate | null,
  cancelledAt: r.cancelledAt,
  accountLast4: r.accountLast4,
  sealed: {
    kekVersion: r.kekVersion,
    wrappedDek: new Uint8Array(r.wrappedDek),
    sealed: new Uint8Array(r.bankSealed),
  },
  version: r.version,
});

const toSeries = (r: typeof s.numberSeries.$inferSelect): NumberSeriesRow => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  collectingEntityId: r.collectingEntityId,
  series: r.series as SeriesKind,
  financialYear: r.financialYear,
  taxRegistration: r.taxRegistration,
  prefix: r.prefix,
  nextNumber: r.nextNumber,
  startNumber: r.startNumber,
  firstUsedAt: r.firstUsedAt,
  retiredAt: r.retiredAt,
  version: r.version,
});

const toSettings = (r: typeof s.propertyBilling.$inferSelect): SettingsRecord => ({
  propertyId: r.propertyId,
  version: r.version,
  configuredAt: r.createdAt,
  signedLinkSeconds: r.signedLinkSeconds,
  statementExportsPerMemberHour: r.statementExportsPerMemberHour,
  unitInvoiceListLimit: r.unitInvoiceListLimit,
  settings: {
    cycle: r.cycle as BillingSettings['cycle'],
    invoiceDay: r.invoiceDay,
    dueOffsetDays: r.dueOffsetDays,
    skipVacantUnits: r.skipVacantUnits,
    roundOffEnabled: r.roundOffEnabled,
    runMode: r.runMode as BillingSettings['runMode'],
    batchSize: r.batchSize,
    proRataEnabled: r.proRataEnabled,
    parkingIncluded: r.parkingIncluded,
    financialYearStartMonth: r.financialYearStartMonth,
  },
});

/** API-08 cursors: the id of the last row returned, opaque to clients. An invalid one is the first page, as on every list. */
const encodeCursor = (id: string) => Buffer.from(id).toString('base64url');
const decodeCursor = (cursor: string | undefined): string | null =>
  cursor ? (checkedCursor([Buffer.from(cursor, 'base64url').toString('utf8')], ['uuid'])?.[0] ?? null) : null;

/** The page of `limit + 1` rows read; the extra row only says that another page follows. */
function pageOf<R extends { id: string }, T>(rows: R[], limit: number, map: (row: R) => T): Page<T> {
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return { items: shown.map(map), nextCursor: rows.length > limit && last ? encodeCursor(last.id) : null };
}

/** Every query is scoped to one tenant and property by the RLS context of the transaction and by these filters. */
export class DrizzleEntityRepository implements EntityRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    /** The acting user for the common columns created_by and updated_by (CLAUDE.md section 6). */
    private readonly userId: string | null = null,
  ) {}

  private inScope() {
    return and(eq(s.collectingEntity.tenantId, this.tenantId), eq(s.collectingEntity.propertyId, this.propertyId));
  }

  async page(request: PageRequest): Promise<Page<CollectingEntityRow>> {
    const after = decodeCursor(request.cursor);
    const rows = await this.db
      .select()
      .from(s.collectingEntity)
      .where(
        and(this.inScope(), isNull(s.collectingEntity.deletedAt), after ? gt(s.collectingEntity.id, after) : undefined),
      )
      .orderBy(asc(s.collectingEntity.id))
      .limit(request.limit + 1);
    return pageOf(rows, request.limit, toEntity);
  }

  async listForProperty(): Promise<CollectingEntityRow[]> {
    const rows = await this.db
      .select()
      .from(s.collectingEntity)
      .where(and(this.inScope(), isNull(s.collectingEntity.deletedAt)))
      .orderBy(asc(s.collectingEntity.effectiveFrom), asc(s.collectingEntity.id));
    return rows.map(toEntity);
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<CollectingEntityRow | null> {
    const q = this.db
      .select()
      .from(s.collectingEntity)
      .where(and(eq(s.collectingEntity.id, id), this.inScope(), isNull(s.collectingEntity.deletedAt)));
    const [r] = opts.forUpdate ? await q.for('update') : await q;
    return r ? toEntity(r) : null;
  }

  async insert(row: CollectingEntityRow): Promise<void> {
    await this.db.insert(s.collectingEntity).values({
      id: row.id,
      tenantId: row.tenantId,
      propertyId: row.propertyId,
      legalName: row.legalName,
      taxRegistration: row.taxRegistration,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: row.effectiveTo,
      cancelledAt: row.cancelledAt,
      accountLast4: row.accountLast4,
      kekVersion: row.sealed.kekVersion,
      wrappedDek: Buffer.from(row.sealed.wrappedDek),
      bankSealed: Buffer.from(row.sealed.sealed),
      version: row.version,
      createdBy: this.userId,
      updatedBy: this.userId,
    });
  }

  async update(row: CollectingEntityRow, expectedVersion: number): Promise<boolean> {
    const done = await this.db
      .update(s.collectingEntity)
      .set({
        legalName: row.legalName,
        taxRegistration: row.taxRegistration,
        effectiveFrom: row.effectiveFrom,
        effectiveTo: row.effectiveTo,
        cancelledAt: row.cancelledAt,
        accountLast4: row.accountLast4,
        kekVersion: row.sealed.kekVersion,
        wrappedDek: Buffer.from(row.sealed.wrappedDek),
        bankSealed: Buffer.from(row.sealed.sealed),
        version: row.version,
        updatedAt: sql`now()`,
        updatedBy: this.userId,
      })
      .where(and(eq(s.collectingEntity.id, row.id), this.inScope(), eq(s.collectingEntity.version, expectedVersion)))
      .returning({ id: s.collectingEntity.id });
    return done.length === 1;
  }

  async setEffectiveTo(id: string, effectiveTo: LocalDate | null, expectedVersion: number): Promise<boolean> {
    const done = await this.db
      .update(s.collectingEntity)
      .set({ effectiveTo, version: expectedVersion + 1, updatedAt: sql`now()`, updatedBy: this.userId })
      .where(and(eq(s.collectingEntity.id, id), this.inScope(), eq(s.collectingEntity.version, expectedVersion)))
      .returning({ id: s.collectingEntity.id });
    return done.length === 1;
  }

  async usedIds(ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.db
      .selectDistinct({ id: s.numberSeries.collectingEntityId })
      .from(s.numberSeries)
      .where(
        and(
          inArray(s.numberSeries.collectingEntityId, [...ids]),
          eq(s.numberSeries.tenantId, this.tenantId),
          eq(s.numberSeries.propertyId, this.propertyId),
          isNotNull(s.numberSeries.firstUsedAt),
        ),
      );
    return new Set(rows.map((r) => r.id));
  }
}

export class DrizzleNumberSeriesRepository implements NumberSeriesRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly userId: string | null = null,
  ) {}

  private inScope() {
    return and(eq(s.numberSeries.tenantId, this.tenantId), eq(s.numberSeries.propertyId, this.propertyId));
  }

  async page(request: PageRequest): Promise<Page<NumberSeriesRow>> {
    const after = decodeCursor(request.cursor);
    const rows = await this.db
      .select()
      .from(s.numberSeries)
      // OQ-121: receipt series are paged with the others.
      .where(and(this.inScope(), isNull(s.numberSeries.retiredAt), after ? gt(s.numberSeries.id, after) : undefined))
      .orderBy(asc(s.numberSeries.id))
      .limit(request.limit + 1);
    return pageOf(rows, request.limit, toSeries);
  }

  async listForProperty(opts: { forUpdate?: boolean } = {}): Promise<NumberSeriesRow[]> {
    const q = this.db
      .select()
      .from(s.numberSeries)
      .where(and(this.inScope(), isNull(s.numberSeries.retiredAt)))
      .orderBy(asc(s.numberSeries.financialYear), asc(s.numberSeries.series), asc(s.numberSeries.id));
    const rows = opts.forUpdate ? await q.for('update') : await q;
    return rows.map(toSeries);
  }

  async forEntity(collectingEntityId: string): Promise<NumberSeriesRow[]> {
    const rows = await this.db
      .select()
      .from(s.numberSeries)
      .where(and(eq(s.numberSeries.collectingEntityId, collectingEntityId), this.inScope()))
      .orderBy(asc(s.numberSeries.series), asc(s.numberSeries.financialYear), asc(s.numberSeries.id));
    return rows.map(toSeries);
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<NumberSeriesRow | null> {
    const q = this.db
      .select()
      .from(s.numberSeries)
      .where(and(eq(s.numberSeries.id, id), this.inScope(), isNull(s.numberSeries.retiredAt)));
    const [r] = opts.forUpdate ? await q.for('update') : await q;
    return r ? toSeries(r) : null;
  }

  /**
   * OQ-84 / ADR-0015 addendum B: a first posting in a year with no series opens it. The conflict is named by its
   * constraint, so only the series key is absorbed; the caller then takes the row lock. A bare DO NOTHING is never used.
   */
  async insertIfAbsent(row: NumberSeriesRow): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year,
        tax_registration, prefix, next_number, start_number, version, created_by, updated_by)
      VALUES (${row.id}, ${row.tenantId}, ${row.propertyId}, ${row.collectingEntityId}, ${row.series},
        ${row.financialYear}, ${row.taxRegistration}, ${row.prefix}, ${row.nextNumber}, ${row.startNumber}, ${row.version},
        ${this.userId}, ${this.userId})
      ON CONFLICT ON CONSTRAINT number_series_one_per_year DO NOTHING`);
  }

  async insert(rows: readonly NumberSeriesRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.insert(s.numberSeries).values(
      rows.map((r) => ({
        id: r.id,
        tenantId: r.tenantId,
        propertyId: r.propertyId,
        collectingEntityId: r.collectingEntityId,
        series: r.series,
        financialYear: r.financialYear,
        taxRegistration: r.taxRegistration,
        prefix: r.prefix,
        nextNumber: r.nextNumber,
        startNumber: r.startNumber,
        version: r.version,
        createdBy: this.userId,
        updatedBy: this.userId,
      })),
    );
  }

  async update(row: NumberSeriesRow, expectedVersion: number): Promise<boolean> {
    const done = await this.db
      .update(s.numberSeries)
      .set({
        prefix: row.prefix,
        nextNumber: row.nextNumber,
        startNumber: row.startNumber,
        financialYear: row.financialYear,
        version: row.version,
        updatedAt: sql`now()`,
        updatedBy: this.userId,
      })
      .where(
        and(
          eq(s.numberSeries.id, row.id),
          this.inScope(),
          isNull(s.numberSeries.retiredAt),
          eq(s.numberSeries.version, expectedVersion),
        ),
      )
      .returning({ id: s.numberSeries.id });
    return done.length === 1;
  }

  async retireUnusedForEntity(collectingEntityId: string, at: Date): Promise<void> {
    await this.db
      .update(s.numberSeries)
      .set({
        retiredAt: at,
        version: sql`${s.numberSeries.version} + 1`,
        updatedAt: sql`now()`,
        updatedBy: this.userId,
      })
      .where(
        and(
          eq(s.numberSeries.collectingEntityId, collectingEntityId),
          this.inScope(),
          isNull(s.numberSeries.firstUsedAt),
          isNull(s.numberSeries.retiredAt),
        ),
      );
  }

  async setTaxRegistrationForEntity(collectingEntityId: string, taxRegistration: string | null): Promise<void> {
    await this.db
      .update(s.numberSeries)
      .set({
        taxRegistration,
        version: sql`${s.numberSeries.version} + 1`,
        updatedAt: sql`now()`,
        updatedBy: this.userId,
      })
      .where(and(eq(s.numberSeries.collectingEntityId, collectingEntityId), this.inScope()));
  }

  async anyUsedInProperty(): Promise<boolean> {
    const rows = await this.db
      .select({ id: s.numberSeries.id })
      .from(s.numberSeries)
      .where(and(this.inScope(), isNotNull(s.numberSeries.firstUsedAt)))
      .limit(1);
    return rows.length > 0;
  }
}

/**
 * OQ-69 / OQ-83 / OQ-84 tenant-wide read under a per-registration lock (held until commit). It runs in the caller's
 * transaction (a second connection while one is held could starve the pool), so for this one SELECT the transaction's
 * property setting is cleared, as ADR-0004 allows for tenant-wide reads: the tenant policy and the explicit tenant
 * filter still apply, and the property scope is set again before anything else runs. If a statement fails the
 * transaction is aborted, so nothing can run in the wider scope.
 */
export class DrizzlePrefixRepository implements PrefixRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  async lockHolders(taxRegistration: string | null): Promise<StoredPrefixHolder[]> {
    const registration = taxRegistration ?? '';
    const lockKey = `receivables.prefix:${this.tenantId}:${registration}`;
    await this.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    // m1: the property scope is widened inside receivables.tenant_prefix_holders only, and restored before it returns.
    const { rows } = await this.db.execute<{
      entity_id: string;
      property_id: string;
      effective_from: string;
      effective_to: string | null;
      start_month: number | null;
      series: SeriesKind;
      financial_year: number;
      prefix: string;
    }>(sql`SELECT * FROM receivables.tenant_prefix_holders(${this.tenantId}::uuid, ${registration})`);

    const holders = new Map<string, StoredPrefixHolder & { series: SeriesPrefix[] }>();
    for (const r of rows) {
      let holder = holders.get(r.entity_id);
      if (!holder) {
        holder = {
          entityId: r.entity_id,
          propertyId: r.property_id,
          effectiveFrom: r.effective_from as LocalDate,
          effectiveTo: r.effective_to as LocalDate | null,
          financialYearStartMonth: r.start_month ?? DEFAULT_BILLING_SETTINGS.financialYearStartMonth,
          series: [],
        };
        holders.set(r.entity_id, holder);
      }
      holder.series.push({ series: r.series, financialYear: r.financial_year, prefix: r.prefix });
    }
    return [...holders.values()];
  }
}

export class DrizzleSettingsRepository implements SettingsRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly ids: IdGenerator,
    private readonly userId: string | null = null,
  ) {}

  private inScope() {
    return and(eq(s.propertyBilling.tenantId, this.tenantId), eq(s.propertyBilling.propertyId, this.propertyId));
  }

  async get(): Promise<SettingsRecord | null> {
    const [r] = await this.db.select().from(s.propertyBilling).where(this.inScope());
    return r ? toSettings(r) : null;
  }

  /** The row exists from the first write; the gate lock is taken FOR UPDATE (ADR-0015, OQ-67). */
  /** ADR-0015 / OQ-67: posting and cancellation take the gate FOR SHARE; a collecting-entity change takes it FOR UPDATE. */
  async lockGateForShare(): Promise<SettingsRecord | null> {
    const [r] = await this.db.select().from(s.propertyBilling).where(this.inScope()).for('share');
    return r ? toSettings(r) : null;
  }

  async lockGateForUpdate(): Promise<SettingsRecord> {
    await this.db
      .insert(s.propertyBilling)
      .values({
        id: this.ids.next(),
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        ...defaultsRow(),
        signedLinkSeconds: DEFAULT_SIGNED_LINK_SECONDS,
        statementExportsPerMemberHour: DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR,
        unitInvoiceListLimit: DEFAULT_UNIT_INVOICE_LIMIT,
        version: 1,
        createdBy: this.userId,
        updatedBy: this.userId,
      })
      .onConflictDoNothing({ target: [s.propertyBilling.tenantId, s.propertyBilling.propertyId] });
    const [r] = await this.db.select().from(s.propertyBilling).where(this.inScope()).for('update');
    if (!r) throw new Error('property billing row missing after insert');
    return toSettings(r);
  }

  async save(settings: BillingSettings, signedLinkSeconds: number, expectedVersion: number): Promise<boolean> {
    const done = await this.db
      .update(s.propertyBilling)
      .set({
        ...toRow(settings),
        signedLinkSeconds,
        version: expectedVersion + 1,
        updatedAt: sql`now()`,
        updatedBy: this.userId,
      })
      .where(and(this.inScope(), eq(s.propertyBilling.version, expectedVersion)))
      .returning({ id: s.propertyBilling.id });
    return done.length === 1;
  }
}

const defaultsRow = () => toRow(DEFAULT_BILLING_SETTINGS);

function toRow(v: BillingSettings) {
  return {
    cycle: v.cycle,
    invoiceDay: v.invoiceDay,
    dueOffsetDays: v.dueOffsetDays,
    skipVacantUnits: v.skipVacantUnits,
    roundOffEnabled: v.roundOffEnabled,
    runMode: v.runMode,
    batchSize: v.batchSize,
    proRataEnabled: v.proRataEnabled,
    parkingIncluded: v.parkingIncluded,
    financialYearStartMonth: v.financialYearStartMonth,
  };
}

export class DrizzleChangeUsageRepository implements ChangeUsageRepository {
  constructor(
    private readonly db: Db,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  /**
   * ADR-0015 / OQ-67 guard: accounts with balance or advance, and the unfinished invoice runs (A9, OQ-04): a run that is
   * previewed, awaiting approval, posting or failed has not finished, so the collecting entity cannot change under it. The
   * unsettled payments (architect M3) and, from the I5 slice 5 fix (OQ-155), the reversal requests waiting for a decision.
   */
  async usage(): Promise<{
    accountsWithBalance: number;
    accountsWithAdvance: number;
    unfinishedRuns: number;
    unsettledPayments: number;
    pendingReversals: number;
  }> {
    const result = await this.db.execute<{ bal: number; adv: number; runs: number; pays: number; revs: number }>(sql`
      SELECT (SELECT count(*) FILTER (WHERE balance_minor > 0)::int FROM receivables.billable_account
               WHERE tenant_id = ${this.tenantId} AND property_id = ${this.propertyId} AND deleted_at IS NULL) AS bal,
             (SELECT count(*) FILTER (WHERE advance_balance_minor > 0)::int FROM receivables.billable_account
               WHERE tenant_id = ${this.tenantId} AND property_id = ${this.propertyId} AND deleted_at IS NULL) AS adv,
             (SELECT count(*)::int FROM receivables.invoice_run
               WHERE tenant_id = ${this.tenantId} AND property_id = ${this.propertyId}
                 AND state IN ('previewed', 'awaiting_approval', 'posting', 'failed')) AS runs,
             (SELECT count(*)::int FROM receivables.payment
               WHERE tenant_id = ${this.tenantId} AND property_id = ${this.propertyId}
                 AND state IN ('pending_confirmation', 'received', 'deposited', 'initiated')) AS pays,
             (SELECT count(*)::int FROM receivables.payment_approval
               WHERE tenant_id = ${this.tenantId} AND property_id = ${this.propertyId}
                 AND kind = 'reversal' AND decision IS NULL) AS revs`);
    const row = result.rows[0] ?? { bal: 0, adv: 0, runs: 0, pays: 0, revs: 0 };
    // Architect M3: a payment not settled yet (UNSETTLED_PAYMENT_STATES) blocks the change too.
    return {
      accountsWithBalance: row.bal,
      accountsWithAdvance: row.adv,
      unfinishedRuns: row.runs,
      unsettledPayments: row.pays,
      // OQ-155: a reversal request waiting for a decision blocks the change too (its approval posts under this entity).
      pendingReversals: row.revs,
    };
  }
}
