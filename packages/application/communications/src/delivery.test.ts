import type { OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import {
  DEFAULT_QUIET_HOURS_BYPASS,
  MAX_SEND_ATTEMPTS,
  noticeMergeValues,
  sendDeadline,
  type ChannelKind,
  type PreferenceEntry,
} from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CommunicationsEvents,
  DELIVERY_LOG_PERMISSION,
  DeliveryLogService,
  NoticeDeferred,
  isDeferredDelivery,
  resolveNotices,
  DispatchService,
  InAppCentreService,
  IntakeService,
  PLAN_LIMIT_NOTICE_CONSUMER,
  ANNOUNCEMENT_AUTO_CANCELLED_CONSUMER,
  UsageAlertCheck,
  previousUsageMonth,
  type CommunicationsDeliveryTx,
  type CommunicationsScope,
  type DeliveryDeps,
  type DeliveryReadDeps,
  type InAppItemRow,
  type MessageEventRow,
  type MessageRow,
  type NoticeRequestInput,
  type NotificationRecord,
  type SendAttemptResult,
  type StoredTemplate,
  type StoredWhatsAppMapping,
  CallbackProcessor,
  applyCallback,
  MESSAGE_FAILED_BUT_REPORTED_ALERT,
  EMAIL_COMPLAINT_METRIC,
  type StoredProviderCallback,
  type StoredNotificationRule,
  DuesReminderStatusUnavailable,
  QUIET_HOURS_TIMEZONE_INVALID,
  type QuietHoldRelease,
  type MovedHold,
  QUIET_HOURS_BYPASS_UNAVAILABLE,
  QUIET_HOURS_FLAG_UNAVAILABLE,
  QUIET_HOURS_PROPERTY_MISSING,
  QUIET_HOURS_ZONE_CONSUMER,
} from './index';

/**
 * I7 slice 3 (COM-01, COM-07, BR-COM-01, BR-COM-02, BR-COM-04, BR-COM-06, OQ-335, OQ-342, OQ-360, OQ-365, ADR-0018): intake,
 * dispatch, the in-app centre, the delivery log and the month-end usage check against in-memory ports. The fake store keeps every
 * row under its tenant (the RLS of the real store) and counts open transactions, so a provider call inside one is caught.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const OTHER_TENANT = ID(2);
const PROPERTY = ID(3);
const MEMBER = ID(9);
const USER = ID(5);
const STAFF_A = ID(6);
const STAFF_B = ID(7);
const INVOICE = ID(20);
const UNIT = ID(21);
const EVENT = ID(30);
const CLUB_INVOICE = ID(22);
const T0 = new Date('2026-12-11T04:30:00.000Z');
const meta: RequestMeta = { requestId: 'req-1', ip: null, userAgent: null };
const ALL_TYPES = [
  'invitation',
  'invoice_posted',
  'payment_received',
  'payment_failed',
  'dues_reminder',
  'booking_confirmed',
  'booking_reminder',
  'booking_cancelled',
  'booking_money',
  'approval_needed',
  'staff_operational',
  'announcement',
];

let seq = 5000;
const nextId = () => ID(++seq) as Uuid;
/** OQ-330: WhatsApp is off by default; a consent grant turns its preference on (domain `applyConsent`). */
const optInWhatsApp = () => {
  w.prefs.set(`member:${MEMBER}`, [{ type: 'invoice_posted', channel: 'whatsapp', enabled: true }]);
  w.prefs.set(`user:${STAFF_A}`, [{ type: 'invoice_posted', channel: 'whatsapp', enabled: true }]);
};

interface World {
  now: Date;
  openTx: number;
  inbox: Set<string>;
  notifications: (NotificationRecord & { tenantId: string })[];
  messages: (MessageRow & { tenantId: string })[];
  events: (MessageEventRow & { tenantId: string })[];
  inApp: (InAppItemRow & { tenantId: string; sourceEventId: string })[];
  outbox: OutboxEvent[];
  prefs: Map<string, PreferenceEntry[]>;
  consent: Set<string>;
  channelSettings: ChannelKind[] | null;
  usage: Map<string, number>;
  alerts: Map<string, { total: number }>;
  propertyStatus: string;
  plan: string[];
  limit: number | null;
  members: Map<string, { email: string | null; mobile: string | null; name: string; memberNo?: string | null }>;
  users: Map<string, { email: string | null; mobile: string | null }>;
  staffHolders: string[];
  backfills: string[];
  sendLog: { channel: string; to: string; ref: string; openTx: number }[];
  nextResult: SendAttemptResult[];
  monitor: { metric: string; attrs: Record<string, string> }[];
  alertsRaised: { name: string; attrs: Record<string, string> }[];
  mappings: StoredWhatsAppMapping[];
  staffConsent: Set<string>;
  /** R25 M4: the tenants whose R15 backfill marker is stored (intake reads only the marker). */
  backfillDone: Set<string>;
  /** R25 m1: the reads intake makes, to prove they are batched. */
  reads: string[];
  /** R25 M2: the wait deadline each provider call carried. */
  deadlines: (Date | undefined)[];
  /** R25 m4: the status moves the store refused because the row was no longer in the `from` state. */
  refusedMoves: string[];
  /** I7 slice 4 (ADR-0018): the stored provider callbacks (matched or not) and the unmatched re-matches asked for. */
  callbacks: (StoredProviderCallback & { tenantId: string | null })[];
  rematches: string[];
  /** I7 slice 6 fix (R43 / OQ-407): the dues reminder rules the property in scope sees (re-checked at send time). */
  reminderRules: StoredNotificationRule[];
}

let w: World;

/** The stored BRD default dues reminder rule (migration 0135): -3, 0, 3, 7 and 15 days, enabled. */
const DEFAULT_REMINDER_RULE: StoredNotificationRule = {
  id: ID(3000),
  tenantId: null,
  propertyId: null,
  kind: 'dues_reminder',
  offsetsDays: [-3, 0, 3, 7, 15],
  sendTimeMinutes: 600,
  channels: ['in_app', 'email', 'whatsapp'],
  enabled: true,
  version: 1,
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};

const template = (channel: 'email' | 'in_app'): StoredTemplate => ({
  id: channel === 'email' ? ID(40) : ID(41),
  tenantId: null,
  propertyId: null,
  templateKey: 'receivables.invoice.issued',
  channel,
  language: 'en',
  subject: 'Invoice {{invoice.number}} for {{term.unit}} {{unit.code}}',
  body: 'Dear {{recipient.name}}, invoice {{invoice.number}} of {{invoice.total}} is due on {{invoice.dueDate}}: {{invoice.link}}',
  whatsappTemplateId: null,
  version: 1,
  updatedAt: T0,
});

function txOf(tenantId: string): CommunicationsDeliveryTx {
  const mine = <T extends { tenantId: string }>(rows: T[]) => rows.filter((r) => r.tenantId === tenantId);
  const msg = (id: string) => mine(w.messages).find((m) => m.id === id) ?? null;
  const patch = (id: string, p: Partial<MessageRow>) => {
    const i = w.messages.findIndex((m) => m.id === id && m.tenantId === tenantId);
    if (i >= 0) w.messages[i] = { ...w.messages[i]!, ...p, version: w.messages[i]!.version + 1, updatedAt: w.now };
  };
  const ofRecipients = (rs: readonly { kind: string; id: string }[]) =>
    mine(w.inApp).filter((i) => rs.some((r) => r.kind === i.recipientKind && r.id === i.recipientId));
  return {
    reminderRules: { listVisible: async () => w.reminderRules },
    inbox: {
      seen: async (c, e) => w.inbox.has(`${tenantId}|${c}|${e}`),
      record: async (c, e) => void w.inbox.add(`${tenantId}|${c}|${e}`),
    },
    outbox: { append: async (e) => void w.outbox.push(e) },
    audit: { record: async () => undefined },
    preferences: {
      entriesOf: async (rs) => {
        w.reads.push('preferences.entriesOf');
        return new Map(rs.map((r) => [`${r.kind}:${r.id}`, w.prefs.get(`${r.kind}:${r.id}`) ?? []] as const));
      },
      get: async (r) => {
        w.reads.push('preferences.get');
        const entries = w.prefs.get(`${r.kind}:${r.id}`);
        return entries
          ? { entries, version: 1, updatedAt: T0, mirroredMemberVersion: null, directEditedAt: null }
          : null;
      },
      insert: async () => true,
      replace: async () => true,
    },
    consent: {
      append: async () => undefined,
      history: async () => [],
      consented: async (rs) => {
        w.reads.push('consent.consented');
        return new Set(rs.filter((r) => w.consent.has(`${r.kind}:${r.id}`)).map((r) => r.id));
      },
    },
    channelSettings: {
      get: async () =>
        w.channelSettings ? { id: ID(50), enabledChannels: w.channelSettings, version: 1, updatedAt: T0 } : null,
      insert: async () => null,
      update: async () => null,
    },
    usage: {
      increment: async (m, c, by) =>
        void w.usage.set(`${tenantId}|${m}|${c}`, (w.usage.get(`${tenantId}|${m}|${c}`) ?? 0) + by),
      counts: async (m) =>
        new Map(
          [...w.usage.entries()]
            .filter(([k]) => k.startsWith(`${tenantId}|${m}|`))
            .map(([k, v]) => [k.split('|')[2] as ChannelKind, v] as const),
        ),
      alert: async (m) => {
        const a = w.alerts.get(`${tenantId}|${m}`);
        return a ? { id: ID(60), usageMonth: m, limit: 0, totalAtAlert: a.total, alertedAt: T0 } : null;
      },
      insertAlert: async (marker) => {
        if (w.alerts.has(`${tenantId}|${marker.usageMonth}`)) return false;
        w.alerts.set(`${tenantId}|${marker.usageMonth}`, { total: marker.totalAtAlert });
        return true;
      },
    },
    notifications: {
      insert: async (row) => {
        if (
          mine(w.notifications).some(
            (n) => n.sourceEventId === row.sourceEventId && n.recipientKey === row.recipientKey,
          )
        )
          return false;
        w.notifications.push({ ...row, tenantId });
        return true;
      },
    },
    messages: {
      insert: async (row) => {
        if (
          mine(w.messages).some(
            (m) =>
              m.sourceEventId === row.sourceEventId &&
              m.recipientKind === row.recipientKind &&
              m.recipientId === row.recipientId &&
              m.channel === row.channel,
          )
        )
          return false;
        w.messages.push({
          ...row,
          tenantId,
          status: 'queued',
          attempts: 0,
          claimedUntil: null,
          providerMessageId: null,
          maskedDestination: null,
          failureCode: null,
          createdAt: w.now,
          updatedAt: w.now,
          version: 1,
        });
        return true;
      },
      get: async (id) => msg(id),
      lock: async (id) => msg(id),
      claim: async (id, now) => {
        const m = msg(id);
        if (!m || m.status !== 'queued') return null;
        if (m.notBefore && m.notBefore > now) return null;
        if (m.claimedUntil && m.claimedUntil >= now) return null;
        return m;
      },
      recordAttempt: async (id, attempts, claimedUntil) => patch(id, { attempts, claimedUntil }),
      // R25 m4 / A02: the store moves the row only from the stated status (`AND status = $from`); no row → false.
      setStatus: async (id, move, f) => {
        const { from, to } = typeof move === 'string' ? { from: null, to: move } : move;
        const m = msg(id);
        if (!m || (from !== null && m.status !== from)) {
          w.refusedMoves.push(`${from}->${to}`);
          return false;
        }
        patch(id, {
          status: to,
          claimedUntil: null,
          ...(f.providerMessageId !== undefined ? { providerMessageId: f.providerMessageId } : {}),
          ...(f.failureCode !== undefined ? { failureCode: f.failureCode } : {}),
          ...(f.maskedDestination !== undefined ? { maskedDestination: f.maskedDestination } : {}),
        });
        return true;
      },
      scheduleRetry: async (id, notBefore, failureCode) => patch(id, { notBefore, claimedUntil: null, failureCode }),
      claimableIds: async (now, before, limit) =>
        mine(w.messages)
          .filter(
            (m) =>
              m.status === 'queued' &&
              (!m.notBefore || m.notBefore <= now) &&
              (!m.claimedUntil || m.claimedUntil < now) &&
              (m.attempts > 0 || m.createdAt < before),
          )
          .slice(0, limit)
          .map((m) => ({ id: m.id, propertyId: m.propertyId })),
      page: async (filter, req) => {
        const rows = mine(w.messages)
          .filter((m) => (filter.status ? m.status === filter.status : true))
          .filter((m) => (filter.channel ? m.channel === filter.channel : true))
          .filter((m) => (filter.memberId ? m.recipientKind === 'member' && m.recipientId === filter.memberId : true));
        return { items: rows.slice(0, req.limit), nextCursor: null };
      },
      events: async (ids) => new Map(ids.map((id) => [id, mine(w.events).filter((e) => e.messageId === id)] as const)),
      appendEvent: async (e) => void w.events.push({ ...e, tenantId }),
    },
    // I7 slice 4 (ADR-0018): the callbacks of this tenant; an unmatched one (tenant null) is re-matched by provider message id.
    callbacks: {
      insert: async (row) => {
        if (w.callbacks.some((c) => c.provider === row.provider && c.eventKey === row.eventKey)) return false;
        w.callbacks.push({ ...row, tenantId, processedAt: null, outcome: null });
        return true;
      },
      get: async (id) => w.callbacks.find((c) => c.id === id && c.tenantId === tenantId) ?? null,
      lock: async (id) => w.callbacks.find((c) => c.id === id && c.tenantId === tenantId) ?? null,
      pendingOf: async (messageId) =>
        w.callbacks.filter((c) => c.tenantId === tenantId && c.messageId === messageId && c.processedAt === null),
      markProcessed: async (id, outcome, at) => {
        const c = w.callbacks.find((x) => x.id === id && x.tenantId === tenantId);
        if (c) Object.assign(c, { outcome, processedAt: at });
      },
      matchUnmatched: async (provider, providerMessageId, messageId) => {
        w.rematches.push(`${provider}:${providerMessageId}:${messageId}`);
        const m = msg(messageId);
        if (!m || m.providerMessageId !== providerMessageId) return [];
        const found = w.callbacks.filter(
          (c) => c.tenantId === null && c.provider === provider && c.providerMessageId === providerMessageId,
        );
        for (const c of found) Object.assign(c, { tenantId, messageId, propertyId: m.propertyId });
        return found.map((c) => c.id);
      },
    },
    inApp: {
      insert: async (row) => {
        if (
          mine(w.inApp).some(
            (i) =>
              i.sourceEventId === row.sourceEventId &&
              i.recipientKind === row.recipientKind &&
              i.recipientId === row.recipientId,
          )
        )
          return false;
        w.inApp.push({ ...row, tenantId, readAt: null, createdAt: w.now });
        return true;
      },
      page: async (rs, req) => ({ items: ofRecipients(rs).slice(0, req.limit), nextCursor: null }),
      unreadCount: async (rs) => ofRecipients(rs).filter((i) => !i.readAt).length,
      get: async (id, rs) => ofRecipients(rs).find((i) => i.id === id) ?? null,
      markRead: async (id, rs, at) => {
        const i = ofRecipients(rs).find((x) => x.id === id && !x.readAt);
        if (i) (i as { readAt: Date | null }).readAt = at;
        return Boolean(i);
      },
      markAllRead: async (rs, at) => {
        const open = ofRecipients(rs).filter((i) => !i.readAt);
        for (const i of open) (i as { readAt: Date | null }).readAt = at;
        return open.length;
      },
    },
    templates: {
      listVisible: async (f) =>
        [template('email'), template('in_app')].filter((t) => !f?.channel || t.channel === f.channel),
      get: async () => null,
      findOverride: async () => null,
      insertOverride: async () => true,
      update: async () => null,
      softDelete: async () => true,
    },
    revisionTexts: {
      currentOf: async (ts) => new Map(ts.map((t) => [t.id, ID(70)] as const)),
      getMany: async (ids) =>
        ids.includes(ID(70))
          ? [
              {
                id: ID(70),
                templateKey: 'receivables.invoice.issued',
                channel: 'in_app' as const,
                subject: template('in_app').subject,
                body: 'Invoice {{invoice.number}} of {{invoice.total}}',
              },
            ]
          : [],
    },
    whatsapp: {
      list: async () => w.mappings,
      getMany: async () => [],
      setStatus: async () => true,
    },
  };
}

const uow = {
  run: async <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> => {
    w.openTx += 1;
    try {
      return await fn(txOf(scope.tenantId!));
    } finally {
      w.openTx -= 1;
    }
  },
};

const sender = (channel: string) => ({
  send: async (m: { clientReference: string; to: string; deadline?: Date }) => {
    w.sendLog.push({ channel, to: m.to, ref: m.clientReference, openTx: w.openTx });
    w.deadlines.push(m.deadline);
    return w.nextResult.shift() ?? { ok: true as const, providerMessageId: `prov-${w.sendLog.length}` };
  },
});

