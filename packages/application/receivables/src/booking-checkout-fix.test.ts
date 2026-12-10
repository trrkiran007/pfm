import { DEFAULT_CONVENIENCE_FEES, type ConvenienceFees } from '@propsquare/domain-receivables';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { OnlinePaymentService } from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type {
  AccountParty,
  AccountRow,
  GatewayCredentialRow,
  GatewayMonitor,
  PaymentGateway,
  PaymentRow,
  ReceivablesDeps,
  ReceivablesTx,
} from './ports';
import * as published from './public';
import { FakeReceivables, META, PROPERTY, TENANT, TODAY } from './testing';

/**
 * I6 slice 3 fix pass, application receivables (BKG-04, PAY-01, PAY-09, BR-ACC-02, OQ-08, OQ-147, OQ-235, OQ-246, OQ-247;
 * owner rulings R10, R15, R17). The booking order command run end to end over the in-memory fake with a fake gateway: F10 the
 * collecting entity is checked when the order is planned and again inside the writing transaction; the order is kept per
 * booking (a second request for the same booking answers the kept payment without a second gateway order); it pays no
 * invoices, its purpose is booking and its reference the booking. F1 a stored per-booking request that is not this request
 * fails before any gateway call (an internal invariant, ids only), except a different method, which is a 409. F4 (R15)
 * Receivables authorises on its own: the party must be an account the consumer may view now (a booking made for a slot after
 * a future move-in is refused today, 422 BOOKING_ACCOUNT_NOT_VISIBLE) and `openedBy` is taken from the request. F6 (R17) the I5
 * convenience fee, unchanged: per method on the booking total, the method required while some method passes its fee to the
 * payer, the order amount the total plus the fee, the checkout restricted to the method, a fee that changed since the quote
 * 409 CONVENIENCE_FEE_CHANGED; with the flag off nothing changes. Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const BOOKING = '0195f3a0-0000-7000-8000-0000000004b1';
const OTHER_BOOKING = '0195f3a0-0000-7000-8000-0000000004b2';
const UNIT = '0195f3a0-0000-7000-8000-0000000004d1';
const OTHER_UNIT = '0195f3a0-0000-7000-8000-0000000004d2';
const MEMBER = '0195f3a0-0000-7000-8000-0000000004c1';
const CRED = '0195f3a0-0000-7000-8000-0000000004f1';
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
/** Card passes 2 per cent to the payer; the other methods are absorbed. */
const CARD_TWO_PER_CENT: ConvenienceFees = {
  ...DEFAULT_CONVENIENCE_FEES,
  card: { bearer: 'payer', fixedMinor: 0n, percentBp: 200 },
};

interface WorldOptions {
  readonly facts?: { memberId: string | null; activeUnitIds: Set<string> };
  readonly fees?: ConvenienceFees | null;
  readonly flagOff?: boolean;
  /** Runs while the gateway order is being created (outside every transaction). */
  readonly duringGatewayCall?: (fake: FakeReceivables) => void;
}

