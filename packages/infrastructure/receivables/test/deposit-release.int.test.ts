import type { ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 8 over PostgreSQL (migration 0109; BKG-12, OQ-220, OQ-225, BR-MNY-03, BR-MNY-04, NFR-08). A released deposit is an
 * advance lot of origin `deposit_release` that names its booking invoice (`ref_type` invoice), at most one per invoice (unique),
 * found by its invoice in its property only (RLS). Its ledger type `deposit_released` (held back by 0110) is admitted again by
 * migration 0111 once the owner documented it in StatementLine.entryType (R32 / OQ-294): a row naming its own lot with the lot's
 * amount is accepted; one naming no lot, another account's lot or a different amount is refused by the 0109 trigger (23514).
 * Synthetic values only.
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

const lot = (
  s: Seed,
  invoiceId: string,
  over: Partial<{ id: string; origin: 'deposit_release' | 'booking_refund'; refType: 'invoice' | 'payment' }> = {},
) => ({
  id: ids.next(),
  accountId: s.account,
  creditOn: '2026-12-01' as never,
  originalMinor: 500_000n,
  origin: 'deposit_release' as 'deposit_release' | 'booking_refund',
  refType: 'invoice' as 'invoice' | 'payment',
  refId: invoiceId,
  ...over,
});

describe('BKG-12 / OQ-225 the deposit_release lot and its ledger row (migration 0109)', () => {
  it('BKG-12: a deposit_release lot naming its invoice is written, read back with its origin and found by its invoice in its property only', async () => {
    const s = await seed();
    const invoice = ids.next();
    const l = lot(s, invoice);
    await inTx(s, (tx) => tx.credit.insertLot(l));
    expect(await inTx(s, (tx) => tx.credit.lotsOf(s.account))).toEqual([
      expect.objectContaining({
        id: l.id,
        origin: 'deposit_release',
        originalMinor: 500_000n,
        remainingMinor: 500_000n,
      }),
    ]);
    expect(await inTx(s, (tx) => tx.credit.depositReleaseLotOf!(invoice))).toBe(l.id);
    expect(await inTx(s, (tx) => tx.credit.bookingRefundLotOf!(invoice))).toBeNull();
    expect(await inTx(s, (tx) => tx.credit.depositReleaseLotOf!(ids.next()))).toBeNull();
    // NFR-08: another property of the tenant does not see it.
    expect(await inTx(s, (tx) => tx.credit.depositReleaseLotOf!(invoice), ids.next())).toBeNull();
  });

  it('OQ-220: one deposit_release lot per invoice (unique; the unit of work answers CONFLICT); a booking_refund lot beside it is allowed', async () => {
    const s = await seed();
    const invoice = ids.next();
    await inTx(s, (tx) => tx.credit.insertLot(lot(s, invoice)));
    expect(await codeOf(inTx(s, (tx) => tx.credit.insertLot(lot(s, invoice))))).toBe('CONFLICT');
    expect(
      await codeOf(inTx(s, (tx) => tx.credit.insertLot(lot(s, invoice, { origin: 'booking_refund' })))),
    ).toBeNull();
  });

  it('OQ-225: a deposit_release lot must name an invoice (23514)', async () => {
    const s = await seed();
    expect(
      await codeOf(
        db.superPool.query(
          `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin,
             ref_type, ref_id) VALUES ($1,$2,$3,$4,'2026-12-01',500000,'deposit_release','payment',$5)`,
          [ids.next(), s.tenant, s.property, s.account, ids.next()],
        ),
      ),
    ).toBe('23514');
  });

  it('R32 / OQ-294 / BR-MNY-04: the deposit_released ledger type is admitted (0111) only for a row naming its own deposit_release lot with its amount; no lot, another account or a different amount is refused (23514)', async () => {
    const s = await seed();
    const l = lot(s, ids.next());
    await inTx(s, (tx) => tx.credit.insertLot(l));
    const row = (seq: number, account: string, refId: string, advance: number) =>
      db.superPool.query(
        `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, ref_type,
           ref_id, balance_delta, advance_delta, balance_after, advance_after)
         VALUES ($1,$2,$3,$4,$5,'2026-12-01','deposit_released','advance_credit',$6,0,$7,0,$7)`,
        [ids.next(), s.tenant, s.property, account, seq, refId, advance],
      );
    const other = { account: ids.next() };
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
      [other.account, s.tenant, s.property, ids.next()],
    );
    expect(await codeOf(row(1, s.account, ids.next(), 500_000))).toBe('23514');
    expect(await codeOf(row(1, s.account, l.id, 499_999))).toBe('23514');
    expect(await codeOf(row(1, other.account, l.id, 500_000))).toBe('23514');
    expect(await codeOf(row(1, s.account, l.id, 500_000))).toBeNull();
    const { rows } = await db.superPool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ledger_entry_entry_type_check'`,
    );
    expect(rows[0]!.def).toContain('deposit_released');
    expect(rows[0]!.def).toContain('booking_refund');
  });

  it('arch m1 / BR-MNY-04: one deposit_released ledger row per lot: a second row naming the same lot is refused (23505) by ledger_entry_ref_once (migration 0030: account, entry type, ref), which the 0109 trigger makes per lot', async () => {
    const s = await seed();
    const l = lot(s, ids.next());
    await inTx(s, (tx) => tx.credit.insertLot(l));
    const row = (seq: number) =>
      db.superPool.query(
        `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, ref_type,
           ref_id, balance_delta, advance_delta, balance_after, advance_after)
         VALUES ($1,$2,$3,$4,$5,'2026-12-01','deposit_released','advance_credit',$6,0,500000,0,$7)`,
        [ids.next(), s.tenant, s.property, s.account, seq, l.id, seq * 500_000],
      );
    expect(await codeOf(row(1))).toBeNull();
    const second = await row(2).then(
      () => null,
      (e: { code?: string; constraint?: string }) => [e.code, e.constraint],
    );
    expect(second).toEqual(['23505', 'ledger_entry_ref_once']);
    const { rows } = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE entry_type = 'deposit_released' AND ref_id = $1`,
      [l.id],
    );
    expect(rows[0]!.n).toBe('1');
  });
});
