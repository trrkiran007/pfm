import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import {
  BookingCancelledProducerPayloadSchema,
  BookingRefundDuePayloadSchema,
  BOOKINGS_EVENT_SCHEMAS,
  BOOKING_REFUND_DUE_V1,
} from '../events/bookings';
import { parseEventPayloadLeniently } from '../events/receivables';
import { BookingRefundCreditedPayloadSchema } from '../events/receivables-bookings';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 5 fix pass, contracts (BR-BKG-05, OQ-268 / R21, OQ-269, OQ-271 / R23, OQ-210, OQ-212, ADR-0006, OQ-128, BR-MNY-04).
 * F4: a full-basis refund's signed round-off travels as `roundOffMinor` on refund-due.v1 and `refundRoundOffMinor` on
 * cancelled.v1 (optional, additive; the parts and it sum to the refund) and as `roundOff` on the booking's `refundSplit` and the
 * cancellation preview. F5 / F7: refund-due.v1 gains the optional `previousStatus` and its `accountId` becomes optional
 * (Receivables places the refund from the invoice or the reservation). F10 (OQ-269): the credited and refund-due descriptions
 * state the cap as built. F9 (R23): `StatementLine.entryType` includes `booking_refund`, and every ledger entry type the
 * database accepts (the last ledger_entry_entry_type_check in the migrations) is documented. Synthetic values only.
 */
const ID = '0195f3a0-0000-7000-8000-000000001701';
const OTHER = '0195f3a0-0000-7000-8000-000000001702';
const THIRD = '0195f3a0-0000-7000-8000-000000001703';
const doc = generateOpenApiDocument('0.0.0-test');
type Schema = { properties?: Record<string, { enum?: string[]; description?: string }>; required?: string[] };
const schemas = (doc.components as unknown as { schemas: Record<string, Schema> }).schemas;
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id);

const refundDue = {
  bookingId: ID,
  amenityId: OTHER,
  memberId: THIRD,
  unitId: null,
  accountId: OTHER,
  status: 'cancelled',
  previousStatus: 'confirmed',
  initiator: 'property',
  feeMinor: '150060',
  taxMinor: '27011',
  depositMinor: '500000',
  roundOffMinor: '29',
  refundMinor: '677100',
};

describe('OQ-268 (F4) refund-due.v1 and cancelled.v1 carry the round-off of a full-basis refund', () => {
  it('OQ-268: refund-due takes a signed roundOffMinor and the parts with it sum to the refund', () => {
    expect(BookingRefundDuePayloadSchema.parse(refundDue)).toEqual(refundDue);
    expect(
      BookingRefundDuePayloadSchema.safeParse({ ...refundDue, roundOffMinor: '-35', refundMinor: '677036' }).success,
    ).toBe(true);
    expect(BookingRefundDuePayloadSchema.safeParse({ ...refundDue, refundMinor: '677071' }).success).toBe(false);
    expect(BookingRefundDuePayloadSchema.safeParse({ ...refundDue, roundOffMinor: '-0' }).success).toBe(false);
    expect(BookingRefundDuePayloadSchema.safeParse({ ...refundDue, roundOffMinor: 29 }).success).toBe(false);
  });

  it('OQ-268: cancelled.v1 takes refundRoundOffMinor with the split (never alone) and the split with it sums to the refund', () => {
    const cancelled = {
      bookingId: ID,
      amenityId: OTHER,
      memberId: THIRD,
      unitId: null,
      startsAt: '2026-12-20T04:30:00.000Z',
      endsAt: '2026-12-20T05:30:00.000Z',
      headCount: 1,
      createdByKind: 'consumer',
      status: 'cancelled',
      cancelInitiator: 'property',
      refundMinor: '677100',
      refundFeeMinor: '150060',
      refundTaxMinor: '27011',
      refundDepositMinor: '500000',
      refundRoundOffMinor: '29',
      previousStatus: 'confirmed',
    };
    const base = BookingCancelledProducerPayloadSchema.safeParse(cancelled);
    expect(base.success, JSON.stringify(!base.success && base.error.issues)).toBe(true);
    expect(BookingCancelledProducerPayloadSchema.safeParse({ ...cancelled, refundMinor: '677071' }).success).toBe(
      false,
    );
    const { refundFeeMinor: _f, refundTaxMinor: _t, refundDepositMinor: _d, ...alone } = cancelled;
    expect(BookingCancelledProducerPayloadSchema.safeParse({ ...alone, refundMinor: '29' }).success).toBe(false);
  });
});

