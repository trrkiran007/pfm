import type {
  AccessDenialLog,
  AuditRecorder,
  EventOutbox,
  IdempotencyLedger,
  NotificationRequestWriter,
  Page,
  PageRequest,
  RequestMeta,
} from '@propsquare/application-kernel';
import type {
  ActiveBooking,
  Amenity,
  BookingChargeSnapshot,
  AmenityStatus,
  Blackout,
  Booking,
  BookingSettings,
  BookingState,
  CancellationTier,
  DepositDecidedBy,
  DepositDecisionState,
  LimitUsage,
  OccupancyType,
  PriceTable,
  WeeklyWindow,
} from '@propsquare/domain-bookings';
import type { Actor, Clock, IdGenerator, LocalDate, Result, DomainError } from '@propsquare/shared-kernel';

/** Property facts from the tenancy published query (ADR-0005): existence and the timezone of booking times. */
export interface PropertyDirectory {
  /** `hasUnits`: a residential property with units (a booking then names its unit). */
  find(tenantId: string, propertyId: string): Promise<{ readonly timezone: string; readonly hasUnits: boolean } | null>;
}

/**
 * Published queries of residency (ADR-0005), declared structurally so this context never imports residency
 * internals. Composition binds them to residency's `bookingEligibility` and `memberIdForUser` (I3).
 */
export interface BookingMembers {
  bookingEligibility(input: {
    tenantId: string;
    propertyId: string;
    memberId: string;
    unitId: string | null;
    /** Property-local date (YYYY-MM-DD) on which the occupancy must be active. */
    onDate: string;
  }): Promise<{
    readonly memberId: string;
    readonly memberStatus: 'invited' | 'active' | 'suspended' | 'archived';
    readonly occupancy: { readonly type: OccupancyType; readonly isPrimary: boolean } | null;
  } | null>;
  memberIdForUser(input: { tenantId: string; propertyId: string; userId: string }): Promise<string | null>;
}

/**
 * I6 slice 1 (AMN-04, BKG-02, OQ-208): Receivables' published booking-charge query (ADR-0005), declared structurally so
 * this context never imports receivables. Composition binds it to `BookingChargeQuery` of receivables' public.ts. The
 * tax, round-off and total of a booking come only from there (one definition of BR-MNY-02); Bookings never computes tax.
 * Read-only and possibly stale; a charge the property cannot post is a typed refusal BOOKING_CHARGE_NOT_POSTABLE.
 */
export interface BookingChargeQuote {
  readonly chargeHeadId: string | null;
  /** The head's current rate at the read; the caller snapshots it (heads keep no rate history). */
  readonly taxRateBp: number;
  readonly collectingEntityId: string | null;
  readonly fee: {
    readonly amountMinor: bigint;
    readonly taxMinor: bigint;
    readonly cgstMinor: bigint;
    readonly sgstMinor: bigint;
    /** F4: the head's HSN/SAC and the line description, snapshotted with the booking (slice 2). */
    readonly hsnSac: string | null;
    readonly description: string;
  } | null;
  readonly depositMinor: bigint;
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffEnabled: boolean;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly currency: string;
}

export interface BookingCharges {
  price(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly chargeHeadId: string | null;
    readonly feeMinor: bigint;
    readonly depositMinor: bigint;
    /** Property-local day the charge is priced on. */
    readonly onDate: LocalDate;
  }): Promise<Result<BookingChargeQuote, DomainError>>;
  /** The ids (of those given) naming a live charge head of the tenant and property; one call for the batch. */
  usableChargeHeads(tenantId: string, propertyId: string, ids: readonly string[]): Promise<ReadonlySet<string>>;
}

/**
 * I6 slice 2 (BKG-02, OQ-213, BR-BIL-05): Receivables' published usable-credit query (ADR-0005), declared structurally so
 * this context never imports receivables. Composition binds it to `AdvanceCreditQuery` of receivables' public.ts. Read-only,
 * batched and possibly stale; called outside every bookings transaction. Answers follow the order of `parties`.
 * Fix F1 (owner R11, R12, OQ-94): Receivables decides visibility for the user named; a party that user may not see now
 * (not an active occupant, not their member account, a suspended member, billing disabled) is answered null.
 */
export interface BookingCreditParty {
  readonly kind: 'unit' | 'member';
  readonly id: string;
}

