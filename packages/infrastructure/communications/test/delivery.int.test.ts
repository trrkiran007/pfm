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
  limitConcurrency,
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
    consent: { hasConsent: async () => false, consentedUsers: async () => new Set<string>() },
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
    // R25 M4: the tenants here count as backfilled (the marker is read only).
    backfill: { isDone: async () => true, schedule: async () => undefined },
    // R44 m3: required; no dues reminder is sent in this suite (every invoice reads as posted).
    invoiceStatus: { forInvoices: async (_t, _p, list) => list.map((invoiceId) => ({ invoiceId, state: 'posted' })) },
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

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 3 contract-tester additions (append to packages/infrastructure/communications/test/delivery.int.test.ts). They reuse
// the file's `db`, `deps()`, `queuedMessage()`, `superRows`, `request`, ids and tenants.
// ---------------------------------------------------------------------------------------------------------------------------

/** A promise the test resolves by hand (to hold a transaction open at a known point). */
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

describe('ADR-0018 dispatch lease on PostgreSQL (contract-tester additions)', () => {
  it('BR-COM-02 @concurrency: while one transaction holds the claim, a second claim skips the row at once (FOR UPDATE SKIP LOCKED), and after the commit the lease keeps it unclaimable', async () => {
    const id = await queuedMessage();
    const uow = deps().uow;
    const held = gate();
    const claimed = gate();
    const first = uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, async (tx) => {
      const row = await tx.messages.claim(id, now);
      await tx.messages.recordAttempt(id, 1, new Date(now.getTime() + 60_000));
      claimed.open();
      await held.p;
      return row?.id ?? null;
    });
    await claimed.p;
    const secondP = uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) =>
      tx.messages.claim(id, now),
    );
    // SKIP LOCKED answers at once; a blocking FOR UPDATE (or none) would not answer null here.
    const outcome = await Promise.race([
      secondP.then((r) => ({ row: r?.id ?? null })),
      new Promise((r) => setTimeout(() => r('blocked'), 1_500)),
    ]);
    held.open();
    await secondP;
    expect(outcome).toEqual({ row: null });
    expect(await first).toBe(id);
    // Committed: the lease (claimed_until in the future) keeps every other dispatcher out until it expires.
    expect(
      await uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) => tx.messages.claim(id, now)),
    ).toBeNull();
    const later = new Date(now.getTime() + 60_001);
    expect(
      (
        await uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) =>
          tx.messages.claim(id, later),
        )
      )?.id,
    ).toBe(id);
  });

  it('BR-COM-02 @concurrency: while transaction 2 holds the row (lock) to record the outcome, a dispatcher whose lease check passes cannot claim it', async () => {
    const id = await queuedMessage();
    const uow = deps().uow;
    const held = gate();
    const locked = gate();
    const recording = uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, async (tx) => {
      await tx.messages.lock(id);
      locked.open();
      await held.p;
    });
    await locked.p;
    const claimP = uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) =>
      tx.messages.claim(id, now),
    );
    const outcome = await Promise.race([
      claimP.then((r) => ({ row: r?.id ?? null })),
      new Promise((r) => setTimeout(() => r('blocked'), 1_500)),
    ]);
    held.open();
    await recording;
    await claimP;
    expect(outcome).toEqual({ row: null });
  });

  it('BR-COM-04 / ADR-0018: the sweep leaves a fresh queued message inside the grace to its queued event, and a retry until its hold has passed', async () => {
    const fresh = await queuedMessage();
    const stateOf = async () =>
      (
        await superRows<{ status: string; attempts: number; not_before: Date | null; claimed_until: Date | null }>(
          `SELECT status, attempts, not_before, claimed_until FROM communications.message WHERE id = $1`,
          [fresh],
        )
      )[0]!;
    const d = new DispatchService(deps());
    now = new Date(now.getTime() + 60_000); // inside the 2-minute grace
    await d.sweep(TENANT_A);
    expect(await stateOf()).toMatchObject({ status: 'queued', attempts: 0 });
    now = new Date(now.getTime() + 2 * 60_000);
    email.failNext('transient');
    await d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: fresh });
    const held = await stateOf();
    expect(held).toMatchObject({ status: 'queued', attempts: 1, claimed_until: null });
    now = new Date(held.not_before!.getTime() - 1_000);
    await d.sweep(TENANT_A);
    expect(await stateOf()).toMatchObject({ status: 'queued', attempts: 1 });
    now = new Date(held.not_before!.getTime());
    await d.sweep(TENANT_A);
    expect(await stateOf()).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('COM-07: the delivery log filters by member (memberId) and never lists another member’s message', async () => {
    const mine = await queuedMessage();
    const otherMember = ids.next();
    const ev = ids.next();
    const base = request(ev);
    // A second member's notice in the same property, written straight through the unit of work (the published facts know only
    // MEMBER_A, so it is inserted as intake would store it).
    await deps().uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, async (tx) => {
      const nid = ids.next();
      await tx.notifications.insert({
        id: nid,
        propertyId: PROPERTY_A,
        sourceEventId: ev,
        sourceType: base.eventType,
        templateKey: base.request.templateKey,
        notificationType: 'invoice_posted',
        recipientKey: `member:${otherMember}`,
        unitId: null,
        data: base.request.data,
        decisions: [],
      });
      await tx.messages.insert({
        id: ids.next(),
        notificationId: nid,
        propertyId: PROPERTY_A,
        sourceEventId: ev,
        recipientKind: 'member',
        recipientId: otherMember,
        channel: 'email',
        templateKey: base.request.templateKey,
        notificationType: 'invoice_posted',
        unitId: null,
        data: base.request.data,
        notBefore: null,
      });
    });
    const log = new DeliveryLogService(readDeps());
    const r = await log.list(
      actor('ACCOUNTANT', ids.next()),
      PROPERTY_A,
      { limit: 200, filter: { memberId: MEMBER_A } },
      meta,
    );
    expect(r.ok).toBe(true);
    const items = r.ok ? r.value.items : [];
    expect(items.map((m) => m.id)).toContain(mine);
    expect(items.every((m) => m.recipient.id === MEMBER_A)).toBe(true);
  });
});

