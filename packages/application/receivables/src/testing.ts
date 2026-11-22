/**
 * In-memory adapters for the application tests. The unit of work copies the state for each run and keeps the copy only
 * when the run returns, so a use case that aborts leaves nothing behind (as a rolled-back transaction does). A unique
 * violation maps to a 409 the same way the infrastructure maps it (ADR-0007).
 */
import {
  abort,
  appError,
  AppErrorCodes,
  type AccessDenialLog,
  type AuditEntry,
  type OutboxEvent,
} from '@propsquare/application-kernel';
import type { BankDetails, BillingSettings, ChangeUsage, SeriesKind } from '@propsquare/domain-receivables';
import { DEFAULT_BILLING_SETTINGS, initialSeriesYear } from '@propsquare/domain-receivables';
import type { Clock, IdGenerator, LocalDate, Uuid } from '@propsquare/shared-kernel';
import type {
  CollectingEntityRow,
  EntityRepository,
  ModuleReader,
  NumberSeriesRepository,
  NumberSeriesRow,
  PropertyDirectory,
  ReceivablesDeps,
  ReceivablesTx,
  ReceivablesUnitOfWork,
  ReceivablesScope,
  SealedBankDetails,
  SettingsRecord,
  SettingsRepository,
  StoredIdempotency,
  ChangeUsageRepository,
  BankVault,
} from './ports';

export const TENANT = '0195f3a0-0000-7000-8000-000000000001';
export const OTHER_TENANT = '0195f3a0-0000-7000-8000-000000000009';
export const PROPERTY = '0195f3a0-0000-7000-8000-000000000002';
export const OTHER_PROPERTY = '0195f3a0-0000-7000-8000-000000000008';
export const NOW = new Date('2026-11-22T10:00:00Z');
/** Property-local today for NOW in Asia/Kolkata. */
export const TODAY = '2026-11-22' as LocalDate;

export const BANK: BankDetails = {
  accountHolderName: 'Green Meadows Maintenance Trust',
  accountNumber: '123456789012',
  ifsc: 'TEST0001234',
  bankName: 'Synthetic Test Bank',
};

export interface FakeState {
  entities: CollectingEntityRow[];
  series: NumberSeriesRow[];
  settings: SettingsRecord[];
  accounts: { balance: number; advance: number }[];
  runs: number;
  idem: { tenantId: string; key: string; actorId: string; requestHash: string; status: number | null; body: unknown }[];
  audit: AuditEntry[];
  outbox: OutboxEvent[];
  /** Mutating repository calls in the committed state. */
  writes: number;
}

/** Copies the state one level down: every row is a new object, so a working copy never shares a mutable row. */
const cloneState = (s: FakeState): FakeState => ({
  entities: s.entities.map((e) => ({ ...e })),
  series: s.series.map((r) => ({ ...r })),
  settings: s.settings.map((r) => ({ ...r })),
  accounts: s.accounts.map((a) => ({ ...a })),
  runs: s.runs,
  idem: s.idem.map((r) => ({ ...r })),
  audit: [...s.audit],
  outbox: [...s.outbox],
  writes: s.writes,
});

const emptyState = (): FakeState => ({
  entities: [],
  series: [],
  settings: [],
  accounts: [],
  runs: 0,
  idem: [],
  audit: [],
  outbox: [],
  writes: 0,
});

/**
 * The no-overlap exclusion of migration 0029 (OQ-67): live entities of one property never overlap. Open periods run to
 * infinity. The check runs on every write, as the database does, so an ordering mistake fails here too.
 */
function assertNoOverlap(all: readonly CollectingEntityRow[], row: CollectingEntityRow): void {
  if (row.cancelledAt) return;
  const end = (r: CollectingEntityRow) => r.effectiveTo ?? '9999-12-31';
  for (const other of all) {
    if (other.id === row.id || other.cancelledAt || other.propertyId !== row.propertyId) continue;
    if (row.effectiveFrom < end(other) && other.effectiveFrom < end(row))
      throw Object.assign(new Error('exclusion violation'), {
        code: '23P01',
        constraint: 'collecting_entity_no_overlap',
      });
  }
}

