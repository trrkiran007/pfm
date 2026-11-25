/**
 * Query-string building for the staff screens. Pure: the typed client turns the object into the query string.
 * Document numbers are query filters only (ADR-0008): the `number` key is the one exact-match search.
 */
import type { paths } from '@propsquare/contracts/client';

/** The staff invoice list's query, as the generated client types it (no cast at the call site). */
export type InvoiceListQuery = NonNullable<
  paths['/api/v1/properties/{propertyId}/invoices']['get']['parameters']['query']
>;

export interface InvoiceFilterForm {
  number: string;
  status: string;
  isOverdue: string;
  source: string;
  accountId: string;
  issuedFrom: string;
  issuedTo: string;
  dueFrom: string;
  dueTo: string;
  sort: string;
}

export interface PageRequest {
  cursor?: string;
  limit?: number;
}

const STATUSES = ['draft', 'posted', 'partially_paid', 'paid', 'cancelled'] as const;
const SOURCES = ['ad_hoc', 'recurring', 'opening'] as const;
const SORTS = ['id', '-id', 'issueDate', '-issueDate', 'dueDate', '-dueDate'] as const;

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A YYYY-MM-DD calendar day (the day must exist; no timezone is applied). */
export function isIsoDay(value: string): boolean {
  const m = DAY_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function pick<T extends string>(value: string, allowed: readonly T[]): T | undefined {
  return (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/** Staff invoice list filters. Blank or unknown values are left out; the server answers anything it still refuses. */
export function invoiceListQuery(form: InvoiceFilterForm, page: PageRequest = {}): InvoiceListQuery {
  const query: InvoiceListQuery = {};
  const number = form.number.trim();
  if (number) query.number = number;
  const status = pick(form.status, STATUSES);
  if (status) query.status = status;
  if (form.isOverdue === 'true') query.isOverdue = 'true';
  else if (form.isOverdue === 'false') query.isOverdue = 'false';
  const source = pick(form.source, SOURCES);
  if (source) query.source = source;
  const accountId = form.accountId.trim();
  if (accountId) query.accountId = accountId;
  for (const key of ['issuedFrom', 'issuedTo', 'dueFrom', 'dueTo'] as const) {
    const value = form[key].trim();
    if (value && isIsoDay(value)) query[key] = value;
  }
  const sort = pick(form.sort, SORTS);
  if (sort) query.sort = sort;
  if (page.cursor) query.cursor = page.cursor;
  if (page.limit !== undefined) query.limit = page.limit;
  return query;
}

/** BIL-13: a statement range needs both ends as days, in order. The server applies the 366-day limit. */
export function statementQuery(from: string, to: string): { from: string; to: string } | null {
  if (!isIsoDay(from) || !isIsoDay(to) || from > to) return null;
  return { from, to };
}