function deps(): DeliveryDeps {
  return {
    uow,
    ids: { next: nextId },
    clock: { now: () => w.now },
    jitter: () => 0,
    properties: {
      facts: async (t, ids) =>
        t === TENANT && ids.includes(PROPERTY)
          ? [
              {
                id: PROPERTY,
                name: 'Green Meadows',
                status: w.propertyStatus,
                timezone: 'Asia/Kolkata',
                notificationTypes: ALL_TYPES,
                terminology: { unit: 'Flat' },
              },
            ]
          : [],
    },
    plans: { enabledChannels: async () => w.plan, monthlyNotificationLimit: async () => w.limit },
    members: {
      getMembers: async (t, _p, ids) =>
        t !== TENANT
          ? []
          : ids.flatMap((id) => {
              const m = w.members.get(id);
              return m
                ? [
                    {
                      id,
                      name: m.name,
                      email: m.email,
                      mobile: m.mobile,
                      status: 'active',
                      memberNo: m.memberNo ?? null,
                    },
                  ]
                : [];
            }),
    },
    userContacts: {
      contacts: async (t, ids) =>
        new Map(t === TENANT ? ids.flatMap((id) => (w.users.has(id) ? [[id, w.users.get(id)!] as const] : [])) : []),
    },
    staffNames: { displayNames: async (_t, ids) => new Map(ids.map((id) => [id, 'Staff Example'] as const)) },
    staff: { withPermission: async () => w.staffHolders },
    consent: {
      hasConsent: async (_t, u) => (w.reads.push('consent.hasConsent'), w.staffConsent.has(u)),
      consentedUsers: async (_t, us) => (
        w.reads.push('consent.consentedUsers'),
        new Set(us.filter((u) => w.staffConsent.has(u)))
      ),
    },
    display: {
      // Every id asked for that the fake knows (a flat's invoice and a club member account's invoice).
      invoices: async (_t, _p, ids) =>
        [
          {
            id: INVOICE,
            number: 'GM/2026-27/000042',
            totalMinor: '1250000',
            balanceMinor: '1250000',
            dueDate: '2026-12-15',
            unitId: UNIT,
            accountMemberId: null,
          },
          {
            id: CLUB_INVOICE,
            number: 'MC/2026-27/000003',
            totalMinor: '295000',
            balanceMinor: '295000',
            dueDate: '2026-12-15',
            unitId: null,
            accountMemberId: MEMBER,
          },
        ].filter((r) => ids.includes(r.id)),
      receipts: async () => [],
      payments: async () => [],
      bookings: async () => [],
      unitCodes: async (_t, _p, ids) => new Map(ids.includes(UNIT) ? [[UNIT, 'A-101'] as const] : []),
      tenantName: async () => 'Demo Estates',
    },
    email: sender('email'),
    whatsapp: sender('whatsapp'),
    // R25 M4: intake reads the marker only; when absent it schedules the backfill job and defers.
    backfill: {
      isDone: async (t) => w.backfillDone.has(t),
      schedule: async (t) => void w.backfills.push(t),
      run: async (t: string) => void w.backfills.push(t),
    } as DeliveryDeps['backfill'],
    monitor: {
      count: (metric, attrs) => void w.monitor.push({ metric, attrs: { ...attrs } }),
      alert: (name, attrs) => void w.alertsRaised.push({ name, attrs: { ...attrs } }),
    },
    webBaseUrl: 'https://app.propsquare.test',
    // R44 m3: the BR-COM-03 re-check is a required port (a dues reminder's invoice is posted unless a test says otherwise).
    invoiceStatus: {
      forInvoices: async (_t, _p, ids) => ids.map((invoiceId) => ({ invoiceId, state: 'posted' })),
    },
  };
}

const invoiceRequest = (over: Partial<NoticeRequestInput['request']> = {}, eventId = EVENT): NoticeRequestInput => ({
  eventId,
  eventType: 'receivables.notification.requested.v1',
  tenantId: TENANT,
  propertyId: PROPERTY,
  request: {
    templateKey: 'receivables.invoice.issued',
    idempotencyKey: EVENT,
    recipient: { kind: 'member', memberId: MEMBER },
    channel: null,
    unitId: null,
    data: { invoiceId: INVOICE, dueDate: '2026-12-15', totalMinor: '1250000' },
    ...over,
  },
});

beforeEach(() => {
  w = {
    now: T0,
    openTx: 0,
    inbox: new Set(),
    notifications: [],
    messages: [],
    events: [],
    inApp: [],
    outbox: [],
    prefs: new Map(),
    consent: new Set(),
    channelSettings: null,
    usage: new Map(),
    alerts: new Map(),
    propertyStatus: 'active',
    plan: ['in_app', 'email', 'whatsapp'],
    limit: null,
    members: new Map([[MEMBER, { email: 'resident@example.test', mobile: '+919999900001', name: 'Asha Example' }]]),
    users: new Map([
      [STAFF_A, { email: 'staff-a@example.test', mobile: null }],
      [STAFF_B, { email: 'staff-b@example.test', mobile: null }],
    ]),
    staffHolders: [],
    backfills: [],
    sendLog: [],
    nextResult: [],
    monitor: [],
    alertsRaised: [],
    mappings: [],
    staffConsent: new Set(),
    backfillDone: new Set([TENANT]),
    reads: [],
    deadlines: [],
    refusedMoves: [],
    callbacks: [],
    rematches: [],
    reminderRules: [DEFAULT_REMINDER_RULE],
  };
});

describe('ADR-0018 intake (BR-COM-01, BR-COM-02)', () => {
  it('BR-COM-01: a member request with no channel decides every channel of the key: in-app and email allowed, WhatsApp off at the property; one queued email message with its queued event, one in-app item', async () => {
    const out = await new IntakeService(deps()).handle(invoiceRequest());
    expect(out).toEqual({ duplicate: false, notifications: 1, messages: 1, inApp: 1 });
    const [n] = w.notifications;
    expect(n).toMatchObject({
      recipientKey: `member:${MEMBER}`,
      notificationType: 'invoice_posted',
      sourceEventId: EVENT,
    });
    expect(n?.decisions).toEqual([
      { channel: 'in_app', outcome: 'allowed', reason: null, heldUntil: null },
      { channel: 'email', outcome: 'allowed', reason: null, heldUntil: null },
      { channel: 'whatsapp', outcome: 'skipped', reason: 'channel_disabled_property', heldUntil: null },
    ]);
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]).toMatchObject({ channel: 'email', status: 'queued', attempts: 0, recipientId: MEMBER });
    expect(w.events.map((e) => [e.fromStatus, e.toStatus])).toEqual([[null, 'queued']]);
    expect(w.outbox).toEqual([
      expect.objectContaining({
        type: CommunicationsEvents.MessageQueued,
        tenantId: TENANT,
        propertyId: PROPERTY,
        aggregateId: w.messages[0]!.id,
        payload: { messageId: w.messages[0]!.id, channel: 'email', notBefore: null },
      }),
    ]);
    expect(w.inApp).toHaveLength(1);
    expect(w.inApp[0]).toMatchObject({ recipientKind: 'member', recipientId: MEMBER, templateRevisionId: ID(70) });
  });

  it('BR-COM-02: a redelivered request is a duplicate (inbox); a second event with the same source key inserts nothing new', async () => {
    const intake = new IntakeService(deps());
    await intake.handle(invoiceRequest());
    expect(await intake.handle(invoiceRequest())).toEqual({ duplicate: true, notifications: 0, messages: 0, inApp: 0 });
    expect(await intake.handle(invoiceRequest({}, ID(31)))).toEqual({
      duplicate: false,
      notifications: 0,
      messages: 0,
      inApp: 0,
    });
    expect([w.notifications.length, w.messages.length, w.inApp.length, w.outbox.length]).toEqual([1, 1, 1, 1]);
  });

  it('ADR-0018 (architect M4): a non-null channel restricts the request to it; the policy still applies', async () => {
    await new IntakeService(deps()).handle(invoiceRequest({ channel: 'in_app' }));
    expect(w.messages).toHaveLength(0);
    expect(w.inApp).toHaveLength(1);
    expect(w.notifications[0]?.decisions.map((d) => d.channel)).toEqual(['in_app']);
  });

  it('BR-COM-01: WhatsApp is sent when the property enables it, the plan has it, the member consented and has a number', async () => {
    w.channelSettings = ['in_app', 'email', 'whatsapp'];
    optInWhatsApp();
    w.consent.add(`member:${MEMBER}`);
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.messages.map((m) => m.channel).sort()).toEqual(['email', 'whatsapp']);
  });

  it('BR-COM-01: without consent WhatsApp is skipped no_consent; without an email address email is skipped no_contact', async () => {
    w.channelSettings = ['in_app', 'email', 'whatsapp'];
    optInWhatsApp();
    w.members.set(MEMBER, { email: null, mobile: '+919999900001', name: 'Asha Example' });
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(
      w.notifications[0]?.decisions.filter((d) => d.outcome === 'skipped').map((d) => [d.channel, d.reason]),
    ).toEqual([
      ['email', 'no_contact'],
      ['whatsapp', 'no_consent'],
    ]);
    expect(w.messages).toHaveLength(0);
  });

  it('BR-COM-01: a channel outside the plan is skipped channel_not_in_plan (the producer no longer filters, ADR-0018)', async () => {
    w.plan = ['in_app'];
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.notifications[0]?.decisions.find((d) => d.channel === 'email')).toMatchObject({
      outcome: 'skipped',
      reason: 'channel_not_in_plan',
    });
    expect(w.inApp).toHaveLength(1);
  });

  it('COM-06: an opted-out email is skipped opted_out; the financial in-app item still arrives', async () => {
    w.prefs.set(`member:${MEMBER}`, [{ type: 'invoice_posted', channel: 'email', enabled: false }]);
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.messages).toHaveLength(0);
    expect(w.inApp).toHaveLength(1);
  });

  it('ADR-0018 (architect m10, m11): an unknown key, recipient kind, channel or permission is a recorded skip, never a throw', async () => {
    const intake = new IntakeService(deps());
    await intake.handle(invoiceRequest({ templateKey: 'receivables.unknown.notice', idempotencyKey: ID(81) }, ID(81)));
    await intake.handle(
      invoiceRequest({ recipient: { kind: 'robot', robotId: MEMBER }, idempotencyKey: ID(82) }, ID(82)),
    );
    await intake.handle(invoiceRequest({ channel: 'sms', idempotencyKey: ID(83) }, ID(83)));
    await intake.handle(
      invoiceRequest({ recipient: { kind: 'staff', permission: 'rocket:launch' }, idempotencyKey: ID(84) }, ID(84)),
    );
    await intake.handle(invoiceRequest({ templateKey: 'identity.otp', idempotencyKey: ID(85) }, ID(85)));
    expect(w.notifications.map((n) => [n.recipientKey, n.decisions[0]?.reason])).toEqual([
      [`member:${MEMBER}`, 'unknown_template'],
      ['unknown', 'unsupported_recipient'],
      [`member:${MEMBER}`, 'unsupported_channel'],
      ['unknown', 'unsupported_recipient'],
      [`member:${MEMBER}`, 'secret_template'],
    ]);
    expect([w.messages.length, w.inApp.length]).toEqual([0, 0]);
    expect(w.inbox.size).toBe(5);
  });

  it('OQ-332 / m11: a staff audience naming no shared-kernel permission is unknown_permission', async () => {
    await new IntakeService(deps()).handle(
      invoiceRequest({ recipient: { kind: 'staff', permission: 'payment.reversal:launch' } }),
    );
    expect(w.notifications[0]?.decisions[0]?.reason).toBe('unsupported_recipient');
    await new IntakeService(deps()).handle(
      invoiceRequest({ recipient: { kind: 'staff', permission: 'notreal:read' }, idempotencyKey: ID(86) }, ID(86)),
    );
    expect(w.notifications[1]).toMatchObject({ recipientKey: 'staff:notreal:read' });
    expect(w.notifications[1]?.decisions[0]?.reason).toBe('unknown_permission');
  });

  it('OQ-332: a staff audience expands to one notification per holder; nobody holding it is no_recipients', async () => {
    w.staffHolders = [STAFF_A, STAFF_B];
    await new IntakeService(deps()).handle(
      invoiceRequest({
        templateKey: 'staff.booking.approval_needed',
        recipient: { kind: 'staff', permission: 'booking:update' },
        data: {},
      }),
    );
    expect(w.notifications.map((n) => n.recipientKey)).toEqual([`user:${STAFF_A}`, `user:${STAFF_B}`]);
    expect(w.messages.map((m) => m.recipientId)).toEqual([STAFF_A, STAFF_B]);
    w.staffHolders = [];
    await new IntakeService(deps()).handle(
      invoiceRequest(
        {
          templateKey: 'staff.booking.approval_needed',
          recipient: { kind: 'staff', permission: 'booking:update' },
          idempotencyKey: ID(87),
          data: {},
        },
        ID(87),
      ),
    );
    expect(w.notifications.at(-1)).toMatchObject({ recipientKey: 'staff:booking:update' });
    expect(w.notifications.at(-1)?.decisions[0]?.reason).toBe('no_recipients');
  });

  it('ORG-07: an archived property sends nothing new (property_archived)', async () => {
    w.propertyStatus = 'archived';
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.notifications[0]?.decisions).toEqual([
      { channel: '*', outcome: 'skipped', reason: 'property_archived', heldUntil: null },
    ]);
    expect([w.messages.length, w.inApp.length]).toEqual([0, 0]);
  });

  // A15 (R25 M4, owner ruling 2026-12-12): intake no longer runs the backfill inline; it reads the R15 marker only, and without
  // it schedules the backfill job and defers (see the M4 describe below). A staff-only notice still needs no marker.
  it('R15 / OQ-360 / R25 M4: a member notice of a backfilled tenant decides at once and schedules nothing; a staff-only notice needs no marker', async () => {
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.backfills).toEqual([]);
    expect(w.notifications).toHaveLength(1);
    w.backfillDone.clear();
    w.staffHolders = [STAFF_A];
    await new IntakeService(deps()).handle(
      invoiceRequest({ recipient: { kind: 'user', userId: STAFF_A }, idempotencyKey: ID(88) }, ID(88)),
    );
    expect(w.backfills).toEqual([]);
    expect(w.notifications).toHaveLength(2);
  });

  it('Item 9 (R14 m4): a staff user is a WhatsApp recipient when hasConsent(tenant, user, property) answers yes', async () => {
    w.channelSettings = ['in_app', 'email', 'whatsapp'];
    optInWhatsApp();
    w.users.set(STAFF_A, { email: null, mobile: '+919999900002' });
    w.staffConsent.add(STAFF_A);
    await new IntakeService(deps()).handle(invoiceRequest({ recipient: { kind: 'user', userId: STAFF_A } }));
    expect(w.messages.map((m) => m.channel)).toEqual(['whatsapp']);
  });

  it('BR-COM-06: the plan-limit alert becomes the plan_limit_reached notice to the tenant admins, tenant-wide, once', async () => {
    w.staffHolders = [STAFF_A];
    const intake = new IntakeService(deps());
    const input = {
      eventId: ID(90),
      tenantId: TENANT,
      payload: { usageMonth: '2026-12', limitCount: 100, totalCount: 100 },
    };
    expect(await intake.planLimitReached(input)).toMatchObject({ notifications: 1, messages: 1, inApp: 1 });
    expect(await intake.planLimitReached(input)).toMatchObject({ duplicate: true });
    expect(w.notifications[0]).toMatchObject({
      templateKey: 'communications.plan_limit_reached',
      propertyId: null,
      recipientKey: `user:${STAFF_A}`,
      data: { usageMonth: '2026-12', limitCount: 100, totalCount: 100 },
    });
    expect(w.inbox.has(`${TENANT}|${PLAN_LIMIT_NOTICE_CONSUMER}|${ID(90)}`)).toBe(true);
  });
  it('R47 / OQ-434: a system cancel of a scheduled announcement becomes the auto_cancelled notice to its author, in-app only, once', async () => {
    w.channelSettings = ['in_app', 'email', 'whatsapp'];
    w.users.set(STAFF_A, { email: 'staff-a@example.test', mobile: '+919999900002' });
    const intake = new IntakeService(deps());
    const input = {
      eventId: ID(91),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: { announcementId: ID(92), cancelReason: 'audience_empty' as const, authorUserId: STAFF_A },
    };
    expect(await intake.announcementAutoCancelled(input)).toMatchObject({ notifications: 1, messages: 0, inApp: 1 });
    expect(await intake.announcementAutoCancelled(input)).toMatchObject({ duplicate: true });
    expect(w.notifications[0]).toMatchObject({
      templateKey: 'communications.announcement.auto_cancelled',
      propertyId: PROPERTY,
      recipientKey: `user:${STAFF_A}`,
      data: { announcementId: ID(92), cancelReason: 'audience_empty' },
    });
    expect(w.messages).toEqual([]);
    expect(w.inbox.has(`${TENANT}|${ANNOUNCEMENT_AUTO_CANCELLED_CONSUMER}|${ID(91)}`)).toBe(true);
  });

  it("R47: with no author, the property's announcement editors (announcement:update) are told", async () => {
    w.staffHolders = [STAFF_B];
    await new IntakeService(deps()).announcementAutoCancelled({
      eventId: ID(93),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: { announcementId: ID(92), cancelReason: 'too_late', authorUserId: null },
    });
    expect(w.notifications.map((n) => n.recipientKey)).toEqual([`user:${STAFF_B}`]);
  });
});

async function queued(): Promise<MessageRow> {
  await new IntakeService(deps()).handle(invoiceRequest());
  return w.messages[0]!;
}

