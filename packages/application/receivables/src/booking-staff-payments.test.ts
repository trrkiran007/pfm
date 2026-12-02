import type { Actor } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { OnlinePaymentService } from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type { GatewayMonitor, PaymentGateway } from './ports';
import * as published from './public';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 6 application (BKG-06, OQ-214, OQ-215, OQ-259, ADR-0005): Receivables publishes, through `BookingCheckout`, the staff
 * booking commands: the offline payment plan (before any hold), the offline payment of a live staff hold and the add-to-invoice
 * charge, and the booking payment references for booking reads. The refusals they give before any transaction are proved here
 * (shape, cheque, an amount other than the snapshot total, billing disabled); the money, the receipt, the reservation and the
 * booking invoice are proved over PostgreSQL (API suites). Synthetic values only.
 */
const BOOKING = '0195f3a0-0000-7000-8000-0000000006b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000006d1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000006e1';
const HEAD = '0195f3a0-0000-7000-8000-0000000006c1';
const staff: Actor = {
  userId: '0195f3a0-0000-7000-8000-0000000006a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000006a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role: 'PROPERTY_MANAGER', tenantId: TENANT, propertyId: PROPERTY }],
};
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const CHARGE = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: false,
  collectingEntityId: ENTITY,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};
const OFFLINE = { mode: 'cash', receivedOn: '2026-12-01', reference: null, bankName: null } as const;

function checkout() {
  const fake = new FakeReceivables();
  const gateway = new Proxy({} as PaymentGateway, {
    get: () => async () => {
      throw new Error('the gateway is not reached in these tests');
    },
  });
  const monitor: GatewayMonitor = { count: () => undefined, alert: () => undefined };
  const deps = fake.deps();
  const online = new OnlinePaymentService(deps, tokens, { consumerFacts: async () => null as never }, gateway, monitor);
  const staffPayments = new published.BookingStaffPayments(deps, tokens);
  return { fake, cmd: new published.BookingCheckout(online, staffPayments) };
}

const offlineRequest = (over: Record<string, unknown> = {}) =>
  ({
    tenantId: TENANT,
    propertyId: PROPERTY,
    timezone: 'Asia/Kolkata',
    bookingId: BOOKING,
    party: { kind: 'unit', id: UNIT },
    amountMinor: 677_000n,
    charge: CHARGE,
    offline: OFFLINE,
    actor: staff,
    meta: META,
    ...over,
  }) as never;

const invoiceRequest = (over: Record<string, unknown> = {}) =>
  ({
    tenantId: TENANT,
    propertyId: PROPERTY,
    timezone: 'Asia/Kolkata',
    bookingId: BOOKING,
    party: { kind: 'unit', id: UNIT },
    charge: CHARGE,
    actor: staff,
    meta: META,
    ...over,
  }) as never;

describe('BKG-06 the staff booking commands are published by Receivables (ADR-0005)', () => {
  it('ADR-0005: BookingCheckout publishes offlinePlan, recordOffline, chargeToInvoice and paymentRefs', () => {
    const { cmd } = checkout();
    for (const name of ['offlinePlan', 'recordOffline', 'chargeToInvoice', 'paymentRefs'] as const)
      expect(typeof (cmd as unknown as Record<string, unknown>)[name], name).toBe('function');
    expect(typeof published.BookingStaffPayments).toBe('function');
  });
});

describe('BKG-06 / OQ-214 the offline booking payment refuses before any transaction', () => {
  it.each([
    [{ offline: { ...OFFLINE, mode: 'cheque' } }, 'mode'],
    [{ offline: { ...OFFLINE, mode: 'online' } }, 'mode'],
    [{ offline: { ...OFFLINE, receivedOn: '1 Dec' } }, 'receivedOn'],
    [{ offline: { ...OFFLINE, reference: ' ' } }, 'reference'],
    [{ amountMinor: 600_000n }, 'amountMinor'],
    [{ bookingId: 'not-an-id' }, 'bookingId'],
    [{ party: { kind: 'unit', id: 'nope' } }, 'party'],
    [{ charge: { ...CHARGE, collectingEntityId: 'x' } }, 'charge'],
  ] as const)(
    'OQ-214: case %# (%s) is 400 VALIDATION_FAILED on %s; nothing is read or written',
    async (over, field) => {
      const { fake, cmd } = checkout();
      const r = await cmd.recordOffline!(offlineRequest(over as Record<string, unknown>));
      expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field }] });
      expect(fake.txRuns).toBe(0);
    },
  );

  it('OQ-214: the plan refuses a cheque on mode before reading the settings', async () => {
    const { fake, cmd } = checkout();
    const r = await cmd.offlinePlan!({
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      amountMinor: 677_000n,
      offline: { ...OFFLINE, mode: 'cheque' as never },
      actor: staff,
    });
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'mode' }] });
    expect(fake.txRuns).toBe(0);
  });

  it('R12 / OQ-237: with billing disabled every staff booking command is 403 MODULE_DISABLED before any transaction', async () => {
    const { fake, cmd } = checkout();
    fake.moduleEnabled = false;
    const plan = await cmd.offlinePlan!({
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      amountMinor: 677_000n,
      offline: OFFLINE,
      actor: staff,
    });
    const recorded = await cmd.recordOffline!(offlineRequest());
    const charged = await cmd.chargeToInvoice!(invoiceRequest());
    for (const r of [plan, recorded, charged])
      expect(!r.ok && r.error).toMatchObject({ code: 'MODULE_DISABLED', details: [{ module: 'billing' }] });
    expect(fake.txRuns).toBe(0);
  });
});

describe('BKG-06 / OQ-215 the add-to-invoice charge refuses before any transaction', () => {
  it.each([
    [{ bookingId: 'x' }, 'bookingId'],
    [{ party: { kind: 'tenant', id: UNIT } }, 'party'],
    [{ charge: { ...CHARGE, totalMinor: 0n } }, 'charge'],
  ] as const)('OQ-215: case %# (%s) is 400 VALIDATION_FAILED on %s', async (over, field) => {
    const { fake, cmd } = checkout();
    const r = await cmd.chargeToInvoice!(invoiceRequest(over as Record<string, unknown>));
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field }] });
    expect(fake.txRuns).toBe(0);
  });

  it('API-08: payment references of no valid booking id read nothing', async () => {
    const { fake, cmd } = checkout();
    const refs = await cmd.paymentRefs!({ tenantId: TENANT, propertyId: PROPERTY, bookingIds: ['x'] });
    expect(refs.size).toBe(0);
    expect(fake.txRuns).toBe(0);
  });
});
