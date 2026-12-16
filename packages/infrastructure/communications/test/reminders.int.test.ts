import {
  CommunicationsEvents,
  DUES_REMINDER_RUN_MISSED,
  DuesReminderScheduler,
  NotificationRuleService,
  type DuesReminderSchedulerDeps,
  type NotificationRuleDeps,
  type OpenInvoiceForReminder,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, Clock, Grant, TenantRole } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COMMUNICATIONS_REMINDER_TABLES,
  PLATFORM_DUES_REMINDER_RULE_ID,
  PgCommunicationsReminderUnitOfWork,
} from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03, NFR-08; I7.md "Dues reminders"): migration 0135 and the reminder adapters against a
 * real PostgreSQL. The BRD schedule is the stored platform default row (CLAUDE.md 1.12); a property's own rule, the run of a
 * (property, local date) and the occurrence of an (invoice, offset) are unique in the database, so two schedulers on one tick
 * write one run and one request per occurrence. RLS is enabled and forced; the runtime role never deletes; occurrences are
 * append-only; reporting and the system role have no access. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
let now = new Date('2027-01-31T04:30:00.000Z'); // 10:00 IST
const clock: Clock = { now: () => now };
const meta: RequestMeta = { requestId: 'req-int', ip: null, userAgent: null };
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const PROPERTY_A = ids.next();
const PROPERTY_A2 = ids.next();
const PROPERTY_B = ids.next();
/** A property with no rule of its own (the concurrency run). */
const PROPERTY_A3 = ids.next();
const USER = ids.next();
const MEMBER = ids.next();
const UNIT = ids.next();
/** R40 catch-up and missed dates; R43 m6 chunks; R43 module gate; R42 list and reset (one property each). */
const PROPERTY_A4 = ids.next();
const PROPERTY_A5 = ids.next();
const PROPERTY_A6 = ids.next();
const PROPERTY_A7 = ids.next();
let moduleOn = true;
const monitored: { name: string; attrs: Record<string, string> }[] = [];

const PROPERTIES = [
  { tenantId: TENANT_A, id: PROPERTY_A },
  { tenantId: TENANT_A, id: PROPERTY_A2 },
  { tenantId: TENANT_A, id: PROPERTY_A3 },
  { tenantId: TENANT_B, id: PROPERTY_B },
  { tenantId: TENANT_A, id: PROPERTY_A4 },
  { tenantId: TENANT_A, id: PROPERTY_A5 },
  { tenantId: TENANT_A, id: PROPERTY_A6 },
  { tenantId: TENANT_A, id: PROPERTY_A7 },
];
let invoices: (OpenInvoiceForReminder & { tenantId: string; propertyId: string })[] = [];

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const uow = () => new PgCommunicationsReminderUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
const superRows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.superPool.query(sql, params)).rows as T[];

const schedulerDeps = (): DuesReminderSchedulerDeps => ({
  uow: uow(),
  ids,
  clock,
  properties: {
    properties: async (tenantId) =>
      PROPERTIES.filter((p) => p.tenantId === tenantId).map((p) => ({
        id: p.id,
        status: 'active',
        timezone: 'Asia/Kolkata',
      })),
  },
  dues: {
    openInvoicesDueOn: async (tenantId, propertyId, dueDates) =>
      invoices
        .filter((i) => i.tenantId === tenantId && i.propertyId === propertyId && dueDates.includes(i.dueDate))
        .map(({ tenantId: _t, propertyId: _p, ...i }) => i),
  },
  monitor: {
    count: (name, attrs) => void monitored.push({ name: `count:${name}`, attrs: { ...attrs } }),
    alert: (name, attrs) => void monitored.push({ name: `alert:${name}`, attrs: { ...attrs } }),
  },
  modules: { isEnabled: async () => moduleOn },
});

const ruleDeps = (): NotificationRuleDeps => ({
  uow: uow(),
  denials: { recordDenied: async () => undefined },
  ids,
  clock,
  properties: {
    facts: async (tenantId, list) =>
      PROPERTIES.filter((p) => p.tenantId === tenantId && list.includes(p.id)).map((p) => ({
        id: p.id,
        name: 'Synthetic',
        status: 'active',
        timezone: 'Asia/Kolkata',
        notificationTypes: [],
      })),
  },
  modules: { isEnabled: async () => true },
});

const actor = (role: TenantRole, tenantId = TENANT_A, propertyId: string | null = PROPERTY_A): Actor => ({
  userId: USER,
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: propertyId,
  grants: [{ role, tenantId, propertyId: role === 'TENANT_ADMIN' ? null : propertyId } as Grant],
});

const invoice = (tenantId: string, propertyId: string, dueDate: string) => ({
  tenantId,
  propertyId,
  invoiceId: ids.next(),
  billToMemberId: MEMBER,
  unitId: UNIT,
  dueDate,
});