export interface BookingCredit {
  usable(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly userId: string;
    readonly parties: readonly BookingCreditParty[];
  }): Promise<
    readonly ({
      readonly party: BookingCreditParty;
      readonly accountId: string | null;
      readonly usableMinor: bigint;
    } | null)[]
  >;
}

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-20, OQ-219; ADR-0005): Receivables' published AccountStanding query, declared structurally so
 * this context never imports receivables. Composition binds it to `AccountStandingQuery.forParties` of receivables' public.ts.
 * Read-only, batched and possibly stale; called outside every bookings transaction, once per creation or quote. Answers follow
 * the order of `parties`; a party without an account owes nothing (`accountId` null). Fix F9: only what Bookings uses (the days
 * are counted by the domain of Bookings; no amount).
 */
export interface BookingStandingAnswer {
  readonly party: BookingCreditParty;
  readonly accountId: string | null;
  /** The due date of the account's oldest invoice `is_overdue` marks on `today`; null when nothing is overdue. */
  readonly oldestOverdueDueDate: LocalDate | null;
}

/**
 * I6 slice 7 (OQ-219): a time bound for a published query (implemented with timers by the composition root). `within` settles as
 * `work` does, or rejects with an error named `TimeoutError` once `ms` have passed (fix F2: the timeout is reported as such).
 */
export interface Deadline {
  within<T>(work: Promise<T>, ms: number): Promise<T>;
}

export interface BookingStanding {
  forParties(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly parties: readonly BookingCreditParty[];
    /** The property-local day of the injected clock (BR-BIL-06). */
    readonly today: LocalDate;
  }): Promise<readonly BookingStandingAnswer[]>;
}

/**
 * I6 slice 3 (BKG-04, PAY-01, OQ-147, OQ-218, OQ-235; ADR-0005, ADR-0006 step 2): Receivables' published booking checkout
 * command, declared structurally so this context never imports receivables. Composition binds it to `BookingCheckout` of
 * receivables' public.ts. It runs in Receivables' own transactions (never inside a bookings transaction), is idempotent per
 * booking and may refuse with a typed error (409 COLLECTING_ENTITY_CHANGED when the entity in force is not the snapshot's,
 * 422 GATEWAY_NOT_CONFIGURED, 503 GATEWAY_UNAVAILABLE, 429 RATE_LIMITED, 403 MODULE_DISABLED); the hold then expires.
 */
export interface BookingCheckoutOrder {
  readonly paymentId: string;
  readonly state: string;
  readonly amountMinor: bigint;
  /** Hosted checkout data only (BR-PAY-09): the public key id and the gateway order id. */
  readonly keyId: string;
  readonly orderId: string;
  /**
   * I6 slice 3 fix F6 (PAY-09, OQ-08, owner ruling R17): the payer-borne convenience fee of the order and the method it was
   * computed for (the checkout is restricted to it); 0 and null when no fee applies. The fee is gross, outside the booking
   * charge: the order amount at the gateway is `amountMinor` plus the fee.
   */
  readonly convenienceFeeMinor: bigint;
  readonly convenienceFeeMethod: CheckoutMethod | null;
}

/** PAY-09: the online methods hosted checkout offers, which a convenience fee can differ by (Receivables' list). */
export type CheckoutMethod = 'upi' | 'card' | 'netbanking' | 'wallet';

/**
 * I6 slice 3 fix F6 (PAY-09, OQ-246, owner ruling R17): what each online method would add to paying a booking total, as
 * Receivables computes it with the I5 mechanism. Null when no fee applies (`pay.convenience_fee` off, the launch default, or
 * every method absorbed by the property): the quote then shows nothing new.
 */
export interface BookingFeeQuote {
  /** True when some method passes its fee to the payer: the order must then name its method. */
  readonly methodRequired: boolean;
  readonly methods: readonly {
    readonly method: CheckoutMethod;
    readonly bearer: 'property' | 'payer';
    readonly convenienceFeeMinor: bigint;
    readonly orderAmountMinor: bigint;
  }[];
}

/**
 * I6 slice 4 (OQ-213): the credit Receivables reserved for a booking (`reserveCredit`): the decision's id, the account and the
 * amount (the snapshot total).
 */
export interface BookingCreditReservation {
  readonly reservationId: string;
  readonly accountId: string;
  readonly reservedMinor: bigint;
}

