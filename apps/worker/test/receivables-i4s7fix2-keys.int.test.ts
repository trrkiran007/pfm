import { InvoiceService, invoicePdfKey } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startObjectStore, type WorkerObjectStore } from './support/object-store';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 7 fix 2, M1 (ADR-0008, CLAUDE.md 7): the stored PDF key of an invoice must name exactly the row's own tenant,
 * property and id. The database refuses any other key, even one that only has the right shape (a UUID of another tenant).
 */
let db: WorkerDb;
let objects: WorkerObjectStore;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const NOW = new Date('2026-11-30T19:00:00Z');

beforeAll(async () => {
  db = await startWorkerDb();
  objects = await startObjectStore();
}, 300_000);
afterAll(async () => {
  await objects?.stop();
  await db?.stop();
});

async function postedInvoice() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unit = ids.next();
  const member = ids.next();
  const fp: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: [flat(unit, ids.next(), TYPE, 'K-101')],
    occupants: { [unit]: member },
    members: [{ id: member, name: 'Key Test', status: 'active' }],
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'wait_for_approval', units: [unit] });
  const deps = receivablesDepsFor(db, new FixedClock(NOW), fakeParties([fp]));
  const actor: Actor = {
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
  const created = await new InvoiceService(deps).create(
    actor,
    propertyId,
    { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
    { key: ids.next(), requestHash: ids.next() },
    { requestId: 'fix2-keys', ip: null, userAgent: null },
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  const row = (
    await db.superPool.query<{ id: string }>(`SELECT id FROM receivables.invoice WHERE property_id = $1`, [propertyId])
  ).rows[0]!;
  return { tenantId, propertyId, invoiceId: row.id };
}

describe('M1 (ADR-0008) the invoice PDF key names exactly its own tenant, property and invoice', () => {
  it("M1: a key with the right shape but another tenant's UUID is refused by the database", async () => {
    const t = await postedInvoice();
    const other = ids.next();
    const forged = invoicePdfKey(other, t.propertyId, t.invoiceId);
    await expect(
      db.superPool.query(`UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1`, [t.invoiceId, forged]),
    ).rejects.toThrow(/check constraint/);
  });

  it('M1: a key that names another invoice of the same property is refused by the database', async () => {
    const t = await postedInvoice();
    const forged = invoicePdfKey(t.tenantId, t.propertyId, ids.next());
    await expect(
      db.superPool.query(`UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1`, [t.invoiceId, forged]),
    ).rejects.toThrow(/check constraint/);
  });

  it('M1: the key of the invoice itself is accepted', async () => {
    const t = await postedInvoice();
    const key = invoicePdfKey(t.tenantId, t.propertyId, t.invoiceId);
    await db.superPool.query(`UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1`, [t.invoiceId, key]);
    const { rows } = await db.superPool.query<{ pdf_key: string }>(
      `SELECT pdf_key FROM receivables.invoice WHERE id = $1`,
      [t.invoiceId],
    );
    expect(rows[0]!.pdf_key).toBe(key);
  });
});
