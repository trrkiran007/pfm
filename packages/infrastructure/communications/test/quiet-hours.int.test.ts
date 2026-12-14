import {
  ChannelSettingsService,
  DispatchService,
  IntakeService,
  type CommunicationsSettingsDeps,
  type DeliveryDeps,
  type NoticeRequestInput,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
import { DEFAULT_QUIET_HOURS_BYPASS } from '@propsquare/domain-communications';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import type { Actor, Clock, Grant, TenantRole } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_QUIET_HOURS_TABLES,
  FakeEmailChannel,
  FakeWhatsAppChannel,
  PgCommunicationsDeliveryUnitOfWork,
  PgCommunicationsSettingsUnitOfWork,
  PgQuietHoldRepository,
  PgQuietHoursBypassReader,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 8 (COM-09, BR-COM-05, OQ-325, NFR-08; ADR-0018 Addendum G): migrations 0143 and 0144 and the quiet-hours adapters
 * against a real PostgreSQL. The property's quiet hours are columns of its channel setting (default 22:00 to 07:00, off; HH:MM and
 * start <> end in the database); the bypass list is stored platform data the runtime role only reads; a held message carries
 * not_before and held_for; intake holds, dispatch never sends before the end and re-holds inside the window without spending an
 * attempt, the sweep releases when the flag or the property's quiet hours are off; nothing crosses a tenant (@isolation).
 * Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
/** 23:30 IST on 14 December, inside 22:00 to 07:00 (the window ends at 01:30Z on the 15th). */
const INSIDE = new Date('2026-12-14T18:00:00.000Z');
const WINDOW_END = new Date('2026-12-15T01:30:00.000Z');
let now = INSIDE;
const clock: Clock = { now: () => now };
const meta: RequestMeta = { requestId: 'req-int', ip: null, userAgent: null };
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
/** Quiet hours 22:00 to 07:00 on. */
const PROPERTY_A = ids.next();
/** No quiet hours (no row: the default, off). */
const PROPERTY_A2 = ids.next();
const PROPERTY_B = ids.next();
const MEMBER_A = ids.next();
const MEMBER_B = ids.next();
const USER = ids.next();
const INVOICE = ids.next();
const UNIT = ids.next();
/** The settings use case's own property (no quiet hours stored at first). */
const PROPERTY_A3 = ids.next();
const TYPES = ['invoice_posted', 'payment_received'];
let flag = true;
let email: FakeEmailChannel;
const counted: { name: string; attrs: Record<string, string> }[] = [];

const PROPS: Record<string, string> = {
  [PROPERTY_A]: TENANT_A,
  [PROPERTY_A2]: TENANT_A,
  [PROPERTY_A3]: TENANT_A,
  [PROPERTY_B]: TENANT_B,
};

function deps(): DeliveryDeps {
  return {
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock }),
    ids,
    clock,
    jitter: () => 0,
    properties: {
      facts: async (tenantId, list) =>
        list
          .filter((p) => PROPS[p] === tenantId)
          .map((id) => ({
            id,
            name: 'Synthetic',
            status: 'active',
            timezone: 'Asia/Kolkata',
            notificationTypes: TYPES,
          })),
    },
    plans: { enabledChannels: async () => ['in_app', 'email'], monthlyNotificationLimit: async () => null },
    members: {
      getMembers: async (tenantId, _p, list) =>
        list
          .filter((m) => (m === MEMBER_A && tenantId === TENANT_A) || (m === MEMBER_B && tenantId === TENANT_B))
          .map((id) => ({
            id,
            name: 'Synthetic Resident',
            email: 'resident@example.test',
            mobile: null,
            status: 'active',
          })),
    },
    userContacts: { contacts: async () => new Map() },
    staffNames: { displayNames: async () => new Map() },
    staff: { withPermission: async () => [] },
    consent: { hasConsent: async () => false, consentedUsers: async () => new Set<string>() },
    display: {
      invoices: async (_t, _p, list) =>
        list.map((id) => ({
          id,
          number: 'SY/2026-27/000001',
          totalMinor: '1250000',
          balanceMinor: '1250000',
          dueDate: '2026-12-31',
          unitId: UNIT,
        })),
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
    monitor: { count: (name, attrs) => void counted.push({ name, attrs: { ...attrs } }), alert: () => undefined },
    webBaseUrl: 'https://app.propsquare.test',
    quietHoursFlag: { isOn: async () => flag },
  };
}