function world(opts: WorldOptions = {}) {
  const fake = new FakeReceivables();
  const entity = fake.seedEntity({ from: '2024-04-01' as LocalDate });
  if (opts.flagOff) fake.flagsOff.add('pay.convenience_fee');
  const payments = new Map<string, PaymentRow>();
  const accounts = new Map<string, AccountRow>();
  const gatewayCalls: { amountMinor: bigint; method?: string; receipt: string }[] = [];
  const factsCalls: { userId: string; asOf: Date }[] = [];
  const credential: GatewayCredentialRow = {
    id: CRED,
    collectingEntityId: entity.id,
    provider: 'razorpay',
    keyId: 'rzp_test_SYNTHFIX0001',
    kekVersion: 1,
    wrappedDek: Uint8Array.of(1),
    keySecretSealed: Uint8Array.of(2),
    webhookSecretSealed: Uint8Array.of(3),
    status: 'live',
    replacedBy: null,
    updatedAt: new Date(0),
    version: 1,
  };
  const extra = (): Partial<ReceivablesTx> =>
    ({
      gatewayCredentials: {
        liveFor: async (entityId: string) => (entityId === credential.collectingEntityId ? credential : null),
        get: async (id: string) => (id === credential.id ? credential : null),
      },
      accounts: {
        lockParties: async (parties: readonly AccountParty[]) =>
          parties.map((p) => {
            const key = `${p.kind}:${p.id}`;
            const found = accounts.get(key);
            if (found) return found;
            const row: AccountRow = {
              id: fake.ids.next(),
              tenantId: TENANT,
              propertyId: PROPERTY,
              unitId: p.kind === 'unit' ? p.id : null,
              memberId: p.kind === 'member' ? p.id : null,
              balanceMinor: 0n,
              advanceBalanceMinor: 0n,
              ledgerSeq: 0,
              version: 1,
            };
            accounts.set(key, row);
            return row;
          }),
      },
      payments: {
        insert: async (row: PaymentRow) => {
          payments.set(row.id, row);
        },
        get: async (id: string) => payments.get(id) ?? null,
        allocationsOf: async () => new Map(),
      },
      receipts: { ofPayments: async () => new Map() },
      paymentSettings: {
        get: async () => null,
        convenienceFees: async () => (opts.fees ? { fees: opts.fees, version: 1 } : null),
      },
    }) as unknown as Partial<ReceivablesTx>;
  let orderSerial = 0;
  const gateway = {
    createOrder: async (_c: GatewayCredentialRow, req: { amountMinor: bigint; method?: string; receipt: string }) => {
      gatewayCalls.push({
        amountMinor: req.amountMinor,
        receipt: req.receipt,
        ...(req.method ? { method: req.method } : {}),
      });
      opts.duringGatewayCall?.(fake);
      orderSerial += 1;
      return {
        orderId: `order_SYNTHFIX${String(orderSerial).padStart(6, '0')}`,
        amountMinor: req.amountMinor,
        currency: 'INR',
        status: 'created',
      };
    },
  } as unknown as PaymentGateway;
  const monitor: GatewayMonitor = { count: () => undefined, alert: () => undefined };
  const base = fake.deps();
  const deps: ReceivablesDeps = {
    ...base,
    numberLookups: { hit: async () => ({ allowed: true }) },
    uow: {
      ...base.uow,
      run: <T>(scope: Parameters<ReceivablesDeps['uow']['run']>[0], fn: (tx: ReceivablesTx) => Promise<T>) =>
        base.uow.run(scope, (tx) => fn({ ...tx, ...extra() } as ReceivablesTx)),
      storedIdempotency: base.uow.storedIdempotency,
    } as ReceivablesDeps['uow'],
  } as ReceivablesDeps;
  const facts = {
    consumerFacts: async (input: { userId: string; asOf: Date }) => {
      factsCalls.push({ userId: input.userId, asOf: input.asOf });
      return opts.facts ?? { memberId: MEMBER, activeUnitIds: new Set([UNIT]) };
    },
  };
  const online = new OnlinePaymentService(deps, tokens, facts, gateway, monitor);
  return { fake, entity, payments, gatewayCalls, factsCalls, cmd: new published.BookingCheckout(online) };
}

const request = (entityId: string, over: Record<string, unknown> = {}) =>
  ({
    tenantId: TENANT,
    propertyId: PROPERTY,
    timezone: 'Asia/Kolkata',
    bookingId: BOOKING,
    party: { kind: 'unit' as const, id: UNIT },
    amountMinor: 677_000n,
    collectingEntityId: entityId,
    openedBy: 'consumer' as const,
    method: null,
    expectedConvenienceFeeMinor: null,
    actor: consumer,
    meta: META,
    ...over,
  }) as Parameters<published.BookingCheckout['openOrder']>[0];

