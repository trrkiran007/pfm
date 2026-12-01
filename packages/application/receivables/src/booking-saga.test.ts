import type { Actor } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BOOKING_SETTLEMENT_CONSUMER, BookingSettlement, settlementFactsOf } from './booking-settlement';
import { OnlinePaymentService } from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type { GatewayMonitor, PaymentGateway } from './ports';
import * as published from './public';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 4 application (OQ-212, OQ-213, OQ-236, BR-ACC-02, AMN-04, ADR-0005, ADR-0006 step 5). Receivables publishes
 * `BookingCheckout.reserveCredit` (pay from credit) and `releaseCredit`, and consumes the Bookings decisions with
 * `BookingSettlement`. The refusals before any transaction are proved here (shape, billing disabled, an account the consumer may
 * not see) and the settlement's reading of the charge facts; the reservations, the booking invoice and the release are proved over
 * PostgreSQL (infrastructure and API suites). Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000004b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000004d1';
const OTHER_UNIT = '0195f3a0-0000-7000-8000-0000000004d2';
const ENTITY = '0195f3a0-0000-7000-8000-0000000004e1';
const HEAD = '0195f3a0-0000-7000-8000-0000000004c1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000004a1';
const consumer: Actor = {
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role: 'CONSUMER', tenantId: TENANT, propertyId: PROPERTY }],
};
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>([UNIT]) }) };
const CHARGE = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ENTITY,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};

function world() {
  const fake = new FakeReceivables();
  const gateway = new Proxy({} as PaymentGateway, {
    get: () => async () => {
      throw new Error('the gateway is not reached in these tests');
    },
  });
  const monitor: GatewayMonitor = { count: () => undefined, alert: () => undefined };
  const online = new OnlinePaymentService(fake.deps(), tokens, facts, gateway, monitor);
  return { fake, cmd: new published.BookingCheckout(online) };
}

const reserve = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  timezone: 'Asia/Kolkata',
  bookingId: BOOKING,
  party: { kind: 'unit' as const, id: UNIT },
  amountMinor: 677_000n,
  charge: CHARGE,
  actor: consumer,
  meta: META,
  ...over,
});

describe('OQ-213 / OQ-236 BookingCheckout.reserveCredit refuses before any transaction', () => {
  it('ADR-0005: reserveCredit and releaseCredit are published by public.ts, with the settlement consumer', () => {
    expect(typeof published.BookingCheckout.prototype.reserveCredit).toBe('function');
    expect(typeof published.BookingCheckout.prototype.releaseCredit).toBe('function');
    expect(typeof published.BookingSettlement).toBe('function');
    expect(BOOKING_SETTLEMENT_CONSUMER).toBe('receivables.booking-settlement');
  });

  it('OQ-213: a booking or party that is not an id, or a total outside 1 to the money bound, is VALIDATION_FAILED', async () => {
    const { fake, cmd } = world();
    for (const [over, field] of [
      [{ bookingId: 'x' }, 'bookingId'],
      [{ party: { kind: 'unit', id: 'x' } }, 'party'],
      [{ amountMinor: 0n }, 'amountMinor'],
      [{ amountMinor: 10_000_000_000n }, 'amountMinor'],
      [{ charge: { ...CHARGE, totalMinor: 1n } }, 'charge'],
    ] as const) {
      const r = await cmd.reserveCredit(reserve(over as Record<string, unknown>) as never);
      expect(!r.ok && r.error, field).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field }] });
    }
    expect(fake.txRuns).toBe(0);
  });

  it('R12: with billing disabled pay from credit is 403 MODULE_DISABLED before anything is read', async () => {
    const { fake, cmd } = world();
    fake.moduleEnabled = false;
    const r = await cmd.reserveCredit(reserve());
    expect(!r.ok && r.error).toMatchObject({ code: 'MODULE_DISABLED' });
    expect(fake.txRuns).toBe(0);
  });

  it('R11 / OQ-236 / BR-ACC-02: an account the consumer may not see now is 422 BOOKING_ACCOUNT_NOT_VISIBLE', async () => {
    const { fake, cmd } = world();
    const r = await cmd.reserveCredit(reserve({ party: { kind: 'unit', id: OTHER_UNIT } }));
    expect(!r.ok && r.error.code).toBe('BOOKING_ACCOUNT_NOT_VISIBLE');
    expect(fake.txRuns).toBe(0);
  });
});

describe('AMN-04 / ADR-0006 step 5 the settlement reads the charge facts of a paid confirmation', () => {
  const core = {
    bookingId: BOOKING,
    amenityId: '0195f3a0-0000-7000-8000-0000000004c9',
    memberId: '0195f3a0-0000-7000-8000-0000000004b9',
    unitId: UNIT,
    startsAt: '2026-12-07T04:30:00.000Z',
    endsAt: '2026-12-07T05:30:00.000Z',
    headCount: 1,
    status: 'confirmed',
    createdByKind: 'consumer',
  };
  const paid = {
    ...core,
    accountId: ACCOUNT,
    paymentOption: 'online',
    chargeHeadId: HEAD,
    taxRateBp: 1800,
    feeMinor: '150000',
    taxMinor: '27000',
    roundOffMinor: '0',
    depositMinor: '500000',
  };

  it('AMN-04: a free confirmation (no charge facts) is not settled; a paid one gives its facts in paise', () => {
    expect(settlementFactsOf(core)).toBeNull();
    expect(settlementFactsOf(paid)).toEqual({
      bookingId: BOOKING,
      accountId: ACCOUNT,
      paymentOption: 'online',
      chargeHeadId: HEAD,
      taxRateBp: 1800,
      feeMinor: 150_000n,
      taxMinor: 27_000n,
      roundOffMinor: 0n,
      depositMinor: 500_000n,
    });
    const { chargeHeadId: _h, ...depositOnly } = { ...paid, feeMinor: '0', taxMinor: '0' };
    expect(settlementFactsOf(depositOnly)?.chargeHeadId).toBeNull();
  });

  it('ADR-0006: the settlement consumer is constructed on the receivables deps', () => {
    const { fake } = world();
    expect(new BookingSettlement(fake.deps(), tokens, { count: () => undefined, alert: () => undefined })).toBeTruthy();
  });
});