function settingsDeps(): CommunicationsSettingsDeps {
  return {
    uow: new PgCommunicationsSettingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock }),
    denials: { recordDenied: async () => undefined },
    ids,
    clock,
    properties: deps().properties,
    modules: { isEnabled: async () => true },
    plans: { enabledChannels: async () => ['in_app', 'email'], monthlyNotificationLimit: async () => null },
    members: { memberIdForUser: async () => null },
    monitor: { count: () => undefined, alert: () => undefined },
    quietHoursFlag: { isOn: async () => flag },
  };
}

const actor = (role: TenantRole, tenantId = TENANT_A, propertyId = PROPERTY_A): Actor => ({
  userId: USER,
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: propertyId,
  grants: [{ role, tenantId, propertyId: role === 'TENANT_ADMIN' ? null : propertyId } as Grant],
});

const request = (
  tenantId = TENANT_A,
  propertyId = PROPERTY_A,
  memberId = MEMBER_A,
  eventId = ids.next(),
): NoticeRequestInput => ({
  eventId,
  eventType: 'receivables.notification.requested.v1',
  tenantId,
  propertyId,
  request: {
    templateKey: 'receivables.invoice.issued',
    idempotencyKey: eventId,
    recipient: { kind: 'member', memberId },
    channel: null,
    unitId: null,
    data: { invoiceId: INVOICE, dueDate: '2026-12-31', totalMinor: '1250000' },
  },
});

const superRows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.superPool.query<T>(sql, params)).rows;

/** Intake of one invoice notice; the id of its email message. */
async function emailOf(tenantId = TENANT_A, propertyId = PROPERTY_A, memberId = MEMBER_A): Promise<string> {
  const r = request(tenantId, propertyId, memberId);
  await new IntakeService(deps()).handle(r);
  const [m] = await superRows<{ id: string }>(
    `SELECT id FROM communications.message WHERE source_event_id = $1 AND channel = 'email'`,
    [r.eventId],
  );
  return m!.id;
}
const messageRow = async (id: string) =>
  (
    await superRows<{ status: string; attempts: number; not_before: Date | null; held_for: string | null }>(
      `SELECT status, attempts, not_before, held_for FROM communications.message WHERE id = $1`,
      [id],
    )
  )[0];

beforeAll(async () => {
  db = await startDb();
  for (const [tenant, property] of [
    [TENANT_A, PROPERTY_A],
    [TENANT_B, PROPERTY_B],
  ] as const)
    await db.superPool.query(
      `INSERT INTO communications.property_channel_setting
         (id, tenant_id, property_id, enabled_channels, quiet_hours_enabled, quiet_hours_start, quiet_hours_end)
       VALUES ($1, $2, $3, ARRAY['in_app', 'email'], true, '22:00', '07:00')`,
      [ids.next(), tenant, property],
    );
}, 240_000);
afterAll(async () => {
  await db?.stop();
});
beforeEach(() => {
  now = INSIDE;
  flag = true;
  email = new FakeEmailChannel();
  counted.length = 0;
});

