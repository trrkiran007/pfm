import type { OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CommunicationsEvents,
  DUES_REMINDER_TEMPLATE_KEY,
  DuesReminderScheduler,
  NOTIFICATION_RULE_PERMISSION,
  NotificationRuleService,
  effectiveRule,
  type CommunicationsReminderTx,
  type CommunicationsScope,
  type OpenInvoiceForReminder,
  type ReminderPropertyFacts,
  type StoredNotificationRule,
} from './index';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03, OQ-323, OQ-337; I7.md "Dues reminders"): the dues reminder scheduler and the
 * notification-rule endpoints against in-memory ports. The fake store keeps every row under its tenant and property (the RLS of
 * the real store: a property sees the platform default and its own rule only) and counts open transactions, so a published
 * query read inside one is caught. The clock is simulated (CLAUDE.md section 13). Synthetic data only.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const OTHER_TENANT = ID(2);
const PROPERTY = ID(3);
const OTHER_PROPERTY = ID(4);
const USER = ID(5);
const MEMBER = ID(9);
const UNIT = ID(21);
const ACCOUNT = ID(22);
const PLATFORM_RULE = ID(30);
const INV = (n: number) => ID(100 + n);
const meta: RequestMeta = { requestId: 'req-1', ip: null, userAgent: null };
/** 10:00 IST on 31-01-2027 (04:30 UTC). */
const AT_SEND = new Date('2027-01-31T04:30:00.000Z');

let seq = 7000;
const nextId = () => ID(++seq) as Uuid;

interface Run {
  id: string;
  tenantId: string;
  propertyId: string;
  localDate: string;
  ruleId: string;
  ruleVersion: number;
  openedAt: Date;
  occurrences: number | null;
}
interface Occurrence {
  id: string;
  tenantId: string;
  propertyId: string;
  runId: string;
  invoiceId: string;
  offsetDays: number;
  dueDate: string;
  memberId: string;
  sourceKey: string;
}

interface World {
  now: Date;
  openTx: number;
  rules: StoredNotificationRule[];
  runs: Run[];
  occurrences: Occurrence[];
  outbox: (OutboxEvent & { scope: string })[];
  audit: Record<string, unknown>[];
  denials: unknown[];
  invoices: (OpenInvoiceForReminder & { propertyId: string; tenantId: string })[];
  duesReads: { tenantId: string; propertyId: string; dueDates: string[]; openTx: number }[];
  properties: (ReminderPropertyFacts & { tenantId: string })[];
  moduleOn: boolean;
  /** A failure injected into the transaction that opens the run (after the run row is written). */
  failRunTx: boolean;
  monitor: string[];
}
let w: World;

const platformRule = (over: Partial<StoredNotificationRule> = {}): StoredNotificationRule => ({
  id: PLATFORM_RULE,
  tenantId: null,
  propertyId: null,
  kind: 'dues_reminder',
  offsetsDays: [-3, 0, 3, 7, 15],
  sendTimeMinutes: 600,
  channels: ['in_app', 'email', 'whatsapp'],
  enabled: true,
  version: 1,
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  ...over,
});

