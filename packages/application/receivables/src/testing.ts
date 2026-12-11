/**
 * In-memory adapters for the application tests. The unit of work copies the state for each run and keeps the copy only
 * when the run returns, so a use case that aborts leaves nothing behind (as a rolled-back transaction does). Each fake
 * has the behaviour of its PostgreSQL adapter: scope, filters, order, the columns a write carries and the mapping of a
 * constraint to an error (testing.test.ts here, repositories.int.test.ts on the database).
 */
import {
  abort,
  appError,
  AppErrorCodes,
  type AccessDenialLog,
  type AuditEntry,
  type OutboxEvent,
  type Page,
  type PageRequest,
  OutboxNotificationRequestWriter,
} from '@propsquare/application-kernel';
import type { BankDetails, BillingSettings, ChangeUsage, SeriesKind } from '@propsquare/domain-receivables';
import {
  DEFAULT_BILLING_SETTINGS,
  DEFAULT_SIGNED_LINK_SECONDS,
  initialSeriesYear,
} from '@propsquare/domain-receivables';
import type { Clock, IdGenerator, LocalDate, Uuid } from '@propsquare/shared-kernel';
import { DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR } from './statement-exports';
import { DEFAULT_UNIT_INVOICE_LIMIT } from './unit-invoices';
import type { ReceiptReprintRow } from './p1-ports';
import type {
  CollectingEntityRow,
  EntityRepository,
  ModuleReader,
  NumberSeriesRepository,
  NumberSeriesRow,
  PrefixRepository,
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
  GatewaySecretVault,
  GatewaySecrets,
  AssignmentRepository,
  AssignmentRow,
  ChargeHeadRepository,
  ChargeHeadRow,
  FeePlanLineRow,
  FeePlanRepository,
  FeePlanRow,
  MemberRef,
  MoveInFact,
  TemplateChargeHead,
  UnitRef,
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
  /** OQ-155 (I5 slice 5 fix): reversal requests of PROPERTY waiting for a decision (the requests are proved over PostgreSQL). */
  pendingReversals: number;
  idem: {
    tenantId: string;
    key: string;
    actorId: string;
    requestHash: string;
    status: number | null;
    body: unknown;
    at: Date;
  }[];
  audit: AuditEntry[];
  /** The protected audit values (the PII side-car, ADR-0014); `audit` holds only references to them. */
  auditProtected: { action: string; subjectId: string; index: number; value: unknown }[];
  outbox: OutboxEvent[];
  /** Mutating repository calls in the committed state. */
  writes: number;
  /** I4 slice 4: the catalogue (BIL-01 to BIL-03). */
  chargeHeads: ChargeHeadRow[];
  feePlans: FeePlanRow[];
  planLines: FeePlanLineRow[];
  assignments: AssignmentRow[];
  /** PRK-09 (I4 slice 9): the parking charge terms of each property. */
  parking: { propertyId: string; chargeHeadId: string | null; rateMinor: bigint | null; version: number }[];
}

/** Copies the state one level down: every row is a new object, so a working copy never shares a mutable row. */
const cloneState = (s: FakeState): FakeState => ({
  chargeHeads: s.chargeHeads.map((r) => ({ ...r })),
  feePlans: s.feePlans.map((r) => ({ ...r })),
  planLines: s.planLines.map((r) => ({ ...r })),
  parking: s.parking.map((r) => ({ ...r })),
  assignments: s.assignments.map((r) => ({ ...r })),
  entities: s.entities.map((e) => ({ ...e })),
  series: s.series.map((r) => ({ ...r })),
  settings: s.settings.map((r) => ({ ...r })),
  accounts: s.accounts.map((a) => ({ ...a })),
  runs: s.runs,
  pendingReversals: s.pendingReversals,
  idem: s.idem.map((r) => ({ ...r })),
  audit: [...s.audit],
  auditProtected: [...s.auditProtected],
  outbox: [...s.outbox],
  writes: s.writes,
});