describe('F10 the booking order end to end (BKG-04, PAY-01, OQ-147, OQ-235)', () => {
  it('OQ-147: a booking-purpose order with the booking as reference, no invoices, the snapshot total and entity, opened by the consumer', async () => {
    const w = world();
    const r = await w.cmd.openOrder(request(w.entity.id));
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(w.gatewayCalls).toEqual([{ amountMinor: 677_000n, receipt: r.value.paymentId }]);
    const row = w.payments.get(r.value.paymentId)!;
    expect(row).toMatchObject({
      purpose: 'booking',
      bookingReference: BOOKING,
      orderInvoiceIds: null,
      amountMinor: 677_000n,
      collectingEntityId: w.entity.id,
      gatewayCredentialId: CRED,
      openedBy: 'consumer',
      channel: 'online',
      state: 'initiated',
      convenienceFeeMinor: 0n,
      convenienceFeeMethod: null,
      paymentDate: TODAY,
    });
    expect(r.value).toMatchObject({
      state: 'initiated',
      amountMinor: 677_000n,
      keyId: 'rzp_test_SYNTHFIX0001',
      orderId: row.gatewayOrderId,
      convenienceFeeMinor: 0n,
      convenienceFeeMethod: null,
    });
  });

  it('OQ-147 / ADR-0007: asking again for the same booking answers the kept payment without a second gateway order', async () => {
    const w = world();
    const first = await w.cmd.openOrder(request(w.entity.id));
    const again = await w.cmd.openOrder(request(w.entity.id));
    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) return;
    expect(again.value.paymentId).toBe(first.value.paymentId);
    expect(again.value.orderId).toBe(first.value.orderId);
    expect(w.gatewayCalls).toHaveLength(1);
    expect(w.payments.size).toBe(1);
  });

  it('OQ-235 / R10: an entity in force that is not the snapshot entity is 409 COLLECTING_ENTITY_CHANGED before any gateway call', async () => {
    const w = world();
    const r = await w.cmd.openOrder(request('0195f3a0-0000-7000-8000-0000000004e9'));
    expect(!r.ok && r.error.code).toBe('COLLECTING_ENTITY_CHANGED');
    expect(w.gatewayCalls).toHaveLength(0);
    expect(w.payments.size).toBe(0);
  });

  it('OQ-235 / R10: an entity change that takes effect while the gateway order is created is 409 COLLECTING_ENTITY_CHANGED in the writing transaction; nothing is stored', async () => {
    const w = world({
      duringGatewayCall: (fake) => {
        const current = fake.state.entities[0]!;
        fake.state.entities[0] = { ...current, effectiveTo: TODAY };
        fake.seedEntity({ from: TODAY });
      },
    });
    const r = await w.cmd.openOrder(request(w.entity.id));
    expect(!r.ok && r.error.code).toBe('COLLECTING_ENTITY_CHANGED');
    expect(w.gatewayCalls).toHaveLength(1);
    expect(w.payments.size).toBe(0);
  });
});

describe('F1 a stored per-booking request that is not this one', () => {
  it('F1: another amount or entity under the booking key is an internal invariant before any gateway call (ids only, never a second order)', async () => {
    const w = world();
    const first = await w.cmd.openOrder(request(w.entity.id));
    expect(first.ok).toBe(true);
    const error = await w.cmd.openOrder(request(w.entity.id, { amountMinor: 677_001n })).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain(BOOKING);
    expect(error!.message).not.toMatch(/677/);
    expect(w.gatewayCalls).toHaveLength(1);
  });

  it('R17: an order already opened for another method is 409 INVALID_STATE (reason order_method_differs) before any gateway call', async () => {
    const w = world({ fees: CARD_TWO_PER_CENT });
    const card = await w.cmd.openOrder(request(w.entity.id, { method: 'card', expectedConvenienceFeeMinor: 13_540n }));
    expect(card.ok, JSON.stringify(!card.ok && card.error)).toBe(true);
    const upi = await w.cmd.openOrder(request(w.entity.id, { method: 'upi', expectedConvenienceFeeMinor: 0n }));
    expect(!upi.ok && upi.error).toMatchObject({
      code: 'INVALID_STATE',
      details: [{ reason: 'order_method_differs', method: 'card' }],
    });
    expect(w.gatewayCalls).toHaveLength(1);
  });
});