function txOf(scope: CommunicationsScope): CommunicationsReminderTx {
  const tenantId = scope.tenantId!;
  const propertyId = scope.propertyId ?? null;
  const visible = (r: StoredNotificationRule) =>
    r.tenantId === null || (r.tenantId === tenantId && (propertyId === null || r.propertyId === propertyId));
  const tx = {
    outbox: { append: async (e: OutboxEvent) => void w.outbox.push({ ...e, scope: `${tenantId}|${propertyId}` }) },
    audit: { record: async (a: Record<string, unknown>) => void w.audit.push(a) },
    rules: {
      listVisible: async (kind: string) => w.rules.filter((r) => r.kind === kind && visible(r)),
      get: async (id: string) => w.rules.find((r) => r.id === id && visible(r)) ?? null,
      insertOverride: async (row: {
        id: string;
        kind: 'dues_reminder';
        offsetsDays: readonly number[];
        sendTimeMinutes: number;
        channels: StoredNotificationRule['channels'];
        enabled: boolean;
      }) => {
        if (w.rules.some((r) => r.tenantId === tenantId && r.propertyId === propertyId && r.kind === row.kind))
          return null;
        const stored: StoredNotificationRule = {
          ...row,
          tenantId,
          propertyId,
          version: 1,
          updatedAt: w.now,
        };
        w.rules.push(stored);
        return stored;
      },
      update: async (
        id: string,
        value: Pick<StoredNotificationRule, 'offsetsDays' | 'sendTimeMinutes' | 'channels' | 'enabled'>,
        expectedVersion: number,
      ) => {
        const i = w.rules.findIndex((r) => r.id === id && r.tenantId === tenantId && visible(r));
        if (i < 0 || w.rules[i]!.version !== expectedVersion) return null;
        w.rules[i] = { ...w.rules[i]!, ...value, version: expectedVersion + 1, updatedAt: w.now };
        return w.rules[i]!;
      },
    },
    reminderRuns: {
      exists: async (localDate: string) =>
        w.runs.some((r) => r.tenantId === tenantId && r.propertyId === propertyId && r.localDate === localDate),
      open: async (run: { id: string; localDate: string; ruleId: string; ruleVersion: number; openedAt: Date }) => {
        if (w.runs.some((r) => r.tenantId === tenantId && r.propertyId === propertyId && r.localDate === run.localDate))
          return false;
        w.runs.push({ ...run, tenantId, propertyId: propertyId!, occurrences: null });
        return true;
      },
      finish: async (id: string, occurrences: number) => {
        const r = w.runs.find((x) => x.id === id && x.tenantId === tenantId);
        if (r) r.occurrences = occurrences;
      },
    },
    reminderOccurrences: {
      insert: async (o: Omit<Occurrence, 'tenantId' | 'propertyId'>) => {
        if (
          w.occurrences.some(
            (x) => x.tenantId === tenantId && x.invoiceId === o.invoiceId && x.offsetDays === o.offsetDays,
          )
        )
          return false;
        w.occurrences.push({ ...o, tenantId, propertyId: propertyId! });
        return true;
      },
    },
  };
  return tx as unknown as CommunicationsReminderTx;
}

const uow = {
  run: async <T>(scope: CommunicationsScope, fn: (tx: CommunicationsReminderTx) => Promise<T>): Promise<T> => {
    w.openTx += 1;
    // A transaction's writes are rolled back when it throws (snapshot and restore).
    const snapshot = {
      rules: [...w.rules],
      runs: w.runs.map((r) => ({ ...r })),
      occurrences: [...w.occurrences],
      outbox: [...w.outbox],
      audit: [...w.audit],
    };
    try {
      const out = await fn(txOf(scope));
      if (w.failRunTx && w.runs.length > snapshot.runs.length) throw new Error('injected failure after the run row');
      return out;
    } catch (e) {
      Object.assign(w, snapshot);
      throw e;
    } finally {
      w.openTx -= 1;
    }
  },
};

const schedulerDeps = () => ({
  uow,
  ids: { next: nextId },
  clock: { now: () => w.now },
  properties: {
    properties: async (tenantId: string) =>
      w.properties.filter((p) => p.tenantId === tenantId).map(({ tenantId: _t, ...p }) => p),
  },
  dues: {
    openInvoicesDueOn: async (tenantId: string, propertyId: string, dueDates: readonly string[]) => {
      w.duesReads.push({ tenantId, propertyId, dueDates: [...dueDates], openTx: w.openTx });
      return w.invoices
        .filter((i) => i.tenantId === tenantId && i.propertyId === propertyId && dueDates.includes(i.dueDate))
        .map(({ tenantId: _t, propertyId: _p, ...i }) => i);
    },
  },
  monitor: { count: (m: string) => void w.monitor.push(m), alert: (n: string) => void w.monitor.push(`alert:${n}`) },
});

const actor = (role: TenantRole, over: Partial<Actor> = {}): Actor => ({
  userId: USER,
  sessionId: ID(6),
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY } as Grant],
  ...over,
});

const ruleDeps = () => ({
  uow,
  denials: { recordDenied: async (d: unknown) => void w.denials.push(d) },
  ids: { next: nextId },
  clock: { now: () => w.now },
  properties: {
    facts: async (t: string, ids: readonly string[]) =>
      w.properties
        .filter((p) => p.tenantId === t && ids.includes(p.id))
        .map((p) => ({
          id: p.id,
          name: 'Green Meadows',
          status: p.status,
          timezone: p.timezone,
          notificationTypes: [],
        })),
  },
  modules: { isEnabled: async () => w.moduleOn },
});