describe('COM-03 migration 0135: notification_rule, reminder_run, reminder_occurrence', () => {
  it('NFR-08: RLS is enabled and forced on every table, with the tenant and property policies', async () => {
    const rows = await superRows<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'communications' AND c.relname = ANY($1::text[])`,
      [[...COMMUNICATIONS_REMINDER_TABLES]],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...COMMUNICATIONS_REMINDER_TABLES].sort());
    for (const r of rows) expect([r.relname, r.on, r.forced]).toEqual([r.relname, true, true]);
    const policies = (
      await superRows<{ p: string }>(
        `SELECT tablename || '.' || policyname AS p FROM pg_policies
          WHERE schemaname = 'communications' AND tablename = ANY($1::text[])`,
        [[...COMMUNICATIONS_REMINDER_TABLES]],
      )
    ).map((r) => r.p);
    expect(policies.sort()).toEqual(
      [
        'notification_rule.tenant_read',
        'notification_rule.tenant_insert',
        'notification_rule.tenant_update',
        'notification_rule.property_scope',
        'reminder_run.tenant_isolation',
        'reminder_run.property_scope',
        'reminder_occurrence.tenant_isolation',
        'reminder_occurrence.property_scope',
      ].sort(),
    );
  });

  it('COM-03: ps_app never deletes; occurrences are append-only; reporting and the system role have no access', async () => {
    const rows = await superRows<{ g: string }>(
      `SELECT grantee || ':' || table_name || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = ANY($1::text[])
          AND (grantee IN ('ps_readonly', 'ps_system')
               OR (grantee = 'ps_app' AND (privilege_type = 'DELETE'
                   OR (privilege_type = 'UPDATE' AND table_name = 'reminder_occurrence'))))`,
      [[...COMMUNICATIONS_REMINDER_TABLES]],
    );
    expect(rows).toEqual([]);
  });

  it('COM-03 / CLAUDE.md 1.12: the BRD schedule is one stored platform default row (-3, 0, 3, 7, 15 days, 10:00, every MVP channel, enabled)', async () => {
    const rows = await superRows(
      `SELECT id::text, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels, enabled, version
         FROM communications.notification_rule WHERE tenant_id IS NULL`,
    );
    expect(rows).toEqual([
      {
        id: PLATFORM_DUES_REMINDER_RULE_ID,
        tenant_id: null,
        property_id: null,
        kind: 'dues_reminder',
        offsets_days: [-3, 0, 3, 7, 15],
        send_time_minutes: 600,
        channels: ['in_app', 'email', 'whatsapp'],
        enabled: true,
        version: 1,
      },
    ]);
  });

  it('COM-03: the database refuses an out-of-range or empty schedule, an unknown channel, a send time past 23:59 and a half scope', async () => {
    const insert = (over: Record<string, unknown>) => {
      const v = {
        tenant_id: TENANT_A,
        property_id: PROPERTY_A2,
        offsets_days: [0],
        send_time_minutes: 600,
        channels: ['email'],
        ...over,
      };
      return db.superPool.query(
        `INSERT INTO communications.notification_rule (id, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels, enabled)
         VALUES ($1, $2, $3, 'dues_reminder', $4::int[], $5, $6::text[], true)`,
        [ids.next(), v.tenant_id, v.property_id, v.offsets_days, v.send_time_minutes, v.channels],
      );
    };
    for (const bad of [
      { offsets_days: [] },
      { offsets_days: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      { offsets_days: [91] },
      { offsets_days: [-31] },
      { channels: ['sms'] },
      { channels: [] },
      { send_time_minutes: 1440 },
      { property_id: null },
    ])
      await expect(insert(bad), JSON.stringify(bad)).rejects.toThrow(/check constraint|violates/);
  });
});

describe('COM-03 the reminder adapters', () => {
  it('COM-03 / NFR-08 @isolation: a property sees the default and its own rule only; one own rule per property; another property or tenant reads none of it', async () => {
    const own = await uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A, userId: USER }, async (tx) => {
      const saved = await tx.rules.insertOverride({
        id: ids.next(),
        kind: 'dues_reminder',
        offsetsDays: [0, 5],
        sendTimeMinutes: 540,
        channels: ['in_app', 'email'],
        enabled: true,
      });
      expect(
        await tx.rules.insertOverride({
          id: ids.next(),
          kind: 'dues_reminder',
          offsetsDays: [1],
          sendTimeMinutes: 540,
          channels: ['email'],
          enabled: true,
        }),
      ).toBeNull();
      return saved!;
    });
    expect(own).toMatchObject({ tenantId: TENANT_A, propertyId: PROPERTY_A, offsetsDays: [0, 5], version: 1 });
    const visible = (tenantId: string, propertyId: string) =>
      uow().run({ tenantId, propertyId, userId: null }, async (tx) =>
        (await tx.rules.listVisible('dues_reminder')).map((r) => r.id).sort(),
      );
    expect(await visible(TENANT_A, PROPERTY_A)).toEqual([PLATFORM_DUES_REMINDER_RULE_ID, own.id].sort());
    expect(await visible(TENANT_A, PROPERTY_A2)).toEqual([PLATFORM_DUES_REMINDER_RULE_ID]);
    expect(await visible(TENANT_B, PROPERTY_B)).toEqual([PLATFORM_DUES_REMINDER_RULE_ID]);
    expect(
      await uow().run({ tenantId: TENANT_B, propertyId: PROPERTY_B, userId: null }, (tx) => tx.rules.get(own.id)),
    ).toBeNull();
    expect(
      await uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A2, userId: null }, (tx) => tx.rules.get(own.id)),
    ).toBeNull();
  });

  it('COM-03: an update needs the current version (stale: nothing); a tenant never changes the platform default', async () => {
    const id = await uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A2, userId: USER }, async (tx) => {
      const saved = await tx.rules.insertOverride({
        id: ids.next(),
        kind: 'dues_reminder',
        offsetsDays: [0],
        sendTimeMinutes: 600,
        channels: ['in_app'],
        enabled: true,
      });
      return saved!.id;
    });
    const value = { offsetsDays: [2], sendTimeMinutes: 480, channels: ['email'] as const, enabled: false };
    const run = <T>(fn: Parameters<ReturnType<typeof uow>['run']>[1]) =>
      uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A2, userId: USER }, fn) as Promise<T>;
    expect(await run((tx) => tx.rules.update(id, value, 9))).toBeNull();
    expect(await run((tx) => tx.rules.update(id, value, 1))).toMatchObject({
      version: 2,
      offsetsDays: [2],
      enabled: false,
    });
    expect(await run((tx) => tx.rules.update(PLATFORM_DUES_REMINDER_RULE_ID, value, 1))).toBeNull();
    const [platform] = await superRows<{ version: number; enabled: boolean }>(
      `SELECT version, enabled FROM communications.notification_rule WHERE id = $1`,
      [PLATFORM_DUES_REMINDER_RULE_ID],
    );
    expect(platform).toEqual({ version: 1, enabled: true });
  });

  it('COM-03 @isolation: a run opens once per (property, local date); an occurrence once per (invoice, offset); another tenant sees neither', async () => {
    const scope = { tenantId: TENANT_A, propertyId: PROPERTY_A, userId: null };
    const runId = ids.next();
    const invoiceId = ids.next();
    const row = (id: string) => ({
      id,
      localDate: '2026-06-01',
      ruleId: PLATFORM_DUES_REMINDER_RULE_ID,
      ruleVersion: 1,
      openedAt: now,
    });
    await uow().run(scope, async (tx) => {
      expect(await tx.reminderRuns.states(['2026-06-01'])).toEqual([]);
      expect(await tx.reminderRuns.open(row(runId))).toBe(runId);
      expect(await tx.reminderRuns.open(row(ids.next()))).toBeNull();
      expect(await tx.reminderRuns.states(['2026-06-01'])).toEqual([
        { id: runId, localDate: '2026-06-01', outcome: 'run', finished: false, openedAt: now },
      ]);
      const occ = {
        runId,
        invoiceId,
        offsetDays: 3,
        dueDate: '2026-05-29',
        memberId: MEMBER,
        sourceKey: `dues-reminder:${invoiceId}:3`,
      };
      expect(await tx.reminderOccurrences.insert({ id: ids.next(), ...occ })).toBe(true);
      expect(await tx.reminderOccurrences.insert({ id: ids.next(), ...occ })).toBe(false);
      expect(await tx.reminderRuns.finish(runId)).toBe(1);
    });
    const [run] = await superRows(`SELECT occurrences, outcome FROM communications.reminder_run WHERE id = $1`, [
      runId,
    ]);
    expect(run).toEqual({ occurrences: 1, outcome: 'run' });
    await uow().run({ tenantId: TENANT_B, propertyId: PROPERTY_B, userId: null }, async (tx) => {
      expect(await tx.reminderRuns.states(['2026-06-01'])).toEqual([]);
      expect(await tx.reminderRuns.latestBefore('2026-06-02')).toBeNull();
    });
    const seen = await uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A2, userId: null }, (tx) =>
      tx.reminderRuns.states(['2026-06-01']),
    );
    expect(seen).toEqual([]);
  });
});

describe('COM-03 the scheduler and the rule endpoints on PostgreSQL', () => {
  it('COM-03: at 10:00 IST the scheduler opens the run and writes one occurrence and one communications.dues-reminder.due.v1 per open invoice and offset', async () => {
    now = new Date('2027-02-03T04:30:00.000Z');
    invoices = [invoice(TENANT_B, PROPERTY_B, '2027-02-06'), invoice(TENANT_B, PROPERTY_B, '2027-01-31')];
    const out = await new DuesReminderScheduler(schedulerDeps()).runTenant(TENANT_B);
    expect(out).toEqual({ properties: 1, runs: 1, occurrences: 2 });
    const events = await superRows<{ tenant_id: string; property_id: string; payload: Record<string, unknown> }>(
      `SELECT tenant_id::text, property_id::text, payload FROM communications.outbox_event WHERE type = $1 AND tenant_id = $2
        ORDER BY occurred_at, id`,
      [CommunicationsEvents.DuesReminderDue, TENANT_B],
    );
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.tenant_id === TENANT_B && e.property_id === PROPERTY_B)).toBe(true);
    expect(events.map((e) => e.payload.requestKey as string).sort()).toEqual(
      [`dues-reminder:${invoices[0]!.invoiceId}:-3`, `dues-reminder:${invoices[1]!.invoiceId}:3`].sort(),
    );
    const occ = await superRows(
      `SELECT invoice_id::text, offset_days, member_id::text, source_key FROM communications.reminder_occurrence
        WHERE tenant_id = $1 ORDER BY offset_days`,
      [TENANT_B],
    );
    expect(occ).toEqual([
      {
        invoice_id: invoices[0]!.invoiceId,
        offset_days: -3,
        member_id: MEMBER,
        source_key: `dues-reminder:${invoices[0]!.invoiceId}:-3`,
      },
      {
        invoice_id: invoices[1]!.invoiceId,
        offset_days: 3,
        member_id: MEMBER,
        source_key: `dues-reminder:${invoices[1]!.invoiceId}:3`,
      },
    ]);
  });

  it('COM-03 @concurrency: two schedulers on the same tick write one run, one occurrence and one request per invoice and offset', async () => {
    now = new Date('2027-03-10T04:31:00.000Z');
    invoices = Array.from({ length: 5 }, () => invoice(TENANT_A, PROPERTY_A3, '2027-03-10'));
    const [x, y] = await Promise.all([
      new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT_A, {
        id: PROPERTY_A3,
        status: 'active',
        timezone: 'Asia/Kolkata',
      }),
      new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT_A, {
        id: PROPERTY_A3,
        status: 'active',
        timezone: 'Asia/Kolkata',
      }),
    ]);
    expect([x.kind, y.kind].sort()).toEqual(['already_run', 'run'].sort());
    const [runs] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.reminder_run WHERE tenant_id = $1 AND property_id = $2 AND local_date = '2027-03-10'`,
      [TENANT_A, PROPERTY_A3],
    );
    expect(runs!.n).toBe(1);
    const [occ] = await superRows<{ n: number; keys: number }>(
      `SELECT count(*)::int AS n, count(DISTINCT source_key)::int AS keys FROM communications.reminder_occurrence
        WHERE tenant_id = $1 AND invoice_id = ANY($2::uuid[])`,
      [TENANT_A, invoices.map((i) => i.invoiceId)],
    );
    expect(occ).toEqual({ n: 5, keys: 5 });
    const [reqs] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.outbox_event WHERE type = $1 AND tenant_id = $2
          AND payload->>'invoiceId' = ANY($3::text[])`,
      [CommunicationsEvents.DuesReminderDue, TENANT_A, invoices.map((i) => i.invoiceId)],
    );
    expect(reqs!.n).toBe(5);
  });

  it('COM-03 / R42: GET the default, PUT stores the property’s own rule (audited), the default again is 409 NOTIFICATION_RULE_OVERRIDDEN, another tenant’s rule is 404', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const got = await s.get(
      actor('ACCOUNTANT', TENANT_B, PROPERTY_B),
      PROPERTY_B,
      PLATFORM_DUES_REMINDER_RULE_ID,
      meta,
    );
    if (!got.ok) throw new Error(JSON.stringify(got.error));
    expect(got).toMatchObject({
      ok: true,
      value: { scope: 'platform', sendTime: '10:00', offsetsDays: [-3, 0, 3, 7, 15] },
    });
    const put = await s.put(
      actor('TENANT_ADMIN', TENANT_B, PROPERTY_B),
      PROPERTY_B,
      PLATFORM_DUES_REMINDER_RULE_ID,
      { version: 1, offsetsDays: [-1, 2], sendTime: '08:15', channels: ['in_app'], enabled: true },
      meta,
    );
    if (!put.ok) throw new Error(JSON.stringify(put.error));
    expect(put).toMatchObject({
      ok: true,
      value: { scope: 'property', propertyId: PROPERTY_B, sendTime: '08:15', version: 1 },
    });
    if (!put.ok) return;
    const [audit] = await superRows(
      `SELECT action, entity_type, entity_id::text FROM audit.audit_log WHERE tenant_id = $1 AND entity_id = $2`,
      [TENANT_B, put.value.id],
    );
    expect(audit).toEqual({
      action: 'communications.notification-rule.overridden',
      entity_type: 'notification_rule',
      entity_id: put.value.id,
    });
    const again = await s.put(
      actor('TENANT_ADMIN', TENANT_B, PROPERTY_B),
      PROPERTY_B,
      PLATFORM_DUES_REMINDER_RULE_ID,
      { version: 1, offsetsDays: [0], sendTime: '08:15', channels: ['in_app'], enabled: true },
      meta,
    );
    expect(again).toMatchObject({
      ok: false,
      error: { code: 'NOTIFICATION_RULE_OVERRIDDEN', details: [{ ruleId: put.value.id }] },
    });
    const cross = await s.get(actor('TENANT_ADMIN'), PROPERTY_A, put.value.id, meta);
    expect(!cross.ok && cross.error.code).toBe('NOT_FOUND');
  });
});

// ---------------------------------------------------------------- contract tester additions (I7 slice 6) ---------------------
describe('NFR-08 contract tester additions: the notification_rule policies at the database (no repository filter)', () => {
  it('NFR-08: every property_scope policy of the reminder tables is RESTRICTIVE', async () => {
    const rows = await superRows<{ t: string; permissive: string }>(
      `SELECT tablename AS t, permissive FROM pg_policies
        WHERE schemaname = 'communications' AND tablename = ANY($1::text[]) AND policyname = 'property_scope'`,
      [[...COMMUNICATIONS_REMINDER_TABLES]],
    );
    expect(rows).toHaveLength(COMMUNICATIONS_REMINDER_TABLES.length);
    for (const r of rows) expect([r.t, r.permissive]).toEqual([r.t, 'RESTRICTIVE']);
  });

  it('NFR-08 @isolation: raw reads on ps_app: no context sees no rule (fail closed); another property of the tenant never sees a property’s own rule', async () => {
    await uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A3, userId: USER }, (tx) =>
      tx.rules.insertOverride({
        id: ids.next(),
        kind: 'dues_reminder',
        offsetsDays: [4],
        sendTimeMinutes: 600,
        channels: ['email'],
        enabled: true,
      }),
    );
    const [own] = await superRows<{ id: string }>(
      `SELECT id::text FROM communications.notification_rule WHERE tenant_id = $1 AND property_id = $2`,
      [TENANT_A, PROPERTY_A3],
    );
    expect(own).toBeDefined();
    const read = async (tenantId: string | null, propertyId: string | null) => {
      const client = await db.appPool.connect();
      try {
        await client.query('BEGIN');
        if (tenantId) await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        if (propertyId) await client.query(`SELECT set_config('app.property_id', $1, true)`, [propertyId]);
        const { rows } = await client.query<{ id: string }>(`SELECT id::text FROM communications.notification_rule`);
        return rows.map((r) => r.id);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await read(null, null)).toEqual([]);
    expect(await read(TENANT_A, PROPERTY_A2)).not.toContain(own!.id);
    expect(await read(TENANT_B, PROPERTY_B)).not.toContain(own!.id);
    expect(await read(TENANT_A, PROPERTY_A3)).toContain(own!.id);
  });
});

describe('R40 / R43 migration 0137: the outcome of a run row and the 5-minute send time', () => {
  it('R40 / OQ-405: reminder_run.outcome is run, missed, disabled or module_disabled (default run); a recorded skip counts no occurrence', async () => {
    const [col] = await superRows<{ d: string; nullable: string }>(
      `SELECT column_default AS d, is_nullable AS nullable FROM information_schema.columns
        WHERE table_schema = 'communications' AND table_name = 'reminder_run' AND column_name = 'outcome'`,
    );
    expect(col).toEqual({ d: "'run'::text", nullable: 'NO' });
    const insert = (outcome: string, occurrences: number | null) =>
      db.superPool.query(
        `INSERT INTO communications.reminder_run (id, tenant_id, property_id, local_date, rule_id, rule_version, opened_at,
           occurrences, outcome)
         VALUES ($1, $2, $3, $4::date, $5, 1, now(), $6, $7)`,
        [ids.next(), TENANT_A, PROPERTY_A7, '2026-01-01', PLATFORM_DUES_REMINDER_RULE_ID, occurrences, outcome],
      );
    await expect(insert('later', null)).rejects.toThrow(/check constraint/);
    await expect(insert('missed', 1)).rejects.toThrow(/check constraint/);
    await expect(insert('disabled', null)).rejects.toThrow(/check constraint/);
  });

  it('R40 / OQ-405: the database refuses a send time off the 5-minute grid (the stored default, 600, is on it)', async () => {
    const insert = (minutes: number) =>
      db.superPool.query(
        `INSERT INTO communications.notification_rule (id, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels)
         VALUES ($1, $2, $3, 'dues_reminder', ARRAY[0], $4, ARRAY['email'])`,
        [ids.next(), ids.next(), ids.next(), minutes],
      );
    await expect(insert(601)).rejects.toThrow(/check constraint/);
    await expect(insert(1439)).rejects.toThrow(/check constraint/);
    const [bad] = await superRows<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.notification_rule WHERE send_time_minutes % 5 <> 0`,
    );
    expect(bad).toEqual({ n: 0 });
  });
});

