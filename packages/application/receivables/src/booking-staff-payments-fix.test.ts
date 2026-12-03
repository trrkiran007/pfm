import type { Actor } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { ReceiptTokenIssuer } from './payments';
import type { ReceivablesDeps, ReceivablesTx } from './ports';
import * as published from './public';
import { FakeReceivables, fixedClock, META, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 6 fix pass application (BKG-06, OQ-214, architect m5, m6, m9; F9). Receivables decides the staff booking commands with
 * its own facts, never the caller's:
 *
 * - the property timezone is Receivables' own (its property directory), so "today" for back-dating and future dates is the
 *   property-local day whatever zone a caller names (BR-MNY-06);
 * - recording an offline booking payment asserts the recorder's payment-create permission (front desk: cash within the limit),
 *   before any transaction, as the I5 offline record does (BR-ACC-01).
 * Synthetic values only.
 */
const BOOKING = '0195f3a0-0000-7000-8000-0000000006b1';
const UNIT = '0195f3a0-0000-7000-8000-0000000006d1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000006e1';
const HEAD = '0195f3a0-0000-7000-8000-0000000006c1';
const actorAs = (role: string): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000006a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000006a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: PROPERTY } as never],
});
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
/** 2026-11-30 19:00 UTC is 2026-12-01 00:30 in Asia/Kolkata (the fake property's zone). */
const AT = new Date('2026-11-30T19:00:00Z');
const OFFLINE = { mode: 'cash', receivedOn: '2026-12-01', reference: null, bankName: null } as const;

/** The fake with a transaction that only reads the payment settings (the plan needs nothing else). */
function staffPayments() {
  const fake = new FakeReceivables();
  let runs = 0;
  const deps: ReceivablesDeps = {
    ...fake.deps(),
    clock: fixedClock(AT),
    uow: {
      ...fake.deps().uow,
      run: async <T>(_scope: unknown, fn: (tx: ReceivablesTx) => Promise<T>) => {
        runs += 1;
        return fn({ paymentSettings: { get: async () => null } } as unknown as ReceivablesTx);
      },
    } as ReceivablesDeps['uow'],
  };
  return { fake, cmd: new published.BookingStaffPayments(deps, tokens), runs: () => runs };
}

describe('architect m5 / BR-MNY-06 Receivables reads the property timezone itself', () => {
  it('F9: the plan judges the received date on the property-local day, whatever zone the caller names', async () => {
    const { cmd } = staffPayments();
    const r = await cmd.offlinePlan({
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'UTC',
      amountMinor: 677_000n,
      offline: OFFLINE,
      actor: actorAs('PROPERTY_MANAGER'),
    } as never);
    expect(r).toEqual({ ok: true, value: true });
  });
});

describe('architect m6 / BR-ACC-01 recording an offline booking payment asserts payment-create', () => {
  it.each(['AUDITOR', 'CONSUMER'])(
    'F9: a %s (no staff payment-create) is 403 FORBIDDEN before any transaction, for the plan and the record',
    async (role) => {
      const { cmd, runs } = staffPayments();
      const actor = actorAs(role);
      const plan = await cmd.offlinePlan({
        tenantId: TENANT,
        propertyId: PROPERTY,
        amountMinor: 677_000n,
        offline: OFFLINE,
        actor,
      } as never);
      const recorded = await cmd.recordOffline({
        tenantId: TENANT,
        propertyId: PROPERTY,
        bookingId: BOOKING,
        party: { kind: 'unit', id: UNIT },
        amountMinor: 677_000n,
        charge: CHARGE,
        offline: OFFLINE,
        actor,
        meta: META,
      } as never);
      for (const r of [plan, recorded]) expect(!r.ok && r.error.code, role).toBe('FORBIDDEN');
      expect(runs()).toBe(0);
    },
  );

  it('F9: a front desk recorder is admitted (cash within the limit, OQ-105)', async () => {
    const { cmd } = staffPayments();
    const r = await cmd.offlinePlan({
      tenantId: TENANT,
      propertyId: PROPERTY,
      amountMinor: 677_000n,
      offline: OFFLINE,
      actor: actorAs('FRONT_DESK'),
    } as never);
    expect(r).toEqual({ ok: true, value: true });
  });
});
