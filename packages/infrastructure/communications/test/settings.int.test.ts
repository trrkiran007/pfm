import {
  PreferenceSeeder,
  PreferenceService,
  RecordedWhatsAppConsent,
  UsageService,
  ChannelSettingsService,
  type CommunicationsSettingsDeps,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import type { Actor, Clock, Grant, TenantRole } from '@propsquare/shared-kernel';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_PREFERENCE_TABLES,
  COMMUNICATIONS_USAGE_TABLES,
  PgCommunicationsSettingsUnitOfWork,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, NFR-10, OQ-324, OQ-329, OQ-330, OQ-336, OQ-340, NFR-08): migrations 0118 to 0120 and the
 * settings adapters against a real PostgreSQL: RLS enabled and forced with the tenant and property policies, no DELETE for the
 * runtime role, consent and alert markers append-only, the COM-06 floor as a constraint, the use cases end to end, exactly one
 * plan-limit alert under concurrent sends, and the additive notification types on the templates and properties.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-11T04:30:00.000Z');
const clock: Clock = { now: () => NOW };
const meta: RequestMeta = { requestId: 'req-int', ip: null, userAgent: null };
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const PROPERTY_A = ids.next();
const PROPERTY_A2 = ids.next();
const PROPERTY_B = ids.next();
const USER = ids.next();
const MEMBER_A = ids.next();
const ALL_TABLES = [...COMMUNICATIONS_PREFERENCE_TABLES, ...COMMUNICATIONS_USAGE_TABLES];

let limit: number | null = 10;
let memberOfUser: string | null = MEMBER_A;
const monitor: { kind: string; name: string }[] = [];

function deps(): CommunicationsSettingsDeps {
  return {
    uow: new PgCommunicationsSettingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock }),
    denials: { recordDenied: async () => undefined },
    ids,
    clock,
    properties: {
      facts: async (tenantId, list) =>
        [PROPERTY_A, PROPERTY_A2, PROPERTY_B]
          .filter((p) => list.includes(p) && (p === PROPERTY_B) === (tenantId === TENANT_B))
          .map((id) => ({ id, name: 'Synthetic', status: 'active', timezone: 'Asia/Kolkata', notificationTypes: [] })),
    },
    modules: { isEnabled: async () => true },
    plans: {
      enabledChannels: async () => ['in_app', 'email', 'whatsapp'],
      monthlyNotificationLimit: async () => limit,
    },
    members: { memberIdForUser: async () => memberOfUser },
    monitor: {
      count: (name) => monitor.push({ kind: 'count', name }),
      alert: (name) => monitor.push({ kind: 'alert', name }),
    },
  };
}

const actor = (role: TenantRole, tenantId = TENANT_A, propertyId: string | null = PROPERTY_A): Actor => ({
  userId: USER,
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: propertyId,
  grants: [{ role, tenantId, propertyId: role === 'TENANT_ADMIN' ? null : propertyId } as Grant],
});

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const superRows = async (sql: string, params: unknown[] = []) => (await db.superPool.query(sql, params)).rows;

