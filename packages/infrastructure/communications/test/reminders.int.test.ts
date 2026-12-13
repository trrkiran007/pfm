import {
  CommunicationsEvents,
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
const ACCOUNT = ids.next();

const PROPERTIES = [
  { tenantId: TENANT_A, id: PROPERTY_A },
  { tenantId: TENANT_A, id: PROPERTY_A2 },
  { tenantId: TENANT_A, id: PROPERTY_A3 },
  { tenantId: TENANT_B, id: PROPERTY_B },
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
  monitor: { count: () => undefined, alert: () => undefined },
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
  accountId: ACCOUNT,
  billToMemberId: MEMBER,
  unitId: UNIT,
  dueDate,
  balanceMinor: '1250000',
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
    await uow().run(scope, async (tx) => {
      expect(await tx.reminderRuns.exists('2026-06-01')).toBe(false);
      expect(
        await tx.reminderRuns.open({
          id: runId,
          localDate: '2026-06-01',
          ruleId: PLATFORM_DUES_REMINDER_RULE_ID,
          ruleVersion: 1,
          openedAt: now,
        }),
      ).toBe(true);
      expect(
        await tx.reminderRuns.open({
          id: ids.next(),
          localDate: '2026-06-01',
          ruleId: PLATFORM_DUES_REMINDER_RULE_ID,
          ruleVersion: 1,
          openedAt: now,
        }),
      ).toBe(false);
      expect(await tx.reminderRuns.exists('2026-06-01')).toBe(true);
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
      await tx.reminderRuns.finish(runId, 1);
    });
    const [run] = await superRows(`SELECT occurrences FROM communications.reminder_run WHERE id = $1`, [runId]);
    expect(run).toEqual({ occurrences: 1 });
    await uow().run({ tenantId: TENANT_B, propertyId: PROPERTY_B, userId: null }, async (tx) => {
      expect(await tx.reminderRuns.exists('2026-06-01')).toBe(false);
    });
    const seen = await uow().run({ tenantId: TENANT_A, propertyId: PROPERTY_A2, userId: null }, (tx) =>
      tx.reminderRuns.exists('2026-06-01'),
    );
    expect(seen).toBe(false);
  });
});

describe('COM-03 the scheduler and the rule endpoints on PostgreSQL', () => {
  it('COM-03: at 10:00 IST the scheduler opens the run and writes one occurrence and one communications.notification.requested.v1 per open invoice and offset', async () => {
    now = new Date('2027-02-03T04:30:00.000Z');
    invoices = [invoice(TENANT_B, PROPERTY_B, '2027-02-06'), invoice(TENANT_B, PROPERTY_B, '2027-01-31')];
    const out = await new DuesReminderScheduler(schedulerDeps()).runTenant(TENANT_B);
    expect(out).toEqual({ properties: 1, runs: 1, occurrences: 2 });
    const events = await superRows<{ tenant_id: string; property_id: string; payload: Record<string, unknown> }>(
      `SELECT tenant_id::text, property_id::text, payload FROM communications.outbox_event WHERE type = $1 AND tenant_id = $2
        ORDER BY occurred_at, id`,
      [CommunicationsEvents.NoticeRequested, TENANT_B],
    );
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.tenant_id === TENANT_B && e.property_id === PROPERTY_B)).toBe(true);
    expect(events.map((e) => e.payload.idempotencyKey as string).sort()).toEqual(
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
          AND payload->'data'->>'invoiceId' = ANY($3::text[])`,
      [CommunicationsEvents.NoticeRequested, TENANT_A, invoices.map((i) => i.invoiceId)],
    );
    expect(reqs!.n).toBe(5);
  });

  it('COM-03: GET the default, PUT stores the property’s own rule (audited), a stale version is 409, another tenant’s rule is 404', async () => {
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
    expect(!again.ok && again.error.code).toBe('VERSION_CONFLICT');
    const cross = await s.get(actor('TENANT_ADMIN'), PROPERTY_A, put.value.id, meta);
    expect(!cross.ok && cross.error.code).toBe('NOT_FOUND');
  });
});