describe('R40 / R42 / R43 the reminder adapters on PostgreSQL', () => {
  it('R40: record writes a missed or skipped date once (finished, no occurrence); open turns a recorded skip into a run, never a missed date or a run; latestBefore names the last date of any outcome', async () => {
    const scope = { tenantId: TENANT_A, propertyId: PROPERTY_A7, userId: null };
    const row = (localDate: string) => ({
      id: ids.next(),
      localDate,
      ruleId: PLATFORM_DUES_REMINDER_RULE_ID,
      ruleVersion: 1,
      openedAt: now,
    });
    await uow().run(scope, async (tx) => {
      expect(await tx.reminderRuns.record({ ...row('2026-07-01'), outcome: 'missed' })).toBe(true);
      expect(await tx.reminderRuns.record({ ...row('2026-07-01'), outcome: 'disabled' })).toBe(false);
      expect(await tx.reminderRuns.record({ ...row('2026-07-02'), outcome: 'module_disabled' })).toBe(true);
      expect(await tx.reminderRuns.open(row('2026-07-01'))).toBeNull();
      const skip = (await tx.reminderRuns.states(['2026-07-02']))[0]!;
      expect(skip).toMatchObject({ outcome: 'module_disabled', finished: true });
      expect(await tx.reminderRuns.open(row('2026-07-02'))).toBe(skip.id);
      expect(await tx.reminderRuns.open(row('2026-07-02'))).toBeNull();
      expect(await tx.reminderRuns.states(['2026-07-01', '2026-07-02'])).toEqual([
        expect.objectContaining({ localDate: '2026-07-01', outcome: 'missed', finished: true }),
        expect.objectContaining({ id: skip.id, localDate: '2026-07-02', outcome: 'run', finished: false }),
      ]);
      expect(await tx.reminderRuns.latestBefore('2026-07-02')).toBe('2026-07-01');
      expect(await tx.reminderRuns.latestBefore('2026-07-03')).toBe('2026-07-02');
      expect(await tx.reminderRuns.latestBefore('2026-07-01')).toBeNull();
      expect(await tx.reminderRuns.finish(skip.id)).toBe(0);
    });
  });

  it('R42 / OQ-400: softDelete needs the current version; the platform default is never deleted; a reset rule is gone from every read and the property may override again', async () => {
    const scope = { tenantId: TENANT_A, propertyId: PROPERTY_A7, userId: USER };
    const value = {
      kind: 'dues_reminder' as const,
      offsetsDays: [1],
      sendTimeMinutes: 600,
      channels: ['email'] as const,
      enabled: true,
    };
    const own = await uow().run(scope, (tx) => tx.rules.insertOverride({ id: ids.next(), ...value }));
    await uow().run(scope, async (tx) => {
      expect(await tx.rules.softDelete(own!.id, 7)).toBe(false);
      expect(await tx.rules.softDelete(PLATFORM_DUES_REMINDER_RULE_ID, 1)).toBe(false);
      expect(await tx.rules.softDelete(own!.id, 1)).toBe(true);
      expect(await tx.rules.get(own!.id)).toBeNull();
      expect((await tx.rules.listVisible('dues_reminder')).map((r) => r.id)).toEqual([PLATFORM_DUES_REMINDER_RULE_ID]);
      expect(await tx.rules.insertOverride({ id: ids.next(), ...value })).not.toBeNull();
    });
    const rows = await superRows<{ id: string; deleted: boolean; version: number }>(
      `SELECT id::text, deleted_at IS NOT NULL AS deleted, version FROM communications.notification_rule
        WHERE tenant_id = $1 AND property_id = $2 ORDER BY created_at, id`,
      [TENANT_A, PROPERTY_A7],
    );
    expect(rows[0]).toEqual({ id: own!.id, deleted: true, version: 2 });
    expect(rows.filter((r) => !r.deleted)).toHaveLength(1);
    const [platform] = await superRows(
      `SELECT deleted_at, version FROM communications.notification_rule WHERE id = $1`,
      [PLATFORM_DUES_REMINDER_RULE_ID],
    );
    expect(platform).toEqual({ deleted_at: null, version: 1 });
    // Leave the property on the default for the service test below.
    await db.superPool.query(
      `UPDATE communications.notification_rule SET deleted_at = now() WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL`,
      [TENANT_A, PROPERTY_A7],
    );
  });
});

