import type { DocumentTemplateRepository, ImageFingerprint, ReceiptDocumentRepository } from './document-ports';
import type { ReceiptReprintRepository, SettlementRepository } from './p1-ports';
import type {
  AccessDenialLog,
  AuditRecorder,
  EventOutbox,
  IdempotencyLedger,
  NotificationRequestWriter,
  Page,
  PageRequest,
} from '@propsquare/application-kernel';
import type {
  AssignmentTarget,
  AreaUom,
  BankDetails,
  BillingSettings,
  ChangeUsage,
  CollectionPaymentFact,
  ConvenienceFeeMethod,
  ConvenienceFees,
  Cycle,
  InvoiceState,
  PaymentSettings,
  PlanLineInput,
  PrefixHolder,
  SeriesKind,
  ApprovalKind,
  BounceChargeOutcome,
  PaymentLedgerEntryType,
  PaymentState,
  ReceiptSeriesKind,
  ReceiptState,
  StandingInvoice,
} from '@propsquare/domain-receivables';
import type { Clock, DomainError, IdGenerator, LocalDate, Result } from '@propsquare/shared-kernel';

/** Property facts from the tenancy published query (ADR-0005): existence and the timezone of document dates. */
export interface PropertyDirectory {
  /** D1 / ORG-07: an archived property is read-only for receivables writes (reads still answer). */
  /** m13 (fix 3): the property's name is the display identification on a statement (BIL-13); it is never a key. */
  find(
    tenantId: string,
    propertyId: string,
  ): Promise<{ readonly timezone: string; readonly archived: boolean; readonly name: string } | null>;
}

/** ORG-04 module state from tenancy. Checked after authorisation so denied attempts stay audited 404s. */
export interface ModuleReader {
  isEnabled(tenantId: string, propertyId: string, module: 'billing'): Promise<boolean>;
}

/** The P1 flags of receivables settings (BIL-14, PRK-09, Q-12). */
export type BillingFlag =
  | 'bil.pro_rata'
  | 'prk.billing'
  // I5 slice 9 (PAY-09, PAY-11, RCT-07, Q-12, OQ-113): the P1 payment and receipt flags.
  | 'pay.convenience_fee'
  | 'pay.settlement_import'
  | 'rct.duplicate_reprint';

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

/** PAY-08 / OQ-97: the gateway secrets of a credential, sealed under one data key per credential (ADR-0014 pattern). */
export interface GatewaySecrets {
  readonly keySecret: string;
  readonly webhookSecret: string;
}

export interface SealedGatewaySecrets {
  /** The version of the key-encryption key that wrapped the data key (`kek_version`). */
  readonly kekVersion: number;
  readonly wrappedDek: Uint8Array;
  readonly keySecretSealed: Uint8Array;
  readonly webhookSecretSealed: Uint8Array;
}

/**
 * PAY-08 / BR-PAY-09: envelope encryption of the gateway secrets, bound to the credential's id. Infrastructure implements it with
 * the receivables key from the environment; the plaintext never leaves the application through a response, a log or an audit row.
 */
export interface GatewaySecretVault {
  seal(secrets: GatewaySecrets, credentialId: string): Promise<SealedGatewaySecrets>;
  open(sealed: SealedGatewaySecrets, credentialId: string): Promise<GatewaySecrets>;
}

/** PAY-08: one stored gateway credential. `live` is the one in use; a replaced credential keeps its row (never deleted). */
export interface GatewayCredentialRow {
  readonly id: string;
  /**
   * I5 slice 8 fix (OQ-101, contract-tester D2): the owning tenant as the repository reads it. Not used by the application; the
   * fake gateway's local checkout step takes the webhook's tenant from the order's credential, never from the browser.
   */
  readonly tenantId?: string;
  readonly collectingEntityId: string;
  readonly provider: 'razorpay';
  readonly keyId: string;
  readonly kekVersion: number;
  readonly wrappedDek: Uint8Array;
  readonly keySecretSealed: Uint8Array;
  readonly webhookSecretSealed: Uint8Array;
  readonly status: 'live' | 'replaced';
  readonly replacedBy: string | null;
  readonly updatedAt: Date;
  readonly version: number;
}

export interface GatewayCredentialRepository {
  /** The live credential of a collecting entity, or null. `forUpdate` locks it for a replacement. */
  liveFor(collectingEntityId: string, opts?: { forUpdate?: boolean }): Promise<GatewayCredentialRow | null>;
  /** Any credential of the property by id (live or replaced), or null. */
  get(id: string): Promise<GatewayCredentialRow | null>;
  /** Inserts a live credential. */
  insertLive(row: Omit<GatewayCredentialRow, 'status' | 'replacedBy' | 'updatedAt' | 'version'>): Promise<void>;
  /** Marks a live credential replaced by `replacedBy` at `expectedVersion`; false when the stored version differs. */
  markReplaced(id: string, replacedBy: string, expectedVersion: number): Promise<boolean>;
}

/** BR-PAY-06 / BR-PAY-07 / PAY-02: the stored payment settings and the property billing row's version they share. */
export interface PaymentSettingsRecord {
  readonly settings: PaymentSettings;
  readonly version: number;
}

export interface PaymentSettingsRepository {
  /** The stored payment settings, or null when the property has no billing row yet (the defaults at version 1). */
  get(): Promise<PaymentSettingsRecord | null>;
  /**
   * Optimistic write of the payment columns; false when the stored version is not `expectedVersion`. The row must exist: the
   * caller takes the posting gate first, which creates it (ADR-0015).
   */
  save(settings: PaymentSettings, expectedVersion: number): Promise<boolean>;
  /**
   * I5 slice 4 fix (OQ-141): the stored validity of an online order in minutes (`online_order_validity_minutes`, default 1440),
   * or null when the property has no billing row yet (the default applies).
   */
  onlineOrderValidityMinutes(): Promise<number | null>;
  /**
   * I5 slice 9 (PAY-09, migration 0080): the convenience fee rules per online method (a column of the billing row, so they share
   * its version), or null when the property has no billing row yet (every method absorbed at version 1).
   */
  convenienceFees(): Promise<{ readonly fees: ConvenienceFees; readonly version: number } | null>;
  /** I5 slice 9 (PAY-09): optimistic write of the fee rules; false when the stored version is not `expectedVersion`. */
  saveConvenienceFees(fees: ConvenienceFees, expectedVersion: number): Promise<boolean>;
  /**
   * I5 slice 9 fix (PAY-11, R6, migration 0086): the settlement lag in days (a column of the billing row, so it shares the version),
   * or null when the property has no billing row yet (the default 5 days at version 1, R9).
   */
  settlementLagDays(): Promise<{ readonly days: number; readonly version: number } | null>;
  /** R6: optimistic write of the lag; false when the stored version is not `expectedVersion`. */
  saveSettlementLagDays(days: number, expectedVersion: number): Promise<boolean>;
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
  /** I5 slice 2 (RCT-02): a receipt series is opened at the first receipt of its entity and year. */
  readonly series: SeriesKind | ReceiptSeriesKind;
  /** Start year of the financial year. */
  readonly financialYear: number;
  readonly taxRegistration: string | null;
  readonly prefix: string;
  readonly nextNumber: number;
  /** M1: the configured start of the series (the gaps are counted from it); 1 when opened. */
  readonly startNumber: number;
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
  /**
   * OQ-84 / ADR-0015 addendum B: a first posting in a year with no series opens it. Conflicts on the series key are
   * absorbed by naming that constraint; the caller then takes the row lock as usual, never a bare DO NOTHING.
   */
  insertIfAbsent(row: NumberSeriesRow): Promise<void>;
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
  /** API-07 / R1: the lifetime of the property's signed document links, in whole seconds (60 to 900). */
  readonly signedLinkSeconds: number;
  /** BIL-13 / ADR-0007 (C2): the requests a consumer may make per member per hour for statement exports (1 to 1000). */
  readonly statementExportsPerMemberHour: number;
  /** m5 (PRP-07): the invoices a unit detail lists, the most recent first (1 to 500); the default is 50. */
  readonly unitInvoiceListLimit: number;
  /** When the billing was configured (property_billing.created_at, OQ-89): the catch-up applies to periods after it. */
  readonly configuredAt: Date;
}

/** PRK-09 / OQ-76: the parking charge of the property: one charge head and rate per allotted space per cycle. */
export interface ParkingBillingRow {
  readonly chargeHeadId: string | null;
  readonly rateMinor: bigint | null;
  readonly version: number;
}

