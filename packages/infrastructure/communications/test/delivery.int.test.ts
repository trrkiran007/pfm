import {
  DeliveryLogService,
  DispatchService,
  InAppCentreService,
  IntakeService,
  UsageAlertCheck,
  type DeliveryDeps,
  type DeliveryReadDeps,
  type NoticeRequestInput,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
import type { EmailMessage } from '@propsquare/application-communications';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import type { Actor, Clock, Grant, TenantRole } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_MESSAGE_TABLES,
  FakeEmailChannel,
  FakeWhatsAppChannel,
  PgCommunicationsDeliveryUnitOfWork,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 3 (COM-01, COM-07, BR-COM-02, BR-COM-04, BR-COM-06, OQ-335, OQ-365, NFR-08; ADR-0018): migration 0122 and the delivery
 * adapters against a real PostgreSQL. RLS enabled and forced with the tenant and property policies; no DELETE for the runtime role
 * and an append-only history; BR-COM-02 in the database; intake then dispatch end to end with the fake provider; the provider is
 * never called while a runtime transaction is open; one send under parallel dispatchers of one message (@concurrency); retries
 * and failures; the in-app centre and the delivery log under RLS; another tenant sees nothing (@isolation).
 */
let db: TestDb;
const ids = new UuidV7Generator();
let now = new Date('2026-12-11T04:30:00.000Z');
const clock: Clock = { now: () => now };
const meta: RequestMeta = { requestId: 'req-int', ip: null, userAgent: null };
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const PROPERTY_A = ids.next();
const PROPERTY_B = ids.next();
const MEMBER_A = ids.next();
const USER_A = ids.next();
const INVOICE_A = ids.next();
const UNIT_A = ids.next();
const ALL_TYPES = ['invoice_posted', 'payment_received', 'booking_confirmed', 'staff_operational'];

/** The provider fake also records how many runtime-role transactions were open while it was called (ADR-0018 M5). */
class ProbingEmail extends FakeEmailChannel {
  readonly openAtSend: number[] = [];
  delayMs = 0;
  calls = 0;
  override async send(m: EmailMessage) {
    this.calls += 1;
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'ps_app' AND state LIKE 'idle in transaction%'`,
    );
    this.openAtSend.push(rows[0]?.n ?? -1);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return super.send(m);
  }
}

let email: ProbingEmail;
let whatsapp: FakeWhatsAppChannel;
const alerts: string[] = [];
let limit: number | null = null;

function deps(): DeliveryDeps {
  return {
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock }),
    ids,
    clock,
    jitter: () => 0,
    properties: {
      facts: async (tenantId, list) =>
        [PROPERTY_A, PROPERTY_B]
          .filter((p) => list.includes(p) && (p === PROPERTY_B) === (tenantId === TENANT_B))
          .map((id) => ({
            id,
            name: 'Synthetic Meadows',
            status: 'active',
            timezone: 'Asia/Kolkata',
            notificationTypes: ALL_TYPES,
          })),
    },
    plans: {
      enabledChannels: async () => ['in_app', 'email', 'whatsapp'],
      monthlyNotificationLimit: async () => limit,
    },
    members: {
      getMembers: async (tenantId, _p, list) =>
        tenantId === TENANT_A && list.includes(MEMBER_A)
          ? [
              {
                id: MEMBER_A,
                name: 'Synthetic Resident',
                email: 'resident@example.test',
                mobile: null,
                status: 'active',
              },
            ]
          : [],
    },
    userContacts: { contacts: async () => new Map() },
    staffNames: { displayNames: async () => new Map() },
    staff: { withPermission: async () => [] },
    consent: { hasConsent: async () => false },
    display: {
      invoices: async (_t, _p, list) =>
        list.includes(INVOICE_A)
          ? [
              {
                id: INVOICE_A,
                number: 'SY/2026-27/000001',
                totalMinor: '1250000',
                balanceMinor: '1250000',
                dueDate: '2026-12-15',
                unitId: UNIT_A,
              },
            ]
          : [],
      receipts: async () => [],
      payments: async () => [],
      bookings: async () => [],
      unitCodes: async (_t, _p, list) => new Map(list.includes(UNIT_A) ? [[UNIT_A, 'A-101'] as const] : []),
      tenantName: async () => 'Synthetic Estates',
    },
    email,
    whatsapp,
    backfill: { run: async () => undefined },
    monitor: { count: () => undefined, alert: (name) => void alerts.push(name) },
    webBaseUrl: 'https://app.propsquare.test',
  };
}

const request = (eventId = ids.next(), tenantId = TENANT_A, propertyId = PROPERTY_A): NoticeRequestInput => ({
  eventId,
  eventType: 'receivables.notification.requested.v1',
  tenantId,
  propertyId,
  request: {
    templateKey: 'receivables.invoice.issued',
    idempotencyKey: eventId,
    recipient: { kind: 'member', memberId: MEMBER_A },
    channel: null,
    unitId: null,
    data: { invoiceId: INVOICE_A, dueDate: '2026-12-15', totalMinor: '1250000' },
  },
});

const superRows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.superPool.query<T>(sql, params)).rows;

async function queuedMessage(): Promise<string> {
  const eventId = ids.next();
  await new IntakeService(deps()).handle(request(eventId));
  const [m] = await superRows<{ id: string }>(`SELECT id FROM communications.message WHERE source_event_id = $1`, [
    eventId,
  ]);
  return m!.id;
}

const actor = (role: TenantRole, userId: string, tenantId = TENANT_A): Actor => ({
  userId,
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: PROPERTY_A,
  grants: [{ role, tenantId, propertyId: PROPERTY_A } as Grant],
});

function readDeps(): DeliveryReadDeps {
  const d = deps();
  return {
    uow: d.uow,
    denials: { recordDenied: async () => undefined },
    clock,
    modules: { isEnabled: async () => true },
    properties: d.properties,
    members: { ...d.members, memberIdForUser: async (i) => (i.userId === USER_A ? MEMBER_A : null) },
    staffNames: d.staffNames,
    display: d.display,
    webBaseUrl: d.webBaseUrl,
  };
}

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(() => {
  email = new ProbingEmail();
  whatsapp = new FakeWhatsAppChannel();
  now = new Date('2026-12-11T04:30:00.000Z');
  limit = null;
});

describe('ADR-0004 / ADR-0018 migration 0122', () => {
  it('NFR-08: RLS is enabled and forced on the four tables, each with the tenant and property policies', async () => {
    const rows = await superRows<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c
        WHERE c.relnamespace = 'communications'::regnamespace AND c.relname = ANY($1::text[]) ORDER BY 1`,
      [[...COMMUNICATIONS_MESSAGE_TABLES]],
    );
    expect(rows.map((r) => [r.relname, r.on, r.forced])).toEqual(
      [...COMMUNICATIONS_MESSAGE_TABLES].sort().map((t) => [t, true, true]),
    );
    const policies = (
      await superRows<{ p: string }>(
        `SELECT tablename || '.' || policyname AS p FROM pg_policies WHERE schemaname = 'communications' AND tablename = ANY($1::text[])`,
        [[...COMMUNICATIONS_MESSAGE_TABLES]],
      )
    ).map((r) => r.p);
    expect(policies.sort()).toEqual(
      COMMUNICATIONS_MESSAGE_TABLES.flatMap((t) => [`${t}.property_scope`, `${t}.tenant_isolation`]).sort(),
    );
  });

  it('COM-07: ps_app never deletes; notifications and the status history are append-only; reporting and the system role have no access', async () => {
    const rows = await superRows(
      `SELECT grantee || ':' || table_name || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = ANY($1::text[])
          AND (grantee IN ('ps_readonly', 'ps_system')
               OR (grantee = 'ps_app' AND (privilege_type = 'DELETE'
                   OR (privilege_type = 'UPDATE' AND table_name IN ('notification', 'message_event')))))`,
      [[...COMMUNICATIONS_MESSAGE_TABLES]],
    );
    expect(rows).toEqual([]);
  });

  it('NFR-08: without a tenant context the runtime role reads no message (fail closed)', async () => {
    await queuedMessage();
    const { rows } = await db.appPool.query(`SELECT id FROM communications.message`);
    expect(rows).toEqual([]);
  });
});

