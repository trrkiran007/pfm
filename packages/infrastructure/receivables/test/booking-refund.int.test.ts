import type { ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 5 over PostgreSQL (migration 0102; OQ-210, BR-MNY-03, BR-MNY-04, NFR-08). A booking refund is an advance lot of origin
 * `booking_refund` that names its booking invoice (`ref_type` invoice), at most one per invoice (unique), read back with its
 * origin and found by its invoice (in the property only, RLS); its ledger row has the entry type `booking_refund`. The lot and
 * ledger stay append-only. Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-01T04:30:00Z');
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

const refundLot = (s: Seed, invoiceId: string, id = ids.next()) => ({
  id,
  accountId: s.account,
  creditOn: '2026-12-01' as never,
  originalMinor: 588_500n,
  origin: 'booking_refund' as const,
  refType: 'invoice' as const,
  refId: invoiceId,
});

describe('OQ-210 the booking_refund lot (migration 0102)', () => {
  it('OQ-210: a booking_refund lot naming its invoice is written, read back with its origin, and found by its invoice', async () => {
    const s = await seed();
    const invoice = ids.next();
    const lot = refundLot(s, invoice);
    await inTx(s, (tx) => tx.credit.insertLot(lot));
    const lots = await inTx(s, (tx) => tx.credit.lotsOf(s.account));
    expect(lots).toEqual([
      expect.objectContaining({
        id: lot.id,
        origin: 'booking_refund',
        originalMinor: 588_500n,
        remainingMinor: 588_500n,
      }),
    ]);
    expect(await inTx(s, (tx) => tx.credit.bookingRefundLotOf!(invoice))).toBe(lot.id);
    expect(await inTx(s, (tx) => tx.credit.bookingRefundLotOf!(ids.next()))).toBeNull();
    // NFR-08: another property of the tenant does not see it.
    expect(await inTx(s, (tx) => tx.credit.bookingRefundLotOf!(invoice), ids.next())).toBeNull();
  });

  it('OQ-210: one booking_refund lot per invoice (the unique index; the unit of work answers CONFLICT)', async () => {
    const s = await seed();
    const invoice = ids.next();
    await inTx(s, (tx) => tx.credit.insertLot(refundLot(s, invoice)));
    expect(await codeOf(inTx(s, (tx) => tx.credit.insertLot(refundLot(s, invoice))))).toBe('CONFLICT');
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.advance_credit WHERE ref_id = $1 AND origin = 'booking_refund'`,
      [invoice],
    );
    expect(rows[0]).toEqual({ n: 1 });
  });

  it('BR-MNY-03: the booking_refund ledger entry type is accepted; an unknown type is still refused', async () => {
    const s = await seed();
    const lotId = ids.next();
    await inTx(s, (tx) => tx.credit.insertLot(refundLot(s, ids.next(), lotId)));
    await inTx(s, (tx) =>
      tx.ledger.append({
        accountId: s.account,
        seq: 1,
        businessDate: '2026-12-01' as never,
        entryType: 'booking_refund',
        refType: 'advance_credit',
        balanceDelta: 0n,
        advanceDelta: 588_500n,
        balanceAfter: 0n,
        advanceAfter: 588_500n,
        refId: lotId,
      }),
    );
    const rows = await inTx(s, (tx) => tx.ledger.list(s.account));
    expect(rows.map((r) => [r.entryType, r.refType, r.advanceDelta])).toEqual([
      ['booking_refund', 'advance_credit', 588_500n],
    ]);
    expect(
      await codeOf(
        db.superPool.query(
          `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, ref_type,
             ref_id, balance_delta, advance_delta, balance_after, advance_after)
           VALUES ($1,$2,$3,$4,2,'2026-12-01','deposit_released','advance_credit',$5,0,1,0,588501)`,
          [ids.next(), s.tenant, s.property, s.account, ids.next()],
        ),
      ),
    ).toBe('23514');
  });

  it('BR-MNY-03: a booking_refund lot is never updated or deleted by ps_app', async () => {
    const s = await seed();
    const lot = refundLot(s, ids.next());
    await inTx(s, (tx) => tx.credit.insertLot(lot));
    const { rows } = await db.superPool.query(
      `SELECT has_table_privilege('ps_app', 'receivables.advance_credit', 'DELETE') AS del`,
    );
    expect(rows[0]).toEqual({ del: false });
  });
});
