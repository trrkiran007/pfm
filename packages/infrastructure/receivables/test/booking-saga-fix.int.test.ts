import type { ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 4 fix pass over PostgreSQL (migrations 0098 and 0099; F3, F4, F5, F13, F16): the closed marker of a booking closed
 * before confirmation (append-only, once, forced RLS) and the booking lock that serialises it with a credit reservation; the
 * release reason `reversed`; whether a booking ever had a reservation; an opening lot's remainder net of live reservations; the
 * booking charge guard on every snapshot column; the reservation append-only trigger for a writer other than ps_app.
 * Earlier slice 4 header (migrations 0095 to 0097; OQ-212, OQ-213, OQ-229, OQ-247, AMN-04, BR-BIL-05, BR-MNY-03, NFR-08).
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

const snapshot = (s: Seed, booking: string) => ({
  bookingId: booking,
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
});

const reserve = async (
  s: Seed,
  lotId: string,
  booking: string,
  amountMinor: bigint,
  paymentId: string | null = null,
) => {
  const id = ids.next();
  await inTx(s, (tx) =>
    tx.credit.insertReservations!([{ id, accountId: s.account, lotId, bookingId: booking, paymentId, amountMinor }]),
  );
  return id;
};

describe('OQ-262 / F3 the closed marker of a booking (migration 0098)', () => {
  it('OQ-262: a booking is closed once (a second close keeps the first), read by its booking only; append-only for ps_app', async () => {
    const s = await seed();
    const booking = ids.next();
    expect(await inTx(s, (tx) => tx.bookingCharges!.isClosed(booking))).toBe(false);
    await inTx(s, (tx) => tx.bookingCharges!.close(booking, 'expired'));
    await inTx(s, (tx) => tx.bookingCharges!.close(booking, 'cancelled'));
    expect(await inTx(s, (tx) => tx.bookingCharges!.isClosed(booking))).toBe(true);
    expect(await inTx(s, (tx) => tx.bookingCharges!.isClosed(ids.next()))).toBe(false);
    const { rows } = await db.superPool.query(`SELECT reason FROM receivables.booking_closure WHERE booking_id = $1`, [
      booking,
    ]);
    expect(rows).toEqual([{ reason: 'expired' }]);
    expect(
      await asApp(s, `UPDATE receivables.booking_closure SET reason = 'rejected' WHERE booking_id = $1`, [booking]),
    ).not.toBeNull();
    expect(await asApp(s, `DELETE FROM receivables.booking_closure WHERE booking_id = $1`, [booking])).toBe('42501');
    expect(
      await codeOf(
        db.superPool.query(`UPDATE receivables.booking_closure SET reason = 'rejected' WHERE booking_id = $1`, [
          booking,
        ]),
      ),
    ).not.toBeNull();
  });

  it('NFR-08: the marker is under forced RLS: another tenant or property neither reads it nor is closed by it', async () => {
    const s = await seed();
    const booking = ids.next();
    await inTx(s, (tx) => tx.bookingCharges!.close(booking, 'expired'));
    expect(await inTx(s, (tx) => tx.bookingCharges!.isClosed(booking), ids.next())).toBe(false);
    expect(await inTx(s, (tx) => tx.bookingCharges!.isClosed(booking), s.property, ids.next())).toBe(false);
    const { rows } = await db.superPool.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'receivables.booking_closure'::regclass`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    expect(
      await codeOf(
        db.superPool.query(
          `INSERT INTO receivables.booking_closure (id, tenant_id, property_id, booking_id, reason) VALUES ($1,$2,$3,$4,'other')`,
          [ids.next(), s.tenant, s.property, ids.next()],
        ),
      ),
    ).toBe('23514');
  });

  it('OQ-262: the booking lock serialises two transactions of one booking (the second waits for the first to end)', async () => {
    const s = await seed();
    const booking = ids.next();
    const order: string[] = [];
    let held!: () => void;
    const first = new Promise<void>((r) => (held = r));
    const t1 = inTx(s, async (tx) => {
      await tx.bookingCharges!.lockBooking(booking);
      order.push('t1 locked');
      held();
      await new Promise((r) => setTimeout(r, 300));
      order.push('t1 ends');
    });
    await Promise.race([first, t1]);
    const t2 = inTx(s, async (tx) => {
      await tx.bookingCharges!.lockBooking(booking);
      order.push('t2 locked');
    });
    const t3 = inTx(s, async (tx) => {
      await tx.bookingCharges!.lockBooking(ids.next());
      order.push('other booking locked');
    });
    await Promise.all([t1, t2, t3]);
    expect(order.indexOf('t2 locked')).toBeGreaterThan(order.indexOf('t1 ends'));
    expect(order.indexOf('other booking locked')).toBeLessThan(order.indexOf('t1 ends'));
  });
});

describe('OQ-217 / F4 / F13 reservations: the reversed release, and whether a booking ever had one (migration 0099)', () => {
  it('OQ-217 / F4: a reservation is released with reason reversed, once', async () => {
    const s = await seed();
    const l = await lot(s, 677_000n);
    const booking = ids.next();
    const r = await reserve(s, l, booking, 677_000n, ids.next());
    await inTx(s, (tx) => tx.credit.releaseReservations!([r], 'reversed'));
    const { rows } = await db.superPool.query(
      `SELECT release_reason FROM receivables.advance_reservation WHERE releases_id = $1`,
      [r],
    );
    expect(rows).toEqual([{ release_reason: 'reversed' }]);
    expect(await inTx(s, (tx) => tx.credit.liveReservationsOf!(booking))).toEqual([]);
    expect(await codeOf(inTx(s, (tx) => tx.credit.releaseReservations!([r], 'reversed')))).not.toBeNull();
    const again = await db.superPool.query(`SELECT 1 FROM receivables.advance_reservation WHERE releases_id = $1`, [r]);
    expect(again.rows).toHaveLength(1);
  });

  it('R14 / F13: a booking had a reservation from its first reserve row on, released or not; another booking had none', async () => {
    const s = await seed();
    const l = await lot(s, 677_000n);
    const booking = ids.next();
    expect(await inTx(s, (tx) => tx.credit.anyReservationOf!(booking))).toBe(false);
    const r = await reserve(s, l, booking, 600_000n);
    expect(await inTx(s, (tx) => tx.credit.anyReservationOf!(booking))).toBe(true);
    await inTx(s, (tx) => tx.credit.releaseReservations!([r], 'unplaced'));
    expect(await inTx(s, (tx) => tx.credit.anyReservationOf!(booking))).toBe(true);
    expect(await inTx(s, (tx) => tx.credit.anyReservationOf!(ids.next()))).toBe(false);
    expect(await inTx(s, (tx) => tx.payments.anyBookingOrder!(booking))).toBe(false);
  });
});

describe('OQ-74 / F5 an advance lot read for its reversal is net of live reservations', () => {
  it('OQ-74 / F5: getLot answers the remainder net of a live reservation, and the whole lot again once it is released', async () => {
    const s = await seed();
    const l = await lot(s, 500_000n);
    const r = await reserve(s, l, ids.next(), 200_000n);
    expect((await inTx(s, (tx) => tx.credit.getLot(l)))?.remainingMinor).toBe(300_000n);
    await inTx(s, (tx) => tx.credit.releaseReservations!([r], 'expired'));
    expect((await inTx(s, (tx) => tx.credit.getLot(l)))?.remainingMinor).toBe(500_000n);
  });
});

describe('F16 the snapshot guard and the append-only trigger (mutants M6, M11)', () => {
  it.each([
    ['collecting_entity_id', () => ids.next()],
    ['account_id', () => ids.next()],
    ['hsn_sac', () => '998599'],
  ])(
    'OQ-229 / M6: ps_app cannot change the snapshot column %s (check_violation from the guard)',
    async (column, value) => {
      const s = await seed();
      const booking = ids.next();
      await inTx(s, (tx) => tx.bookingCharges!.insertIfAbsent(snapshot(s, booking)));
      expect(
        await asApp(s, `UPDATE receivables.booking_charge SET ${column} = $2 WHERE booking_id = $1`, [
          booking,
          value(),
        ]),
      ).toBe('23514');
    },
  );

  it('BR-MNY-03 / M11: a reservation row is append-only for every writer: a superuser update or delete is refused by the trigger', async () => {
    const s = await seed();
    const l = await lot(s, 100_000n);
    const r = await reserve(s, l, ids.next(), 100_000n);
    expect(
      await codeOf(
        db.superPool.query(`UPDATE receivables.advance_reservation SET amount_minor = 1 WHERE id = $1`, [r]),
      ),
    ).not.toBeNull();
    expect(
      await codeOf(db.superPool.query(`DELETE FROM receivables.advance_reservation WHERE id = $1`, [r])),
    ).not.toBeNull();
    const { rows } = await db.superPool.query(
      `SELECT amount_minor::text AS a FROM receivables.advance_reservation WHERE id = $1`,
      [r],
    );
    expect(rows).toEqual([{ a: '100000' }]);
  });
});

describe('F16 the booking invoice lookup and the round-off bound (mutants Q4, M8)', () => {
  it('AMN-04 / mutant Q4: a cancelled booking invoice is not the live invoice of its booking', async () => {
    const s = await seed();
    const booking = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, number_series_id, sequence_no, financial_year,
         collecting_entity_id, entity_legal_name, source, status, issue_date, due_date, subtotal_minor, tax_minor,
         round_off_minor, total_minor, amount_paid_minor, previous_balance_minor, number, booking_reference, cancelled_at,
         cancel_reason)
       VALUES ($1,$2,$3,$4,$5,7001,2026,$6,'Synthetic Entity','booking','cancelled','2026-12-01','2026-12-16',500000,0,0,500000,0,0,
               'INV/2627/007001',$7,now(),'Synthetic')`,
      [ids.next(), s.tenant, s.property, s.account, s.series, s.entity, booking],
    );
    expect(await inTx(s, (tx) => tx.invoices.liveOfBooking!(booking))).toBeNull();
  });

  it.each([-50n, 99n, -99n])(
    'BR-MNY-02 / OQ-257 / mutant M8: a snapshot round-off of %s paise is refused (bound -49..+50)',
    async (r) => {
      const s = await seed();
      const row = { ...snapshot(s, ids.next()), roundOffMinor: r, totalMinor: 677_000n + r };
      expect(await codeOf(inTx(s, (tx) => tx.bookingCharges!.insertIfAbsent(row)))).not.toBeNull();
    },
  );
});
