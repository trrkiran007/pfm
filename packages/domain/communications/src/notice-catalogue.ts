import type { ChannelKind } from './channels';
import { COMMON_MERGE_FIELDS, SAMPLE_MERGE_VALUES, type MergeValue } from './merge-fields';

/**
 * COM-02, COM-05, COM-08 (I7.md "Notice catalogue"): every template key, its notification type, the channels it is written for
 * and its merge fields. Preferences, COM-08 offering and quiet-hour classes work on the type. `booking_money` and
 * `staff_operational` are types of this catalogue; a property offers them once its template's notificationTypes carry them
 * (slice 2, OQ-340 R1), so until then their keys are not offered.
 */
export const NotificationTypes = [
  'invitation',
  'invoice_posted',
  'payment_received',
  'payment_failed',
  'dues_reminder',
  'booking_confirmed',
  'booking_reminder',
  'booking_cancelled',
  'booking_money',
  'approval_needed',
  'staff_operational',
  'announcement',
] as const;
export type NotificationType = (typeof NotificationTypes)[number];

export interface CatalogueEntry {
  readonly templateKey: string;
  /** Null for the OTP: not a notice type, never offered to a property (I7.md catalogue). */
  readonly notificationType: NotificationType | null;
  /** The channels a template is written for (MVP: in-app, email, WhatsApp). */
  readonly channels: readonly ChannelKind[];
  /** Key-specific merge fields; the common fields are added by `allowedMergeFields`. */
  readonly mergeFields: readonly string[];
  /**
   * OQ-331: the message carries a secret (an OTP, an invitation link) and is sent only through SecretMessageCommand: email only
   * in I7, platform text only, never offered to a property for editing.
   */
  readonly secret: boolean;
}

const ALL: readonly ChannelKind[] = ['in_app', 'email', 'whatsapp'];
const notice = (
  templateKey: string,
  notificationType: NotificationType,
  mergeFields: readonly string[],
): CatalogueEntry => ({
  templateKey,
  notificationType,
  channels: ALL,
  mergeFields,
  secret: false,
});

// R22 / OQ-369: the receivables notices name the account (unit code, or member number); {{unit.code}} stays allowed (m3: grows).
const INVOICE = ['unit.code', 'account.label', 'invoice.number', 'invoice.total', 'invoice.dueDate', 'invoice.link'];
const RECEIPT = ['unit.code', 'account.label', 'receipt.number', 'receipt.amount', 'receipt.date', 'receipt.link'];
const PAYMENT = ['unit.code', 'account.label', 'payment.amount', 'payment.date', 'payment.link'];
const BOOKING = ['unit.code', 'booking.amenity', 'booking.start', 'booking.end', 'booking.link'];
// I7 slice 5 (OQ-296): the released notice says how much went against the invoice (the allowlist only grows).
const DEPOSIT = [...BOOKING, 'deposit.held', 'deposit.released', 'deposit.deducted', 'deposit.applied'];
const RUN = ['run.period', 'run.invoiceCount', 'run.link'];