describe('F4 / R15 Receivables authorises the account party on its own', () => {
  it('R15 / BR-ACC-02: a booking made for a slot after a future move-in is refused today (the unit is not occupied yet): 422 BOOKING_ACCOUNT_NOT_VISIBLE, nothing read or ordered', async () => {
    const w = world({ facts: { memberId: MEMBER, activeUnitIds: new Set() } });
    const r = await w.cmd.openOrder(request(w.entity.id));
    expect(!r.ok && r.error.code).toBe('BOOKING_ACCOUNT_NOT_VISIBLE');
    expect(w.factsCalls).toEqual([{ userId: USER, asOf: w.fake.clock.now() }]);
    expect(w.fake.txRuns).toBe(0);
    expect(w.gatewayCalls).toHaveLength(0);
  });

  it("R15: another unit's account, and another member's account, are refused the same way", async () => {
    for (const party of [
      { kind: 'unit', id: OTHER_UNIT },
      { kind: 'member', id: '0195f3a0-0000-7000-8000-0000000004c9' },
    ]) {
      const w = world();
      const r = await w.cmd.openOrder(request(w.entity.id, { party }));
      expect(!r.ok && r.error.code, party.kind).toBe('BOOKING_ACCOUNT_NOT_VISIBLE');
      expect(w.gatewayCalls).toHaveLength(0);
    }
  });

  it("R15: the consumer's own member account (a property without units) is ordered", async () => {
    const w = world();
    const r = await w.cmd.openOrder(request(w.entity.id, { party: { kind: 'member', id: MEMBER } }));
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
  });

  it('R15: openedBy is taken from the request; anything but consumer is refused before anything is read', async () => {
    const w = world();
    const r = await w.cmd.openOrder(request(w.entity.id, { openedBy: 'staff' }));
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'openedBy' }] });
    expect(w.fake.txRuns).toBe(0);
    expect(w.gatewayCalls).toHaveLength(0);
  });
});

describe('F6 / R17 / PAY-09 the convenience fee on a booking order (the I5 mechanism, unchanged)', () => {
  it('PAY-09 / OQ-187: with the flag off nothing changes: no fee quote, a named method is ignored, the order is the total', async () => {
    const w = world({ fees: CARD_TWO_PER_CENT, flagOff: true });
    expect(await w.cmd.convenienceFees({ tenantId: TENANT, propertyId: PROPERTY, amountMinor: 677_000n })).toBeNull();
    const r = await w.cmd.openOrder(request(w.entity.id, { method: 'card', expectedConvenienceFeeMinor: 13_540n }));
    expect(r.ok && r.value.convenienceFeeMinor).toBe(0n);
    expect(w.gatewayCalls).toEqual([{ amountMinor: 677_000n, receipt: expect.any(String) }]);
  });

  it('PAY-09: with the flag on and every method absorbed there is no fee quote and no method is required', async () => {
    const w = world({ fees: DEFAULT_CONVENIENCE_FEES });
    expect(await w.cmd.convenienceFees({ tenantId: TENANT, propertyId: PROPERTY, amountMinor: 677_000n })).toBeNull();
    const r = await w.cmd.openOrder(request(w.entity.id));
    expect(r.ok && r.value.convenienceFeeMinor).toBe(0n);
    expect(w.gatewayCalls).toEqual([{ amountMinor: 677_000n, receipt: expect.any(String) }]);
  });

  it('PAY-09 / OQ-08: with a payer-borne method the quote shows each method, its fee and the amount payable; the method is required', async () => {
    const w = world({ fees: CARD_TWO_PER_CENT });
    const q = await w.cmd.convenienceFees({ tenantId: TENANT, propertyId: PROPERTY, amountMinor: 677_000n });
    expect(q).toEqual({
      methodRequired: true,
      methods: [
        { method: 'upi', bearer: 'property', convenienceFeeMinor: 0n, orderAmountMinor: 677_000n },
        { method: 'card', bearer: 'payer', convenienceFeeMinor: 13_540n, orderAmountMinor: 690_540n },
        { method: 'netbanking', bearer: 'property', convenienceFeeMinor: 0n, orderAmountMinor: 677_000n },
        { method: 'wallet', bearer: 'property', convenienceFeeMinor: 0n, orderAmountMinor: 677_000n },
      ],
    });
    // OQ-249 / OQ-258 (A7): a payer-borne fee missing from the order body (no method, or no fee) is 409 CONVENIENCE_FEE_CHANGED.
    const none = await w.cmd.openOrder(request(w.entity.id));
    expect(!none.ok && none.error).toMatchObject({
      code: 'CONVENIENCE_FEE_CHANGED',
      details: [{ reason: 'fee_missing' }],
    });
    const noFee = await w.cmd.openOrder(request(w.entity.id, { method: 'card' }));
    expect(!noFee.ok && noFee.error).toMatchObject({
      code: 'CONVENIENCE_FEE_CHANGED',
      details: [{ reason: 'fee_missing' }],
    });
    expect(w.gatewayCalls).toHaveLength(0);
  });

  it('OQ-08 / C1: the order amount is the total plus the fee, the checkout is restricted to the method, the fee is its own line', async () => {
    const w = world({ fees: CARD_TWO_PER_CENT });
    const r = await w.cmd.openOrder(request(w.entity.id, { method: 'card', expectedConvenienceFeeMinor: 13_540n }));
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(w.gatewayCalls).toEqual([{ amountMinor: 690_540n, method: 'card', receipt: r.value.paymentId }]);
    expect(w.payments.get(r.value.paymentId)).toMatchObject({
      amountMinor: 677_000n,
      convenienceFeeMinor: 13_540n,
      convenienceFeeMethod: 'card',
    });
    expect(r.value).toMatchObject({
      amountMinor: 677_000n,
      convenienceFeeMinor: 13_540n,
      convenienceFeeMethod: 'card',
    });
    const again = await w.cmd.openOrder(request(w.entity.id, { method: 'card', expectedConvenienceFeeMinor: 13_540n }));
    expect(again.ok && again.value).toEqual(r.value);
    expect(w.gatewayCalls).toHaveLength(1);
  });

  it('R17 / R10: a fee that changed since the quote is 409 CONVENIENCE_FEE_CHANGED before any gateway call (the client re-quotes)', async () => {
    const w = world({ fees: CARD_TWO_PER_CENT });
    const r = await w.cmd.openOrder(request(w.entity.id, { method: 'card', expectedConvenienceFeeMinor: 10_000n }));
    expect(!r.ok && r.error).toMatchObject({ code: 'CONVENIENCE_FEE_CHANGED', details: [{ method: 'card' }] });
    const absorbed = await w.cmd.openOrder(request(w.entity.id, { method: 'upi', expectedConvenienceFeeMinor: 500n }));
    expect(!absorbed.ok && absorbed.error.code).toBe('CONVENIENCE_FEE_CHANGED');
    expect(w.gatewayCalls).toHaveLength(0);
  });

  it('PAY-09: a method that is not an online method is VALIDATION_FAILED on method', async () => {
    const w = world({ fees: CARD_TWO_PER_CENT });
    const r = await w.cmd.openOrder(request(w.entity.id, { method: 'cash', expectedConvenienceFeeMinor: 0n }));
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'method' }] });
  });
});