const emptyState = (): FakeState => ({
  entities: [],
  series: [],
  settings: [],
  accounts: [],
  runs: 0,
  pendingReversals: 0,
  idem: [],
  audit: [],
  auditProtected: [],
  outbox: [],
  writes: 0,
  chargeHeads: [],
  feePlans: [],
  planLines: [],
  assignments: [],
  parking: [],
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

function assertPeriod(row: CollectingEntityRow): void {
  if (row.effectiveTo && row.effectiveTo <= row.effectiveFrom)
    throw Object.assign(new Error('check violation'), { code: '23514' });
}

/** The two unique rules of `number_series` in migration 0030 (OQ-01, OQ-69). */
function assertSeriesUnique(all: readonly NumberSeriesRow[], row: NumberSeriesRow): void {
  const others = all.filter((r) => r.id !== row.id && r.financialYear === row.financialYear);
  const violation = (constraint: string) => Object.assign(new Error('unique'), { code: '23505', constraint });
  if (
    others.some(
      (r) =>
        r.propertyId === row.propertyId && r.collectingEntityId === row.collectingEntityId && r.series === row.series,
    )
  )
    throw violation('number_series_one_per_year');
  if (
    row.retiredAt === null &&
    others.some(
      (r) =>
        r.retiredAt === null &&
        r.tenantId === row.tenantId &&
        (r.taxRegistration ?? '') === (row.taxRegistration ?? '') &&
        r.prefix === row.prefix,
    )
  )
    throw violation('number_series_prefix_per_registration');
}

const CONFLICT_FIELDS: Readonly<Record<string, string>> = {
  number_series_one_per_year: 'financialYear',
  number_series_prefix_per_registration: 'prefix',
};

/** The mapping of the infrastructure unit of work. */
function mapViolation(e: unknown): never {
  const { code, constraint = '' } = e as { code?: string; constraint?: string };
  if (code === '23P01' && constraint === 'collecting_entity_no_overlap')
    abort(appError(AppErrorCodes.ENTITY_CHANGE_PENDING, 'A collecting entity change overlaps another period'));
  if (code === '23505') {
    const field = CONFLICT_FIELDS[constraint];
    abort(
      appError(AppErrorCodes.CONFLICT, 'A record with this prefix or year already exists', field ? [{ field }] : []),
    );
  }
  throw e;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** An invalid cursor is the first page, as in the adapters. */
// m11: the adapters' cursor is the base64url of the last id (ASCII, so one byte per character here, no Buffer in the
// application layer); an undecodable one is the first page too.
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const encodeCursor = (id: string): string => {
  let out = '';
  for (let i = 0; i < id.length; i += 3) {
    const a = id.charCodeAt(i);
    const b = i + 1 < id.length ? id.charCodeAt(i + 1) : 0;
    const c = i + 2 < id.length ? id.charCodeAt(i + 2) : 0;
    const n = (a << 16) | (b << 8) | c;
    const chars = [(n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63];
    const keep = Math.min(4, Math.ceil(((id.length - i) * 8) / 6));
    for (let k = 0; k < keep; k++) out += B64URL[chars[k]!];
  }
  return out;
};
const decodeCursor = (cursor: string | undefined): string | null => {
  if (!cursor) return null;
  let bits = 0;
  let width = 0;
  let id = '';
  for (const ch of cursor) {
    const v = B64URL.indexOf(ch);
    if (v < 0) return null;
    bits = ((bits << 6) | v) & 0xffffff;
    width += 6;
    if (width >= 8) {
      width -= 8;
      id += String.fromCharCode((bits >> width) & 0xff);
    }
  }
  return UUID_RE.test(id) ? id : null;
};

const RETENTION_MS = 24 * 60 * 60 * 1000;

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
  /** The P1 flags switched off (all are on by default, migration 0028). */
  readonly flagsOff = new Set<string>();
  readonly ids = new SequenceIds();
  readonly clock = fixedClock();

  /** D1: the properties the tenancy context reports as archived (the real directory reads the status). */
  readonly archivedProperties = new Set<string>();
  readonly properties: PropertyDirectory = {
    find: async (tenantId, propertyId) =>
      tenantId === TENANT && (propertyId === PROPERTY || propertyId === OTHER_PROPERTY)
        ? { timezone: 'Asia/Kolkata', archived: this.archivedProperties.has(propertyId), name: 'Green Meadows' }
        : null,
  };
  readonly modules: ModuleReader = { isEnabled: async () => this.moduleEnabled };
  /** Sealed values are opaque tokens here; the plaintext is kept in this vault, as the real vault keeps ciphertext. */
  private readonly vault = new Map<number, { details: BankDetails; entityId: string }>();
  /** m11: the key version the real vault seals under by default (ReceivablesBankVault's `version`). */
  readonly keyVersion = 1;
  readonly bank: BankVault = {
    seal: async (details: BankDetails, entityId: string): Promise<SealedBankDetails> => {
      this.sealCalls += 1;
      const token = this.vault.size + 1;
      this.vault.set(token, { details, entityId });
      return { kekVersion: this.keyVersion, wrappedDek: Uint8Array.of(1), sealed: Uint8Array.of(token) };
    },
    open: async (sealed: SealedBankDetails, entityId: string): Promise<BankDetails> => {
      const stored = this.vault.get(sealed.sealed[0] ?? 0);
      // The real vault authenticates the entity and the key version.
      if (!stored || stored.entityId !== entityId || sealed.kekVersion !== this.keyVersion)
        throw new Error('unknown sealed value');
      return stored.details;
    },
  };
  readonly denialLog: AccessDenialLog = {
    recordDenied: async (input) => {
      this.denials.push({ type: 'denied', permission: input.permission, txOpen: this.txOpen });
    },
  };

  /** I4 slice 4: transactions opened, and the published reads of the other contexts (counted, so tests can bound them). */
  txRuns = 0;
  partyCalls = { units: 0, members: 0, unitsExist: 0 };
  /** The published facts the fake answers from (BIL-01 template heads, BR-BIL-02 unit facts, members). */
  templateChargeHeads: TemplateChargeHead[] = [];
  readonly facts: {
    units: UnitRef[];
    members: MemberRef[];
    structureNodes: string[];
    unitTypes: string[];
    /** I4 slice 9 (BIL-14): the occupancies the move-in read answers from. */
    moveIns: MoveInFact[];
  } = {
    units: [],
    members: [],
    structureNodes: [],
    unitTypes: [],
    moveIns: [],
  };

  readonly uow: ReceivablesUnitOfWork = {
    snapshot: async <T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T> =>
      this.uow.run(scope, fn),
    run: async <T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T> => {
      this.txRuns += 1;
      const work = cloneState(this.state);
      const wasOpen = this.txOpen;
      this.txOpen = true;
      try {
        const result = await fn(this.tx(work, scope));
        this.state = work;
        return result;
      } catch (e) {
        return mapViolation(e);
      } finally {
        this.txOpen = wasOpen;
      }
    },
    // I4 slice 6: the scheduler's tenant reads are proved over PostgreSQL (apps/worker/test); the fake does not model them.
    billingPropertyIds: async (): Promise<string[]> => unmodelledRuns(),
    stalePostingRuns: async () => unmodelledRuns(),
    // I5 slice 4 fix: the webhook's lookup and the sweep's tenant reads are proved over PostgreSQL.
    gatewayCredentialInTenant: async () => unmodelledRuns(),
    initiatedOnlineOrders: async () => unmodelledRuns(),
    unprocessedGatewayEvents: async () => unmodelledRuns(),
    storedIdempotency: async (scope, actorId, key): Promise<StoredIdempotency | null> => {
      const row = this.state.idem.find((r) => r.tenantId === scope.tenantId && r.key === `${actorId}:${key}`);
      if (!row || this.clock.now().getTime() - row.at.getTime() >= RETENTION_MS) return null;
      return { requestHash: row.requestHash, statusCode: row.status, response: row.body };
    },
  };

  /** A transaction over a working copy of the state in the scope of one property (see `uow.run`). */
  private tx(s: FakeState, scope: ReceivablesScope): ReceivablesTx {
    const mark = () => {
      s.writes += 1;
    };
    const { propertyId } = scope;
    const here = (r: { tenantId: string; propertyId: string }) =>
      r.tenantId === scope.tenantId && r.propertyId === propertyId;
    const pageOf = <T extends { id: string }>(rows: T[], request: PageRequest): Page<T> => {
      const after = decodeCursor(request.cursor);
      const sorted = rows.filter((r) => !after || r.id > after).sort((a, b) => a.id.localeCompare(b.id));
      const items = sorted.slice(0, request.limit);
      const last = items[items.length - 1];
      return { items, nextCursor: sorted.length > request.limit && last ? encodeCursor(last.id) : null };
    };
    const live = <T extends { deletedAt: Date | null }>(rows: T[]): T[] => rows.filter((r) => r.deletedAt === null);
    const versionedUpdate = <T extends { id: string; version: number }>(rows: T[], row: T, expectedVersion: number) => {
      const i = rows.findIndex((r) => r.id === row.id);
      if (i < 0 || rows[i]?.version !== expectedVersion) return false;
      rows[i] = { ...row };
      mark();
      return true;
    };
    const chargeHeads: ChargeHeadRepository = {
      page: async (request) => pageOf(live(s.chargeHeads).filter(here), request),
      get: async (id) => live(s.chargeHeads).find((r) => r.id === id && here(r)) ?? null,
      getMany: async (ids) => live(s.chargeHeads).filter((r) => ids.includes(r.id) && here(r)),
      listLive: async () =>
        live(s.chargeHeads)
          .filter(here)
          .sort((a, b) => a.allocationPriority - b.allocationPriority),
      insert: async (row) => {
        mark();
        s.chargeHeads.push({ ...row });
      },
      update: async (row, expectedVersion) => versionedUpdate(s.chargeHeads, row, expectedVersion),
    };
    const feePlans: FeePlanRepository = {
      listLive: async () => live(s.feePlans).filter((p) => here(p)),
      page: async (request, filter) =>
        pageOf(
          live(s.feePlans).filter((p) => here(p) && (!filter.cycle || p.cycle === filter.cycle)),
          request,
        ),
      get: async (id) => live(s.feePlans).find((r) => r.id === id && here(r)) ?? null,
      findLiveByName: async (name) =>
        live(s.feePlans).find((r) => here(r) && r.name.toLowerCase() === name.toLowerCase()) ?? null,
      linesOf: async (planIds) => {
        const out = new Map<string, FeePlanLineRow[]>();
        for (const id of planIds) {
          const lines = live(s.planLines)
            .filter((l) => l.feePlanId === id)
            .sort((a, b) => a.sortOrder - b.sortOrder);
          out.set(
            id,
            lines.map((l) => ({ ...l })),
          );
        }
        return out;
      },
      insert: async (row, lines) => {
        mark();
        s.feePlans.push({ ...row });
        s.planLines.push(...lines.map((l) => ({ ...l })));
      },
      update: async (row, expectedVersion, lines) => {
        if (!versionedUpdate(s.feePlans, row, expectedVersion)) return false;
        if (lines) {
          s.planLines.forEach((old, i) => {
            if (old.feePlanId === row.id && old.deletedAt === null) s.planLines[i] = { ...old, deletedAt: NOW };
          });
          s.planLines.push(...lines.map((l) => ({ ...l })));
          mark();
        }
        return true;
      },
    };
    const assignments: AssignmentRepository = {
      page: async (request, filter) =>
        pageOf(
          live(s.assignments).filter(
            (a) =>
              here(a) &&
              (!filter.targetType || a.targetType === filter.targetType) &&
              (!filter.feePlanId || a.feePlanId === filter.feePlanId),
          ),
          request,
        ),
      get: async (id) => live(s.assignments).find((r) => r.id === id && here(r)) ?? null,
      listLive: async () => live(s.assignments).filter(here),
      findLiveByTarget: async (targetType, targetId) =>
        live(s.assignments).find((r) => here(r) && r.targetType === targetType && r.targetId === targetId) ?? null,
      insert: async (row) => {
        mark();
        s.assignments.push({ ...row });
      },
      softDelete: async (id) => {
        const i = s.assignments.findIndex((r) => r.id === id && r.deletedAt === null && here(r));
        if (i < 0) return false;
        const row = s.assignments[i] as AssignmentRow;
        s.assignments[i] = { ...row, deletedAt: NOW, version: row.version + 1 };
        mark();
        return true;
      },
    };
    const entities: EntityRepository = {
      page: async (request) => pageOf(s.entities.filter(here), request),
      listForProperty: async () =>
        s.entities
          .filter(here)
          .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.id.localeCompare(b.id)),
      get: async (id) => s.entities.find((e) => e.id === id && here(e)) ?? null,
      insert: async (row) => {
        assertPeriod(row);
        assertNoOverlap(s.entities, row);
        mark();
        s.entities.push(row);
      },
      update: async (row, expectedVersion) => {
        const i = s.entities.findIndex((e) => e.id === row.id && here(e));
        const current = s.entities[i];
        if (!current || current.version !== expectedVersion) return false;
        const next: CollectingEntityRow = {
          ...current,
          legalName: row.legalName,
          taxRegistration: row.taxRegistration,
          effectiveFrom: row.effectiveFrom,
          effectiveTo: row.effectiveTo,
          cancelledAt: row.cancelledAt,
          accountLast4: row.accountLast4,
          sealed: row.sealed,
          version: row.version,
        };
        assertPeriod(next);
        assertNoOverlap(s.entities, next);
        mark();
        s.entities[i] = next;
        return true;
      },
      setEffectiveTo: async (id, effectiveTo, expectedVersion) => {
        const i = s.entities.findIndex((e) => e.id === id && here(e));
        const current = s.entities[i];
        if (!current || current.version !== expectedVersion) return false;
        const next = { ...current, effectiveTo, version: expectedVersion + 1 };
        assertPeriod(next);
        assertNoOverlap(s.entities, next);
        mark();
        s.entities[i] = next;
        return true;
      },
      usedIds: async (ids) =>
        new Set(
          ids.filter((id) => s.series.some((r) => here(r) && r.collectingEntityId === id && r.firstUsedAt !== null)),
        ),
    };
    const series: NumberSeriesRepository = {
      page: async (request) =>
        pageOf(
          s.series.filter((r) => here(r) && r.retiredAt === null),
          request,
        ),
      listForProperty: async () =>
        s.series
          .filter((r) => here(r) && r.retiredAt === null)
          .sort(
            (a, b) => a.financialYear - b.financialYear || a.series.localeCompare(b.series) || a.id.localeCompare(b.id),
          ),
      forEntity: async (id) =>
        s.series
          .filter((r) => here(r) && r.collectingEntityId === id)
          .sort(
            (a, b) => a.series.localeCompare(b.series) || a.financialYear - b.financialYear || a.id.localeCompare(b.id),
          ),
      get: async (id) => s.series.find((r) => r.id === id && here(r) && r.retiredAt === null) ?? null,
      insert: async (rows) => {
        for (const row of rows) {
          // An insert writes neither a first use nor a retirement.
          const stored = { ...row, firstUsedAt: null, retiredAt: null };
          assertSeriesUnique(s.series, stored);
          s.series.push(stored);
        }
        mark();
      },
      insertIfAbsent: async (row) => {
        // ON CONFLICT ON CONSTRAINT number_series_one_per_year DO NOTHING: an existing year is kept as it is.
        const open = s.series.some(
          (r) =>
            here(r) &&
            r.collectingEntityId === row.collectingEntityId &&
            r.series === row.series &&
            r.financialYear === row.financialYear,
        );
        if (open) return;
        const stored = { ...row, firstUsedAt: null, retiredAt: null };
        assertSeriesUnique(s.series, stored);
        s.series.push(stored);
        mark();
      },
      update: async (row, expectedVersion) => {
        const i = s.series.findIndex((r) => r.id === row.id && here(r) && r.retiredAt === null);
        const current = s.series[i];
        if (!current || current.version !== expectedVersion) return false;
        const { prefix, nextNumber, startNumber, financialYear, version } = row;
        const next = { ...current, prefix, nextNumber, startNumber, financialYear, version };
        assertSeriesUnique(s.series, next);
        mark();
        s.series[i] = next;
        return true;
      },
      retireUnusedForEntity: async (id, at) => {
        mark();
        s.series = s.series.map((r) =>
          here(r) && r.collectingEntityId === id && r.firstUsedAt === null && r.retiredAt === null
            ? { ...r, retiredAt: at, version: r.version + 1 }
            : r,
        );
      },
      setTaxRegistrationForEntity: async (id, taxRegistration) => {
        mark();
        s.series = s.series.map((r) =>
          here(r) && r.collectingEntityId === id ? { ...r, taxRegistration, version: r.version + 1 } : r,
        );
        for (const row of s.series) if (here(row) && row.collectingEntityId === id) assertSeriesUnique(s.series, row);
      },
      anyUsedInProperty: async () => s.series.some((r) => here(r) && r.firstUsedAt !== null),
    };
    const prefixes: PrefixRepository = {
      lockHolders: async (taxRegistration) => {
        const held = new Map<string, NumberSeriesRow[]>();
        for (const r of s.series) {
          if (r.tenantId !== scope.tenantId || r.retiredAt) continue;
          if ((r.taxRegistration ?? '') !== (taxRegistration ?? '')) continue;
          held.set(r.collectingEntityId, [...(held.get(r.collectingEntityId) ?? []), r]);
        }
        return [...held].map(([entityId, rows]) => {
          const property = rows[0]!.propertyId;
          const entity = s.entities.find((e) => e.id === entityId);
          const stored = s.settings.find((r) => r.propertyId === property)?.settings ?? DEFAULT_BILLING_SETTINGS;
          return {
            entityId,
            propertyId: property,
            // A series fixture without its entity (the database forbids one) holds its own year and carries nothing.
            effectiveFrom: entity?.effectiveFrom ?? ('2000-01-01' as LocalDate),
            effectiveTo: entity ? entity.effectiveTo : ('2000-01-02' as LocalDate),
            financialYearStartMonth: stored.financialYearStartMonth,
            series: rows.map((r) => ({ series: r.series, financialYear: r.financialYear, prefix: r.prefix })),
          };
        });
      },
    };
    const settings: SettingsRepository = {
      get: async () => s.settings.find((r) => r.propertyId === propertyId) ?? null,
      lockGateForShare: async () => s.settings.find((r) => r.propertyId === propertyId) ?? null,
      lockGateForUpdate: async () => {
        const current = s.settings.find((r) => r.propertyId === propertyId);
        if (current) return current;
        mark();
        const created = {
          propertyId,
          settings: DEFAULT_BILLING_SETTINGS,
          signedLinkSeconds: DEFAULT_SIGNED_LINK_SECONDS,
          statementExportsPerMemberHour: DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR,
          unitInvoiceListLimit: DEFAULT_UNIT_INVOICE_LIMIT,
          version: 1,
          configuredAt: new Date(0),
        };
        s.settings.push(created);
        return created;
      },
      save: async (next: BillingSettings, signedLinkSeconds: number, expectedVersion: number) => {
        const i = s.settings.findIndex((r) => r.propertyId === propertyId);
        if (i < 0 || s.settings[i]?.version !== expectedVersion) return false;
        mark();
        s.settings[i] = {
          propertyId,
          settings: next,
          signedLinkSeconds,
          statementExportsPerMemberHour: s.settings[i]!.statementExportsPerMemberHour,
          unitInvoiceListLimit: s.settings[i]!.unitInvoiceListLimit,
          version: expectedVersion + 1,
          configuredAt: s.settings[i]!.configuredAt,
        };
        return true;
      },
    };
    // The accounts and runs of the state are those of PROPERTY.
    const accounts = propertyId === PROPERTY ? s.accounts : [];
    const usage: ChangeUsageRepository = {
      usage: async (): Promise<ChangeUsage> => ({
        accountsWithBalance: accounts.filter((a) => a.balance > 0).length,
        accountsWithAdvance: accounts.filter((a) => a.advance > 0).length,
        unfinishedRuns: propertyId === PROPERTY ? s.runs : 0,
        pendingReversals: propertyId === PROPERTY ? s.pendingReversals : 0,
      }),
    };
    return {
      // I4 slice 5: the invoice runs are proved over HTTP and in the infrastructure tests; the fake does not model them.
      runs: unmodelledRuns(),
      runItems: unmodelledRuns() as unknown as ReceivablesTx['runItems'],
      // I5 slice 1 (PAY-02, PAY-08): the payment settings and gateway credentials are proved over PostgreSQL (apps/api/test).
      paymentSettings: unmodelledRuns() as ReceivablesTx['paymentSettings'],
      gatewayCredentials: unmodelledRuns() as ReceivablesTx['gatewayCredentials'],
      // I5 slice 2 (PAY-04, RCT-01, RCT-02): payments and receipts are proved over PostgreSQL (infrastructure and API suites).
      payments: unsupportedInFake('payments'),
      receipts: unsupportedInFake('receipts'),
      // I5 slice 7 (PAY-10): the day's collection facts are proved over PostgreSQL (infrastructure and API suites).
      collections: unsupportedInFake('collections'),
      // I5 slice 4 (PAY-03, BR-PAY-02): the raw gateway events are proved over PostgreSQL (infrastructure and API suites).
      gatewayEvents: unsupportedInFake('gatewayEvents'),
      // I4 slice 6 (R-01): the reconciliation is proved over PostgreSQL (apps/worker/test).
      reconciliation: unmodelledRuns() as ReceivablesTx['reconciliation'],
      findings: unmodelledRuns() as ReceivablesTx['findings'],
      // I4 slice 7 (BIL-13): the statement exports are proved over PostgreSQL (apps/worker/test).
      statementExports: unmodelledRuns() as ReceivablesTx['statementExports'],
      inbox: { seen: async () => false, record: async () => undefined, lock: async () => undefined },
      renderClaims: { take: async () => true, release: async () => undefined, holds: async () => true },
      // I5 slice 6 (RCT-01, RCT-04): the template and receipt documents are proved over PostgreSQL (infrastructure and API suites).
      documentTemplates: unsupportedInFake('documentTemplates'),
      receiptDocuments: unsupportedInFake('receiptDocuments'),
      settlements: unsupportedInFake('settlements'),
      receiptReprints: unsupportedInFake('receiptReprints'),
      savepoint: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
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
              at: c.now,
            });
            return { kind: 'proceed' };
          }
          if (c.now.getTime() - row.at.getTime() >= RETENTION_MS) {
            Object.assign(row, { requestHash: c.requestHash, status: null, body: null, at: c.now });
            return { kind: 'proceed' };
          }
          if (row.requestHash !== c.requestHash)
            abort(
              appError(
                AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
                'This Idempotency-Key was already used for a different request',
              ),
            );
          if (row.status === null)
            abort(appError(AppErrorCodes.IDEMPOTENCY_IN_PROGRESS, 'A request with this key is still in progress'));
          return { kind: 'replay', status: row.status, body: row.body };
        },
        complete: async (c, response) => {
          mark();
          const row = s.idem.find((r) => r.tenantId === c.tenantId && r.key === `${c.actorId}:${c.key}`);
          if (row) {
            row.status = response.status;
            row.body = JSON.parse(JSON.stringify(response.body ?? null));
          }
        },
      },
      entities,
      chargeHeads,
      feePlans,
      assignments,
      series,
      prefixes,
      settings,
      usage,
      // I4 slice 2: invoices, accounts, ledger, numbering and bill-to sealing are proved against PostgreSQL in the
      // infrastructure suite. The in-memory fake does not model them and refuses loudly if a use case reaches them.
      accounts: unsupportedInFake('accounts'),
      invoices: unsupportedInFake('invoices'),
      parkingBilling: {
        get: async () => {
          const r = s.parking.find((x) => x.propertyId === propertyId);
          return r ? { chargeHeadId: r.chargeHeadId, rateMinor: r.rateMinor, version: r.version } : null;
        },
        save: async (terms, expectedVersion) => {
          const i = s.parking.findIndex((x) => x.propertyId === propertyId);
          if (i < 0) {
            if (expectedVersion !== 1) return false;
            mark();
            s.parking.push({ propertyId, ...terms, version: 2 });
            return true;
          }
          if (s.parking[i]?.version !== expectedVersion) return false;
          mark();
          s.parking[i] = { propertyId, ...terms, version: expectedVersion + 1 };
          return true;
        },
      },
      ledger: unsupportedInFake('ledger'),
      numbering: unsupportedInFake('numbering'),
      billTo: unsupportedInFake('billTo'),
      credit: unsupportedInFake('credit'),
      openings: unsupportedInFake('openings'),
      audit: {
        record: async (entry) => {
          mark();
          const fields = new Set(entry.pii?.fields ?? []);
          let index = 0;
          const split = (values: AuditEntry['after']) => {
            if (!values) return values;
            return Object.fromEntries(
              Object.entries(values).map(([key, value]) => {
                if (!fields.has(key) || value === null || value === undefined) return [key, value];
                const at = index++;
                s.auditProtected.push({ action: entry.action, subjectId: entry.pii!.subjectId, index: at, value });
                return [key, { $pii: at }];
              }),
            );
          };
          const before = split(entry.before);
          const after = split(entry.after);
          s.audit.push({ ...entry, ...(before && { before }), ...(after && { after }) });
        },
      },
      outbox: {
        append: async (event) => {
          mark();
          s.outbox.push(event);
        },
      },
      // I7 slice 3 (OQ-342): notice requests land in the same in-memory outbox as the real writer's.
      notifications: new OutboxNotificationRequestWriter(
        {
          append: async (event) => {
            mark();
            s.outbox.push(event);
          },
        },
        'receivables.notification.requested.v1',
        this.ids,
      ),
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
      gatewaySecrets: fakeGatewaySecrets,
      flags: { isEnabled: async (_tenantId, flag) => !this.flagsOff.has(flag) },
      numberLookups: { hit: async () => ({ allowed: true }) },
      digest: fakeDigest,
      parties: {
        allUnits: async () => this.facts.units,
        units: async (_tenantId, _propertyId, unitIds) => {
          this.partyCalls.units += 1;
          return this.facts.units.filter((u) => unitIds.includes(u.id));
        },
        members: async (_tenantId, _propertyId, memberIds) => {
          this.partyCalls.members += 1;
          return this.facts.members.filter((m) => memberIds.includes(m.id));
        },
        templateChargeHeads: async () => this.templateChargeHeads,
        existingUnitIds: async (_tenantId, _propertyId, unitIds) => {
          this.partyCalls.unitsExist += 1;
          return this.facts.units.filter((u) => unitIds.includes(u.id)).map((u) => u.id);
        },
        structureNodeIds: async (_tenantId, _propertyId, nodeIds) =>
          this.facts.structureNodes.filter((id) => nodeIds.includes(id)),
        unitTypeIds: async (_tenantId, _propertyId, typeIds) =>
          this.facts.unitTypes.filter((id) => typeIds.includes(id)),
        primaryOccupants: unsupportedInFake('parties.primaryOccupants'),
        occupanciesOverlapping: async (_tenantId, _propertyId, from, to) =>
          this.facts.moveIns.filter((m) => m.startDate <= to && (m.endDate === null || m.endDate > from)),
        parkingAllotments: unsupportedInFake('parties.parkingAllotments'),
        billableMembers: unsupportedInFake('parties.billableMembers'),
      },
    };
  }

  private sealToken(details: BankDetails, entityId: string): number {
    this.vault.set(this.vault.size + 1, { details, entityId });
    return this.vault.size;
  }

  /** Seeds one collecting entity with its default series for the financial year of its start date. */
  /** I4 slice 4 seeds: rows of the property unless another property is named. */
  seedChargeHead(opts: Partial<ChargeHeadRow> = {}): ChargeHeadRow {
    const n = this.state.chargeHeads.length + 1;
    const row: ChargeHeadRow = {
      id: opts.id ?? this.ids.next(),
      tenantId: TENANT,
      propertyId: opts.propertyId ?? PROPERTY,
      name: opts.name ?? `Head ${n}`,
      taxRateBp: opts.taxRateBp ?? 1800,
      hsnSac: opts.hsnSac ?? null,
      ledgerCode: opts.ledgerCode ?? null,
      allocationPriority: opts.allocationPriority ?? n,
      version: opts.version ?? 1,
      deletedAt: null,
    };
    this.state.chargeHeads.push(row);
    return row;
  }

  seedFeePlan(opts: Partial<FeePlanRow> = {}): FeePlanRow {
    const n = this.state.feePlans.length + 1;
    const row: FeePlanRow = {
      id: opts.id ?? this.ids.next(),
      tenantId: TENANT,
      propertyId: opts.propertyId ?? PROPERTY,
      name: opts.name ?? `Plan ${n}`,
      cycle: opts.cycle ?? 'monthly',
      version: opts.version ?? 1,
      deletedAt: null,
    };
    this.state.feePlans.push(row);
    return row;
  }

  seedAssignment(opts: Partial<AssignmentRow> = {}): AssignmentRow {
    const propertyId = opts.propertyId ?? PROPERTY;
    const row: AssignmentRow = {
      id: opts.id ?? this.ids.next(),
      tenantId: TENANT,
      propertyId,
      feePlanId: opts.feePlanId ?? this.seedFeePlan({ propertyId }).id,
      targetType: opts.targetType ?? 'unit',
      targetId: opts.targetId ?? this.ids.next(),
      version: opts.version ?? 1,
      deletedAt: null,
    };
    this.state.assignments.push(row);
    return row;
  }

  seedUnit(opts: Partial<UnitRef> & { readonly id: string }): UnitRef {
    const unit: UnitRef = {
      code: opts.id,
      status: 'occupied',
      isParkingSpace: false,
      unitTypeId: opts.unitTypeId ?? this.ids.next(),
      areaX100: opts.areaX100 ?? null,
      areaUom: opts.areaUom ?? null,
      ancestry: opts.ancestry ?? [],
      ...opts,
    };
    this.facts.units.push(unit);
    return unit;
  }

  seedMember(opts: { readonly id: string }): MemberRef {
    const member: MemberRef = { id: opts.id, name: 'Synthetic Member', status: 'active' };
    this.facts.members.push(member);
    return member;
  }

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
      sealed: {
        kekVersion: this.keyVersion,
        wrappedDek: Uint8Array.of(1),
        sealed: Uint8Array.of(this.sealToken(BANK, id)),
      },
      version: opts.version ?? 1,
    };
    this.state.entities.push(row);
    if (this.state.settings.length === 0)
      this.state.settings.push({
        propertyId: PROPERTY,
        settings: DEFAULT_BILLING_SETTINGS,
        signedLinkSeconds: DEFAULT_SIGNED_LINK_SECONDS,
        statementExportsPerMemberHour: DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR,
        unitInvoiceListLimit: DEFAULT_UNIT_INVOICE_LIMIT,
        version: 1,
        configuredAt: new Date(0),
      });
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
        startNumber: 1,
        firstUsedAt: opts.used ? NOW : null,
        retiredAt: null,
        version: 1,
      });
    }
    return row;
  }
}

