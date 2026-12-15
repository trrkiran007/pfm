import {
  DispatchService,
  IntakeService,
  type DeliveryDeps,
  type NoticeRequestInput,
} from '@propsquare/application-communications';
import { createPool, UuidV7Generator, type Pool } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailChannel, FakeWhatsAppChannel, PgCommunicationsDeliveryUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 9 (exit criterion 4; I7.md Tests, Concurrency): the two harness items the earlier slices covered only at a smaller
 * size, at the size I7.md names, against a real PostgreSQL with the fake email provider.
 * - Dispatch race: 20 dispatchers over 10,000 queued messages (every message delivered twice, adjacent, as an at-least-once queue
 *   may) → each message sent exactly once by the fake, all 10,000 `sent`, one `queued → sent` history row each.
 * - Duplicate events: 20 parallel deliveries of one request event → one notification, one message per external channel and one
 *   in-app item; one message.queued.v1.
 * The fan-out (7,500 x 2 with a crash), reminder replicas and the webhook storm are covered at full size by announcements, reminders
 * and callbacks int tests (the slice 9 report maps each item). Synthetic data only.
 */
let db: TestDb;
let wide: Pool;
const ids = new UuidV7Generator();
let now = new Date('2026-12-11T04:30:00.000Z');
const clock: Clock = { now: () => now };
const KEK = Buffer.alloc(32, 9);
const TENANT = ids.next();
const PROPERTY = ids.next();
const MEMBER = ids.next();
const INVOICE = ids.next();
const UNIT = ids.next();
const ALL_TYPES = ['invoice_posted', 'payment_received', 'booking_confirmed', 'staff_operational'];

/** Counts the provider calls per message reference (our message id). */
class CountingEmail extends FakeEmailChannel {
  readonly perReference = new Map<string, number>();
  override async send(m: Parameters<FakeEmailChannel['send']>[0]) {
    this.perReference.set(m.clientReference, (this.perReference.get(m.clientReference) ?? 0) + 1);
    return super.send(m);
  }
}

let email: CountingEmail;

function deps(pool: Pool): DeliveryDeps {
  return {
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool, kek: KEK, ids, clock }),
    ids,
    clock,
    jitter: () => 0,
    properties: {
      facts: async (tenantId, list) =>
        tenantId === TENANT && list.includes(PROPERTY)
          ? [
              {
                id: PROPERTY,
                name: 'Synthetic Meadows',
                status: 'active',
                timezone: 'Asia/Kolkata',
                notificationTypes: ALL_TYPES,
              },
            ]
          : [],
    },
    plans: { enabledChannels: async () => ['in_app', 'email', 'whatsapp'], monthlyNotificationLimit: async () => null },
    members: {
      getMembers: async (tenantId, _p, list) =>
        tenantId === TENANT && list.includes(MEMBER)
          ? [{ id: MEMBER, name: 'Synthetic Resident', email: 'resident@example.test', mobile: null, status: 'active' }]
          : [],
    },
    userContacts: { contacts: async () => new Map() },
    staffNames: { displayNames: async () => new Map() },
    staff: { withPermission: async () => [] },
    consent: { hasConsent: async () => false, consentedUsers: async () => new Set<string>() },
    display: {
      invoices: async (_t, _p, list) =>
        list.includes(INVOICE)
          ? [
              {
                id: INVOICE,
                number: 'SY/2026-27/000009',
                totalMinor: '1250000',
                balanceMinor: '1250000',
                dueDate: '2026-12-15',
                unitId: UNIT,
              },
            ]
          : [],
      receipts: async () => [],
      payments: async () => [],
      bookings: async () => [],
      unitCodes: async (_t, _p, list) => new Map(list.includes(UNIT) ? [[UNIT, 'A-101'] as const] : []),
      tenantName: async () => 'Synthetic Estates',
    },
    email,
    whatsapp: new FakeWhatsAppChannel(),
    backfill: { isDone: async () => true, schedule: async () => undefined },
    invoiceStatus: { forInvoices: async (_t, _p, list) => list.map((invoiceId) => ({ invoiceId, state: 'posted' })) },
    monitor: { count: () => undefined, alert: () => undefined },
    webBaseUrl: 'https://app.propsquare.test',
  };
}

const request = (eventId: string): NoticeRequestInput => ({
  eventId,
  eventType: 'receivables.notification.requested.v1',
  tenantId: TENANT,
  propertyId: PROPERTY,
  request: {
    templateKey: 'receivables.invoice.issued',
    idempotencyKey: eventId,
    recipient: { kind: 'member', memberId: MEMBER },
    channel: null,
    unitId: null,
    data: { invoiceId: INVOICE, dueDate: '2026-12-15', totalMinor: '1250000' },
  },
});

const superRows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.superPool.query<T>(sql, params)).rows;

/** Runs `work` over `items` with `lanes` concurrent workers pulling from one shared cursor. */
async function lanes<T>(items: readonly T[], count: number, work: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const item = items[next++] as T;
        await work(item);
      }
    }),
  );
}