export interface ParkingBillingRepository {
  /** The stored terms, or null when the property has never saved any (the defaults: nothing configured, version 1). */
  get(): Promise<ParkingBillingRow | null>;
  /**
   * Stores the terms at the next version; false when the stored version is not `expectedVersion` (a write raced). `newId` is
   * the id of the row when the property has none yet (the first change creates it at version 2).
   */
  save(
    terms: { readonly chargeHeadId: string | null; readonly rateMinor: bigint | null },
    expectedVersion: number,
    newId: string,
  ): Promise<boolean>;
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
  save(settings: BillingSettings, signedLinkSeconds: number, expectedVersion: number): Promise<boolean>;
  /**
   * The posting gate FOR SHARE (ADR-0015, OQ-67): posting and cancellation take it so an entity change (FOR UPDATE)
   * cannot interleave. Null when the property has never had a collecting entity, so there is no gate row yet.
   */
  lockGateForShare(): Promise<SettingsRecord | null>;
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
  /** I7 slice 3 (OQ-342): notice requests, written to this context's outbox in this transaction. */
  readonly notifications: NotificationRequestWriter;
  readonly accounts: AccountRepository;
  readonly invoices: InvoiceRepository;
  readonly ledger: LedgerRepository;
  readonly numbering: NumberingPort;
  readonly billTo: BillToSeal;
  readonly credit: CreditRepository;
  readonly openings: OpeningImportRepository;
  /** I4 slice 4: charge heads (BIL-01), fee plans (BIL-02) and their assignments (BIL-03). */
  readonly chargeHeads: ChargeHeadRepository;
  readonly feePlans: FeePlanRepository;
  readonly assignments: AssignmentRepository;
  /** I4 slice 5 (BIL-05): the runs and their items of the property. */
  readonly runs: InvoiceRunRepository;
  readonly runItems: InvoiceRunItemRepository;
  /** I4 slice 6 (R-01): the facts the nightly reconciliation reads, all of one property. */
  readonly reconciliation: ReconciliationReader;
  /** I4 slice 6 (R-01): the findings of the reconciliation (append-only; a repeated finding of the day is written once). */
  readonly findings: ReconciliationFindingRepository;
  /** I4 slice 7 (BIL-13): the statement exports of an account (never deleted; rendered once). */
  readonly statementExports: StatementExportRepository;
  /** PRK-09 (I4 slice 9): the parking charge terms of the property. */
  readonly parkingBilling: ParkingBillingRepository;
  /** I5 slice 1 (PAY-02, BR-PAY-06/07): the payment settings of the property (columns of its billing row). */
  readonly paymentSettings: PaymentSettingsRepository;
  /** I5 slice 1 (PAY-08): the gateway credentials of the collecting entities. */
  readonly gatewayCredentials: GatewayCredentialRepository;
  /** I5 slice 2 (PAY-04, PAY-06, BR-PAY-06/07): offline payments, their allocations and approvals. */
  readonly payments: PaymentRepository;
  /** I5 slice 2 (RCT-01, RCT-02, BR-PAY-08): one receipt per posted payment. */
  readonly receipts: ReceiptRepository;
  /** I5 slice 7 (PAY-10): the facts of one day's collection summary (one batched read). */
  readonly collections: CollectionsReader;
  /** I5 slice 4 (PAY-03, BR-PAY-02, OQ-107): the raw gateway events received on the webhook (migration 0065). */
  readonly gatewayEvents: GatewayEventRepository;
  /** I4 slice 7 fix 2 (F5 rework): the render leases of the document consumers (migration 0040). */
  readonly renderClaims: RenderClaimRepository;
  /** I5 slice 6 (RCT-04, OQ-100): the per-property document template, append-only versions, and its image uploads. */
  readonly documentTemplates: DocumentTemplateRepository;
  /** I5 slice 6 (RCT-01, RCT-03, RCT-05): each receipt's document row (stored facts, render and delivery). */
  readonly receiptDocuments: ReceiptDocumentRepository;
  /** I5 slice 9 (PAY-11, migration 0081): settlement report imports and their matched lines. */
  readonly settlements: SettlementRepository;
  /** I5 slice 9 (RCT-07, migration 0082): the duplicate copies of receipts (re-prints and re-sends). */
  readonly receiptReprints: ReceiptReprintRepository;
  /** I6 slice 4 (AMN-04, OQ-229, migration 0095): the charge snapshots of paid bookings and their settlement outcome. */
  readonly bookingCharges?: BookingChargeRepository;
  /** I4 slice 5 (ADR-0006): the inbox of this context, written in the transaction of the consumer's effect. */
  readonly inbox: {
    seen(consumer: string, eventId: string): Promise<boolean>;
    record(consumer: string, eventId: string, tenantId: string): Promise<void>;
    /**
     * I4 slice 7 (ADR-0006, F5 / m3): a transaction-scoped lock on a subject (one invoice or export). A consumer takes it
     * before it checks the inbox and holds it through its effect and its inbox record, so simultaneous deliveries of one
     * event run one after the other and only the first renders. A failed effect rolls the lock and the record back together.
     */
    lock(subject: string): Promise<void>;
  };
  /** I4 slice 5: runs `fn` inside a savepoint; a failure rolls back to it and rethrows (a single item's refusal, BIL-05). */
  savepoint<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * I4 slice 7 fix 2 (F5 rework, CLAUDE.md 9): the lease that lets one delivery render a document while no transaction is open.
 * `take` is true when this owner now holds the claim (none, or the holder's lease has lapsed by `now`); it is false while a live
 * lease is held by another owner. `release` gives back only the claim this owner holds.
 */
export interface RenderClaimRepository {
  take(input: {
    readonly consumer: string;
    readonly subjectId: string;
    readonly ownerId: string;
    readonly leaseUntil: Date;
    readonly now: Date;
  }): Promise<boolean>;
  release(input: { readonly consumer: string; readonly subjectId: string; readonly ownerId: string }): Promise<void>;
  /**
   * I5 slice 6 fix (F2): whether this owner still holds the claim (a lapsed lease taken over by another render is not held), read
   * in the recording transaction so a render that lost its claim records nothing.
   */
  holds(input: { readonly consumer: string; readonly subjectId: string; readonly ownerId: string }): Promise<boolean>;
}

/** I4 slice 7 (BIL-13): one statement export as stored (migration 0036). */
export interface StatementExportRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly accountId: string;
  readonly periodFrom: LocalDate;
  readonly periodTo: LocalDate;
  readonly state: 'requested' | 'rendered';
  readonly pdfKey: string | null;
  readonly renderedAt: Date | null;
  readonly createdAt: Date;
  readonly version: number;
}

export interface StatementExportRepository {
  insert(row: StatementExportRow): Promise<void>;
  /** One export of the property, or null. */
  get(id: string): Promise<StatementExportRow | null>;
  /** C2: the exports the actor created in the property since `since` (a consumer's per-member limit, BIL-13). */
  countRequestedSince(actorId: string, since: Date): Promise<number>;
  /** Marks a requested export rendered with its key; false when it is not requested any more (a rendered export is final). */
  markRendered(id: string, key: string, renderedAt: Date): Promise<boolean>;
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
  /**
   * I4 slice 5 (m1, OQ-66): one REPEATABLE READ transaction for the planning reads of a run (assignments, plans, lines,
   * heads, settings, existing invoices) so that they describe one moment. Read-only by use: it writes nothing.
   */
  snapshot<T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>): Promise<T>;
  /**
   * I4 slice 6 (BIL-06): the properties of the tenant with billing set up, read in a tenant-scoped transaction (no property
   * context). The scheduler's slot enumerates them and runs each one in its own transactions.
   */
  billingPropertyIds(tenantId: string): Promise<string[]>;
  /** I4 slice 6 (BIL-05, R-02): the runs of the tenant still posting that were not updated since the instant. */
  stalePostingRuns(
    tenantId: string,
    updatedBefore: Date,
  ): Promise<{ readonly id: string; readonly propertyId: string; readonly version: number }[]>;
  /**
   * I5 slice 4 fix (OQ-143, ADR-0016): the webhook's one lookup. The credential of this id in the named tenant, read in a
   * transaction whose RLS context names that tenant (property unset), whatever its status or the tenant's status; null when the
   * tenant holds no such credential. Optional on the port (I5 slice 4 fix): units of work that predate online payments, such as
   * test wrappers, need not read it; the online use cases refuse without it.
   */
  gatewayCredentialInTenant?(
    tenantId: string,
    credentialId: string,
  ): Promise<{ readonly propertyId: string; readonly credential: GatewayCredentialRow } | null>;
  /**
   * I5 slice 4 fix (OQ-141): the tenant's online payments still `initiated` that were created before the instant (a tenant-scoped
   * read, oldest first, at most `limit`). The sweep checks each property's own window. Optional, as above.
   */
  initiatedOnlineOrders?(
    tenantId: string,
    createdBefore: Date,
    limit: number,
  ): Promise<{ readonly id: string; readonly propertyId: string }[]>;
  /** I5 slice 4 fix (OQ-143, NFR-13): the tenant's signed events not processed since before the instant, per property. Optional. */
  unprocessedGatewayEvents?(
    tenantId: string,
    receivedBefore: Date,
  ): Promise<{ readonly propertyId: string; readonly count: number; readonly oldestReceivedAt: Date }[]>;
  /** Read-only lookup of a key's stored claim before the transaction opens (ADR-0007). */
  storedIdempotency(
    scope: { tenantId: string; propertyId: string },
    actorId: string,
    key: string,
  ): Promise<StoredIdempotency | null>;
}

export interface ReceivablesDeps {
  /** I4 slice 5 (OQ-66): the SHA-256 hex digest of a canonical text; the infrastructure binds node:crypto. */
  readonly digest: (text: string) => string;
  readonly uow: ReceivablesUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyDirectory;
  readonly modules: ModuleReader;
  readonly bank: BankVault;
  /** I5 slice 1 (PAY-08): the envelope encryption of gateway secrets. */
  readonly gatewaySecrets: GatewaySecretVault;
  readonly flags: FeatureFlags;
  readonly parties: BillingParties;
  /** N1: the limiter of the number filter (a sensitive lookup). */
  readonly numberLookups: NumberLookupCounter;
}

export type R<T> = Promise<Result<T, DomainError>>;

/** BIL-08 / OQ-64: the unit facts a posting reads before its transaction opens (never a second connection inside one). */
export interface UnitRef {
  readonly id: string;
  /** BIL-07 / BR-BIL-03: the unit code as property-registry publishes it; a posting copies it onto the invoice. */
  readonly code: string;
  readonly status: 'occupied' | 'vacant' | 'blocked';
  /** BR-PRK-08: a parking space is never invoiced on its own (published by property-registry). */
  readonly isParkingSpace: boolean;
  /** BIL-02 / BR-BIL-02: the unit type, its area in hundredths and unit of measure, and its structure ancestry (root first). */
  readonly unitTypeId: string;
  readonly areaX100: bigint | null;
  readonly areaUom: AreaUom | null;
  readonly ancestry: readonly string[];
}

/** A charge head of the property's template, as tenancy publishes it (BIL-01: copied on first billing setup). */
export interface TemplateChargeHead {
  readonly name: string;
  readonly taxRateBp: number;
  readonly taxCode: string | null;
}

/** Member display data for a bill-to name. An archived member is never billed (OQ-64). */
export interface MemberRef {
  readonly id: string;
  readonly name: string;
  readonly status: 'invited' | 'active' | 'suspended' | 'archived';
}

/** I4 slice 9 (BIL-14): an occupancy that starts inside a window: the unit, the member, primary or not, and its start day. */
export interface MoveInFact {
  readonly unitId: string;
  readonly memberId: string;
  readonly isPrimary: boolean;
  readonly startDate: LocalDate;
  /** Null while the occupancy is open. */
  readonly endDate: LocalDate | null;
}

