import type { ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 8 over PostgreSQL (migration 0109; BKG-12, OQ-220, OQ-225, BR-MNY-03, BR-MNY-04, NFR-08). A released deposit is an
 * advance lot of origin `deposit_release` that names its booking invoice (`ref_type` invoice), at most one per invoice (unique),
 * found by its invoice in its property only (RLS); its ledger row has the entry type `deposit_released` and must name that lot on
 * its own account with the lot's amount (a trigger: no credit from nothing). Synthetic values only.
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

const entry = (s: Seed, refId: string, over: Record<string, unknown> = {}) => ({
  accountId: s.account,
  seq: 1,
  businessDate: '2026-12-01' as never,
  entryType: 'deposit_released' as const,
  refType: 'advance_credit' as const,
  balanceDelta: 0n,
  advanceDelta: 500_000n,
  balanceAfter: 0n,
  advanceAfter: 500_000n,
  refId,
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

  it('BR-MNY-04: a deposit_released ledger row naming its lot (same account and amount) is accepted and listed', async () => {
    const s = await seed();
    const l = lot(s, ids.next());
    await inTx(s, async (tx) => {
      await tx.credit.insertLot(l);
      await tx.ledger.append(entry(s, l.id));
    });
    const rows = await inTx(s, (tx) => tx.ledger.list(s.account));
    expect(rows.map((r) => [r.entryType, r.refType, r.refId, r.advanceDelta])).toEqual([
      ['deposit_released', 'advance_credit', l.id, 500_000n],
    ]);
  });

  it.each([
    ['names no lot', 'none'],
    ['names a booking_refund lot', 'refund'],
    ['names a lot of another account', 'other'],
    ['credits more than its lot', 'more'],
    ['refers to something other than its lot', 'reftype'],
  ] as const)(
    'BR-MNY-04: a deposit_released row that %s is refused (23514): no credit from nothing',
    async (_l, kind) => {
      const s = await seed();
      const otherAccount = ids.next();
      await db.superPool.query(
        `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
        [otherAccount, s.tenant, s.property, ids.next()],
      );
      const l =
        kind === 'refund'
          ? lot(s, ids.next(), { origin: 'booking_refund' })
          : kind === 'other'
            ? { ...lot(s, ids.next()), accountId: otherAccount }
            : lot(s, ids.next());
      await inTx(s, (tx) => tx.credit.insertLot(l));
      const refId = kind === 'none' ? ids.next() : l.id;
      const amount = kind === 'more' ? 500_001 : 500_000;
      const refType = kind === 'reftype' ? 'payment' : 'advance_credit';
      expect(
        await codeOf(
          db.superPool.query(
            `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, ref_type,
             ref_id, balance_delta, advance_delta, balance_after, advance_after)
           VALUES ($1,$2,$3,$4,1,'2026-12-01','deposit_released',$5,$6,0,$7,0,$7)`,
            [ids.next(), s.tenant, s.property, s.account, refType, refId, amount],
          ),
        ),
      ).toBe('23514');
    },
  );
});