describe('ADR-0006 (F5, F7) refund-due names the status it left; the account is optional', () => {
  it('OQ-212: previousStatus is a status a cancellation or rejection leaves (held, pending_approval, confirmed)', () => {
    for (const previousStatus of ['held', 'pending_approval', 'confirmed'])
      expect(BookingRefundDuePayloadSchema.safeParse({ ...refundDue, previousStatus }).success, previousStatus).toBe(
        true,
      );
    for (const previousStatus of ['cancelled', 'rejected', 'expired', 'other'])
      expect(BookingRefundDuePayloadSchema.safeParse({ ...refundDue, previousStatus }).success, previousStatus).toBe(
        false,
      );
  });

  it('OQ-210 (F7): a refund-due without an account (and without previousStatus, as slice 5 wrote it) still parses, strictly and leniently', () => {
    const { accountId: _a, previousStatus: _p, roundOffMinor: _r, ...bare } = refundDue;
    const old = { ...bare, refundMinor: '677071' };
    expect(BookingRefundDuePayloadSchema.safeParse(old).success).toBe(true);
    const lenient = parseEventPayloadLeniently(BOOKINGS_EVENT_SCHEMAS[BOOKING_REFUND_DUE_V1]!, {
      ...old,
      laterField: 1,
    });
    expect(lenient.success).toBe(true);
  });
});

describe('OQ-269 (F10) the cap as built, in the event descriptions', () => {
  it('OQ-269: credited.v1 states credited <= min(requested, invoice total), credited - applied <= what the invoice received, the open balance first', () => {
    const text = BookingRefundCreditedPayloadSchema.description ?? '';
    expect(text).toContain('min(requestedMinor, the booking invoice total)');
    expect(text).toContain('creditedMinor - appliedMinor');
    expect(text).toContain('open balance');
    expect(text).toContain('invoiceId is null');
  });

  it('OQ-269: refund-due states that Receivables applies the open balance first and frees only what the invoice received', () => {
    const text = BookingRefundDuePayloadSchema.description ?? '';
    expect(text).toContain('open balance');
    expect(text).toContain('roundOffMinor');
    expect(text).toContain('previousStatus');
  });
});

describe('OQ-268 (F4) the booking refundSplit and the cancellation preview state the round-off', () => {
  it('OQ-268: refundSplit has fee, tax, deposit and the signed roundOff; the cancel example shows it', () => {
    const cancelled = route('cancelBooking')!.examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse(cancelled).refundSplit).toEqual({
      fee: '50000',
      tax: '9000',
      deposit: '100000',
      roundOff: '0',
    });
    expect(schemas.BookingRefundSplit!.required).toEqual(expect.arrayContaining(['fee', 'tax', 'deposit', 'roundOff']));
    expect(
      B.BookingSchema.safeParse({ ...cancelled, refundSplit: { fee: '1', tax: '0', deposit: '0', roundOff: '-35' } })
        .success,
    ).toBe(true);
  });

  it('OQ-268: the preview has the signed roundOff; total is fee + tax + deposit + roundOff', () => {
    const example = route('getBookingCancellationPreview')!.examples!.response as Record<string, unknown>;
    const p = B.CancellationPreviewSchema.parse(example);
    expect(p.roundOff).toBe('0');
    expect(BigInt(p.fee) + BigInt(p.tax) + BigInt(p.deposit) + BigInt(p.roundOff)).toBe(BigInt(p.total));
    expect(B.CancellationPreviewSchema.safeParse({ ...example, roundOff: '-35' }).success).toBe(true);
    expect(schemas.BookingCancellationPreview!.required).toContain('roundOff');
  });
});

describe('OQ-271 (R23, F9) the statement documents every ledger entry type', () => {
  const documented = () => schemas.StatementLine!.properties!.entryType!.enum ?? [];

  it('OQ-271: StatementLine.entryType includes booking_refund', () => {
    expect(documented()).toContain('booking_refund');
  });

  it('BR-MNY-04 / OQ-271: every value of the database ledger entry-type check (the last migration that sets it) is documented', () => {
    const dir = fileURLToPath(new URL('../../../../infra/db/migrations/', import.meta.url));
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    let last: string | null = null;
    for (const f of files) {
      const sql = readFileSync(`${dir}${f}`, 'utf8');
      const m = /ADD CONSTRAINT ledger_entry_entry_type_check CHECK \(entry_type IN \(([^)]*)\)\)/s.exec(sql);
      if (m) last = m[1]!;
    }
    expect(last).not.toBeNull();
    const values = [...(last as string).matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
    expect(values).toContain('booking_refund');
    expect(values.filter((v) => !documented().includes(v as string))).toEqual([]);
  });
});
