import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 6 contract (BKG-06, OQ-214, OQ-215, API-08, ADR-0008): staff booking on behalf of a member names the offline details
 * with `paymentOption = offline`: the mode (cash, bank transfer, UPI, demand draft; never a cheque), the amount in integer paise,
 * the received date and an optional reference and bank. The booking answers, additively, `paymentRefs` with the Receivables ids
 * of a paid booking (offline payment, receipt, invoice), ids only. Creation documents 422 BOOKING_PAYMENT_NEEDS_APPROVAL and the
 * 409 codes of the settlement. Additive only; synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
type Schema = { properties?: Record<string, unknown>; required?: string[] };
const AMENITY = '0196f3c0-5555-7aaa-8bbb-000000000003';
const base = {
  amenityId: AMENITY,
  startsAt: ['2026-12-07T03:30:00Z'],
  acceptedTermsHash: 'a'.repeat(64),
  memberId: '0196f3c0-3333-7ddd-8eee-000000000003',
};
const OFFLINE = { mode: 'cash', amount: '217960', receivedOn: '2026-12-01' };

describe('BKG-06 / OQ-214 the creation body takes the offline details', () => {
  it.each(['cash', 'bank_transfer', 'upi', 'demand_draft'])(
    'OQ-214: mode %s parses with amount and received date',
    (mode) => {
      const parsed = B.CreateBookingBody.parse({ ...base, paymentOption: 'offline', offline: { ...OFFLINE, mode } });
      expect(parsed.offline).toMatchObject({ mode, amount: '217960', receivedOn: '2026-12-01' });
    },
  );

  it('OQ-214: a reference and a bank are optional (null or absent)', () => {
    const parsed = B.CreateBookingBody.parse({
      ...base,
      paymentOption: 'offline',
      offline: { ...OFFLINE, mode: 'upi', reference: 'UTR-SYNTH-0601', bankName: null },
    });
    expect(parsed.offline).toMatchObject({ reference: 'UTR-SYNTH-0601', bankName: null });
  });

  it('OQ-214: a cheque, an unknown mode, a missing amount or date, a non-paise amount and an unknown key are refused', () => {
    for (const offline of [
      { ...OFFLINE, mode: 'cheque' },
      { ...OFFLINE, mode: 'card' },
      { mode: 'cash', receivedOn: '2026-12-01' },
      { mode: 'cash', amount: '217960' },
      { ...OFFLINE, amount: '2179.60' },
      { ...OFFLINE, receivedOn: '01-12-2026' },
      { ...OFFLINE, chequeNumber: '000123' },
    ])
      expect(
        B.CreateBookingBody.safeParse({ ...base, paymentOption: 'offline', offline }).success,
        JSON.stringify(offline),
      ).toBe(false);
  });

  it('BKG-06: the body without offline details still parses (consumers and every other option)', () => {
    expect('offline' in B.CreateBookingBody.parse({ ...base, paymentOption: 'online' })).toBe(false);
    expect(B.CreateBookingBody.parse({ ...base, paymentOption: 'add_to_invoice', offline: null }).offline).toBeNull();
  });
});

describe('BKG-06 / API-08 the booking answers its payment references (ids only)', () => {
  it('ADR-0008: paymentRefs holds the offline payment, receipt and invoice ids (nullable), never a number', () => {
    const refs = { offlinePaymentId: AMENITY, receiptId: null, invoiceId: null };
    const example = route('getBooking').examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse({ ...example, paymentRefs: refs }).paymentRefs).toEqual(refs);
    const schema = (doc.components?.schemas?.Booking ?? {}) as Schema;
    expect(Object.keys(schema.properties ?? {})).toContain('paymentRefs');
    expect(schema.required ?? []).not.toContain('paymentRefs');
    const refsSchema = (doc.components?.schemas?.BookingPaymentRefs ?? {}) as Schema;
    expect(Object.keys(refsSchema.properties ?? {}).sort()).toEqual(['invoiceId', 'offlinePaymentId', 'receiptId']);
  });
});

describe('BKG-06 creation documents the staff options and their codes', () => {
  it('OQ-214 / OQ-215: 422 BOOKING_PAYMENT_NEEDS_APPROVAL, 409 HOLD_EXPIRED, INVALID_STATE and COLLECTING_ENTITY_CHANGED are documented', () => {
    const create = route('createBooking');
    expect(create.codes?.[422]).toEqual(expect.arrayContaining(['BOOKING_PAYMENT_NEEDS_APPROVAL']));
    expect(create.codes?.[409]).toEqual(
      expect.arrayContaining(['HOLD_EXPIRED', 'INVALID_STATE', 'COLLECTING_ENTITY_CHANGED']),
    );
    expect(create.description).toContain('BKG-06');
    expect(create.description).toContain('add_to_invoice');
    const body = (doc.paths?.[`${API_BASE_PATH}${create.path}`] as Record<string, { requestBody?: unknown }>).post
      ?.requestBody;
    expect(JSON.stringify(body)).toContain('CreateBooking');
    const createSchema = (doc.components?.schemas?.CreateBooking ?? {}) as Schema;
    expect(Object.keys(createSchema.properties ?? {})).toContain('offline');
    expect(createSchema.required ?? []).not.toContain('offline');
  });
});