describe('F3 / OQ-218 the order state a replay reads live', () => {
  it('OQ-218: the state of the booking payment as Receivables holds it now; null for an unknown payment', async () => {
    const w = world();
    const r = await w.cmd.openOrder(request(w.entity.id));
    if (!r.ok) throw new Error('fixture');
    const row = w.payments.get(r.value.paymentId)!;
    w.payments.set(row.id, { ...row, state: 'success' });
    const scope = { tenantId: TENANT, propertyId: PROPERTY, userId: USER };
    expect(await w.cmd.orderState({ ...scope, paymentId: row.id })).toBe('success');
    expect(await w.cmd.orderState({ ...scope, paymentId: OTHER_BOOKING })).toBeNull();
  });
});

describe('F16 / R10 (mutant R2): pay from credit refuses a snapshot entity that is not in force', () => {
  it('OQ-235 / R10: reserveCredit with a snapshot entity other than the one in force is 409 COLLECTING_ENTITY_CHANGED; nothing is reserved', async () => {
    const w = world();
    const r = await w.cmd.reserveCredit({
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      bookingId: BOOKING,
      party: { kind: 'unit', id: UNIT },
      amountMinor: 677_000n,
      charge: {
        chargeHeadId: '0195f3a0-0000-7000-8000-0000000004c1',
        taxRateBp: 1800,
        hsnSac: '999652',
        lineDescription: 'Amenity booking',
        roundOffEnabled: true,
        collectingEntityId: '0195f3a0-0000-7000-8000-0000000004e9',
        feeMinor: 150_000n,
        taxMinor: 27_000n,
        depositMinor: 500_000n,
        roundOffMinor: 0n,
        totalMinor: 677_000n,
      },
      actor: consumer,
      meta: META,
    });
    expect(!r.ok && r.error.code).toBe('COLLECTING_ENTITY_CHANGED');
  });
});