describe('ADR-0004 / OQ-325 migration 0143: the quiet hours and the stored bypass list', () => {
  it('COM-09: a channel setting written without quiet hours gets the default 22:00 to 07:00, off', async () => {
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.property_channel_setting (id, tenant_id, property_id, enabled_channels)
       VALUES ($1, $2, $3, ARRAY['in_app'])`,
      [id, TENANT_A, ids.next()],
    );
    expect(
      await superRows(
        `SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end FROM communications.property_channel_setting WHERE id = $1`,
        [id],
      ),
    ).toEqual([{ quiet_hours_enabled: false, quiet_hours_start: '22:00', quiet_hours_end: '07:00' }]);
  });

  it('COM-09 / OQ-449: the database refuses a time that is not HH:MM 00:00 to 23:59, and start equal to end', async () => {
    for (const [start, end] of [
      ['24:00', '07:00'],
      ['22:00', '7:00'],
      ['22:60', '07:00'],
      ['22:00', '22:00'],
    ])
      await expect(
        db.superPool.query(
          `INSERT INTO communications.property_channel_setting
             (id, tenant_id, property_id, enabled_channels, quiet_hours_start, quiet_hours_end)
           VALUES ($1, $2, $3, ARRAY['in_app'], $4, $5)`,
          [ids.next(), TENANT_A, ids.next(), start, end],
        ),
        `${start}-${end}`,
      ).rejects.toThrow(/check constraint/);
  });

  it('NFR-08: RLS is enabled and forced on quiet_hours_bypass with the read and the restrictive property policies', async () => {
    const rows = await superRows<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'communications' AND c.relname = ANY($1::text[])`,
      [[...COMMUNICATIONS_QUIET_HOURS_TABLES]],
    );
    expect(rows).toEqual([{ relname: 'quiet_hours_bypass', on: true, forced: true }]);
    const policies = await superRows<{ p: string; permissive: string }>(
      `SELECT policyname AS p, permissive FROM pg_policies
        WHERE schemaname = 'communications' AND tablename = 'quiet_hours_bypass' ORDER BY policyname`,
    );
    expect(policies).toEqual([
      { p: 'property_scope', permissive: 'RESTRICTIVE' },
      { p: 'tenant_read', permissive: 'PERMISSIVE' },
    ]);
  });

  it('OQ-450: the runtime role only reads the bypass list; reporting and the system role have no access', async () => {
    const rows = await superRows<{ g: string }>(
      `SELECT grantee || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = 'quiet_hours_bypass'
          AND (grantee IN ('ps_readonly', 'ps_system')
               OR (grantee = 'ps_app' AND privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')))`,
    );
    expect(rows.map((r) => r.g)).toEqual(['ps_app:SELECT']);
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.quiet_hours_bypass (id, tenant_id, notification_type) VALUES ($1, $2, 'announcement')`,
          [ids.next(), TENANT_A],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('OQ-325 / CLAUDE.md 1.12: the stored platform list equals DEFAULT_QUIET_HOURS_BYPASS (payment_received, identity.otp)', async () => {
    const rows = await superRows<{ notification_type: string | null; template_key: string | null; version: number }>(
      `SELECT notification_type, template_key, version FROM communications.quiet_hours_bypass
        WHERE tenant_id IS NULL ORDER BY notification_type NULLS LAST`,
    );
    expect(rows).toEqual([
      { notification_type: 'payment_received', template_key: null, version: 1 },
      { notification_type: null, template_key: 'identity.otp', version: 1 },
    ]);
    const read = await withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
      new PgQuietHoursBypassReader(tx.client).get(),
    );
    expect(read).toEqual(DEFAULT_QUIET_HOURS_BYPASS);
  });

  it('OQ-325: a row needs exactly one of a notification type or a template key', async () => {
    for (const [type, key] of [
      [null, null],
      ['announcement', 'communications.announcement'],
    ])
      await expect(
        db.superPool.query(
          `INSERT INTO communications.quiet_hours_bypass (id, notification_type, template_key) VALUES ($1, $2, $3)`,
          [ids.next(), type, key],
        ),
      ).rejects.toThrow(/check constraint/);
  });
});

describe('ADR-0018 Addendum G migration 0144: the hold mark of a queued message', () => {
  it('COM-09: held_for is only quiet_hours, and a held message always has its not_before', async () => {
    const id = await emailOf(TENANT_A, PROPERTY_A2);
    await expect(
      db.superPool.query(`UPDATE communications.message SET held_for = 'other', not_before = now() WHERE id = $1`, [
        id,
      ]),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.superPool.query(
        `UPDATE communications.message SET held_for = 'quiet_hours', not_before = NULL WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe('COM-09 the channel setting adapter and the settings use case keep the quiet hours', () => {
  it('COM-09: GET answers the stored window; PUT stores a new one at the next version, audited; a PUT without it keeps it', async () => {
    const s = new ChannelSettingsService(settingsDeps());
    const ta = actor('TENANT_ADMIN', TENANT_A, PROPERTY_A3);
    const g = await s.get(ta, PROPERTY_A3, meta);
    expect(g.ok && g.value).toMatchObject({ version: 0, quietHours: { enabled: false, start: '22:00', end: '07:00' } });
    const quietHours = { enabled: false, start: '21:30', end: '06:45' };
    const p = await s.put(ta, PROPERTY_A3, { version: 0, enabledChannels: ['in_app', 'email'], quietHours }, meta);
    expect(p.ok && p.value).toMatchObject({ version: 1, quietHours });
    const k = await s.put(ta, PROPERTY_A3, { version: 1, enabledChannels: ['in_app'] }, meta);
    expect(k.ok && k.value).toMatchObject({ version: 2, enabledChannels: ['in_app'], quietHours });
    const audit = await superRows<{ after: unknown }>(
      `SELECT after FROM audit.audit_log WHERE entity_type = 'property_channel_setting' AND property_id = $1 ORDER BY occurred_at, id`,
      [PROPERTY_A3],
    );
    expect(audit[0]?.after).toEqual({ enabledChannels: ['in_app', 'email'], quietHours });
    flag = false;
    const off = await s.get(ta, PROPERTY_A3, meta);
    expect(off.ok && 'quietHours' in off.value).toBe(false);
  });
});

describe('COM-09 / BR-COM-05 intake, dispatch and the sweep on PostgreSQL', () => {
  it('COM-09: intake inside the window queues the email held until 07:00 IST (not_before, held_for); the in-app item is written at once', async () => {
    const id = await emailOf();
    expect(await messageRow(id)).toEqual({
      status: 'queued',
      attempts: 0,
      not_before: WINDOW_END,
      held_for: 'quiet_hours',
    });
    const [n] = await superRows<{ decisions: unknown[] }>(
      `SELECT n.decisions FROM communications.notification n JOIN communications.message m ON m.notification_id = n.id
        WHERE m.id = $1`,
      [id],
    );
    expect(n?.decisions[1]).toEqual({
      channel: 'email',
      outcome: 'held',
      reason: null,
      heldUntil: WINDOW_END.toISOString(),
    });
  });

  it('COM-09: dispatch before the end sends nothing; the first sweep after 07:00 IST sends it once', async () => {
    const id = await emailOf();
    const d = new DispatchService(deps());
    expect(await d.dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id })).toEqual({
      status: 'skipped',
    });
    expect(email.sent).toEqual([]);
    now = new Date(WINDOW_END.getTime() + 60_000);
    await d.sweep(TENANT_A);
    await d.sweep(TENANT_A);
    expect(email.sent.filter((m) => m.clientReference === id)).toHaveLength(1);
    expect(await messageRow(id)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('COM-09 / OQ-452: the flag off releases the held messages at the next sweep, inside the window; each is sent once', async () => {
    const id = await emailOf();
    flag = false;
    // ADR-0018: the sweep picks a message queued over two minutes ago (the stranded rule); still inside the window.
    now = new Date(INSIDE.getTime() + 3 * 60_000);
    const d = new DispatchService(deps());
    await d.sweep(TENANT_A);
    await d.sweep(TENANT_A);
    expect(email.sent.filter((m) => m.clientReference === id)).toHaveLength(1);
    expect(await messageRow(id)).toMatchObject({ status: 'sent', held_for: null });
  });

  it('COM-09 / OQ-451: a released message claimed inside the window is held again (no attempt spent, lease cleared), never sent early', async () => {
    const id = await emailOf();
    const released = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoldRepository(tx.client, clock).release(now, { kind: 'property', propertyId: PROPERTY_A }),
    );
    expect(released).toBeGreaterThanOrEqual(1);
    expect(await messageRow(id)).toMatchObject({ not_before: INSIDE, held_for: null });
    const r = await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id });
    expect(r).toEqual({ status: 'held', notBefore: WINDOW_END });
    expect(email.sent).toEqual([]);
    expect(await messageRow(id)).toEqual({
      status: 'queued',
      attempts: 0,
      not_before: WINDOW_END,
      held_for: 'quiet_hours',
    });
    expect(counted.find((c) => c.name === 'quiet_hours_held')?.attrs).toEqual({ tenantId: TENANT_A, channel: 'email' });
  });

  it('COM-09 / OQ-452: with the flag on, the sweep releases only the holds of properties whose quiet hours are not enabled', async () => {
    const kept = await emailOf();
    const other = await emailOf(TENANT_A, PROPERTY_A2);
    // A hold left on a property whose quiet hours are off (they were switched off meanwhile).
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoldRepository(tx.client, clock).hold(other, WINDOW_END),
    );
    const released = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoldRepository(tx.client, clock).release(now, { kind: 'not_enabled' }),
    );
    expect(released).toBeGreaterThanOrEqual(1);
    expect(await messageRow(other)).toMatchObject({ not_before: INSIDE, held_for: null });
    expect(await messageRow(kept)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
  });

  it('BR-COM-04 / OQ-451: a retry backoff is not a hold (held_for cleared), so a release never cuts a backoff short', async () => {
    const id = await emailOf();
    now = new Date(WINDOW_END.getTime() + 60_000);
    email.failNext('transient');
    const r = await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: PROPERTY_A, messageId: id });
    expect(r.status).toBe('retry');
    expect(await messageRow(id)).toMatchObject({ status: 'queued', attempts: 1, held_for: null });
  });

  it('COM-09: a property with quiet hours off (no row) queues at once', async () => {
    const id = await emailOf(TENANT_A, PROPERTY_A2);
    expect(await messageRow(id)).toMatchObject({ not_before: null, held_for: null });
  });
});

