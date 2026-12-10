import type { Actor } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { OnlinePaymentService } from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type { GatewayMonitor, PaymentGateway } from './ports';
import * as published from './public';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 3 application (BKG-04, PAY-01, OQ-147, OQ-218, OQ-235, NFR-07, ADR-0005): Receivables publishes the booking order
 * command `BookingCheckout.openOrder`, the I5 online order with `purpose = booking`, the booking as its reference, no invoices,
 * the snapshot total and the snapshot's collecting entity. The refusals it gives before any transaction or gateway call are
 * proved here (shape, billing disabled, the shared per-user order limit); the order itself, the entity check and the replay per
 * booking are proved over PostgreSQL (infrastructure and API suites). Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000003b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000003d1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000003e1';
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
// I6 slice 3 fix F4 (R15): the consumer occupies the booking's unit today, so Receivables' own authorisation lets the order on.
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>([UNIT]) }) };

function checkout(opts: { allowed?: boolean } = {}) {
  const fake = new FakeReceivables();
  const calls = { gateway: 0, limiter: [] as string[] };
  const gateway = new Proxy({} as PaymentGateway, {
    get: () => async () => {
      calls.gateway += 1;
      throw new Error('the gateway is not reached in these tests');
    },
  });
  const monitor: GatewayMonitor = { count: () => undefined, alert: () => undefined };
  const deps = {
    ...fake.deps(),
    numberLookups: {
      hit: async (key: string) => {
        calls.limiter.push(key);
        return { allowed: opts.allowed ?? true };
      },
    },
  };
  const online = new OnlinePaymentService(deps, tokens, facts, gateway, monitor);
  return { fake, calls, cmd: new published.BookingCheckout(online) };
}

const request = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  timezone: 'Asia/Kolkata',
  bookingId: BOOKING,
  party: { kind: 'unit' as const, id: UNIT },
  amountMinor: 677_000n,
  collectingEntityId: ENTITY,
  openedBy: 'consumer' as const,
  method: null,
  expectedConvenienceFeeMinor: null,
  actor: consumer,
  meta: META,
  ...over,
});

describe('BKG-04 / OQ-147 the booking order command is published by Receivables (ADR-0005)', () => {
  it('ADR-0005: BookingCheckout is exported by public.ts', () => {
    expect(typeof published.BookingCheckout).toBe('function');
  });

  it('PAY-01: a booking, party or entity that is not an id, or an amount outside 1 to the money bound, is VALIDATION_FAILED before any transaction or gateway call', async () => {
    const { fake, calls, cmd } = checkout();
    for (const [over, field] of [
      [{ bookingId: 'not-an-id' }, 'bookingId'],
      [{ party: { kind: 'unit', id: 'nope' } }, 'party'],
      [{ party: { kind: 'tenant', id: UNIT } }, 'party'],
      [{ collectingEntityId: 'x' }, 'collectingEntityId'],
      [{ amountMinor: 0n }, 'amountMinor'],
      [{ amountMinor: -1n }, 'amountMinor'],
      [{ amountMinor: 10_000_000_000_000n }, 'amountMinor'],
    ] as const) {
      const r = await cmd.openOrder(request(over as Record<string, unknown>) as never);
      expect(
        r.ok,
        JSON.stringify(over, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
      ).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field }] });
    }
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
    expect(calls.limiter).toEqual([]);
  });

  it('R12 / OQ-237: with billing disabled the order is 403 MODULE_DISABLED (module billing) before anything is read', async () => {
    const { fake, calls, cmd } = checkout();
    fake.moduleEnabled = false;
    const r = await cmd.openOrder(request());
    expect(!r.ok && r.error).toMatchObject({ code: 'MODULE_DISABLED', details: [{ module: 'billing' }] });
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });

  it('NFR-07: the booking order shares the per-user online order limit of I5 (RATE_LIMITED before any gateway call)', async () => {
    const { calls, cmd } = checkout({ allowed: false });
    const r = await cmd.openOrder(request());
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(calls.limiter).toEqual([`online-order:${TENANT}:${USER}`]);
    expect(calls.gateway).toBe(0);
  });
});