describe('COM-01 in-app repository (contract-tester additions)', () => {
  it('COM-01: marking an item read twice keeps the first instant in the store (the repository guard, not only the service)', async () => {
    const messageId = await queuedMessage();
    const [item] = await superRows<{ id: string }>(
      `SELECT i.id FROM communications.in_app_item i JOIN communications.message m ON m.source_event_id = i.source_event_id
        WHERE m.id = $1`,
      [messageId],
    );
    const me = [{ kind: 'member' as const, id: MEMBER_A }];
    const uow = deps().uow;
    const t1 = new Date('2026-12-11T05:00:00.000Z');
    const t2 = new Date('2026-12-11T06:00:00.000Z');
    const scope = { tenantId: TENANT_A, propertyId: null, userId: null };
    expect(await uow.run(scope, (tx) => tx.inApp.markRead(item!.id, me, t1))).toBe(true);
    expect(await uow.run(scope, (tx) => tx.inApp.markRead(item!.id, me, t2))).toBe(false);
    const [row] = await superRows<{ read_at: Date }>(`SELECT read_at FROM communications.in_app_item WHERE id = $1`, [
      item!.id,
    ]);
    expect(row!.read_at.toISOString()).toBe(t1.toISOString());
  });
});

describe('ADR-0004 / BR-COM-02 migration 0122 in the database itself (contract-tester additions)', () => {
  it('NFR-08: the runtime role cannot write a row of another tenant into any of the four tables (WITH CHECK)', async () => {
    const forged = ids.next();
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.notification (id, tenant_id, property_id, source_event_id, source_type, template_key,
             recipient_key, data, decisions) VALUES ($1, $2, $3, 'forged-1', 'x', 'receivables.invoice.issued', 'unknown', '{}', '[]')`,
          [forged, TENANT_A, PROPERTY_A],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('NFR-08: under one property the runtime role sees no message of another property of the same tenant (property policy is restrictive)', async () => {
    const id = await queuedMessage();
    const other = ids.next();
    const rows = await withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: other }, (tx) =>
      tx.client.query(`SELECT id FROM communications.message WHERE id = $1`, [id]),
    );
    expect(rows.rows).toEqual([]);
  });

  it('BR-COM-02: the database itself refuses a second message for the same source, recipient and channel, and a second in-app item', async () => {
    const id = await queuedMessage();
    const [m] = await superRows<Record<string, unknown>>(`SELECT * FROM communications.message WHERE id = $1`, [id]);
    await expect(
      db.superPool.query(
        `INSERT INTO communications.message (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind,
           recipient_id, channel, template_key, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}')`,
        [
          ids.next(),
          m!.tenant_id,
          m!.property_id,
          m!.notification_id,
          m!.source_event_id,
          m!.recipient_kind,
          m!.recipient_id,
          m!.channel,
          m!.template_key,
        ],
      ),
    ).rejects.toThrow(/message_once/);
    const [i] = await superRows<Record<string, unknown>>(
      `SELECT * FROM communications.in_app_item WHERE source_event_id = $1`,
      [m!.source_event_id],
    );
    await expect(
      db.superPool.query(
        `INSERT INTO communications.in_app_item (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind,
           recipient_id, template_key, data)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '{}')`,
        [
          ids.next(),
          i!.tenant_id,
          i!.property_id,
          i!.notification_id,
          i!.source_event_id,
          i!.recipient_kind,
          i!.recipient_id,
          i!.template_key,
        ],
      ),
    ).rejects.toThrow(/in_app_item_once/);
  });

  it('ADR-0018: only a queued message may hold a lease (claimed_until with a final status is refused)', async () => {
    const id = await queuedMessage();
    await expect(
      db.superPool.query(
        `UPDATE communications.message SET status = 'sent', claimed_until = now() + interval '1 minute' WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 3 fix pass (owner rulings R24, R25, 2026-12-12).
// ---------------------------------------------------------------------------------------------------------------------------

describe('R25 m4 / A02 the status move is guarded in the database', () => {
  it('R25 m4 / A02: setStatus moves a row only from the stated status (AND status = $from); a row that left it is not touched (false)', async () => {
    const id = await queuedMessage();
    const uow = deps().uow;
    const scope = { tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null };
    expect(
      await uow.run(scope, (tx) =>
        tx.messages.setStatus(id, { from: 'queued', to: 'cancelled' }, { failureCode: 'opted_out' }),
      ),
    ).toBe(true);
    expect(
      await uow.run(scope, (tx) =>
        tx.messages.setStatus(id, { from: 'queued', to: 'sent' }, { providerMessageId: 'late', failureCode: null }),
      ),
    ).toBe(false);
    const [row] = await superRows<{ status: string; provider_message_id: string | null; failure_code: string | null }>(
      `SELECT status, provider_message_id, failure_code FROM communications.message WHERE id = $1`,
      [id],
    );
    expect(row).toEqual({ status: 'cancelled', provider_message_id: null, failure_code: 'opted_out' });
  });
});

describe('R25 m2 the delivery log reads only its property', () => {
  it('R25 m2 / NFR-08: page() filters property_id itself, so even a tenant-wide scope lists only the property asked for', async () => {
    const mine = await queuedMessage();
    const ev = ids.next();
    const base = request(ev);
    const otherProperty = ids.next();
    let foreign = '';
    await deps().uow.run({ tenantId: TENANT_A, propertyId: otherProperty, userId: null }, async (tx) => {
      const nid = ids.next();
      await tx.notifications.insert({
        id: nid,
        propertyId: otherProperty,
        sourceEventId: ev,
        sourceType: base.eventType,
        templateKey: base.request.templateKey,
        notificationType: 'invoice_posted',
        recipientKey: `member:${MEMBER_A}`,
        unitId: null,
        data: base.request.data,
        decisions: [],
      });
      foreign = ids.next();
      await tx.messages.insert({
        id: foreign,
        notificationId: nid,
        propertyId: otherProperty,
        sourceEventId: ev,
        recipientKind: 'member',
        recipientId: MEMBER_A,
        channel: 'email',
        templateKey: base.request.templateKey,
        notificationType: 'invoice_posted',
        unitId: null,
        data: base.request.data,
        notBefore: null,
      });
    });
    const page = await deps().uow.run({ tenantId: TENANT_A, propertyId: null, userId: null }, (tx) =>
      tx.messages.page({ propertyId: PROPERTY_A }, { limit: 200 }),
    );
    const listed = page.items.map((m) => m.id);
    expect(listed).toContain(mine);
    expect(listed).not.toContain(foreign);
    expect(page.items.every((m) => m.propertyId === PROPERTY_A)).toBe(true);
  });
});

describe('R25 M2 the limiter wait ends before the lease (dispatch on PostgreSQL)', () => {
  it('R25 M2 / BR-COM-02 @concurrency: limiter at 1, a slow provider, two messages, a sweep while the second waits: exactly one send per message', async () => {
    const first = await queuedMessage();
    const second = await queuedMessage();
    const calls: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const slow = {
      send: async (m: EmailMessage) => {
        calls.push(m.clientReference);
        if (m.clientReference === first) await blocked;
        return { ok: true as const, providerMessageId: `prov-${m.clientReference}` };
      },
    };
    const limited = limitConcurrency(slow, 1, () => now);
    const d = new DispatchService({ ...deps(), email: limited as unknown as ProbingEmail });
    const t0 = now;
    const one = d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: first });
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 5));
    const two = d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: second });
    await new Promise((r) => setTimeout(r, 50)); // the second attempt is now waiting for the limiter
    // The first call is still inside its lease (a provider call is bounded by its timeout); the second's lease expires while it
    // waits, so the sweep takes the second message over.
    await db.superPool.query(`UPDATE communications.message SET claimed_until = $2 WHERE id = $1`, [
      first,
      new Date(t0.getTime() + 10 * 60_000),
    ]);
    // The second message was written at t0 on the test clock; past the stranded threshold (120 s) and its lease, the sweep
    // takes it over (a first attempt is swept only once stranded).
    await db.superPool.query(`UPDATE communications.message SET created_at = $2 WHERE id = $1`, [second, t0]);
    // Queued messages other tests of the file left behind are out of this sweep's reach (it dispatches in order, one at a time).
    await db.superPool.query(
      `UPDATE communications.message SET not_before = $3
        WHERE tenant_id = $1 AND status = 'queued' AND NOT (id = ANY($2::uuid[]))`,
      [TENANT_A, [first, second], new Date(t0.getTime() + 24 * 3_600_000)],
    );
    now = new Date(t0.getTime() + 121_000);
    const swept = d.sweep(TENANT_A);
    // Deterministic order: release only once the sweep holds the second message under its own (new) lease.
    for (let i = 0; i < 400; i += 1) {
      const [row] = await superRows<{ claimed_until: Date | null }>(
        `SELECT claimed_until FROM communications.message WHERE id = $1`,
        [second],
      );
      if (row?.claimed_until && new Date(row.claimed_until).getTime() > now.getTime()) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    release();
    expect(await one).toMatchObject({ status: 'sent' });
    expect(await two).toEqual({ status: 'superseded' });
    expect(await swept).toEqual({ dispatched: 1 });
    expect(calls.sort()).toEqual([first, second].sort());
    const rows = await superRows<{ id: string; status: string; attempts: number }>(
      `SELECT id, status, attempts FROM communications.message WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[first, second]],
    );
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent']);
  });
});

