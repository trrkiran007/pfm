/**
 * COM-05 (I7.md "Templates and rendering"): the merge fields a template may name. Each field has a kind that says how its value
 * is checked and formatted. Values are facts resolved at render time (names through published display queries, never stored);
 * a link is built from ids (ADR-0008: never a document number). `secret` fields carry an OTP or an invitation link and exist
 * only on the keys sent through SecretMessageCommand (OQ-331).
 */
export const MergeFieldKinds = [
  'text',
  'label',
  'money',
  'date',
  'datetime',
  'link',
  'count',
  'code',
  'secret',
] as const;
export type MergeFieldKind = (typeof MergeFieldKinds)[number];

export const MERGE_FIELDS: Readonly<Record<string, MergeFieldKind>> = {
  // Common to every key.
  'recipient.name': 'text',
  'property.name': 'text',
  'term.unit': 'label',
  'term.member': 'label',
  'term.amenity': 'label',
  'term.maintenance': 'label',
  // Units, members and tenants.
  'unit.code': 'text',
  // R22 / OQ-369: the billed account: its unit code, or the member number of a member account (no unit).
  'account.label': 'text',
  'member.name': 'text',
  'payer.name': 'text',
  'tenant.name': 'text',
  // Invoices and receipts (numbers are display text only, ADR-0008 point 4; links carry ids).
  'invoice.number': 'text',
  'invoice.total': 'money',
  'invoice.balance': 'money',
  'invoice.dueDate': 'date',
  'invoice.link': 'link',
  'receipt.number': 'text',
  'receipt.amount': 'money',
  'receipt.date': 'date',
  'receipt.link': 'link',
  // Payments.
  'payment.amount': 'money',
  'payment.date': 'date',
  'payment.link': 'link',
  // Bookings and their money.
  'booking.amenity': 'text',
  'booking.start': 'datetime',
  'booking.end': 'datetime',
  'booking.link': 'link',
  'refund.amount': 'money',
  'deposit.held': 'money',
  'deposit.released': 'money',
  'deposit.deducted': 'money',
  // I7 slice 5 (OQ-296): how much of the released deposit went against the booking invoice.
  'deposit.applied': 'money',
  // Invoice runs (staff).
  'run.period': 'text',
  'run.invoiceCount': 'count',
  'run.link': 'link',
  // Announcements and metering.
  'announcement.title': 'text',
  'announcement.link': 'link',
  // I7 slice 7 fix (R47): why the system cancelled a scheduled announcement (a sentence chosen from the stored reason code).
  'announcement.cancelReason': 'text',
  'usage.month': 'text',
  'usage.sent': 'count',
  'usage.limit': 'count',
  // Secrets (OQ-331): passed to the provider in memory only.
  'invitation.link': 'secret',
  'invitation.role': 'code',
  'invitation.expiresAt': 'datetime',
  'otp.code': 'secret',
  'otp.expiresAt': 'datetime',
};

/** Allowed on every key: the recipient, the property and its terminology labels (ORG-05). */
export const COMMON_MERGE_FIELDS = [
  'recipient.name',
  'property.name',
  'term.unit',
  'term.member',
  'term.amenity',
  'term.maintenance',
] as const;

/** A merge-field name: dotted lower camel-case segments, at least two (`booking.start`). */
export const MERGE_FIELD_NAME_RE = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;

/** A raw value: digit-string paise (or a bigint) for money, `YYYY-MM-DD` for dates, ISO for instants, text otherwise. */
export type MergeValue = string | number | bigint;
export type MergeValues = Readonly<Record<string, MergeValue | null | undefined>>;

const SAMPLE_BASE = 'https://app.propsquare.test';
const SAMPLE_ID = (n: number) => `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/**
 * COM-05 preview data: synthetic only (example names, reserved .test links, made-up amounts). Never a real person, address or
 * number. Links follow the deep-link paths of each record (ids only).
 */
export const SAMPLE_MERGE_VALUES: Readonly<Record<string, MergeValue>> = {
  'recipient.name': 'Asha Example',
  'property.name': 'Sample Residency',
  'term.unit': 'Flat',
  'term.member': 'Resident',
  'term.amenity': 'Amenity',
  'term.maintenance': 'Maintenance',
  'unit.code': 'A-101',
  'account.label': 'A-101',
  'member.name': 'Ravi Sample',
  'payer.name': 'Ravi Sample',
  'tenant.name': 'Sample Estates',
  'invoice.number': 'SR/2026-27/000042',
  'invoice.total': '1250000',
  'invoice.balance': '450000',
  'invoice.dueDate': '2026-12-15',
  'invoice.link': `${SAMPLE_BASE}/me/invoices/${SAMPLE_ID(1)}`,
  'receipt.number': 'SR/RC/2026-27/000017',
  'receipt.amount': '800000',
  'receipt.date': '2026-12-05',
  'receipt.link': `${SAMPLE_BASE}/me/receipts/${SAMPLE_ID(2)}`,
  'payment.amount': '800000',
  'payment.date': '2026-12-05',
  'payment.link': `${SAMPLE_BASE}/me/payments/${SAMPLE_ID(3)}`,
  'booking.amenity': 'Party Hall',
  'booking.start': '2026-12-20T12:30:00.000Z',
  'booking.end': '2026-12-20T15:30:00.000Z',
  'booking.link': `${SAMPLE_BASE}/me/bookings/${SAMPLE_ID(4)}`,
  'refund.amount': '250000',
  'deposit.held': '500000',
  'deposit.released': '400000',
  'deposit.deducted': '100000',
  'deposit.applied': '150000',
  'run.period': 'December 2026',
  'run.invoiceCount': 120,
  'run.link': `${SAMPLE_BASE}/staff/invoice-runs/${SAMPLE_ID(5)}`,
  'announcement.title': 'Water supply maintenance on Sunday',
  'announcement.link': `${SAMPLE_BASE}/me/announcements/${SAMPLE_ID(6)}`,
  'announcement.cancelReason': "the plan's monthly notification volume was used up when it was due",
  'usage.month': 'December 2026',
  'usage.sent': 10000,
  'usage.limit': 10000,
  'invitation.link': `${SAMPLE_BASE}/invitations/sample-invitation-link`,
  'invitation.role': 'property_manager',
  'invitation.expiresAt': '2026-12-17T04:30:00.000Z',
  'otp.code': '000000',
  'otp.expiresAt': '2026-12-10T04:35:00.000Z',
};