const open = (n: number, over: Partial<OpenInvoiceForReminder & { propertyId: string; tenantId: string }> = {}) => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  invoiceId: INV(n),
  accountId: ACCOUNT,
  billToMemberId: MEMBER,
  unitId: UNIT,
  dueDate: '2027-01-31',
  balanceMinor: '1250000',
  ...over,
});

beforeEach(() => {
  w = {
    now: AT_SEND,
    openTx: 0,
    rules: [platformRule()],
    runs: [],
    occurrences: [],
    outbox: [],
    audit: [],
    denials: [],
    invoices: [],
    duesReads: [],
    properties: [
      { tenantId: TENANT, id: PROPERTY, status: 'active', timezone: 'Asia/Kolkata' },
      { tenantId: TENANT, id: OTHER_PROPERTY, status: 'active', timezone: 'Asia/Kolkata' },
      { tenantId: OTHER_TENANT, id: ID(40), status: 'active', timezone: 'Asia/Kolkata' },
    ],
    moduleOn: true,
    failRunTx: false,
    monitor: [],
  };
});

const requests = () =>
  w.outbox
    .filter((e) => e.type === CommunicationsEvents.DuesReminderDue)
    .map((e) => e.payload as Record<string, unknown>);
const property = () => w.properties.find((p) => p.id === PROPERTY)!;

describe('COM-03 effective rule (stored setting, CLAUDE.md 1.12)', () => {
  it('COM-03: the property’s own rule wins over the platform default; without one the platform default applies; none: null', () => {
    const own = platformRule({ id: ID(31), tenantId: TENANT, propertyId: PROPERTY, offsetsDays: [0] });
    expect(effectiveRule([platformRule(), own])).toBe(own);
    expect(effectiveRule([own, platformRule()])).toBe(own);
    expect(effectiveRule([platformRule()])?.id).toBe(PLATFORM_RULE);
    expect(effectiveRule([])).toBeNull();
  });
});

