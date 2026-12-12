import {
  InvoiceService,
  InvoiceRunPoster,
  OpeningService,
  ReceivablesNotifier,
  type ReceivablesTx,
  type ReceivablesUnitOfWork,
} from '@propsquare/application-receivables';
import { InvoiceRunScheduler } from '@propsquare/application-receivables/system-entry';
import { RECEIVABLES_EVENT_SCHEMAS, RUN_EVENT_SCHEMAS } from '@propsquare/contracts';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { UuidV7Generator } from '@propsquare/platform';
import { FixedClock, type Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import {
  fakeParties,
  flat,
  receivablesDepsFor,
  recordingRequests,
  seedBilling,
  type FakeProperty,
} from './support/receivables';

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
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the notifier writes a notice request to its outbox instead of calling a port.
    const sent: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(p.deps.uow, sent) });
    for (const e of await postedEvents(p.propertyId))
      await notifier.handleInvoicePosted({
        eventId: e.id,
        tenantId: e.tenant_id,
        propertyId: e.property_id,
        payload: { invoiceId: e.payload.invoiceId },
      });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.recipient).toEqual({ memberId: p.member });
    expect(sent[0]!.templateKey).toBe('receivables.invoice.issued');
    expect(Object.values(sent[0]!.data).every((v) => typeof v !== 'string' || !/@|\bResident\b/.test(v))).toBe(true);
  });

  it('BIL-06: Given an invoice event handled twice, When the second delivery arrives, Then one message exists (inbox dedupe)', async () => {
    const p = await postedProperty();
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the notifier writes a notice request to its outbox instead of calling a port.
    const sent: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(p.deps.uow, sent) });
    const events = await postedEvents(p.propertyId);
    for (const e of [...events, ...events])
      await notifier.handleInvoicePosted({
        eventId: e.id,
        tenantId: e.tenant_id,
        propertyId: e.property_id,
        payload: { invoiceId: e.payload.invoiceId },
      });
    expect(sent).toHaveLength(1);
  });

  it('BIL-06: Given a provider that fails, When the event is handled, Then the handler throws and records no inbox row, so the queue retries it and the retry sends once', async () => {
    const p = await postedProperty();
    const events = await postedEvents(p.propertyId);
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the provider's failure is dispatch's (BR-COM-04, communications-pipeline.int.test.ts);
    // here the notice request cannot be written, so the notifier's transaction rolls back with its inbox row.
    const failed = new ReceivablesNotifier({ uow: recordingRequests(p.deps.uow, [], () => true) });
    const e = events[0]!;
    const input = {
      eventId: e.id,
      tenantId: e.tenant_id,
      propertyId: e.property_id,
      payload: { invoiceId: e.payload.invoiceId },
    };
    for (let attempt = 0; attempt < 4; attempt++) await expect(failed.handleInvoicePosted(input)).rejects.toThrow();
    const sent: NotificationRequest[] = [];
    const ok = new ReceivablesNotifier({ uow: recordingRequests(p.deps.uow, sent) });
    expect(await ok.handleInvoicePosted(input)).toBe('sent');
    expect(await ok.handleInvoicePosted(input)).toBe('duplicate');
    expect(sent).toHaveLength(1);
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

  it('O4 (OQ-92): Given an opening import that posts dues to a member, When its invoice.posted events are handled, Then no invoice-issued notice is sent; an ad-hoc invoice to the same member still notifies', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const unit = ids.next();
    const member = ids.next();
    const fp: FakeProperty = {
      tenantId,
      propertyId,
      timezone: 'Asia/Kolkata',
      units: [flat(unit, ids.next(), TYPE)],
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
    const fakes = fakeParties([fp]);
    const deps = receivablesDepsFor(db, clock, fakes);
    const actor: Actor = {
      userId: ids.next(),
      sessionId: ids.next(),
      isPlatformAdmin: false,
      activeTenantId: tenantId,
      activePropertyId: propertyId,
      grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
    };
    const meta = { requestId: 'o4', ip: null, userAgent: null };
    const csv = 'kind,unitId,memberId,amountMinor,date\r\ndue,' + unit + ',,5000,2026-04-03\r\n';
    const imp = await new OpeningService(deps).importFile(
      actor,
      propertyId,
      csv,
      { dryRun: false },
      { fileHash: 'b'.repeat(64), idem: { key: ids.next(), requestHash: ids.next() } },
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
    const openingRows = (
      await db.superPool.query(
        `SELECT e.id, e.tenant_id, e.property_id, e.payload, i.bill_to_member_id
           FROM receivables.outbox_event e
           JOIN receivables.invoice i ON i.id = (e.payload->>'invoiceId')::uuid
          WHERE e.type = 'receivables.invoice.posted.v1' AND e.property_id = $1 AND i.source = 'opening'`,
        [propertyId],
      )
    ).rows as {
      id: string;
      tenant_id: string;
      property_id: string;
      payload: { invoiceId: string };
      bill_to_member_id: string | null;
    }[];
    expect(openingRows).toHaveLength(1);
    expect(openingRows[0]!.bill_to_member_id).toBe(member);
    // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): the notifier writes a notice request to its outbox instead of calling a port.
    const sent: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(deps.uow, sent) });
    for (const e of await postedEvents(propertyId))
      await notifier.handleInvoicePosted({
        eventId: e.id,
        tenantId: e.tenant_id,
        propertyId: e.property_id,
        payload: { invoiceId: e.payload.invoiceId },
      });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.recipient).toEqual({ memberId: member });
    expect(sent[0]!.data).toMatchObject({ invoiceId: (adHoc as { value: { body: { id: string } } }).value.body.id });
  });
});

