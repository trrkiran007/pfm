import type { OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import { MAX_SEND_ATTEMPTS, type ChannelKind, type PreferenceEntry } from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CommunicationsEvents,
  DeliveryLogService,
  DispatchService,
  InAppCentreService,
  IntakeService,
  PLAN_LIMIT_NOTICE_CONSUMER,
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
  members: Map<string, { email: string | null; mobile: string | null; name: string }>;
  users: Map<string, { email: string | null; mobile: string | null }>;
  staffHolders: string[];
  backfills: string[];
  sendLog: { channel: string; to: string; ref: string; openTx: number }[];
  nextResult: SendAttemptResult[];
  monitor: { metric: string; attrs: Record<string, string> }[];
  alertsRaised: { name: string; attrs: Record<string, string> }[];
  mappings: StoredWhatsAppMapping[];
  staffConsent: Set<string>;
}

let w: World;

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
    inbox: {
      seen: async (c, e) => w.inbox.has(`${tenantId}|${c}|${e}`),
      record: async (c, e) => void w.inbox.add(`${tenantId}|${c}|${e}`),
    },
    outbox: { append: async (e) => void w.outbox.push(e) },
    audit: { record: async () => undefined },
    preferences: {
      get: async (r) => {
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
      consented: async (rs) => new Set(rs.filter((r) => w.consent.has(`${r.kind}:${r.id}`)).map((r) => r.id)),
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
      setStatus: async (id, status, f) =>
        patch(id, {
          status,
          claimedUntil: null,
          ...(f.providerMessageId !== undefined ? { providerMessageId: f.providerMessageId } : {}),
          ...(f.failureCode !== undefined ? { failureCode: f.failureCode } : {}),
          ...(f.maskedDestination !== undefined ? { maskedDestination: f.maskedDestination } : {}),
        }),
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
  send: async (m: { clientReference: string; to: string }) => {
    w.sendLog.push({ channel, to: m.to, ref: m.clientReference, openTx: w.openTx });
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
              return m ? [{ id, name: m.name, email: m.email, mobile: m.mobile, status: 'active' }] : [];
            }),
    },
    userContacts: {
      contacts: async (t, ids) =>
        new Map(t === TENANT ? ids.flatMap((id) => (w.users.has(id) ? [[id, w.users.get(id)!] as const] : [])) : []),
    },
    staffNames: { displayNames: async (_t, ids) => new Map(ids.map((id) => [id, 'Staff Example'] as const)) },
    staff: { withPermission: async () => w.staffHolders },
    consent: { hasConsent: async (_t, u) => w.staffConsent.has(u) },
    display: {
      invoices: async (_t, _p, ids) =>
        ids.includes(INVOICE)
          ? [
              {
                id: INVOICE,
                number: 'GM/2026-27/000042',
                totalMinor: '1250000',
                balanceMinor: '1250000',
                dueDate: '2026-12-15',
                unitId: UNIT,
              },
            ]
          : [],
      receipts: async () => [],
      payments: async () => [],
      bookings: async () => [],
      unitCodes: async (_t, _p, ids) => new Map(ids.includes(UNIT) ? [[UNIT, 'A-101'] as const] : []),
      tenantName: async () => 'Demo Estates',
    },
    email: sender('email'),
    whatsapp: sender('whatsapp'),
    backfill: { run: async (t) => void w.backfills.push(t) },
    monitor: {
      count: (metric, attrs) => void w.monitor.push({ metric, attrs: { ...attrs } }),
      alert: (name, attrs) => void w.alertsRaised.push({ name, attrs: { ...attrs } }),
    },
    webBaseUrl: 'https://app.propsquare.test',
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

  it('R15 / OQ-360: a member notice runs the tenant preference backfill before deciding; a staff-only notice does not', async () => {
    await new IntakeService(deps()).handle(invoiceRequest());
    expect(w.backfills).toEqual([TENANT]);
    w.staffHolders = [STAFF_A];
    await new IntakeService(deps()).handle(
      invoiceRequest({ recipient: { kind: 'user', userId: STAFF_A }, idempotencyKey: ID(88) }, ID(88)),
    );
    expect(w.backfills).toEqual([TENANT]);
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