/** I6 slice 6 (BKG-06, OQ-214): the offline details staff take (the amount is the snapshot total, checked before the hold). */
export interface StaffOfflineDetails {
  readonly mode: 'cash' | 'bank_transfer' | 'upi' | 'demand_draft';
  /** YYYY-MM-DD: the property-local day the money was received. */
  readonly receivedOn: string;
  readonly reference: string | null;
  readonly bankName: string | null;
}

/** I6 slice 6 (BKG-06, API-08): the Receivables ids of a paid booking, where known (ids only, never numbers). */
export interface BookingPaymentRefs {
  readonly offlinePaymentId: string | null;
  readonly receiptId: string | null;
  readonly invoiceId: string | null;
}

export interface BookingCheckout {
  openOrder(
    input: {
      readonly tenantId: string;
      readonly propertyId: string;
      readonly timezone: string;
      readonly bookingId: string;
      /** OQ-20: the booking's account holder: its unit, or its member in a property without units. */
      readonly party: BookingCreditParty;
      /** The snapshot total and entity (OQ-229, OQ-235). */
      readonly amountMinor: bigint;
      readonly collectingEntityId: string;
      /** Fix F4 (owner ruling R15): who opens the order; Receivables authorises the account party on its own. */
      readonly openedBy: 'consumer';
      /** Fix F6 (R17): the method the payer chose, and the fee the quote showed for it (a different fee now is 409). */
      readonly method: CheckoutMethod | null;
      readonly expectedConvenienceFeeMinor: bigint | null;
      readonly actor: Actor;
      readonly meta: RequestMeta;
    },
    /** I6 slice 4 (OQ-229): the booking's charge snapshot, which Receivables keeps for the booking invoice. */
    extra?: { readonly charge: BookingChargeSnapshot },
  ): Promise<Result<BookingCheckoutOrder, DomainError>>;
  /**
   * I6 slice 4 (OQ-213, OQ-236, R11): reserves the account's usable credit for a held booking when it covers the snapshot total
   * (422 INSUFFICIENT_CREDIT otherwise), in Receivables' own transaction; idempotent per booking.
   */
  reserveCredit?(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly timezone: string;
    readonly bookingId: string;
    readonly party: BookingCreditParty;
    readonly amountMinor: bigint;
    readonly charge: BookingChargeSnapshot;
    readonly actor: Actor;
    readonly meta: RequestMeta;
  }): Promise<Result<BookingCreditReservation, DomainError>>;
  /**
   * I6 slice 4 (OQ-213), fix F3 (OQ-262): releases the account-credit reservation `reservationId` of a booking that this request
   * could not confirm, only while that reservation is live (never another); idempotent.
   */
  releaseCredit?(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
    readonly reservationId: string;
  }): Promise<number>;
  /**
   * Fix F13 (owner ruling R14, OQ-253): Receivables' published read: whether the booking has an online order (any state) or a
   * credit reservation (live or released). Read-only, may be stale.
   */
  paymentActivity?(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
  }): Promise<{ readonly order: boolean; readonly reservation: boolean }>;
  /**
   * I6 slice 6 (BKG-06, OQ-214): before any hold, whether the staff member's offline payment of `amountMinor` would post at once
   * (a cheque is 400 on mode; front desk records cash only: 403; a payment needing approval is 422
   * BOOKING_PAYMENT_NEEDS_APPROVAL). Read-only. Fix F9 (architect m5, m9): required; Receivables reads the property timezone
   * itself (no caller zone is taken).
   */
  offlinePlan(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly amountMinor: bigint;
    readonly offline: StaffOfflineDetails;
    readonly actor: Actor;
  }): Promise<Result<true, DomainError>>;
  /**
   * I6 slice 6 (BKG-06, OQ-214, OQ-259): records the offline payment of a staff booking's hold in Receivables' own transaction
   * (posted `success` with the booking as its reference, its receipt issued, its whole amount reserved for the booking, the
   * snapshot kept); idempotent per booking. 409 HOLD_EXPIRED for a booking closed meanwhile, 409 COLLECTING_ENTITY_CHANGED, 422
   * BOOKING_PAYMENT_NEEDS_APPROVAL when the settings changed since the plan.
   */
  recordOffline(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
    readonly party: BookingCreditParty;
    readonly amountMinor: bigint;
    readonly charge: BookingChargeSnapshot;
    readonly offline: StaffOfflineDetails;
    readonly actor: Actor;
    readonly meta: RequestMeta;
  }): Promise<
    Result<
      {
        readonly paymentId: string;
        readonly receiptId: string;
        readonly accountId: string;
        readonly amountMinor: bigint;
        /** OQ-125 (fix F11): other payments of the property with this non-cash mode and reference (a warning, ids only). */
        readonly duplicateReference?: readonly string[];
      },
      DomainError
    >
  >;
  /**
   * I6 slice 6 (BKG-06, OQ-215, OQ-259): keeps the add-to-invoice charge of a staff booking's hold (the booking invoice is posted
   * from it at confirmation) and answers the booking's account; no money moves. Idempotent per booking.
   */
  chargeToInvoice(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
    readonly party: BookingCreditParty;
    readonly charge: BookingChargeSnapshot;
    readonly actor: Actor;
    readonly meta: RequestMeta;
  }): Promise<Result<{ readonly accountId: string }, DomainError>>;
  /** I6 slice 6 (BKG-06, API-08): the offline payment, receipt and booking invoice ids of bookings, where known; read-only. */
  paymentRefs?(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingIds: readonly string[];
  }): Promise<ReadonlyMap<string, BookingPaymentRefs>>;
  /** Fix F3 (OQ-218): the payment state as Receivables holds it now (a replay reads it live); null when not found. */
  orderState(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly paymentId: string;
    readonly userId: string;
  }): Promise<string | null>;
  /** Fix F6 (R17): the convenience fee per online method on a booking total; null when none applies. */
  convenienceFees(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly amountMinor: bigint;
  }): Promise<BookingFeeQuote | null>;
}

