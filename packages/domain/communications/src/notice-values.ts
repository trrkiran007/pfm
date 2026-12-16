import { isUuid } from '@propsquare/shared-kernel';
import { formatLocalDateDmy, isCountValue, isDateValue, isInstantValue, isMoneyValue } from './formatting';
import type { MergeValue } from './merge-fields';

/**
 * I7 slice 3 (COM-05, ADR-0008, ADR-0018): the merge values of a notice, resolved at dispatch (and for an in-app item on read)
 * from the request's template data (ids, dates, paise, codes; OQ-341) and the facts read at that moment through published
 * queries. Names, document numbers and amenity names are fetched, never stored. Links are built from ids on the web origin.
 * A fact that is absent stays absent: the renderer then refuses the template (MERGE_VALUE_MISSING), it never renders a blank.
 */
export type NoticeData = Readonly<Record<string, string | number | null>>;

export interface NoticeFacts {
  /** The web origin of deep links (`https://app.example.test`). */
  readonly webBaseUrl: string;
  readonly recipientName: string | null;
  readonly property: { readonly name: string; readonly terminology: Readonly<Record<string, string>> } | null;
  readonly tenantName: string | null;
  readonly unitCode: string | null;
  /**
   * R22 / OQ-369: the member number of the billed account's member when the account has no unit (a club membership). Optional:
   * absent where no account is named.
   */
  readonly memberNumber?: string | null;
  readonly invoice: {
    readonly number: string;
    readonly totalMinor: string;
    readonly balanceMinor: string;
    readonly dueDate: string;
  } | null;
  readonly receipt: { readonly number: string; readonly amountMinor: string; readonly date: string } | null;
  readonly payment: { readonly amountMinor: string; readonly date: string } | null;
  readonly booking: { readonly amenityName: string; readonly startsAt: string; readonly endsAt: string } | null;
  /**
   * I7 slice 5 (OQ-332): the name of the member a staff notice is about (`memberId` in the data) and of the payer
   * (`payerMemberId`), read through residency's published query at send time; never stored. Optional: absent where none is named.
   */
  readonly memberName?: string | null;
  readonly payerName?: string | null;
  /**
   * I7 slice 7 (COM-04): the title of the announcement a notice names (`announcementId` in the data), read from Communications'
   * own table at send time (or on read). Optional: absent where no announcement is named.
   */
  readonly announcementTitle?: string | null;
}

/** R47: what the author's notice says for each reason the system cancelled a scheduled announcement for (NFR-15 English). */
const ANNOUNCEMENT_CANCEL_REASON_TEXT: Readonly<Record<string, string>> = {
  plan_limit_reached: "the plan's monthly notification volume was used up when it was due",
  audience_empty: 'its audience had no members when it was due',
  too_late: 'it could not be sent within 24 hours of its scheduled time',
};

/** I7 slice 5 (OQ-332): a staff notice (`staff.*`) links to the staff pages; every other notice to the member's own (`/me`). */
export const isStaffNoticeKey = (templateKey: string | null | undefined): boolean =>
  typeof templateKey === 'string' && templateKey.startsWith('staff.');

/** ORG-05: the platform words used when the property has no label of its own. */
const TERM_DEFAULTS: Readonly<Record<string, string>> = {
  unit: 'Unit',
  member: 'Member',
  amenity: 'Amenity',
  maintenance: 'Maintenance',
};

/** The deep-link path of each id key (ADR-0008: ids only). */
const LINKS: ReadonlyArray<readonly [string, string, string]> = [
  ['invoiceId', 'invoice.link', 'me/invoices'],
  ['receiptId', 'receipt.link', 'me/receipts'],
  ['paymentId', 'payment.link', 'me/payments'],
  ['bookingId', 'booking.link', 'me/bookings'],
  // I7 slice 7 (COM-04, OQ-326): an announcement's email and WhatsApp carry this link, never the file. Appended.
  ['announcementId', 'announcement.link', 'me/announcements'],
];
/** I7 slice 5 (OQ-91, OQ-332): the staff pages of the same records, and of an invoice run (staff only). */
const STAFF_LINKS: ReadonlyArray<readonly [string, string, string]> = [
  ['invoiceId', 'invoice.link', 'staff/invoices'],
  ['receiptId', 'receipt.link', 'staff/receipts'],
  ['paymentId', 'payment.link', 'staff/payments'],
  ['bookingId', 'booking.link', 'staff/bookings'],
  ['runId', 'run.link', 'staff/invoice-runs'],
];

/** ADR-0008: the links a notice's ids give, on the web origin; a staff notice's to the staff pages (I7 slice 5). */
export function noticeLinks(
  webBaseUrl: string,
  data: NoticeData,
  audience: 'member' | 'staff' = 'member',
): Record<string, string> {
  const base = webBaseUrl.replace(/\/+$/, '');
  const out: Record<string, string> = {};
  for (const [key, field, path] of audience === 'staff' ? STAFF_LINKS : LINKS) {
    const id = data[key];
    if (isUuid(id)) out[field] = `${base}/${path}/${id as string}`;
  }
  return out;
}