describe('R25 m1 batched preference reads', () => {
  it('R25 m1: entriesOf answers every recipient in one read (stored entries; an empty list for none)', async () => {
    const uow = deps().uow;
    const scope = { tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null };
    const stored = { kind: 'member' as const, id: ids.next() };
    const none = { kind: 'user' as const, id: ids.next() };
    await uow.run(scope, (tx) =>
      tx.preferences.insert(
        stored,
        PROPERTY_A,
        [{ type: 'invoice_posted', channel: 'email', enabled: false }],
        null,
        null,
      ),
    );
    const got = await uow.run(scope, (tx) => tx.preferences.entriesOf([stored, none]));
    expect(got.get(`member:${stored.id}`)).toEqual([{ type: 'invoice_posted', channel: 'email', enabled: false }]);
    expect(got.get(`user:${none.id}`)).toEqual([]);
  });
});

describe('COM-03 / OQ-407 the delivery unit of work reads the dues reminder rule at send time', () => {
  it('OQ-407 (R43): the claim transaction sees the platform default and the property’s own rule only, never another property’s', async () => {
    const uow = new PgCommunicationsDeliveryUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
    const before = await uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) =>
      tx.reminderRules.listVisible('dues_reminder'),
    );
    expect(before.map((r) => [r.tenantId, r.offsetsDays])).toEqual([[null, [-3, 0, 3, 7, 15]]]);
    const own = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.notification_rule (id, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels)
       VALUES ($1, $2, $3, 'dues_reminder', ARRAY[1], 600, ARRAY['email'])`,
      [own, TENANT_B, PROPERTY_B],
    );
    const mine = await uow.run({ tenantId: TENANT_B, propertyId: PROPERTY_B, userId: null }, (tx) =>
      tx.reminderRules.listVisible('dues_reminder'),
    );
    expect(mine.map((r) => r.id)).toContain(own);
    const other = await uow.run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null }, (tx) =>
      tx.reminderRules.listVisible('dues_reminder'),
    );
    expect(other.map((r) => r.id)).not.toContain(own);
  });
});

describe('R67 / T-m2 @isolation the daily usage check of one tenant never marks another (I7 exit fix pass)', () => {
  it('T-m2 @isolation: B’s usage check writes no marker and no event for A’s month at the limit; A’s own run does', async () => {
    limit = 1;
    now = new Date('2027-03-10T04:30:00.000Z');
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      tx.client.query(
        `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, '2027-03', 'email', 5)
         ON CONFLICT (tenant_id, usage_month, channel) DO UPDATE SET count = 5`,
        [ids.next(), TENANT_A],
      ),
    );
    const d = deps();
    const check = new UsageAlertCheck({ uow: d.uow, ids, clock, plans: d.plans, monitor: d.monitor });
    const markers = () =>
      superRows<{ tenant_id: string }>(
        `SELECT tenant_id FROM communications.usage_alert WHERE usage_month IN ('2027-02', '2027-03')`,
      );
    const events = () =>
      superRows<{ tenant_id: string }>(
        `SELECT tenant_id FROM communications.outbox_event
          WHERE type = 'communications.usage.plan-limit-reached.v1' AND payload->>'usageMonth' IN ('2027-02', '2027-03')`,
      );
    expect(await check.run(TENANT_B)).toEqual({ alerted: [] });
    expect([await markers(), await events()]).toEqual([[], []]);
    expect(await check.run(TENANT_A)).toEqual({ alerted: ['2027-03'] });
    expect([await markers(), await events()]).toEqual([[{ tenant_id: TENANT_A }], [{ tenant_id: TENANT_A }]]);
  });
});