/**
 * I6 slice 2 fix F6 (NFR-13 pattern): metrics and alerts of broken booking invariants. Names and ids only; never an
 * amount, a name or a token. Composition binds it to the logging monitor and the alert sink.
 */
export interface BookingsMonitor {
  count(metric: string, attrs: Readonly<Record<string, string>>): void;
  alert(name: string, attrs: Readonly<Record<string, string>>): void;
}

/** ORG-04 module state from tenancy. Checked after authorisation so denied attempts stay audited 404s. */
export interface ModuleReader {
  /** I6 slice 2 fix F2 (R12): `billing` decides whether a paid amenity can be quoted or booked. */
  isEnabled(tenantId: string, propertyId: string, module: 'amenities' | 'booking' | 'billing'): Promise<boolean>;
}

/** P1 feature flags from tenancy (Q-12). */
export interface FeatureFlagReader {
  isEnabled(tenantId: string, key: 'amn.structure_link' | 'bkg.attendance' | 'bkg.deposit_release'): Promise<boolean>;
}

/**
 * AMN-13: ancestry of property-registry structure nodes (root to node, inclusive), for the nodes of this
 * property only. Unknown or foreign nodes are omitted. Published query of property-registry (ADR-0005).
 */
export interface StructureDirectory {
  ancestry(tenantId: string, propertyId: string, nodeIds: readonly string[]): Promise<Record<string, string[]>>;
}

/** SHA-256 hex of a canonical text (node:crypto lives in the infrastructure layer, not in application code). */
export interface TermsDigest {
  sha256Hex(text: string): string;
}

export interface AmenityRepository {
  get(id: string, opts?: { forUpdate?: boolean }): Promise<Amenity | null>;
  /** R25 m1: the amenities of the given ids in one read, no row lock (unknown ids are absent; any order). */
  getMany(ids: readonly string[]): Promise<Amenity[]>;
  /**
   * Amenities of the property ordered by name, optionally by status and by a set of ids (m16: the amenities under a
   * structure node); keyset paginated. An empty `ids` list is an empty page.
   */
  list(
    filter: { statuses?: readonly AmenityStatus[]; ids?: readonly string[] },
    page: PageRequest,
  ): Promise<Page<Amenity>>;
  all(): Promise<Amenity[]>;
  insert(a: Amenity): Promise<void>;
  /** Optimistic: false when the stored version is not `expectedVersion`. */
  update(a: Amenity, expectedVersion: number): Promise<boolean>;
}

export interface ScheduleRepository {
  list(amenityId: string): Promise<WeeklyWindow[]>;
  replace(amenityId: string, windows: readonly WeeklyWindow[]): Promise<void>;
}