export const NOTICE_CATALOGUE: readonly CatalogueEntry[] = [
  {
    templateKey: 'identity.invitation',
    notificationType: 'invitation',
    channels: ['email'],
    mergeFields: ['tenant.name', 'invitation.link', 'invitation.role', 'invitation.expiresAt'],
    secret: true,
  },
  {
    templateKey: 'identity.otp',
    notificationType: null,
    channels: ['email'],
    mergeFields: ['otp.code', 'otp.expiresAt'],
    secret: true,
  },
  notice('receivables.invoice.issued', 'invoice_posted', INVOICE),
  notice('receivables.receipt.issued', 'payment_received', RECEIPT),
  notice('receivables.receipt.provisional', 'payment_received', RECEIPT),
  notice('receivables.receipt.cancelled', 'payment_received', RECEIPT),
  notice('receivables.receipt.duplicate', 'payment_received', RECEIPT),
  notice('receivables.payment.paid-meanwhile', 'payment_received', PAYMENT),
  notice('receivables.payment.failed', 'payment_failed', PAYMENT),
  notice('receivables.cheque.bounced', 'payment_failed', PAYMENT),
  notice('receivables.payment.reversed', 'payment_failed', PAYMENT),
  notice('receivables.dues.reminder', 'dues_reminder', [
    'unit.code',
    'account.label',
    'invoice.number',
    'invoice.balance',
    'invoice.dueDate',
    'invoice.link',
  ]),
  notice('booking.confirmed', 'booking_confirmed', BOOKING),
  notice('booking.approved', 'booking_confirmed', BOOKING),
  // Sent by the I3 notifier to the booking member; not in the plan's table (proposed as booking_confirmed, see the slice report).
  notice('booking.pending_approval', 'booking_confirmed', BOOKING),
  notice('booking.reminder', 'booking_reminder', BOOKING),
  notice('booking.cancelled', 'booking_cancelled', [...BOOKING, 'refund.amount']),
  notice('booking.cancelled.property', 'booking_cancelled', [...BOOKING, 'refund.amount']),
  notice('booking.rejected', 'booking_cancelled', BOOKING),
  notice('booking.rejected.not_decided_before_start', 'booking_cancelled', BOOKING),
  notice('booking.payment_unplaced', 'booking_money', [...BOOKING, 'payment.amount']),
  notice('booking.refund_credited', 'booking_money', [...BOOKING, 'refund.amount']),
  notice('booking.deposit_released', 'booking_money', DEPOSIT),
  notice('booking.deposit_forfeited', 'booking_money', DEPOSIT),
  // OQ-387 (R32): the staff approval text names the account ({{account.label}}; the allowlist only grows).
  notice('staff.booking.approval_needed', 'approval_needed', [...BOOKING, 'member.name', 'account.label']),
  notice('staff.invoice_run.awaiting_approval', 'approval_needed', RUN),
  notice('staff.invoice_run.posted', 'staff_operational', RUN),
  notice('staff.invoice_run.failed', 'staff_operational', RUN),
  notice('staff.payment.confirmation_needed', 'approval_needed', [...PAYMENT, 'payer.name']),
  notice('staff.payment.reversal_requested', 'approval_needed', [...PAYMENT, 'payer.name']),
  notice('staff.booking.payment_reversed', 'staff_operational', [...BOOKING, 'payment.amount']),
  notice('communications.announcement', 'announcement', ['announcement.title', 'announcement.link']),
  notice('communications.plan_limit_reached', 'staff_operational', [
    'tenant.name',
    'usage.month',
    'usage.sent',
    'usage.limit',
  ]),
  // I7 slice 7 fix (R47, OQ-434, OQ-435): the author's notice that the system cancelled a scheduled announcement. Appended. Written
  // for every channel like each non-secret key; the intake asks for in-app only (R47: in-app is enough).
  notice('communications.announcement.auto_cancelled', 'staff_operational', [
    'announcement.title',
    'announcement.cancelReason',
  ]),
];

const BY_KEY: ReadonlyMap<string, CatalogueEntry> = new Map(NOTICE_CATALOGUE.map((e) => [e.templateKey, e]));

export const catalogueEntry = (templateKey: string): CatalogueEntry | undefined => BY_KEY.get(templateKey);

/** Every merge field a key may name: the common fields and its own, in that order, without repeats. */
export function allowedMergeFields(entry: CatalogueEntry): readonly string[] {
  return [...new Set<string>([...COMMON_MERGE_FIELDS, ...entry.mergeFields])];
}

/**
 * COM-08: a key is offered to a property when its type is one of the property's notificationTypes (copied from its template,
 * read through tenancy's published query). A secret key is never offered (OQ-331).
 */
export function isOfferedTo(entry: CatalogueEntry, notificationTypes: readonly string[]): boolean {
  return !entry.secret && entry.notificationType !== null && notificationTypes.includes(entry.notificationType);
}

/** COM-05 preview: the synthetic sample value of every field the key may name. */
export function sampleValuesFor(entry: CatalogueEntry): Readonly<Record<string, MergeValue>> {
  const out: Record<string, MergeValue> = {};
  for (const f of allowedMergeFields(entry)) {
    const v = SAMPLE_MERGE_VALUES[f];
    if (v !== undefined) out[f] = v;
  }
  return out;
}
