import type { OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CommunicationsEvents,
  DUES_REMINDER_TEMPLATE_KEY,
  DuesReminderScheduler,
  NOTIFICATION_RULE_PERMISSION,
  NOTIFICATION_RULE_READ,
  NOTIFICATION_RULE_UPDATE,
  NotificationRuleService,
  REMINDER_RUN_CHUNK_SIZE,
  REMINDER_RUN_RESUME_AFTER_MINUTES,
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
  /** R40 / R43: a run, a date missed (never sent), or a date skipped (rule disabled, module disabled). */
  outcome: 'run' | 'missed' | 'disabled' | 'module_disabled';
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
  /** R43 m6: a failure injected at the end of the n-th transaction from now (a crash between chunks). */
  failAtTx: number | null;
  txSeq: number;
  /** R42: rules reset (soft deleted). */
  deletedRules: Set<string>;
  monitor: string[];
  monitorAttrs: { name: string; attrs: Record<string, string> }[];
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
    !w.deletedRules.has(r.id) &&
    (r.tenantId === null || (r.tenantId === tenantId && (propertyId === null || r.propertyId === propertyId)));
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
        if (
          w.rules.some(
            (r) =>
              !w.deletedRules.has(r.id) &&
              r.tenantId === tenantId &&
              r.propertyId === propertyId &&
              r.kind === row.kind,
          )
        )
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
      softDelete: async (id: string, expectedVersion: number) => {
        const r = w.rules.find((x) => x.id === id && x.tenantId === tenantId && visible(x));
        if (!r || r.version !== expectedVersion) return false;
        w.deletedRules.add(id);
        return true;
      },
    },
    reminderRuns: {
      states: async (dates: readonly string[]) =>
        w.runs
          .filter((r) => r.tenantId === tenantId && r.propertyId === propertyId && dates.includes(r.localDate))
          .map((r) => ({
            id: r.id,
            localDate: r.localDate,
            outcome: r.outcome,
            finished: r.occurrences !== null,
            openedAt: r.openedAt,
          })),
      latestBefore: async (date: string) =>
        w.runs
          .filter((r) => r.tenantId === tenantId && r.propertyId === propertyId && r.localDate < date)
          .map((r) => r.localDate)
          .sort()
          .at(-1) ?? null,
      open: async (run: { id: string; localDate: string; ruleId: string; ruleVersion: number; openedAt: Date }) => {
        const existing = w.runs.find(
          (r) => r.tenantId === tenantId && r.propertyId === propertyId && r.localDate === run.localDate,
        );
        if (!existing) {
          w.runs.push({ ...run, tenantId, propertyId: propertyId!, occurrences: null, outcome: 'run' });
          return run.id;
        }
        if (existing.outcome !== 'disabled' && existing.outcome !== 'module_disabled') return null;
        Object.assign(existing, {
          outcome: 'run',
          occurrences: null,
          ruleId: run.ruleId,
          ruleVersion: run.ruleVersion,
          openedAt: run.openedAt,
        });
        return existing.id;
      },
      record: async (run: {
        id: string;
        localDate: string;
        ruleId: string;
        ruleVersion: number;
        openedAt: Date;
        outcome: 'missed' | 'disabled' | 'module_disabled';
      }) => {
        if (w.runs.some((r) => r.tenantId === tenantId && r.propertyId === propertyId && r.localDate === run.localDate))
          return false;
        w.runs.push({ ...run, tenantId, propertyId: propertyId!, occurrences: 0 });
        return true;
      },
      finish: async (id: string) => {
        const r = w.runs.find((x) => x.id === id && x.tenantId === tenantId);
        const n = w.occurrences.filter((o) => o.runId === id).length;
        if (r) r.occurrences = n;
        return n;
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
    w.txSeq += 1;
    try {
      const out = await fn(txOf(scope));
      if (w.failRunTx && w.runs.length > snapshot.runs.length) throw new Error('injected failure after the run row');
      if (w.failAtTx !== null && w.txSeq === w.failAtTx) throw new Error('injected crash between chunks');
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
  modules: { isEnabled: async () => w.moduleOn },
  monitor: {
    count: (m: string, attrs: Readonly<Record<string, string>> = {}) => {
      w.monitor.push(m);
      w.monitorAttrs.push({ name: m, attrs: { ...attrs } });
    },
    alert: (n: string, attrs: Readonly<Record<string, string>> = {}) => {
      w.monitor.push(`alert:${n}`);
      w.monitorAttrs.push({ name: `alert:${n}`, attrs: { ...attrs } });
    },
  },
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
  billToMemberId: MEMBER,
  unitId: UNIT,
  dueDate: '2027-01-31',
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
    failAtTx: null,
    txSeq: 0,
    deletedRules: new Set(),
    monitor: [],
    monitorAttrs: [],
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
      open(3, { dueDate: '2027-01-28' }), // +3 (partially paid still reminded)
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
        // A15 (R40 / OQ-405): a run row now records its outcome (a run, a missed date or a skipped one).
        outcome: 'run',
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
    // A15 (R40 / OQ-405): the disabled date is recorded (outcome disabled, nothing written for it), so it is never reported
    // missed later; the archived property and the missing rule record nothing.
    expect(w.runs.map((r) => [r.localDate, r.outcome, r.occurrences])).toEqual([['2027-01-31', 'disabled', 0]]);
    expect(w.occurrences).toHaveLength(0);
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
    // 6,336 simulated ticks: about 1.5 s locally, 15 s on the shared CI runner; the limit is time, not behaviour.
  }, 60_000);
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
    // A15 (R43 / OQ-408): the schedule has its own resource; it no longer borrows invoice:update.
    expect([NOTIFICATION_RULE_READ, NOTIFICATION_RULE_UPDATE]).toEqual([
      'notification_rule:read',
      'notification_rule:update',
    ]);
    expect(NOTIFICATION_RULE_PERMISSION).toBe(NOTIFICATION_RULE_UPDATE);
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

  it('COM-03 / R42: a stale version is 409 VERSION_CONFLICT (own rule, the default); the default once the property has its own is 409 NOTIFICATION_RULE_OVERRIDDEN; nothing changes', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const stale = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body({ version: 2 }), meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const created = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    if (!created.ok) throw new Error('setup');
    const again = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    // A15 (R42 / OQ-400): the default once the property has its own is 409 NOTIFICATION_RULE_OVERRIDDEN naming the override.
    expect(!again.ok && again.error.code).toBe('NOTIFICATION_RULE_OVERRIDDEN');
    expect(!again.ok && again.error.details).toEqual([{ ruleId: created.value.id }]);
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

// ---------------------------------------------------------------- contract tester additions (I7 slice 6) ---------------------
describe('COM-03 contract tester additions: send time, timezone and the rule endpoints', () => {
  it('COM-03: a send time with minutes (09:30 IST) is due from 09:30, never at 09:29', async () => {
    w.rules = [platformRule({ sendTimeMinutes: 9 * 60 + 30 })];
    w.invoices = [open(2)];
    const s = new DuesReminderScheduler(schedulerDeps());
    w.now = new Date('2027-01-31T03:59:00.000Z'); // 09:29 IST
    expect(await s.runProperty(TENANT, property())).toMatchObject({ kind: 'skipped', reason: 'not_due' });
    w.now = new Date('2027-01-31T04:00:00.000Z'); // 09:30 IST
    expect(await s.runProperty(TENANT, property())).toMatchObject({ kind: 'run', occurrences: 1 });
  });

  it('COM-03: a property in another timezone (America/New_York, UTC-5 in January) runs at its own 10:00 for its own local date', async () => {
    const ny = { ...property(), timezone: 'America/New_York' };
    w.invoices = [open(2, { dueDate: '2027-01-31' })];
    const s = new DuesReminderScheduler(schedulerDeps());
    w.now = new Date('2027-01-31T14:59:00.000Z'); // 20:29 IST, 09:59 in New York
    expect(await s.runProperty(TENANT, ny)).toEqual({ kind: 'skipped', reason: 'not_due', localDate: '2027-01-31' });
    w.now = new Date('2027-01-31T15:00:00.000Z'); // 10:00 New York
    expect(await s.runProperty(TENANT, ny)).toMatchObject({ kind: 'run', localDate: '2027-01-31', occurrences: 1 });
    expect(w.duesReads[0]!.dueDates).toEqual(['2027-02-03', '2027-01-31', '2027-01-28', '2027-01-24', '2027-01-16']);
  });

  it('COM-03: the run records the version of the rule it used and the run counter is reported', async () => {
    w.rules.push(platformRule({ id: ID(31), tenantId: TENANT, propertyId: PROPERTY, version: 4 }));
    w.invoices = [open(2)];
    await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(w.runs[0]).toMatchObject({ ruleId: ID(31), ruleVersion: 4, occurrences: 1 });
    expect(w.monitor).toContain('dues_reminder_run');
  });

  it('COM-03: PUT on the platform default at a version it does not have is 409 VERSION_CONFLICT even before the property has its own rule', async () => {
    const out = await new NotificationRuleService(ruleDeps()).put(
      actor('TENANT_ADMIN'),
      PROPERTY,
      PLATFORM_RULE,
      { version: 2, offsetsDays: [0], sendTime: '10:00', channels: ['email'], enabled: true },
      meta,
    );
    expect(out.ok ? null : out.error.code).toBe('VERSION_CONFLICT');
    expect(w.rules).toHaveLength(1);
    expect(w.audit).toHaveLength(0);
  });

  it('COM-03: GET of an archived property’s schedule is still answered (only writes are 422)', async () => {
    w.properties = w.properties.map((p) => (p.id === PROPERTY ? { ...p, status: 'archived' } : p));
    const out = await new NotificationRuleService(ruleDeps()).get(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, meta);
    expect(out.ok ? out.value.id : out.error.code).toBe(PLATFORM_RULE);
  });

  it('COM-03 / ADM-01: overriding the default is audited as overridden, naming the default it replaced; the view is property scoped', async () => {
    const out = await new NotificationRuleService(ruleDeps()).put(
      actor('TENANT_ADMIN'),
      PROPERTY,
      PLATFORM_RULE,
      { version: 1, offsetsDays: [0], sendTime: '10:00', channels: ['email'], enabled: true },
      meta,
    );
    expect(out.ok && out.value.scope).toBe('property');
    expect(w.audit).toHaveLength(1);
    expect(w.audit[0]).toMatchObject({
      action: 'communications.notification-rule.overridden',
      before: { defaultId: PLATFORM_RULE },
    });
  });
});

describe('COM-03 contract tester additions: defence against a published answer outside the question', () => {
  it('COM-03: an invoice Receivables answers for a date nobody asked is ignored (no occurrence, no throw)', async () => {
    w.invoices = [open(2)];
    const deps = schedulerDeps();
    const s = new DuesReminderScheduler({
      ...deps,
      dues: {
        openInvoicesDueOn: async (t: string, p: string, d: readonly string[]) => [
          ...(await deps.dues.openInvoicesDueOn(t, p, d)),
          { ...open(9, { dueDate: '2027-01-30' }) },
        ],
      },
    });
    expect(await s.runProperty(TENANT, property())).toMatchObject({ kind: 'run', occurrences: 1 });
    expect(w.occurrences.map((o) => o.invoiceId)).toEqual([INV(2)]);
  });

  it('BR-ACC-01: property facts answered for another property than the path are 404 and logged', async () => {
    const deps = ruleDeps();
    const svc = new NotificationRuleService({
      ...deps,
      properties: { facts: async (t: string) => deps.properties.facts(t, [OTHER_PROPERTY]) },
    });
    const out = await svc.get(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, meta);
    expect(out.ok ? null : out.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- contract tester probe F1, adapted to R40 (OQ-405) ----------
describe('COM-03 probe F1 (adapted to R40): an off-grid send time is refused; the last grid time fires', () => {
  it('COM-03 / R40 probe F1: PUT with 23:57 (no tick can reach it) is 400 VALIDATION_FAILED naming sendTime; nothing is stored', async () => {
    const out = await new NotificationRuleService(ruleDeps()).put(
      actor('TENANT_ADMIN'),
      PROPERTY,
      PLATFORM_RULE,
      body({ sendTime: '23:57' }),
      meta,
    );
    expect(out.ok ? null : out.error.code).toBe('VALIDATION_FAILED');
    expect(out.ok ? null : out.error.details?.[0]).toMatchObject({ field: 'sendTime' });
    expect(w.rules).toHaveLength(1);
  });

  it('COM-03 / R40 probe F1: a send time of 23:55 runs once per local day when the job ticks at the epoch-aligned 5-minute slots', async () => {
    w.rules = [platformRule({ sendTimeMinutes: 23 * 60 + 55 })];
    w.invoices = [open(2)];
    const s = new DuesReminderScheduler(schedulerDeps());
    for (let t = Date.parse('2027-01-30T18:30:00.000Z'); t < Date.parse('2027-02-01T18:30:00.000Z'); t += 5 * 60_000) {
      w.now = new Date(t);
      await s.runProperty(TENANT, property());
    }
    expect(w.runs.map((r) => [r.localDate, r.outcome])).toEqual([
      ['2027-01-31', 'run'],
      ['2027-02-01', 'run'],
    ]);
    expect(w.runs.map((r) => r.openedAt.toISOString())).toEqual([
      '2027-01-31T18:25:00.000Z',
      '2027-02-01T18:25:00.000Z',
    ]);
  });

  it('COM-03 / R40 probe F1 (catch-up): a tick after midnight runs yesterday’s unrun date (the 23:55 tick was missed)', async () => {
    w.rules = [platformRule({ sendTimeMinutes: 23 * 60 + 55 })];
    w.runs.push(ranOn('2027-01-30'));
    w.invoices = [open(2, { dueDate: '2027-01-31' })];
    w.now = new Date('2027-01-31T18:33:00.000Z'); // 00:03 IST on 01-02: yesterday's 23:55 never ran
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toEqual({
      kind: 'skipped',
      reason: 'not_due',
      localDate: '2027-02-01',
      catchUp: { kind: 'run', localDate: '2027-01-31', occurrences: 1, requests: 1, skippedNoRecipient: 0 },
    });
    expect(w.occurrences.map((o) => o.sourceKey)).toEqual([`dues-reminder:${INV(2)}:0`]);
    expect(w.runs.find((r) => r.localDate === '2027-01-31')).toMatchObject({ outcome: 'run', occurrences: 1 });
  });
});

/** A finished run of the property on a local date (the property has run before). */
function ranOn(localDate: string, over: Partial<Run> = {}): Run {
  return {
    id: nextId(),
    tenantId: TENANT,
    propertyId: PROPERTY,
    localDate,
    ruleId: PLATFORM_RULE,
    ruleVersion: 1,
    openedAt: new Date(`${localDate}T04:30:00.000Z`),
    occurrences: 0,
    outcome: 'run',
    ...over,
  };
}

// ---------------------------------------------------------------- I7 slice 6 fix pass (owner rulings R40 to R44) -----------
describe('R40 / OQ-405 catch-up of yesterday and missed dates (simulated clock)', () => {
  it('R40 / OQ-405: an outage of two days: the first tick runs yesterday and alerts once for the day before, which is never sent', async () => {
    w.runs.push(ranOn('2027-01-29'));
    w.invoices = [open(1, { dueDate: '2027-01-30' }), open(2, { dueDate: '2027-01-31' })];
    const s = new DuesReminderScheduler(schedulerDeps());
    w.now = new Date('2027-01-31T18:33:00.000Z'); // 00:03 IST on 01-02; 30-01 and 31-01 never ran
    const out = await s.runProperty(TENANT, property());
    expect(out).toMatchObject({
      kind: 'skipped',
      reason: 'not_due',
      localDate: '2027-02-01',
      catchUp: { kind: 'run', localDate: '2027-01-31', occurrences: 1 },
      missed: ['2027-01-30'],
    });
    expect(w.occurrences.map((o) => [o.invoiceId, o.offsetDays])).toEqual([[INV(2), 0]]);
    expect(w.runs.find((r) => r.localDate === '2027-01-30')).toMatchObject({ outcome: 'missed', occurrences: 0 });
    expect(w.monitorAttrs.filter((m) => m.name === 'alert:dues_reminder_run_missed')).toEqual([
      {
        name: 'alert:dues_reminder_run_missed',
        attrs: { tenantId: TENANT, propertyId: PROPERTY, localDate: '2027-01-30' },
      },
    ]);
    expect(w.monitor.filter((m) => m === 'dues_reminder_run_missed')).toHaveLength(1);
    // The next ticks of the day alert nothing more and run nothing more until 10:00; then today runs once.
    for (let t = Date.parse('2027-01-31T18:38:00.000Z'); t < Date.parse('2027-02-01T18:30:00.000Z'); t += 5 * 60_000) {
      w.now = new Date(t);
      await s.runProperty(TENANT, property());
    }
    expect(w.monitor.filter((m) => m === 'alert:dues_reminder_run_missed')).toHaveLength(1);
    expect(w.runs.map((r) => [r.localDate, r.outcome]).sort()).toEqual([
      ['2027-01-29', 'run'],
      ['2027-01-30', 'missed'],
      ['2027-01-31', 'run'],
      ['2027-02-01', 'run'],
    ]);
  });

  it('R40 / OQ-405: no double run: across every tick of two days, each local date runs once (the catch-up and the day itself)', async () => {
    w.runs.push(ranOn('2027-01-29'));
    w.invoices = [
      open(1, { dueDate: '2027-01-30' }),
      open(2, { dueDate: '2027-01-31' }),
      open(3, { dueDate: '2027-02-01' }),
    ];
    const s = new DuesReminderScheduler(schedulerDeps());
    for (let t = Date.parse('2027-01-30T06:00:00.000Z'); t < Date.parse('2027-02-01T18:30:00.000Z'); t += 5 * 60_000) {
      w.now = new Date(t);
      await s.runProperty(TENANT, property());
    }
    expect(w.runs.filter((r) => r.outcome === 'run').map((r) => r.localDate)).toEqual([
      '2027-01-29',
      '2027-01-30',
      '2027-01-31',
      '2027-02-01',
    ]);
    expect(w.occurrences.map((o) => [o.invoiceId, o.offsetDays])).toEqual([
      [INV(1), 0],
      [INV(2), 0],
      [INV(3), 0],
    ]);
    expect(new Set(requests().map((r) => r.requestKey)).size).toBe(requests().length);
  });

  it('R40 / OQ-405: a property that never ran starts with today: no catch-up of yesterday, nothing missed', async () => {
    w.invoices = [open(1, { dueDate: '2027-01-30' })];
    w.now = new Date('2027-01-31T18:33:00.000Z');
    expect(await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property())).toEqual({
      kind: 'skipped',
      reason: 'not_due',
      localDate: '2027-02-01',
    });
    expect(w.runs).toHaveLength(0);
    expect(w.duesReads).toHaveLength(0);
  });

  it('R40 / OQ-405: a run of yesterday left unfinished (a crash) is resumed by the catch-up; a finished or missed one is not run again', async () => {
    w.runs.push(ranOn('2027-01-30'), ranOn('2027-01-31', { occurrences: null }));
    w.invoices = [open(2, { dueDate: '2027-01-31' })];
    w.now = new Date('2027-01-31T18:33:00.000Z');
    const out = await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, property());
    expect(out).toMatchObject({ catchUp: { kind: 'run', localDate: '2027-01-31', occurrences: 1 } });
    expect(w.runs.filter((r) => r.localDate === '2027-01-31')).toHaveLength(1);
    expect(w.occurrences[0]!.runId).toBe(w.runs.find((r) => r.localDate === '2027-01-31')!.id);
  });
});

describe('R43 / OQ-403 the scheduler skips a property whose communications module is disabled', () => {
  it('R43 / OQ-403: module disabled: nothing is read or requested; the date is recorded module_disabled and counted once', async () => {
    w.moduleOn = false;
    w.invoices = [open(2)];
    const s = new DuesReminderScheduler(schedulerDeps());
    expect(await s.runProperty(TENANT, property())).toEqual({
      kind: 'skipped',
      reason: 'module_disabled',
      localDate: null,
    });
    w.now = new Date('2027-01-31T05:00:00.000Z');
    await s.runProperty(TENANT, property());
    expect(w.duesReads).toHaveLength(0);
    expect(requests()).toHaveLength(0);
    expect(w.runs.map((r) => [r.localDate, r.outcome])).toEqual([['2027-01-31', 'module_disabled']]);
    expect(w.monitorAttrs.filter((m) => m.name === 'dues_reminder_skipped')).toEqual([
      { name: 'dues_reminder_skipped', attrs: { tenantId: TENANT, reason: 'module_disabled' } },
    ]);
  });

  it('R43 / OQ-403: the module enabled again later the same day runs that day (the skip record does not block it)', async () => {
    w.moduleOn = false;
    w.invoices = [open(2)];
    const s = new DuesReminderScheduler(schedulerDeps());
    await s.runProperty(TENANT, property());
    w.moduleOn = true;
    w.now = new Date('2027-01-31T06:00:00.000Z');
    expect(await s.runProperty(TENANT, property())).toMatchObject({
      kind: 'run',
      localDate: '2027-01-31',
      occurrences: 1,
    });
    expect(w.runs.map((r) => [r.localDate, r.outcome])).toEqual([['2027-01-31', 'run']]);
  });
});

describe('OQ-409 an invalid property timezone', () => {
  it('OQ-409: the property is counted invalid_timezone and skipped; the tenant’s other properties still run and the tick does not throw', async () => {
    w.properties = w.properties.map((p) => (p.id === PROPERTY ? { ...p, timezone: 'Not/AZone' } : p));
    w.invoices = [open(2), open(3, { propertyId: OTHER_PROPERTY })];
    const out = await new DuesReminderScheduler(schedulerDeps()).runTenant(TENANT);
    expect(out).toEqual({ properties: 2, runs: 1, occurrences: 1 });
    expect(w.runs.map((r) => r.propertyId)).toEqual([OTHER_PROPERTY]);
    expect(w.monitorAttrs).toContainEqual({
      name: 'dues_reminder_skipped',
      attrs: { tenantId: TENANT, reason: 'invalid_timezone' },
    });
    expect(
      await new DuesReminderScheduler(schedulerDeps()).runProperty(TENANT, { ...property(), timezone: 'Not/AZone' }),
    ).toEqual({ kind: 'skipped', reason: 'invalid_timezone', localDate: null });
  });
});

describe('R43 m6 a large run in bounded transactions, resumable', () => {
  it('R43 m6: the occurrences of a run are written in transactions of at most the chunk size (default 500)', async () => {
    expect(REMINDER_RUN_CHUNK_SIZE).toBe(500);
    w.invoices = [1, 2, 3, 4, 5].map((n) => open(n));
    const before = w.txSeq;
    const out = await new DuesReminderScheduler({ ...schedulerDeps(), chunkSize: 2 }).runProperty(TENANT, property());
    expect(out).toMatchObject({ kind: 'run', occurrences: 5, requests: 5 });
    // The plan read, the run row, three chunks of at most two, and the finish.
    expect(w.txSeq - before).toBe(6);
    expect(w.runs[0]).toMatchObject({ outcome: 'run', occurrences: 5 });
  });

  it('R43 m6: a crash between chunks leaves the run unfinished; the next tick resumes it without a duplicate occurrence or request', async () => {
    w.invoices = [1, 2, 3, 4, 5].map((n) => open(n));
    const s = new DuesReminderScheduler({ ...schedulerDeps(), chunkSize: 2 });
    w.failAtTx = w.txSeq + 4; // plan, run row, first chunk, then the second chunk fails
    await expect(s.runProperty(TENANT, property())).rejects.toThrow(/between chunks/);
    expect(w.runs[0]).toMatchObject({ outcome: 'run', occurrences: null });
    expect(w.occurrences).toHaveLength(2);
    expect(requests()).toHaveLength(2);
    w.failAtTx = null;
    w.now = new Date('2027-01-31T04:35:00.000Z');
    expect(await s.runProperty(TENANT, property())).toMatchObject({ kind: 'run', occurrences: 3 });
    expect(w.occurrences.map((o) => o.invoiceId).sort()).toEqual([1, 2, 3, 4, 5].map((n) => INV(n)));
    expect(new Set(requests().map((r) => r.requestKey)).size).toBe(5);
    expect(requests()).toHaveLength(5);
    expect(w.runs).toHaveLength(1);
    expect(w.runs[0]).toMatchObject({ occurrences: 5 });
    w.now = new Date('2027-01-31T04:40:00.000Z');
    expect(await s.runProperty(TENANT, property())).toEqual({ kind: 'already_run', localDate: '2027-01-31' });
  });
});

describe('R43 m6 a run in progress on another replica is not resumed', () => {
  it('R43 m6: an unfinished run opened less than REMINDER_RUN_RESUME_AFTER_MINUTES ago belongs to a scheduler still writing it: already_run, nothing written', async () => {
    expect(REMINDER_RUN_RESUME_AFTER_MINUTES).toBe(5);
    w.runs.push(
      ranOn('2027-01-30'),
      ranOn('2027-01-31', { occurrences: null, openedAt: new Date('2027-01-31T04:30:00.000Z') }),
    );
    w.invoices = [open(2)];
    w.now = new Date('2027-01-31T04:34:59.000Z');
    const s = new DuesReminderScheduler(schedulerDeps());
    expect(await s.runProperty(TENANT, property())).toEqual({ kind: 'already_run', localDate: '2027-01-31' });
    expect(w.occurrences).toHaveLength(0);
    expect(w.duesReads).toHaveLength(0);
    w.now = new Date('2027-01-31T04:35:00.000Z');
    expect(await s.runProperty(TENANT, property())).toMatchObject({
      kind: 'run',
      localDate: '2027-01-31',
      occurrences: 1,
    });
  });
});

describe('R42 / OQ-400 GET .../notification-rules: rule discovery', () => {
  it('R42: the effective rule of the property (the default until it has its own) and the default id; one page', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const before = await s.list(actor('ACCOUNTANT'), PROPERTY, { limit: 50 }, meta);
    expect(before.ok && before.value.defaultId).toBe(PLATFORM_RULE);
    expect(before.ok && before.value.items.map((r) => [r.id, r.scope])).toEqual([[PLATFORM_RULE, 'platform']]);
    expect(before.ok && before.value.nextCursor).toBeNull();
    const own = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    if (!own.ok) throw new Error('setup');
    const after = await s.list(actor('PROPERTY_MANAGER'), PROPERTY, { limit: 50 }, meta);
    expect(after.ok && after.value.items.map((r) => [r.id, r.scope])).toEqual([[own.value.id, 'property']]);
    expect(after.ok && after.value.defaultId).toBe(PLATFORM_RULE);
  });

  it('R42 / OQ-408: front desk and auditor are 403 (notification_rule:read); another property is 404 and logged; module disabled is 403', async () => {
    const s = new NotificationRuleService(ruleDeps());
    for (const role of ['FRONT_DESK', 'AUDITOR'] as const) {
      const r = await s.list(actor(role), PROPERTY, { limit: 50 }, meta);
      expect(r.ok ? null : [r.error.code, r.error.details], role).toEqual([
        'FORBIDDEN',
        [{ permission: 'notification_rule:read' }],
      ]);
    }
    const other = await s.list(actor('TENANT_ADMIN'), ID(40), { limit: 50 }, meta);
    expect(other.ok ? null : other.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
    w.moduleOn = false;
    const off = await s.list(actor('TENANT_ADMIN'), PROPERTY, { limit: 50 }, meta);
    expect(off.ok ? null : off.error.code).toBe('MODULE_DISABLED');
  });

  it('R42 / API-08: a cursor not from this list is 400 VALIDATION_FAILED naming cursor', async () => {
    const r = await new NotificationRuleService(ruleDeps()).list(
      actor('TENANT_ADMIN'),
      PROPERTY,
      { limit: 50, cursor: 'not-a-cursor' },
      meta,
    );
    expect(r.ok ? null : [r.error.code, r.error.details?.[0]]).toEqual([
      'VALIDATION_FAILED',
      expect.objectContaining({ field: 'cursor' }),
    ]);
  });
});

describe('R42 / OQ-400 POST .../notification-rules/{ruleId}/reset', () => {
  it('R42: resetting the property’s own rule removes it (soft delete, version checked, audited); the default applies again', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const own = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body(), meta);
    if (!own.ok) throw new Error('setup');
    const stale = await s.reset(actor('ACCOUNTANT'), PROPERTY, own.value.id, { version: 2 }, meta);
    expect(stale.ok ? null : stale.error.code).toBe('VERSION_CONFLICT');
    const out = await s.reset(actor('ACCOUNTANT'), PROPERTY, own.value.id, { version: 1 }, meta);
    expect(out.ok && out.value).toMatchObject({ id: PLATFORM_RULE, scope: 'platform' });
    expect(w.deletedRules.has(own.value.id)).toBe(true);
    expect(w.audit.at(-1)).toMatchObject({
      action: 'communications.notification-rule.reset',
      entityType: 'notification_rule',
      entityId: own.value.id,
      tenantId: TENANT,
      propertyId: PROPERTY,
      before: { offsetsDays: [-5, 0, 10], sendTime: '09:30' },
      after: { defaultId: PLATFORM_RULE },
    });
    const gone = await s.get(actor('TENANT_ADMIN'), PROPERTY, own.value.id, meta);
    expect(gone.ok ? null : gone.error.code).toBe('NOT_FOUND');
    const again = await s.reset(actor('TENANT_ADMIN'), PROPERTY, own.value.id, { version: 1 }, meta);
    expect(again.ok ? null : again.error.code).toBe('NOT_FOUND');
    // A new override may be stored again after the reset.
    const next = await s.put(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, body({ offsetsDays: [1] }), meta);
    expect(next.ok && next.value.scope).toBe('property');
  });

  it('R42: resetting the platform default is 409 INVALID_STATE (there is no override to remove); nothing is written', async () => {
    const r = await new NotificationRuleService(ruleDeps()).reset(
      actor('TENANT_ADMIN'),
      PROPERTY,
      PLATFORM_RULE,
      { version: 1 },
      meta,
    );
    expect(r.ok ? null : r.error.code).toBe('INVALID_STATE');
    expect(w.audit).toHaveLength(0);
  });

  it('R42 / OQ-408 / BR-ACC-01: front desk 403; another property’s rule 404 and logged; archived 422; module disabled 403', async () => {
    const s = new NotificationRuleService(ruleDeps());
    w.rules.push(platformRule({ id: ID(32), tenantId: TENANT, propertyId: OTHER_PROPERTY }));
    const fd = await s.reset(actor('FRONT_DESK'), PROPERTY, ID(32), { version: 1 }, meta);
    expect(fd.ok ? null : [fd.error.code, fd.error.details]).toEqual([
      'FORBIDDEN',
      [{ permission: 'notification_rule:update' }],
    ]);
    const other = await s.reset(actor('TENANT_ADMIN'), PROPERTY, ID(32), { version: 1 }, meta);
    expect(other.ok ? null : other.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
    w.moduleOn = false;
    const off = await s.reset(actor('TENANT_ADMIN'), PROPERTY, ID(32), { version: 1 }, meta);
    expect(off.ok ? null : off.error.code).toBe('MODULE_DISABLED');
    w.moduleOn = true;
    w.properties = w.properties.map((p) => (p.id === PROPERTY ? { ...p, status: 'archived' } : p));
    const archived = await s.reset(actor('TENANT_ADMIN'), PROPERTY, PLATFORM_RULE, { version: 1 }, meta);
    expect(archived.ok ? null : archived.error.code).toBe('PROPERTY_ARCHIVED');
  });
});

describe('R43 / OQ-408 the rule endpoints check notification_rule', () => {
  it('OQ-408: a read is checked against notification_rule:read and a write against notification_rule:update (named in a 403)', async () => {
    const s = new NotificationRuleService(ruleDeps());
    const g = await s.get(actor('FRONT_DESK'), PROPERTY, PLATFORM_RULE, meta);
    expect(g.ok ? null : g.error.details).toEqual([{ permission: 'notification_rule:read' }]);
    const p = await s.put(actor('AUDITOR'), PROPERTY, PLATFORM_RULE, body(), meta);
    expect(p.ok ? null : p.error.details).toEqual([{ permission: 'notification_rule:update' }]);
  });
});
