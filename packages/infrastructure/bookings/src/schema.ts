import {
  bigint,
  boolean,
  customType,
  date,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/** Drizzle mapping of the `bookings` schema. Migration 0022 is authoritative (CLAUDE.md section 6). */
export const bookingsSchema = pgSchema('bookings');

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** tstzrange: written and read through SQL (tstzrange(...) and lower()/upper()); never parsed in TypeScript. */
const tstzrange = customType<{ data: string; driverData: string }>({ dataType: () => 'tstzrange' });

export const amenity = bookingsSchema.table('amenity', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  name: text('name').notNull(),
  category: text('category').notNull(),
  description: text('description'),
  locationText: text('location_text'),
  capacity: integer('capacity').notNull(),
  rulesText: text('rules_text'),
  status: text('status').notNull(),
  mode: text('mode').notNull(),
  approvalMode: text('approval_mode').notNull(),
  slotMinutes: integer('slot_minutes').notNull(),
  bufferMinutes: integer('buffer_minutes').notNull(),
  structureNodeId: uuid('structure_node_id'),
  photos: jsonb('photos').$type<string[]>().notNull(),
  eligibility: jsonb('eligibility').$type<Record<string, unknown>>().notNull(),
  limits: jsonb('limits').$type<Record<string, unknown>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

export const amenitySchedule = bookingsSchema.table('amenity_schedule', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  weekday: smallint('weekday').notNull(),
  openMinute: smallint('open_minute').notNull(),
  closeMinute: smallint('close_minute').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
});

export const amenityBlackout = bookingsSchema.table('amenity_blackout', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  period: tstzrange('period').notNull(),
  reason: text('reason').notNull(),
  closure: boolean('closure').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const amenityPriceRule = bookingsSchema.table('amenity_price_rule', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  kind: text('kind').notNull(),
  basis: text('basis').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  depositMinor: bigint('deposit_minor', { mode: 'bigint' }).notNull(),
  weekdays: smallint('weekdays').array(),
  fromMinute: smallint('from_minute'),
  toMinute: smallint('to_minute'),
  currency: text('currency').notNull(),
  // I6 slice 1 (migration 0091, AMN-04 / OQ-208): the receivables charge head of the fee, standard row only (no FK).
  chargeHeadId: uuid('charge_head_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

export const cancellationPolicy = bookingsSchema.table('cancellation_policy', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  tiers: jsonb('tiers').$type<Array<{ hoursBefore: number; refundPercent: number }>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

/** Migration 0022 `bookings.booking` (BR-BKG-01 constraint lives in SQL). */
export const booking = bookingsSchema.table('booking', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  amenityId: uuid('amenity_id').notNull(),
  unitId: uuid('unit_id'),
  memberId: uuid('member_id').notNull(),
  accountId: uuid('account_id'),
  startsAt: ts('starts_at').notNull(),
  endsAt: ts('ends_at').notNull(),
  blockedDuring: tstzrange('blocked_during').notNull(),
  headCount: integer('head_count').notNull(),
  exclusive: boolean('exclusive').notNull(),
  status: text('status').notNull(),
  feeMinor: bigint('fee_minor', { mode: 'bigint' }).notNull(),
  taxMinor: bigint('tax_minor', { mode: 'bigint' }).notNull(),
  depositMinor: bigint('deposit_minor', { mode: 'bigint' }).notNull(),
  refundMinor: bigint('refund_minor', { mode: 'bigint' }).notNull(),
  currency: text('currency').notNull(),
  termsSnapshot: jsonb('terms_snapshot').$type<BookingTermsSnapshot>(),
  holdExpiresAt: ts('hold_expires_at'),
  createdByKind: text('created_by_kind').notNull(),
  decidedAt: ts('decided_at'),
  decidedBy: uuid('decided_by'),
  decisionReason: text('decision_reason'),
  cancelledAt: ts('cancelled_at'),
  cancelledBy: uuid('cancelled_by'),
  cancelInitiator: text('cancel_initiator'),
  cancelReason: text('cancel_reason'),
  checkedInAt: ts('checked_in_at'),
  completedAt: ts('completed_at'),
  noShowAt: ts('no_show_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
  // I6 slice 3 (migration 0092; BKG-04, OQ-229, OQ-235): the payment option and the charge snapshot, fixed when written.
  paymentOption: text('payment_option'),
  chargeHeadId: uuid('charge_head_id'),
  taxRateBp: integer('tax_rate_bp'),
  hsnSac: text('hsn_sac'),
  lineDescription: text('line_description'),
  roundOffEnabled: boolean('round_off_enabled'),
  collectingEntityId: uuid('collecting_entity_id'),
  roundOffMinor: bigint('round_off_minor', { mode: 'bigint' }).notNull().default(0n),
  totalMinor: bigint('total_minor', { mode: 'bigint' }),
  pricedOn: date('priced_on', { mode: 'string' }),
  defaulterOverrideReason: text('defaulter_override_reason'),
  paymentReversedAt: ts('payment_reversed_at'),
  // I6 slice 5 (migration 0101; BR-BKG-05, OQ-209): the refund split of a cancelled or rejected paid booking, written once.
  refundFeeMinor: bigint('refund_fee_minor', { mode: 'bigint' }),
  refundTaxMinor: bigint('refund_tax_minor', { mode: 'bigint' }),
  refundDepositMinor: bigint('refund_deposit_minor', { mode: 'bigint' }),
  // I6 slice 5 fix (migration 0103; OQ-268): the signed round-off a full-basis refund returned; NULL when none.
  refundRoundOffMinor: bigint('refund_round_off_minor', { mode: 'bigint' }),
});

/** What the booking keeps as text and amenity facts at creation (BR-BKG-08). Stored in `terms_snapshot`. */
export interface BookingTermsSnapshot {
  readonly termsHash: string;
  readonly canonicalTerms: string;
  readonly amenity: {
    readonly mode: 'exclusive' | 'shared';
    readonly slotMinutes: number;
    readonly bufferMinutes: number;
    readonly approvalMode: 'auto_confirm' | 'staff_approval';
  };
  /** BR-BKG-08: the cancellation tiers in force at creation (slice 4). */
  readonly cancellationTiers: ReadonlyArray<{ readonly hoursBefore: number; readonly refundPercent: number }>;
}

/** BKG-10: reminder rows (migration 0022). The worker sends them in slice 5. */
export const bookingReminder = bookingsSchema.table('booking_reminder', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  offsetHours: smallint('offset_hours').notNull(),
  dueAt: ts('due_at').notNull(),
  sentAt: ts('sent_at'),
  cancelledAt: ts('cancelled_at'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const propertySetting = bookingsSchema.table('property_setting', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  reminderOffsetsHours: smallint('reminder_offsets_hours').array().notNull(),
  graceMinutes: integer('grace_minutes').notNull(),
  holdMinutes: integer('hold_minutes').notNull(),
  /** OQ-300 (R35, migration 0112): days after a booking's end after which an undecided deposit is alerted; 1 to 365, default 30. */
  depositDecisionAlertDays: integer('deposit_decision_alert_days').notNull().default(30),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

/** ADR-0006 inbox: a consumer's `(consumer, event id)` is recorded in the same transaction as its effect (migration 0022). */
export const inboxEvent = bookingsSchema.table(
  'inbox_event',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    processedAt: ts('processed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);

/** I6 slice 4 (migration 0094, OQ-216): one decision per booking payment or credit reservation (append-only). */
export const bookingPayment = bookingsSchema.table('booking_payment', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  paymentId: uuid('payment_id'),
  reservationId: uuid('reservation_id'),
  accountId: uuid('account_id').notNull(),
  amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
  source: text('source').notNull(),
  outcome: text('outcome').notNull(),
  reason: text('reason'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  version: integer('version').notNull(),
});

/** I6 slice 8 (BKG-12, OQ-220, migration 0108): one deposit decision per paid booking; append-only. */
export const bookingDeposit = bookingsSchema.table('booking_deposit', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  accountId: uuid('account_id').notNull(),
  state: text('state').notNull(),
  heldMinor: bigint('held_minor', { mode: 'bigint' }).notNull(),
  releasedMinor: bigint('released_minor', { mode: 'bigint' }).notNull(),
  deductedMinor: bigint('deducted_minor', { mode: 'bigint' }).notNull(),
  reason: text('reason'),
  decidedBy: text('decided_by').notNull(),
  decidedByUser: uuid('decided_by_user'),
  decidedAt: ts('decided_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull(),
});

/** OQ-300 (R35, fix F2, migration 0112): a deposit undecided too long after its end was alerted, once (append-only). */
export const depositUndecidedAlert = bookingsSchema.table('deposit_undecided_alert', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id').notNull(),
  bookingId: uuid('booking_id').notNull(),
  alertedAt: ts('alerted_at').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  deletedAt: ts('deleted_at'),
  version: integer('version').notNull().default(1),
});