/** The published reads of other contexts that a posting needs (ADR-0005). Bound in composition to their queries. */
export interface BillingParties {
  units(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitRef[]>;
  /** I4 slice 5 (BIL-05): every unit of the property with its facts (null in property-registry means all units). */
  allUnits(tenantId: string, propertyId: string): Promise<UnitRef[]>;
  /** The primary occupant of each unit as of the instant; a vacant unit has none. */
  primaryOccupants(
    tenantId: string,
    propertyId: string,
    unitIds: readonly string[],
    asOf: Date,
  ): Promise<{ readonly unitId: string; readonly memberId: string }[]>;
  members(tenantId: string, propertyId: string, memberIds: readonly string[]): Promise<MemberRef[]>;
  /** I4 slice 5 (R2, OQ-64): every billable member of the property (never archived), for a recurring run (one query). */
  billableMembers(tenantId: string, propertyId: string): Promise<MemberRef[]>;
  /** BIL-01: the template's default charge heads for the property's first billing setup (may be empty). */
  templateChargeHeads(tenantId: string, propertyId: string): Promise<TemplateChargeHead[]>;
  /** BIL-03: the units of the property among the given ids (property-registry's unit-existence query, no facts). */
  existingUnitIds(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<string[]>;
  /** BIL-03: the structure nodes of the property among the given ids (property-registry; a node it lacks is absent). */
  structureNodeIds(tenantId: string, propertyId: string, nodeIds: readonly string[]): Promise<string[]>;
  /** BIL-03: the unit types of the property among the given ids (property-registry). */
  unitTypeIds(tenantId: string, propertyId: string, typeIds: readonly string[]): Promise<string[]>;
  /**
   * I4 slice 9 (BIL-14, OQ-75): the occupancies of the property overlapping `from` to `to` (both inclusive), one batched read;
   * each carries its unit, member, primary flag, start and end. Read-only and may be stale.
   */
  occupanciesOverlapping(tenantId: string, propertyId: string, from: LocalDate, to: LocalDate): Promise<MoveInFact[]>;
  /** I4 slice 5 (A6): the parking spaces allotted, as of the instant, to the given flats (one batched read). */
  parkingAllotments(
    tenantId: string,
    propertyId: string,
    flatUnitIds: readonly string[],
    asOf: Date,
  ): Promise<{ readonly flatUnitId: string; readonly spaceUnitId: string; readonly spaceCode: string }[]>;
}

/** The two parties an account can belong to (BIL-03, OQ-64). */
export type AccountParty = { readonly kind: 'unit' | 'member'; readonly id: string };

/** A billable account (OQ-71): the balance holder of one unit or one member; both balances are ledger caches (BR-MNY-04). */
export interface AccountRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly unitId: string | null;
  readonly memberId: string | null;
  readonly balanceMinor: bigint;
  readonly advanceBalanceMinor: bigint;
  readonly ledgerSeq: number;
  readonly version: number;
}

/** I4 slice 7 (BR-ACC-02, OQ-78): what a consumer may see of the accounts of one property, from residency's facts. */
export interface VisibleAccountFacts {
  readonly unitIds: readonly string[];
  readonly memberId: string | null;
}

export interface AccountRepository {
  /**
   * I4 slice 7 (BR-ACC-02): the accounts a consumer may see: the unit accounts of `unitIds` and the member account of
   * `memberId`, nothing else. Keyset by id, one query. Read-only.
   */
  visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<AccountRow>>;
  /**
   * Locks the accounts of the parties FOR UPDATE in ascending id, creating the missing ones first (ADR-0015, OQ-64).
   * A party with no account gets one with zero balances; a concurrent creation converges on one row.
   */
  lockParties(parties: readonly AccountParty[]): Promise<AccountRow[]>;
  /**
   * The accounts of the parties as they are now, read without a lock and without creating any: a dry run reads its
   * balances this way and writes nothing (M1 batching: one query for the id list).
   */
  peekParties(parties: readonly AccountParty[]): Promise<AccountRow[]>;
  /** One account; `forUpdate` takes the row lock. */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<AccountRow | null>;
  /** M1: several accounts of the property in one read; `forUpdate` locks them in ascending id. */
  getMany(ids: readonly string[], opts?: { forUpdate?: boolean }): Promise<AccountRow[]>;
  /** API-08: one keyset page of the property's accounts, limit + 1 rows. */
  page(request: PageRequest): Promise<Page<AccountRow>>;
  /** Writes the caches and the sequence after one ledger row, and bumps the version. */
  advance(id: string, next: { balance: bigint; advance: bigint; ledgerSeq: number }): Promise<void>;
  /**
   * I6 slice 7 (BR-BKG-06, OQ-219): the accounts of the property named by party (unit or member), each with its invoices that may
   * be overdue on `today` (posted or partially paid, due before today, not deleted), in one statement for the whole batch, read
   * without a lock. A party the property does not hold is answered nothing. The caller re-checks with `isOverdue`. Fix F2/F3: required;
   * the read is cancelled by the database after `timeoutMs` (statement and lock timeout, transaction-local) and then rejects with
   * an error named `TimeoutError`.
   */
  standingOf(
    parties: readonly AccountParty[],
    today: LocalDate,
    opts: { readonly timeoutMs: number },
  ): Promise<StandingRow[]>;
}

/** I6 slice 7 (BR-BKG-06): one account and its possibly overdue invoices, as `standingOf` reads them. */
export interface StandingRow {
  readonly accountId: string;
  readonly unitId: string | null;
  readonly memberId: string | null;
  readonly invoices: readonly StandingInvoice[];
}

/** I6 slice 4 (AMN-04, OQ-11): `booking` is the invoice of a paid booking, posted at its confirmation (migration 0095). */
export type InvoiceSource = 'ad_hoc' | 'opening' | 'recurring' | 'booking';

/** One invoice as stored (BIL-07, BIL-09). A number is null exactly while the invoice is a draft (BR-MNY-05). */
export interface InvoiceRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly accountId: string;
  readonly numberSeriesId: string | null;
  readonly sequenceNo: number | null;
  readonly number: string | null;
  readonly financialYear: number | null;
  readonly collectingEntityId: string;
  readonly entityLegalName: string;
  readonly entityTaxRegistration: string | null;
  readonly source: InvoiceSource;
  readonly status: InvoiceState;
  readonly issueDate: LocalDate;
  readonly dueDate: LocalDate;
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly amountPaidMinor: bigint;
  readonly previousBalanceMinor: bigint;
  /** The bill-to person (OQ-78): the member id is an id; the name is sealed under that member's subject key. */
  readonly billToMemberId: string | null;
  /** Base64 of the sealed name (ADR-0014 pattern); null for a vacant unit. Never in clear in any row or response. */
  readonly billToSealed: string | null;
  /** BIL-07 / BR-BIL-03: the unit code at posting (null for a member account and for an invoice posted before 0037). */
  readonly unitLabel?: string | null;
  /** BIL-07: the storage key of the rendered PDF (a UUID key), or null until the worker has rendered it (set once). */
  readonly pdfKey?: string | null;
  /** I5 slice 6 (RCT-04, OQ-100): the template version its PDF prints, recorded at the first render (null: none, or not yet). */
  readonly documentTemplateVersion?: number | null;
  readonly cancelledAt: Date | null;
  /** O1 (OQ-93, migration 0041): the property-local date of the cancellation; null while not cancelled. */
  readonly cancelledOn?: string | null;
  readonly cancelReason: string | null;
  readonly createdAt: Date;
  readonly version: number;
  /** I4 slice 5: a recurring invoice names its plan and period, and the run that posted it (OQ-03, BIL-05). */
  readonly feePlanId?: string | null;
  readonly periodStart?: LocalDate | null;
  readonly periodEnd?: LocalDate | null;
  readonly runId?: string | null;
  /** I6 slice 4 (AMN-04, 0095): the booking a `booking` invoice is for (cross-context id); one live invoice per booking. */
  readonly bookingReference?: string | null;
}

export interface InvoiceLineRow {
  readonly id: string;
  readonly invoiceId: string;
  readonly position: number;
  readonly kind: 'charge' | 'round_off';
  readonly description: string;
  readonly hsnSac: string | null;
  readonly taxRateBp: bigint;
  readonly amountMinor: bigint;
  readonly taxMinor: bigint;
  readonly cgstMinor: bigint;
  readonly sgstMinor: bigint;
  /** I4 slice 5 (0034): the charge head snapshot of a line; required on a recurring invoice's charge lines. */
  readonly chargeHeadId?: string | null;
  readonly allocationPriority?: number | null;
  readonly ledgerCode?: string | null;
}

/** API-08 / N2: the orders the staff list accepts; `-` is descending. Keyset paging on (value, id). */
export type InvoiceSort = 'id' | '-id' | 'issueDate' | '-issueDate' | 'dueDate' | '-dueDate';

export interface InvoiceFilter {
  readonly accountId?: string;
  readonly status?: InvoiceState;
  /** N1 / ADR-0008: an exact display number, matched inside the property only. */
  readonly number?: string;
  /** BR-BIL-06: the overdue test, computed on the property's day `today` (never stored). */
  readonly isOverdue?: boolean;
  readonly today?: string;
  readonly source?: InvoiceSource;
  readonly issuedFrom?: string;
  readonly issuedTo?: string;
  readonly dueFrom?: string;
  readonly dueTo?: string;
  readonly sort?: InvoiceSort;
}

/** N1: counts the number lookups per user in a window; the composition root supplies the shared limiter (as residency). */
export interface NumberLookupCounter {
  hit(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean }>;
}

export interface InvoiceRepository {
  /**
   * I4 slice 7 (BR-ACC-02, OQ-78): the posted and settled invoices of the accounts a consumer may see (never a draft,
   * never a deleted one). Keyset by id, one query, read-only.
   */
  visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<InvoiceRow>>;
  /** I4 slice 7 (PRP-07): the non-draft invoices of the accounts of these units, each with its unit id; one statement. */
  /**
   * m5 (PRP-07): the most recent non-draft invoices of each unit, up to the property's stored list limit (the fallback when
   * the property has no billing row). `unitMore` is set on the rows of a unit whose list is longer than the limit.
   */
  ofUnits(
    unitIds: readonly string[],
    fallbackLimit: number,
  ): Promise<{ readonly unitId: string; readonly row: InvoiceRow; readonly unitMore?: boolean }[]>;
  /** Writes the invoice and its lines in the caller's transaction. */
  insert(row: InvoiceRow, lines: readonly InvoiceLineRow[]): Promise<void>;
  /** BIL-07: the storage key of the rendered PDF, set once (a re-render writes the same key); the row lock is not taken. */
  setPdfKey(invoiceId: string, key: string): Promise<void>;
  /** I5 slice 6 (RCT-04, OQ-100): records once the template version the invoice's first render printed. */
  setDocumentTemplateVersion?(invoiceId: string, version: number): Promise<void>;
  /**
   * I4 slice 5 (BR-BIL-01, OQ-03, OQ-72): the non-cancelled recurring invoices of these accounts whose period overlaps
   * the given one (any plan: an account is invoiced once for an overlapping period, whatever its plan), as account and plan.
   */
  recurringPeriodsOf(
    accountIds: readonly string[],
    periodStart: LocalDate,
    periodEnd: LocalDate,
  ): Promise<{ readonly accountId: string; readonly feePlanId: string }[]>;
  /** One invoice of the property; `forUpdate` takes the row lock. */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<InvoiceRow | null>;
  /** R25 m1: the invoices of the given ids in one read, no row lock (unknown ids are absent; any order). */
  getMany(ids: readonly string[]): Promise<InvoiceRow[]>;
  /** I5 slice 6 fix (m3): the display numbers of the given invoices (one query; a draft has none and is absent). */
  numbersOf(invoiceIds: readonly string[]): Promise<Map<string, string>>;
  /** The lines of the given invoices in position order (one query, no N+1). */
  linesOf(invoiceIds: readonly string[]): Promise<Map<string, InvoiceLineRow[]>>;
  /** API-08: one keyset page, limit + 1 rows, optionally filtered by account and state. */
  page(request: PageRequest, filter: InvoiceFilter): Promise<Page<InvoiceRow>>;
  /** Optimistic update of the settlement and cancellation fields; false when the stored version is not `expectedVersion`. */
  update(row: InvoiceRow, expectedVersion: number): Promise<boolean>;
  /** BR-BIL-08: the net credit applied to the invoice (applications less their reversals), zero when none. */
  appliedCredit(invoiceId: string): Promise<bigint>;
  /** I6 slice 4 (AMN-04): the non-cancelled booking invoice of a booking, or null. */
  liveOfBooking?(bookingId: string): Promise<InvoiceRow | null>;
  /**
   * I7 slice 6 (COM-03, OQ-337): the open invoices (posted or partially paid, not deleted) of the property in scope due on any of
   * these dates, in one read on the open-invoice due-date index (migrations 0134 and 0136), no row lock. Opening invoices included.
   */
  openDueOn(dueDates: readonly LocalDate[]): Promise<InvoiceRow[]>;
  /**
   * I7 slice 7 fix (COM-04, OQ-327, BR-BIL-06, owner ruling R48): the property's billable accounts with an open, numbered invoice
   * (posted or partially paid, not deleted) due on or before `cutoff`, with the account's party (exactly one of unit and member),
   * ascending by account id after `after`, at most `limit`; no row lock. Optional on the port so the stores of earlier slices'
   * tests still compile; the published query fails loudly without it (R44 m3 pattern).
   */
  overdueAccounts?(cutoff: LocalDate, after: string | null, limit: number): Promise<OverdueAccountRow[]>;
}