describe('ADR-0018 dispatch (BR-COM-02, BR-COM-04, BR-COM-06)', () => {
  it('COM-01: the queued email is rendered and sent once with our message id as the client reference, then recorded sent with the masked destination', async () => {
    const m = await queued();
    const out = await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(out).toEqual({ status: 'sent', providerMessageId: 'prov-1' });
    expect(w.sendLog).toEqual([{ channel: 'email', to: 'resident@example.test', ref: m.id, openTx: 0 }]);
    expect(w.messages[0]).toMatchObject({
      status: 'sent',
      attempts: 1,
      providerMessageId: 'prov-1',
      maskedDestination: 'r•••@e•••.test',
      claimedUntil: null,
    });
    expect(w.events.map((e) => e.toStatus)).toEqual(['queued', 'sent']);
  });

  it('ADR-0018 (architect M5): no provider call runs inside a transaction', async () => {
    const m = await queued();
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.sendLog.every((s) => s.openTx === 0)).toBe(true);
  });

  it('BR-COM-02: a second dispatch of a sent message sends nothing (skipped)', async () => {
    const m = await queued();
    const d = new DispatchService(deps());
    await d.dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(await d.dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id })).toEqual({
      status: 'skipped',
    });
    expect(w.sendLog).toHaveLength(1);
  });

  it('ADR-0018: a message under a live lease is not claimable by a second dispatcher; after the lease expires it is', async () => {
    const m = await queued();
    w.messages[0] = { ...w.messages[0]!, claimedUntil: new Date(T0.getTime() + 60_000), attempts: 1 };
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toEqual({
      status: 'skipped',
    });
    w.now = new Date(T0.getTime() + 60_001);
    expect(
      (await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id })).status,
    ).toBe('sent');
    expect(w.messages[0]?.attempts).toBe(2);
  });

  it('BR-COM-04: transient failures are retried after the backoff; the 4th failure fails the message (3 retries)', async () => {
    const m = await queued();
    const d = new DispatchService(deps());
    for (let attempt = 1; attempt < MAX_SEND_ATTEMPTS; attempt++) {
      w.nextResult.push({ ok: false, failure: 'transient', code: 'http_503' });
      const out = await d.dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
      expect(out.status).toBe('retry');
      expect(w.messages[0]).toMatchObject({
        status: 'queued',
        attempts: attempt,
        failureCode: 'http_503',
        claimedUntil: null,
      });
      // Not claimable before its hold has passed.
      expect(await d.dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id })).toEqual({
        status: 'skipped',
      });
      w.now = w.messages[0]!.notBefore!;
    }
    w.nextResult.push({ ok: false, failure: 'transient', code: 'http_503' });
    expect(await d.dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id })).toEqual({
      status: 'failed',
      code: 'http_503',
    });
    expect(w.messages[0]).toMatchObject({ status: 'failed', attempts: 4 });
    expect(w.sendLog).toHaveLength(4);
    expect(w.events.map((e) => e.toStatus)).toEqual(['queued', 'failed']);
  });

  it('BR-COM-04: a permanent failure fails at once with its reason code', async () => {
    const m = await queued();
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toEqual({
      status: 'failed',
      code: 'invalid_address',
    });
    expect(w.messages[0]).toMatchObject({ status: 'failed', attempts: 1, failureCode: 'invalid_address' });
  });

  it('BR-COM-04: an adapter that throws is a transient failure (retried), never a lost message', async () => {
    const m = await queued();
    const d = deps();
    const throwing = { ...d, email: { send: async () => Promise.reject(new Error('socket hang up')) } };
    expect(
      (await new DispatchService(throwing).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }))
        .status,
    ).toBe('retry');
  });

  it('OQ-335: a recipient who opted out meanwhile is cancelled opted_out; an archived property cancels property_archived', async () => {
    const m = await queued();
    w.prefs.set(`member:${MEMBER}`, [{ type: 'invoice_posted', channel: 'email', enabled: false }]);
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toEqual({
      status: 'cancelled',
      reason: 'opted_out',
    });
    expect(w.messages[0]).toMatchObject({ status: 'cancelled', failureCode: 'opted_out' });
    expect(w.sendLog).toHaveLength(0);
  });

  it('ORG-07: a property archived after intake cancels the queued message', async () => {
    const m = await queued();
    w.propertyStatus = 'archived';
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toEqual({
      status: 'cancelled',
      reason: 'property_archived',
    });
  });

  it('COM-01: a contact removed since intake fails the message no_contact (permanent), nothing is sent', async () => {
    const m = await queued();
    w.members.set(MEMBER, { email: null, mobile: null, name: 'Asha Example' });
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toEqual({
      status: 'failed',
      code: 'no_contact',
    });
    expect(w.sendLog).toHaveLength(0);
  });

  it('OQ-334: a WhatsApp message without an approved mapping fails template_not_approved and is alerted', async () => {
    w.channelSettings = ['in_app', 'email', 'whatsapp'];
    optInWhatsApp();
    w.consent.add(`member:${MEMBER}`);
    w.mappings = [
      {
        id: ID(95),
        tenantId: null,
        provider: 'touchbaze',
        templateKey: 'receivables.invoice.issued',
        providerTemplateName: 'ps_invoice_v1',
        language: 'en',
        variables: ['recipient.name', 'invoice.number'],
        bodyPreview: 'Hello {{1}}, invoice {{2}}.',
        approvalStatus: 'paused',
        statusSyncedAt: null,
        updatedAt: T0,
        version: 1,
      },
    ];
    await new IntakeService(deps()).handle(invoiceRequest());
    const wa = w.messages.find((m) => m.channel === 'whatsapp')!;
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: wa.id }),
    ).toEqual({
      status: 'failed',
      code: 'template_not_approved',
    });
    expect(w.alertsRaised.map((a) => a.name)).toContain('whatsapp_template_not_approved');
    w.mappings = [{ ...w.mappings[0]!, approvalStatus: 'approved' }];
    await new IntakeService(deps()).handle(invoiceRequest({ idempotencyKey: ID(96) }, ID(96)));
    const wa2 = w.messages.filter((m) => m.channel === 'whatsapp')[1]!;
    expect(
      (await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: wa2.id }))
        .status,
    ).toBe('sent');
    expect(w.sendLog.at(-1)).toMatchObject({ channel: 'whatsapp', to: '+919999900001', ref: wa2.id });
  });

  it('BR-COM-06 / R17 (ADR-0018 addendum A): the accepted send is metered once, in the sent transaction; at the limit the alert fires once, after commit', async () => {
    w.limit = 1;
    const m = await queued();
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.usage.get(`${TENANT}|2026-12|email`)).toBe(1);
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.PlanLimitReached)).toHaveLength(1);
    expect(w.alertsRaised.filter((a) => a.name === 'notification_plan_limit_reached')).toHaveLength(1);
    // A retried job finding the message sent neither transitions nor meters it again.
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.usage.get(`${TENANT}|2026-12|email`)).toBe(1);
  });

  it('BR-COM-06: a failed message is not metered', async () => {
    const m = await queued();
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.usage.size).toBe(0);
  });

  it('ADR-0018: the sweep dispatches due retries and stranded messages, never a fresh one the queued event will reach', async () => {
    const m = await queued();
    const d = new DispatchService(deps());
    expect(await d.sweep(TENANT)).toEqual({ dispatched: 0 });
    w.now = new Date(T0.getTime() + 3 * 60_000);
    expect(await d.sweep(TENANT)).toEqual({ dispatched: 1 });
    expect(w.messages.find((x) => x.id === m.id)?.status).toBe('sent');
  });

  it('NFR-08: another tenant cannot dispatch, sweep or see this tenant’s message', async () => {
    const m = await queued();
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: OTHER_TENANT, propertyId: null, messageId: m.id }),
    ).toEqual({
      status: 'skipped',
    });
    expect(await new DispatchService(deps()).sweep(OTHER_TENANT)).toEqual({ dispatched: 0 });
    expect(w.sendLog).toHaveLength(0);
  });
});

const actor = (role: TenantRole, over: Partial<Actor> = {}): Actor => ({
  userId: USER,
  sessionId: ID(8),
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY } as Grant],
  ...over,
});

function readDeps(): DeliveryReadDeps & { denied: string[] } {
  const denied: string[] = [];
  const d = deps();
  return {
    uow,
    denials: { recordDenied: async (x) => void denied.push(x.target.entityType) },
    clock: d.clock,
    modules: { isEnabled: async () => true },
    properties: d.properties,
    members: { ...d.members, memberIdForUser: async (i) => (i.userId === USER ? MEMBER : null) },
    staffNames: d.staffNames,
    display: d.display,
    webBaseUrl: d.webBaseUrl,
    denied,
  };
}

describe('COM-01 in-app centre (own items only)', () => {
  it('COM-01: the resident lists their item rendered on read from its revision and the facts read now; unread count; read; read-all', async () => {
    await queued();
    const svc = new InAppCentreService(readDeps());
    const page = await svc.list(actor('CONSUMER'), { limit: 20 }, meta);
    expect(page.ok && page.value.items).toEqual([
      expect.objectContaining({
        templateKey: 'receivables.invoice.issued',
        notificationType: 'invoice_posted',
        title: 'Invoice GM/2026-27/000042 for Flat A-101',
        body: 'Invoice GM/2026-27/000042 of ₹12,500.00',
        readAt: null,
      }),
    ]);
    expect(await svc.unreadCount(actor('CONSUMER'), meta)).toEqual({ ok: true, value: { count: 1 } });
    const id = w.inApp[0]!.id;
    w.now = new Date(T0.getTime() + 1000);
    const read = await svc.markRead(actor('CONSUMER'), id, meta);
    expect(read.ok && read.value.readAt).toBe(new Date(T0.getTime() + 1000).toISOString());
    w.now = new Date(T0.getTime() + 2000);
    const again = await svc.markRead(actor('CONSUMER'), id, meta);
    expect(again.ok && again.value.readAt).toBe(new Date(T0.getTime() + 1000).toISOString());
    expect(await svc.unreadCount(actor('CONSUMER'), meta)).toEqual({ ok: true, value: { count: 0 } });
    expect(await svc.markAllRead(actor('CONSUMER'), meta)).toEqual({ ok: true, value: { updated: 0 } });
  });

  it('BR-ACC-01: another person’s item is 404 with a denial recorded; another tenant sees nothing', async () => {
    await queued();
    const d = readDeps();
    const svc = new InAppCentreService(d);
    const stranger = actor('CONSUMER', { userId: ID(99) });
    const r = await svc.markRead(stranger, w.inApp[0]!.id, meta);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(d.denied).toEqual(['in_app_item']);
    const other = await svc.list(actor('CONSUMER', { activeTenantId: OTHER_TENANT }), { limit: 20 }, meta);
    expect(other.ok && other.value.items).toEqual([]);
  });

  it('IAM-06: no tenant context is NOT_FOUND', async () => {
    const r = await new InAppCentreService(readDeps()).list(
      actor('CONSUMER', { activeTenantId: null }),
      { limit: 5 },
      meta,
    );
    expect(r.ok).toBe(false);
  });
});

describe('COM-07 delivery log (staff, masked destinations, status history)', () => {
  it('COM-07: the accountant lists the property’s messages and reads one with its status history; destinations are masked', async () => {
    const m = await queued();
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    const svc = new DeliveryLogService(readDeps());
    const list = await svc.list(actor('ACCOUNTANT'), PROPERTY, { limit: 20, filter: { status: 'sent' } }, meta);
    expect(list.ok && list.value.items.map((x) => [x.id, x.status, x.maskedDestination])).toEqual([
      [m.id, 'sent', 'r•••@e•••.test'],
    ]);
    const one = await svc.get(actor('AUDITOR'), PROPERTY, m.id, meta);
    expect(one.ok && one.value.events?.map((e) => e.toStatus)).toEqual(['queued', 'sent']);
    expect(JSON.stringify(one)).not.toContain('resident@example.test');
  });

  it('BR-ACC-01: a consumer is refused; a message of another property or tenant is 404 with a denial', async () => {
    const m = await queued();
    const d = readDeps();
    const svc = new DeliveryLogService(d);
    const consumer = await svc.list(actor('CONSUMER'), PROPERTY, { limit: 20, filter: {} }, meta);
    expect(consumer.ok).toBe(false);
    const other = await svc.get(
      actor('ACCOUNTANT', {
        activeTenantId: OTHER_TENANT,
        grants: [{ role: 'ACCOUNTANT', tenantId: OTHER_TENANT, propertyId: PROPERTY } as Grant],
      }),
      PROPERTY,
      m.id,
      meta,
    );
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe('NOT_FOUND');
  });
});

