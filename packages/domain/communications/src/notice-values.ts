import { isUuid } from '@propsquare/shared-kernel';
import { isCountValue, isDateValue, isInstantValue, isMoneyValue } from './formatting';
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
}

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
];

/** ADR-0008: the links a notice's ids give, on the web origin. */
export function noticeLinks(webBaseUrl: string, data: NoticeData): Record<string, string> {
  const base = webBaseUrl.replace(/\/+$/, '');
  const out: Record<string, string> = {};
  for (const [key, field, path] of LINKS) {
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
  ['limitCount', 'usage.limit', isCountValue],
  ['totalCount', 'usage.sent', isCountValue],
];

const isUsageMonthText = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

export function noticeMergeValues(data: NoticeData, facts: NoticeFacts): Record<string, MergeValue> {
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
  for (const [field, link] of Object.entries(noticeLinks(facts.webBaseUrl, data))) put(field, link);
  for (const [key, field, valid] of FROM_DATA) {
    const v = data[key];
    if (v !== null && v !== undefined && valid(v)) put(field, v);
  }
  if (isUsageMonthText(data.usageMonth)) put('usage.month', data.usageMonth as string);
  if (facts.payment) {
    put('payment.amount', facts.payment.amountMinor);
    put('payment.date', facts.payment.date);
  }
  if (facts.booking) {
    put('booking.amenity', facts.booking.amenityName);
    put('booking.start', facts.booking.startsAt);
    put('booking.end', facts.booking.endsAt);
  }
  return out;
}