/** R48: an overdue account and its party, ids only. */
export interface OverdueAccountRow {
  readonly accountId: string;
  readonly unitId: string | null;
  readonly memberId: string | null;
}

/** One append-only ledger row (BR-MNY-03). `businessDate` is the property-local day of the change, given by the writer. */
export interface LedgerRecord {
  readonly accountId: string;
  readonly seq: number;
  readonly businessDate: LocalDate;
  readonly entryType:
    | 'opening_due'
    | 'opening_advance'
    | 'invoice_posted'
    | 'invoice_cancelled'
    | 'credit_applied'
    | 'credit_reversed'
    /** I6 slice 5 (OQ-210, migration 0102): a booking refund credited as a `booking_refund` lot. */
    | 'booking_refund'
    /** I6 slice 8 (BKG-12, OQ-225, migration 0109): a released deposit credited as a `deposit_release` lot. */
    | 'deposit_released'
    | PaymentLedgerEntryType;
  /** The kind of document the reference names: the invoice, the credit application or the advance lot. */
  readonly refType: 'invoice' | 'credit_application' | 'advance_credit' | 'payment';
  readonly balanceDelta: bigint;
  readonly advanceDelta: bigint;
  readonly balanceAfter: bigint;
  readonly advanceAfter: bigint;
  readonly refId: string;
}

export interface LedgerRepository {
  append(record: LedgerRecord): Promise<void>;
  /** The rows of one account in sequence order (the recomputation of BR-MNY-04). */
  list(accountId: string): Promise<LedgerRecord[]>;
  /** I5 slice 6 fix (m3): the first ledger row of a payment on the account (the money it moved), or null; one query. */
  paymentEffectOf(accountId: string, paymentId: string): Promise<LedgerRecord | null>;
}

/**
 * BR-MNY-05 / ADR-0007: takes the next number of a series. The series row is locked FOR UPDATE, advanced and stamped in the
 * caller's transaction; it is always the last lock of a posting (ADR-0015).
 */
export interface NumberingPort {
  allocate(seriesId: string, now: Date): Promise<{ sequence: number; prefix: string; financialYear: number }>;
}

/**
 * ADR-0014 pattern for the bill-to name (OQ-78): sealed under the data subject's key, which is the member's key in the
 * audit schema and is destroyed on erasure. Only the sealed form is ever stored or returned by a replay.
 */
export interface BillToSeal {
  /**
   * The sealed value (base64), bound to the member and to the label (the invoice id); null when the member's subject key
   * was shredded (OQ-78): the invoice then bills to nobody, and the posting still succeeds.
   */
  seal(memberId: string, name: string, labelId: string): Promise<string | null>;
  /** The name, or null when the member's key was shredded. */
  open(memberId: string, sealed: string, labelId: string): Promise<string | null>;
  /**
   * m2 / API-08: the names of many invoices in one call, each member's key read once. Keyed by the label (invoice id);
   * a shredded key gives null for that label.
   */
  openMany(items: readonly BillToOpenItem[]): Promise<Map<string, string | null>>;
}

/** One sealed bill-to name to open: the member whose key sealed it, the sealed value and the label it is bound to. */
export interface BillToOpenItem {
  readonly memberId: string;
  readonly sealed: string;
  readonly labelId: string;
}

/** BIL-12 / OQ-71: one advance lot as the posting engine reads it: what it still holds (original less net applications). */
export interface CreditLotRow {
  readonly id: string;
  readonly accountId: string;
  readonly creditOn: LocalDate;
  readonly originalMinor: bigint;
  readonly remainingMinor: bigint;
  readonly origin: 'opening_advance' | 'payment_overpayment' | 'booking_refund' | 'deposit_release';
  /**
   * I6 slice 4 (OQ-212): what the lot holds reserved for the booking the reader asked about (`lotsOfMany` with `reservedFor`);
   * 0 otherwise. `remainingMinor` never counts any reservation.
   */
  readonly reservedMinor?: bigint;
}

/** I6 slice 4 (OQ-212, OQ-213, 0096): one live reservation of (part of) a lot for a booking (append-only rows). */
export interface CreditReservationRow {
  readonly id: string;
  readonly accountId: string;
  readonly lotId: string;
  readonly bookingId: string;
  /** The booking payment whose lot it is (OQ-212); null for account credit reserved by pay from credit (OQ-213). */
  readonly paymentId: string | null;
  readonly amountMinor: bigint;
}

/** Why a reservation was released (the money stays ordinary credit unless it settled the booking invoice). */
export type ReservationRelease =
  | 'settled'
  | 'unplaced'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'refused'
  /** Fix F4 (migration 0099): the payment whose lot it is was reversed (OQ-217). */
  | 'reversed';

/** One credit application (positive: applied to an invoice) or its reversal (negative, `reversesId` set; OQ-62). */
export interface CreditApplicationRow {
  readonly id: string;
  readonly accountId: string;
  readonly lotId: string;
  readonly invoiceId: string;
  readonly reversesId: string | null;
  readonly amountMinor: bigint;
  /** True when a reversal row refers to this application (checked under the account lock). */
  readonly reversed: boolean;
  readonly createdAt: Date;
}

export interface CreditRepository {
  /** The lots of one account, oldest credit date first then id (BR-BIL-05); a lot's remainder is computed here. */
  lotsOf(accountId: string): Promise<CreditLotRow[]>;
  /**
   * M1: the lots of several accounts in one read, grouped by account in the same order as `lotsOf`. I6 slice 4 (OQ-212): every
   * live reservation is subtracted from a lot's remainder in the same SQL; with `reservedFor` the part reserved for that booking
   * is answered as `reservedMinor`.
   */
  lotsOfMany(
    accountIds: readonly string[],
    opts?: { readonly reservedFor?: string },
  ): Promise<Map<string, CreditLotRow[]>>;
  /** I6 slice 4 (OQ-212): writes reservations (append-only) under the caller's account lock. */
  insertReservations?(rows: readonly CreditReservationRow[]): Promise<void>;
  /** I6 slice 4: the live (unreleased) reservations of a booking, oldest first. */
  liveReservationsOf?(bookingId: string): Promise<CreditReservationRow[]>;
  /** I6 slice 4: releases live reservations (one release row each, append-only), under the caller's account lock. */
  releaseReservations?(reservationIds: readonly string[], reason: ReservationRelease): Promise<void>;
  /**
   * I6 slice 5 fix F6 (OQ-274): the released reservations of a booking with the reason each was released for, oldest first (what
   * a release before the refund event gave back as ordinary credit).
   */
  releasedReservationsOf?(
    bookingId: string,
  ): Promise<(CreditReservationRow & { readonly reason: ReservationRelease })[]>;
  /** I6 slice 5 (OQ-210, migration 0102): the `booking_refund` lot of a booking invoice (one per invoice), or null. */
  bookingRefundLotOf?(invoiceId: string): Promise<string | null>;
  /** I6 slice 8 (BKG-12, migration 0109): the `deposit_release` lot of a booking invoice (one per invoice), or null. */
  depositReleaseLotOf?(invoiceId: string): Promise<string | null>;
  /** Fix F13 (R14): whether the booking ever had a reservation (live or released). */
  anyReservationOf?(bookingId: string): Promise<boolean>;
  /** OQ-74: one opening advance lot of the property, with whether it has been reversed; null when not in this property. */
  getLot(id: string): Promise<(CreditLotRow & { readonly reversed: boolean }) | null>;
  /** OQ-74 / OQ-62: writes the reversal of an unused opening lot (append-only) in the caller's transaction. */
  insertLotReversal(row: {
    readonly id: string;
    readonly accountId: string;
    readonly lotId: string;
    readonly amountMinor: bigint;
    readonly reason: string;
  }): Promise<void>;
  insertLot(row: {
    readonly id: string;
    readonly accountId: string;
    readonly creditOn: LocalDate;
    readonly originalMinor: bigint;
    /** I5 slice 2 (OQ-71): a payment's remainder is a `payment_overpayment` lot that names its payment. */
    /** I6 slice 5 (OQ-210): a booking refund is a `booking_refund` lot that names its booking invoice (`refType` invoice). */
    readonly origin: 'opening_advance' | 'payment_overpayment' | 'booking_refund' | 'deposit_release';
    readonly refType: 'opening_import' | 'payment' | 'invoice';
    readonly refId: string;
  }): Promise<void>;
  /** Writes an application or a reversal row (append-only) in the caller's transaction. */
  insertApplication(row: Omit<CreditApplicationRow, 'reversed' | 'createdAt'>, reason: string | null): Promise<void>;
  /** One application or reversal row of the property, with whether it has been reversed; null when not in this property. */
  getApplication(id: string): Promise<CreditApplicationRow | null>;
  /**
   * OQ-126: the live applications of these lots (positive rows no reversal names), oldest first, read under the account lock
   * (one query).
   */
  liveApplicationsOfLots(lotIds: readonly string[]): Promise<CreditApplicationRow[]>;
}

/**
 * I6 slice 4 (AMN-04, OQ-208, OQ-229, OQ-240; migration 0095): the charge snapshot of a paid booking as Bookings gave it with its
 * order or credit reservation, kept by Receivables so the booking invoice posts from it (never repriced), and the settlement
 * outcome: `awaiting` until Bookings decides, then `invoiced`, `released`, or `not_postable` (alerted, never retried).
 */