describe('R20 / OQ-365 month-end usage check', () => {
  it('OQ-365: a month at or above the limit with no alert raises it once (marker, event, ops alert); a rerun does nothing', async () => {
    w.limit = 10;
    w.usage.set(`${TENANT}|2026-12|email`, 10);
    const settings = deps() as unknown as ConstructorParameters<typeof UsageAlertCheck>[0];
    const check = new UsageAlertCheck({
      ...settings,
      uow,
      plans: { enabledChannels: async () => [], monthlyNotificationLimit: async () => w.limit },
    });
    expect(await check.run(TENANT)).toEqual({ alerted: ['2026-12'] });
    expect(await check.run(TENANT)).toEqual({ alerted: [] });
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.PlanLimitReached)).toHaveLength(1);
    expect(w.alertsRaised.filter((a) => a.name === 'notification_plan_limit_reached')).toHaveLength(1);
  });

  it('OQ-365: at month start it covers the previous month; below the limit or without a limit nothing is raised', async () => {
    w.now = new Date('2026-12-31T19:00:00.000Z'); // 2027-01-01 00:30 IST
    w.limit = 10;
    w.usage.set(`${TENANT}|2026-12|whatsapp`, 12);
    w.usage.set(`${TENANT}|2027-01|email`, 1);
    const check = new UsageAlertCheck({
      uow,
      ids: { next: nextId },
      clock: { now: () => w.now },
      plans: { enabledChannels: async () => [], monthlyNotificationLimit: async () => w.limit },
      monitor: deps().monitor,
    });
    expect(await check.run(TENANT)).toEqual({ alerted: ['2026-12'] });
    w.limit = null;
    expect(await check.run(TENANT)).toEqual({ alerted: [] });
  });

  it('OQ-365: previousUsageMonth crosses the year', () => {
    expect(previousUsageMonth('2027-01')).toBe('2026-12');
    expect(previousUsageMonth('2026-10')).toBe('2026-09');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 3 contract-tester additions (append to packages/application/communications/src/delivery.test.ts). They reuse the
// file's world `w`, `deps()`, `uow`, `queued()` and `invoiceRequest()`.
// ---------------------------------------------------------------------------------------------------------------------------

/** A sender that lets the test act while the provider call is in flight (no transaction is open then). */
const inFlight = (during: () => void) => ({
  send: async (m: { clientReference: string; to: string }) => {
    w.sendLog.push({ channel: 'email', to: m.to, ref: m.clientReference, openTx: w.openTx });
    during();
    return { ok: true as const, providerMessageId: `prov-${w.sendLog.length}` };
  },
});

describe('ADR-0018 dispatch transaction 2 (contract-tester additions)', () => {
  it('BR-COM-02 / ADR-0018: a dispatcher whose lease expired and was taken over records nothing (superseded), nothing is metered', async () => {
    const m = await queued();
    // Another dispatcher claims the message once our lease has expired: attempts move on, a fresh lease is held.
    const takeOver = () => {
      const i = w.messages.findIndex((x) => x.id === m.id);
      w.messages[i] = {
        ...w.messages[i]!,
        attempts: w.messages[i]!.attempts + 1,
        claimedUntil: new Date(T0.getTime() + 120_000),
      };
    };
    const out = await new DispatchService({ ...deps(), email: inFlight(takeOver) }).dispatch({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: m.id,
    });
    expect(out).toEqual({ status: 'superseded' });
    expect(w.messages[0]).toMatchObject({ status: 'queued', attempts: 2, providerMessageId: null });
    expect(w.events.map((e) => e.toStatus)).toEqual(['queued']);
    expect(w.usage.size).toBe(0);
  });

  it('OQ-335 / CLAUDE.md section 12: a message cancelled meanwhile stays cancelled; our late answer never turns it into sent', async () => {
    const m = await queued();
    // A second dispatcher (lease expired) found the recipient opted out and cancelled it without a new attempt.
    const cancel = () => {
      const i = w.messages.findIndex((x) => x.id === m.id);
      w.messages[i] = { ...w.messages[i]!, status: 'cancelled', claimedUntil: null, failureCode: 'opted_out' };
    };
    const out = await new DispatchService({ ...deps(), email: inFlight(cancel) }).dispatch({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: m.id,
    });
    expect(out).toEqual({ status: 'superseded' });
    expect(w.messages[0]).toMatchObject({ status: 'cancelled', failureCode: 'opted_out' });
    expect(w.events.map((e) => e.toStatus)).not.toContain('sent');
    expect(w.usage.size).toBe(0);
  });

  it('BR-COM-06 / R17 (ADR-0018 addendum A): metering is the last work of the queued -> sent transaction; the ops alert is raised with no transaction open', async () => {
    w.limit = 1;
    const m = await queued();
    const calls: string[] = [];
    const recordingUow = {
      run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> =>
        uow.run(scope, (tx) => {
          calls.push('BEGIN');
          const wrapped = Object.fromEntries(
            Object.entries(tx).map(([repo, impl]) => [
              repo,
              Object.fromEntries(
                Object.entries(impl as Record<string, unknown>).map(([name, f]) => [
                  name,
                  typeof f === 'function'
                    ? (...args: unknown[]) => {
                        calls.push(`${repo}.${name}`);
                        return (f as (...a: unknown[]) => unknown)(...args);
                      }
                    : f,
                ]),
              ),
            ]),
          ) as unknown as CommunicationsDeliveryTx;
          return fn(wrapped);
        }),
    };
    const alertOpenTx: number[] = [];
    const d = deps();
    await new DispatchService({
      ...d,
      uow: recordingUow,
      monitor: { count: () => undefined, alert: () => void alertOpenTx.push(w.openTx) },
    }).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    const sentTx = calls.slice(calls.lastIndexOf('BEGIN'));
    const firstMetering = sentTx.findIndex((c) => c.startsWith('usage.'));
    expect(firstMetering).toBeGreaterThan(0);
    // Nothing but the metering (counter, total, marker and its event) follows the first metering statement.
    expect(sentTx.slice(firstMetering).every((c) => c.startsWith('usage.') || c === 'outbox.append')).toBe(true);
    expect(sentTx.slice(0, firstMetering)).toEqual(
      expect.arrayContaining(['messages.lock', 'messages.setStatus', 'messages.appendEvent']),
    );
    expect(alertOpenTx).toEqual([0]);
  });
});

describe('R15 / OQ-360 backfill before the decision (contract-tester additions, adapted to R25 M4)', () => {
  it('R15 / OQ-360 / R25 M4: nothing is decided before the backfill completed; once the job seeded a preference (email off) and stored the marker, the decision honours it', async () => {
    w.backfillDone.clear();
    await expect(new IntakeService(deps()).handle(invoiceRequest())).rejects.toMatchObject({ deferred: true });
    expect(w.backfills).toEqual([TENANT]);
    // The backfill job runs (worker): it seeds the member's preferences, then stores the marker last.
    w.prefs.set(`member:${MEMBER}`, [{ type: 'invoice_posted', channel: 'email', enabled: false }]);
    w.backfillDone.add(TENANT);
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.messages).toHaveLength(0);
    expect(w.notifications[0]?.decisions).toContainEqual({
      channel: 'email',
      outcome: 'skipped',
      reason: 'opted_out',
      heldUntil: null,
    });
  });

  it('R15 / OQ-360 / R25 M4: while the marker is absent the intake stops: nothing is decided and the inbox stays open, so the event is retried', async () => {
    w.backfillDone.clear();
    await expect(new IntakeService(deps()).handle(invoiceRequest())).rejects.toThrow();
    expect([w.notifications.length, w.messages.length, w.inApp.length, w.inbox.size]).toEqual([0, 0, 0, 0]);
  });
});

describe('BR-COM-04 / BR-COM-06 / ADR-0018 sweep and failure records (contract-tester additions)', () => {
  it('BR-COM-06: a send below the limit, or past it once the month is alerted, raises no ops alert (only the send that stored the marker does)', async () => {
    w.limit = null;
    const first = await queued();
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: first.id });
    expect(w.alertsRaised.filter((a) => a.name === 'notification_plan_limit_reached')).toEqual([]);
    w.limit = 2;
    await new IntakeService(deps()).handle(invoiceRequest({ idempotencyKey: ID(97) }, ID(97)));
    const second = w.messages.find((x) => x.sourceEventId === ID(97))!;
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: second.id });
    expect(w.alertsRaised.filter((a) => a.name === 'notification_plan_limit_reached')).toHaveLength(1);
    await new IntakeService(deps()).handle(invoiceRequest({ idempotencyKey: ID(98) }, ID(98)));
    const third = w.messages.find((x) => x.sourceEventId === ID(98))!;
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: third.id });
    expect(w.usage.get(`${TENANT}|2026-12|email`)).toBe(3);
    expect(w.alertsRaised.filter((a) => a.name === 'notification_plan_limit_reached')).toHaveLength(1);
  });

  it('ADR-0018: inside the 2-minute grace the sweep leaves a fresh queued message to its queued event', async () => {
    const m = await queued();
    w.now = new Date(T0.getTime() + 60_000);
    expect(await new DispatchService(deps()).sweep(TENANT)).toEqual({ dispatched: 0 });
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(w.sendLog).toHaveLength(0);
  });

  it('ADR-0018: a message claimed by a live dispatcher between the sweep read and its claim is skipped and not counted', async () => {
    const m = await queued();
    w.now = new Date(T0.getTime() + 3 * 60_000);
    let runs = 0;
    const racing = {
      run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> => {
        runs += 1;
        if (runs === 2) {
          // Another dispatcher took the message just now (its queued event arrived late).
          const i = w.messages.findIndex((x) => x.id === m.id);
          w.messages[i] = { ...w.messages[i]!, attempts: 1, claimedUntil: new Date(w.now.getTime() + 60_000) };
        }
        return uow.run(scope, fn);
      },
    };
    expect(await new DispatchService({ ...deps(), uow: racing }).sweep(TENANT)).toEqual({ dispatched: 0 });
    expect(w.sendLog).toHaveLength(0);
  });

  it('COM-07 / BR-COM-04: a failed attempt keeps the masked destination it was sent to (the delivery log shows where it failed)', async () => {
    const m = await queued();
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.messages[0]).toMatchObject({
      status: 'failed',
      failureCode: 'invalid_address',
      maskedDestination: 'r•••@e•••.test',
    });
  });
});

describe('COM-07 delivery log guards (contract-tester additions)', () => {
  it('COM-07 / ORG-08: with the communications module disabled for the property the log is 403 MODULE_DISABLED', async () => {
    const m = await queued();
    const d = { ...readDeps(), modules: { isEnabled: async () => false } };
    const log = new DeliveryLogService(d);
    const list = await log.list(actor('ACCOUNTANT'), PROPERTY, { limit: 10, filter: {} }, meta);
    expect(list.ok).toBe(false);
    if (!list.ok) expect(list.error.code).toBe('MODULE_DISABLED');
    const one = await log.get(actor('ACCOUNTANT'), PROPERTY, m.id, meta);
    expect(!one.ok && one.error.code).toBe('MODULE_DISABLED');
  });

  it('BR-ACC-01 / NFR-08: a message of another property of the same tenant is 404 under this property path (application check, not only RLS)', async () => {
    const m = await queued();
    const OTHER_PROPERTY = ID(4);
    const base = readDeps();
    const d = {
      ...base,
      properties: {
        facts: async (t: string, list: readonly string[]) => [
          ...(await base.properties.facts(t, list)),
          ...(t === TENANT && list.includes(OTHER_PROPERTY)
            ? [
                {
                  id: OTHER_PROPERTY,
                  name: 'Meadows Club',
                  status: 'active',
                  timezone: 'Asia/Kolkata',
                  notificationTypes: ALL_TYPES,
                },
              ]
            : []),
        ],
      },
    };
    const admin = actor('TENANT_ADMIN', { activePropertyId: OTHER_PROPERTY });
    const r = await new DeliveryLogService(d).get(admin, OTHER_PROPERTY, m.id, meta);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(d.denied).toContain('message');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 3 fix pass (owner rulings R22 to R25, 2026-12-12).
// ---------------------------------------------------------------------------------------------------------------------------

describe('R25 M4 intake reads only the R15 marker', () => {
  it('R25 M4 / OQ-360: without the marker the intake schedules the backfill job and defers (retryable, never a dead letter); nothing is decided', async () => {
    w.backfillDone.clear();
    const err = await new IntakeService(deps()).handle(invoiceRequest()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoticeDeferred);
    expect(err).toMatchObject({ deferred: true, reason: 'preferences_backfill_pending' });
    expect(isDeferredDelivery(err)).toBe(true);
    expect(isDeferredDelivery(new Error('boom'))).toBe(false);
    expect(w.backfills).toEqual([TENANT]);
    expect([w.notifications.length, w.inbox.size]).toEqual([0, 0]);
  });

  it('R25 M4: 20 concurrent intakes on an un-backfilled tenant all defer; each asks for the one tenant job (the worker job id dedupes)', async () => {
    w.backfillDone.clear();
    const all = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        new IntakeService(deps()).handle(invoiceRequest({ idempotencyKey: ID(700 + i) }, ID(700 + i))),
      ),
    );
    expect(all.every((r) => r.status === 'rejected' && isDeferredDelivery(r.reason))).toBe(true);
    expect(new Set(w.backfills)).toEqual(new Set([TENANT]));
    w.backfillDone.add(TENANT);
    for (let i = 0; i < 20; i += 1)
      await new IntakeService(deps()).handle(invoiceRequest({ idempotencyKey: ID(700 + i) }, ID(700 + i)));
    expect(w.notifications).toHaveLength(20);
  });
});

describe('R25 M2 / M3 dispatch and the provider answer', () => {
  it('R25 M2 / BR-COM-02: every provider call carries the wait deadline (lease minus provider timeout) of its attempt', async () => {
    const m = await queued();
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.deadlines).toEqual([sendDeadline(T0)]);
  });

  it('R25 M3 / ADR-0018: a 2xx without a usable provider id is accepted: sent with no provider id, alerted provider_response_unparsed, metered, never retried', async () => {
    const m = await queued();
    w.nextResult.push({ ok: true, providerMessageId: null });
    const out = await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(out).toEqual({ status: 'sent', providerMessageId: null });
    expect(w.messages[0]).toMatchObject({ status: 'sent', providerMessageId: null, attempts: 1, notBefore: null });
    expect(w.alertsRaised.map((a) => a.name)).toEqual(['provider_response_unparsed']);
    expect(w.alertsRaised[0]?.attrs).toEqual({ tenantId: TENANT, messageId: m.id, channel: 'email' });
    expect(w.usage.get(`${TENANT}|2026-12|email`)).toBe(1);
    w.now = new Date(T0.getTime() + 3_600_000);
    expect(await new DispatchService(deps()).sweep(TENANT)).toEqual({ dispatched: 0 });
    expect(w.sendLog).toHaveLength(1);
  });
});

describe('R25 m4 / A02 the status machine guards every move', () => {
  it('R25 m4: a move the store refuses (the row left `queued` under a stale read) is superseded: no event, nothing metered', async () => {
    const m = await queued();
    const cancelMeanwhile = () => {
      const i = w.messages.findIndex((x) => x.id === m.id);
      w.messages[i] = { ...w.messages[i]!, status: 'cancelled', claimedUntil: null };
    };
    // A stale lock read (it still shows queued with our attempt), so only the guarded UPDATE can catch it.
    const stale = {
      run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> =>
        uow.run(scope, (tx) =>
          fn({
            ...tx,
            messages: {
              ...tx.messages,
              lock: async (id: string) => {
                const r = await tx.messages.lock(id);
                return r ? { ...r, status: 'queued' as const } : r;
              },
            },
          }),
        ),
    };
    const out = await new DispatchService({ ...deps(), uow: stale, email: inFlight(cancelMeanwhile) }).dispatch({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: m.id,
    });
    expect(out).toEqual({ status: 'superseded' });
    expect(w.refusedMoves).toEqual(['queued->sent']);
    expect(w.events.map((e) => e.toStatus)).toEqual(['queued']);
    expect(w.usage.size).toBe(0);
  });

  it('R25 m4: dispatch states each move along the message machine (a permanent failure is queued -> failed)', async () => {
    const moves: string[] = [];
    const watching = {
      run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> =>
        uow.run(scope, (tx) =>
          fn({
            ...tx,
            messages: {
              ...tx.messages,
              setStatus: (async (id: string, move: { from: string; to: string }, f: object) => {
                moves.push(`${move.from}->${move.to}`);
                return (tx.messages.setStatus as (...a: unknown[]) => Promise<boolean>)(id, move, f);
              }) as unknown as CommunicationsDeliveryTx['messages']['setStatus'],
            },
          }),
        ),
    };
    const a = await queued();
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService({ ...deps(), uow: watching }).dispatch({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: a.id,
    });
    expect(moves).toEqual(['queued->failed']);
  });
});

describe('R25 m7 / R24 permissions and counters', () => {
  it('R25 m7: a refused markRead is logged under the delivery resource (notification_message:read), not announcement:read', async () => {
    await queued();
    const permissions: string[] = [];
    const d = readDeps();
    const svc = new InAppCentreService({
      ...d,
      denials: { recordDenied: async (x) => void permissions.push(x.permission) },
    });
    await svc.markRead(actor('CONSUMER', { userId: ID(99) }), w.inApp[0]!.id, meta);
    expect(permissions).toEqual(['notification_message:read']);
  });

  it('R25 m7 / NFR-13: a cancelled message is counted under its real channel', async () => {
    const m = await queued();
    w.prefs.set(`member:${MEMBER}`, [{ type: 'invoice_posted', channel: 'email', enabled: false }]);
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(w.monitor.filter((x) => x.attrs.status === 'cancelled').map((x) => x.attrs.channel)).toEqual(['email']);
  });

  it('R24 / OQ-368: the delivery log is guarded by notification_message:read (a consumer is refused; a miss is logged under it)', async () => {
    expect(DELIVERY_LOG_PERMISSION).toBe('notification_message:read');
    const permissions: string[] = [];
    const d = readDeps();
    const log = new DeliveryLogService({
      ...d,
      denials: { recordDenied: async (x) => void permissions.push(x.permission) },
    });
    const r = await log.list(actor('CONSUMER'), PROPERTY, { limit: 10, filter: {} }, meta);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    const miss = await log.get(actor('ACCOUNTANT'), PROPERTY, ID(98), meta);
    expect(!miss.ok && miss.error.code).toBe('NOT_FOUND');
    expect(permissions).toEqual(['notification_message:read']);
  });
});

describe('R25 m1 / m6 batched intake reads and tenant-wide notices', () => {
  it('R25 m1: a staff audience is decided with one preference read, one consent read and one staff-consent read for all holders', async () => {
    w.channelSettings = ['in_app', 'email', 'whatsapp'];
    w.staffHolders = [STAFF_A, STAFF_B];
    w.reads = [];
    await new IntakeService(deps()).handle(
      invoiceRequest({ recipient: { kind: 'staff', permission: 'invoice:read' }, idempotencyKey: ID(90) }, ID(90)),
    );
    expect(w.notifications).toHaveLength(2);
    expect(w.reads.filter((r) => r.startsWith('preferences.')).sort()).toEqual(['preferences.entriesOf']);
    expect(w.reads.filter((r) => r === 'consent.consentedUsers')).toHaveLength(1);
    expect(w.reads.filter((r) => r === 'consent.hasConsent')).toHaveLength(0);
  });

  it('R25 m6 (ADR-0018 addendum): a tenant-wide notice expands to the tenant-wide holders only (no property) and uses the platform default channels', async () => {
    const asked: (string | null)[] = [];
    w.staffHolders = [STAFF_A];
    w.channelSettings = ['in_app'];
    const d = deps();
    await new IntakeService({
      ...d,
      staff: { withPermission: async (_t, p) => (asked.push(p), w.staffHolders) },
    }).planLimitReached({
      eventId: ID(91),
      tenantId: TENANT,
      payload: { usageMonth: '2026-12', limitCount: 2, totalCount: 2 },
    });
    expect(asked).toEqual([null]);
    // The property's own channel setting (in-app only) does not apply: the platform default allows email too.
    expect(w.notifications[0]?.decisions.map((x) => [x.channel, x.outcome])).toContainEqual(['email', 'allowed']);
  });
});

describe('R22 / OQ-369 the account label facts', () => {
  it('R22 / OQ-369: a member account (no unit) is labelled by its member number, read through the published member query', async () => {
    w.members.set(MEMBER, { email: 'resident@example.test', mobile: null, name: 'Asha Example', memberNo: 'MC-0007' });
    const d = deps();
    const [club, flat] = await resolveNotices(d, TENANT, [
      {
        propertyId: PROPERTY,
        recipient: { kind: 'member', id: MEMBER },
        unitId: null,
        data: { invoiceId: CLUB_INVOICE },
      },
      { propertyId: PROPERTY, recipient: { kind: 'member', id: MEMBER }, unitId: null, data: { invoiceId: INVOICE } },
    ]);
    expect(club?.facts).toMatchObject({ unitCode: null, memberNumber: 'MC-0007' });
    expect(noticeMergeValues({ invoiceId: CLUB_INVOICE }, club!.facts)['account.label']).toBe('MC-0007');
    expect(noticeMergeValues({ invoiceId: INVOICE }, flat!.facts)['account.label']).toBe('A-101');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-371): provider callbacks applied to messages; the R26 backfill-wait alert.
// ---------------------------------------------------------------------------------------------------------------------------

const HASH64 = 'c'.repeat(64);

/** A queued email message of the invoice notice (intake), and its id. */
async function queuedEmail(eventId = EVENT): Promise<string> {
  await new IntakeService(deps()).handle(invoiceRequest({ idempotencyKey: eventId }, eventId));
  return w.messages.find((m) => m.sourceEventId === eventId && m.channel === 'email')!.id;
}

async function sentEmail(eventId = EVENT): Promise<string> {
  const id = await queuedEmail(eventId);
  await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
  return id;
}

let cbSeq = 0;
/** A callback stored as the webhook stores it: matched to `messageId` under TENANT, or unmatched (tenant null). */
function storeCallback(
  over: Partial<StoredProviderCallback> & { status: StoredProviderCallback['status'] },
  tenantId: string | null = TENANT,
): string {
  const id = ID(9000 + ++cbSeq);
  w.callbacks.push({
    id,
    tenantId,
    propertyId: tenantId ? PROPERTY : null,
    provider: 'ses',
    eventKey: `id:evt-${cbSeq}`,
    messageId: null,
    clientReference: null,
    providerMessageId: null,
    errorCode: null,
    providerAt: null,
    bodyHash: HASH64,
    receivedAt: w.now,
    processedAt: null,
    outcome: null,
    ...over,
  });
  return id;
}

const process = (callbackId: string, tenantId = TENANT, eventId = ID(9500 + ++cbSeq)) =>
  new CallbackProcessor(deps()).process({ eventId, tenantId, propertyId: PROPERTY, callbackId });

const movesOf = (messageId: string) =>
  w.events.filter((e) => e.messageId === messageId).map((e) => `${e.fromStatus}->${e.toStatus}`);

describe('COM-07 / ADR-0018 a stored callback applied to its message (the worker consumer)', () => {
  it('COM-07: delivered on a sent message moves it to delivered with one message_event; the callback is processed', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    expect(await process(cb)).toEqual({ outcome: 'applied', status: 'delivered' });
    expect(w.messages.find((m) => m.id === id)?.status).toBe('delivered');
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
    expect(w.callbacks.find((c) => c.id === cb)).toMatchObject({ outcome: 'applied', processedAt: w.now });
  });

  it('ADR-0018: duplicate and out-of-order callbacks end at the highest rank with one message_event per transition', async () => {
    const id = await sentEmail();
    const list = (['read', 'delivered', 'sent', 'delivered', 'read', 'sent'] as const).map((status) =>
      storeCallback({ messageId: id, status }),
    );
    const outcomes = [];
    for (const cb of list) outcomes.push((await process(cb)).outcome);
    expect(w.messages.find((m) => m.id === id)?.status).toBe('read');
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered', 'delivered->read']);
    expect(outcomes).toEqual(['applied', 'unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']);
  });

  it('BR-COM-04 / COM-07: a permanent bounce fails a sent message with its code (counted for the failure-rate alert)', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'failed', errorCode: 'ses_bounce_permanent' });
    expect(await process(cb)).toEqual({ outcome: 'applied', status: 'failed' });
    expect(w.messages.find((m) => m.id === id)).toMatchObject({
      status: 'failed',
      failureCode: 'ses_bounce_permanent',
    });
    expect(w.events.at(-1)).toMatchObject({ fromStatus: 'sent', toStatus: 'failed', code: 'ses_bounce_permanent' });
    expect(w.monitor).toContainEqual({
      metric: 'notification_message',
      attrs: { tenantId: TENANT, channel: 'email', status: 'failed' },
    });
  });

  it('ADR-0018: a late callback (delivered, then sent) changes nothing and writes no event', async () => {
    const id = await sentEmail();
    await process(storeCallback({ messageId: id, status: 'delivered' }));
    const before = w.events.length;
    expect(await process(storeCallback({ messageId: id, status: 'sent' }))).toEqual({
      outcome: 'unchanged',
      status: 'delivered',
    });
    expect(w.events).toHaveLength(before);
  });

  it('COM-07: a complaint is recorded on the callback only; the message keeps its status', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'complaint', errorCode: 'ses_complaint' });
    expect(await process(cb)).toEqual({ outcome: 'recorded', status: 'sent' });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent']);
  });

  it('ADR-0018: a callback for a message still queued waits (unprocessed, no event)', async () => {
    const id = await queuedEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    expect(await process(cb)).toEqual({ outcome: 'waiting', status: 'queued' });
    expect(w.callbacks.find((c) => c.id === cb)).toMatchObject({ processedAt: null, outcome: null });
    expect(movesOf(id)).toEqual(['null->queued']);
  });

  it('NFR-08: a job naming another tenant finds no callback and touches nothing (tenant B never sees tenant A rows)', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    expect(await process(cb, OTHER_TENANT)).toEqual({ outcome: 'missing', status: null });
    expect(w.messages.find((m) => m.id === id)?.status).toBe('sent');
    expect(w.callbacks.find((c) => c.id === cb)?.processedAt).toBeNull();
  });

  it('ADR-0006: a redelivered job is a duplicate (inbox); the callback is applied once', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    const eventId = ID(9999);
    expect((await process(cb, TENANT, eventId)).outcome).toBe('applied');
    expect(await process(cb, TENANT, eventId)).toEqual({ outcome: 'duplicate', status: null });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });
});

