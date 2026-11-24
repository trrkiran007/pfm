import { InvoiceRunPoster, ReceivablesNotifier } from '@propsquare/application-receivables';
import { InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { RECEIVABLES_EVENT_SCHEMAS, RUN_EVENT_SCHEMAS } from '@propsquare/contracts';
import { FakeNotificationPort, UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

/**
 * I4 slice 6 (BIL-06 notifier, OQ-12, BR-COM-04, NFR-08): the resident notice of an issued invoice goes to the bill-to member
 * only, once per event; a vacant unit with no bill-to person sends nothing; a provider failure is retried by the queue and
 * records no inbox row. The events of the run and of the invoice are real outbox rows and parse with their schemas.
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

/** A property with an occupied unit (its occupant is a member) and a vacant unit, auto-posted on the invoice day. */
async function postedProperty() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const occupied = ids.next();
  const vacant = ids.next();
  const member = ids.next();
  const property: FakeProperty = {
    tenantId,
    propertyId,
    timezone: 'Asia/Kolkata',
    units: [flat(occupied, ids.next(), TYPE), flat(vacant, ids.next(), TYPE)],
    occupants: { [occupied]: member },
    members: [{ id: member, name: 'Resident', status: 'active' }],
  };
  await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units: [occupied, vacant] });
  const clock = new FixedClock(KOLKATA_FIRST);
  const fakes = fakeParties([property]);
  const deps = receivablesDepsFor(db, clock, fakes);
  await new InvoiceRunScheduler(deps).runTenant(tenantId, 'req-notify');
  const poster = new InvoiceRunPoster({
    uow: deps.uow,
    ids: deps.ids,
    clock,
    properties: deps.properties,
    parties: { members: async (t, p, ids2) => fakes.parties.members(t, p, ids2) },
  });
  const posts = (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, aggregate_id, payload FROM receivables.outbox_event
        WHERE type = 'receivables.invoice-run.post-requested.v1' AND property_id = $1`,
      [propertyId],
    )
  ).rows;
  for (const r of posts)
    await poster.postRequested({
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      runId: r.aggregate_id,
      eventId: r.id,
      requestedBy: r.payload.requestedBy,
      requestId: r.id,
    });
  return { tenantId, propertyId, occupied, vacant, member, deps };
}

async function postedEvents(propertyId: string) {
  return (
    await db.superPool.query(
      `SELECT id, tenant_id, property_id, type, payload FROM receivables.outbox_event
        WHERE type = 'receivables.invoice.posted.v1' AND property_id = $1 ORDER BY occurred_at, id`,
      [propertyId],
    )
  ).rows as { id: string; tenant_id: string; property_id: string; type: string; payload: { invoiceId: string } }[];
}

describe('BIL-06 notifier: the resident is told an invoice is issued (OQ-12, BR-COM-04)', () => {
  it('BIL-06: Given an occupied unit and a vacant unit posted on the invoice day, When each invoice.posted event is handled, Then only the occupant is notified, once', async () => {
    const p = await postedProperty();
    const port = new FakeNotificationPort(ids);
    const notifier = new ReceivablesNotifier({ uow: p.deps.uow, notifications: port });
    for (const e of await postedEvents(p.propertyId))
      await notifier.handleInvoicePosted({
        eventId: e.id,
        tenantId: e.tenant_id,
        propertyId: e.property_id,
        payload: { invoiceId: e.payload.invoiceId },
      });
    const sent = port.deliveries({ tenantId: p.tenantId });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.recipientMemberId).toBe(p.member);
    expect(sent[0]!.templateKey).toBe('receivables.invoice.issued');
    expect(Object.values(sent[0]!.data).every((v) => typeof v !== 'string' || !/@|\bResident\b/.test(v))).toBe(true);
  });

  it('BIL-06: Given an invoice event handled twice, When the second delivery arrives, Then one message exists (inbox dedupe)', async () => {
    const p = await postedProperty();
    const port = new FakeNotificationPort(ids);
    const notifier = new ReceivablesNotifier({ uow: p.deps.uow, notifications: port });
    const events = await postedEvents(p.propertyId);
    for (const e of [...events, ...events])
      await notifier.handleInvoicePosted({
        eventId: e.id,
        tenantId: e.tenant_id,
        propertyId: e.property_id,
        payload: { invoiceId: e.payload.invoiceId },
      });
    expect(port.deliveries({ tenantId: p.tenantId })).toHaveLength(1);
  });

  it('BIL-06: Given a provider that fails, When the event is handled, Then the handler throws and records no inbox row, so the queue retries it and the retry sends once', async () => {
    const p = await postedProperty();
    const events = await postedEvents(p.propertyId);
    const failing = {
      send: async () => {
        throw new Error('provider unavailable');
      },
    };
    const failed = new ReceivablesNotifier({ uow: p.deps.uow, notifications: failing });
    const e = events[0]!;
    const input = {
      eventId: e.id,
      tenantId: e.tenant_id,
      propertyId: e.property_id,
      payload: { invoiceId: e.payload.invoiceId },
    };
    for (let attempt = 0; attempt < 4; attempt++) await expect(failed.handleInvoicePosted(input)).rejects.toThrow();
    const port = new FakeNotificationPort(ids);
    const ok = new ReceivablesNotifier({ uow: p.deps.uow, notifications: port });
    expect(await ok.handleInvoicePosted(input)).toBe('sent');
    expect(await ok.handleInvoicePosted(input)).toBe('duplicate');
    expect(port.deliveries({ tenantId: p.tenantId })).toHaveLength(1);
  });

  it('BIL-06: Given the outbox rows of the run and of the invoices, When they are parsed with their contract schemas, Then each parses and carries ids, dates and paise only', async () => {
    const p = await postedProperty();
    const rows = (
      await db.superPool.query(
        `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1 AND type = ANY($2::text[])`,
        [p.propertyId, ['receivables.invoice.posted.v1', 'receivables.invoice-run.post-requested.v1']],
      )
    ).rows as { type: string; payload: Record<string, unknown> }[];
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) {
      const schema =
        (RECEIVABLES_EVENT_SCHEMAS as Record<string, { parse: (v: unknown) => unknown }>)[r.type] ??
        (RUN_EVENT_SCHEMAS as Record<string, { parse: (v: unknown) => unknown }>)[r.type];
      expect(schema, r.type).toBeDefined();
      expect(() => schema!.parse(r.payload)).not.toThrow();
    }
  });
});