describe('ADR-0004 / ADR-0018 migrations 0118 and 0119', () => {
  it('NFR-08: RLS is enabled and forced on the five tables, each with the tenant policy (and the property policy where scoped)', async () => {
    const rows = await superRows(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c
        WHERE c.relnamespace = 'communications'::regnamespace AND c.relname = ANY($1::text[]) ORDER BY 1`,
      [ALL_TABLES],
    );
    expect(rows).toHaveLength(5);
    for (const r of rows) expect([r.relname, r.on, r.forced]).toEqual([r.relname, true, true]);
    const policies = (
      await superRows(
        `SELECT tablename || '.' || policyname AS p FROM pg_policies WHERE schemaname = 'communications' AND tablename = ANY($1::text[])`,
        [ALL_TABLES],
      )
    ).map((r) => r.p);
    expect(policies.sort()).toEqual(
      [
        ...ALL_TABLES.map((t) => `${t}.tenant_isolation`),
        ...COMMUNICATIONS_PREFERENCE_TABLES.map((t) => `${t}.property_scope`),
      ].sort(),
    );
  });

  it('OQ-330 / BR-COM-06: ps_app never deletes; consent and alert markers are append-only; reporting and the system role have no access', async () => {
    const rows = await superRows(
      `SELECT grantee || ':' || table_name || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = ANY($1::text[])
          AND (grantee IN ('ps_readonly', 'ps_system')
               OR (grantee = 'ps_app' AND (privilege_type = 'DELETE'
                   OR (privilege_type = 'UPDATE' AND table_name IN ('channel_consent', 'usage_alert')))))`,
      [ALL_TABLES],
    );
    expect(rows).toEqual([]);
  });

  it('COM-06 / OQ-324: the database refuses in-app off for invoice_posted and payment_received', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.notification_preference
             (id, tenant_id, property_id, recipient_kind, recipient_id, notification_type, channel, enabled)
           VALUES ($1, $2, NULL, 'user', $3, 'invoice_posted', 'in_app', false)`,
          [ids.next(), TENANT_A, ids.next()],
        ),
      ),
    ).rejects.toThrow(/notification_preference_financial_in_app/);
  });
});

describe('COM-06 / OQ-330 preferences and consent through the real store', () => {
  it('COM-06: a member stores the matrix at version 1, then 2; a stale version is 409; the rows sit under the member property', async () => {
    memberOfUser = MEMBER_A;
    const s = new PreferenceService(deps());
    const first = await s.put(
      actor('CONSUMER'),
      { version: 0, changes: [{ type: 'announcement', channel: 'email', enabled: false }], whatsappConsent: null },
      meta,
    );
    expect(first.ok && first.value.version).toBe(1);
    const second = await s.put(
      actor('CONSUMER'),
      {
        version: 1,
        changes: [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
        whatsappConsent: 'grant',
      },
      meta,
    );
    if (!second.ok) throw new Error(second.error.code);
    expect(second.value.version).toBe(2);
    expect(second.value.whatsappConsent).toEqual({ granted: true, at: NOW.toISOString() });
    expect(second.value.entries.find((e) => e.type === 'announcement' && e.channel === 'email')?.enabled).toBe(false);
    const stale = await s.put(actor('CONSUMER'), { version: 1, changes: [], whatsappConsent: null }, meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const stored = await superRows(
      `SELECT DISTINCT tenant_id, property_id, version FROM communications.notification_preference WHERE recipient_id = $1`,
      [MEMBER_A],
    );
    expect(stored).toEqual([{ tenant_id: TENANT_A, property_id: PROPERTY_A, version: 2 }]);
    const audits = await superRows(
      `SELECT action FROM audit.audit_log WHERE entity_id = $1 AND action LIKE 'communications.preferences.%' ORDER BY occurred_at`,
      [MEMBER_A],
    );
    expect(audits.map((a) => a.action)).toEqual([
      'communications.preferences.updated',
      'communications.preferences.updated',
    ]);
  });

  it('OQ-330 / NFR-10: consent rows cannot be changed or deleted by the runtime role', async () => {
    for (const sql of [
      `UPDATE communications.channel_consent SET action = 'revoked'`,
      `DELETE FROM communications.channel_consent`,
    ])
      await expect(
        withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) => tx.client.query(sql)),
      ).rejects.toThrow(/permission denied/);
  });

  it('OQ-330 / OQ-355: RecordedWhatsAppConsent answers from the store (a user grant counts; another tenant does not)', async () => {
    memberOfUser = null;
    const consent = new RecordedWhatsAppConsent(deps());
    expect(await consent.hasConsent(TENANT_A, USER)).toBe(false);
    const r = await new PreferenceService(deps()).put(
      actor('PROPERTY_MANAGER'),
      { version: 0, changes: [], whatsappConsent: 'grant' },
      meta,
    );
    expect(r.ok && r.value.recipient).toEqual({ kind: 'user', propertyId: null });
    expect(await consent.hasConsent(TENANT_A, USER)).toBe(true);
    expect(await consent.hasConsent(TENANT_B, USER)).toBe(false);
    memberOfUser = MEMBER_A;
  });

  it('OQ-329: the seeder seeds once per event and the mirror applies a newer member version only', async () => {
    const member = ids.next();
    const s = new PreferenceSeeder(deps());
    const created = {
      consumer: 'communications.preferences-seeder',
      eventId: ids.next(),
      tenantId: TENANT_A,
      propertyId: PROPERTY_A2,
      memberId: member,
      legacy: { email: false, sms: false, push: true },
    };
    expect(await s.memberCreated(created)).toEqual({ ok: true, value: { duplicate: false, seeded: true } });
    expect(await s.memberCreated(created)).toEqual({ ok: true, value: { duplicate: true, seeded: false } });
    const change = (memberVersion: number, email: boolean) => ({
      consumer: 'communications.preferences-mirror',
      eventId: ids.next(),
      tenantId: TENANT_A,
      propertyId: PROPERTY_A2,
      memberId: member,
      memberVersion,
      before: { email: !email, sms: false, push: true },
      after: { email, sms: false, push: true },
    });
    expect(await s.legacyPrefsChanged(change(3, true))).toMatchObject({ ok: true, value: { applied: true } });
    expect(await s.legacyPrefsChanged(change(2, false))).toMatchObject({ ok: true, value: { applied: false } });
    const rows = await superRows(
      `SELECT bool_and(enabled) AS on, max(version) AS v, max(mirrored_member_version) AS m
         FROM communications.notification_preference WHERE recipient_id = $1 AND channel = 'email'`,
      [member],
    );
    expect(rows[0]).toEqual({ on: true, v: 2, m: 3 });
    const inbox = await superRows(`SELECT count(*)::int AS n FROM communications.inbox_event WHERE tenant_id = $1`, [
      TENANT_A,
    ]);
    expect(inbox[0]?.n).toBe(3);
  });
});