describe('ADR-0018 dispatch transaction 2 applies the callbacks that waited and re-matches the unmatched ones', () => {
  it('ADR-0018: a delivered that arrived while queued is applied right after sent, as sent -> delivered (never queued -> delivered)', async () => {
    const id = await queuedEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.messages.find((m) => m.id === id)?.status).toBe('delivered');
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
    expect(w.callbacks.find((c) => c.id === cb)).toMatchObject({ outcome: 'applied' });
    // BR-COM-06: the accepted send is still metered once by transaction 2.
    expect([...w.usage.values()]).toEqual([1]);
  });

  it('ADR-0018: an unmatched callback of the provider id transaction 2 records is re-matched there and applied', async () => {
    const id = await queuedEmail();
    // The fake provider answers prov-1 for the first send; its delivered callback came before we knew the id.
    const cb = storeCallback({ status: 'delivered', providerMessageId: 'prov-1' }, null);
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.rematches).toEqual([`ses:prov-1:${id}`]);
    expect(w.callbacks.find((c) => c.id === cb)).toMatchObject({ tenantId: TENANT, messageId: id, outcome: 'applied' });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });

  it('ADR-0018: waiting read and delivered are applied in rank order: one event per step, final read', async () => {
    const id = await queuedEmail();
    storeCallback({ messageId: id, status: 'read' });
    storeCallback({ messageId: id, status: 'delivered' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered', 'delivered->read']);
  });

  it('ADR-0018: a failure reported while queued is applied after sent as sent -> failed; the send was accepted and metered', async () => {
    const id = await queuedEmail();
    storeCallback({ messageId: id, status: 'failed', errorCode: 'ses_bounce_permanent' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.messages.find((m) => m.id === id)).toMatchObject({
      status: 'failed',
      failureCode: 'ses_bounce_permanent',
    });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->failed']);
    expect([...w.usage.values()]).toEqual([1]);
  });

  it('ADR-0018: a failed send re-matches nothing; R30 / OQ-379: the waiting callbacks are closed as unchanged (failed is terminal)', async () => {
    const id = await queuedEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.rematches).toEqual([]);
    // A15 (R30 / OQ-379): was "left alone" (processedAt null); the owner ruled them closed in the same transaction.
    expect(w.callbacks.find((c) => c.id === cb)).toMatchObject({ processedAt: w.now, outcome: 'unchanged' });
    expect(w.messages.find((m) => m.id === id)?.status).toBe('failed');
  });
});

describe('R26 / OQ-371 notices that wait on the preference backfill raise an ops alert past the stored threshold', () => {
  const deferred = (occurredAt: Date | undefined, minutes?: number) =>
    new IntakeService({
      ...deps(),
      ...(minutes !== undefined
        ? { opsSettings: { get: async () => ({ unmatchedGraceMinutes: 15, backfillWaitAlertMinutes: minutes }) } }
        : {}),
    })
      .handle({ ...invoiceRequest(), ...(occurredAt ? { occurredAt } : {}) })
      .catch((e: unknown) => e);

  it('OQ-371: a notice requested more than 30 minutes ago (the default) alerts notification_backfill_wait with the tenant id only', async () => {
    w.backfillDone.clear();
    const err = await deferred(new Date(T0.getTime() - 31 * 60_000));
    expect(isDeferredDelivery(err)).toBe(true);
    expect(w.alertsRaised).toEqual([{ name: 'notification_backfill_wait', attrs: { tenantId: TENANT } }]);
  });

  it('OQ-371: within the threshold, or with no request instant, no alert (still deferred, never dead-lettered)', async () => {
    w.backfillDone.clear();
    expect(isDeferredDelivery(await deferred(new Date(T0.getTime() - 30 * 60_000)))).toBe(true);
    expect(isDeferredDelivery(await deferred(undefined))).toBe(true);
    expect(w.alertsRaised).toEqual([]);
  });

  it('OQ-371: the threshold is the stored setting (5 minutes here)', async () => {
    w.backfillDone.clear();
    await deferred(new Date(T0.getTime() - 6 * 60_000), 5);
    expect(w.alertsRaised.map((a) => a.name)).toEqual(['notification_backfill_wait']);
  });
});

describe('COM-07 / ADR-0018 callback processing (contract-tester additions, slice 4)', () => {
  it('BR-COM-04 / COM-07: a failure reported without a provider code fails the message with provider_failed (never reasonless)', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'failed', errorCode: null });
    expect(await process(cb)).toEqual({ outcome: 'applied', status: 'failed' });
    expect(w.messages.find((m) => m.id === id)).toMatchObject({ status: 'failed', failureCode: 'provider_failed' });
    expect(w.events.at(-1)).toMatchObject({ fromStatus: 'sent', toStatus: 'failed', code: 'provider_failed' });
  });

  it('R25 m4 / ADR-0018: a move the guarded setStatus refuses writes no message_event and stops the chain', async () => {
    const events: unknown[] = [];
    const setCalls: string[] = [];
    const tx = {
      messages: {
        setStatus: async (_id: string, move: { from: string; to: string }) => {
          setCalls.push(`${move.from}->${move.to}`);
          return false; // the row is no longer in `from` (moved by someone else)
        },
        appendEvent: async (e: unknown) => void events.push(e),
      },
      callbacks: { markProcessed: async () => undefined },
    } as unknown as CommunicationsDeliveryTx;
    const r = await applyCallback(
      tx,
      { ids: { next: () => ID(9990) as Uuid } },
      { id: ID(9991), status: 'sent' },
      {
        id: ID(9992),
        propertyId: PROPERTY,
        provider: 'ses',
        eventKey: 'id:evt-guard',
        messageId: ID(9991),
        clientReference: null,
        providerMessageId: null,
        status: 'read',
        errorCode: null,
        providerAt: null,
        bodyHash: HASH64,
        receivedAt: T0,
        processedAt: null,
        outcome: null,
      },
      T0,
    );
    expect(events).toEqual([]);
    expect(setCalls).toEqual(['sent->delivered']);
    expect(r.status).toBe('sent');
  });

  it('ADR-0018: a failure that waited is applied before a delivered that waited (failed right after sent): final failed', async () => {
    const id = await queuedEmail();
    // Stored first (lower id): the delivered. Rank order still applies the failure first.
    storeCallback({ messageId: id, status: 'delivered' });
    storeCallback({ messageId: id, status: 'failed', errorCode: 'ses_bounce_permanent' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.messages.find((m) => m.id === id)).toMatchObject({
      status: 'failed',
      failureCode: 'ses_bounce_permanent',
    });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->failed']);
  });

  it('ADR-0006: a callback already processed is a duplicate for any later event id (processed mark, not only the inbox)', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    expect((await process(cb)).outcome).toBe('applied');
    expect(await process(cb)).toEqual({ outcome: 'duplicate', status: null });
    expect(movesOf(id)).toEqual(['null->queued', 'queued->sent', 'sent->delivered']);
  });
});

describe('ADR-0006 / CLAUDE.md 9 the callback consumer inbox (contract-tester additions, slice 4)', () => {
  it('ADR-0006: the consumer records (communications.provider-callback, event id) in its inbox; a redelivery stops at the inbox', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'delivered' });
    const eventId = ID(9988);
    expect((await process(cb, TENANT, eventId)).outcome).toBe('applied');
    expect(w.inbox.has(`${TENANT}|communications.provider-callback|${eventId}`)).toBe(true);
    // Even if the processed mark were lost, the same event id is a duplicate through the inbox alone.
    Object.assign(
      w.callbacks.find((c) => c.id === cb)!,
      { processedAt: null, outcome: null },
    );
    expect(await process(cb, TENANT, eventId)).toEqual({ outcome: 'duplicate', status: null });
  });
});

describe('R29 m8 a refused guarded move records the callback as unchanged', () => {
  it('R25 m4 / ADR-0018: when the first move is refused nothing moved: the callback is processed as unchanged, never applied', async () => {
    const marks: string[] = [];
    const tx = {
      messages: { setStatus: async () => false, appendEvent: async () => undefined },
      callbacks: { markProcessed: async (_id: string, outcome: string) => void marks.push(outcome) },
    } as unknown as CommunicationsDeliveryTx;
    const r = await applyCallback(
      tx,
      { ids: { next: () => ID(9980) as Uuid } },
      { id: ID(9981), status: 'sent' },
      {
        id: ID(9982),
        propertyId: PROPERTY,
        provider: 'ses',
        eventKey: 'id:evt-m8',
        messageId: ID(9981),
        clientReference: null,
        providerMessageId: null,
        status: 'delivered',
        errorCode: null,
        providerAt: null,
        bodyHash: HASH64,
        receivedAt: T0,
        processedAt: null,
        outcome: null,
      },
      T0,
    );
    expect(r).toEqual({ outcome: 'unchanged', status: 'sent' });
    expect(marks).toEqual(['unchanged']);
  });
});

describe('R30 / OQ-375 an email complaint is counted per tenant', () => {
  it('OQ-375: a complaint is recorded only (no move) and counts email_complaint with the tenant id (a rate rule alerts on it)', async () => {
    const id = await sentEmail();
    const cb = storeCallback({ messageId: id, status: 'complaint' });
    expect(await process(cb)).toEqual({ outcome: 'recorded', status: 'sent' });
    expect(EMAIL_COMPLAINT_METRIC).toBe('email_complaint');
    expect(w.monitor).toContainEqual({ metric: 'email_complaint', attrs: { tenantId: TENANT } });
    expect(w.alertsRaised).toEqual([]);
  });
});

describe('R30 / OQ-379 failed is terminal: callbacks that waited are closed when dispatch fails the message', () => {
  it('OQ-379: queued -> failed marks the waiting callbacks unchanged in transaction 2 and alerts when one reported a delivery', async () => {
    const id = await queuedEmail();
    const a = storeCallback({ messageId: id, status: 'delivered' });
    const b = storeCallback({ messageId: id, status: 'complaint' });
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.messages.find((m) => m.id === id)?.status).toBe('failed');
    expect(w.callbacks.filter((c) => [a, b].includes(c.id)).map((c) => [c.outcome, c.processedAt])).toEqual([
      ['unchanged', w.now],
      ['unchanged', w.now],
    ]);
    expect(movesOf(id)).toEqual(['null->queued', 'queued->failed']);
    expect(MESSAGE_FAILED_BUT_REPORTED_ALERT).toBe('message_failed_but_reported_delivered');
    expect(w.alertsRaised.filter((x) => x.name === MESSAGE_FAILED_BUT_REPORTED_ALERT)).toEqual([
      { name: 'message_failed_but_reported_delivered', attrs: { tenantId: TENANT, messageId: id, channel: 'email' } },
    ]);
  });

  it('OQ-379: a failure with only a complaint (or nothing) waiting raises no alert', async () => {
    const id = await queuedEmail();
    storeCallback({ messageId: id, status: 'complaint' });
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    expect(w.alertsRaised.filter((x) => x.name === MESSAGE_FAILED_BUT_REPORTED_ALERT)).toEqual([]);
  });

  it('OQ-379: a delivered callback arriving after the message failed is unchanged and alerted (failed stays terminal)', async () => {
    const id = await queuedEmail();
    w.nextResult.push({ ok: false, failure: 'permanent', code: 'invalid_address' });
    await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: id });
    const cb = storeCallback({ messageId: id, status: 'read' });
    expect(await process(cb)).toEqual({ outcome: 'unchanged', status: 'failed' });
    expect(w.alertsRaised.filter((x) => x.name === MESSAGE_FAILED_BUT_REPORTED_ALERT)).toHaveLength(1);
  });
});

describe('R29 m4 the backfill-wait alert is raised once per tenant per window', () => {
  it('OQ-371: the same intake alerts a tenant once within the threshold window, again after it', async () => {
    w.backfillDone.clear();
    const intake = new IntakeService(deps());
    const late = () =>
      intake
        .handle({ ...invoiceRequest(), occurredAt: new Date(w.now.getTime() - 31 * 60_000) })
        .catch((e: unknown) => e);
    await late();
    await late();
    expect(w.alertsRaised.filter((a) => a.name === 'notification_backfill_wait')).toHaveLength(1);
    w.now = new Date(w.now.getTime() + 30 * 60_000 + 1);
    await late();
    expect(w.alertsRaised.filter((a) => a.name === 'notification_backfill_wait')).toHaveLength(2);
  });
});

