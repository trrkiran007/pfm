import type {
  AccessDenialLog,
  AuditRecorder,
  EventOutbox,
  IdempotencyLedger,
  Page,
  PageRequest,
} from '@propsquare/application-kernel';
import type {
  BankDetails,
  BillingSettings,
  ChangeUsage,
  PrefixHolder,
  SeriesKind,
} from '@propsquare/domain-receivables';
import type { Clock, DomainError, IdGenerator, LocalDate, Result } from '@propsquare/shared-kernel';

/** Property facts from the tenancy published query (ADR-0005): existence and the timezone of document dates. */
export interface PropertyDirectory {
  /** D1 / ORG-07: an archived property is read-only for receivables writes (reads still answer). */
  find(tenantId: string, propertyId: string): Promise<{ readonly timezone: string; readonly archived: boolean } | null>;
}

/** ORG-04 module state from tenancy. Checked after authorisation so denied attempts stay audited 404s. */
export interface ModuleReader {
  isEnabled(tenantId: string, propertyId: string, module: 'billing'): Promise<boolean>;
}

/** The P1 flags of receivables settings (BIL-14, PRK-09, Q-12). */
export type BillingFlag = 'bil.pro_rata' | 'prk.billing';

/** Tenant feature flags from tenancy (Q-12). Read before a transaction opens. */
export interface FeatureFlags {
  isEnabled(tenantId: string, flag: BillingFlag): Promise<boolean>;
}

/** Bank details sealed with a per-entity data key (ADR-0014 pattern). The bytes are opaque to the application. */
export interface SealedBankDetails {
  /** The version of the key-encryption key that wrapped the data key (`kek_version`). */
  readonly kekVersion: number;
  readonly wrappedDek: Uint8Array;
  readonly sealed: Uint8Array;
}

/** RWA-01: envelope encryption of bank details. Infrastructure implements it with the receivables key from the environment. */
export interface BankVault {
  seal(details: BankDetails, entityId: string): Promise<SealedBankDetails>;
  open(sealed: SealedBankDetails, entityId: string): Promise<BankDetails>;
}

/** One stored collecting entity (no bank plaintext: `sealed` is opened only to mask a read). */
export interface CollectingEntityRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly legalName: string;
  readonly taxRegistration: string | null;
  readonly effectiveFrom: LocalDate;
  readonly effectiveTo: LocalDate | null;
  readonly cancelledAt: Date | null;
  readonly accountLast4: string;
  readonly sealed: SealedBankDetails;
  readonly version: number;
}

export interface EntityRepository {
  /** Every entity of the property (cancelled included), oldest effective date first. */
  listForProperty(): Promise<CollectingEntityRow[]>;
  /** API-08: one keyset page by id (tenant and property scoped, limit + 1). An invalid cursor gives the first page. */
  page(request: PageRequest): Promise<Page<CollectingEntityRow>>;
  /** One entity; `forUpdate` takes the row lock. */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<CollectingEntityRow | null>;
  insert(row: CollectingEntityRow): Promise<void>;
  /** Optimistic update: false when the stored version is not `expectedVersion`. */
  update(row: CollectingEntityRow, expectedVersion: number): Promise<boolean>;
  /**
   * OQ-67: sets (or clears) the end of an entity's period when a change is scheduled or cancelled, and bumps the version
   * (OQ-86 compares it). False when the stored version is not `expectedVersion`.
   */
  setEffectiveTo(id: string, effectiveTo: LocalDate | null, expectedVersion: number): Promise<boolean>;
  /** The ids (of those given) whose number series have issued a number, i.e. the entities in use (one query, no N+1). */
  usedIds(ids: readonly string[]): Promise<Set<string>>;
}

/** The stored series row (ADM-04, OQ-01). */
export interface NumberSeriesRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly collectingEntityId: string;
  readonly series: SeriesKind;
  /** Start year of the financial year. */
  readonly financialYear: number;
  readonly taxRegistration: string | null;
  readonly prefix: string;
  readonly nextNumber: number;
  readonly firstUsedAt: Date | null;
  readonly retiredAt: Date | null;
  readonly version: number;
}

