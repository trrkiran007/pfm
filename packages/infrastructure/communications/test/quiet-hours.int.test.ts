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
import type { Actor, Clock, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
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

/** R57: a property's current zone as Tenancy's facts give it (Asia/Kolkata unless a test moves it). */
const ZONES: Record<string, string> = {};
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
            timezone: ZONES[id] ?? 'Asia/Kolkata',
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

  // A15 (R53, OQ-448): the platform list gains identity.invitation (migration 0145); the rows are ordered by both columns now
  // that two template keys are stored.
  it('OQ-325 / R53 / CLAUDE.md 1.12: the stored platform list equals DEFAULT_QUIET_HOURS_BYPASS (payment_received, identity.invitation, identity.otp)', async () => {
    const rows = await superRows<{ notification_type: string | null; template_key: string | null; version: number }>(
      `SELECT notification_type, template_key, version FROM communications.quiet_hours_bypass
        WHERE tenant_id IS NULL ORDER BY notification_type NULLS LAST, template_key NULLS LAST`,
    );
    expect(rows).toEqual([
      { notification_type: 'payment_received', template_key: null, version: 1 },
      { notification_type: null, template_key: 'identity.invitation', version: 1 },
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

// ---- I7 slice 8 fix pass (R56.3): the contract-tester proposals ----

// ---- contract-tester proposals (I7 slice 8): append to packages/infrastructure/communications/test/quiet-hours.int.test.ts ----
// Uses the file's own helpers (db, ids, deps, settingsDeps, actor, emailOf, messageRow, superRows, PROPS, clock, now, email).
// Every case uses its own property so it does not depend on the rows earlier cases leave behind.

/** A fresh property of tenant A whose quiet hours are 22:00 to 07:00 on (or no setting row when `quiet` is false). */
async function freshProperty(quiet: boolean): Promise<Uuid> {
  const p = ids.next();
  PROPS[p] = TENANT_A;
  if (quiet)
    await db.superPool.query(
      `INSERT INTO communications.property_channel_setting
         (id, tenant_id, property_id, enabled_channels, quiet_hours_enabled, quiet_hours_start, quiet_hours_end)
       VALUES ($1, $2, $3, ARRAY['in_app', 'email'], true, '22:00', '07:00')`,
      [ids.next(), TENANT_A, p],
    );
  return p;
}

describe('CT COM-09 the adapters keep and read exactly what is stored', () => {
  it('COM-09: a PUT without quiet hours keeps ENABLED quiet hours enabled, with their start and end (the update never resets them)', async () => {
    const p = await freshProperty(false);
    const s = new ChannelSettingsService(settingsDeps());
    const ta = actor('TENANT_ADMIN', TENANT_A, p);
    const quietHours = { enabled: true, start: '21:30', end: '06:45' };
    const first = await s.put(ta, p, { version: 0, enabledChannels: ['in_app', 'email'], quietHours }, meta);
    expect(first.ok && first.value).toMatchObject({ version: 1, quietHours });
    const kept = await s.put(ta, p, { version: 1, enabledChannels: ['in_app'] }, meta);
    expect(kept.ok && kept.value).toMatchObject({ version: 2, enabledChannels: ['in_app'], quietHours });
    expect(
      await superRows(
        `SELECT quiet_hours_enabled, quiet_hours_start, quiet_hours_end FROM communications.property_channel_setting
          WHERE property_id = $1`,
        [p],
      ),
    ).toEqual([{ quiet_hours_enabled: true, quiet_hours_start: '21:30', quiet_hours_end: '06:45' }]);
  });

  it('OQ-325: a soft-deleted bypass row is not read (deleted_at): the tenant sees the platform list only', async () => {
    const t = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.quiet_hours_bypass (id, tenant_id, notification_type, deleted_at)
       VALUES ($1, $2, 'dues_reminder', now())`,
      [ids.next(), t],
    );
    const read = await withTenantTransaction(db.appPool, { tenantId: t }, (tx) =>
      new PgQuietHoursBypassReader(tx.client).get(),
    );
    expect(read).toEqual(DEFAULT_QUIET_HOURS_BYPASS);
  });

  it('COM-09: hold refuses a message that is no longer queued (false, the row unchanged)', async () => {
    const p = await freshProperty(false);
    const id = await emailOf(TENANT_A, p);
    const r = await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: p, messageId: id });
    expect(r.status).toBe('sent');
    const held = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      new PgQuietHoldRepository(tx.client, clock).hold(id, WINDOW_END),
    );
    expect(held).toBe(false);
    expect(await messageRow(id)).toMatchObject({ status: 'sent', not_before: null, held_for: null });
  });
});

describe('CT COM-09 / OQ-452 what a release frees and counts', () => {
  it('COM-09: a release frees and counts only holds still ahead of now (not_before > now): at the window end it frees none', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    expect(await messageRow(id)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
    const release = (at: Date) =>
      withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: p }, (tx) =>
        new PgQuietHoldRepository(tx.client, clock).release(at, { kind: 'property', propertyId: p }),
      );
    expect(await release(new Date(WINDOW_END.getTime() + 60_000))).toBe(0);
    expect(await release(WINDOW_END)).toBe(0);
    expect(await messageRow(id)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
    expect(await release(new Date(WINDOW_END.getTime() - 1))).toBe(1);
  });

  it('BR-COM-04 / OQ-452: a release (flag off: every hold of the tenant) never moves a retry backoff', async () => {
    const p = await freshProperty(false);
    const id = await emailOf(TENANT_A, p);
    email.failNext('transient');
    const r = await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: p, messageId: id });
    expect(r.status).toBe('retry');
    const backoff = await messageRow(id);
    expect(backoff).toMatchObject({ status: 'queued', attempts: 1, held_for: null });
    expect(backoff!.not_before!.getTime()).toBeGreaterThan(now.getTime());
    for (const which of [{ kind: 'all' }, { kind: 'not_enabled' }, { kind: 'property', propertyId: p }] as const)
      await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
        new PgQuietHoldRepository(tx.client, clock).release(now, which),
      );
    expect(await messageRow(id)).toEqual(backoff);
  });
});

describe('CT COM-09 / OQ-452 which holds each release frees (the port contract, under a tenant-wide transaction)', () => {
  const holdRepo = (fn: (r: PgQuietHoldRepository) => Promise<unknown>) =>
    withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) => fn(new PgQuietHoldRepository(tx.client, clock)));

  it('OQ-452: not_enabled frees the holds of a property whose stored row has quiet hours switched OFF (not only of one with no row)', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    expect(await messageRow(id)).toMatchObject({ held_for: 'quiet_hours' });
    await db.superPool.query(
      `UPDATE communications.property_channel_setting SET quiet_hours_enabled = false WHERE property_id = $1`,
      [p],
    );
    await holdRepo((r) => r.release(now, { kind: 'not_enabled' }));
    expect(await messageRow(id)).toMatchObject({ not_before: now, held_for: null });
  });

  it('OQ-452: not_enabled frees the holds of a property whose setting row is soft-deleted (read as no setting, as get() does)', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    await db.superPool.query(
      `UPDATE communications.property_channel_setting SET deleted_at = now() WHERE property_id = $1`,
      [p],
    );
    await holdRepo((r) => r.release(now, { kind: 'not_enabled' }));
    expect(await messageRow(id)).toMatchObject({ not_before: now, held_for: null });
  });

  it('OQ-452: a property release frees that property only, even in a tenant-wide transaction (another property stays held)', async () => {
    const p1 = await freshProperty(true);
    const p2 = await freshProperty(true);
    const m1 = await emailOf(TENANT_A, p1);
    const m2 = await emailOf(TENANT_A, p2);
    expect(await holdRepo((r) => r.release(now, { kind: 'property', propertyId: p1 }))).toBe(1);
    expect(await messageRow(m1)).toMatchObject({ not_before: now, held_for: null });
    expect(await messageRow(m2)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
  });
});

describe('CT ADR-0004 / OQ-325 migration 0143: the checks and the restrictive property policy, by behaviour', () => {
  it('COM-09 / OQ-449: the database refuses a start or an end with anything around HH:MM (anchored format)', async () => {
    for (const [start, end] of [
      ['22:00', '07:00x'],
      ['22:00', '107:00'],
      ['22:00', ' 07:00'],
      ['22:00x', '07:00'],
      ['122:00', '07:00'],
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

  it('OQ-325: a bypass row of a property must name its tenant (no orphan property row)', async () => {
    await expect(
      db.superPool.query(
        `INSERT INTO communications.quiet_hours_bypass (id, tenant_id, property_id, notification_type) VALUES ($1, NULL, $2, 'announcement')`,
        [ids.next(), ids.next()],
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it("@isolation NFR-08: a property's own bypass row is read in that property's scope only (RESTRICTIVE property_scope)", async () => {
    const p1 = ids.next();
    const p2 = ids.next();
    await db.superPool.query(
      `INSERT INTO communications.quiet_hours_bypass (id, tenant_id, property_id, notification_type) VALUES ($1, $2, $3, 'booking_reminder')`,
      [ids.next(), TENANT_A, p1],
    );
    const read = (propertyId: string) =>
      withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId }, (tx) =>
        new PgQuietHoursBypassReader(tx.client).get(),
      );
    expect((await read(p1)).notificationTypes).toContain('booking_reminder');
    expect((await read(p2)).notificationTypes).not.toContain('booking_reminder');
  });
});

describe('CT OQ-325 migration 0143: the bypass rows are well formed and unique', () => {
  const insertBypass = (cols: readonly string[], values: readonly unknown[]) =>
    db.superPool.query(
      `INSERT INTO communications.quiet_hours_bypass (id, ${cols.join(', ')})
       VALUES (${['$1', ...cols.map((_, i) => '$' + String(i + 2))].join(', ')})`,
      [ids.next(), ...values],
    );

  it('OQ-325: a notification type must be a lower-case snake_case name and a template key a dotted key, both bounded', async () => {
    const t = ids.next();
    await expect(insertBypass(['tenant_id', 'notification_type'], [t, 'Announcement'])).rejects.toThrow(
      /check constraint/,
    );
    await expect(insertBypass(['tenant_id', 'notification_type'], [t, 'x'.repeat(51)])).rejects.toThrow(
      /check constraint/,
    );
    await expect(insertBypass(['tenant_id', 'template_key'], [t, 'otp'])).rejects.toThrow(/check constraint/);
    await expect(insertBypass(['tenant_id', 'template_key'], [t, 'identity.' + 'o'.repeat(100)])).rejects.toThrow(
      /check constraint/,
    );
  });

  it('OQ-325: the same entry cannot be stored twice in one scope (the platform list included); version starts at 1', async () => {
    await expect(insertBypass(['notification_type'], ['payment_received'])).rejects.toThrow(/duplicate key/);
    const t = ids.next();
    await insertBypass(['tenant_id', 'template_key'], [t, 'receivables.receipt.issued']);
    await expect(insertBypass(['tenant_id', 'template_key'], [t, 'receivables.receipt.issued'])).rejects.toThrow(
      /duplicate key/,
    );
    await expect(insertBypass(['tenant_id', 'notification_type', 'version'], [t, 'announcement', 0])).rejects.toThrow(
      /check constraint/,
    );
  });
});

// ---- I7 slice 8 fix pass (R56.3): the contract-tester probes (real code) ----

// ---- contract-tester PROBES (I7 slice 8), real code, expected to pass: append to
// packages/infrastructure/communications/test/quiet-hours.int.test.ts (after quiet-hours.infra.int.test.append.ts, whose
// freshProperty() helper they use).

describe('PROBE COM-09 / OQ-452 a held message when the window is edited or switched off (real PostgreSQL)', () => {
  it('COM-09 / OQ-452: at 23:30 IST the window is moved to 23:45 to 07:00: the PUT frees the hold and the next sweep sends it once', async () => {
    const p = await freshProperty(false);
    const s = new ChannelSettingsService(settingsDeps());
    const ta = actor('TENANT_ADMIN', TENANT_A, p);
    const on = await s.put(
      ta,
      p,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: { enabled: true, start: '22:00', end: '07:00' } },
      meta,
    );
    expect(on.ok).toBe(true);
    const id = await emailOf(TENANT_A, p);
    expect(await messageRow(id)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
    const moved = await s.put(
      ta,
      p,
      { version: 1, enabledChannels: ['in_app', 'email'], quietHours: { enabled: true, start: '23:45', end: '07:00' } },
      meta,
    );
    expect(moved.ok).toBe(true);
    expect(await messageRow(id)).toMatchObject({ not_before: INSIDE, held_for: null });
    now = new Date(INSIDE.getTime() + 3 * 60_000); // 23:33 IST: outside the new window
    const d = new DispatchService(deps());
    await d.sweep(TENANT_A);
    await d.sweep(TENANT_A);
    expect(email.sent.filter((m) => m.clientReference === id)).toHaveLength(1);
    expect(await messageRow(id)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  // R54 adaptation: the PUT now moves the hold straight to 08:00 IST (no release-then-re-hold); the end state is unchanged.
  it('COM-09 / OQ-452 / R54: at 23:30 IST the window is extended to 22:00 to 08:00: the hold moves to 08:00 IST and stays until then', async () => {
    const p = await freshProperty(false);
    const s = new ChannelSettingsService(settingsDeps());
    const ta = actor('TENANT_ADMIN', TENANT_A, p);
    await s.put(
      ta,
      p,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: { enabled: true, start: '22:00', end: '07:00' } },
      meta,
    );
    const id = await emailOf(TENANT_A, p);
    await s.put(
      ta,
      p,
      { version: 1, enabledChannels: ['in_app', 'email'], quietHours: { enabled: true, start: '22:00', end: '08:00' } },
      meta,
    );
    now = new Date(INSIDE.getTime() + 3 * 60_000);
    await new DispatchService(deps()).sweep(TENANT_A);
    expect(email.sent.filter((m) => m.clientReference === id)).toHaveLength(0);
    expect(await messageRow(id)).toEqual({
      status: 'queued',
      attempts: 0,
      not_before: new Date('2026-12-15T02:30:00.000Z'),
      held_for: 'quiet_hours',
    });
  });

  it('COM-09 / OQ-452: switching quiet hours off by PUT frees the hold in the same transaction; the next sweep sends it once', async () => {
    const p = await freshProperty(false);
    const s = new ChannelSettingsService(settingsDeps());
    const ta = actor('TENANT_ADMIN', TENANT_A, p);
    await s.put(
      ta,
      p,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: { enabled: true, start: '22:00', end: '07:00' } },
      meta,
    );
    const id = await emailOf(TENANT_A, p);
    await s.put(
      ta,
      p,
      {
        version: 1,
        enabledChannels: ['in_app', 'email'],
        quietHours: { enabled: false, start: '22:00', end: '07:00' },
      },
      meta,
    );
    expect(await messageRow(id)).toMatchObject({ not_before: INSIDE, held_for: null });
    now = new Date(INSIDE.getTime() + 3 * 60_000);
    await new DispatchService(deps()).sweep(TENANT_A);
    expect(email.sent.filter((m) => m.clientReference === id)).toHaveLength(1);
  });

  it('COM-09: a held message dispatched exactly at the window end (07:00:00.000 IST) is sent, not held again (end exclusive)', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    now = WINDOW_END;
    const r = await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: p, messageId: id });
    expect(r.status).toBe('sent');
    expect(await messageRow(id)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('COM-09 / Q-12: flag on but the property quiet hours disabled: a notice at 23:30 IST is sent at once by dispatch', async () => {
    const p = await freshProperty(true);
    await db.superPool.query(
      `UPDATE communications.property_channel_setting SET quiet_hours_enabled = false WHERE property_id = $1`,
      [p],
    );
    const id = await emailOf(TENANT_A, p);
    expect(await messageRow(id)).toMatchObject({ not_before: null, held_for: null });
    expect(
      (await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: p, messageId: id })).status,
    ).toBe('sent');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 8 fix pass (R53, R54, R56, R57; ADR-0018 Amendment G1) on PostgreSQL.
// ---------------------------------------------------------------------------------------------------------------------------

const outboxOf = (aggregateId: string) =>
  superRows<{ type: string; property_id: string | null; payload: Record<string, unknown> }>(
    `SELECT type, property_id, payload FROM communications.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
    [aggregateId],
  );
const RESCHEDULED = 'communications.message.rescheduled.v1';

describe('R53 / OQ-448 migration 0145: the invitation is on the stored bypass list', () => {
  it('R53: the platform row identity.invitation exists (version 1) and every tenant reads it', async () => {
    expect(
      await superRows(
        `SELECT id::text, tenant_id, property_id, notification_type, version FROM communications.quiet_hours_bypass
          WHERE template_key = 'identity.invitation'`,
      ),
    ).toEqual([
      {
        id: '01936f00-0145-7000-8001-000000000001',
        tenant_id: null,
        property_id: null,
        notification_type: null,
        version: 1,
      },
    ]);
    const read = await withTenantTransaction(db.appPool, { tenantId: ids.next() }, (tx) =>
      new PgQuietHoursBypassReader(tx.client).get(),
    );
    expect(read.templateKeys).toContain('identity.invitation');
  });
});

describe('R54 / OQ-452 the move of a property holds (one UPDATE) and its timed dispatch', () => {
  const holdRepo = <T>(fn: (r: PgQuietHoldRepository) => Promise<T>, propertyId?: string) =>
    withTenantTransaction(db.appPool, { tenantId: TENANT_A, ...(propertyId ? { propertyId } : {}) }, (tx) =>
      fn(new PgQuietHoldRepository(tx.client, clock)),
    );

  it('R54: move sets every hold of the property still ahead of now to the new end (still held) and returns only the rows it changed', async () => {
    const p = await freshProperty(true);
    const m1 = await emailOf(TENANT_A, p);
    const m2 = await emailOf(TENANT_A, p);
    const later = new Date('2026-12-15T02:30:00.000Z');
    const moved = await holdRepo((r) => r.move(now, { kind: 'property', propertyId: p }, later));
    expect(moved.map((m) => m.id).sort()).toEqual([m1, m2].sort());
    for (const m of moved) expect(m).toEqual({ id: m.id, propertyId: p, channel: 'email', notBefore: later });
    expect(await messageRow(m1)).toMatchObject({ not_before: later, held_for: 'quiet_hours' });
    expect(await holdRepo((r) => r.move(now, { kind: 'property', propertyId: p }, later))).toEqual([]);
    const freed = await holdRepo((r) => r.move(now, { kind: 'property', propertyId: p }, null));
    expect(freed.map((m) => m.notBefore)).toEqual([now, now]);
    expect(await messageRow(m2)).toMatchObject({ not_before: now, held_for: null });
  });

  it('R54 / OQ-452: at 23:30 IST a window PUT to 22:00 to 08:00 moves the hold and writes its message.rescheduled.v1 in the same transaction', async () => {
    const p = await freshProperty(false);
    const s = new ChannelSettingsService(settingsDeps());
    const ta = actor('TENANT_ADMIN', TENANT_A, p);
    const night = { enabled: true, start: '22:00', end: '07:00' };
    await s.put(ta, p, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night }, meta);
    const id = await emailOf(TENANT_A, p);
    await s.put(
      ta,
      p,
      { version: 1, enabledChannels: ['in_app', 'email'], quietHours: { ...night, end: '08:00' } },
      meta,
    );
    const end = new Date('2026-12-15T02:30:00.000Z');
    expect(await messageRow(id)).toMatchObject({ not_before: end, held_for: 'quiet_hours' });
    expect((await outboxOf(id)).filter((e) => e.type === RESCHEDULED)).toEqual([
      { type: RESCHEDULED, property_id: p, payload: { messageId: id, channel: 'email', notBefore: end.toISOString() } },
    ]);
  });

  it('m7 / R54: a PUT that fails after the move rolls the move back with its transaction (the hold and the setting are unchanged)', async () => {
    const p = await freshProperty(false);
    const night = { enabled: true, start: '22:00', end: '07:00' };
    const ta = actor('TENANT_ADMIN', TENANT_A, p);
    await new ChannelSettingsService(settingsDeps()).put(
      ta,
      p,
      { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night },
      meta,
    );
    const id = await emailOf(TENANT_A, p);
    const base = new PgCommunicationsSettingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
    const failing: CommunicationsSettingsDeps = {
      ...settingsDeps(),
      uow: {
        run: (scope, fn) =>
          base.run(scope, (tx) => {
            const h = tx.quietHolds!;
            return fn({
              ...tx,
              quietHolds: {
                hold: (i, u) => h.hold(i, u),
                release: (n, w) => h.release(n, w),
                move: async (n, w, u) => {
                  await h.move(n, w, u);
                  throw new Error('synthetic failure after the move');
                },
              },
            });
          }),
      },
    };
    await expect(
      new ChannelSettingsService(failing).put(
        ta,
        p,
        { version: 1, enabledChannels: ['in_app', 'email'], quietHours: { ...night, enabled: false } },
        meta,
      ),
    ).rejects.toThrow(/synthetic failure/);
    expect(await messageRow(id)).toMatchObject({ not_before: WINDOW_END, held_for: 'quiet_hours' });
    expect(
      await superRows(
        `SELECT version, quiet_hours_enabled FROM communications.property_channel_setting WHERE property_id = $1`,
        [p],
      ),
    ).toEqual([{ version: 1, quiet_hours_enabled: true }]);
    expect((await outboxOf(id)).filter((e) => e.type === RESCHEDULED)).toEqual([]);
  });

  it('R54 / OQ-451 / O5: a re-hold at dispatch writes a queued -> queued quiet_hours message event and its message.rescheduled.v1', async () => {
    const p = await freshProperty(true);
    now = new Date('2026-12-14T16:29:00.000Z'); // 21:59 IST: queued to send at once
    const id = await emailOf(TENANT_A, p);
    now = new Date('2026-12-14T16:31:00.000Z'); // 22:01 IST
    expect(await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: p, messageId: id })).toEqual({
      status: 'held',
      notBefore: WINDOW_END,
    });
    expect(
      await superRows(
        `SELECT from_status, to_status, code FROM communications.message_event WHERE message_id = $1 ORDER BY at, id`,
        [id],
      ),
    ).toEqual([
      { from_status: null, to_status: 'queued', code: null },
      { from_status: 'queued', to_status: 'queued', code: 'quiet_hours' },
    ]);
    expect((await outboxOf(id)).map((e) => [e.type, e.payload.notBefore])).toEqual([
      ['communications.message.queued.v1', null],
      [RESCHEDULED, WINDOW_END.toISOString()],
    ]);
  });

  it('n1: a held message sent at the window end has its hold mark cleared by the attempt (held_for is NULL on the sent row)', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    now = WINDOW_END;
    expect(
      (await new DispatchService(deps()).dispatch({ tenantId: TENANT_A, propertyId: p, messageId: id })).status,
    ).toBe('sent');
    expect(await messageRow(id)).toMatchObject({ status: 'sent', held_for: null });
  });

  it('m7 / BR-COM-06: a message held across a month end (31 January 23:30 IST to 1 February 07:00 IST) is metered once, in the month it is sent', async () => {
    const t = ids.next();
    const p = ids.next();
    PROPS[p] = t;
    await db.superPool.query(
      `INSERT INTO communications.property_channel_setting
         (id, tenant_id, property_id, enabled_channels, quiet_hours_enabled, quiet_hours_start, quiet_hours_end)
       VALUES ($1, $2, $3, ARRAY['in_app', 'email'], true, '22:00', '07:00')`,
      [ids.next(), t, p],
    );
    const m = ids.next();
    const memberDeps = (): DeliveryDeps => ({
      ...deps(),
      members: {
        getMembers: async (_t, _p, list) =>
          list.map((id) => ({
            id,
            name: 'Synthetic Resident',
            email: 'resident@example.test',
            mobile: null,
            status: 'active',
          })),
      },
    });
    now = new Date('2027-01-31T18:00:00.000Z');
    const r = request(t, p, m);
    await new IntakeService(memberDeps()).handle(r);
    const [row] = await superRows<{ id: string }>(
      `SELECT id FROM communications.message WHERE source_event_id = $1 AND channel = 'email'`,
      [r.eventId],
    );
    const end = new Date('2027-02-01T01:30:00.000Z');
    expect(await messageRow(row!.id)).toMatchObject({ not_before: end, held_for: 'quiet_hours' });
    const usage = () =>
      superRows<{ usage_month: string; channel: string; count: number }>(
        `SELECT usage_month, channel, count::int AS count FROM communications.usage_counter WHERE tenant_id = $1 ORDER BY usage_month`,
        [t],
      );
    expect(await usage()).toEqual([]);
    now = end;
    await new DispatchService(memberDeps()).dispatch({ tenantId: t, propertyId: p, messageId: row!.id });
    await new DispatchService(memberDeps()).sweep(t);
    expect(await usage()).toEqual([{ usage_month: '2027-02', channel: 'email', count: 1 }]);
  });
});

describe('R56 the reads fail safe and lock on PostgreSQL', () => {
  it('R56: a bypass read that fails (lock timeout) throws without spoiling the transaction: the next statement still runs', async () => {
    const locker = await db.superPool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE communications.quiet_hours_bypass IN ACCESS EXCLUSIVE MODE');
      const after = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async (tx) => {
        await tx.client.query(`SET LOCAL lock_timeout = '200ms'`);
        await expect(new PgQuietHoursBypassReader(tx.client).get()).rejects.toThrow(/lock timeout/);
        const { rows } = await tx.client.query<{ one: number }>('SELECT 1 AS one');
        return rows[0]?.one;
      });
      expect(after).toBe(1);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
  });

  it('R56.2: the setting read FOR SHARE (intake and fan-out with quiet hours on) makes a concurrent window PUT wait for the hold to commit', async () => {
    const p = await freshProperty(true);
    const uow = new PgCommunicationsSettingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
    const other = await db.superPool.connect();
    try {
      await uow.run({ tenantId: TENANT_A, propertyId: p, userId: null }, async (tx) => {
        expect((await tx.channelSettings.get({ forShare: true }))?.quietHours).toEqual({
          enabled: true,
          start: '22:00',
          end: '07:00',
        });
        await other.query('BEGIN');
        await other.query(`SET LOCAL lock_timeout = '200ms'`);
        await expect(
          other.query(
            `UPDATE communications.property_channel_setting SET quiet_hours_end = '08:00' WHERE property_id = $1`,
            [p],
          ),
        ).rejects.toThrow(/lock timeout/);
        await other.query('ROLLBACK');
      });
    } finally {
      other.release();
    }
  });
});

describe('R57 / COM-09 the holds follow the property timezone on PostgreSQL (tenancy.property.updated.v1)', () => {
  it('R57: an eastward move (Asia/Tokyo) brings the hold earlier, a westward one (Asia/Dubai) takes it later; each is rescheduled; the inbox dedupes', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    const changed = (eventId: string) =>
      new DispatchService(deps()).propertyChanged({ eventId, tenantId: TENANT_A, propertyId: p });
    ZONES[p] = 'Asia/Tokyo';
    const east = ids.next();
    expect(await changed(east)).toEqual({ moved: 1 });
    expect(await messageRow(id)).toMatchObject({
      not_before: new Date('2026-12-14T22:00:00.000Z'),
      held_for: 'quiet_hours',
    });
    expect(await changed(east)).toEqual({ moved: 0 });
    ZONES[p] = 'Asia/Dubai';
    expect(await changed(ids.next())).toEqual({ moved: 1 });
    expect(await messageRow(id)).toMatchObject({
      not_before: new Date('2026-12-15T03:00:00.000Z'),
      held_for: 'quiet_hours',
    });
    expect((await outboxOf(id)).filter((e) => e.type === RESCHEDULED).map((e) => e.payload.notBefore)).toEqual([
      '2026-12-14T22:00:00.000Z',
      '2026-12-15T03:00:00.000Z',
    ]);
    expect(
      await superRows(
        `SELECT count(*)::int AS n FROM communications.inbox_event WHERE consumer = $1 AND event_id = $2`,
        ['communications.quiet-hours-zone', east],
      ),
    ).toEqual([{ n: 1 }]);
  });
});

describe('R67 / T-m2 @isolation the zone consumer never moves another tenant’s holds (I7 exit fix pass)', () => {
  it('T-m2 @isolation: a tenant-B property event naming A’s property moves no hold of A, even when the facts port answers the property for B', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    const held = await messageRow(id);
    expect(held).toMatchObject({ held_for: 'quiet_hours' });
    ZONES[p] = 'Asia/Tokyo';
    // As Tenancy would answer for B: no such property (nothing moved, the missing fact counted).
    const asB = (d: DeliveryDeps) =>
      new DispatchService(d).propertyChanged({ eventId: ids.next(), tenantId: TENANT_B, propertyId: p });
    expect(await asB(deps())).toEqual({ moved: 0 });
    // A facts port that wrongly answers A's property for B: B's transaction (RLS) still sees no hold of A to move or release.
    const lying = deps();
    const leaky: DeliveryDeps = {
      ...lying,
      properties: {
        facts: async (_t, list) =>
          list.map((x) => ({
            id: x,
            name: 'Synthetic',
            status: 'active',
            timezone: ZONES[x] ?? 'Asia/Kolkata',
            notificationTypes: TYPES,
          })),
      },
    };
    expect(await asB(leaky)).toEqual({ moved: 0 });
    expect(await messageRow(id)).toEqual(held);
    expect((await outboxOf(id)).filter((e) => e.type === RESCHEDULED)).toEqual([]);
    // The same event in A moves it (the test would pass vacuously otherwise).
    expect(
      await new DispatchService(deps()).propertyChanged({ eventId: ids.next(), tenantId: TENANT_A, propertyId: p }),
    ).toEqual({ moved: 1 });
    delete ZONES[p];
  });
});

describe('R67 / T-n2 @isolation the quiet-hold writes name their tenant explicitly (defence in depth beside RLS)', () => {
  /** The repository on a connection that bypasses RLS (the owner's view), with tenant B as the transaction's context. */
  async function asBWithoutRls<T>(fn: (r: PgQuietHoldRepository) => Promise<T>): Promise<T> {
    const c = await db.superPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_B]);
      const out = await fn(new PgQuietHoldRepository(c, clock));
      await c.query('ROLLBACK');
      return out;
    } finally {
      c.release();
    }
  }

  it('T-n2 @isolation: with tenant B as context, hold and move change no message of tenant A even where RLS does not apply', async () => {
    const p = await freshProperty(true);
    const id = await emailOf(TENANT_A, p);
    const before = await messageRow(id);
    expect(before).toMatchObject({ held_for: 'quiet_hours' });
    expect(await asBWithoutRls((r) => r.hold(id, new Date(now.getTime() + 3_600_000)))).toBe(false);
    expect(await asBWithoutRls((r) => r.move(now, { kind: 'property', propertyId: p }, null))).toEqual([]);
    // A move of all B's holds moves B's own (earlier tests hold some), never A's.
    const all = await asBWithoutRls((r) => r.move(now, { kind: 'all' }, null));
    expect(all.map((m) => m.id)).not.toContain(id);
    const tenants = await superRows<{ tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM communications.message WHERE id = ANY($1::uuid[])`,
      [all.map((m) => m.id)],
    );
    expect(tenants.every((t) => t.tenant_id === TENANT_B)).toBe(true);
    expect(await messageRow(id)).toEqual(before);
  });
});