describe('OQ-392 / OQ-393 (R32 m1, R35) a staff audience of several permissions, roles and an excluded user', () => {
  const STAFF_C = ID(7303);
  const staffDeps = (asked: unknown[]) => ({
    ...deps(),
    staff: {
      withPermission: async (
        _t: string,
        _p: string | null,
        permission: string,
        opts?: { roles?: readonly string[] },
      ) => {
        asked.push([permission, opts?.roles ?? null]);
        return permission === 'payment.reversal:approve' ? [STAFF_A, STAFF_B] : [STAFF_B, STAFF_C];
      },
    },
  });

  it('OQ-392: a person holding several of the permissions is told once (one notification per person)', async () => {
    const asked: unknown[] = [];
    await new IntakeService(staffDeps(asked)).handle(
      invoiceRequest({
        templateKey: 'staff.payment.reversal_requested',
        recipient: {
          kind: 'staff',
          permission: 'payment.reversal:approve',
          alsoPermissions: ['payment.reversal:update'],
        },
        data: {},
      }),
    );
    expect(asked).toEqual([
      ['payment.reversal:approve', null],
      ['payment.reversal:update', null],
    ]);
    expect(w.notifications.map((n) => n.recipientKey)).toEqual([
      `user:${STAFF_A}`,
      `user:${STAFF_B}`,
      `user:${STAFF_C}`,
    ]);
  });

  it('OQ-393: the roles are passed to identity and the excluded user (the recorder) is left out', async () => {
    const asked: unknown[] = [];
    await new IntakeService(staffDeps(asked)).handle(
      invoiceRequest({
        templateKey: 'staff.payment.confirmation_needed',
        recipient: { kind: 'staff', permission: 'payment:update', roles: ['ACCOUNTANT'], exceptUserIds: [STAFF_B] },
        data: {},
      }),
    );
    expect(asked).toEqual([['payment:update', ['ACCOUNTANT']]]);
    expect(w.notifications.map((n) => n.recipientKey)).toEqual([`user:${STAFF_C}`]);
  });

  it('OQ-392: an unknown permission among them is unknown_permission (handled, never dead-lettered)', async () => {
    await new IntakeService(staffDeps([])).handle(
      invoiceRequest({
        templateKey: 'staff.payment.reversal_requested',
        recipient: {
          kind: 'staff',
          permission: 'payment.reversal:approve',
          alsoPermissions: ['notreal:read'],
        },
        data: {},
      }),
    );
    expect(w.notifications.at(-1)?.decisions[0]?.reason).toBe('unknown_permission');
  });
});

describe('OQ-384 (R35) the backfill-wait alert is shared across workers', () => {
  it('OQ-384: with a shared alert window, only the intake that claims the window alerts (per tenant)', async () => {
    w.backfillDone.clear();
    const claims: [string, string, number][] = [];
    let granted = true;
    const gate = {
      claim: async (kind: string, tenantId: string, until: Date) => {
        claims.push([kind, tenantId, until.getTime() - w.now.getTime()]);
        return granted;
      },
    };
    const late = (intake: IntakeService) =>
      intake.handle({ ...invoiceRequest(), occurredAt: new Date(w.now.getTime() - 31 * 60_000) }).catch((e) => e);
    await late(new IntakeService({ ...deps(), alertWindows: gate }));
    granted = false;
    await late(new IntakeService({ ...deps(), alertWindows: gate }));
    expect(w.alertsRaised.filter((a) => a.name === 'notification_backfill_wait')).toHaveLength(1);
    expect(claims).toEqual([
      ['notification_backfill_wait', TENANT, 30 * 60_000],
      ['notification_backfill_wait', TENANT, 30 * 60_000],
    ]);
  });
});

/**
 * I7 slice 6 (BR-COM-03, COM-03, ADR-0018 "Dispatch"): a dues reminder is re-checked at send time through Receivables' published
 * `InvoiceReminderStatus.forInvoices`, read after the claim with no transaction open. Paid or cancelled → the message is
 * `cancelled` (`invoice_settled`) and no provider is called; partially paid is still reminded; no answer is a transient failure
 * (`invoice_unavailable`, retried under BR-COM-04), never a guess. No escalation (OQ-323).
 */
describe('BR-COM-03 the send-time re-check of a dues reminder', () => {
  const REMINDER_KEY = `dues-reminder:${INVOICE}:3:email`;
  const statusReads: { tenantId: string; propertyId: string; ids: readonly string[]; openTx: number }[] = [];
  let state: string | null = 'posted';
  // The reminder's own platform text (the fake store's other templates are the invoice notice's).
  const duesTemplate = (channel: 'email' | 'in_app'): StoredTemplate => ({
    ...template(channel),
    id: channel === 'email' ? ID(42) : ID(43),
    templateKey: 'receivables.dues.reminder',
    subject: '{{term.maintenance}} due for {{account.label}}',
    body: 'Dear {{recipient.name}}, a balance of {{invoice.balance}} on invoice {{invoice.number}} for {{account.label}} is due on {{invoice.dueDate}}: {{invoice.link}}',
  });
  const reminderUow = {
    run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> =>
      uow.run(scope, (tx) =>
        fn({
          ...tx,
          templates: {
            ...tx.templates,
            listVisible: async (f) =>
              f?.templateKey === 'receivables.dues.reminder'
                ? [duesTemplate('email'), duesTemplate('in_app')].filter((t) => !f.channel || t.channel === f.channel)
                : tx.templates.listVisible(f),
          },
        }),
      ),
  };
  const reminderDeps = (): DeliveryDeps => ({
    ...deps(),
    uow: reminderUow,
    invoiceStatus: {
      forInvoices: async (tenantId, propertyId, ids) => {
        statusReads.push({ tenantId, propertyId, ids: [...ids], openTx: w.openTx });
        return state === null ? [] : ids.map((invoiceId) => ({ invoiceId, state: state as string }));
      },
    },
  });
  const queuedReminder = async (): Promise<MessageRow> => {
    await new IntakeService(reminderDeps()).duesReminderDue({
      eventId: ID(9800),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: REMINDER_KEY,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 3,
        memberId: MEMBER,
        unitId: UNIT,
        channel: 'email',
      },
    });
    const m = w.messages.find((x) => x.sourceEventId === REMINDER_KEY);
    if (!m) throw new Error('setup: no queued reminder');
    return m;
  };
  const dispatch = (m: MessageRow, d: DeliveryDeps = reminderDeps()) =>
    new DispatchService(d).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });

  beforeEach(() => {
    statusReads.length = 0;
    state = 'posted';
  });

  it('BR-COM-03: an invoice paid since the reminder was queued cancels it (invoice_settled); no provider call; the move is in the log', async () => {
    const m = await queuedReminder();
    state = 'paid';
    expect(await dispatch(m)).toEqual({ status: 'cancelled', reason: 'invoice_settled' });
    expect(w.sendLog).toEqual([]);
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({
      status: 'cancelled',
      failureCode: 'invoice_settled',
      claimedUntil: null,
    });
    expect(w.events.filter((e) => e.messageId === m.id).map((e) => [e.fromStatus, e.toStatus, e.code])).toEqual([
      [null, 'queued', null],
      ['queued', 'cancelled', 'invoice_settled'],
    ]);
    expect(w.monitor).toContainEqual({
      metric: 'notification_message',
      attrs: { tenantId: TENANT, channel: 'email', status: 'cancelled' },
    });
  });

  it('BR-COM-03: a cancelled invoice cancels the reminder the same way', async () => {
    const m = await queuedReminder();
    state = 'cancelled';
    expect(await dispatch(m)).toEqual({ status: 'cancelled', reason: 'invoice_settled' });
    expect(w.sendLog).toEqual([]);
  });

  it('BR-COM-03: a posted or partially paid invoice is still reminded (sent once)', async () => {
    const m = await queuedReminder();
    state = 'partially_paid';
    expect(await dispatch(m)).toEqual({ status: 'sent', providerMessageId: 'prov-1' });
    expect(w.sendLog).toEqual([{ channel: 'email', to: 'resident@example.test', ref: m.id, openTx: 0 }]);
  });

  it('ADR-0018 / CLAUDE.md section 5: the state is read through the published query with the message’s tenant, property and invoice, outside any transaction', async () => {
    const m = await queuedReminder();
    await dispatch(m);
    // A15 (R41 / OQ-406): intake reads the state too (before its transaction), so there are two reads, both outside one.
    expect(statusReads).toEqual([
      { tenantId: TENANT, propertyId: PROPERTY, ids: [INVOICE], openTx: 0 },
      { tenantId: TENANT, propertyId: PROPERTY, ids: [INVOICE], openTx: 0 },
    ]);
  });

  it('BR-COM-03 / BR-COM-04: no answer (or no query bound) is a transient failure invoice_unavailable: retried, never sent or cancelled on a guess', async () => {
    const m = await queuedReminder();
    state = null;
    const out = await dispatch(m);
    expect(out).toMatchObject({ status: 'retry', code: 'invoice_unavailable' });
    expect(w.sendLog).toEqual([]);
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({
      status: 'queued',
      failureCode: 'invoice_unavailable',
    });
    const { invoiceStatus: _none, ...unbound } = reminderDeps();
    w.now = new Date(T0.getTime() + 3_600_000);
    // R44 m3: the port is required by type; a composition that still binds none (defence in depth) fails closed the same way.
    expect(await dispatch(m, unbound as unknown as DeliveryDeps)).toMatchObject({
      status: 'retry',
      code: 'invoice_unavailable',
    });
    expect(w.sendLog).toEqual([]);
  });

  it('BR-COM-03: a reminder whose retries are exhausted without an answer fails invoice_unavailable (never sent)', async () => {
    const m = await queuedReminder();
    state = null;
    for (let i = 0; i < MAX_SEND_ATTEMPTS; i++) {
      w.now = new Date(T0.getTime() + (i + 1) * 3_600_000);
      await dispatch(m);
    }
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({
      status: 'failed',
      failureCode: 'invoice_unavailable',
    });
    expect(w.sendLog).toEqual([]);
  });

  it('BR-COM-03: any other notice is never re-checked against Receivables', async () => {
    const m = await queued();
    state = 'paid';
    expect(await dispatch(m)).toMatchObject({ status: 'sent' });
    expect(statusReads).toEqual([]);
  });

  it('OQ-323: a cancelled reminder raises no escalation (no further message, no alert)', async () => {
    const m = await queuedReminder();
    state = 'paid';
    await dispatch(m);
    expect(w.messages).toHaveLength(1);
    expect(w.alertsRaised).toEqual([]);
    expect(w.outbox.filter((e) => e.type !== CommunicationsEvents.MessageQueued)).toEqual([]);
  });
});

// ---------------------------------------------------------------- contract tester additions (I7 slice 6) ---------------------
describe('BR-COM-03 contract tester additions: the re-check answer', () => {
  const KEY = `dues-reminder:${INVOICE}:7:email`;
  const OTHER_INVOICE = ID(9877);
  const duesTemplate = (channel: 'email' | 'in_app'): StoredTemplate => ({
    ...template(channel),
    id: channel === 'email' ? ID(44) : ID(45),
    templateKey: 'receivables.dues.reminder',
    subject: '{{term.maintenance}} due for {{account.label}}',
    body: 'Dear {{recipient.name}}, a balance of {{invoice.balance}} on invoice {{invoice.number}} is due on {{invoice.dueDate}}: {{invoice.link}}',
  });
  const reminderUow = {
    run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> =>
      uow.run(scope, (tx) =>
        fn({
          ...tx,
          templates: {
            ...tx.templates,
            listVisible: async (f) =>
              f?.templateKey === 'receivables.dues.reminder'
                ? [duesTemplate('email'), duesTemplate('in_app')].filter((t) => !f.channel || t.channel === f.channel)
                : tx.templates.listVisible(f),
          },
        }),
      ),
  };
  // Adapted to R41 (OQ-406): intake now reads the state before it queues; the answer under test applies from dispatch on.
  let atIntake = true;
  const withStatus = (forInvoices: DeliveryDeps['invoiceStatus']['forInvoices']): DeliveryDeps => ({
    ...deps(),
    uow: reminderUow,
    invoiceStatus: {
      forInvoices: async (t, p, ids) =>
        atIntake ? ids.map((invoiceId) => ({ invoiceId, state: 'posted' })) : forInvoices(t, p, ids),
    },
  });
  const queue = async (d: DeliveryDeps): Promise<MessageRow> => {
    await new IntakeService(d).duesReminderDue({
      eventId: ID(9876),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: KEY,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 7,
        memberId: MEMBER,
        unitId: UNIT,
        channel: 'email',
      },
    });
    const m = w.messages.find((x) => x.sourceEventId === KEY);
    if (!m) throw new Error('setup: no queued reminder');
    atIntake = false;
    return m;
  };
  beforeEach(() => {
    atIntake = true;
  });

  it('BR-COM-03 / BR-COM-04: Receivables failing (the published query throws) is invoice_unavailable, retried; never sent', async () => {
    const d = withStatus(async () => {
      throw new Error('receivables unavailable');
    });
    const m = await queue(d);
    const out = await new DispatchService(d).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(out).toMatchObject({ status: 'retry', code: 'invoice_unavailable' });
    expect(w.sendLog).toEqual([]);
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({
      status: 'queued',
      failureCode: 'invoice_unavailable',
    });
  });

  it('BR-COM-03: the decision uses the state of the reminder’s own invoice, never another row of the answer', async () => {
    const d = withStatus(async () => [
      { invoiceId: OTHER_INVOICE, state: 'paid' },
      { invoiceId: INVOICE, state: 'posted' },
    ]);
    const m = await queue(d);
    expect(
      await new DispatchService(d).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toMatchObject({ status: 'sent' });
    expect(w.sendLog).toHaveLength(1);
  });

  it('ADR-0018 / BR-COM-03: a settled invoice whose message another dispatcher took over meanwhile (a later attempt) is superseded, not cancelled by the stale attempt', async () => {
    let id = '';
    const d = withStatus(async () => {
      // Another dispatcher claims the message after our lease while we read Receivables: its attempt count moves on.
      const row = w.messages.find((x) => x.id === id)!;
      Object.assign(row, { attempts: row.attempts + 1 });
      return [{ invoiceId: INVOICE, state: 'paid' }];
    });
    const m = await queue(d);
    id = m.id;
    expect(await new DispatchService(d).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id })).toEqual({
      status: 'superseded',
    });
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({ status: 'queued' });
    expect(w.events.filter((e) => e.messageId === m.id && e.toStatus === 'cancelled')).toEqual([]);
  });
});

// ---------------------------------------------------------------- I7 slice 6 fix pass (owner rulings R41, R43, R44) ---------
describe('R41 / OQ-406 BR-COM-03 at intake: a settled invoice is reminded on no channel, in-app included', () => {
  const KEY = `dues-reminder:${INVOICE}:0`;
  let state: string | null = 'posted';
  let throws = false;
  const reads: number[] = [];
  const intakeDeps = (): DeliveryDeps => ({
    ...deps(),
    invoiceStatus: {
      forInvoices: async (_t, _p, ids) => {
        reads.push(w.openTx);
        if (throws) throw new Error('receivables unavailable');
        return state === null ? [] : ids.map((invoiceId) => ({ invoiceId, state: state as string }));
      },
    },
  });
  const due = (d: DeliveryDeps) =>
    new IntakeService(d).duesReminderDue({
      eventId: ID(9700),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: KEY,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 0,
        memberId: MEMBER,
        unitId: UNIT,
        channel: null,
      },
    });
  beforeEach(() => {
    state = 'posted';
    throws = false;
    reads.length = 0;
  });

  it('R41 / BR-COM-03: an open invoice is reminded on every channel (control); the state is read once, outside any transaction', async () => {
    expect(await due(intakeDeps())).toEqual({ duplicate: false, notifications: 1, messages: 1, inApp: 1 });
    expect(reads).toEqual([0]);
  });

  for (const settled of ['paid', 'cancelled'] as const)
    it(`R41 / BR-COM-03: a ${settled} invoice gets no message and no in-app item; the notification records invoice_settled on every channel`, async () => {
      state = settled;
      expect(await due(intakeDeps())).toEqual({ duplicate: false, notifications: 1, messages: 0, inApp: 0 });
      expect(w.messages).toEqual([]);
      expect(w.inApp).toEqual([]);
      expect(w.notifications[0]!.decisions).toEqual([
        { channel: '*', outcome: 'skipped', reason: 'invoice_settled', heldUntil: null },
      ]);
      expect(w.inbox.size).toBe(1);
    });

  it('R41 / BR-COM-04: Receivables failing, or giving no answer, fails the intake retryably (fail closed): nothing written, the event not marked seen', async () => {
    throws = true;
    await expect(due(intakeDeps())).rejects.toThrow(/receivables unavailable/);
    throws = false;
    state = null;
    await expect(due(intakeDeps())).rejects.toBeInstanceOf(DuesReminderStatusUnavailable);
    expect(w.notifications).toEqual([]);
    expect(w.messages).toEqual([]);
    expect(w.inApp).toEqual([]);
    expect(w.inbox.size).toBe(0);
    expect(w.monitor.filter((m) => m.metric === 'invoice_status_unavailable')).toEqual([
      { metric: 'invoice_status_unavailable', attrs: { tenantId: TENANT, stage: 'intake' } },
      { metric: 'invoice_status_unavailable', attrs: { tenantId: TENANT, stage: 'intake' } },
    ]);
    // Redelivered once Receivables answers: reminded.
    state = 'posted';
    expect(await due(intakeDeps())).toMatchObject({ duplicate: false, messages: 1, inApp: 1 });
  });

  it('R41: any other notice is never re-checked at intake', async () => {
    await new IntakeService(intakeDeps()).handle(invoiceRequest());
    expect(reads).toEqual([]);
  });
});