describe('OQ-342 receivables notice request writer on PostgreSQL (contract-tester additions)', () => {
  it('OQ-342 / BIL-06: the request is written as receivables.notification.requested.v1 in the receivables outbox; when the transaction fails after the append, neither the request nor the inbox row survives', async () => {
    const p = await postedProperty();
    const events = await postedEvents(p.propertyId);
    const requestsOf = async () =>
      (
        await db.superPool.query<{ type: string; key: string }>(
          `SELECT type, payload->>'templateKey' AS key FROM receivables.outbox_event
            WHERE tenant_id = $1 AND type LIKE '%.notification.requested.v1'`,
          [p.tenantId],
        )
      ).rows;
    // The writer appends, then the transaction fails (as any later statement of the notifier could).
    const failAfterAppend = (uow: ReceivablesUnitOfWork): ReceivablesUnitOfWork =>
      new Proxy(uow, {
        get(target, prop, receiver) {
          if (prop === 'run')
            return <T>(scope: Parameters<ReceivablesUnitOfWork['run']>[0], fn: (tx: ReceivablesTx) => Promise<T>) =>
              target.run(scope, (tx) =>
                fn({
                  ...tx,
                  notifications: {
                    request: async (r) => {
                      await tx.notifications.request(r);
                      throw new Error('failed after the request was appended');
                    },
                  },
                }),
              );
          const v = Reflect.get(target, prop, receiver) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    const input = (e: (typeof events)[number]) => ({
      eventId: e.id,
      tenantId: e.tenant_id,
      propertyId: e.property_id,
      payload: { invoiceId: e.payload.invoiceId },
    });
    const failing = new ReceivablesNotifier({ uow: failAfterAppend(p.deps.uow) });
    for (const e of events) await failing.handleInvoicePosted(input(e)).catch(() => undefined);
    expect(await requestsOf()).toEqual([]);
    const ok = new ReceivablesNotifier({ uow: p.deps.uow });
    for (const e of events) await ok.handleInvoicePosted(input(e));
    expect(await requestsOf()).toEqual([
      { type: 'receivables.notification.requested.v1', key: 'receivables.invoice.issued' },
    ]);
  });
});