describe('COM-03 the dues reminder scheduler (one property)', () => {
  it('COM-03: before the local send time nothing is read or written', async () => {
    w.now = new Date('2027-01-31T04:29:59.000Z');
    w.invoices = [open(1)];
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toEqual({ kind: 'skipped', reason: 'not_due', localDate: '2027-01-31' });
    expect(w.duesReads).toHaveLength(0);
    expect(w.runs).toHaveLength(0);
  });

  it('COM-03 / OQ-337: at 10:00 IST one run opens for the local date; Receivables is asked once for the due date of every offset, outside any transaction; each open invoice due on one of them gets one occurrence and one notice request to its bill-to member', async () => {
    w.invoices = [
      open(1, { dueDate: '2027-02-03' }), // -3: reminded three days before
      open(2, { dueDate: '2027-01-31' }), // 0: on the day
      open(3, { dueDate: '2027-01-28', balanceMinor: '250000' }), // +3 (partially paid still reminded)
      open(4, { dueDate: '2027-01-24' }), // +7
      open(5, { dueDate: '2027-01-16', unitId: null }), // +15, a member account
      open(6, { dueDate: '2027-01-30' }), // no offset falls today
    ];
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toEqual({ kind: 'run', localDate: '2027-01-31', occurrences: 5, requests: 5, skippedNoRecipient: 0 });
    expect(w.duesReads).toEqual([
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        dueDates: ['2027-02-03', '2027-01-31', '2027-01-28', '2027-01-24', '2027-01-16'],
        openTx: 0,
      },
    ]);
    expect(w.runs).toEqual([
      {
        id: expect.any(String),
        tenantId: TENANT,
        propertyId: PROPERTY,
        localDate: '2027-01-31',
        ruleId: PLATFORM_RULE,
        ruleVersion: 1,
        openedAt: AT_SEND,
        occurrences: 5,
      },
    ]);
    expect(w.occurrences.map((o) => [o.invoiceId, o.offsetDays, o.dueDate, o.sourceKey])).toEqual([
      [INV(1), -3, '2027-02-03', `dues-reminder:${INV(1)}:-3`],
      [INV(2), 0, '2027-01-31', `dues-reminder:${INV(2)}:0`],
      [INV(3), 3, '2027-01-28', `dues-reminder:${INV(3)}:3`],
      [INV(4), 7, '2027-01-24', `dues-reminder:${INV(4)}:7`],
      [INV(5), 15, '2027-01-16', `dues-reminder:${INV(5)}:15`],
    ]);
    expect(w.occurrences.every((o) => o.runId === w.runs[0]!.id && o.memberId === MEMBER)).toBe(true);
    // Every MVP channel: one event each, channel null (intake decides every channel), keyed by the occurrence; written with it.
    expect(requests()).toEqual(
      w.occurrences.map((o) => ({
        requestKey: o.sourceKey,
        invoiceId: o.invoiceId,
        dueDate: o.dueDate,
        offsetDays: o.offsetDays,
        memberId: MEMBER,
        unitId: o.invoiceId === INV(5) ? null : UNIT,
        channel: null,
      })),
    );
    expect(w.outbox.map((e) => e.aggregateId)).toEqual(w.occurrences.map((o) => o.id));
    expect(CommunicationsEvents.DuesReminderDue).toBe('communications.dues-reminder.due.v1');
    expect(w.outbox.every((e) => e.tenantId === TENANT && e.propertyId === PROPERTY)).toBe(true);
    expect(w.outbox.every((e) => e.scope === `${TENANT}|${PROPERTY}`)).toBe(true);
    expect(DUES_REMINDER_TEMPLATE_KEY).toBe('receivables.dues.reminder');
  });

  it('ADR-0008 / CLAUDE.md section 10: a request carries ids, the due date and nothing else (no number, no name, no amount)', async () => {
    w.invoices = [open(2)];
    await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    const [r] = requests();
    expect(Object.keys(r!).sort()).toEqual([
      'channel',
      'dueDate',
      'invoiceId',
      'memberId',
      'offsetDays',
      'requestKey',
      'unitId',
    ]);
    expect(JSON.stringify(w.outbox)).not.toMatch(/GM\/|Example|1250000/);
  });

  it('COM-03: a second run on the same local date (a later tick, another replica) does nothing: no second read, run or request', async () => {
    w.invoices = [open(2)];
    const s = new DuesReminderScheduler(schedulerDeps());
    await s.runProperty(TENANT, property());
    w.now = new Date('2027-01-31T10:00:00.000Z');
    expect(await s.runProperty(TENANT, property())).toEqual({ kind: 'already_run', localDate: '2027-01-31' });
    expect(w.duesReads).toHaveLength(1);
    expect(w.runs).toHaveLength(1);
    expect(requests()).toHaveLength(1);
  });

  it('COM-03: two schedulers racing past the existence check: the run row is the only guard; the loser writes nothing', async () => {
    w.invoices = [open(2)];
    const a = new DuesReminderScheduler(schedulerDeps());
    const b = new DuesReminderScheduler(schedulerDeps());
    const [x, y] = await Promise.all([a.runProperty(TENANT, property()), b.runProperty(TENANT, property())]);
    expect([x.kind, y.kind].sort()).toEqual(['already_run', 'run']);
    expect(w.runs).toHaveLength(1);
    expect(w.occurrences).toHaveLength(1);
    expect(requests()).toHaveLength(1);
  });

  it('BR-COM-02: an occurrence that exists already (the same invoice and offset) is not requested again', async () => {
    w.invoices = [open(2)];
    w.occurrences.push({
      id: ID(900),
      tenantId: TENANT,
      propertyId: PROPERTY,
      runId: ID(901),
      invoiceId: INV(2),
      offsetDays: 0,
      dueDate: '2027-01-31',
      memberId: MEMBER,
      sourceKey: `dues-reminder:${INV(2)}:0`,
    });
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toMatchObject({ kind: 'run', occurrences: 0, requests: 0 });
    expect(requests()).toHaveLength(0);
  });

  it('COM-03: an invoice with no bill-to member (a vacant unit) gets no occurrence and no request; it is counted', async () => {
    w.invoices = [open(2, { billToMemberId: null }), open(3)];
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toEqual({ kind: 'run', localDate: '2027-01-31', occurrences: 1, requests: 1, skippedNoRecipient: 1 });
    expect(w.occurrences.map((o) => o.invoiceId)).toEqual([INV(3)]);
  });

  it('COM-03: the property’s own rule is used: its offsets, send time and channels (a subset: one request per channel, keyed by the occurrence and the channel)', async () => {
    w.rules.push(
      platformRule({
        id: ID(31),
        tenantId: TENANT,
        propertyId: PROPERTY,
        offsetsDays: [1],
        sendTimeMinutes: 9 * 60,
        channels: ['in_app', 'email'],
        version: 3,
      }),
    );
    w.now = new Date('2027-01-31T03:30:00.000Z'); // 09:00 IST
    w.invoices = [open(1, { dueDate: '2027-01-30' }), open(2)];
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toMatchObject({ kind: 'run', occurrences: 1, requests: 2 });
    expect(w.duesReads[0]!.dueDates).toEqual(['2027-01-30']);
    expect(w.runs[0]).toMatchObject({ ruleId: ID(31), ruleVersion: 3 });
    const key = `dues-reminder:${INV(1)}:1`;
    expect(requests().map((r) => [r.requestKey, r.channel])).toEqual([
      [`${key}:in_app`, 'in_app'],
      [`${key}:email`, 'email'],
    ]);
  });

  it('COM-03: a disabled rule, or an archived property, runs nothing', async () => {
    w.invoices = [open(2)];
    w.rules = [platformRule({ enabled: false })];
    expect(await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property())).toEqual({
      kind: 'skipped',
      reason: 'disabled',
      localDate: null,
    });
    w.rules = [platformRule()];
    expect(
      await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, { ...property(), status: 'archived' }),
    ).toEqual({ kind: 'skipped', reason: 'archived', localDate: null });
    w.rules = [];
    expect(await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property())).toEqual({
      kind: 'skipped',
      reason: 'no_rule',
      localDate: null,
    });
    expect(w.runs).toHaveLength(0);
    expect(requests()).toHaveLength(0);
  });

  it('ADR-0006: a failure after the run row rolls everything back, so the next tick runs the date again (never a lost day)', async () => {
    w.invoices = [open(2)];
    w.failRunTx = true;
    const s = new DuesReminderScheduler(schedulerDeps());
    await expect(s.runProperty(TENANT, property())).rejects.toThrow(/injected/);
    expect(w.runs).toHaveLength(0);
    expect(requests()).toHaveLength(0);
    w.failRunTx = false;
    expect(await s.runProperty(TENANT, property())).toMatchObject({ kind: 'run', occurrences: 1 });
  });
});