describe('R40 / R43 the scheduler on PostgreSQL: catch-up, missed dates, the module gate and bounded chunks', () => {
  const facts = (id: string) => ({ id, status: 'active' as const, timezone: 'Asia/Kolkata' });

  it('R40 / OQ-405: after a two-day outage the tick at 00:03 runs yesterday, records and alerts the day before once (never sent); a second tick adds nothing', async () => {
    monitored.length = 0;
    now = new Date('2027-04-01T04:30:00.000Z');
    invoices = [invoice(TENANT_A, PROPERTY_A4, '2027-04-01')];
    const s = new DuesReminderScheduler(schedulerDeps());
    expect(await s.runProperty(TENANT_A, facts(PROPERTY_A4))).toMatchObject({ kind: 'run', localDate: '2027-04-01' });
    now = new Date('2027-04-04T18:33:00.000Z'); // 00:03 IST on 5 April; 2 and 3 April never ran
    invoices = [invoice(TENANT_A, PROPERTY_A4, '2027-04-04'), invoice(TENANT_A, PROPERTY_A4, '2027-04-03')];
    const out = await s.runProperty(TENANT_A, facts(PROPERTY_A4));
    expect(out).toEqual({
      kind: 'skipped',
      reason: 'not_due',
      localDate: '2027-04-05',
      catchUp: { kind: 'run', localDate: '2027-04-04', occurrences: 1, requests: 1, skippedNoRecipient: 0 },
      missed: ['2027-04-02', '2027-04-03'],
    });
    expect(await s.runProperty(TENANT_A, facts(PROPERTY_A4))).toEqual({
      kind: 'skipped',
      reason: 'not_due',
      localDate: '2027-04-05',
    });
    const rows = await superRows(
      `SELECT local_date::text AS d, outcome, occurrences FROM communications.reminder_run
        WHERE tenant_id = $1 AND property_id = $2 ORDER BY local_date`,
      [TENANT_A, PROPERTY_A4],
    );
    expect(rows).toEqual([
      { d: '2027-04-01', outcome: 'run', occurrences: 1 },
      { d: '2027-04-02', outcome: 'missed', occurrences: 0 },
      { d: '2027-04-03', outcome: 'missed', occurrences: 0 },
      { d: '2027-04-04', outcome: 'run', occurrences: 1 },
    ]);
    expect(monitored.filter((m) => m.name === `alert:${DUES_REMINDER_RUN_MISSED}`)).toEqual(
      ['2027-04-02', '2027-04-03'].map((localDate) => ({
        name: `alert:${DUES_REMINDER_RUN_MISSED}`,
        attrs: { tenantId: TENANT_A, propertyId: PROPERTY_A4, localDate },
      })),
    );
  });

  it('R43 / OQ-403: a disabled communications module records the date module_disabled; enabled again the same day, the date runs', async () => {
    now = new Date('2027-04-10T04:30:00.000Z');
    invoices = [invoice(TENANT_A, PROPERTY_A6, '2027-04-10')];
    moduleOn = false;
    const s = new DuesReminderScheduler(schedulerDeps());
    try {
      expect(await s.runProperty(TENANT_A, facts(PROPERTY_A6))).toEqual({
        kind: 'skipped',
        reason: 'module_disabled',
        localDate: null,
      });
      const [skip] = await superRows(
        `SELECT outcome, occurrences FROM communications.reminder_run WHERE tenant_id = $1 AND property_id = $2`,
        [TENANT_A, PROPERTY_A6],
      );
      expect(skip).toEqual({ outcome: 'module_disabled', occurrences: 0 });
    } finally {
      moduleOn = true;
    }
    now = new Date('2027-04-10T05:00:00.000Z');
    expect(await s.runProperty(TENANT_A, facts(PROPERTY_A6))).toMatchObject({ kind: 'run', occurrences: 1 });
    const rows = await superRows(
      `SELECT outcome, occurrences FROM communications.reminder_run WHERE tenant_id = $1 AND property_id = $2`,
      [TENANT_A, PROPERTY_A6],
    );
    expect(rows).toEqual([{ outcome: 'run', occurrences: 1 }]);
  });

  it('R43 m6: a crash between chunk transactions leaves the run unfinished with its first chunk; the next tick resumes it, every occurrence and request once', async () => {
    now = new Date('2027-05-10T04:30:00.000Z');
    invoices = Array.from({ length: 5 }, () => invoice(TENANT_A, PROPERTY_A5, '2027-05-10'));
    const inner = uow();
    let calls = 0;
    const crashing: DuesReminderSchedulerDeps['uow'] = {
      run: (scope, fn) => {
        calls += 1;
        if (calls === 4) return Promise.reject(new Error('injected crash between chunks'));
        return inner.run(scope, fn);
      },
    };
    await expect(
      new DuesReminderScheduler({ ...schedulerDeps(), uow: crashing, chunkSize: 2 }).runProperty(
        TENANT_A,
        facts(PROPERTY_A5),
      ),
    ).rejects.toThrow(/between chunks/);
    const count = async () =>
      (
        await superRows<{ occ: number; req: number; keys: number; run: number | null }>(
          `SELECT (SELECT count(*)::int FROM communications.reminder_occurrence WHERE tenant_id = $1 AND property_id = $2) AS occ,
                  (SELECT count(*)::int FROM communications.outbox_event WHERE type = $3 AND tenant_id = $1 AND property_id = $2) AS req,
                  (SELECT count(DISTINCT payload->>'requestKey')::int FROM communications.outbox_event
                    WHERE type = $3 AND tenant_id = $1 AND property_id = $2) AS keys,
                  (SELECT occurrences FROM communications.reminder_run WHERE tenant_id = $1 AND property_id = $2) AS run`,
          [TENANT_A, PROPERTY_A5, CommunicationsEvents.DuesReminderDue],
        )
      )[0];
    expect(await count()).toEqual({ occ: 2, req: 2, keys: 2, run: null });
    now = new Date('2027-05-10T04:35:00.000Z');
    expect(
      await new DuesReminderScheduler({ ...schedulerDeps(), chunkSize: 2 }).runProperty(TENANT_A, facts(PROPERTY_A5)),
    ).toMatchObject({ kind: 'run', occurrences: 3 });
    expect(await count()).toEqual({ occ: 5, req: 5, keys: 5, run: 5 });
  });
});