export class SequenceIds implements IdGenerator {
  private n = 0;
  next(): Uuid {
    this.n += 1;
    return `0195f3a0-0000-7000-8000-${String(this.n).padStart(12, '0')}` as Uuid;
  }
}

export const fixedClock = (at: Date = NOW): Clock => ({ now: () => at });

export class FakeReceivables {
  state: FakeState = emptyState();
  denials: { type: string; permission: string; txOpen: boolean }[] = [];
  txOpen = false;
  sealCalls = 0;
  moduleEnabled = true;
  readonly ids = new SequenceIds();
  readonly clock = fixedClock();

  readonly properties: PropertyDirectory = {
    find: async (tenantId, propertyId) =>
      tenantId === TENANT && (propertyId === PROPERTY || propertyId === OTHER_PROPERTY)
        ? { timezone: 'Asia/Kolkata' }
        : null,
  };
  readonly modules: ModuleReader = { isEnabled: async () => this.moduleEnabled };
  /** Sealed values are opaque tokens here; the plaintext is kept in this vault, as the real vault keeps ciphertext. */
  private readonly vault = new Map<number, BankDetails>();
  readonly bank: BankVault = {
    seal: async (details: BankDetails): Promise<SealedBankDetails> => {
      this.sealCalls += 1;
      const token = this.vault.size + 1;
      this.vault.set(token, details);
      return { wrappedDek: Uint8Array.of(1), sealed: Uint8Array.of(token) };
    },
    open: async (sealed: SealedBankDetails): Promise<BankDetails> => {
      const details = this.vault.get(sealed.sealed[0] ?? 0);
      if (!details) throw new Error('unknown sealed value');
      return details;
    },
  };
  readonly denialLog: AccessDenialLog = {
    recordDenied: async (input) => {
      this.denials.push({ type: 'denied', permission: input.permission, txOpen: this.txOpen });
    },
  };

  readonly uow: ReceivablesUnitOfWork = {
    run: async <T>(_scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T> => {
      const work = cloneState(this.state);
      const wasOpen = this.txOpen;
      this.txOpen = true;
      try {
        const result = await fn(this.tx(work));
        this.state = work;
        return result;
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '23505') abort(appError(AppErrorCodes.CONFLICT, 'A record with this value already exists'));
        throw e;
      } finally {
        this.txOpen = wasOpen;
      }
    },
    storedIdempotency: async (scope, actorId, key): Promise<StoredIdempotency | null> => {
      const row = this.state.idem.find((r) => r.tenantId === scope.tenantId && r.key === `${actorId}:${key}`);
      return row ? { requestHash: row.requestHash, statusCode: row.status, response: row.body } : null;
    },
    takenPrefixes: async (tenantId, taxRegistration, financialYear) =>
      new Set(
        this.state.series
          .filter(
            (r) =>
              r.tenantId === tenantId &&
              r.retiredAt === null &&
              (r.taxRegistration ?? '') === (taxRegistration ?? '') &&
              r.financialYear === financialYear,
          )
          .map((r) => r.prefix),
      ),
  };