describe('COM-03 the scheduler of a tenant (fan-out by property, NFR-08)', () => {
  it('NFR-08: the tenant child enumerates only its own properties (the published tenancy query under that tenant) and runs each under its own property', async () => {
    w.invoices = [
      open(2),
      open(3, { propertyId: OTHER_PROPERTY }),
      open(4, { tenantId: OTHER_TENANT, propertyId: ID(40) }),
    ];
    const out = await new DuesReminderScheduler(schedulerDeps()).runTenant(TENANT);
    expect(out).toEqual({ properties: 2, runs: 2, occurrences: 2 });
    expect(w.duesReads.map((r) => [r.tenantId, r.propertyId])).toEqual([
      [TENANT, PROPERTY],
      [TENANT, OTHER_PROPERTY],
    ]);
    expect(new Set(w.outbox.map((e) => e.scope))).toEqual(
      new Set([`${TENANT}|${PROPERTY}`, `${TENANT}|${OTHER_PROPERTY}`]),
    );
    expect(w.occurrences.some((o) => o.tenantId === OTHER_TENANT)).toBe(false);
  });

  it('ADR-0006: one property’s failure does not stop the others; the job then throws so the queue retries it (the done property does nothing again)', async () => {
    w.invoices = [open(2), open(3, { propertyId: OTHER_PROPERTY })];
    const deps = schedulerDeps();
    let failOnce = true;
    const failing = {
      ...deps,
      dues: {
        openInvoicesDueOn: async (t: string, p: string, d: readonly string[]) => {
          if (p === PROPERTY && failOnce) {
            failOnce = false;
            throw new Error('receivables unavailable');
          }
          return deps.dues.openInvoicesDueOn(t, p, d);
        },
      },
    };
    const s = new DuesReminderScheduler(failing);
    await expect(s.runTenant(TENANT)).rejects.toThrow(/receivables unavailable/);
    expect(w.runs.map((r) => r.propertyId)).toEqual([OTHER_PROPERTY]);
    expect(await s.runTenant(TENANT)).toEqual({ properties: 2, runs: 1, occurrences: 1 });
    expect(w.runs).toHaveLength(2);
    expect(requests()).toHaveLength(2);
  });
});