describe('@isolation NFR-08 the quiet-hours holds and the bypass list never cross tenants or properties', () => {
  it('NFR-08: a release in tenant A (all its holds) leaves the held messages of tenant B held', async () => {
    const b = await emailOf(TENANT_B, PROPERTY_B, MEMBER_B);
    expect(await messageRow(b)).toMatchObject({ held_for: 'quiet_hours' });
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoldRepository(tx.client, clock).release(now, { kind: 'all' }),
    );
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoldRepository(tx.client, clock).release(now, { kind: 'property', propertyId: PROPERTY_B }),
    );
    expect(await messageRow(b)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
  });

  it('NFR-08: tenant A cannot hold a message of tenant B; a property-scoped transaction cannot hold another property', async () => {
    const b = await emailOf(TENANT_B, PROPERTY_B, MEMBER_B);
    const a2 = await emailOf(TENANT_A, PROPERTY_A2);
    const later = new Date(WINDOW_END.getTime() + 3_600_000);
    expect(
      await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
        new PgQuietHoldRepository(tx.client, clock).hold(b, later),
      ),
    ).toBe(false);
    expect(
      await withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: PROPERTY_A }, (tx) =>
        new PgQuietHoldRepository(tx.client, clock).hold(a2, later),
      ),
    ).toBe(false);
    expect(await messageRow(b)).toMatchObject({ not_before: WINDOW_END });
    expect(await messageRow(a2)).toMatchObject({ not_before: null });
  });

  it("NFR-08: a tenant's own bypass row is read by that tenant only; no context reads nothing", async () => {
    await db.superPool.query(
      `INSERT INTO communications.quiet_hours_bypass (id, tenant_id, notification_type) VALUES ($1, $2, 'announcement')`,
      [ids.next(), TENANT_A],
    );
    const a = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoursBypassReader(tx.client).get(),
    );
    const b = await withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
      new PgQuietHoursBypassReader(tx.client).get(),
    );
    expect(a.notificationTypes).toContain('announcement');
    expect(b).toEqual(DEFAULT_QUIET_HOURS_BYPASS);
    const none = await db.appPool.query(`SELECT count(*)::int AS n FROM communications.quiet_hours_bypass`);
    expect(none.rows[0]?.n).toBe(0);
  });
});