describe('ADR-0018 intake and dispatch on PostgreSQL', () => {
  it('BR-COM-01 / COM-01: intake stores the notification with every decision, one queued email with its event, the in-app item, and message.queued.v1', async () => {
    const eventId = ids.next();
    expect(await new IntakeService(deps()).handle(request(eventId))).toEqual({
      duplicate: false,
      notifications: 1,
      messages: 1,
      inApp: 1,
    });
    const [n] = await superRows<{ recipient_key: string; decisions: unknown }>(
      `SELECT recipient_key, decisions FROM communications.notification WHERE source_event_id = $1`,
      [eventId],
    );
    expect(n?.recipient_key).toBe(`member:${MEMBER_A}`);
    expect(n?.decisions).toEqual([
      { channel: 'in_app', outcome: 'allowed', reason: null, heldUntil: null },
      { channel: 'email', outcome: 'allowed', reason: null, heldUntil: null },
      { channel: 'whatsapp', outcome: 'skipped', reason: 'channel_disabled_property', heldUntil: null },
    ]);
    const msgs = await superRows<{ id: string; status: string; channel: string }>(
      `SELECT id, status, channel FROM communications.message WHERE source_event_id = $1`,
      [eventId],
    );
    expect(msgs.map((m) => [m.channel, m.status])).toEqual([['email', 'queued']]);
    const [item] = await superRows<{ template_revision_id: string | null }>(
      `SELECT template_revision_id FROM communications.in_app_item WHERE source_event_id = $1`,
      [eventId],
    );
    expect(item?.template_revision_id).toMatch(/^[0-9a-f-]{36}$/);
    const queued = await superRows(
      `SELECT payload FROM communications.outbox_event WHERE type = 'communications.message.queued.v1' AND aggregate_id = $1`,
      [msgs[0]!.id],
    );
    expect(queued).toEqual([{ payload: { messageId: msgs[0]!.id, channel: 'email', notBefore: null } }]);
    expect(
      JSON.stringify(await superRows(`SELECT * FROM communications.message WHERE id = $1`, [msgs[0]!.id])),
    ).not.toContain('resident@example.test');
  });

  it('BR-COM-02: a redelivered request (inbox) and a second event with the same source key store nothing new', async () => {
    const eventId = ids.next();
    const intake = new IntakeService(deps());
    await intake.handle(request(eventId));
    expect((await intake.handle(request(eventId))).duplicate).toBe(true);
    const again = request(ids.next());
    await intake.handle({ ...again, request: { ...again.request, idempotencyKey: eventId } });
    const [c] = await superRows<{ n: number; m: number }>(
      `SELECT (SELECT count(*)::int FROM communications.notification WHERE source_event_id = $1) AS n,
              (SELECT count(*)::int FROM communications.message WHERE source_event_id = $1) AS m`,
      [eventId],
    );
    expect(c).toEqual({ n: 1, m: 1 });
  });

  it('COM-01 / ADR-0018 (architect M5): dispatch sends once with our message id as reference, with no runtime transaction open; sent, masked, metered', async () => {
    limit = 1_000;
    const id = await queuedMessage();
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id }),
    ).toEqual({ status: 'sent', providerMessageId: 'fake-email-1' });
    expect(email.sent.map((m) => [m.clientReference, m.to])).toEqual([[id, 'resident@example.test']]);
    expect(email.sent[0]?.subject).toContain('SY/2026-27/000001');
    expect(email.openAtSend).toEqual([0]);
    const [m] = await superRows<Record<string, unknown>>(
      `SELECT status, attempts, provider_message_id, masked_destination, claimed_until FROM communications.message WHERE id = $1`,
      [id],
    );
    expect(m).toEqual({
      status: 'sent',
      attempts: 1,
      provider_message_id: 'fake-email-1',
      masked_destination: 'r•••@e•••.test',
      claimed_until: null,
    });
    const history = await superRows<{ to_status: string }>(
      `SELECT to_status FROM communications.message_event WHERE message_id = $1 ORDER BY at, id`,
      [id],
    );
    expect(history.map((h) => h.to_status)).toEqual(['queued', 'sent']);
    const [u] = await superRows<{ count: string }>(
      `SELECT count FROM communications.usage_counter WHERE tenant_id = $1 AND usage_month = '2026-12' AND channel = 'email'`,
      [TENANT_A],
    );
    expect(Number(u?.count)).toBeGreaterThanOrEqual(1);
  });

  it('BR-COM-02 @concurrency: five dispatchers of one message in parallel make exactly one provider call', async () => {
    const id = await queuedMessage();
    email.delayMs = 200;
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () =>
        new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id }),
      ),
    );
    expect(outcomes.filter((o) => o.status === 'sent')).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === 'skipped')).toHaveLength(4);
    expect(email.calls).toBe(1);
  });

  it('BR-COM-04: transient failures retry after the backoff; the fourth failure fails the message; a permanent failure fails at once', async () => {
    const id = await queuedMessage();
    const d = new DispatchService(deps());
    for (let attempt = 1; attempt <= 3; attempt++) {
      email.failNext('transient');
      expect((await d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id })).status).toBe('retry');
      const [m] = await superRows<{ not_before: Date }>(`SELECT not_before FROM communications.message WHERE id = $1`, [
        id,
      ]);
      now = new Date(m!.not_before.getTime());
    }
    email.failNext('transient');
    expect(await d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id })).toEqual({
      status: 'failed',
      code: 'fake_transient',
    });
    const [m] = await superRows(`SELECT status, attempts, failure_code FROM communications.message WHERE id = $1`, [
      id,
    ]);
    expect(m).toEqual({ status: 'failed', attempts: 4, failure_code: 'fake_transient' });

    const other = await queuedMessage();
    email.failNext('permanent');
    expect(await d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: other })).toEqual({
      status: 'failed',
      code: 'fake_permanent',
    });
  });

  it('ADR-0018: the sweep sends a stranded message (its queued event lost) once the grace has passed', async () => {
    const id = await queuedMessage();
    const d = new DispatchService(deps());
    now = new Date(now.getTime() + 5 * 60_000);
    const swept = await d.sweep(TENANT_A);
    expect(swept.dispatched).toBeGreaterThanOrEqual(1);
    const [m] = await superRows<{ status: string }>(`SELECT status FROM communications.message WHERE id = $1`, [id]);
    expect(m?.status).toBe('sent');
  });

  it('NFR-08 @isolation: tenant B cannot dispatch, sweep, list or read tenant A’s message', async () => {
    const id = await queuedMessage();
    expect(await new DispatchService(deps()).dispatch({ tenantId: TENANT_B, propertyId: null, messageId: id })).toEqual(
      {
        status: 'skipped',
      },
    );
    const before = email.calls;
    await new DispatchService(deps()).sweep(TENANT_B);
    expect(email.calls).toBe(before);
    const log = new DeliveryLogService(readDeps());
    const read = await log.get(actor('ACCOUNTANT', ids.next(), TENANT_B), PROPERTY_A, id, meta);
    expect(read.ok).toBe(false);
    const rows = await withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
      tx.client.query(`SELECT id FROM communications.message UNION ALL SELECT id FROM communications.in_app_item`),
    );
    expect(rows.rows).toEqual([]);
  });

  it('COM-07: the delivery log lists the property’s messages newest first with a working cursor; one message shows its history', async () => {
    const a = await queuedMessage();
    const b = await queuedMessage();
    const log = new DeliveryLogService(readDeps());
    const staff = actor('ACCOUNTANT', ids.next());
    const first = await log.list(staff, PROPERTY_A, { limit: 1, filter: { status: 'queued' } }, meta);
    expect(first.ok && first.value.items.map((m) => m.id)).toEqual([b]);
    const next = await log.list(
      staff,
      PROPERTY_A,
      { limit: 1, cursor: (first.ok && first.value.nextCursor) || undefined, filter: { status: 'queued' } },
      meta,
    );
    expect(next.ok && next.value.items.map((m) => m.id)).toEqual([a]);
    const one = await log.get(staff, PROPERTY_A, a, meta);
    expect(one.ok && one.value.events?.map((e) => e.toStatus)).toEqual(['queued']);
  });

  it('COM-01: the resident’s in-app centre renders from the stored revision; read and read-all are their own items only', async () => {
    await queuedMessage();
    const centre = new InAppCentreService(readDeps());
    const resident = actor('CONSUMER', USER_A);
    const page = await centre.list(resident, { limit: 50 }, meta);
    expect(page.ok && page.value.items.length).toBeGreaterThanOrEqual(1);
    const item = page.ok ? page.value.items[0]! : null;
    expect(item?.title).toContain('SY/2026-27/000001');
    const unread = await centre.unreadCount(resident, meta);
    expect(unread.ok && unread.value.count).toBeGreaterThanOrEqual(1);
    const stranger = actor('CONSUMER', ids.next());
    expect((await centre.markRead(stranger, item!.id, meta)).ok).toBe(false);
    const read = await centre.markRead(resident, item!.id, meta);
    expect(read.ok && read.value.readAt).toBe(now.toISOString());
    const all = await centre.markAllRead(resident, meta);
    expect(all.ok).toBe(true);
    expect(await centre.unreadCount(resident, meta)).toEqual({ ok: true, value: { count: 0 } });
  });

  it('R20 / OQ-365: the month-end check raises the plan-limit alert once (marker, event) for a total already at the limit', async () => {
    limit = 1;
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      tx.client.query(
        `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, '2026-11', 'email', 5)
         ON CONFLICT (tenant_id, usage_month, channel) DO UPDATE SET count = 5`,
        [ids.next(), TENANT_A],
      ),
    );
    const d = deps();
    const check = new UsageAlertCheck({
      uow: d.uow,
      ids,
      clock,
      plans: d.plans,
      monitor: d.monitor,
    });
    const first = await check.run(TENANT_A);
    expect(first.alerted).toContain('2026-11');
    expect((await check.run(TENANT_A)).alerted).toEqual([]);
    const events = await superRows(
      `SELECT payload->>'usageMonth' AS m FROM communications.outbox_event
        WHERE type = 'communications.usage.plan-limit-reached.v1' AND tenant_id = $1 AND payload->>'usageMonth' = '2026-11'`,
      [TENANT_A],
    );
    expect(events).toEqual([{ m: '2026-11' }]);
  });
});