describe('R42 / OQ-400 the rule list and reset on PostgreSQL', () => {
  it('R42: the list answers the effective rule and the default id; the default after an override is 409 NOTIFICATION_RULE_OVERRIDDEN naming the override; reset soft-deletes it (audited) and the default applies again', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const who = actor('PROPERTY_MANAGER', TENANT_A, PROPERTY_A7);
    const first = await s.list(who, PROPERTY_A7, { limit: 20 }, meta);
    expect(first).toMatchObject({
      ok: true,
      value: {
        items: [{ id: PLATFORM_DUES_REMINDER_RULE_ID }],
        nextCursor: null,
        defaultId: PLATFORM_DUES_REMINDER_RULE_ID,
      },
    });
    const put = await s.put(
      who,
      PROPERTY_A7,
      PLATFORM_DUES_REMINDER_RULE_ID,
      { version: 1, offsetsDays: [2], sendTime: '09:05', channels: ['email'], enabled: true },
      meta,
    );
    if (!put.ok) throw new Error(JSON.stringify(put.error));
    const listed = await s.list(who, PROPERTY_A7, { limit: 20 }, meta);
    expect(listed).toMatchObject({ ok: true, value: { items: [{ id: put.value.id, scope: 'property' }] } });
    const again = await s.put(
      who,
      PROPERTY_A7,
      PLATFORM_DUES_REMINDER_RULE_ID,
      { version: 1, offsetsDays: [3], sendTime: '09:05', channels: ['email'], enabled: true },
      meta,
    );
    expect(again).toMatchObject({
      ok: false,
      error: { code: 'NOTIFICATION_RULE_OVERRIDDEN', details: [{ ruleId: put.value.id }] },
    });
    const stale = await s.reset(who, PROPERTY_A7, put.value.id, { version: 9 }, meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const reset = await s.reset(who, PROPERTY_A7, put.value.id, { version: 1 }, meta);
    expect(reset).toMatchObject({ ok: true, value: { id: PLATFORM_DUES_REMINDER_RULE_ID, scope: 'platform' } });
    const [audit] = await superRows(
      `SELECT action, entity_type, entity_id::text FROM audit.audit_log
        WHERE tenant_id = $1 AND entity_id = $2 AND action = 'communications.notification-rule.reset'`,
      [TENANT_A, put.value.id],
    );
    expect(audit).toEqual({
      action: 'communications.notification-rule.reset',
      entity_type: 'notification_rule',
      entity_id: put.value.id,
    });
    expect(await s.list(who, PROPERTY_A7, { limit: 20 }, meta)).toMatchObject({
      ok: true,
      value: { items: [{ id: PLATFORM_DUES_REMINDER_RULE_ID }] },
    });
    const twice = await s.reset(who, PROPERTY_A7, put.value.id, { version: 2 }, meta);
    expect(!twice.ok && twice.error.code).toBe('NOT_FOUND');
    const other = await s.reset(
      actor('TENANT_ADMIN', TENANT_B, PROPERTY_B),
      PROPERTY_B,
      put.value.id,
      { version: 1 },
      meta,
    );
    expect(!other.ok && other.error.code).toBe('NOT_FOUND');
  });
});