beforeAll(async () => {
  db = await startDb();
  // 20 dispatchers need 20 connections at once; the support pools stop at 8. Same role (ps_app) and database.
  const cs = (db.appPool as unknown as { options: { connectionString: string } }).options.connectionString;
  wide = createPool({ connectionString: cs, max: 24, applicationName: 'propsquare-infra-test-wide' });
  wide.on('error', () => undefined);
  email = new CountingEmail();
}, 240_000);

afterAll(async () => {
  await wide?.end().catch(() => undefined);
  await db?.stop();
});

describe('I7 exit criterion 4 @concurrency harness at the I7.md size', () => {
  it('BR-COM-02 @concurrency: 20 parallel deliveries of one request event give one notification, one email, one in-app item and one message.queued.v1', async () => {
    const eventId = ids.next();
    const settle = (rounds: number) =>
      Promise.allSettled(Array.from({ length: rounds }, () => new IntakeService(deps(wide)).handle(request(eventId))));
    const first = await settle(20);
    // At-least-once: a delivery that lost a race may fail and is redelivered by the queue; the redelivery is a duplicate.
    const failed = first.filter((r) => r.status === 'rejected').length;
    const again = await settle(failed);
    expect(again.every((r) => r.status === 'fulfilled')).toBe(true);
    // Exactly one delivery writes; every other one writes nothing (an inbox duplicate, or a lost insert race).
    const wrote = [...first, ...again].filter(
      (r) => r.status === 'fulfilled' && (r.value as { notifications: number }).notifications > 0,
    );
    expect(wrote).toHaveLength(1);
    expect((wrote[0] as PromiseFulfilledResult<{ messages: number; inApp: number }>).value).toMatchObject({
      messages: 1,
      inApp: 1,
    });
    const [c] = await superRows<{ n: number; m: number; i: number; q: number }>(
      `SELECT (SELECT count(*)::int FROM communications.notification WHERE source_event_id = $1) AS n,
              (SELECT count(*)::int FROM communications.message WHERE source_event_id = $1) AS m,
              (SELECT count(*)::int FROM communications.in_app_item WHERE source_event_id = $1) AS i,
              (SELECT count(*)::int FROM communications.outbox_event o
                 JOIN communications.message msg ON msg.id = o.aggregate_id
                WHERE o.type = 'communications.message.queued.v1' AND msg.source_event_id = $1) AS q`,
      [eventId],
    );
    expect(c).toEqual({ n: 1, m: 1, i: 1, q: 1 });
    // Sent once here so the dispatch race below starts from a tenant with nothing else queued.
    const [m] = await superRows<{ id: string }>(`SELECT id FROM communications.message WHERE source_event_id = $1`, [
      eventId,
    ]);
    const sent = await new DispatchService(deps(wide)).dispatch({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: m!.id,
    });
    expect(sent.status).toBe('sent');
  }, 120_000);

  it('BR-COM-02 @concurrency: 20 dispatchers over 10,000 queued messages (each delivered twice) send every message exactly once', async () => {
    const events = Array.from({ length: 10_000 }, () => ids.next());
    // Intake through the service (20 lanes), as the request events would arrive.
    await lanes(events, 20, (e) => new IntakeService(deps(wide)).handle(request(e)));
    const queued = await superRows<{ id: string }>(
      `SELECT id FROM communications.message WHERE tenant_id = $1 AND status = 'queued' AND source_event_id = ANY($2::text[])`,
      [TENANT, events],
    );
    expect(queued).toHaveLength(10_000);
    // Every message delivered twice, back to back, so two dispatchers pick the same message at nearly the same moment.
    const jobs = queued.flatMap((m) => [m.id, m.id]);
    const outcomes = new Map<string, number>();
    await lanes(jobs, 20, async (messageId) => {
      const r = await new DispatchService(deps(wide)).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId });
      outcomes.set(r.status, (outcomes.get(r.status) ?? 0) + 1);
    });
    expect(outcomes.get('sent')).toBe(10_000);
    expect(outcomes.get('skipped')).toBe(10_000);
    const sends = queued.map((m) => email.perReference.get(m.id) ?? 0);
    expect(sends.every((n) => n === 1)).toBe(true);
    const [s] = await superRows<{ sent: number; history: number }>(
      `SELECT (SELECT count(*)::int FROM communications.message WHERE id = ANY($1::uuid[]) AND status = 'sent') AS sent,
              (SELECT count(*)::int FROM communications.message_event
                WHERE message_id = ANY($1::uuid[]) AND to_status = 'sent') AS history`,
      [queued.map((m) => m.id)],
    );
    expect(s).toEqual({ sent: 10_000, history: 10_000 });
    // Nothing is left for the sweep (no message stranded or sent twice by it).
    now = new Date(now.getTime() + 10 * 60_000);
    expect((await new DispatchService(deps(wide)).sweep(TENANT, { limit: 500 })).dispatched).toBe(0);
    expect(email.sent.length).toBe(email.perReference.size);
  }, 900_000);
});