export interface BlackoutRepository {
  list(amenityId: string): Promise<Blackout[]>;
  get(id: string): Promise<(Blackout & { readonly amenityId: string }) | null>;
  insert(amenityId: string, b: Blackout): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface PriceRepository {
  /** Null when no rule has been stored: the amenity is free. */
  get(amenityId: string): Promise<PriceTable | null>;
  replace(amenityId: string, t: PriceTable): Promise<void>;
}

export interface PolicyRepository {
  get(amenityId: string): Promise<CancellationTier[] | null>;
  replace(amenityId: string, tiers: readonly CancellationTier[]): Promise<void>;
}

/** Filters for booking lists. Instants are half-open on `startsAt`; `endsAfter` and `endsOnOrBefore` split upcoming and past. */
export interface BookingListFilter {
  readonly amenityId?: string | undefined;
  readonly memberId?: string | undefined;
  readonly statuses?: readonly BookingState[] | undefined;
  readonly startsFrom?: Date | undefined;
  readonly startsBefore?: Date | undefined;
  readonly endsAfter?: Date | undefined;
  readonly endsOnOrBefore?: Date | undefined;
  readonly order?: 'asc' | 'desc' | undefined;
}

export interface BookingRepository {
  /** Bookings of the amenity that could block time in [from, to) (any status; the domain filters). */
  overlapping(amenityId: string, from: Date, to: Date): Promise<ActiveBooking[]>;
  /** Blocking bookings that start after `now` (approval and amenity mode changes). */
  countFutureBlocking(amenityId: string, now: Date): Promise<number>;
  /** Writes a new booking. A violated exclusion constraint surfaces as BOOKING_SLOT_TAKEN (BR-BKG-01). */
  insert(b: Booking): Promise<void>;
  /** One booking; `forUpdate` takes the row lock for a lifecycle write (slice 4: the race between two writers). */
  get(id: string, opts?: { forUpdate?: boolean }): Promise<Booking | null>;
  /** R25 m1: the bookings of the given ids in one read, no row lock (unknown ids are absent; any order). */
  getMany(ids: readonly string[]): Promise<Booking[]>;
  /**
   * Optimistic update of a lifecycle write: the stored version must be `expectedVersion` (false otherwise). Stamps the
   * timestamp of the transition that changed the row (decided, cancelled, checked-in, completed, no-show) with `at`.
   */
  update(b: Booking, expectedVersion: number, at: Date): Promise<boolean>;
  /**
   * Fix F13 (owner ruling R14, OQ-253): writes only the payment option and version of a held booking (optimistic: false when the
   * stored version is not `expectedVersion`); the database guard (migration 0100) allows exactly this change.
   */
  switchPaymentOption?(b: Booking, expectedVersion: number): Promise<boolean>;
  /**
   * AMN-09: the closure-cancellable bookings (held, pending approval, confirmed; a checked-in booking is not
   * cancelled by a closure, section 12) whose own time overlaps [from, to), locked FOR UPDATE in one statement so a
   * concurrent write waits for the closure to commit.
   */
  lockClosableOverlapping(amenityId: string, from: Date, to: Date): Promise<Booking[]>;
  /** BKG-10: marks the booking's unsent reminders as cancelled, so the worker sends none (slice 5 re-checks too). */
  voidReminders(bookingId: string, at: Date): Promise<void>;
  /** Keyset-paginated list (starts, then id). */
  list(filter: BookingListFilter, page: PageRequest): Promise<Page<Booking>>;
  /**
   * OQ-53: bookings of the amenity that still block their slot at `now` (held and not lapsed, pending approval,
   * confirmed, checked in) whose own period overlaps [from, to), half-open, buffers excluded (OQ-49). Keyset-paginated
   * by start then id. Reads only.
   */
  affectedByBlackout(
    input: { amenityId: string; from: Date; to: Date; now: Date },
    page: PageRequest,
  ): Promise<Page<Booking>>;
  /** BKG-04 step 2: expires held bookings of the amenity whose hold has lapsed at `now`. Returns them as expired, so
   * the caller records their audit and event (m5). */
  expireStaleHolds(amenityId: string, now: Date): Promise<Booking[]>;
  /** Transaction-scoped advisory locks, taken in the given (ascending) order to avoid deadlocks (BR-BKG-04). */
  lock(keys: readonly string[]): Promise<void>;
  /** BR-BKG-04 usage: active bookings (ending after `now`) of the unit and member, and member minutes per local week in the window. */
  limitUsage(input: {
    unitId: string | null;
    memberId: string;
    now: Date;
    zone: string;
    /** Bookings that could share a local week with the request; the caller passes a superset (one week either side). */
    window: { readonly from: Date; readonly to: Date };
  }): Promise<LimitUsage>;
  /** BKG-10: reminder rows of a confirmed booking (due instants computed by the caller). */
  addReminders(bookingId: string, reminders: readonly { offsetHours: number; dueAt: Date }[]): Promise<void>;
}

export interface SettingsRepository {
  /** The stored settings with their version, or null when the property has none yet. */
  get(): Promise<(BookingSettings & { readonly version: number }) | null>;
  /** Insert (expectedVersion 0) or update (expectedVersion = stored version); false when stale. */
  save(s: BookingSettings, expectedVersion: number): Promise<boolean>;
}

/**
 * I6 slice 4 (OQ-216, ADR-0006 step 4): one decision per arrival of money for a booking (migration 0094): an online payment (its
 * payment id, unique) or reserved account credit (its reservation, OQ-213). Redelivery and reordering change nothing: a payment
 * already recorded is never decided again.
 */
export interface BookingPaymentRow {
  readonly id: string;
  readonly bookingId: string;
  /** The receivables payment (online); null for account credit. */
  readonly paymentId: string | null;
  /** The receivables credit reservation (account credit); null for an online payment. */
  readonly reservationId: string | null;
  readonly accountId: string;
  readonly amountMinor: bigint;
  /** I6 slice 6 (BKG-06, migration 0104): a staff offline payment (its payment id) or an add-to-invoice charge (neither id). */
  readonly source: 'online' | 'account_credit' | 'offline' | 'add_to_invoice';
  readonly outcome: 'confirmed' | 'pending_approval' | 'unplaced';
  /** The unplaced outcome code (OQ-216), or `payment_reversed` for a reversal seen first; null when it confirmed. */
  readonly reason: string | null;
}

export interface BookingPaymentRepository {
  forPayment(paymentId: string): Promise<BookingPaymentRow | null>;
  ofBooking(bookingId: string): Promise<BookingPaymentRow[]>;
  insert(row: BookingPaymentRow): Promise<void>;
}

/** Everything one bookings transaction can touch (its own schema only). */
export interface BookingsTx {
  /** The context's idempotency ledger on this transaction (ADR-0007): claim and response commit with the effect. */
  readonly idempotency: IdempotencyLedger;
  readonly amenities: AmenityRepository;
  readonly schedules: ScheduleRepository;
  readonly blackouts: BlackoutRepository;
  readonly prices: PriceRepository;
  readonly policies: PolicyRepository;
  readonly bookings: BookingRepository;
  readonly settings: SettingsRepository;
  /** ADR-0006: the context's inbox, checked and recorded in the same transaction as a consumer's effect. */
  readonly inbox: BookingInbox;
  /** I6 slice 4 (OQ-216): the money decisions of bookings (one per payment). */
  readonly payments: BookingPaymentRepository;
  /** I6 slice 8 (BKG-12, migration 0108): the deposit decisions (absent where not wired; reads then show none). */
  readonly deposits?: BookingDepositRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
  /** I7 slice 3 (OQ-342): notice requests, written to this context's outbox in this transaction. */
  readonly notifications: NotificationRequestWriter;
}

/**
 * I6 slice 8 (BKG-12, OQ-220, migration 0108): the one decision about a paid booking's deposit, made by staff or by the system's
 * sweep. Append-only: a decision is never changed. `reason` is the deduction's reason (staff only, never in events or audit).
 */
export interface BookingDepositRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly bookingId: string;
  /** The account the booking's money came from (the credit goes back to it). */
  readonly accountId: string;
  readonly state: DepositDecisionState;
  readonly heldMinor: bigint;
  readonly releasedMinor: bigint;
  readonly deductedMinor: bigint;
  readonly reason: string | null;
  readonly decidedBy: DepositDecidedBy;
  readonly decidedAt: Date;
  /** The staff user who decided; null for the system. */
  readonly decidedByUserId: string | null;
}