  /** A transaction over a working copy of the state (see `uow.run`). */
  private tx(s: FakeState): ReceivablesTx {
    const mark = () => {
      s.writes += 1;
    };
    const entities: EntityRepository = {
      listForProperty: async () =>
        s.entities
          .filter((e) => e.propertyId === PROPERTY)
          .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1)),
      get: async (id) => s.entities.find((e) => e.id === id && e.propertyId === PROPERTY) ?? null,
      insert: async (row) => {
        assertNoOverlap(s.entities, row);
        mark();
        s.entities.push(row);
      },
      update: async (row, expectedVersion) => {
        const i = s.entities.findIndex((e) => e.id === row.id);
        if (i < 0 || s.entities[i]?.version !== expectedVersion) return false;
        assertNoOverlap(s.entities, row);
        mark();
        s.entities[i] = row;
        return true;
      },
      setEffectiveTo: async (id, effectiveTo) => {
        const i = s.entities.findIndex((e) => e.id === id);
        const current = s.entities[i];
        if (current) assertNoOverlap(s.entities, { ...current, effectiveTo });
        mark();
        if (current) s.entities[i] = { ...current, effectiveTo };
      },
      usedIds: async (ids) =>
        new Set(ids.filter((id) => s.series.some((r) => r.collectingEntityId === id && r.firstUsedAt !== null))),
    };
    const series: NumberSeriesRepository = {
      listForProperty: async () => s.series.filter((r) => r.propertyId === PROPERTY),
      forEntity: async (id) => s.series.filter((r) => r.collectingEntityId === id),
      get: async (id) => s.series.find((r) => r.id === id && r.propertyId === PROPERTY) ?? null,
      insert: async (rows) => {
        for (const row of rows) {
          const clash = s.series.some(
            (r) =>
              r.retiredAt === null &&
              r.tenantId === row.tenantId &&
              (r.taxRegistration ?? '') === (row.taxRegistration ?? '') &&
              r.financialYear === row.financialYear &&
              r.prefix === row.prefix,
          );
          if (clash) throw Object.assign(new Error('unique'), { code: '23505' });
        }
        mark();
        s.series.push(...rows);
      },
      update: async (row, expectedVersion) => {
        const i = s.series.findIndex((r) => r.id === row.id);
        if (i < 0 || s.series[i]?.version !== expectedVersion) return false;
        const clash = s.series.some(
          (r) =>
            r.id !== row.id &&
            r.retiredAt === null &&
            r.tenantId === row.tenantId &&
            (r.taxRegistration ?? '') === (row.taxRegistration ?? '') &&
            r.financialYear === row.financialYear &&
            r.prefix === row.prefix,
        );
        if (clash) throw Object.assign(new Error('unique'), { code: '23505' });
        mark();
        s.series[i] = row;
        return true;
      },
      retireUnusedForEntity: async (id, at) => {
        mark();
        s.series = s.series.map((r) =>
          r.collectingEntityId === id && r.firstUsedAt === null ? { ...r, retiredAt: at } : r,
        );
      },
      setTaxRegistrationForEntity: async (id, taxRegistration) => {
        mark();
        s.series = s.series.map((r) => (r.collectingEntityId === id ? { ...r, taxRegistration } : r));
      },
      anyUsedInProperty: async () => s.series.some((r) => r.firstUsedAt !== null),
    };
    const settings: SettingsRepository = {
      get: async () => s.settings.find((r) => r.propertyId === PROPERTY) ?? null,
      lockGateForUpdate: async () => {
        const current = s.settings.find((r) => r.propertyId === PROPERTY);
        if (current) return current;
        mark();
        const created = { propertyId: PROPERTY, settings: DEFAULT_BILLING_SETTINGS, version: 1 };
        s.settings.push(created);
        return created;
      },
      save: async (next: BillingSettings, expectedVersion: number) => {
        const i = s.settings.findIndex((r) => r.propertyId === PROPERTY);
        if (i < 0 || s.settings[i]?.version !== expectedVersion) return false;
        mark();
        s.settings[i] = { propertyId: PROPERTY, settings: next, version: expectedVersion + 1 };
        return true;
      },
    } as SettingsRepository;
    const usage: ChangeUsageRepository = {
      usage: async (): Promise<ChangeUsage> => ({
        accountsWithBalance: s.accounts.filter((a) => a.balance > 0).length,
        accountsWithAdvance: s.accounts.filter((a) => a.advance > 0).length,
        unfinishedRuns: s.runs,
      }),
    };
    return {
      idempotency: {
        claim: async (c) => {
          const row = s.idem.find((r) => r.tenantId === c.tenantId && r.key === `${c.actorId}:${c.key}`);
          if (!row) {
            mark();
            s.idem.push({
              tenantId: c.tenantId,
              key: `${c.actorId}:${c.key}`,
              actorId: c.actorId,
              requestHash: c.requestHash,
              status: null,
              body: null,
            });
            return { kind: 'proceed' };
          }
          if (row.requestHash !== c.requestHash)
            abort(
              appError(
                AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
                'This Idempotency-Key was already used for a different request',
              ),
            );
          if (row.status === null) return { kind: 'proceed' };
          return { kind: 'replay', status: row.status, body: row.body };
        },
        complete: async (c, response) => {
          mark();
          const row = s.idem.find((r) => r.tenantId === c.tenantId && r.key === `${c.actorId}:${c.key}`);
          if (row) {
            row.status = response.status;
            row.body = response.body;
          }
        },
      },
      entities,
      series,
      settings,
      usage,
      audit: {
        record: async (entry) => {
          mark();
          s.audit.push(entry);
        },
      },
      outbox: {
        append: async (event) => {
          mark();
          s.outbox.push(event);
        },
      },
    };
  }

  deps(): ReceivablesDeps {
    return {
      uow: this.uow,
      denials: this.denialLog,
      ids: this.ids,
      clock: this.clock,
      properties: this.properties,
      modules: this.modules,
      bank: this.bank,
    };
  }

  private sealToken(details: BankDetails): number {
    this.vault.set(this.vault.size + 1, details);
    return this.vault.size;
  }

  /** Seeds one collecting entity with its default series for the financial year of its start date. */
  seedEntity(
    opts: {
      id?: string;
      legalName?: string;
      tax?: string | null;
      from?: LocalDate;
      to?: LocalDate | null;
      cancelled?: boolean;
      used?: boolean;
      version?: number;
      startMonth?: number;
    } = {},
  ): CollectingEntityRow {
    const id = opts.id ?? this.ids.next();
    const from = opts.from ?? ('2024-04-01' as LocalDate);
    const row: CollectingEntityRow = {
      id,
      tenantId: TENANT,
      propertyId: PROPERTY,
      legalName: opts.legalName ?? 'Green Meadows Maintenance Trust',
      taxRegistration: opts.tax === undefined ? '29ABCDE1234F1Z5' : opts.tax,
      effectiveFrom: from,
      effectiveTo: opts.to ?? null,
      cancelledAt: opts.cancelled ? NOW : null,
      accountLast4: '9012',
      sealed: { wrappedDek: Uint8Array.of(1), sealed: Uint8Array.of(this.sealToken(BANK)) },
      version: opts.version ?? 1,
    };
    this.state.entities.push(row);
    if (this.state.settings.length === 0)
      this.state.settings.push({ propertyId: PROPERTY, settings: DEFAULT_BILLING_SETTINGS, version: 1 });
    const startYear = initialSeriesYear({
      effectiveFrom: from,
      today: TODAY,
      financialYearStartMonth: opts.startMonth ?? 4,
    });
    for (const kind of ['invoice', 'opening'] as SeriesKind[]) {
      this.state.series.push({
        id: this.ids.next(),
        tenantId: TENANT,
        propertyId: PROPERTY,
        collectingEntityId: id,
        series: kind,
        financialYear: startYear,
        taxRegistration: row.taxRegistration,
        prefix: kind === 'invoice' ? 'INV' : 'OPN',
        nextNumber: 1,
        firstUsedAt: opts.used ? NOW : null,
        retiredAt: null,
        version: 1,
      });
    }
    return row;
  }
}

export const META = { requestId: '0195f3a0-0000-7000-8000-0000000000ff', ip: null, userAgent: null };