export interface BookingChargeRow {
  readonly bookingId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly lineDescription: string | null;
  readonly roundOffEnabled: boolean;
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly settlement: 'awaiting' | 'invoiced' | 'released' | 'not_postable';
  readonly settlementReason: string | null;
  readonly invoiceId: string | null;
}

export interface BookingChargeRepository {
  /** Writes the snapshot once per booking; a second write is ignored (the first stands). */
  insertIfAbsent(row: Omit<BookingChargeRow, 'settlement' | 'settlementReason' | 'invoiceId'>): Promise<void>;
  get(bookingId: string): Promise<BookingChargeRow | null>;
  /**
   * Fix F3 (OQ-262): a transaction-scoped lock on the booking (advisory), taken first by the closed-marker writer and by
   * reserveCredit, so a reservation never commits beside a closure that did not see it.
   */
  lockBooking(bookingId: string): Promise<void>;
  /** Fix F3 (OQ-262, migration 0098): the booking closed before confirmation (expired, cancelled, rejected); once, append-only. */
  close(bookingId: string, reason: 'expired' | 'cancelled' | 'rejected'): Promise<void>;
  isClosed(bookingId: string): Promise<boolean>;
  settle(
    bookingId: string,
    to: {
      readonly settlement: BookingChargeRow['settlement'];
      readonly reason: string | null;
      readonly invoiceId: string | null;
    },
  ): Promise<void>;
}

/** BIL-11 / OQ-74: the opening import record and the opening sets already in force. */
export interface OpeningImportRow {
  readonly id: string;
  readonly mode: 'dry_run' | 'commit';
  readonly fileHash: string;
  readonly businessDate: LocalDate;
  readonly rowCount: number;
  readonly loadedCount: number;
  readonly rejectedCount: number;
  readonly loadedTotalMinor: bigint;
  readonly results: readonly unknown[];
  readonly createdAt: Date;
}

export interface OpeningImportRepository {
  insert(row: OpeningImportRow, createdBy: string | null): Promise<void>;
  get(id: string): Promise<OpeningImportRow | null>;
  /**
   * OQ-74: the parties that already have an active opening set (an opening invoice not cancelled, or an opening advance
   * lot). A party with no account has none. Keys are `unit:<id>` or `member:<id>`.
   */
  activeSets(parties: readonly AccountParty[]): Promise<Set<string>>;
}

// ---------- I4 slice 4: catalogue (BIL-01 charge heads, BIL-02 fee plans, BIL-03 assignments) ----------

/** A charge head as stored. Money is not on a head; the tax rate is basis points (BIL-01). */
export interface ChargeHeadRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly name: string;
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly ledgerCode: string | null;
  readonly allocationPriority: number;
  readonly version: number;
  readonly deletedAt: Date | null;
}

export interface ChargeHeadRepository {
  page(request: PageRequest): Promise<Page<ChargeHeadRow>>;
  get(id: string): Promise<ChargeHeadRow | null>;
  /** I6 slice 1 (OQ-208, F7): the live heads of the property among the named ids, in one read (no N+1). */
  getMany(ids: readonly string[]): Promise<ChargeHeadRow[]>;
  /** The live heads of the property, in allocation order. */
  listLive(): Promise<ChargeHeadRow[]>;
  insert(row: ChargeHeadRow, createdBy: string | null): Promise<void>;
  update(row: ChargeHeadRow, expectedVersion: number): Promise<boolean>;
}

export interface FeePlanRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly name: string;
  readonly cycle: Cycle;
  readonly version: number;
  readonly deletedAt: Date | null;
}

/** A stored line: `sortOrder` is its position in the plan. A replaced line is soft-deleted (deletedAt), never removed. */
export interface FeePlanLineRow {
  readonly id: string;
  readonly feePlanId: string;
  readonly sortOrder: number;
  readonly chargeHeadId: string;
  readonly kind: PlanLineInput['kind'];
  readonly amountMinor: bigint | null;
  readonly ratePerUnitMinor: bigint | null;
  readonly rateUom: AreaUom | null;
  readonly unitTypeId: string | null;
  readonly deletedAt: Date | null;
}

export interface FeePlanRepository {
  /** I4 slice 5: every live plan of the property (the preview resolves against them in one read). */
  listLive(): Promise<FeePlanRow[]>;
  page(request: PageRequest, filter: { readonly cycle?: Cycle | undefined }): Promise<Page<FeePlanRow>>;
  get(id: string): Promise<FeePlanRow | null>;
  /** The live plan of the property with this name, ignoring case (names are unique among live plans). */
  findLiveByName(name: string): Promise<FeePlanRow | null>;
  /** Live lines of each plan, in sort order. */
  linesOf(planIds: readonly string[]): Promise<Map<string, FeePlanLineRow[]>>;
  insert(row: FeePlanRow, lines: readonly FeePlanLineRow[], createdBy: string | null): Promise<void>;
  /** Version-checked. When `lines` is given the live lines are soft-deleted and these inserted in the same write. */
  update(
    row: FeePlanRow,
    expectedVersion: number,
    lines: readonly FeePlanLineRow[] | null,
    updatedBy: string | null,
  ): Promise<boolean>;
}

export interface AssignmentRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly feePlanId: string;
  readonly targetType: AssignmentTarget;
  readonly targetId: string;
  readonly version: number;
  readonly deletedAt: Date | null;
}

export interface AssignmentRepository {
  page(
    request: PageRequest,
    filter: { readonly targetType?: AssignmentTarget | undefined; readonly feePlanId?: string | undefined },
  ): Promise<Page<AssignmentRow>>;
  get(id: string): Promise<AssignmentRow | null>;
  /** Every live assignment of the property (BR-BIL-02 resolution reads them in one query). */
  listLive(): Promise<AssignmentRow[]>;
  /** The live assignment of one target, if any (one live assignment per target, BIL-03). */
  findLiveByTarget(targetType: AssignmentTarget, targetId: string): Promise<AssignmentRow | null>;
  insert(row: AssignmentRow, createdBy: string | null): Promise<void>;
  /** Soft delete (BIL-03): sets deleted_at and bumps the version. */
  softDelete(id: string, updatedBy: string | null): Promise<boolean>;
}

// ---------- I4 slice 5: invoice runs (BIL-05 preview, batched post and resume, BIL-08 bulk ad-hoc) ----------
export type InvoiceRunKind = 'recurring' | 'ad_hoc';
export type InvoiceRunStateName = 'previewed' | 'awaiting_approval' | 'posting' | 'posted' | 'failed' | 'discarded';
export type RunItemStateName = 'ready' | 'posted' | 'skipped' | 'exception';

/** A run as stored: the snapshot hash, the issue and due dates once posting starts, and the counts of its items. */
/** A line of a bulk ad-hoc run as stored (BIL-08): the charge head, the amount in paise as a digit string, the description. */
export interface RunAdHocLine {
  readonly chargeHeadId: string;
  readonly amountMinor: string;
  readonly description: string | null;
}

export interface InvoiceRunRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly kind: InvoiceRunKind;
  readonly state: InvoiceRunStateName;
  readonly periodStart: LocalDate | null;
  readonly periodEnd: LocalDate | null;
  readonly cycle: Cycle | null;
  readonly issueDate: LocalDate | null;
  readonly dueDate: LocalDate | null;
  readonly batchSize: number;
  readonly snapshotHash: string;
  readonly itemCount: number;
  readonly readyCount: number;
  readonly postedCount: number;
  readonly skippedCount: number;
  readonly exceptionCount: number;
  /** The previewed total of the ready items; fixed at the preview (A1). */
  readonly totalMinor: bigint;
  /** A1: the sum of the posted invoices, recomputed from the items in the posting transaction. */
  readonly postedTotalMinor: bigint;
  readonly failureCode: string | null;
  /** BIL-08: the lines of a bulk ad-hoc run; empty for a recurring run. */
  readonly adHocLines: readonly RunAdHocLine[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly createdBy: string | null;
  readonly version: number;
}

/** One account subject of a run. The stored snapshot holds no personal data (0034). */
export interface InvoiceRunItemRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly runId: string;
  readonly position: number;
  readonly subjectKind: 'unit' | 'member';
  readonly subjectId: string;
  readonly accountId: string | null;
  readonly state: RunItemStateName;
  readonly code: string | null;
  readonly warnings: readonly string[];
  readonly feePlanId: string | null;
  readonly feePlanVersion: number | null;
  readonly snapshot: RunItemPayload | null;
  readonly itemHash: string;
  readonly totalMinor: bigint;
  readonly invoiceId: string | null;
  readonly version: number;
}

/** The content of a ready item: its lines with their head values and totals (never a name, never a line id). */
export interface RunItemPayload {
  /** A6: the primary occupant at the preview (a member id only); the poster bills this stored occupant, never a live read. */
  readonly occupantMemberId: string | null;
  /** A6: the parking spaces allotted at the preview (space unit ids), part of the hash. */
  readonly parkingSpaceIds: readonly string[];
  /** BIL-07 / BR-BIL-03: the unit code at the preview, copied onto the invoice at post. Not part of the content hash. */
  readonly unitLabel?: string | null;
  readonly lines: readonly {
    readonly chargeHeadId: string;
    readonly description: string;
    readonly hsnSac: string | null;
    readonly taxRateBp: string;
    readonly amountMinor: string;
    readonly taxMinor: string;
    readonly cgstMinor: string;
    readonly sgstMinor: string;
  }[];
  readonly headValues: readonly {
    readonly chargeHeadId: string;
    readonly taxRateBp: string;
    readonly hsnSac: string | null;
    readonly ledgerCode: string | null;
    readonly allocationPriority: number;
  }[];
  readonly roundOffMinor: string;
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly totalMinor: string;
  /** BIL-14: the move-in day the lines were pro-rated from (YYYY-MM-DD); absent when the item is not pro-rated. */
  readonly occupancyStart?: string;
}

export interface InvoiceRunFilter {
  readonly state?: InvoiceRunStateName;
  readonly kind?: InvoiceRunKind;
}

export interface InvoiceRunItemFilter {
  readonly state?: RunItemStateName;
  readonly code?: string;
}

export interface InvoiceRunRepository {
  /** Writes the run and its items in the caller's transaction (items in batches of one statement each). */
  insert(row: InvoiceRunRow, items: readonly InvoiceRunItemRow[]): Promise<void>;
  /** One run of the property; `forUpdate` takes the row lock (the run-level serialisation, OQ-66). */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<InvoiceRunRow | null>;
  /** The live (not discarded) recurring run of the property for a period, if any (BR-BIL-01). */
  liveRecurringFor(periodStart: LocalDate): Promise<InvoiceRunRow | null>;
  /**
   * I4 slice 6 (BIL-06): the latest recurring run of the period that is not discarded, posted ones included: a fire of the
   * scheduler on a period that already has a run creates nothing.
   */
  nonDiscardedRecurringFor(periodStart: LocalDate): Promise<InvoiceRunRow | null>;
  /**
   * I4 slice 6 (m2, BR-BIL-01): how many recurring runs of the period were discarded (by staff or by the scheduler's own
   * replan). The scheduler keys its next plan of the period by this count, so a stored answer of a discarded run is never
   * replayed in place of a new plan.
   */
  discardedRecurringCountFor(periodStart: LocalDate): Promise<number>;
  page(request: PageRequest, filter: InvoiceRunFilter): Promise<Page<InvoiceRunRow>>;
  /** Version-checked update (BIL-05 optimistic concurrency); false when the version moved. */
  update(row: InvoiceRunRow, expectedVersion: number): Promise<boolean>;
}

