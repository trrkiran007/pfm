/**
 * I5 slice 8 (PAY-05, RCT-02, API-08, ADR-0008 A1 and C, OQ-170): the staff payment and receipt list queries. Pure: the typed
 * client turns them into the query string. The receipt number is an exact search of the staff list only (never a path).
 */
import type { paths } from '@propsquare/contracts/client';

export type PaymentListQuery = NonNullable<
  paths['/api/v1/properties/{propertyId}/payments']['get']['parameters']['query']
>;
export type ReceiptListQuery = NonNullable<
  paths['/api/v1/properties/{propertyId}/receipts']['get']['parameters']['query']
>;

const STATES = [
  'initiated',
  'success',
  'failed',
  'pending_confirmation',
  'rejected',
  'reversed',
  'received',
  'deposited',
  'cleared',
  'bounced',
] as const;
const MODES = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online'] as const;
const RECEIPT_STATES = ['provisional', 'issued', 'cancelled'] as const;

function pick<T extends string>(value: string, allowed: readonly T[]): T | undefined {
  return (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

export interface PageRequest {
  cursor?: string;
  limit?: number;
}

export function paymentListQuery(form: { state: string; mode: string }, page: PageRequest = {}): PaymentListQuery {
  const q: PaymentListQuery = {};
  const state = pick(form.state, STATES);
  if (state) q.state = state;
  const mode = pick(form.mode, MODES);
  if (mode) q.mode = mode;
  if (page.cursor) q.cursor = page.cursor;
  if (page.limit !== undefined) q.limit = page.limit;
  return q;
}

export function receiptListQuery(form: { number: string; state: string }, page: PageRequest = {}): ReceiptListQuery {
  const q: ReceiptListQuery = {};
  const number = form.number.trim();
  if (number) q.number = number;
  const state = pick(form.state, RECEIPT_STATES);
  if (state) q.state = state;
  if (page.cursor) q.cursor = page.cursor;
  if (page.limit !== undefined) q.limit = page.limit;
  return q;
}

/** PAY-07 / OQ-07 (I5 slice 8 fix, Q5): the reversal queue: the server's waiting requests, one cursor page at a time. */
export function reversalQueueQuery(cursor?: string): PaymentListQuery {
  return { reversalRequest: 'pending', limit: 50, ...(cursor ? { cursor } : {}) };
}