describe('R43 / OQ-407 the rule is re-checked at send time: a disabled rule or a dropped offset cancels rule_disabled', () => {
  const KEY = `dues-reminder:${INVOICE}:7:email`;
  const duesTemplate: StoredTemplate = {
    ...template('email'),
    id: ID(46),
    templateKey: 'receivables.dues.reminder',
    subject: '{{term.maintenance}} due for {{account.label}}',
    body: 'Dear {{recipient.name}}, a balance of {{invoice.balance}} on invoice {{invoice.number}} is due on {{invoice.dueDate}}: {{invoice.link}}',
  };
  const ruleDeps = (): DeliveryDeps => ({
    ...deps(),
    uow: {
      run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> =>
        uow.run(scope, (tx) =>
          fn({
            ...tx,
            templates: {
              ...tx.templates,
              listVisible: async (f) =>
                f?.templateKey === 'receivables.dues.reminder' ? [duesTemplate] : tx.templates.listVisible(f),
            },
          }),
        ),
    },
  });
  const queued = async (): Promise<MessageRow> => {
    await new IntakeService(ruleDeps()).duesReminderDue({
      eventId: ID(9701),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: KEY,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 7,
        memberId: MEMBER,
        unitId: UNIT,
        channel: 'email',
      },
    });
    const m = w.messages.find((x) => x.sourceEventId === KEY);
    if (!m) throw new Error('setup: no queued reminder');
    return m;
  };
  const dispatch = (m: MessageRow) =>
    new DispatchService(ruleDeps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });

  it('R43 / OQ-407: the rule disabled after the reminder was queued cancels it (rule_disabled); no provider call; the move is logged', async () => {
    const m = await queued();
    w.reminderRules = [{ ...DEFAULT_REMINDER_RULE, enabled: false }];
    expect(await dispatch(m)).toEqual({ status: 'cancelled', reason: 'rule_disabled' });
    expect(w.sendLog).toEqual([]);
    expect(w.messages.find((x) => x.id === m.id)).toMatchObject({ status: 'cancelled', failureCode: 'rule_disabled' });
    expect(w.events.filter((e) => e.messageId === m.id).map((e) => [e.fromStatus, e.toStatus, e.code])).toEqual([
      [null, 'queued', null],
      ['queued', 'cancelled', 'rule_disabled'],
    ]);
  });

  it('R43 / OQ-407: the property’s own rule without the reminder’s offset (7) cancels it the same way', async () => {
    const m = await queued();
    w.reminderRules = [
      DEFAULT_REMINDER_RULE,
      { ...DEFAULT_REMINDER_RULE, id: ID(3001), tenantId: TENANT, propertyId: PROPERTY, offsetsDays: [0, 3] },
    ];
    expect(await dispatch(m)).toEqual({ status: 'cancelled', reason: 'rule_disabled' });
    expect(w.sendLog).toEqual([]);
  });

  it('R43 / OQ-407: a held reminder (quiet hours) is re-checked when it is due; the rule still naming the offset sends it', async () => {
    const m = await queued();
    Object.assign(
      w.messages.find((x) => x.id === m.id)!,
      { notBefore: new Date(T0.getTime() + 60_000) },
    );
    w.now = new Date(T0.getTime() + 120_000);
    expect(await dispatch(m)).toMatchObject({ status: 'sent' });
    w.reminderRules = [{ ...DEFAULT_REMINDER_RULE, enabled: false }];
    const held = await new IntakeService(ruleDeps()).duesReminderDue({
      eventId: ID(9702),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: `dues-reminder:${INVOICE}:3:email`,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 3,
        memberId: MEMBER,
        unitId: UNIT,
        channel: 'email',
      },
    });
    expect(held.messages).toBe(1);
    const second = w.messages.find((x) => x.sourceEventId === `dues-reminder:${INVOICE}:3:email`)!;
    Object.assign(second, { notBefore: new Date(w.now.getTime() + 60_000) });
    w.now = new Date(w.now.getTime() + 120_000);
    expect(await dispatch(second)).toEqual({ status: 'cancelled', reason: 'rule_disabled' });
  });

  it('R43 / OQ-407: any other notice is never re-checked against the rule', async () => {
    w.reminderRules = [];
    await new IntakeService(deps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    expect(
      await new DispatchService(deps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toMatchObject({
      status: 'sent',
    });
  });
});

describe('R44 m2 a failing re-check at send time is counted, never silent', () => {
  it('R44 m2: Receivables throwing at dispatch is counted invoice_status_unavailable (stage dispatch) and retried as invoice_unavailable', async () => {
    const KEY = `dues-reminder:${INVOICE}:0:email`;
    let atIntake = true;
    const d = (): DeliveryDeps => ({
      ...deps(),
      invoiceStatus: {
        forInvoices: async (_t, _p, ids) => {
          if (atIntake) return ids.map((invoiceId) => ({ invoiceId, state: 'posted' }));
          throw new Error('receivables unavailable');
        },
      },
    });
    await new IntakeService(d()).duesReminderDue({
      eventId: ID(9703),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: KEY,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 0,
        memberId: MEMBER,
        unitId: UNIT,
        channel: 'email',
      },
    });
    atIntake = false;
    const m = w.messages.find((x) => x.sourceEventId === KEY)!;
    expect(
      await new DispatchService(d()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toMatchObject({
      status: 'retry',
      code: 'invoice_unavailable',
    });
    expect(w.monitor.filter((x) => x.metric === 'invoice_status_unavailable')).toEqual([
      { metric: 'invoice_status_unavailable', attrs: { tenantId: TENANT, stage: 'dispatch' } },
    ]);
    expect(w.sendLog).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 8 (COM-09, BR-COM-05, OQ-325; P1 behind `com.quiet_hours`): the hold at intake, the send-time re-check and the release.
// ---------------------------------------------------------------------------------------------------------------------------

/** 23:30 IST on 14 December: inside 22:00 to 07:00; the window ends at 07:00 IST on the 15th (01:30Z). */
const QUIET_NOW = new Date('2026-12-14T18:00:00.000Z');
const QUIET_END = new Date('2026-12-15T01:30:00.000Z');
interface QuietWorld {
  flag: boolean;
  setting: { enabled: boolean; start: string; end: string } | null;
  timeZone: string;
  bypass: { notificationTypes: string[]; templateKeys: string[] };
  releases: QuietHoldRelease[];
  holds: { id: string; until: Date }[];
}
let q: QuietWorld;
type HeldRow = MessageRow & { tenantId: string; heldFor?: string | null };
/** I7 slice 8 fix (R56): faults of the flag and bypass reads, and the options each setting read was made with (R56.2). */
let quietFault = { flag: false, bypass: false };
let settingReads: unknown[] = [];

/** The delivery ports with the quiet-hours flag, the property's stored setting, the stored bypass list and the hold store. */
function quietDeps(): DeliveryDeps {
  const base = deps();
  return {
    ...base,
    properties: {
      facts: async (t, list) => (await base.properties.facts(t, list)).map((p) => ({ ...p, timezone: q.timeZone })),
    },
    quietHoursFlag: {
      isOn: async () => {
        w.reads.push('flags.quiet_hours');
        if (quietFault.flag) throw new Error('flag read failed');
        return q.flag;
      },
    },
    uow: {
      run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>) =>
        base.uow.run(scope, (tx) =>
          fn({
            ...tx,
            channelSettings: {
              ...tx.channelSettings,
              get: async (o) => {
                settingReads.push(o ?? null);
                const row = await tx.channelSettings.get();
                if (!q.setting) return row;
                return {
                  ...(row ?? { id: ID(50), enabledChannels: ['in_app', 'email'], version: 1, updatedAt: T0 }),
                  quietHours: q.setting,
                };
              },
            },
            quietHoursBypass: {
              get: async () => {
                if (quietFault.bypass) throw new Error('bypass read failed');
                return q.bypass as never;
              },
            },
            quietHolds: {
              hold: async (id, until) => {
                const m = w.messages.find((x) => x.id === id && x.tenantId === scope.tenantId) as HeldRow | undefined;
                if (!m || m.status !== 'queued') return false;
                Object.assign(m, { notBefore: until, heldFor: 'quiet_hours', claimedUntil: null });
                q.holds.push({ id, until });
                return true;
              },
              release: async () => {
                throw new Error('R54: the application moves holds (move), it never calls the count-only release');
              },
              // R54: the held messages still ahead of `now` are moved to `until` (null: due now, mark cleared); only rows whose
              // hold changes are returned.
              move: async (now, which, until) => {
                q.releases.push(which);
                const moved: MovedHold[] = [];
                for (const m of w.messages as HeldRow[]) {
                  if (m.tenantId !== scope.tenantId || m.status !== 'queued' || m.heldFor !== 'quiet_hours') continue;
                  if (!m.notBefore || m.notBefore <= now) continue;
                  if (which.kind === 'property' && m.propertyId !== which.propertyId) continue;
                  if (which.kind === 'not_enabled' && q.setting?.enabled) continue;
                  const to = until ?? now;
                  if (m.notBefore.getTime() === to.getTime()) continue;
                  Object.assign(m, { notBefore: to, heldFor: until ? 'quiet_hours' : null });
                  moved.push({ id: m.id, propertyId: m.propertyId, channel: m.channel, notBefore: to });
                }
                return moved;
              },
            },
          }),
        ),
    },
  };
}

const held = () => (w.messages as HeldRow[]).filter((m) => m.heldFor === 'quiet_hours');

describe('COM-09 / BR-COM-05 quiet hours at intake (I7 slice 8)', () => {
  beforeEach(() => {
    w.now = QUIET_NOW;
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: {
        ...DEFAULT_QUIET_HOURS_BYPASS,
        notificationTypes: ['payment_received'],
        templateKeys: ['identity.otp'],
      },
      releases: [],
      holds: [],
    };
  });

  it('COM-09: flag on, inside the window: the invoice email is queued held until 07:00 IST (not_before, held_for), the decision says held, the in-app item is written at once', async () => {
    const out = await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(out).toEqual({ duplicate: false, notifications: 1, messages: 1, inApp: 1 });
    expect(w.notifications[0]?.decisions).toEqual([
      { channel: 'in_app', outcome: 'allowed', reason: null, heldUntil: null },
      { channel: 'email', outcome: 'held', reason: null, heldUntil: QUIET_END.toISOString() },
      { channel: 'whatsapp', outcome: 'skipped', reason: 'channel_disabled_property', heldUntil: null },
    ]);
    expect(w.messages[0]).toMatchObject({
      channel: 'email',
      status: 'queued',
      notBefore: QUIET_END,
      heldFor: 'quiet_hours',
    });
    expect(w.outbox[0]?.payload).toEqual({
      messageId: w.messages[0]!.id,
      channel: 'email',
      notBefore: QUIET_END.toISOString(),
    });
    expect(w.inApp).toHaveLength(1);
  });

  it('BR-COM-05 / OQ-325: a payment confirmation (receipt, paid-meanwhile) is queued to send at once', async () => {
    for (const [templateKey, eventId] of [
      ['receivables.receipt.issued', ID(9801)],
      ['receivables.payment.paid-meanwhile', ID(9802)],
    ] as const)
      await new IntakeService(quietDeps()).handle(
        invoiceRequest(
          { templateKey, idempotencyKey: eventId, data: { receiptId: ID(23), paymentId: ID(24) } },
          eventId,
        ),
      );
    expect(w.messages.length).toBeGreaterThan(0);
    for (const m of w.messages as HeldRow[])
      expect([m.templateKey, m.notBefore, m.heldFor]).toEqual([m.templateKey, null, undefined]);
  });

  it('COM-09 / Q-12: flag off: nothing is held, even with the property quiet hours on and now inside them', async () => {
    q.flag = false;
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(w.messages[0]).toMatchObject({ notBefore: null });
    expect(held()).toEqual([]);
    expect(w.notifications[0]?.decisions.map((d) => d.outcome)).toEqual(['allowed', 'allowed', 'skipped']);
  });

  it('COM-09: flag on but the property quiet hours off (or never set): nothing is held', async () => {
    q.setting = { enabled: false, start: '22:00', end: '07:00' };
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.setting = null;
    await new IntakeService(quietDeps()).handle(invoiceRequest({ idempotencyKey: ID(9803) }, ID(9803)));
    expect(w.messages.map((m) => m.notBefore)).toEqual([null, null]);
  });

  it('COM-09: outside the window (06:59 IST is inside, 07:00 IST is not) the email is queued to send at once', async () => {
    w.now = new Date('2026-12-15T01:29:00.000Z');
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    w.now = QUIET_END;
    await new IntakeService(quietDeps()).handle(invoiceRequest({ idempotencyKey: ID(9804) }, ID(9804)));
    expect(w.messages.map((m) => m.notBefore)).toEqual([QUIET_END, null]);
  });

  it('COM-09 / OQ-453: an invalid property timezone holds nothing and is counted; the notice is never lost', async () => {
    q.timeZone = 'Mars/Olympus';
    const out = await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(out.messages).toBe(1);
    expect(w.messages[0]).toMatchObject({ notBefore: null });
    expect(w.monitor.filter((m) => m.metric === QUIET_HOURS_TIMEZONE_INVALID)).toEqual([
      { metric: QUIET_HOURS_TIMEZONE_INVALID, attrs: { tenantId: TENANT, stage: 'intake' } },
    ]);
  });

  it('COM-09: a dues reminder raised inside the window is held on its external channels', async () => {
    await new IntakeService(quietDeps()).duesReminderDue({
      eventId: ID(9805),
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        requestKey: `dues-reminder:${INVOICE}:0`,
        invoiceId: INVOICE,
        dueDate: '2026-12-15',
        offsetDays: 0,
        memberId: MEMBER,
        unitId: UNIT,
        channel: null,
      },
    });
    expect(w.messages.map((m) => [m.channel, m.notBefore])).toEqual([['email', QUIET_END]]);
    expect(w.inApp).toHaveLength(1);
  });

  it('COM-09: a tenant-wide notice (no property, so no property window) is never held, and the flag is not read for it', async () => {
    w.staffHolders = [STAFF_A];
    await new IntakeService(quietDeps()).planLimitReached({
      eventId: ID(9806),
      tenantId: TENANT,
      payload: { usageMonth: '2026-12', limitCount: 10, totalCount: 10 },
    });
    expect(held()).toEqual([]);
    expect(w.reads).not.toContain('flags.quiet_hours');
  });
});

describe('COM-09 quiet hours at dispatch: held until the end, the send-time re-check and the release (I7 slice 8)', () => {
  beforeEach(() => {
    w.now = QUIET_NOW;
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: { notificationTypes: ['payment_received'], templateKeys: ['identity.otp'] },
      releases: [],
      holds: [],
    };
  });
  const dispatchOf = (m: MessageRow) =>
    new DispatchService(quietDeps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });

  it('COM-09: a held message is not sent before the window ends; the first sweep after 07:00 IST sends it once', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    expect(await dispatchOf(m)).toEqual({ status: 'skipped' });
    w.now = new Date(QUIET_END.getTime() - 60_000);
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 0 });
    expect(w.sendLog).toEqual([]);
    w.now = new Date(QUIET_END.getTime() + 60_000);
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 1 });
    expect(w.sendLog.map((s) => s.channel)).toEqual(['email']);
    expect(w.messages[0]).toMatchObject({ status: 'sent', attempts: 1 });
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 0 });
    expect(w.sendLog).toHaveLength(1);
  });

  it('COM-09 / OQ-451: a retry that falls due inside the window is re-held to the window end (no attempt spent, never dropped), then sent after it', async () => {
    w.now = new Date('2026-12-14T16:00:00.000Z'); // 21:30 IST: outside
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    w.nextResult.push({ ok: false, failure: 'transient', code: 'timeout' });
    expect(await dispatchOf(m)).toMatchObject({ status: 'retry' });
    w.now = QUIET_NOW;
    expect(await dispatchOf(m)).toEqual({ status: 'held', notBefore: QUIET_END });
    expect(w.messages[0]).toMatchObject({
      status: 'queued',
      attempts: 1,
      notBefore: QUIET_END,
      heldFor: 'quiet_hours',
    });
    expect(w.sendLog).toHaveLength(1);
    w.now = new Date(QUIET_END.getTime() + 60_000);
    await new DispatchService(quietDeps()).sweep(TENANT);
    expect(w.messages[0]).toMatchObject({ status: 'sent', attempts: 2 });
    expect(w.sendLog).toHaveLength(2);
  });

  it('COM-09 / OQ-451: a message queued just before the window and dispatched inside it is held, not sent', async () => {
    w.now = new Date('2026-12-14T16:29:00.000Z'); // 21:59 IST
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    w.now = new Date('2026-12-14T16:31:00.000Z'); // 22:01 IST
    expect(await dispatchOf(w.messages[0]!)).toEqual({ status: 'held', notBefore: QUIET_END });
    expect(w.sendLog).toEqual([]);
    expect(w.monitor.filter((x) => x.metric === 'quiet_hours_held')).toEqual([
      { metric: 'quiet_hours_held', attrs: { tenantId: TENANT, channel: 'email' } },
    ]);
  });

  it('BR-COM-05: the send-time re-check never holds a payment confirmation', async () => {
    w.now = new Date('2026-12-14T16:29:00.000Z');
    await new IntakeService(quietDeps()).handle(
      invoiceRequest({ templateKey: 'receivables.receipt.issued', data: { receiptId: ID(23) } }),
    );
    w.now = QUIET_NOW;
    expect((await dispatchOf(w.messages[0]!)).status).not.toBe('held');
    expect(q.holds).toEqual([]);
  });

  it('COM-09 / OQ-452: switching the flag off releases the held messages at the next sweep, inside the window; each is sent once', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.flag = false;
    w.now = new Date(QUIET_NOW.getTime() + 3 * 60_000);
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 1 });
    expect(q.releases).toEqual([{ kind: 'all' }]);
    expect(w.messages[0]).toMatchObject({ status: 'sent' });
    await new DispatchService(quietDeps()).sweep(TENANT);
    expect(w.sendLog).toHaveLength(1);
  });

  it('COM-09 / OQ-452: with the flag on, quiet hours switched off at the property release its held messages at the next sweep', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.setting = { enabled: false, start: '22:00', end: '07:00' };
    w.now = new Date(QUIET_NOW.getTime() + 3 * 60_000);
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 1 });
    expect(q.releases).toEqual([{ kind: 'not_enabled' }]);
    expect(w.sendLog).toHaveLength(1);
  });

  it('COM-09: while the window still applies, a released message (an edited window) is re-held by dispatch, not sent', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0] as HeldRow;
    Object.assign(m, { notBefore: QUIET_NOW, heldFor: null }); // as a settings edit leaves it
    w.now = new Date(QUIET_NOW.getTime() + 3 * 60_000);
    q.setting = { enabled: true, start: '23:00', end: '06:00' };
    await new DispatchService(quietDeps()).sweep(TENANT);
    expect(w.sendLog).toEqual([]);
    expect(w.messages[0]).toMatchObject({ status: 'queued', notBefore: new Date('2026-12-15T00:30:00.000Z') });
  });

  it('BR-COM-06: a held message is metered once, when it is sent (a hold is not a skip and counts nothing)', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    await dispatchOf(w.messages[0]!);
    expect([...w.usage.values()]).toEqual([]);
    w.now = new Date(QUIET_END.getTime() + 60_000);
    await new DispatchService(quietDeps()).sweep(TENANT);
    expect([...w.usage.values()]).toEqual([1]);
  });

  it('COM-09 / Q-12: without the quiet-hours ports (a composition binding none) dispatch and the sweep behave as before', async () => {
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(
      await new DispatchService(deps()).dispatch({
        tenantId: TENANT,
        propertyId: PROPERTY,
        messageId: w.messages[0]!.id,
      }),
    ).toMatchObject({
      status: 'sent',
    });
    expect(w.reads).not.toContain('flags.quiet_hours');
  });

  it('COM-09 / OQ-453: an invalid timezone at send time holds nothing and is counted (stage dispatch); the message is sent', async () => {
    w.now = new Date('2026-12-14T16:29:00.000Z');
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.timeZone = 'Mars/Olympus';
    w.now = QUIET_NOW;
    expect(await dispatchOf(w.messages[0]!)).toMatchObject({ status: 'sent' });
    expect(w.monitor.filter((m) => m.metric === QUIET_HOURS_TIMEZONE_INVALID).map((m) => m.attrs.stage)).toEqual([
      'dispatch',
    ]);
  });
});