export interface InvoiceRunItemRepository {
  page(request: PageRequest, runId: string, filter: InvoiceRunItemFilter): Promise<Page<InvoiceRunItemRow>>;
  /** The first items of a run in position order, with the stored snapshot (the first page of an embedded list). */
  firstOf(runId: string, limit: number): Promise<InvoiceRunItemRow[]>;
  /** The next ready items after a position, in order: the batch the poster takes under the run lock. */
  readyAfter(runId: string, afterPosition: number, limit: number): Promise<InvoiceRunItemRow[]>;
  /**
   * Records the decision of items (ready to posted, skipped or exception, A3); the account and invoice are set with it.
   * A decided item is fixed by the database (0034); the caller has checked each move against the item machine (m7).
   */
  decide(
    items: readonly {
      readonly id: string;
      readonly state: 'posted' | 'skipped' | 'exception';
      readonly accountId: string | null;
      readonly invoiceId: string | null;
      readonly code: string | null;
    }[],
  ): Promise<void>;
  /** The counts of a run's items by state (one query). */
  countsOf(runId: string): Promise<Record<RunItemStateName, number>>;
  /** A1: the sum of the posted items' totals of a run, in paise (one query). */
  postedTotalOf(runId: string): Promise<bigint>;
}

/** I4 slice 6 (R-01): the stored facts a reconciliation compares; read in one transaction, never written. */
export interface ReconciliationReader {
  accounts(): Promise<{ readonly id: string; readonly balanceMinor: bigint; readonly advanceBalanceMinor: bigint }[]>;
  /** Every ledger row of the property, in account and sequence order. */
  ledgerRows(): Promise<
    { readonly accountId: string; readonly seq: number; readonly balanceDelta: bigint; readonly advanceDelta: bigint }[]
  >;
  /** Each invoice's amount paid and the net credit applied to it (BR-BIL-08). */
  invoices(): Promise<{ readonly id: string; readonly amountPaidMinor: bigint; readonly appliedMinor: bigint }[]>;
  /** Each number series with the numbers of its invoices (cancelled ones keep theirs) and its next number. */
  series(): Promise<
    {
      readonly id: string;
      readonly nextNumber: number;
      readonly startNumber: number;
      readonly numbers: number[];
    }[]
  >;
  /**
   * Architect m4 (F9, R-01): each payment with its effective (not provisional) allocations net of reversals, its overpayment
   * advance lots and its receipts, to check that allocations and advance add up to the amount and that exactly the posted
   * payments have one receipt.
   */
  payments(): Promise<
    {
      readonly id: string;
      readonly state: string;
      readonly posted: boolean;
      readonly amountMinor: bigint;
      readonly allocatedMinor: bigint;
      /** I5 slice 3: the overpayment lots net of their reversals (a bounced cheque's lot is reversed). */
      readonly advanceMinor: bigint;
      readonly receipts: number;
      /** I5 slice 3 (OQ-05): the mode and the cheque's credit-on-receipt snapshot decide whether its money is in effect. */
      readonly mode?: string;
      readonly creditOnReceipt?: boolean | null;
      /** Architect m4 (fix pass): the state of its receipt, if any, and its live provisional allocations net of reversals. */
      readonly receiptState?: string | null;
      readonly liveProvisionalMinor?: bigint;
    }[]
  >;
  /** Each run with the invoices it created, for the counter check (BIL-05). */
  runs(): Promise<
    {
      readonly id: string;
      readonly state: string;
      readonly postedCount: number;
      readonly postedTotalMinor: bigint;
      readonly invoiceCount: number;
      readonly invoiceTotalMinor: bigint;
    }[]
  >;
}

/** I4 slice 6 (R-01): one finding of a check. `kind` and `subjectKind` are the stable words of the migration 0035 lists. */
export interface ReconciliationFinding {
  readonly kind: string;
  readonly subjectKind: 'billable_account' | 'invoice' | 'number_series' | 'invoice_run' | 'payment';
  readonly subjectId: string;
  readonly expected: string;
  readonly actual: string;
}

export interface ReconciliationFindingRepository {
  /** Writes one finding of the property on the check date; returns its id, or null when the same finding of that day exists already. */
  insert(checkDate: LocalDate, finding: ReconciliationFinding): Promise<string | null>;
}

/**
 * BIL-07 / BIL-13 / API-07: the object store of the rendered documents. Keys are built by `storage-keys.ts` (UUIDs only). A
 * put under a key that already holds the same bytes is harmless, which is what a re-render relies on.
 */
export interface ReceivablesObjectStore {
  putObject(key: string, body: Uint8Array, contentType: 'application/pdf'): Promise<void>;
  /** A short-lived GET link to the object; the store refuses it after `lifetimeSeconds` (API-07). */
  presignGet(key: string, lifetimeSeconds: number): Promise<{ readonly url: string; readonly expiresAt: string }>;
  /**
   * I5 slice 6 (RCT-04): the stored bytes of one object (the template images a render embeds), or null when none is stored.
   * Optional: stores bound only where documents are signed for download need not read; a render without it prints no image.
   */
  getObject?(key: string, expected?: ImageFingerprint | null): Promise<Uint8Array | null>;
  /**
   * I5 slice 6 fix (m2): the SHA-256 and size of the stored bytes, or null when none is stored; recorded when a template names an
   * image, so a later render reads the image only as it was then (`getObject` answers null for other bytes under the key).
   */
  fingerprintOf?(key: string): Promise<ImageFingerprint | null>;
}

// ---------- I5 slice 2: offline payments, allocations, approvals and receipts (PAY-04, PAY-06, RCT-01, RCT-02) ----------

/** PAY-04: the offline modes slice 2 records (cheques arrive in slice 3). */
export type OfflineNonChequeMode = 'cash' | 'bank_transfer' | 'upi' | 'demand_draft';
/** PAY-04 / PAY-05 (I5 slice 3): every offline mode, the cheque included. */
export type OfflinePaymentMode = OfflineNonChequeMode | 'cheque';

/** One requested manual allocation (PAY-06, OQ-114: at invoice level). */
export interface ManualAllocation {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
}

/** One payment as stored (migration 0050). Its substance never changes once written (BR-MNY-03); only the state moves. */
export interface PaymentRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly accountId: string;
  /** The collecting entity in force when the payment was recorded. */
  readonly collectingEntityId: string;
  readonly channel: 'offline' | 'online';
  readonly mode: OfflineNonChequeMode | 'cheque' | 'online';
  readonly state: PaymentState;
  readonly amountMinor: bigint;
  /** The property-local date of the payment (BR-PAY-06). */
  readonly paymentDate: LocalDate;
  readonly reference: string | null;
  readonly bankName: string | null;
  /** The object key of an instrument photo from a signed upload (optional; not taken by the slice 2 API). */
  readonly instrumentUploadKey: string | null;
  /** The staff user who recorded it. */
  readonly recordedBy: string | null;
  /** Review m11: the approval limits in force when it was recorded (BR-PAY-07 cash limit, BR-PAY-06 days). */
  readonly cashLimitMinor: bigint | null;
  readonly backdateLimitDays: number | null;
  /** PAY-06: the manual allocation requested at record time, applied when the payment posts; null for automatic. */
  readonly manualAllocation: readonly ManualAllocation[] | null;
  /** I5 slice 3 (PAY-04, migration 0056): a cheque's number and date; none for other modes. */
  readonly chequeNumber?: string | null;
  readonly chequeDate?: LocalDate | null;
  /**
   * I5 slice 3 (BR-PAY-05, OQ-05): the property's "credit on receipt" setting when the cheque was received, fixed once set; it
   * decides when the cheque's money takes effect. Null for other modes and for a cheque still waiting for confirmation.
   */
  readonly creditOnReceipt?: boolean | null;
  /**
   * I5 slice 4 (PAY-01, PAY-03, BR-PAY-02, migration 0064): an online payment's gateway credential and order, the invoices the
   * order was created for, and the gateway payment id once the gateway reports one (unique per credential). None offline.
   */
  readonly gatewayCredentialId?: string | null;
  readonly gatewayOrderId?: string | null;
  readonly gatewayPaymentId?: string | null;
  readonly orderInvoiceIds?: readonly string[] | null;
  /**
   * I5 slice 4 fix (OQ-147, OQ-145, OQ-142, migration 0066): what an online payment is for (`invoices` in I5; `booking` arrives
   * in I6 with its booking reference), whether staff or the consumer opened the order, and, for a capture posted as its own
   * payment straight to advance, why (`amount_mismatch` or `second_capture`; flagged for review). Null offline.
   */
  readonly purpose?: 'invoices' | 'booking' | null;
  readonly bookingReference?: string | null;
  readonly openedBy?: 'staff' | 'consumer' | null;
  readonly captureReview?: 'amount_mismatch' | 'second_capture' | null;
  /**
   * I5 slice 9 (PAY-09, OQ-08, migration 0080): the convenience fee the payer bore on an online order, paise, and the method it was
   * computed for. The order amount at the gateway is `amountMinor` plus the fee; the fee is never allocated and never advance.
   * Zero (and no method) for every payment without a payer-borne fee.
   */
  readonly convenienceFeeMinor?: bigint;
  readonly convenienceFeeMethod?: ConvenienceFeeMethod | null;
  /**
   * I5 slice 9 fix (PAY-09, C1, migration 0088): the method the gateway reported for the capture (a code, never instrument data),
   * fixed once set; null before the capture or when the gateway names none. A capture by another method than the fee's is
   * shown for review as `method_mismatch` (the fee is never rewritten).
   */
  readonly capturedMethod?: string | null;
  readonly postedAt: Date | null;
  readonly createdAt: Date;
  readonly version: number;
}

/** OQ-114: one payment's share of one invoice and its line breakdown (append-only). */
export interface PaymentAllocationRow {
  readonly id: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly lines: readonly { readonly lineId: string; readonly amountMinor: bigint }[];
  /** OQ-05 (slice 3): a cheque's allocation before clearance. Always false in slice 2. */
  readonly provisional: boolean;
  /** Slice 3 and 5: a reversal row names the allocation it reverses (negative amount). */
  readonly reversesId: string | null;
  readonly createdAt: Date;
}