describe('COM-03 the simulated clock: each offset fires once, at local send time (IST), month ends included', () => {
  it('COM-03: an invoice due 31-01-2027 is reminded on 28-01, 31-01, 03-02, 07-02 and 15-02 at 10:00 IST, once each, and never at another tick', async () => {
    w.invoices = [open(1, { dueDate: '2027-01-31' })];
    const s = new DuesReminderScheduler(schedulerDeps());
    // Every 5 minutes from 26-01 00:00 IST to 17-02 00:00 IST (the scheduler's tick), on the simulated clock.
    const start = Date.parse('2027-01-25T18:30:00.000Z');
    const end = Date.parse('2027-02-16T18:30:00.000Z');
    const fired: string[] = [];
    for (let t = start; t < end; t += 5 * 60_000) {
      w.now = new Date(t);
      const before = requests().length;
      await s.runProperty(TENANT, property());
      if (requests().length > before) fired.push(w.now.toISOString());
    }
    expect(fired).toEqual([
      '2027-01-28T04:30:00.000Z',
      '2027-01-31T04:30:00.000Z',
      '2027-02-03T04:30:00.000Z',
      '2027-02-07T04:30:00.000Z',
      '2027-02-15T04:30:00.000Z',
    ]);
    expect(w.occurrences.map((o) => o.offsetDays)).toEqual([-3, 0, 3, 7, 15]);
    expect(new Set(requests().map((r) => r.requestKey)).size).toBe(5);
  });
});

// ---------------------------------------------------------------- the notification-rule endpoints ----------------------------

const body = (over: Record<string, unknown> = {}) => ({
  version: 1,
  offsetsDays: [-5, 0, 10],
  sendTime: '09:30',
  channels: ['in_app', 'email'],
  enabled: true,
  ...over,
});

