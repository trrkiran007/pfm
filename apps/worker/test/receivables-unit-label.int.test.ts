import { InvoiceService, OpeningService } from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 7 (BIL-07, BR-BIL-03): every invoice carries the unit code of its posting as its unit label, whatever its source.
 * The label is the snapshot the document shows, so it is written by the posting itself (ad-hoc, run and opening alike).
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');

describe('BIL-07 unit label: the unit code at posting is the invoice snapshot (BR-BIL-03)', () => {
  it('BR-BIL-03: an opening due on a unit and an ad-hoc invoice on the same unit both store the unit code as unit_label', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const unit = ids.next();
    const member = ids.next();
    const fp: FakeProperty = {
      tenantId,
      propertyId,
      timezone: 'Asia/Kolkata',
      units: [flat(unit, ids.next(), TYPE, 'A-101')],
      occupants: { [unit]: member },
      members: [{ id: member, name: 'Resident', status: 'active' }],
    };
    const seeded = await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units: [] });
    await db.superPool.query(
      `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix, next_number)
       VALUES ($1,$2,$3,$4,'opening',2026,'OPN',1)`,
      [ids.next(), tenantId, propertyId, seeded.entityId],
    );
    const clock = new FixedClock(KOLKATA_FIRST);
    const deps = receivablesDepsFor(db, clock, fakeParties([fp]));
    const actor: Actor = {
      userId: ids.next(),
      sessionId: ids.next(),
      isPlatformAdmin: false,
      activeTenantId: tenantId,
      activePropertyId: propertyId,
      grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
    };
    const meta = { requestId: 'ul1', ip: null, userAgent: null };
    const csv = 'kind,unitId,memberId,amountMinor,date\r\ndue,' + unit + ',,5000,2026-04-03\r\n';
    const imp = await new OpeningService(deps).importFile(
      actor,
      propertyId,
      csv,
      { dryRun: false },
      { fileHash: 'c'.repeat(64), idem: { key: ids.next(), requestHash: ids.next() } },
      meta,
    );
    expect(imp.ok, JSON.stringify(imp)).toBe(true);
    const adHoc = await new InvoiceService(deps).create(
      actor,
      propertyId,
      { target: { unitId: unit }, lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 7000 }] },
      { key: ids.next(), requestHash: ids.next() },
      meta,
    );
    expect(adHoc.ok, JSON.stringify(adHoc)).toBe(true);
    const labels = (
      await db.superPool.query<{ source: string; unit_label: string | null }>(
        `SELECT source, unit_label FROM receivables.invoice WHERE property_id = $1 ORDER BY source`,
        [propertyId],
      )
    ).rows;
    expect(labels).toEqual([
      { source: 'ad_hoc', unit_label: 'A-101' },
      { source: 'opening', unit_label: 'A-101' },
    ]);
  });
});