/** A port the in-memory fake does not model: any call throws, so a use case cannot pass a test by accident. */
function unsupportedInFake<T extends object>(name: string): T {
  return new Proxy({} as T, {
    get: (_target, prop) => {
      if (prop === 'then') return undefined;
      return () => {
        throw new Error(`the in-memory fake does not model the ${name} port (${String(prop)})`);
      };
    },
  });
}

export const META = { requestId: '0195f3a0-0000-7000-8000-0000000000ff', ip: null, userAgent: null };

/** The invoice runs are not modelled by the in-memory fake: any use is a test error, never a silent answer. */
function unmodelledRuns(): never {
  return new Proxy(
    {},
    {
      get: () => () => {
        throw new Error(
          'the application fake does not model invoice runs (proved over HTTP and in infrastructure tests)',
        );
      },
    },
  ) as never;
}

/** A deterministic 64-character digest for the in-memory fake (the production digest is SHA-256, bound in composition). */
export function fakeDigest(text: string): string {
  let h = 2166136261;
  for (const ch of text) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, '0').repeat(8);
}

/** I5 slice 1 (PAY-08): the gateway secrets in tests are kept as bytes of the plaintext; the real vault seals them. */
export const fakeGatewaySecrets: GatewaySecretVault = {
  seal: async (secrets: GatewaySecrets) => ({
    kekVersion: 1,
    wrappedDek: Uint8Array.of(1),
    keySecretSealed: Uint8Array.from(secrets.keySecret, (c) => c.charCodeAt(0)),
    webhookSecretSealed: Uint8Array.from(secrets.webhookSecret, (c) => c.charCodeAt(0)),
  }),
  open: async (sealed) => ({
    keySecret: String.fromCharCode(...sealed.keySecretSealed),
    webhookSecret: String.fromCharCode(...sealed.webhookSecretSealed),
  }),
};

