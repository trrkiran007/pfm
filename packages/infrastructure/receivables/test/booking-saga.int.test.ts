import type { ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 4 over PostgreSQL (migrations 0095 to 0097; OQ-212, OQ-213, OQ-229, OQ-247, AMN-04, BR-BIL-05, BR-MNY-03, NFR-08).
 * - Reservations (`receivables.advance_reservation`): append-only rows reserving (part of) a lot for a booking; every live
 *   reservation is subtracted from the lot's usable remainder in the same SQL (BR-BIL-05 postings and usable credit skip it); a
 *   reader naming a booking gets that booking's reserved part; a release is one row per reservation, once.
 * - The booking charge snapshot (`receivables.booking_charge`): written once per booking (a second write keeps the first),
 *   its money and parties fixed for every role, its settlement outcome writable.
 * - Booking invoices: `source = booking` names its booking and only it does; one non-cancelled invoice per booking; the
 *   reference is fixed once posted.
 * - One live online order per booking: the partial unique index of 0097.
 * Every new table: RLS enabled and forced, ps_app without DELETE. Synthetic values only.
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
  entity: string;
  series: string;
  account: string;
}

async function seed(): Promise<Seed> {
  const s = {
    tenant: ids.next(),
    property: ids.next(),
    entity: ids.next(),
    series: ids.next(),
    account: ids.next(),
  };
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
    [s.entity, s.tenant, s.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
     VALUES ($1,$2,$3,$4,'invoice',2026,'INV')`,
    [s.series, s.tenant, s.property, s.entity],
  );
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [s.account, s.tenant, s.property, ids.next()],
  );
  return s;
}

async function lot(s: Seed, minor: bigint, creditOn = '2026-11-01'): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
     VALUES ($1,$2,$3,$4,$5,$6,'payment_overpayment','payment',$7)`,
    [id, s.tenant, s.property, s.account, creditOn, minor.toString(), ids.next()],
  );
  return id;
}

const inTx = <T>(s: Seed, fn: (tx: ReceivablesTx) => Promise<T>, property = s.property, tenant = s.tenant) =>
  uow().run({ tenantId: tenant, propertyId: property, userId: null }, fn);

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string }; error?: { code?: string } };
    return x.code ?? x.cause?.code ?? x.error?.code ?? 'unknown';
  }
};

const asApp = (s: Seed, sql: string, params: unknown[]) =>
  codeOf(
    withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, (tx) =>
      tx.client.query(sql, params),
    ),
  );