/** OQ-07: one approval a payment waits for, and its decision once given. */
export interface PaymentApprovalRow {
  readonly id: string;
  readonly paymentId: string;
  readonly kind: ApprovalKind;
  readonly decision: 'approved' | 'rejected' | null;
  readonly reason: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
}

/**
 * I5 slice 5 (PAY-07, OQ-07): a reversal request, stored as a `payment_approval` row of kind `reversal` (migration 0070). The
 * requester gives a reason; a property manager or a tenant administrator, never the requester, approves or rejects it (a
 * rejection carries its own reason). A decided request is fixed.
 */
export interface ReversalRequestRow {
  readonly id: string;
  readonly paymentId: string;
  /** The requester's reason, 1 to 500 characters. */
  readonly reason: string;
  readonly requestedBy: string;
  readonly requestedAt: Date;
  readonly decision: 'approved' | 'rejected' | null;
  /** The decider's reason; required on a rejection. */
  readonly decisionReason: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly version: number;
}

export interface PaymentFilter {
  readonly accountId?: string | undefined;
  readonly state?: PaymentState | undefined;
  /** I5 slice 3 (PAY-05): the cheque register filters by mode. */
  readonly mode?: PaymentRow['mode'] | undefined;
  /** I5 slice 8 fix (coordinator default Q5, PAY-07): only payments with a reversal request waiting for a decision. */
  readonly reversalRequest?: 'pending' | undefined;
}

/** I5 slice 3 (PAY-05, migration 0057): one step of a cheque's state history (append-only). */
export interface ChequeStatusChangeRow {
  readonly id: string;
  readonly paymentId: string;
  /** Null for the cheque's first state when it was recorded. */
  readonly fromState: PaymentState | null;
  readonly toState: PaymentState;
  /** The property-local day the step happened (received: the payment date; deposited, cleared, bounced: as given). */
  readonly statusDate: LocalDate;
  /** PAY-05: the bounce reason (staff only, never in the audit log). */
  readonly reason: string | null;
  /** OQ-103: on a bounce, what happened to the bounce charge. */
  /** OQ-127 / OQ-131 / OQ-133: the split skip labels, `charge_not_postable` and `waived` (fix pass). */
  readonly bounceChargeOutcome: BounceChargeOutcome | null;
  readonly bounceChargeInvoiceId: string | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

/** I5 slice 3 (PAY-05): an overpayment lot of one payment, with what it still holds and whether it was reversed. */
export interface PaymentLotRow {
  readonly lotId: string;
  readonly originalMinor: bigint;
  readonly remainingMinor: bigint;
  readonly reversed: boolean;
}

/** I5 slice 3 (OQ-119, migration 0058): an instrument photo key issued by the upload route, and whether a payment uses it. */
export interface InstrumentUploadRow {
  readonly id: string;
  readonly key: string;
  readonly contentType: string;
  readonly expiresAt: Date;
}

/** An open invoice of the payer with its lines, read under its row lock (ADR-0015: invoices ascending id). */
export interface OpenInvoice {
  readonly invoice: InvoiceRow;
  readonly lines: readonly InvoiceLineRow[];
}

export interface PaymentRepository {
  insert(row: PaymentRow): Promise<void>;
  /** One payment of the property; `forUpdate` takes its row lock. */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<PaymentRow | null>;
  /** R25 m1: the payments of the given ids in one read, no row lock (unknown ids are absent; any order). */
  getMany(ids: readonly string[]): Promise<PaymentRow[]>;
  /** Moves the state (and the posting instant) at `expectedVersion`; false when stale. */
  update(row: PaymentRow, expectedVersion: number): Promise<boolean>;
  /** API-08: one keyset page by id, newest first. */
  page(request: PageRequest, filter: PaymentFilter): Promise<Page<PaymentRow>>;
  /** BR-ACC-02: the posted payments of the accounts a consumer may see, newest first. */
  visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<PaymentRow>>;
  insertApprovals(rows: readonly PaymentApprovalRow[]): Promise<void>;
  approvalsOf(paymentIds: readonly string[]): Promise<Map<string, PaymentApprovalRow[]>>;
  /** OQ-07: records a decision on an undecided approval; false when it was already decided. */
  decideApproval(
    id: string,
    decision: { readonly decision: 'approved' | 'rejected'; readonly reason: string | null; readonly decidedAt: Date },
  ): Promise<boolean>;
  insertAllocations(rows: readonly PaymentAllocationRow[]): Promise<void>;
  allocationsOf(paymentIds: readonly string[]): Promise<Map<string, PaymentAllocationRow[]>>;
  /** BR-BIL-08 / OQ-114: whether any payment allocation (provisional included) names the invoice, net of reversals. */
  hasAllocations(invoiceId: string): Promise<boolean>;
  /**
   * BR-PAY-04: the posted and partially paid invoices of the account with their lines, FOR UPDATE in ascending id. I5 slice 8
   * (PAY-06): `lock: false` reads them without a lock, for the read-only allocation preview only.
   */
  openInvoicesOf(accountId: string, opts?: { readonly lock?: boolean }): Promise<OpenInvoice[]>;
  /**
   * OQ-125 (F11): the ids of the property's payments of this mode, in any state but `rejected`, whose reference compared
   * trimmed and case-insensitively equals `referenceKey` (already trimmed and lower-cased), oldest first.
   */
  duplicateReferences(mode: PaymentRow['mode'], referenceKey: string): Promise<string[]>;
  /**
   * OQ-130: the ids of the property's cheques in any state but `rejected` (bounced included) whose bank, trimmed with its
   * inner spaces collapsed and lower-cased, and cheque number, trimmed and lower-cased, equal these keys, oldest first.
   */
  duplicateCheques(bankKey: string, chequeNumberKey: string): Promise<string[]>;
  /**
   * I5 slice 3 (OQ-05, OQ-114): the live provisional allocations (net of their reversals) on each of these invoices, from
   * cheques not cleared yet; an invoice with none is absent.
   */
  provisionalOutstanding(invoiceIds: readonly string[]): Promise<Map<string, bigint>>;
  /** I5 slice 3 (PAY-05): the overpayment lots of one payment, read under its account lock. */
  overpaymentLotsOf(paymentId: string): Promise<PaymentLotRow[]>;
  /** I5 slice 3 (PAY-05): appends one step of a cheque's history. */
  insertStatusChange(row: ChequeStatusChangeRow): Promise<void>;
  /** I5 slice 3 (PAY-05): the history of each payment, oldest first (one query). */
  statusHistoryOf(paymentIds: readonly string[]): Promise<Map<string, ChequeStatusChangeRow[]>>;
  /** I5 slice 3 (OQ-119): records an issued instrument upload key of the property. */
  insertInstrumentUpload(row: InstrumentUploadRow): Promise<void>;
  /** I5 slice 3 (OQ-119): the issued upload of this key in the property, and whether a payment uses it; null when none. */
  instrumentUpload(key: string): Promise<{ readonly id: string; readonly used: boolean } | null>;
  /**
   * I5 slice 4 (PAY-03, OQ-107; fix m11): the order's own online payment for this credential and gateway order in the property
   * (never a capture posted as its own payment), or null (no lock).
   */
  byGatewayOrder(credentialId: string, gatewayOrderId: string): Promise<PaymentRow | null>;
  /** I6 slice 4 (OQ-247): the one live online order of a booking (not a capture posted for review), or null. */
  liveBookingOrder?(bookingId: string): Promise<PaymentRow | null>;
  /** Fix F13 (R14): whether the booking has an online booking order in any state (a review capture included). */
  anyBookingOrder?(bookingId: string): Promise<boolean>;
  /** I6 slice 6 (BKG-06, OQ-214, migration 0105): the one offline payment of a staff booking, or null. */
  offlineBookingPayment?(bookingId: string): Promise<PaymentRow | null>;
  /**
   * I6 slice 6 (BKG-06, API-08): per booking id, its offline payment, that payment's receipt and its live booking invoice, where
   * they exist (ids only). Bookings with none of them are absent.
   */
  bookingRefsOf?(
    bookingIds: readonly string[],
  ): Promise<
    ReadonlyMap<
      string,
      { readonly offlinePaymentId: string | null; readonly receiptId: string | null; readonly invoiceId: string | null }
    >
  >;
  /** I5 slice 4 fix (BR-PAY-02): the payment of the property that recorded this gateway payment of the credential, or null. */
  byGatewayPayment(credentialId: string, gatewayPaymentId: string): Promise<PaymentRow | null>;
  /** I5 slice 4 fix (OQ-141): the gateway payment ids already recorded on any payment of this credential's order. */
  gatewayPaymentIdsOfOrder(credentialId: string, gatewayOrderId: string): Promise<string[]>;
  /** I5 slice 5 (PAY-07): records a reversal request by the acting user (a `payment_approval` row of kind `reversal`). */
  insertReversalRequest(row: {
    readonly id: string;
    readonly paymentId: string;
    readonly reason: string;
  }): Promise<void>;
  /** I5 slice 5 (PAY-07): the reversal requests of each payment, oldest first (one query). */
  reversalRequestsOf(paymentIds: readonly string[]): Promise<Map<string, ReversalRequestRow[]>>;
  /**
   * I5 slice 5 (PAY-07, OQ-07): decides an undecided reversal request at `expectedVersion` as the acting user; false when it was
   * decided meanwhile or is stale.
   */
  decideReversalRequest(
    id: string,
    decision: { readonly decision: 'approved' | 'rejected'; readonly reason: string | null; readonly decidedAt: Date },
    expectedVersion: number,
  ): Promise<boolean>;
}

/** OQ-120 (F1): the sealed copy of a receipt's verification token and the version of the key that sealed it. */
export interface SealedReceiptToken {
  readonly sealed: Uint8Array;
  readonly keyVersion: number;
}

/** RCT-01 / RCT-02 / BR-PAY-08: one receipt per payment, numbered in the posting transaction (migration 0051). */
export interface ReceiptRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly numberSeriesId: string;
  readonly sequenceNo: number;
  /** Display only (ADR-0008): never a lookup key. */
  readonly number: string;
  readonly financialYear: number;
  readonly state: ReceiptState;
  readonly amountMinor: bigint;
  /** The property-local day the receipt was issued (BR-MNY-06). */
  readonly issueDate: LocalDate;
  readonly issuedAt: Date;
  /** ADR-0008: the keyed HMAC of the verification token; the raw token is never stored in clear. */
  readonly tokenHmac: Uint8Array;
  /** OQ-120: the version of the key that made the HMAC; verification uses this version. */
  readonly tokenHmacKeyVersion: number;
  /** OQ-123: the payment's own date, shown on the receipt (display only; the receipt is dated `issueDate`). */
  readonly paymentDate: LocalDate;
  /** I5 slice 5 (RCT-06): the state of the receipt's payment as read with it, so a cancelled receipt names its cause. */
  readonly paymentState?: PaymentState;
  /** I5 slice 6 (RCT-06): the instant the receipt was cancelled (the PDF prints the property-local day); null otherwise. */
  readonly cancelledAt?: Date | null;
  readonly createdAt: Date;
  readonly version: number;
}

