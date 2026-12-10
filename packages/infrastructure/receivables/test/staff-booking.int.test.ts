import type { PaymentRow, ReceivablesTx } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 6 over PostgreSQL (migration 0105; BKG-06, OQ-214, BR-PAY-02, BR-MNY-03, NFR-08). An offline payment may now name a
 * booking (`purpose = booking` with its `booking_reference`), as an online booking order does; every other offline payment keeps
 * neither (0066 as before), and an offline payment still carries none of the gateway or order columns. One offline payment per
 * booking (a partial unique index, the race guard of the idempotent command). The repository reads the offline payment of a
 * booking and, batched, the offline payment, receipt and live booking invoice of bookings (ids only). Synthetic values only.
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
  account: string;
}

async function seed(): Promise<Seed> {
  const s = { tenant: ids.next(), property: ids.next(), entity: ids.next(), account: ids.next() };
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
    [s.entity, s.tenant, s.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [s.account, s.tenant, s.property, ids.next()],
  );
  return s;
}

const inTx = <T>(s: Seed, fn: (tx: ReceivablesTx) => Promise<T>, property = s.property, tenant = s.tenant) =>
  uow().run({ tenantId: tenant, propertyId: property, userId: null }, fn);

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string }; error?: { code?: string }; message?: string };
    // The unit of work maps a storage refusal it does not name to an error stating the SQLSTATE and the constraint.
    const mapped = /storage failure \((\d{5})/.exec(x.message ?? '')?.[1];
    return x.code ?? x.cause?.code ?? x.error?.code ?? mapped ?? 'unknown';
  }
};

const offline = (s: Seed, over: Partial<PaymentRow> = {}): PaymentRow => ({
  id: ids.next(),
  tenantId: s.tenant,
  propertyId: s.property,
  accountId: s.account,
  collectingEntityId: s.entity,
  channel: 'offline',
  mode: 'cash',
  state: 'success',
  amountMinor: 677_000n,
  paymentDate: '2026-12-01' as LocalDate,
  reference: null,
  bankName: null,
  instrumentUploadKey: null,
  recordedBy: ids.next(),
  cashLimitMinor: 2_000_000n,
  backdateLimitDays: 30,
  manualAllocation: null,
  purpose: 'booking',
  bookingReference: ids.next(),
  postedAt: NOW,
  createdAt: NOW,
  version: 1,
  ...over,
});

describe('OQ-214 an offline payment may name a booking (migration 0105)', () => {
  it.each(['cash', 'bank_transfer', 'upi', 'demand_draft'] as const)(
    'OQ-214: an offline %s payment with purpose booking and its reference is stored and read back as the booking’s offline payment',
    async (mode) => {
      const s = await seed();
      const row = offline(s, { mode });
      await inTx(s, (tx) => tx.payments.insert(row));
      const found = await inTx(s, (tx) => tx.payments.offlineBookingPayment!(row.bookingReference!));
      expect(found).toMatchObject({ id: row.id, channel: 'offline', mode, purpose: 'booking' });
      expect(found?.bookingReference).toBe(row.bookingReference);
    },
  );

  it('OQ-214: an offline payment without a booking keeps neither purpose nor reference (0066 as before)', async () => {
    const s = await seed();
    await inTx(s, (tx) => tx.payments.insert(offline(s, { purpose: null, bookingReference: null })));
    for (const over of [
      { purpose: 'booking', bookingReference: null },
      { purpose: 'invoices', bookingReference: null },
      { purpose: null, bookingReference: ids.next() },
      { openedBy: 'staff' },
    ] as Partial<PaymentRow>[])
      expect(await codeOf(inTx(s, (tx) => tx.payments.insert(offline(s, over)))), JSON.stringify(over)).toBe('23514');
  });

  it('BR-PAY-02 / OQ-214: one offline payment per booking (a second is refused by the unique index, CONFLICT through the unit of work)', async () => {
    const s = await seed();
    const first = offline(s);
    await inTx(s, (tx) => tx.payments.insert(first));
    expect(
      await codeOf(inTx(s, (tx) => tx.payments.insert(offline(s, { bookingReference: first.bookingReference })))),
    ).toBe('CONFLICT');
  });

  it('OQ-214 (fix F13, M6): a booking reference without the booking purpose is refused NULL-safely, online too (0105)', async () => {
    const s = await seed();
    const credential = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.gateway_credential (id, tenant_id, property_id, collecting_entity_id, key_id, kek_version,
         wrapped_dek, key_secret_sealed, webhook_secret_sealed)
       VALUES ($1, $2, $3, $4, 'rzp_test_SYNTHM6', 1, '\\x01', '\\x02', '\\x03')`,
      [credential, s.tenant, s.property, s.entity],
    );
    const online = (over: Partial<PaymentRow>) =>
      offline(s, {
        channel: 'online',
        mode: 'online',
        state: 'initiated',
        postedAt: null,
        gatewayCredentialId: credential,
        gatewayOrderId: `order_SYNTH${ids.next().slice(-12)}`,
        cashLimitMinor: null,
        backdateLimitDays: null,
        ...over,
      });
    // The 0066 check (purpose = 'booking') is satisfied by a NULL purpose; the 0105 check is what refuses it.
    const refused = await inTx(s, (tx) =>
      tx.payments.insert(online({ purpose: null, bookingReference: ids.next() })),
    ).then(
      () => 'stored',
      (e: unknown) => String((e as Error).message),
    );
    expect(refused).toMatch(/23514.*payment_booking_reference_names_booking/);
    await inTx(s, (tx) => tx.payments.insert(online({ purpose: 'booking', bookingReference: ids.next() })));
  });

  it('BR-MNY-03: the booking of an offline payment is fixed for every role, the owner included (the 0066 guard)', async () => {
    const s = await seed();
    const row = offline(s);
    await inTx(s, (tx) => tx.payments.insert(row));
    expect(
      await codeOf(
        db.superPool.query(`UPDATE receivables.payment SET booking_reference = $2 WHERE id = $1`, [row.id, ids.next()]),
      ),
    ).toBe('23514');
  });
});

describe('API-08 / NFR-08 the payment references of bookings', () => {
  it('BKG-06: per booking id the offline payment (receipt and invoice when they exist); a booking with none is absent', async () => {
    const s = await seed();
    const row = offline(s);
    await inTx(s, (tx) => tx.payments.insert(row));
    const booking = row.bookingReference!;
    const other = ids.next();
    const refs = await inTx(s, (tx) => tx.payments.bookingRefsOf!([booking, other]));
    expect(refs.get(booking)).toEqual({ offlinePaymentId: row.id, receiptId: null, invoiceId: null });
    expect(refs.has(other)).toBe(false);
  });

  it('NFR-08: another tenant or another property reads no offline booking payment and no references', async () => {
    const s = await seed();
    const row = offline(s);
    await inTx(s, (tx) => tx.payments.insert(row));
    const booking = row.bookingReference!;
    expect(await inTx(s, (tx) => tx.payments.offlineBookingPayment!(booking), ids.next())).toBeNull();
    expect((await inTx(s, (tx) => tx.payments.bookingRefsOf!([booking]), s.property, ids.next())).size).toBe(0);
  });
});