describe('OQ-212 / OQ-213 reservations of advance credit (migration 0096)', () => {
  it('OQ-212 / BR-BIL-05: a live reservation is subtracted from the usable remainder in the same read; the booking it is for reads it as reserved', async () => {
    const s = await seed();
    const a = await lot(s, 100_000n, '2026-10-01');
    const b = await lot(s, 677_000n, '2026-11-30');
    const booking = ids.next();
    const payment = ids.next();
    const reservation = ids.next();
    await inTx(s, (tx) =>
      tx.credit.insertReservations!([
        {
          id: reservation,
          accountId: s.account,
          lotId: b,
          bookingId: booking,
          paymentId: payment,
          amountMinor: 677_000n,
        },
      ]),
    );
    const plain = (await inTx(s, (tx) => tx.credit.lotsOfMany([s.account]))).get(s.account)!;
    expect(plain.map((l) => [l.id, l.remainingMinor, l.reservedMinor ?? 0n])).toEqual([
      [a, 100_000n, 0n],
      [b, 0n, 0n],
    ]);
    const own = (await inTx(s, (tx) => tx.credit.lotsOfMany([s.account], { reservedFor: booking }))).get(s.account)!;
    expect(own.map((l) => [l.id, l.remainingMinor, l.reservedMinor])).toEqual([
      [a, 100_000n, 0n],
      [b, 0n, 677_000n],
    ]);
    expect(await inTx(s, (tx) => tx.credit.liveReservationsOf!(booking))).toEqual([
      {
        id: reservation,
        accountId: s.account,
        lotId: b,
        bookingId: booking,
        paymentId: payment,
        amountMinor: 677_000n,
      },
    ]);
  });

  it('OQ-213: a partial reservation leaves the rest of the lot usable; released, the whole lot is usable again and nothing is live', async () => {
    const s = await seed();
    const a = await lot(s, 500_000n);
    const booking = ids.next();
    const reservation = ids.next();
    await inTx(s, (tx) =>
      tx.credit.insertReservations!([
        { id: reservation, accountId: s.account, lotId: a, bookingId: booking, paymentId: null, amountMinor: 200_000n },
      ]),
    );
    expect((await inTx(s, (tx) => tx.credit.lotsOfMany([s.account]))).get(s.account)![0]!.remainingMinor).toBe(
      300_000n,
    );
    await inTx(s, (tx) => tx.credit.releaseReservations!([reservation], 'unplaced'));
    expect((await inTx(s, (tx) => tx.credit.lotsOfMany([s.account]))).get(s.account)![0]!.remainingMinor).toBe(
      500_000n,
    );
    expect(await inTx(s, (tx) => tx.credit.liveReservationsOf!(booking))).toEqual([]);
    expect(await codeOf(inTx(s, (tx) => tx.credit.releaseReservations!([reservation], 'cancelled')))).not.toBeNull();
  });

  it('BR-MNY-03: reservations are append-only for ps_app; a reservation names a lot of its own account', async () => {
    const s = await seed();
    const a = await lot(s, 100_000n);
    const reservation = ids.next();
    await inTx(s, (tx) =>
      tx.credit.insertReservations!([
        { id: reservation, accountId: s.account, lotId: a, bookingId: ids.next(), paymentId: null, amountMinor: 1n },
      ]),
    );
    expect(
      await asApp(s, `UPDATE receivables.advance_reservation SET amount_minor = 2 WHERE id = $1`, [reservation]),
    ).toBe('42501');
    expect(await asApp(s, `DELETE FROM receivables.advance_reservation WHERE id = $1`, [reservation])).toBe('42501');
    const other = await seed();
    expect(
      await codeOf(
        inTx(s, (tx) =>
          tx.credit.insertReservations!([
            {
              id: ids.next(),
              accountId: other.account,
              lotId: a,
              bookingId: ids.next(),
              paymentId: null,
              amountMinor: 1n,
            },
          ]),
        ),
      ),
    ).not.toBeNull();
  });

  it('NFR-08: another tenant or property reads no reservation; RLS is enabled and forced on both reservation tables', async () => {
    const s = await seed();
    const a = await lot(s, 100_000n);
    const booking = ids.next();
    await inTx(s, (tx) =>
      tx.credit.insertReservations!([
        { id: ids.next(), accountId: s.account, lotId: a, bookingId: booking, paymentId: null, amountMinor: 1n },
      ]),
    );
    expect(await inTx(s, (tx) => tx.credit.liveReservationsOf!(booking), ids.next())).toEqual([]);
    expect(await inTx(s, (tx) => tx.credit.liveReservationsOf!(booking), s.property, ids.next())).toEqual([]);
    const { rows } = await db.superPool.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid IN ('receivables.advance_reservation'::regclass, 'receivables.booking_charge'::regclass) ORDER BY relname`,
    );
    expect(rows).toEqual([
      { relname: 'advance_reservation', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'booking_charge', relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });
});

describe('OQ-229 the booking charge snapshot kept by Receivables (migration 0095)', () => {
  const snapshot = (s: Seed, bookingId: string, over: Record<string, unknown> = {}) => ({
    bookingId,
    accountId: s.account,
    collectingEntityId: s.entity,
    chargeHeadId: ids.next(),
    taxRateBp: 1800,
    hsnSac: '999652',
    lineDescription: 'Amenity booking',
    roundOffEnabled: true,
    feeMinor: 150_000n,
    taxMinor: 27_000n,
    depositMinor: 500_000n,
    roundOffMinor: 0n,
    totalMinor: 677_000n,
    ...over,
  });

  it('OQ-229: written once per booking (a second write keeps the first); awaiting until settled; the settlement is recorded', async () => {
    const s = await seed();
    const booking = ids.next();
    await inTx(s, (tx) => tx.bookingCharges!.insertIfAbsent(snapshot(s, booking)));
    await inTx(s, (tx) =>
      tx.bookingCharges!.insertIfAbsent(
        snapshot(s, booking, { feeMinor: 1n, totalMinor: 528_001n, taxMinor: 27_000n }),
      ),
    );
    const read = await inTx(s, (tx) => tx.bookingCharges!.get(booking));
    expect(read).toMatchObject({ feeMinor: 150_000n, totalMinor: 677_000n, settlement: 'awaiting', invoiceId: null });
    await inTx(s, (tx) =>
      tx.bookingCharges!.settle(booking, { settlement: 'not_postable', reason: 'snapshot_mismatch', invoiceId: null }),
    );
    expect(await inTx(s, (tx) => tx.bookingCharges!.get(booking))).toMatchObject({
      settlement: 'not_postable',
      settlementReason: 'snapshot_mismatch',
    });
    expect(await inTx(s, (tx) => tx.bookingCharges!.get(ids.next()))).toBeNull();
  });

  it('BR-MNY-03 / OQ-229: the money and parties of a snapshot never change; ps_app cannot delete it; its total is the sum', async () => {
    const s = await seed();
    const booking = ids.next();
    await inTx(s, (tx) => tx.bookingCharges!.insertIfAbsent(snapshot(s, booking)));
    expect(await asApp(s, `UPDATE receivables.booking_charge SET fee_minor = 1 WHERE booking_id = $1`, [booking])).toBe(
      '23514',
    );
    expect(await asApp(s, `DELETE FROM receivables.booking_charge WHERE booking_id = $1`, [booking])).toBe('42501');
    expect(
      await codeOf(inTx(s, (tx) => tx.bookingCharges!.insertIfAbsent(snapshot(s, ids.next(), { totalMinor: 1n })))),
    ).not.toBeNull();
  });
});

describe('AMN-04 booking invoices (migration 0095)', () => {
  async function invoice(s: Seed, over: Record<string, unknown> = {}): Promise<string> {
    const id = (over.id as string | undefined) ?? ids.next();
    const row = {
      id,
      tenant_id: s.tenant,
      property_id: s.property,
      account_id: s.account,
      number_series_id: s.series,
      sequence_no: Math.floor(Math.random() * 900_000) + 1,
      financial_year: 2026,
      collecting_entity_id: s.entity,
      entity_legal_name: 'Synthetic Entity',
      entity_tax_registration: null,
      source: 'booking',
      status: 'posted',
      issue_date: '2026-12-01',
      due_date: '2026-12-16',
      subtotal_minor: '500000',
      tax_minor: '0',
      round_off_minor: '0',
      total_minor: '500000',
      amount_paid_minor: '0',
      previous_balance_minor: '0',
      ...over,
    };
    (row as Record<string, unknown>).number = `INV/2627/${String(row.sequence_no).padStart(6, '0')}`;
    const keys = Object.keys(row);
    await db.superPool.query(
      `INSERT INTO receivables.invoice (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
      keys.map((k) => (row as Record<string, unknown>)[k]),
    );
    return id;
  }

  it('AMN-04: a booking invoice names its booking and is found by it; an ad-hoc invoice names none', async () => {
    const s = await seed();
    const booking = ids.next();
    const id = await invoice(s, { booking_reference: booking });
    expect((await inTx(s, (tx) => tx.invoices.liveOfBooking!(booking)))?.id).toBe(id);
    expect((await inTx(s, (tx) => tx.invoices.get(id)))?.bookingReference).toBe(booking);
    expect(await codeOf(invoice(s, { source: 'booking', booking_reference: null }))).toBe('23514');
    expect(await codeOf(invoice(s, { source: 'ad_hoc', booking_reference: ids.next() }))).toBe('23514');
  });

  it('AMN-04: one non-cancelled invoice per booking; a cancelled one does not count', async () => {
    const s = await seed();
    const booking = ids.next();
    await invoice(s, {
      booking_reference: booking,
      status: 'cancelled',
      cancelled_at: NOW,
      cancel_reason: 'Synthetic',
    });
    await invoice(s, { booking_reference: booking });
    expect(await codeOf(invoice(s, { booking_reference: booking }))).toBe('23505');
  });

  it('BR-MNY-03: the booking reference of a posted invoice never changes', async () => {
    const s = await seed();
    const id = await invoice(s, { booking_reference: ids.next() });
    expect(
      await asApp(s, `UPDATE receivables.invoice SET booking_reference = $2 WHERE id = $1`, [id, ids.next()]),
    ).not.toBeNull();
  });
});

describe('OQ-247 one live online order per booking (migration 0097)', () => {
  it('OQ-247: a partial unique index keeps one online booking order per booking (captures posted for review excluded)', async () => {
    const { rows } = await db.superPool.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'receivables' AND indexname = 'payment_one_live_booking_order'`,
    );
    expect(rows).toHaveLength(1);
    const def = rows[0].indexdef as string;
    expect(def).toMatch(/UNIQUE INDEX/);
    expect(def).toMatch(/booking_reference/);
    expect(def).toMatch(/purpose = 'booking'/);
    expect(def).toMatch(/channel = 'online'/);
    expect(def).toMatch(/capture_review IS NULL/);
  });
});