// ---- I7 slice 8 fix pass (R56.3): the contract-tester proposals ----

describe('CT COM-09 / OQ-451 / OQ-452 the sweep counts and reports holds and releases', () => {
  beforeEach(() => {
    w.now = QUIET_NOW;
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: { notificationTypes: ['payment_received'], templateKeys: ['identity.otp'] },
      releases: [],
      holds: [],
    };
  });

  it('COM-09 / OQ-451: a message the sweep claims and dispatch holds again is not counted as dispatched', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    Object.assign(w.messages[0] as HeldRow, { notBefore: QUIET_NOW, heldFor: null }); // released by a settings edit
    w.now = new Date(QUIET_NOW.getTime() + 3 * 60_000);
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 0 });
    expect(q.holds).toHaveLength(1);
    expect(w.sendLog).toEqual([]);
  });

  it('NFR-13 / OQ-452: a release by the sweep is counted quiet_hours_released with its reason (flag_off, not_enabled); nothing freed counts nothing', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    w.now = new Date(QUIET_NOW.getTime() + 3 * 60_000);
    await new DispatchService(quietDeps()).sweep(TENANT); // flag on, quiet hours on: nothing freed
    expect(w.monitor.filter((x) => x.metric === 'quiet_hours_released')).toEqual([]);
    q.flag = false;
    await new DispatchService(quietDeps()).sweep(TENANT);
    expect(w.monitor.filter((x) => x.metric === 'quiet_hours_released')).toEqual([
      { metric: 'quiet_hours_released', attrs: { tenantId: TENANT, reason: 'flag_off' } },
    ]);
    await new IntakeService(quietDeps()).handle(invoiceRequest({ idempotencyKey: ID(9871) }, ID(9871)));
    q.flag = true;
    q.setting = { enabled: false, start: '22:00', end: '07:00' };
    w.now = new Date(QUIET_NOW.getTime() + 6 * 60_000);
    // The second notice was raised while the flag was off: nothing to free; hold one by hand as a stale hold of a switched-off property.
    Object.assign(w.messages.at(-1) as HeldRow, { notBefore: QUIET_END, heldFor: 'quiet_hours' });
    await new DispatchService(quietDeps()).sweep(TENANT);
    expect(w.monitor.filter((x) => x.metric === 'quiet_hours_released').map((x) => x.attrs.reason)).toEqual([
      'flag_off',
      'not_enabled',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 8 fix pass (R54, R55, R56, R57): the timed release, fail-safe reads, the setting lock and the property zone.
// ---------------------------------------------------------------------------------------------------------------------------

const RESCHEDULED = 'communications.message.rescheduled.v1';
const rescheduled = () => w.outbox.filter((e) => e.type === RESCHEDULED);

describe('R54 / COM-09 every hold, move and release schedules its own dispatch (the timed release)', () => {
  beforeEach(() => {
    w.now = QUIET_NOW;
    quietFault = { flag: false, bypass: false };
    settingReads = [];
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: { notificationTypes: ['payment_received'], templateKeys: ['identity.otp'] },
      releases: [],
      holds: [],
    };
  });

  it('R54: a hold at intake is scheduled by its message.queued.v1, which names the hold end (no second event)', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(w.outbox.map((e) => [e.type, e.payload])).toEqual([
      [
        CommunicationsEvents.MessageQueued,
        { messageId: w.messages[0]!.id, channel: 'email', notBefore: QUIET_END.toISOString() },
      ],
    ]);
    expect(CommunicationsEvents.MessageRescheduled).toBe(RESCHEDULED);
  });

  it('R54 / OQ-451 / O5: a re-hold at dispatch writes message.rescheduled.v1 at the window end and a queued -> queued quiet_hours event (COM-07 log), in the hold transaction', async () => {
    w.now = new Date('2026-12-14T16:29:00.000Z'); // 21:59 IST
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    w.now = new Date('2026-12-14T16:31:00.000Z'); // 22:01 IST
    expect(
      await new DispatchService(quietDeps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toEqual({ status: 'held', notBefore: QUIET_END });
    expect(rescheduled()).toEqual([
      {
        type: RESCHEDULED,
        tenantId: TENANT,
        propertyId: PROPERTY,
        aggregateId: m.id,
        payload: { messageId: m.id, channel: 'email', notBefore: QUIET_END.toISOString() },
      },
    ]);
    expect(w.events.filter((e) => e.messageId === m.id).map((e) => [e.fromStatus, e.toStatus, e.code])).toEqual([
      [null, 'queued', null],
      ['queued', 'queued', 'quiet_hours'],
    ]);
  });

  it('R54 / OQ-452: a release by the sweep (flag off) schedules each freed message now', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    await new IntakeService(quietDeps()).handle(invoiceRequest({ idempotencyKey: ID(9901) }, ID(9901)));
    q.flag = false;
    const at = new Date(QUIET_NOW.getTime() + 60_000);
    w.now = at;
    w.outbox = [];
    await new DispatchService(quietDeps()).sweep(TENANT, { limit: 0 });
    expect(rescheduled().map((e) => [e.propertyId, e.payload])).toEqual(
      w.messages.map((m) => [PROPERTY, { messageId: m.id, channel: 'email', notBefore: at.toISOString() }]),
    );
  });

  it('R54: a duplicate delayed dispatch of one message at the window end sends it once', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    w.now = QUIET_END;
    const d = new DispatchService(quietDeps());
    const job = () => d.dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    expect(await job()).toMatchObject({ status: 'sent' });
    expect(await job()).toEqual({ status: 'skipped' });
    expect(w.sendLog).toHaveLength(1);
  });
});

describe('R56 / BR-COM-05 the quiet-hours reads fail safe: counted, nothing held, nothing stalls', () => {
  beforeEach(() => {
    w.now = QUIET_NOW;
    quietFault = { flag: false, bypass: false };
    settingReads = [];
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: { notificationTypes: ['payment_received'], templateKeys: ['identity.otp'] },
      releases: [],
      holds: [],
    };
  });
  const metric = (name: string) => w.monitor.filter((x) => x.metric === name).map((x) => x.attrs);

  it('R56: a flag read failure at intake is counted (stage intake) and holds nothing; the notice is queued to send at once', async () => {
    quietFault.flag = true;
    expect((await new IntakeService(quietDeps()).handle(invoiceRequest())).messages).toBe(1);
    expect(w.messages[0]).toMatchObject({ notBefore: null });
    expect(metric(QUIET_HOURS_FLAG_UNAVAILABLE)).toEqual([{ tenantId: TENANT, stage: 'intake' }]);
  });

  it('R56: a flag read failure at dispatch is counted (stage dispatch) and holds nothing: the message is sent', async () => {
    quietFault.flag = true;
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    expect(
      await new DispatchService(quietDeps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id }),
    ).toMatchObject({ status: 'sent' });
    expect(metric(QUIET_HOURS_FLAG_UNAVAILABLE)).toContainEqual({ tenantId: TENANT, stage: 'dispatch' });
  });

  it('R56 / BR-COM-04: a flag read failure never aborts the sweep: the release is skipped that tick, due retries still go', async () => {
    w.now = new Date('2026-12-14T16:00:00.000Z'); // 21:30 IST: outside
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    w.nextResult.push({ ok: false, failure: 'transient', code: 'timeout' });
    await new DispatchService(quietDeps()).dispatch({ tenantId: TENANT, propertyId: PROPERTY, messageId: m.id });
    quietFault.flag = true;
    w.now = new Date('2026-12-14T16:10:00.000Z');
    expect(await new DispatchService(quietDeps()).sweep(TENANT)).toEqual({ dispatched: 1 });
    expect(q.releases).toEqual([]);
    expect(w.messages[0]).toMatchObject({ status: 'sent', attempts: 2 });
    expect(metric(QUIET_HOURS_FLAG_UNAVAILABLE)).toContainEqual({ tenantId: TENANT, stage: 'sweep' });
  });

  it('R56: a bypass-list read failure is counted (stage intake) and holds nothing; a receipt with an empty stored list is sent at once', async () => {
    quietFault.bypass = true;
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(w.messages[0]).toMatchObject({ notBefore: null });
    expect(metric(QUIET_HOURS_BYPASS_UNAVAILABLE)).toEqual([{ tenantId: TENANT, stage: 'intake' }]);
    quietFault.bypass = false;
    q.bypass = { notificationTypes: [], templateKeys: [] };
    await new IntakeService(quietDeps()).handle(
      invoiceRequest(
        { templateKey: 'receivables.receipt.issued', idempotencyKey: ID(9902), data: { receiptId: ID(23) } },
        ID(9902),
      ),
    );
    expect((w.messages as HeldRow[]).find((x) => x.templateKey === 'receivables.receipt.issued')).toMatchObject({
      notBefore: null,
    });
  });

  it('R56 / O2: a property with no facts at dispatch is counted quiet_hours_property_missing (not timezone_invalid) and nothing is held', async () => {
    w.now = new Date('2026-12-14T16:29:00.000Z');
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0]!;
    w.now = QUIET_NOW;
    const r = await new DispatchService({ ...quietDeps(), properties: { facts: async () => [] } }).dispatch({
      tenantId: TENANT,
      propertyId: PROPERTY,
      messageId: m.id,
    });
    expect(r.status).not.toBe('held');
    expect(q.holds).toEqual([]);
    expect(metric(QUIET_HOURS_PROPERTY_MISSING)).toEqual([{ tenantId: TENANT, stage: 'dispatch' }]);
    expect(metric(QUIET_HOURS_TIMEZONE_INVALID)).toEqual([]);
  });

  it('R56.2: with the flag on, intake reads the setting FOR SHARE (a concurrent window PUT waits for the hold to commit); flag off reads it as before', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(settingReads).toEqual([{ forShare: true }]);
    settingReads = [];
    q.flag = false;
    await new IntakeService(quietDeps()).handle(invoiceRequest({ idempotencyKey: ID(9903) }, ID(9903)));
    expect(settingReads).toEqual([null]);
  });
});

describe('R55 / OQ-454 a notice without a property is never held', () => {
  beforeEach(() => {
    w.now = QUIET_NOW;
    quietFault = { flag: false, bypass: false };
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: { notificationTypes: [], templateKeys: [] },
      releases: [],
      holds: [],
    };
  });

  it('OQ-454: the plan-limit notice (tenant-wide, no property window) is queued and sent at 23:30 IST, never held', async () => {
    w.staffHolders = [STAFF_A];
    await new IntakeService(quietDeps()).planLimitReached({
      eventId: ID(9904),
      tenantId: TENANT,
      payload: { usageMonth: '2026-12', limitCount: 10, totalCount: 10 },
    });
    expect(w.messages.length).toBeGreaterThan(0);
    for (const m of w.messages as HeldRow[]) {
      expect([m.notBefore, m.heldFor ?? null]).toEqual([null, null]);
      const r = await new DispatchService(quietDeps()).dispatch({
        tenantId: TENANT,
        propertyId: null,
        messageId: m.id,
      });
      expect(r.status).not.toBe('held');
    }
    expect(q.holds).toEqual([]);
  });
});

describe('R57 / COM-09 holds follow a change of the property timezone (tenancy.property.updated.v1)', () => {
  beforeEach(() => {
    w.now = QUIET_NOW; // 23:30 IST
    quietFault = { flag: false, bypass: false };
    q = {
      flag: true,
      setting: { enabled: true, start: '22:00', end: '07:00' },
      timeZone: 'Asia/Kolkata',
      bypass: { notificationTypes: [], templateKeys: [] },
      releases: [],
      holds: [],
    };
  });
  const changed = (eventId: string) =>
    new DispatchService(quietDeps()).propertyChanged({ eventId, tenantId: TENANT, propertyId: PROPERTY });

  it('R57: an eastward move (Asia/Kolkata to Asia/Tokyo: 03:00 JST) moves the hold earlier, to 07:00 JST, and schedules it', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    const m = w.messages[0] as HeldRow;
    expect(m.notBefore).toEqual(QUIET_END);
    q.timeZone = 'Asia/Tokyo';
    w.outbox = [];
    expect(await changed(ID(9910))).toEqual({ moved: 1 });
    const end = new Date('2026-12-14T22:00:00.000Z');
    expect(m).toMatchObject({ notBefore: end, heldFor: 'quiet_hours' });
    expect(rescheduled().map((e) => e.payload)).toEqual([
      { messageId: m.id, channel: 'email', notBefore: end.toISOString() },
    ]);
  });

  it('R57: a westward move (Asia/Kolkata to Asia/Dubai: 22:00 GST) moves the hold later, to 07:00 GST', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.timeZone = 'Asia/Dubai';
    expect(await changed(ID(9911))).toEqual({ moved: 1 });
    expect(w.messages[0]).toMatchObject({ notBefore: new Date('2026-12-15T03:00:00.000Z'), heldFor: 'quiet_hours' });
  });

  it('R57: a move to a zone where now is outside the window (Europe/London, 18:00 GMT) releases the hold now', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.timeZone = 'Europe/London';
    expect(await changed(ID(9912))).toEqual({ moved: 1 });
    expect(w.messages[0]).toMatchObject({ notBefore: QUIET_NOW, heldFor: null });
  });

  it('R57 / ADR-0006: the same event twice moves once (inbox); an update that keeps the zone moves nothing', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    expect(await changed(ID(9913))).toEqual({ moved: 0 });
    q.timeZone = 'Asia/Tokyo';
    expect(await changed(ID(9913))).toEqual({ moved: 0 });
    expect(w.inbox.has(`${TENANT}|${QUIET_HOURS_ZONE_CONSUMER}|${ID(9913)}`)).toBe(true);
    expect(w.messages[0]).toMatchObject({ notBefore: QUIET_END });
  });

  it('R57 / Q-12: flag off: the property update moves nothing and reads no setting (the sweep releases flag-off holds)', async () => {
    await new IntakeService(quietDeps()).handle(invoiceRequest());
    q.flag = false;
    q.timeZone = 'Asia/Tokyo';
    settingReads = [];
    expect(await changed(ID(9914))).toEqual({ moved: 0 });
    expect(settingReads).toEqual([]);
    expect(w.messages[0]).toMatchObject({ notBefore: QUIET_END, heldFor: 'quiet_hours' });
  });
});