export interface BookingDepositRepository {
  /** The decisions of these bookings (batched, API-08). */
  ofBookings(bookingIds: readonly string[]): Promise<BookingDepositRow[]>;
  /** Inserts the decision; a second decision for the booking is refused by the database (unique, 23505 -> CONFLICT). */
  insert(row: BookingDepositRow): Promise<void>;
}

/** I6 slice 8 fix F8 (arch m3): the sweep's position, the (end, id) of the last booking it claimed. */
export interface DepositSweepCursor {
  readonly endsAt: Date;
  readonly id: string;
}

/** OQ-300 (fix F2): an ended paid booking whose deposit is still undecided, with its property's stored N (days). */
export interface UndecidedDeposit {
  readonly bookingId: string;
  readonly propertyId: string;
  readonly endsAt: Date;
  readonly alertDays: number;
}

/** I6 slice 8 (OQ-220): tenant-wide access for the flag-off deposit sweep. */
export interface DepositSweepJobRepository {
  /**
   * Paid bookings (a deposit above 0 and a payment decision that placed them) in a releasable status whose end is at or before
   * `now` and whose deposit is undecided, locked FOR UPDATE SKIP LOCKED, at most `limit`, oldest end first (then id). With
   * `after`, only bookings past that (end, id) are claimed (F8: rows the sweep skipped never starve the ones behind them).
   */
  claimEnded(now: Date, limit: number, after?: DepositSweepCursor): Promise<Booking[]>;
  /**
   * OQ-300 (fix F2, flag on): ended paid bookings (as claimEnded) whose deposit is undecided and not yet alerted, past their
   * property's stored N days (`defaultDays` where the property stores none), oldest due first, at most `limit`.
   */
  undecidedPastDue(now: Date, defaultDays: number, limit: number): Promise<UndecidedDeposit[]>;
  /** OQ-300: records each deposit as alerted, once (unique); answers the booking ids marked by this call. */
  markUndecidedAlerted(rows: readonly UndecidedDeposit[], now: Date): Promise<string[]>;
}