describe('COM-08 property channel settings through the real store', () => {
  it('COM-08: the default, a first write at version 1, an update at 2 and a stale version refused', async () => {
    const s = new ChannelSettingsService(deps());
    const d = await s.get(actor('TENANT_ADMIN'), PROPERTY_A, meta);
    expect(d.ok && d.value).toMatchObject({ enabledChannels: ['in_app', 'email'], version: 0 });
    const a = await s.put(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      { version: 0, enabledChannels: ['in_app', 'email', 'whatsapp'] },
      meta,
    );
    expect(a.ok && a.value).toMatchObject({ enabledChannels: ['in_app', 'email', 'whatsapp'], version: 1 });
    const b = await s.put(actor('PROPERTY_MANAGER'), PROPERTY_A, { version: 1, enabledChannels: ['in_app'] }, meta);
    expect(b.ok && b.value).toMatchObject({ enabledChannels: ['in_app'], version: 2 });
    const c = await s.put(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      { version: 1, enabledChannels: ['in_app', 'email'] },
      meta,
    );
    expect(!c.ok && c.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('BR-COM-06 / OQ-336 metering through the real store', () => {
  it('@concurrency BR-COM-06: 20 concurrent accepted sends crossing a limit of 10 raise exactly one alert and one event', async () => {
    limit = 10;
    monitor.length = 0;
    const u = new UsageService(deps());
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        u.recordAccepted({ tenantId: TENANT_B, channel: i % 2 ? 'email' : 'whatsapp', at: NOW }),
      ),
    );
    expect(results.filter((r) => r.alerted)).toHaveLength(1);
    expect(results.find((r) => r.alerted)?.total).toBe(10);
    const counts = await superRows(
      `SELECT channel, count::int AS n FROM communications.usage_counter WHERE tenant_id = $1 ORDER BY channel`,
      [TENANT_B],
    );
    expect(counts).toEqual([
      { channel: 'email', n: 10 },
      { channel: 'whatsapp', n: 10 },
    ]);
    expect(
      await superRows(
        `SELECT usage_month, limit_count::int AS l, total_at_alert::int AS t FROM communications.usage_alert WHERE tenant_id = $1`,
        [TENANT_B],
      ),
    ).toEqual([{ usage_month: '2026-12', l: 10, t: 10 }]);
    const events = await superRows(
      `SELECT type, payload FROM communications.outbox_event WHERE tenant_id = $1 AND type = 'communications.usage.plan-limit-reached.v1'`,
      [TENANT_B],
    );
    expect(events).toEqual([
      {
        type: 'communications.usage.plan-limit-reached.v1',
        payload: { usageMonth: '2026-12', limitCount: 10, totalCount: 10 },
      },
    ]);
    expect(monitor.filter((m) => m.kind === 'alert')).toEqual([
      { kind: 'alert', name: 'notification_plan_limit_reached' },
    ]);
    expect(await u.isAnnouncementQuotaExhausted(TENANT_B, NOW)).toBe(true);
    expect(await u.isAnnouncementQuotaExhausted(TENANT_A, NOW)).toBe(false);
  });

  it('OQ-336: an in-app item writes no counter row', async () => {
    await new UsageService(deps()).recordAccepted({ tenantId: TENANT_A, channel: 'in_app', at: NOW });
    expect(
      await superRows(`SELECT 1 FROM communications.usage_counter WHERE tenant_id = $1 AND channel = 'in_app'`, [
        TENANT_A,
      ]),
    ).toEqual([]);
  });
});

describe('@isolation NFR-08 the slice 2 tables never cross tenants or properties', () => {
  beforeAll(async () => {
    // Each isolation check seeds its own rows of both tenants (the property-scoped rows under two properties of tenant A).
    for (const [tenant, property] of [
      [TENANT_A, PROPERTY_A],
      [TENANT_A, PROPERTY_A2],
      [TENANT_B, PROPERTY_B],
    ] as const) {
      const recipient = ids.next();
      await db.superPool.query(
        `INSERT INTO communications.notification_preference
           (id, tenant_id, property_id, recipient_kind, recipient_id, notification_type, channel, enabled)
         VALUES ($1, $2, $3, 'member', $4, 'announcement', 'email', true)`,
        [ids.next(), tenant, property, recipient],
      );
      await db.superPool.query(
        `INSERT INTO communications.channel_consent
           (id, tenant_id, property_id, recipient_kind, recipient_id, channel, action, consented_at, source)
         VALUES ($1, $2, $3, 'member', $4, 'whatsapp', 'granted', now(), 'seed')`,
        [ids.next(), tenant, property, recipient],
      );
      await db.superPool.query(
        `INSERT INTO communications.property_channel_setting (id, tenant_id, property_id, enabled_channels)
         VALUES ($1, $2, $3, ARRAY['in_app'])
         ON CONFLICT (tenant_id, property_id) DO NOTHING`,
        [ids.next(), tenant, property],
      );
    }
    for (const tenant of [TENANT_A, TENANT_B]) {
      await db.superPool.query(
        `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, '2026-01', 'email', 1)`,
        [ids.next(), tenant],
      );
      await db.superPool.query(
        `INSERT INTO communications.usage_alert (id, tenant_id, usage_month, limit_count, total_at_alert, alerted_at)
         VALUES ($1, $2, '2026-01', 1, 1, now())`,
        [ids.next(), tenant],
      );
    }
  });

  const count = (tenantId: string, table: string, where: string, params: unknown[], propertyId?: string) =>
    withTenantTransaction(db.appPool, { tenantId, ...(propertyId ? { propertyId } : {}) }, async (tx) =>
      Number(
        (await tx.client.query(`SELECT count(*)::int AS n FROM communications.${table} WHERE ${where}`, params)).rows[0]
          ?.n,
      ),
    );

  it.each(ALL_TABLES)('NFR-08: %s: each tenant reads its own rows and none of the other tenant', async (table) => {
    expect(await count(TENANT_A, table, 'tenant_id = $1', [TENANT_B])).toBe(0);
    expect(await count(TENANT_B, table, 'tenant_id = $1', [TENANT_A])).toBe(0);
    expect(await count(TENANT_A, table, 'tenant_id = $1', [TENANT_A])).toBeGreaterThan(0);
    expect(await count(TENANT_B, table, 'tenant_id = $1', [TENANT_B])).toBeGreaterThan(0);
  });

  it.each([...COMMUNICATIONS_PREFERENCE_TABLES])(
    'ADR-0004: %s: with a property in context, rows of another property of the tenant are invisible',
    async (table) => {
      expect(await count(TENANT_A, table, 'property_id = $1', [PROPERTY_A2], PROPERTY_A)).toBe(0);
      expect(await count(TENANT_A, table, 'property_id = $1', [PROPERTY_A], PROPERTY_A)).toBeGreaterThan(0);
    },
  );

  it('NFR-08: tenant A cannot write rows owned by tenant B, nor update them', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, '2026-02', 'email', 1)`,
          [ids.next(), TENANT_B],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    const updated = await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, (tx) =>
      tx.client.query(`UPDATE communications.notification_preference SET enabled = false WHERE tenant_id = $1`, [
        TENANT_B,
      ]),
    );
    expect(updated.rowCount).toBe(0);
  });
});

describe('OQ-340 / R1 migration 0120: booking_money and staff_operational appended to the templates and every property', () => {
  const SQL = readFileSync(
    join(resolve(__dirname, '../../../..'), 'infra', 'db', 'migrations', '0120_tenancy_notification_types.sql'),
    'utf8',
  );

  it('OQ-340: both version-1 templates end with booking_money then staff_operational, the ten earlier types unchanged', async () => {
    const rows = await superRows(
      `SELECT code, settings -> 'notificationTypes' AS t FROM tenancy.property_template WHERE version = 1 ORDER BY code`,
    );
    expect(rows.map((r) => r.code)).toEqual(['CLUBHOUSE_GYM', 'RESIDENTIAL_COMMUNITY']);
    for (const r of rows)
      expect(r.t).toEqual([
        'invitation',
        'invoice_posted',
        'payment_received',
        'payment_failed',
        'booking_confirmed',
        'booking_reminder',
        'booking_cancelled',
        'approval_needed',
        'dues_reminder',
        'announcement',
        'booking_money',
        'staff_operational',
      ]);
  });

  it('OQ-340: a property copied before the migration gains the two types at the end, once, its version unchanged', async () => {
    const tenant = ids.next();
    const property = ids.next();
    await db.superPool.query(
      `INSERT INTO tenancy.tenant (id, legal_name, plan_id, status, country, default_currency, default_timezone, billing_contact, settings)
       SELECT $1, 'Synthetic Tenant', p.id, 'active', 'IN', 'INR', 'Asia/Kolkata', '{}'::jsonb, '{}'::jsonb
         FROM tenancy.plan p ORDER BY p.id LIMIT 1`,
      [tenant],
    );
    await db.superPool.query(
      `INSERT INTO tenancy.property (id, tenant_id, name, type, template_id, template_version, address, timezone, currency, settings, status)
       SELECT $1, $2, 'Synthetic Property', 'RESIDENTIAL_COMMUNITY', t.id, 1, '{}'::jsonb, 'Asia/Kolkata', 'INR',
              jsonb_build_object('notificationTypes', '["invoice_posted", "announcement"]'::jsonb, 'other', 1), 'active'
         FROM tenancy.property_template t WHERE t.code = 'RESIDENTIAL_COMMUNITY' AND t.version = 1`,
      [property, tenant],
    );
    await db.superPool.query(SQL);
    await db.superPool.query(SQL);
    const [row] = await superRows(`SELECT settings, version FROM tenancy.property WHERE id = $1`, [property]);
    expect(row).toEqual({
      settings: {
        notificationTypes: ['invoice_posted', 'announcement', 'booking_money', 'staff_operational'],
        other: 1,
      },
      version: 1,
    });
    const forced = await superRows(
      `SELECT relname, relforcerowsecurity AS f FROM pg_class
        WHERE relnamespace = 'tenancy'::regnamespace AND relname IN ('property', 'property_template') ORDER BY 1`,
    );
    expect(forced).toEqual([
      { relname: 'property', f: true },
      { relname: 'property_template', f: true },
    ]);
  });
});