/**
 * I5 slice 9 fix pass 2 (RCT-07, C7): the copy request reads the receipt and its document inside its unit of work before any
 * limit, so its unit tests need a receipt the fake answers. Wraps the deps' unit of work so every transaction also answers one
 * receipt (version 1, rendered unless `rendered: false`, with a payer unless `payer: false`) and records the copies written.
 */
export function withCopyReceipt(
  deps: ReceivablesDeps,
  receiptId: string,
  opts: { readonly rendered?: boolean; readonly payer?: boolean } = {},
): { readonly deps: ReceivablesDeps; readonly copies: ReceiptReprintRow[] } {
  const copies: ReceiptReprintRow[] = [];
  const wrap = (tx: ReceivablesTx): ReceivablesTx =>
    ({
      ...tx,
      receipts: { get: async (id: string) => (id === receiptId ? { id: receiptId, version: 1 } : null) },
      receiptDocuments: {
        get: async (id: string) =>
          id === receiptId
            ? {
                receiptId,
                renderedReceiptVersion: opts.rendered === false ? null : 1,
                facts: { payerMemberId: opts.payer === false ? null : '0195f3a0-0000-7000-8000-0000000002d1' },
              }
            : null,
      },
      receiptReprints: { insert: async (row: ReceiptReprintRow) => void copies.push(row) },
    }) as unknown as ReceivablesTx;
  const uow: ReceivablesUnitOfWork = {
    ...deps.uow,
    run: (scope, fn) => deps.uow.run(scope, (tx) => fn(wrap(tx))),
    snapshot: (scope, fn) => deps.uow.snapshot(scope, (tx) => fn(wrap(tx))),
  };
  return { deps: { ...deps, uow }, copies };
}