/** ADR-0006 inbox of the bookings context: `(consumer, event id)` is recorded once. */
export interface BookingInbox {
  seen(consumer: string, eventId: string): Promise<boolean>;
  record(consumer: string, eventId: string, tenantId: string): Promise<void>;
}

/** BKG-10: a reminder that is due, with the state of its booking read under the same row locks. */
export interface DueReminder {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly bookingId: string;
  readonly offsetHours: number;
  readonly dueAt: Date;
  readonly bookingStatus: BookingState;
  readonly amenityId: string;
  readonly memberId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
}

/** Tenant-wide reminder access for the scheduled dispatcher (rows of every property of the tenant, RLS-scoped). */
export interface ReminderJobRepository {
  /**
   * Unsent, uncancelled reminders due at or before `now`, oldest first, at most `limit`. The rows and their bookings
   * are locked FOR UPDATE SKIP LOCKED, so a second replica skips what the first is dispatching (BKG-10, concurrency).
   */
  claimDue(now: Date, limit: number): Promise<DueReminder[]>;
  markSent(reminderId: string, at: Date): Promise<void>;
  void(reminderId: string, at: Date): Promise<void>;
}

/** Tenant-wide hold access for the stale-hold sweep (BKG-04). */
export interface HoldJobRepository {
  /** Held bookings whose hold lapsed at or before `now`, locked FOR UPDATE SKIP LOCKED, at most `limit`. */
  claimLapsed(now: Date, limit: number): Promise<Booking[]>;
  /** Optimistic: false when the stored version is not `expectedVersion`. The row's own property is used. */
  update(b: Booking, expectedVersion: number, at: Date): Promise<boolean>;
}

/**
 * I6 slice 5 (OQ-222): tenant-wide access for the pending-at-start sweep: paid bookings still pending approval whose start has
 * passed.
 */
export interface PendingStartJobRepository {
  /**
   * Paid bookings (with a charge snapshot) still `pending_approval` whose start is at or before `now`, locked FOR UPDATE SKIP
   * LOCKED, at most `limit`, oldest start first.
   */
  claimStarted(now: Date, limit: number): Promise<Booking[]>;
  /** Optimistic: false when the stored version is not `expectedVersion`. Writes the rejection and its refund fields. */
  update(b: Booking, expectedVersion: number, at: Date): Promise<boolean>;
}

