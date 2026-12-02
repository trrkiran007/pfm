import type { ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 5 fix pass over PostgreSQL (migrations 0096 and 0102; OQ-210, OQ-274, BR-MNY-03, NFR-08). A `booking_refund` lot must
 * name an invoice (mutant M2: the 0102 ref check); the refund lot of an invoice is found by its origin, never by another lot that
 * happens to refer to the same id (mutant Q3); the released reservations of a booking are read back with the reason each was
 * released for (F6: what an earlier release gave back), in the property only. Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-02T04:30:00Z');
const uow = () =>
  new PgReceivablesUnitOfWork({ pool: db.appPool, kek: Buffer.alloc(32, 5), ids, clock: { now: () => NOW } });

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Seed {
  tenant: string;
  property: string;
  account: string;
}

async function seed(): Promise<Seed> {
  const s = { tenant: ids.next(), property: ids.next(), account: ids.next() };
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [s.account, s.tenant, s.property, ids.next()],
  );
  return s;
}

const inTx = <T>(s: Seed, fn: (tx: ReceivablesTx) => Promise<T>, property = s.property) =>
  uow().run({ tenantId: s.tenant, propertyId: property, userId: null }, fn);

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string }; error?: { code?: string } };
    return x.code ?? x.cause?.code ?? x.error?.code ?? 'unknown';
  }
};

describe('OQ-210 the booking_refund lot names its invoice (0102)', () => {
  it('OQ-210 (mutant M2): a booking_refund lot that names a payment instead of an invoice is refused (23514)', async () => {
    const s = await seed();
    const code = await codeOf(
      db.superPool.query(
        `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin,
                                                 ref_type, ref_id)
         VALUES ($1,$2,$3,$4,'2026-12-02',588500,'booking_refund','payment',$5)`,
        [ids.next(), s.tenant, s.property, s.account, ids.next()],
      ),
    );
    expect(code).toBe('23514');
  });

  it('OQ-210 (mutant Q3): another lot that refers to the invoice id is never taken for its refund lot', async () => {
    const s = await seed();
    const invoice = ids.next();
    await inTx(s, (tx) =>
      tx.credit.insertLot({
        id: ids.next(),
        accountId: s.account,
        creditOn: '2026-12-02' as never,
        originalMinor: 10_000n,
        origin: 'payment_overpayment',
        refType: 'payment',
        refId: invoice,
      }),
    );
    expect(await inTx(s, (tx) => tx.credit.bookingRefundLotOf!(invoice))).toBeNull();
  });
});

describe('OQ-274 (F6) the released reservations of a booking', () => {
  it('OQ-274: each released reservation is read back with its reason, oldest first; live ones are not; another property sees none', async () => {
    const s = await seed();
    const booking = ids.next();
    const lot = ids.next();
    await inTx(s, (tx) =>
      tx.credit.insertLot({
        id: lot,
        accountId: s.account,
        creditOn: '2026-12-02' as never,
        originalMinor: 677_000n,
        origin: 'payment_overpayment',
        refType: 'payment',
        refId: ids.next(),
      }),
    );
    const first = {
      id: ids.next(),
      accountId: s.account,
      lotId: lot,
      bookingId: booking,
      paymentId: null,
      amountMinor: 500_000n,
    };
    const second = { ...first, id: ids.next(), amountMinor: 177_000n };
    await inTx(s, (tx) => tx.credit.insertReservations!([first]));
    await inTx(s, (tx) => tx.credit.insertReservations!([second]));
    await inTx(s, (tx) => tx.credit.releaseReservations!([first.id], 'rejected'));
    expect(await inTx(s, (tx) => tx.credit.releasedReservationsOf!(booking))).toEqual([
      { ...first, reason: 'rejected' },
    ]);
    await inTx(s, (tx) => tx.credit.releaseReservations!([second.id], 'cancelled'));
    expect(await inTx(s, (tx) => tx.credit.releasedReservationsOf!(booking))).toEqual([
      { ...first, reason: 'rejected' },
      { ...second, reason: 'cancelled' },
    ]);
    expect(await inTx(s, (tx) => tx.credit.liveReservationsOf!(booking))).toEqual([]);
    expect(await inTx(s, (tx) => tx.credit.releasedReservationsOf!(booking), ids.next())).toEqual([]);
  });
});