describe('COM-03 GET .../notification-rules/{ruleId}', () => {
  it('COM-03: tenant admin, property manager and accountant read the platform default (the BRD schedule, stored)', async () => {
    expect(NOTIFICATION_RULE_PERMISSION).toBe('invoice:update');
    for (const role of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT'] as const) {
      const r = await new NotificationRuleService(ruleDeps()).get(actor(role), PROPERTY, PLATFORM_RULE, meta);
      expect(r, role).toEqual({
        ok: true,
        value: {
          id: PLATFORM_RULE,
          kind: 'dues_reminder',
          scope: 'platform',
          propertyId: null,
          offsetsDays: [-3, 0, 3, 7, 15],
          sendTime: '10:00',
          channels: ['in_app', 'email', 'whatsapp'],
          enabled: true,
          version: 1,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      });
    }
  });

  it('COM-03: front desk, auditor and consumer are 403 FORBIDDEN', async () => {
    for (const role of ['FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const r = await new NotificationRuleService(ruleDeps()).get(actor(role), PROPERTY, PLATFORM_RULE, meta);
      expect(!r.ok && r.error.code, role).toBe('FORBIDDEN');
    }
    expect(w.denials).toHaveLength(0);
  });

  it('BR-ACC-01 / NFR-08: another property’s rule, another tenant’s, an unknown id or another property is 404 and logged', async () => {
    w.rules.push(platformRule({ id: ID(32), tenantId: TENANT, propertyId: OTHER_PROPERTY }));
    w.rules.push(platformRule({ id: ID(33), tenantId: OTHER_TENANT, propertyId: ID(40) }));
    const s = new NotificationRuleService(ruleDeps());
    for (const id of [ID(32), ID(33), ID(99)]) {
      const r = await s.get(actor('TENANT_ADMIN'), PROPERTY, id, meta);
      expect(!r.ok && r.error.code, id).toBe('NOT_FOUND');
    }
    expect(w.denials).toHaveLength(3);
    const p = await s.get(actor('PROPERTY_MANAGER'), OTHER_PROPERTY, PLATFORM_RULE, meta);
    expect(!p.ok && p.error.code).toBe('NOT_FOUND');
    const t = await s.get(actor('TENANT_ADMIN'), ID(40), PLATFORM_RULE, meta);
    expect(!t.ok && t.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(5);
  });

  it('ORG-04: the communications module disabled is 403 MODULE_DISABLED', async () => {
    w.moduleOn = false;
    const r = await new NotificationRuleService(ruleDeps()).get(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, meta);
    expect(!r.ok && r.error.code).toBe('MODULE_DISABLED');
  });
});

describe('COM-03 PUT .../notification-rules/{ruleId}', () => {
  it('COM-03: changing the platform default stores the property’s own rule (version 1), audited; the default is untouched', async () => {
    const r = await new NotificationRuleService(ruleDeps()).put(
      actor('ACCOUNTANT'),
      PROPERTY,
      PLATFORM_RULE,
      body(),
      meta,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      kind: 'dues_reminder',
      scope: 'property',
      propertyId: PROPERTY,
      offsetsDays: [-5, 0, 10],
      sendTime: '09:30',
      channels: ['in_app', 'email'],
      enabled: true,
      version: 1,
    });
    expect(r.value.id).not.toBe(PLATFORM_RULE);
    expect(w.rules.find((x) => x.id === PLATFORM_RULE)).toEqual(platformRule());
    expect(w.audit).toEqual([
      expect.objectContaining({
        action: 'communications.notification-rule.overridden',
        entityType: 'notification_rule',
        entityId: r.value.id,
        tenantId: TENANT,
        propertyId: PROPERTY,
        before: {
          defaultId: PLATFORM_RULE,
          offsetsDays: [-3, 0, 3, 7, 15],
          sendTime: '10:00',
          channels: ['in_app', 'email', 'whatsapp'],
          enabled: true,
        },
        after: { offsetsDays: [-5, 0, 10], sendTime: '09:30', channels: ['in_app', 'email'], enabled: true },
      }),
    ]);
  });

  it('COM-03: the property’s own rule is changed in place with its version (version + 1), audited', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const created = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    if (!created.ok) throw new Error('setup');
    const r = await s.put(
      actor('PROPERTY_MANAGER'),
      PROPERTY,
      created.value.id,
      body({ version: 1, enabled: false, offsetsDays: [0] }),
      meta,
    );
    expect(r).toMatchObject({
      ok: true,
      value: { id: created.value.id, version: 2, enabled: false, offsetsDays: [0] },
    });
    expect(w.audit.at(-1)).toMatchObject({
      action: 'communications.notification-rule.updated',
      entityId: created.value.id,
      before: { offsetsDays: [-5, 0, 10], enabled: true },
      after: { offsetsDays: [0], enabled: false },
    });
  });

  it('COM-03: a stale version is 409 VERSION_CONFLICT (own rule, and the default once the property has its own); nothing changes', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const stale = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body({ version: 2 }), meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const created = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    if (!created.ok) throw new Error('setup');
    const again = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    expect(!again.ok && again.error.code).toBe('VERSION_CONFLICT');
    const own = await s.put(actor('TENANT_ADMIN'), PROPERTY, created.value.id, body({ version: 7 }), meta);
    expect(!own.ok && own.error.code).toBe('VERSION_CONFLICT');
    expect(w.rules).toHaveLength(2);
    expect(w.audit).toHaveLength(1);
  });

  it('COM-03: an invalid schedule is 400 VALIDATION_FAILED naming the field; nothing is stored', async () => {
    const s = new NotificationRuleService(ruleDeps());
    for (const [over, field] of [
      [{ offsetsDays: [0, 0] }, 'offsetsDays'],
      [{ offsetsDays: [91] }, 'offsetsDays'],
      [{ sendTime: '24:00' }, 'sendTime'],
      [{ channels: ['sms'] }, 'channels'],
      [{ channels: [] }, 'channels'],
    ] as const) {
      const r = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(over), meta);
      expect(!r.ok && r.error.code, field).toBe('VALIDATION_FAILED');
      expect(!r.ok && r.error.details?.[0], field).toMatchObject({ field });
    }
    expect(w.rules).toHaveLength(1);
  });

  it('COM-03 / BR-ACC-01: front desk is 403; another property’s rule is 404 and logged; an archived property is 422 PROPERTY_ARCHIVED', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const fd = await s.put(actor('FRONT_DESK'), PROPERTY, PLATFORM_RULE, body(), meta);
    expect(!fd.ok && fd.error.code).toBe('FORBIDDEN');
    w.rules.push(platformRule({ id: ID(32), tenantId: TENANT, propertyId: OTHER_PROPERTY }));
    const other = await s.put(actor('TENANT_ADMIN'), PROPERTY, ID(32), body(), meta);
    expect(!other.ok && other.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
    w.properties = w.properties.map((p) => (p.id === PROPERTY ? { ...p, status: 'archived' } : p));
    const archived = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    expect(!archived.ok && archived.error.code).toBe('PROPERTY_ARCHIVED');
    expect(w.audit).toHaveLength(0);
  });
});