/** What one scheduled job transaction can touch: its own schema only (CLAUDE.md section 5). */
export interface BookingJobTx {
  readonly reminders: ReminderJobRepository;
  readonly holds: HoldJobRepository;
  /** I6 slice 5 (OQ-222): the pending-at-start sweep (absent where the sweep is not wired). */
  readonly pendingStarts?: PendingStartJobRepository;
  /** I6 slice 5 (OQ-210): the payment decisions a refund-due event names its account from. */
  readonly payments?: Pick<BookingPaymentRepository, 'ofBooking'>;
  /** I6 slice 8 (OQ-220): the deposit decisions and the flag-off sweep (absent where the sweep is not wired). */
  readonly deposits?: BookingDepositRepository;
  readonly depositSweep?: DepositSweepJobRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

/** One transaction per tenant and job run, inside that tenant's RLS context (ADR-0004, ADR-0006). */
export interface BookingJobsUnitOfWork {
  run<T>(tenantId: string, fn: (tx: BookingJobTx) => Promise<T>): Promise<T>;
}

export interface BookingsScope {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly userId?: string | null;
}

/** A completed idempotent response as stored by the ledger (ADR-0007). */
export interface StoredIdempotency {
  readonly requestHash: string;
  /** Null while the first request is still in progress. */
  readonly statusCode: number | null;
  readonly response: unknown;
}

export interface BookingsUnitOfWork {
  run<T>(scope: BookingsScope, fn: (tx: BookingsTx) => Promise<T>): Promise<T>;
  /**
   * Read-only lookup of a key's stored claim, before any cross-context read (so a replay never waits on a pool
   * connection held by a booking transaction). Null when the key is unused or its claim has expired.
   */
  storedIdempotency(
    scope: { tenantId: string; propertyId: string },
    actorId: string,
    key: string,
  ): Promise<StoredIdempotency | null>;
}

/**
 * AMN-01 photo storage (API-07): signed upload and download links, plus a HEAD of the stored object so a confirm
 * checks what the browser really stored. Declared here so this context never imports tenancy or infrastructure.
 */
export interface AmenityPhotoStorage {
  presignUpload(input: { key: string; contentType: string; maxBytes: number; expiresInSeconds: number }): Promise<{
    url: string;
    fields: Record<string, string>;
    expiresAt: string;
  }>;
  /** The stored object's content type and size, or null when no object exists under the key. */
  inspectObject(key: string): Promise<{ readonly contentType: string; readonly sizeBytes: number } | null>;
  presignDownload(key: string, expiresInSeconds: number): Promise<string>;
}

export interface BookingsDeps {
  readonly uow: BookingsUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyDirectory;
  readonly modules: ModuleReader;
  readonly flags: FeatureFlagReader;
  readonly structure: StructureDirectory;
  readonly digest: TermsDigest;
  readonly members: BookingMembers;
  /** I6 slice 1 (OQ-208): Receivables' published booking-charge query. */
  readonly charges: BookingCharges;
  /** I6 slice 2 (OQ-213): Receivables' published usable-credit query (the consumer quote). */
  readonly credit: BookingCredit;
  /** I6 slice 7 (BR-BKG-06, OQ-219): Receivables' published AccountStanding query (the defaulter block). */
  readonly standing: BookingStanding;
  /**
   * I6 slice 7 (OQ-219), fix F2/F3: how long creation and the quote wait for the standing before treating it as unavailable (fail
   * closed for consumers). Required: the composition root reads it from the validated platform configuration
   * (BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS, default 2000).
   */
  readonly standingTimeoutMs: number;
  /**
   * I6 slice 7 (OQ-219), fix F2: bounds a cross-context read in time: `within` settles as `work` does, or rejects with a
   * TimeoutError once `ms` have passed. Required and bound by the composition root (the application has no timers).
   */
  readonly deadline: Deadline;
  /** I6 slice 3 (OQ-147): Receivables' published booking checkout command (absent where no order is opened). */
  readonly checkout?: BookingCheckout | undefined;
  /** I6 slice 2 fix F6: invariant metrics and alerts (absent in tests that do not observe them). */
  readonly monitor?: BookingsMonitor | undefined;
  /** AMN-01: amenity photo storage (object keys are UUID paths, never names or numbers). */
  readonly photos: AmenityPhotoStorage;
}

export type R<T> = Promise<Result<T, DomainError>>;