/** Data key → merge field, with the shape the value must have (anything else is ignored). */
const FROM_DATA: ReadonlyArray<readonly [string, string, (v: unknown) => boolean]> = [
  ['totalMinor', 'invoice.total', isMoneyValue],
  ['dueDate', 'invoice.dueDate', isDateValue],
  ['amountMinor', 'payment.amount', isMoneyValue],
  ['advanceMinor', 'payment.amount', isMoneyValue],
  ['startsAt', 'booking.start', isInstantValue],
  ['endsAt', 'booking.end', isInstantValue],
  ['refundMinor', 'refund.amount', isMoneyValue],
  ['creditedMinor', 'refund.amount', isMoneyValue],
  ['heldMinor', 'deposit.held', isMoneyValue],
  ['creditedMinor', 'deposit.released', isMoneyValue],
  ['deductedMinor', 'deposit.deducted', isMoneyValue],
  // I7 slice 5 (OQ-296): what of the released deposit went against the booking invoice.
  ['appliedMinor', 'deposit.applied', isMoneyValue],
  ['limitCount', 'usage.limit', isCountValue],
  ['totalCount', 'usage.sent', isCountValue],
];

const isUsageMonthText = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/**
 * I7 slice 5 (OQ-91): the period of an invoice run as staff read it: the month's name when the run covers exactly one calendar
 * month, otherwise its dates (DD-MM-YYYY, NFR-15). Null without a valid start date.
 */
export function runPeriodLabel(start: string | null | undefined, end: string | null | undefined): string | null {
  if (!isDateValue(start)) return null;
  const s = start as string;
  if (!isDateValue(end)) return formatLocalDateDmy(s);
  const e = end as string;
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d === 1 && e === `${s.slice(0, 8)}${String(lastDay).padStart(2, '0')}`) return `${MONTHS[m - 1]} ${y}`;
  return `${formatLocalDateDmy(s)} to ${formatLocalDateDmy(e)}`;
}

/**
 * The merge values of a notice. `templateKey` (I7 slice 5) chooses the link audience: a staff notice links to the staff pages.
 */
export function noticeMergeValues(
  data: NoticeData,
  facts: NoticeFacts,
  templateKey?: string | null,
): Record<string, MergeValue> {
  const out: Record<string, MergeValue> = {};
  const put = (field: string, value: MergeValue | null | undefined) => {
    if (value !== null && value !== undefined && out[field] === undefined) out[field] = value;
  };
  // Facts first: a published read is the current truth; the request's data fills what the facts do not carry.
  put('recipient.name', facts.recipientName);
  if (facts.property) {
    put('property.name', facts.property.name);
    for (const [term, fallback] of Object.entries(TERM_DEFAULTS))
      put(`term.${term}`, facts.property.terminology[term] ?? fallback);
  } else for (const [term, fallback] of Object.entries(TERM_DEFAULTS)) put(`term.${term}`, fallback);
  put('tenant.name', facts.tenantName);
  put('unit.code', facts.unitCode);
  // R22 / OQ-369: the account label: the unit code, else the member number; neither → absent (refused, never blank).
  put('account.label', facts.unitCode ?? facts.memberNumber ?? null);
  if (facts.invoice) {
    put('invoice.number', facts.invoice.number);
    put('invoice.total', facts.invoice.totalMinor);
    put('invoice.balance', facts.invoice.balanceMinor);
    put('invoice.dueDate', facts.invoice.dueDate);
  }
  if (facts.receipt) {
    put('receipt.number', facts.receipt.number);
    put('receipt.amount', facts.receipt.amountMinor);
    put('receipt.date', facts.receipt.date);
  }
  // I7 slice 5 (OQ-332): the names a staff notice shows, read at send time.
  put('member.name', facts.memberName ?? null);
  put('payer.name', facts.payerName ?? null);
  // I7 slice 7 (COM-04): the announcement's title, read at send time (never stored in the request data).
  put('announcement.title', facts.announcementTitle ?? null);
  const audience = isStaffNoticeKey(templateKey) ? 'staff' : 'member';
  for (const [field, link] of Object.entries(noticeLinks(facts.webBaseUrl, data, audience))) put(field, link);
  for (const [key, field, valid] of FROM_DATA) {
    const v = data[key];
    if (v !== null && v !== undefined && valid(v)) put(field, v);
  }
  if (isUsageMonthText(data.usageMonth)) put('usage.month', data.usageMonth as string);
  // I7 slice 7 fix (R47): the reason code of an auto-cancelled announcement, as a sentence; an unknown code stays absent.
  const reason = typeof data.cancelReason === 'string' ? ANNOUNCEMENT_CANCEL_REASON_TEXT[data.cancelReason] : undefined;
  put('announcement.cancelReason', reason ?? null);
  // I7 slice 5 (OQ-91): an invoice run's period and invoice count.
  put('run.period', runPeriodLabel(data.periodStartDate as string | null, data.periodEndDate as string | null));
  // I7 slice 5 fix (R32 M3): an ad-hoc run has no period; it is labelled by its issue date so its notices still render.
  if (isDateValue(data.issueDate)) put('run.period', `ad hoc, ${formatLocalDateDmy(data.issueDate as string)}`);
  if (isCountValue(data.invoiceCount)) put('run.invoiceCount', data.invoiceCount as number);
  if (facts.payment) {
    put('payment.amount', facts.payment.amountMinor);
    put('payment.date', facts.payment.date);
  }
  // I7 slice 5: a payment's date from the data when its record was not read (facts first).
  if (isDateValue(data.paymentDate)) put('payment.date', data.paymentDate as string);
  if (facts.booking) {
    put('booking.amenity', facts.booking.amenityName);
    put('booking.start', facts.booking.startsAt);
    put('booking.end', facts.booking.endsAt);
  }
  return out;
}