export interface ReceiptFilter {
  readonly accountId?: string | undefined;
  readonly state?: ReceiptState | undefined;
  /**
   * I5 slice 7 (ADR-0008 A1, OQ-116, RCT-02): an exact match on the display number, inside the property, combined with the
   * other filters. A search, never a lookup key: the answer is the usual page of receipts identified by `id`. OQ-170 (ADR-0008
   * addendum C): the full number `PREFIX/YYYY/NNNNNN`, or `YYYY/NNNNNN` matched exactly against the part after the prefix.
   */
  readonly number?: string | undefined;
}

/**
 * I5 slice 7 (PAY-10, OQ-99; fix OQ-169, OQ-173): the facts of the payments that may figure in one property-local day's
 * collection summary, read in one statement under the transaction's RLS scope: payments with a receipt issued on the day or
 * cancelled on the day (the stored cancellation day), and payments that waited for confirmation and may still have been
 * waiting at the day's end (with the start of the wait and the rejection instant from the stored approval history). The domain
 * applies the rule; the reader may return more, never less.
 */
export interface CollectionsReader {
  dayFacts(date: LocalDate, timeZone: string): Promise<CollectionPaymentFact[]>;
  /**
   * I5 slice 9 (PAY-09, OQ-08): the convenience fees payers bore on the online payments captured that property-local day (count and
   * paise), shown as their own line. Optional: a reader without it shows no fee line.
   */
  dayConvenienceFees?(
    date: LocalDate,
    timeZone: string,
  ): Promise<{ readonly count: number; readonly amountMinor: bigint }>;
}

export interface ReceiptRepository {
  /** OQ-120: the sealed token copy is written once with the row and is never read back here (renderer port only). */
  insert(row: ReceiptRow, sealed: SealedReceiptToken): Promise<void>;
  get(id: string): Promise<ReceiptRow | null>;
  /** R25 m1: the receipts of the given ids in one read (unknown ids are absent; any order). */
  getMany(ids: readonly string[]): Promise<ReceiptRow[]>;
  /** The receipt of each payment that has one (BR-PAY-08: at most one). */
  ofPayments(paymentIds: readonly string[]): Promise<Map<string, ReceiptRow>>;
  page(request: PageRequest, filter: ReceiptFilter): Promise<Page<ReceiptRow>>;
  visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<ReceiptRow>>;
  /**
   * I5 slice 3 (OQ-06, RCT-06): moves the receipt along its machine at `expectedVersion` (the number is never touched);
   * `cancelledAt` is set exactly when it is cancelled. False when stale. I5 slice 7 fix (OQ-173): `cancelledOn` with it, the
   * posting gate's day of the cancellation (the business date of its ledger entry), from which the daily summary dates it.
   */
  setState(
    id: string,
    next: { readonly state: ReceiptState; readonly cancelledAt: Date | null; readonly cancelledOn: LocalDate | null },
    expectedVersion: number,
  ): Promise<boolean>;
}

// ---------- I5 slice 4: online payments (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-PAY-09, OQ-101, OQ-107, OQ-115) ----------

/** A gateway order as the gateway reports it (Razorpay `order`): amounts in paise. */
export interface GatewayOrder {
  readonly orderId: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  /** Razorpay: `created`, `attempted` or `paid`. */
  readonly status: string;
}

/** A gateway payment as the gateway reports it (Razorpay `payment`); only ids, the amount and the status, never instrument data. */
export interface GatewayPayment {
  readonly paymentId: string;
  readonly orderId: string | null;
  readonly amountMinor: bigint;
  readonly currency: string;
  /** Razorpay: `created`, `authorized`, `captured`, `refunded` or `failed`. */
  readonly status: string;
  /**
   * I5 slice 4 fix (OQ-146): our own order notes as the gateway echoes them (the payment id and property we wrote at order
   * creation), or null. Only UUIDs are read; nothing else of the notes.
   */
  readonly orderRef?: { readonly paymentId: string | null; readonly propertyId: string | null } | null;
  /** I5 slice 9 fix (C1): the method of the payment as the gateway reports it (`card`, `upi`, ...), or null. A code only. */
  readonly method?: string | null;
}

/**
 * I5 slice 4 fix (OQ-144, BR-PAY-09): what is stored of a verified event: ids, amounts (paise as JSON integers), currencies,
 * statuses, the method, the error code and reason, the fee and tax, the captured flag and our own order reference. Never a
 * payer's contact, email, VPA, card, bank account or name; the payload hash covers the whole body.
 */
export interface GatewayEventProjection {
  readonly event: string;
  readonly accountId: string | null;
  readonly createdAt: number | null;
  readonly payment: {
    readonly id: string;
    readonly orderId: string | null;
    readonly amount: number;
    readonly currency: string;
    readonly status: string;
    readonly method: string | null;
    readonly errorCode: string | null;
    readonly errorReason: string | null;
    readonly fee: number | null;
    readonly tax: number | null;
    readonly captured: boolean | null;
    readonly orderRef: { readonly paymentId: string | null; readonly propertyId: string | null } | null;
  } | null;
  readonly order: {
    readonly id: string;
    readonly amount: number;
    readonly currency: string;
    readonly status: string;
  } | null;
}

/** One webhook event as the adapter reads it: its type, the payment it carries (null when none) and the stored projection. */
export interface GatewayWebhookEvent {
  readonly eventType: string;
  readonly payment: GatewayPayment | null;
  /** The projection stored for review and for a later application (a valid signature only, OQ-144). */
  readonly body: GatewayEventProjection;
}

/**
 * PAY-03 / NFR-13: what the adapter read of a webhook body. `payloadHash` is the SHA-256 (hex) of the raw bytes (the dedupe key
 * of a verified event, m3); the projection only when the signature is valid. `event` is null for a valid signature over a body
 * that is not a Razorpay event.
 */
export type GatewayWebhookReading =
  | { readonly valid: false; readonly payloadHash: string }
  | { readonly valid: true; readonly payloadHash: string; readonly event: GatewayWebhookEvent | null };

/**
 * PAY-01 / PAY-03 / PAY-08 / BR-PAY-09: the payment gateway (Razorpay, hosted checkout). Each call takes the stored credential
 * with its sealed secrets; the adapter opens them inside the call and never returns, logs or keeps them. A call that cannot reach
 * the gateway, times out or is refused throws (the use case answers GATEWAY_UNAVAILABLE); `fetch*` answer null for an id the
 * gateway does not know. The webhook signature (HMAC-SHA256 of the raw body under the webhook secret) and the checkout signature
 * (HMAC-SHA256 of `order_id|payment_id` under the key secret) are checked here, never in the domain.
 */
export interface PaymentGateway {
  createOrder(
    credential: GatewayCredentialRow,
    input: {
      readonly amountMinor: bigint;
      readonly currency: 'INR';
      /** Our payment id (Razorpay's `receipt`, at most 40 characters). */
      readonly receipt: string;
      /** Ids only (CLAUDE.md section 10). */
      readonly notes: Readonly<Record<string, string>>;
      /**
       * I5 slice 9 fix (C1): the method hosted checkout is restricted to, when the payer bore a fee for it. Razorpay's restriction
       * is a checkout option (the order answer's `checkoutRestriction`), so the Razorpay adapter sends nothing for it; the fake
       * gateway's hosted checkout pays by it.
       */
      readonly method?: string;
    },
  ): Promise<GatewayOrder>;
  fetchPayment(credential: GatewayCredentialRow, gatewayPaymentId: string): Promise<GatewayPayment | null>;
  fetchOrder(credential: GatewayCredentialRow, gatewayOrderId: string): Promise<GatewayOrder | null>;
  /** I5 slice 4 fix (OQ-141): the payments the gateway holds for an order (attempts included), or null for an unknown order. */
  fetchOrderPayments(
    credential: GatewayCredentialRow,
    gatewayOrderId: string,
  ): Promise<readonly GatewayPayment[] | null>;
  readWebhook(
    credential: GatewayCredentialRow,
    rawBody: Uint8Array,
    signature: string | null,
  ): Promise<GatewayWebhookReading>;
  checkoutSignatureValid(
    credential: GatewayCredentialRow,
    gatewayOrderId: string,
    gatewayPaymentId: string,
    signature: string,
  ): Promise<boolean>;
}

/** NFR-13: the payment metrics and alerts. Names and ids only; never an amount of a person, a name, a token or a secret. */
export interface GatewayMonitor {
  count(metric: string, attrs: Readonly<Record<string, string>>): void;
  alert(name: string, attrs: Readonly<Record<string, string>>): void;
}

/** PAY-03 / OQ-107: what applying a gateway event did; the review outcomes are flagged and alerted. */
export type GatewayEventOutcome =
  | 'applied'
  | 'attempt_failed'
  | 'duplicate'
  | 'ignored'
  | 'unknown_order'
  | 'amount_mismatch'
  | 'second_capture'
  | 'currency_mismatch'
  | 'refused';

/**
 * One verified gateway event as stored (migrations 0065 and 0067): its projection (OQ-144), never the raw body. Since the fix
 * pass a delivery with a bad signature is not stored at all (m4); the 0065 shape for such rows stays in the schema.
 */
export interface GatewayEventRow {
  readonly id: string;
  readonly credentialId: string;
  /**
   * Razorpay's `X-Razorpay-Event-Id`, or (fix m3) a synthetic `sha256-…` id from the payload hash when a signed delivery has
   * none. Bad signatures are not stored at all (fix m4).
   */
  readonly gatewayEventId: string | null;
  readonly eventType: string | null;
  readonly signatureValid: boolean;
  readonly payloadHash: string;
  /** The parsed body of a verified event; never stored for a bad signature. */
  readonly payload: unknown;
  readonly receivedAt: Date;
  readonly processedAt: Date | null;
  readonly outcome: GatewayEventOutcome | null;
  readonly needsReview: boolean;
}

export interface GatewayEventRepository {
  /**
   * Stores a verified delivery. An event already stored for the credential (the same gateway event id, or the same payload hash,
   * fix m3) is not stored again: the stored row is answered with `inserted` false.
   */
  record(
    row: Omit<GatewayEventRow, 'processedAt' | 'outcome' | 'needsReview'>,
  ): Promise<{ readonly row: GatewayEventRow; readonly inserted: boolean }>;
  /** Fix m12: the stored event locked FOR UPDATE for its application (its processed time re-read under the lock), or null. */
  lockForApply(id: string): Promise<GatewayEventRow | null>;
  /** Marks a verified event processed with its outcome, once; false when it was processed already. */
  markProcessed(
    id: string,
    result: { readonly outcome: GatewayEventOutcome; readonly needsReview: boolean; readonly processedAt: Date },
  ): Promise<boolean>;
}