export interface NumberSeriesRepository {
  /** The live (not retired) series of the property by year; `forUpdate` takes their row locks (ADM-04). */
  listForProperty(opts?: { forUpdate?: boolean }): Promise<NumberSeriesRow[]>;
  /** API-08: one keyset page of the live series by id, as for the entities. */
  page(request: PageRequest): Promise<Page<NumberSeriesRow>>;
  forEntity(collectingEntityId: string): Promise<NumberSeriesRow[]>;
  get(id: string, opts?: { forUpdate?: boolean }): Promise<NumberSeriesRow | null>;
  /** Inserts series rows of a new entity (one per kind for its financial year). */
  insert(rows: readonly NumberSeriesRow[]): Promise<void>;
  /** Optimistic update of prefix, next number and financial year (false when stale). */
  update(row: NumberSeriesRow, expectedVersion: number): Promise<boolean>;
  /** Retires the unused series of an entity whose change was cancelled (OQ-69); their version moves. */
  retireUnusedForEntity(collectingEntityId: string, at: Date): Promise<void>;
  /** The tax registration copy of the entity's series follows an entity edit while nothing is used; their version moves. */
  setTaxRegistrationForEntity(collectingEntityId: string, taxRegistration: string | null): Promise<void>;
  /** ADM-04 / OQ-68: any series of the property has issued a number. */
  anyUsedInProperty(): Promise<boolean>;
}

/** The property's billing settings row and posting gate (ADR-0015). */
export interface SettingsRecord {
  readonly propertyId: string;
  readonly settings: BillingSettings;
  readonly version: number;
}

export interface SettingsRepository {
  /** The stored settings, or null when the property has none yet. */
  get(): Promise<SettingsRecord | null>;
  /**
   * Creates the property's row with the defaults when absent, then takes the posting gate row FOR UPDATE (OQ-67). The
   * row is the gate for collecting-entity changes; posting takes it FOR SHARE from slice 2.
   */
  lockGateForUpdate(): Promise<SettingsRecord>;
  /** Optimistic: false when the stored version is not `expectedVersion`. The first change of a property inserts the row. */
  save(settings: BillingSettings, expectedVersion: number): Promise<boolean>;
}

/**
 * ADR-0015 / OQ-67 guard inputs: accounts with balance or advance, and unfinished invoice runs. Runs join from slice 5
 * (the seam is `unfinishedRuns`, zero until then).
 */
export interface ChangeUsageRepository {
  usage(): Promise<ChangeUsage>;
}

/** One collecting entity with its live series, as the tenant-wide prefix read returns it. */
export type StoredPrefixHolder = Omit<PrefixHolder, 'today'>;

/**
 * OQ-69 / OQ-83 / OQ-84: the holders of prefixes under one registration (null: entities without one) across every
 * property of the tenant. Carried prefixes exist in no row, so no index can decide them: the registration is locked
 * until the transaction ends, and every writer of a prefix, year or registration reads through here first.
 * Lock order: the posting gate, then registrations (ascending), then the series rows.
 */
export interface PrefixRepository {
  lockHolders(taxRegistration: string | null): Promise<StoredPrefixHolder[]>;
}

/** Everything one receivables transaction can touch (its own schema only, CLAUDE.md section 5). */
export interface ReceivablesTx {
  readonly idempotency: IdempotencyLedger;
  readonly entities: EntityRepository;
  readonly series: NumberSeriesRepository;
  readonly prefixes: PrefixRepository;
  readonly settings: SettingsRepository;
  readonly usage: ChangeUsageRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

/** Scope of one unit of work: the tenant and property (RLS, ADR-0004) and the acting user, when there is one. */
export interface ReceivablesScope {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly userId?: string | null;
}

export interface StoredIdempotency {
  readonly requestHash: string;
  readonly statusCode: number | null;
  readonly response: unknown;
}

export interface ReceivablesUnitOfWork {
  run<T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T>;
  /** Read-only lookup of a key's stored claim before the transaction opens (ADR-0007). */
  storedIdempotency(
    scope: { tenantId: string; propertyId: string },
    actorId: string,
    key: string,
  ): Promise<StoredIdempotency | null>;
}

export interface ReceivablesDeps {
  readonly uow: ReceivablesUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyDirectory;
  readonly modules: ModuleReader;
  readonly bank: BankVault;
  readonly flags: FeatureFlags;
}

export type R<T> = Promise<Result<T, DomainError>>;
