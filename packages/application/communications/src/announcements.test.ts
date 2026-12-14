import type { IdempotencyClaim, OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import type { AnnouncementStatus, AudienceSpec, ChannelKind, PreferenceEntry } from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANNOUNCEMENT_CHUNK_SIZE,
  ANNOUNCEMENT_FANOUT_CONSUMER,
  ANNOUNCEMENT_SEND_RESUME_AFTER_MINUTES,
  AnnouncementFanOut,
  AnnouncementScheduler,
  AnnouncementService,
  CommunicationsEvents,
  MyAnnouncementService,
  NoticeDeferred,
  resolveAudience,
  resolveNotices,
  type AnnouncementFanOutDeps,
  type AnnouncementServiceDeps,
  type CommunicationsAnnouncementTx,
  type CommunicationsScope,
  type StoredAnnouncement,
  type StoredAttachment,
} from './index';

/**
 * I7 slice 7 (COM-04, BR-COM-02, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336, OQ-338; I7.md "Announcements (COM-04)"):
 * announcements against in-memory ports. The fake store keeps every row under its tenant and property (the RLS of the real
 * store), counts open transactions (a published query read inside one is caught), and can fail the n-th transaction before it
 * writes (a crash between chunks). The clock is simulated (CLAUDE.md section 13). Synthetic data only.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const OTHER_TENANT = ID(2);
const PROPERTY = ID(3);
const OTHER_PROPERTY = ID(4);
const USER = ID(5);
const RESIDENT_USER = ID(6);
const NODE_TOWER_A = ID(10);
const NODE_FLOOR_A1 = ID(11);
const NODE_TOWER_B = ID(12);
const TYPE_FLAT = ID(13);
const TYPE_SHOP = ID(14);
const MEMBER = (n: number) => ID(200 + n);
const UNIT = (n: number) => ID(400 + n);
const meta: RequestMeta = { requestId: 'req-1', ip: null, userAgent: null };
/** 10:00 IST on 14-12-2026. */
const NOW = new Date('2026-12-14T04:30:00.000Z');
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXE = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

let seq = 9000;
const nextId = () => ID(++seq) as Uuid;

interface Member {
  id: string;
  tenantId: string;
  propertyId: string;
  name: string;
  email: string | null;
  mobile: string | null;
  status: string;
}
interface Unit {
  id: string;
  tenantId: string;
  propertyId: string;
  unitTypeId: string;
  ancestry: string[];
}
interface Occupancy {
  tenantId: string;
  propertyId: string;
  unitId: string;
  memberId: string;
  type: string;
  active: boolean;
}
interface Invoice {
  tenantId: string;
  propertyId: string;
  billToMemberId: string | null;
  dueDate: string;
  status: string;
}
interface Recipient {
  tenantId: string;
  propertyId: string;
  announcementId: string;
  memberId: string;
  notifiedAt: Date | null;
}
interface Row {
  tenantId: string;
  propertyId: string | null;
  [k: string]: unknown;
}

interface World {
  now: Date;
  openTx: number;
  txSeq: number;
  failAtTx: number | null;
  announcements: (StoredAnnouncement & { tenantId: string })[];
  attachments: (StoredAttachment & { tenantId: string; propertyId: string })[];
  recipients: Recipient[];
  notifications: Row[];
  messages: Row[];
  messageEvents: Row[];
  inApp: Row[];
  outbox: (OutboxEvent & { scope: string })[];
  audit: Record<string, unknown>[];
  denials: { permission: string }[];
  inbox: Set<string>;
  idem: Map<string, { hash: string; status: number | null; body: unknown }>;
  prefs: Map<string, PreferenceEntry[]>;
  consent: Set<string>;
  channelSettings: Map<string, ChannelKind[]>;
  members: Member[];
  units: Unit[];
  occupancies: Occupancy[];
  invoices: Invoice[];
  defaulterReads: { today: string; minDaysOverdue: number }[];
  propertyStatus: string;
  timezone: string;
  moduleOn: boolean;
  quotaExhausted: boolean;
  backfillDone: boolean;
  backfillScheduled: string[];
  stored: Map<string, { contentType: string; sizeBytes: number; prefix: Uint8Array }>;
  monitor: string[];
  publishedInsideTx: string[];
}
let w: World;

const tx0 = (): boolean => w.openTx === 0;
const published = (name: string) => {
  if (!tx0()) w.publishedInsideTx.push(name);
};

function txOf(scope: CommunicationsScope): CommunicationsAnnouncementTx {
  const tenantId = scope.tenantId!;
  const propertyId = scope.propertyId ?? null;
  const inScope = (r: { tenantId: string; propertyId: string | null }) =>
    r.tenantId === tenantId && (propertyId === null || r.propertyId === propertyId);
  const ann = () => w.announcements.filter(inScope);
  const replace = (next: StoredAnnouncement) => {
    w.announcements = w.announcements.map((a) => (a.id === next.id ? { ...next, tenantId } : a));
    return next;
  };
  return {
    announcements: {
      insert: async (row) => {
        const a = {
          ...row,
          tenantId,
          propertyId: propertyId!,
          status: 'draft' as const,
          scheduledAt: null,
          sendStartedAt: null,
          sentAt: null,
          cancelledAt: null,
          recipientsResolvedAt: null,
          recipientCount: null,
          createdBy: scope.userId ?? null,
          createdAt: w.now,
          updatedAt: w.now,
          version: 1,
        };
        w.announcements.push(a);
        return a;
      },
      get: async (id) => ann().find((a) => a.id === id) ?? null,
      getMany: async (ids) => ann().filter((a) => ids.includes(a.id)),
      page: async (filter, request) => {
        const all = ann()
          .filter((a) => !filter.status || a.status === filter.status)
          .sort((a, b) => (a.id < b.id ? 1 : -1));
        const start = request.cursor ? all.findIndex((a) => a.id === request.cursor) + 1 : 0;
        const items = all.slice(start, start + request.limit);
        return { items, nextCursor: start + request.limit < all.length ? (items.at(-1)?.id ?? null) : null };
      },
      updateContent: async (id, content, expectedVersion) => {
        const a = ann().find((x) => x.id === id);
        if (!a || a.version !== expectedVersion || a.status !== 'draft') return null;
        return replace({ ...a, ...content, version: a.version + 1, updatedAt: w.now });
      },
      transition: async (id, move, fields, expectedVersion) => {
        const a = ann().find((x) => x.id === id);
        if (!a || a.status !== move.from) return null;
        if (expectedVersion !== undefined && expectedVersion !== null && a.version !== expectedVersion) return null;
        return replace({ ...a, ...fields, status: move.to, version: a.version + 1, updatedAt: w.now });
      },
      markRecipientsResolved: async (id, count, at) => {
        const a = ann().find((x) => x.id === id);
        if (a && !a.recipientsResolvedAt) replace({ ...a, recipientsResolvedAt: at, recipientCount: count });
      },
      touch: async (id) => {
        const a = ann().find((x) => x.id === id);
        if (a) replace({ ...a, updatedAt: w.now });
      },
      dueScheduled: async (now, limit) =>
        ann()
          .filter((a) => a.status === 'scheduled' && a.scheduledAt && a.scheduledAt.getTime() <= now.getTime())
          .slice(0, limit),
      staleSending: async (before, limit) =>
        ann()
          .filter((a) => a.status === 'sending' && a.updatedAt.getTime() < before.getTime())
          .slice(0, limit),
      titles: async (ids) =>
        new Map(
          ann()
            .filter((a) => ids.includes(a.id))
            .map((a) => [a.id, a.title] as const),
        ),
    },
    announcementAttachments: {
      insert: async (row) =>
        void w.attachments.push({ ...row, tenantId, propertyId: propertyId!, confirmedAt: null, createdAt: w.now }),
      get: async (id, announcementId) =>
        w.attachments.find((x) => inScope(x) && x.id === id && x.announcementId === announcementId) ?? null,
      confirmedOf: async (ids) => {
        const out = new Map<string, StoredAttachment[]>();
        for (const x of w.attachments.filter((a) => inScope(a) && a.confirmedAt && ids.includes(a.announcementId)))
          out.set(x.announcementId, [...(out.get(x.announcementId) ?? []), x]);
        return out;
      },
      confirm: async (id, at) => {
        const x = w.attachments.find((a) => inScope(a) && a.id === id);
        if (!x || x.confirmedAt) return false;
        w.attachments = w.attachments.map((a) => (a === x ? { ...a, confirmedAt: at } : a));
        return true;
      },
    },
    announcementRecipients: {
      insertMany: async (announcementId, memberIds) => {
        let n = 0;
        for (const memberId of memberIds) {
          if (
            w.recipients.some(
              (r) => r.tenantId === tenantId && r.announcementId === announcementId && r.memberId === memberId,
            )
          )
            continue;
          w.recipients.push({ tenantId, propertyId: propertyId!, announcementId, memberId, notifiedAt: null });
          n += 1;
        }
        return n;
      },
      count: async (id) => w.recipients.filter((r) => inScope(r) && r.announcementId === id).length,
      pendingPeek: async (id, limit) =>
        w.recipients
          .filter((r) => inScope(r) && r.announcementId === id && !r.notifiedAt)
          .map((r) => r.memberId)
          .sort()
          .slice(0, limit),
      lockPending: async (id, memberIds) =>
        w.recipients
          .filter((r) => inScope(r) && r.announcementId === id && !r.notifiedAt && memberIds.includes(r.memberId))
          .map((r) => r.memberId),
      markNotified: async (id, memberIds, at) => {
        for (const r of w.recipients)
          if (inScope(r) && r.announcementId === id && memberIds.includes(r.memberId)) r.notifiedAt = at;
      },
      pendingCount: async (id) =>
        w.recipients.filter((r) => inScope(r) && r.announcementId === id && !r.notifiedAt).length,
      pageForMembers: async (memberIds, request) => {
        const ids = [
          ...new Set(
            w.recipients
              .filter((r) => r.tenantId === tenantId && memberIds.includes(r.memberId))
              .map((r) => r.announcementId),
          ),
        ].sort((a, b) => (a < b ? 1 : -1));
        const start = request.cursor ? ids.indexOf(request.cursor) + 1 : 0;
        const items = ids.slice(start, start + request.limit);
        return { items, nextCursor: start + request.limit < ids.length ? (items.at(-1) ?? null) : null };
      },
      isRecipient: async (id, memberIds) =>
        w.recipients.some((r) => r.tenantId === tenantId && r.announcementId === id && memberIds.includes(r.memberId)),
    },
    notifications: {
      insert: async (row) => {
        if (
          w.notifications.some(
            (n) =>
              n.tenantId === tenantId && n.sourceEventId === row.sourceEventId && n.recipientKey === row.recipientKey,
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
          w.messages.some(
            (m) =>
              m.tenantId === tenantId &&
              m.sourceEventId === row.sourceEventId &&
              m.recipientId === row.recipientId &&
              m.channel === row.channel,
          )
        )
          return false;
        w.messages.push({ ...row, tenantId });
        return true;
      },
      appendEvent: async (row) => void w.messageEvents.push({ ...row, tenantId, propertyId }),
    },
    inApp: {
      insert: async (row) => {
        if (
          w.inApp.some(
            (i) =>
              i.tenantId === tenantId && i.sourceEventId === row.sourceEventId && i.recipientId === row.recipientId,
          )
        )
          return false;
        w.inApp.push({ ...row, tenantId });
        return true;
      },
    },
    templates: { listVisible: async () => [] },
    revisionTexts: { currentOf: async () => new Map() },
    preferences: {
      entriesOf: async (recipients) =>
        new Map(recipients.map((r) => [`${r.kind}:${r.id}`, w.prefs.get(`${r.kind}:${r.id}`) ?? []] as const)),
    },
    consent: {
      consented: async (recipients) => new Set(recipients.filter((r) => w.consent.has(r.id)).map((r) => r.id)),
    },
    channelSettings: {
      get: async () => {
        const c = propertyId ? w.channelSettings.get(propertyId) : undefined;
        return c ? { id: ID(77), enabledChannels: c, version: 1, updatedAt: w.now } : null;
      },
    },
    inbox: {
      seen: async (consumer, eventId) => w.inbox.has(`${consumer}|${eventId}`),
      record: async (consumer, eventId) => void w.inbox.add(`${consumer}|${eventId}`),
    },
    outbox: { append: async (e) => void w.outbox.push({ ...e, scope: `${tenantId}|${propertyId}` }) },
    audit: { record: async (a) => void w.audit.push(a as unknown as Record<string, unknown>) },
    idempotency: {
      claim: async (c: IdempotencyClaim) => {
        const k = `${c.tenantId}|${c.actorId}|${c.key}`;
        const got = w.idem.get(k);
        if (got && got.hash !== c.requestHash) throw new Error('IDEMPOTENCY_KEY_REUSED');
        if (got && got.status !== null) return { kind: 'replay', status: got.status, body: got.body };
        w.idem.set(k, { hash: c.requestHash, status: null, body: null });
        return { kind: 'proceed' };
      },
      complete: async (c: IdempotencyClaim, r: { status: number; body: unknown }) =>
        void w.idem.set(`${c.tenantId}|${c.actorId}|${c.key}`, { hash: c.requestHash, status: r.status, body: r.body }),
    },
  };
}

const uow = {
  run: async <T>(scope: CommunicationsScope, fn: (tx: CommunicationsAnnouncementTx) => Promise<T>): Promise<T> => {
    w.txSeq += 1;
    if (w.failAtTx !== null && w.txSeq === w.failAtTx) throw new Error('crash: the worker died');
    // A rollback: the world as it was before the transaction comes back when the body throws.
    const snapshot = structuredClone({
      announcements: w.announcements,
      attachments: w.attachments,
      recipients: w.recipients,
      notifications: w.notifications,
      messages: w.messages,
      messageEvents: w.messageEvents,
      inApp: w.inApp,
      outbox: w.outbox,
      audit: w.audit,
      idem: w.idem,
    });
    w.openTx += 1;
    try {
      return await fn(txOf(scope));
    } catch (e) {
      Object.assign(w, snapshot);
      throw e;
    } finally {
      w.openTx -= 1;
    }
  },
};

const audienceDirectory = {
  units: {
    getUnitFacts: async (tenantId: string, propertyId: string) => {
      published('getUnitFacts');
      return w.units.filter((u) => u.tenantId === tenantId && u.propertyId === propertyId);
    },
  },
  members: {
    audienceMemberIds: async (input: {
      tenantId: string;
      propertyId: string;
      asOf: Date;
      filter:
        | { kind: 'property' }
        | { kind: 'units'; unitIds: readonly string[] }
        | { kind: 'occupancy_types'; occupancyTypes: readonly string[] };
      after: string | null;
      limit: number;
    }) => {
      published('audienceMemberIds');
      const live = (id: string) =>
        w.members.some(
          (m) =>
            m.id === id &&
            m.tenantId === input.tenantId &&
            m.propertyId === input.propertyId &&
            m.status !== 'archived',
        );
      const occ = w.occupancies.filter(
        (o) => o.tenantId === input.tenantId && o.propertyId === input.propertyId && o.active,
      );
      const f = input.filter;
      const ids =
        f.kind === 'property'
          ? w.members.filter((m) => live(m.id)).map((m) => m.id)
          : f.kind === 'units'
            ? occ.filter((o) => f.unitIds.includes(o.unitId)).map((o) => o.memberId)
            : occ.filter((o) => f.occupancyTypes.includes(o.type)).map((o) => o.memberId);
      const all = [...new Set(ids.filter(live))].sort().filter((id) => input.after === null || id > input.after);
      const items = all.slice(0, input.limit);
      return { items, next: all.length > items.length ? (items.at(-1) ?? null) : null };
    },
    activeMemberIds: async (input: { tenantId: string; propertyId: string; memberIds: readonly string[] }) => {
      published('activeMemberIds');
      return w.members
        .filter(
          (m) =>
            input.memberIds.includes(m.id) &&
            m.tenantId === input.tenantId &&
            m.propertyId === input.propertyId &&
            m.status !== 'archived',
        )
        .map((m) => m.id);
    },
  },
  defaulters: {
    defaulterMemberIds: async (input: {
      tenantId: string;
      propertyId: string;
      today: string;
      minDaysOverdue: number;
      after: string | null;
      limit: number;
    }) => {
      published('defaulterMemberIds');
      w.defaulterReads.push({ today: input.today, minDaysOverdue: input.minDaysOverdue });
      const d = new Date(`${input.today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - input.minDaysOverdue);
      const cutoff = d.toISOString().slice(0, 10);
      const ids = w.invoices
        .filter(
          (i) =>
            i.tenantId === input.tenantId &&
            i.propertyId === input.propertyId &&
            ['posted', 'partially_paid'].includes(i.status) &&
            i.dueDate <= cutoff &&
            i.billToMemberId,
        )
        .map((i) => i.billToMemberId as string);
      const all = [...new Set(ids)].sort().filter((id) => input.after === null || id > input.after);
      const items = all.slice(0, input.limit);
      return { items, next: all.length > items.length ? (items.at(-1) ?? null) : null };
    },
  },
};

const facts = async (tenantId: string, ids: readonly string[]) => {
  published('properties.facts');
  return tenantId === TENANT
    ? ids
        .filter((id) => id === PROPERTY || id === OTHER_PROPERTY)
        .map((id) => ({
          id,
          name: id === PROPERTY ? 'Green Meadows' : 'Meadows Club',
          status: w.propertyStatus,
          timezone: w.timezone,
          notificationTypes: ['announcement', 'invoice_posted', 'payment_received'],
        }))
    : [];
};

const directory = {
  getMembers: async (tenantId: string, propertyId: string, ids: readonly string[]) => {
    published('getMembers');
    return w.members.filter((m) => m.tenantId === tenantId && m.propertyId === propertyId && ids.includes(m.id));
  },
};

function serviceDeps(): AnnouncementServiceDeps {
  return {
    uow,
    denials: { recordDenied: async (d: { permission: string }) => void w.denials.push(d) } as never,
    ids: { next: nextId },
    clock: { now: () => w.now },
    properties: { facts },
    modules: { isEnabled: async () => w.moduleOn },
    plans: {
      enabledChannels: async () => ['in_app', 'email', 'whatsapp'],
      monthlyNotificationLimit: async () => null,
    },
    directory,
    quota: { isAnnouncementQuotaExhausted: async () => w.quotaExhausted },
    audience: audienceDirectory,
    storage: {
      presignUpload: async (input) => ({
        url: `https://uploads.invalid/${input.key}`,
        fields: { key: input.key },
        expiresAt: new Date(w.now.getTime() + input.expiresInSeconds * 1000).toISOString(),
      }),
      inspectObject: async (key) => {
        const o = w.stored.get(key);
        return o ? { contentType: o.contentType, sizeBytes: o.sizeBytes } : null;
      },
      readPrefix: async (key) => w.stored.get(key)?.prefix ?? null,
      presignDownload: async (key) => `https://downloads.invalid/${key}`,
    },
    memberOfUser: {
      memberIdForUser: async ({ userId, propertyId }) =>
        userId === RESIDENT_USER && propertyId === PROPERTY ? MEMBER(1) : null,
    },
  };
}

function fanOutDeps(over: Partial<AnnouncementFanOutDeps> = {}): AnnouncementFanOutDeps {
  const s = serviceDeps();
  return {
    uow,
    ids: s.ids,
    clock: s.clock,
    properties: s.properties,
    plans: s.plans,
    directory,
    audience: audienceDirectory,
    backfill: {
      isDone: async () => w.backfillDone,
      schedule: async (t: string) => void w.backfillScheduled.push(t),
    },
    monitor: { count: (m: string) => void w.monitor.push(m), alert: (m: string) => void w.monitor.push(`alert:${m}`) },
    ...over,
  };
}

const actor = (role: TenantRole, over: Partial<Actor> = {}): Actor => ({
  userId: USER,
  sessionId: ID(7),
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY } as Grant],
  ...over,
});
const admin = actor('TENANT_ADMIN');
const manager = actor('PROPERTY_MANAGER');
const resident = actor('CONSUMER', { userId: RESIDENT_USER });

const member = (n: number, over: Partial<Member> = {}): Member => ({
  id: MEMBER(n),
  tenantId: TENANT,
  propertyId: PROPERTY,
  name: `Synthetic Resident ${n}`,
  email: `resident${n}@example.test`,
  mobile: `+9199999${String(n).padStart(5, '0')}`,
  status: 'active',
  ...over,
});

beforeEach(() => {
  seq = 9000;
  w = {
    now: NOW,
    openTx: 0,
    txSeq: 0,
    failAtTx: null,
    announcements: [],
    attachments: [],
    recipients: [],
    notifications: [],
    messages: [],
    messageEvents: [],
    inApp: [],
    outbox: [],
    audit: [],
    denials: [],
    inbox: new Set(),
    idem: new Map(),
    prefs: new Map(),
    consent: new Set(),
    channelSettings: new Map([[PROPERTY, ['in_app', 'email', 'whatsapp']]]),
    members: [1, 2, 3, 4, 5].map((n) => member(n)),
    // Tower A > Floor A1 > units 1 and 2 (flats); Tower B > unit 3 (flat); unit 4 is a shop at Tower B; unit 5 has no node.
    units: [
      {
        id: UNIT(1),
        tenantId: TENANT,
        propertyId: PROPERTY,
        unitTypeId: TYPE_FLAT,
        ancestry: [NODE_TOWER_A, NODE_FLOOR_A1],
      },
      {
        id: UNIT(2),
        tenantId: TENANT,
        propertyId: PROPERTY,
        unitTypeId: TYPE_FLAT,
        ancestry: [NODE_TOWER_A, NODE_FLOOR_A1],
      },
      { id: UNIT(3), tenantId: TENANT, propertyId: PROPERTY, unitTypeId: TYPE_FLAT, ancestry: [NODE_TOWER_B] },
      { id: UNIT(4), tenantId: TENANT, propertyId: PROPERTY, unitTypeId: TYPE_SHOP, ancestry: [NODE_TOWER_B] },
      { id: UNIT(5), tenantId: TENANT, propertyId: PROPERTY, unitTypeId: TYPE_FLAT, ancestry: [] },
    ],
    occupancies: [
      { tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(1), memberId: MEMBER(1), type: 'owner', active: true },
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        unitId: UNIT(2),
        memberId: MEMBER(2),
        type: 'tenant_occupant',
        active: true,
      },
      { tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(3), memberId: MEMBER(3), type: 'owner', active: true },
      { tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(4), memberId: MEMBER(4), type: 'lessee', active: true },
      { tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(5), memberId: MEMBER(5), type: 'family', active: false },
    ],
    invoices: [],
    defaulterReads: [],
    propertyStatus: 'active',
    timezone: 'Asia/Kolkata',
    moduleOn: true,
    quotaExhausted: false,
    backfillDone: true,
    backfillScheduled: [],
    stored: new Map(),
    monitor: [],
    publishedInsideTx: [],
  };
});

const draftInput = (over: Record<string, unknown> = {}) => ({
  title: 'Water supply on Sunday',
  body: 'The water supply stops from 10:00 to 14:00 on Sunday for tank cleaning.',
  audience: { kind: 'property' } as unknown,
  channels: ['in_app', 'email', 'whatsapp'],
  ...over,
});

async function draft(over: Record<string, unknown> = {}) {
  const r = await new AnnouncementService(serviceDeps()).create(admin, PROPERTY, draftInput(over), meta);
  if (!r.ok) throw new Error(`draft: ${r.error.code}`);
  return r.value;
}

const idem = (key = 'send-key-0001') => ({ key, requestHash: `hash-${key}` });

async function sendNow(id: string, version: number, key = 'send-key-0001') {
  return new AnnouncementService(serviceDeps()).send(
    admin,
    PROPERTY,
    id,
    { version, scheduledAt: null, idempotency: idem(key) },
    meta,
  );
}

const fanOut = (over: Partial<AnnouncementFanOutDeps> = {}) => new AnnouncementFanOut(fanOutDeps(over));
const runFanOut = (id: string, over: Partial<AnnouncementFanOutDeps> = {}) =>
  fanOut(over).run({ tenantId: TENANT, propertyId: PROPERTY, announcementId: id, eventId: ID(8000) });

describe('OQ-338 / BR-ACC-01 announcement permissions', () => {
  it('OQ-338: the tenant admin, the property manager, the accountant and front desk create; the auditor and a consumer do not', async () => {
    const s = new AnnouncementService(serviceDeps());
    for (const role of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK'] as const)
      expect((await s.create(actor(role), PROPERTY, draftInput(), meta)).ok, role).toBe(true);
    for (const role of ['AUDITOR', 'CONSUMER'] as const) {
      const r = await s.create(actor(role), PROPERTY, draftInput(), meta);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ code: 'FORBIDDEN', details: [{ permission: 'announcement:create' }] });
    }
  });

  it('OQ-338: the auditor reads the staff list; a consumer never does (its announcement read is /me only)', async () => {
    await draft();
    const s = new AnnouncementService(serviceDeps());
    const audited = await s.list(actor('AUDITOR'), PROPERTY, { limit: 10 }, meta);
    expect(audited.ok && audited.value.items.length).toBe(1);
    const consumer = await s.list(resident, PROPERTY, { limit: 10 }, meta);
    expect(consumer.ok).toBe(false);
    if (!consumer.ok) expect(consumer.error.code).toBe('FORBIDDEN');
  });

  it('OQ-338: only the tenant admin and the property manager edit and cancel; the accountant and front desk send', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    for (const role of ['ACCOUNTANT', 'FRONT_DESK'] as const) {
      const u = await s.update(actor(role), PROPERTY, a.id, { version: a.version, title: 'Changed' }, meta);
      expect(u.ok || u.error).toMatchObject({ code: 'FORBIDDEN', details: [{ permission: 'announcement:update' }] });
      const c = await s.cancel(actor(role), PROPERTY, a.id, { version: a.version }, meta);
      expect(c.ok || c.error).toMatchObject({ code: 'FORBIDDEN', details: [{ permission: 'announcement:delete' }] });
    }
    const sent = await s.send(
      actor('FRONT_DESK'),
      PROPERTY,
      a.id,
      { version: a.version, scheduledAt: null, idempotency: idem() },
      meta,
    );
    expect(sent.ok && sent.value.body.status).toBe('sending');
  });

  it('BR-ACC-01: another tenant or property is 404 and the attempt is logged', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const foreign = actor('TENANT_ADMIN', {
      activeTenantId: OTHER_TENANT,
      grants: [{ role: 'TENANT_ADMIN', tenantId: OTHER_TENANT, propertyId: null }],
    });
    const r1 = await s.get(foreign, PROPERTY, a.id, meta);
    expect(r1.ok || r1.error.code).toBe('NOT_FOUND');
    const pm = actor('PROPERTY_MANAGER');
    const r2 = await s.get(pm, OTHER_PROPERTY, a.id, meta);
    expect(r2.ok || r2.error.code).toBe('NOT_FOUND');
    // In the right property, an id of another property's announcement is 404 too (RLS) and logged.
    const other = await new AnnouncementService(serviceDeps()).create(admin, OTHER_PROPERTY, draftInput(), meta);
    const r3 = await s.get(admin, PROPERTY, other.ok ? other.value.id : '', meta);
    expect(r3.ok || r3.error.code).toBe('NOT_FOUND');
    expect(w.denials.length).toBe(3);
    expect(w.denials.every((d) => d.permission === 'announcement:read')).toBe(true);
  });

  it('ORG-04: the communications module disabled is MODULE_DISABLED; an archived property refuses writes', async () => {
    w.moduleOn = false;
    const r = await new AnnouncementService(serviceDeps()).create(admin, PROPERTY, draftInput(), meta);
    expect(r.ok || r.error.code).toBe('MODULE_DISABLED');
    w.moduleOn = true;
    w.propertyStatus = 'archived';
    const a = await new AnnouncementService(serviceDeps()).create(admin, PROPERTY, draftInput(), meta);
    expect(a.ok || a.error.code).toBe('PROPERTY_ARCHIVED');
  });
});

describe('COM-04 the draft lifecycle', () => {
  it('COM-04: a draft is created at version 1, audited, with its audience and channels', async () => {
    const a = await draft({ audience: { kind: 'members', memberIds: [MEMBER(2), MEMBER(1)] }, channels: ['email'] });
    expect(a).toMatchObject({
      status: 'draft',
      version: 1,
      audience: { kind: 'members', memberIds: [MEMBER(1), MEMBER(2)] },
      channels: ['email'],
      attachments: [],
      scheduledAt: null,
    });
    expect(w.audit).toEqual([
      expect.objectContaining({
        action: 'communications.announcement.created',
        entityType: 'announcement',
        entityId: a.id,
      }),
    ]);
  });

  it('COM-04: validation: title, body, audience (one kind) and channels', async () => {
    const s = new AnnouncementService(serviceDeps());
    for (const bad of [
      { title: '' },
      { body: '' },
      { audience: { kind: 'tower' } },
      { audience: { kind: 'members', memberIds: [MEMBER(1)], unitTypeIds: [TYPE_FLAT] } },
      { channels: [] },
      { channels: ['sms'] },
    ]) {
      const r = await s.create(admin, PROPERTY, draftInput(bad), meta);
      expect(r.ok || r.error.code, JSON.stringify(bad)).toBe('VALIDATION_FAILED');
    }
  });

  it('COM-04: an edit needs the version read and a draft; it is audited', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const stale = await s.update(manager, PROPERTY, a.id, { version: 9, title: 'New title' }, meta);
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
    const ok = await s.update(manager, PROPERTY, a.id, { version: 1, title: 'New title' }, meta);
    expect(ok.ok && ok.value).toMatchObject({ title: 'New title', version: 2, body: a.body });
    expect(w.audit.at(-1)).toMatchObject({ action: 'communications.announcement.updated', entityId: a.id });
    await sendNow(a.id, 2);
    const late = await s.update(manager, PROPERTY, a.id, { version: 3, title: 'Too late' }, meta);
    expect(late.ok || late.error.code).toBe('INVALID_STATE');
  });

  it('API-08: the list is cursor-paged, newest first, and filters by status', async () => {
    const ids = [(await draft()).id, (await draft()).id, (await draft()).id];
    const s = new AnnouncementService(serviceDeps());
    const p1 = await s.list(admin, PROPERTY, { limit: 2 }, meta);
    expect(p1.ok && p1.value.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    const p2 = await s.list(admin, PROPERTY, { limit: 2, cursor: p1.ok ? p1.value.nextCursor! : '' }, meta);
    expect(p2.ok && p2.value.items.map((i) => i.id)).toEqual([ids[0]]);
    await sendNow(ids[0]!, 1);
    const sending = await s.list(admin, PROPERTY, { limit: 10, status: 'sending' }, meta);
    expect(sending.ok && sending.value.items.map((i) => i.id)).toEqual([ids[0]]);
  });
});

describe('COM-04 / OQ-327 audience resolution (published queries, between transactions)', () => {
  const resolve = (spec: AudienceSpec) =>
    resolveAudience({ audience: audienceDirectory }, TENANT, { id: PROPERTY, timezone: 'Asia/Kolkata' }, spec, NOW);

  it('COM-04: the whole property is every member not archived', async () => {
    w.members.push(member(6, { status: 'archived' }));
    expect(await resolve({ kind: 'property' })).toEqual([1, 2, 3, 4, 5].map(MEMBER));
  });

  it('COM-04: a structure node includes its descendants (the units under it, through their ancestry)', async () => {
    expect(await resolve({ kind: 'structure_nodes', structureNodeIds: [NODE_TOWER_A] })).toEqual([
      MEMBER(1),
      MEMBER(2),
    ]);
    expect(await resolve({ kind: 'structure_nodes', structureNodeIds: [NODE_FLOOR_A1] })).toEqual([
      MEMBER(1),
      MEMBER(2),
    ]);
    expect(await resolve({ kind: 'structure_nodes', structureNodeIds: [NODE_TOWER_B] })).toEqual([
      MEMBER(3),
      MEMBER(4),
    ]);
  });

  it('COM-04: unit types: the active occupants of units of those types (an ended occupancy is not)', async () => {
    expect(await resolve({ kind: 'unit_types', unitTypeIds: [TYPE_FLAT] })).toEqual([MEMBER(1), MEMBER(2), MEMBER(3)]);
    expect(await resolve({ kind: 'unit_types', unitTypeIds: [TYPE_SHOP] })).toEqual([MEMBER(4)]);
  });

  it('COM-04: occupancy types: the active occupancies of those types', async () => {
    expect(await resolve({ kind: 'occupancy_types', occupancyTypes: ['owner'] })).toEqual([MEMBER(1), MEMBER(3)]);
    expect(await resolve({ kind: 'occupancy_types', occupancyTypes: ['family'] })).toEqual([]);
  });

  it('OQ-327: defaulters on the property-local day: at the boundary of the minimum days', async () => {
    w.invoices = [
      { tenantId: TENANT, propertyId: PROPERTY, billToMemberId: MEMBER(1), dueDate: '2026-12-04', status: 'posted' },
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        billToMemberId: MEMBER(2),
        dueDate: '2026-12-05',
        status: 'partially_paid',
      },
      { tenantId: TENANT, propertyId: PROPERTY, billToMemberId: MEMBER(3), dueDate: '2026-11-01', status: 'paid' },
    ];
    expect(await resolve({ kind: 'defaulters', minDaysOverdue: 10 })).toEqual([MEMBER(1)]);
    expect(await resolve({ kind: 'defaulters', minDaysOverdue: 9 })).toEqual([MEMBER(1), MEMBER(2)]);
    // 04:30 UTC is 10:00 IST on 14-12; the local day is the one Receivables is asked about.
    expect(w.defaulterReads.at(-1)).toEqual({ today: '2026-12-14', minDaysOverdue: 9 });
  });

  it("COM-04: a member list keeps this property's members only (another property's member and an archived one are out)", async () => {
    w.members.push(member(7, { propertyId: OTHER_PROPERTY }), member(8, { status: 'archived' }));
    expect(await resolve({ kind: 'members', memberIds: [MEMBER(1), MEMBER(7), MEMBER(8)] })).toEqual([MEMBER(1)]);
  });

  it('COM-04: pages of a large property are all read (keyset), de-duplicated and sorted', async () => {
    w.members = Array.from({ length: 2600 }, (_, i) => member(1000 + i));
    const ids = await resolve({ kind: 'property' });
    expect(ids).toHaveLength(2600);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe('BR-COM-05 / COM-06 audience preview (counts only)', () => {
  it('BR-COM-05: counts per channel after opt-outs, consent and contacts; never a name', async () => {
    const a = await draft();
    w.prefs.set(`member:${MEMBER(1)}`, [{ type: 'announcement', channel: 'email', enabled: false }]);
    // WhatsApp is opt-in (OQ-330): member 2 chose it and consented; the others keep the default (off).
    w.prefs.set(`member:${MEMBER(2)}`, [{ type: 'announcement', channel: 'whatsapp', enabled: true }]);
    w.consent.add(MEMBER(2));
    w.members = w.members.map((m) => (m.id === MEMBER(3) ? { ...m, email: null } : m));
    const r = await new AnnouncementService(serviceDeps()).preview(admin, PROPERTY, a.id, meta);
    expect(r).toEqual({ ok: true, value: { recipients: 5, channels: { in_app: 5, email: 3, whatsapp: 1 } } });
    expect(JSON.stringify(r)).not.toContain('Synthetic');
    expect(w.publishedInsideTx).toEqual([]);
  });

  it('COM-04: an empty audience is 422 AUDIENCE_EMPTY', async () => {
    const a = await draft({ audience: { kind: 'occupancy_types', occupancyTypes: ['family'] } });
    const r = await new AnnouncementService(serviceDeps()).preview(admin, PROPERTY, a.id, meta);
    expect(r.ok || r.error.code).toBe('AUDIENCE_EMPTY');
  });

  it('OQ-338 (I7.md "Endpoints": the preview is announcement C): front desk previews; auditor and consumer are 403 FORBIDDEN', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    expect((await s.preview(actor('FRONT_DESK'), PROPERTY, a.id, meta)).ok).toBe(true);
    for (const role of ['AUDITOR', 'CONSUMER'] as const) {
      const r = await s.preview(actor(role), PROPERTY, a.id, meta);
      expect(r.ok || r.error.code, role).toBe('FORBIDDEN');
    }
  });
});

describe('COM-04 / OQ-336 send now or schedule (Idempotency-Key)', () => {
  it('COM-04: send now moves draft -> sending, writes send-requested in the same transaction and is audited', async () => {
    const a = await draft();
    const r = await sendNow(a.id, 1);
    expect(r.ok && r.value).toMatchObject({ status: 200, replayed: false, body: { status: 'sending', version: 2 } });
    expect(w.outbox).toEqual([
      expect.objectContaining({
        type: CommunicationsEvents.AnnouncementSendRequested,
        aggregateId: a.id,
        propertyId: PROPERTY,
        payload: { announcementId: a.id },
      }),
    ]);
    expect(w.audit.at(-1)).toMatchObject({ action: 'communications.announcement.send_requested', entityId: a.id });
  });

  it('ADR-0007: the same key replays the first answer and sends nothing again; another key is 409 INVALID_STATE', async () => {
    const a = await draft();
    const first = await sendNow(a.id, 1);
    const replay = await sendNow(a.id, 1);
    expect(replay.ok && replay.value).toMatchObject({ replayed: true, body: first.ok ? first.value.body : {} });
    const other = await sendNow(a.id, 1, 'send-key-0002');
    expect(other.ok || other.error.code).toBe('INVALID_STATE');
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.AnnouncementSendRequested)).toHaveLength(1);
  });

  it('COM-04: with scheduledAt: draft -> scheduled, no event yet; a past or too distant time is 400', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const past = await s.send(
      admin,
      PROPERTY,
      a.id,
      { version: 1, scheduledAt: new Date(NOW.getTime() - 60_000), idempotency: idem('k-past-000000001') },
      meta,
    );
    expect(past.ok || past.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'scheduledAt' }] });
    const at = new Date(NOW.getTime() + 3_600_000);
    const r = await s.send(admin, PROPERTY, a.id, { version: 1, scheduledAt: at, idempotency: idem() }, meta);
    expect(r.ok && r.value.body).toMatchObject({ status: 'scheduled', scheduledAt: at.toISOString() });
    expect(w.outbox).toEqual([]);
  });

  it('OQ-336: at 100% of the plan the send is 422 PLAN_LIMIT_REACHED and nothing changes', async () => {
    const a = await draft();
    w.quotaExhausted = true;
    const r = await sendNow(a.id, 1);
    expect(r.ok || r.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(w.announcements[0]!.status).toBe('draft');
    expect(w.outbox).toEqual([]);
  });

  it('COM-04: an empty audience at send is 422 AUDIENCE_EMPTY; a stale version 409', async () => {
    const empty = await draft({ audience: { kind: 'occupancy_types', occupancyTypes: ['family'] } });
    const r = await sendNow(empty.id, 1);
    expect(r.ok || r.error.code).toBe('AUDIENCE_EMPTY');
    const a = await draft();
    const stale = await sendNow(a.id, 7, 'send-key-0003');
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('OQ-335 cancel', () => {
  it('OQ-335: a draft or a scheduled announcement is cancelled (version checked, audited); a sending one is 409', async () => {
    const s = new AnnouncementService(serviceDeps());
    const d1 = await draft();
    const c1 = await s.cancel(manager, PROPERTY, d1.id, { version: 1 }, meta);
    expect(c1.ok && c1.value.status).toBe('cancelled');
    const d2 = await draft();
    await s.send(
      admin,
      PROPERTY,
      d2.id,
      { version: 1, scheduledAt: new Date(NOW.getTime() + 3_600_000), idempotency: idem() },
      meta,
    );
    const stale = await s.cancel(manager, PROPERTY, d2.id, { version: 1 }, meta);
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
    const c2 = await s.cancel(manager, PROPERTY, d2.id, { version: 2 }, meta);
    expect(c2.ok && c2.value).toMatchObject({ status: 'cancelled', version: 3 });
    expect(w.audit.filter((a) => a.action === 'communications.announcement.cancelled')).toHaveLength(2);
    const d3 = await draft();
    await sendNow(d3.id, 1, 'send-key-0009');
    const late = await s.cancel(manager, PROPERTY, d3.id, { version: 2 }, meta);
    expect(late.ok || late.error.code).toBe('INVALID_STATE');
  });
});

describe('OQ-326 / API-07 attachments', () => {
  const upload = (id: string, over: Record<string, unknown> = {}) =>
    new AnnouncementService(serviceDeps()).requestAttachmentUpload(
      admin,
      PROPERTY,
      id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png', ...over } as never,
      meta,
    );

  it('API-07: a signed upload under a UUID key (tenant, property, announcement, attachment); audited', async () => {
    const a = await draft();
    const r = await upload(a.id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.key).toBe(`announcements/${TENANT}/${PROPERTY}/${a.id}/${r.value.attachmentId}`);
    expect(r.value).toMatchObject({ maxBytes: 2048, url: expect.stringContaining(r.value.key) });
    expect(w.audit.at(-1)).toMatchObject({ action: 'communications.announcement.attachment_requested' });
  });

  it('OQ-326: the confirm step checks the stored object by its magic bytes; a missing object is 404', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const u = await upload(a.id);
    if (!u.ok) throw new Error('upload');
    const missing = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(missing.ok || missing.error.code).toBe('NOT_FOUND');
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: EXE });
    const renamed = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(renamed.ok || renamed.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'file' }] });
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    const good = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(good.ok && good.value).toMatchObject({
      id: u.value.attachmentId,
      fileName: 'map.png',
      contentType: 'image/png',
    });
    const again = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(again.ok).toBe(true);
    const read = await s.get(admin, PROPERTY, a.id, meta);
    expect(read.ok && read.value.attachments).toEqual([
      expect.objectContaining({ id: u.value.attachmentId, downloadUrl: `https://downloads.invalid/${u.value.key}` }),
    ]);
  });

  it('OQ-326: at most 3 confirmed files; only a draft takes files', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    for (let i = 0; i < 3; i += 1) {
      const u = await upload(a.id);
      if (!u.ok) throw new Error('upload');
      w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
      expect((await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta)).ok).toBe(true);
    }
    const fourth = await upload(a.id);
    expect(fourth.ok || fourth.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'attachments' }] });
    const big = await upload((await draft()).id, { sizeBytes: 5 * 1024 * 1024 + 1 });
    expect(big.ok || big.error.code).toBe('VALIDATION_FAILED');
    const sent = await draft();
    await sendNow(sent.id, 1, 'send-key-0011');
    const late = await upload(sent.id);
    expect(late.ok || late.error.code).toBe('INVALID_STATE');
  });
});

describe('COM-04 / BR-COM-02 / BR-COM-05 the fan-out', () => {
  async function sending(over: Record<string, unknown> = {}) {
    const a = await draft(over);
    const r = await sendNow(a.id, 1, `send-${a.id.slice(-8)}-key`);
    if (!r.ok) throw new Error(r.error.code);
    return a;
  }

  it('COM-04: recipients are resolved when sending starts, notified per channel, then the announcement is sent', async () => {
    const a = await sending({ channels: ['in_app', 'email'] });
    const out = await runFanOut(a.id);
    expect(out).toEqual({ kind: 'sent', recipients: 5, notified: 5 });
    expect(
      w.recipients
        .filter((r) => r.notifiedAt)
        .map((r) => r.memberId)
        .sort(),
    ).toEqual([1, 2, 3, 4, 5].map(MEMBER));
    expect(w.messages).toHaveLength(5);
    expect(w.messages.every((m) => m.channel === 'email' && m.sourceEventId === `announcement:${a.id}`)).toBe(true);
    expect(w.inApp).toHaveLength(5);
    expect(w.notifications).toHaveLength(5);
    expect(w.notifications[0]).toMatchObject({
      templateKey: 'communications.announcement',
      notificationType: 'announcement',
      data: { announcementId: a.id },
      sourceType: CommunicationsEvents.AnnouncementSendRequested,
    });
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.MessageQueued)).toHaveLength(5);
    expect(w.announcements[0]).toMatchObject({ status: 'sent', recipientCount: 5, sentAt: NOW });
    expect(w.inbox.has(`${ANNOUNCEMENT_FANOUT_CONSUMER}|${ID(8000)}`)).toBe(true);
    expect(w.publishedInsideTx).toEqual([]);
  });

  it('BR-COM-05: a member who opted out of announcement email gets no announcement email (in-app still)', async () => {
    w.prefs.set(`member:${MEMBER(2)}`, [{ type: 'announcement', channel: 'email', enabled: false }]);
    const a = await sending({ channels: ['in_app', 'email'] });
    await runFanOut(a.id);
    expect(w.messages.map((m) => m.recipientId)).not.toContain(MEMBER(2));
    expect(w.inApp.map((i) => i.recipientId)).toContain(MEMBER(2));
    const n = w.notifications.find((x) => x.recipientKey === `member:${MEMBER(2)}`);
    expect(n?.decisions).toEqual(
      expect.arrayContaining([expect.objectContaining({ channel: 'email', outcome: 'skipped', reason: 'opted_out' })]),
    );
  });

  it('BR-COM-02: a crash between chunks resumes from the last finished chunk with no duplicates', async () => {
    w.members = Array.from({ length: 23 }, (_, i) => member(100 + i));
    const a = await sending({ channels: ['email', 'whatsapp'] });
    for (const m of w.members) {
      w.consent.add(m.id);
      w.prefs.set(`member:${m.id}`, [{ type: 'announcement', channel: 'whatsapp', enabled: true }]);
    }
    w.txSeq = 0;
    // Transactions: 1 read, 2..4 recipients (chunks of 10), 5 resolved, then notify chunks; die at the second notify chunk.
    w.failAtTx = 8;
    await expect(runFanOut(a.id, { chunkSize: 10 })).rejects.toThrow('crash');
    expect(w.recipients).toHaveLength(23);
    const notifiedBefore = w.recipients.filter((r) => r.notifiedAt).length;
    expect(notifiedBefore).toBe(10);
    expect(w.messages).toHaveLength(20);
    w.failAtTx = null;
    const out = await runFanOut(a.id, { chunkSize: 10 });
    expect(out).toEqual({ kind: 'sent', recipients: 23, notified: 13 });
    expect(w.messages).toHaveLength(46);
    const keys = w.messages.map((m) => `${m.recipientId}|${m.channel}`);
    expect(new Set(keys).size).toBe(46);
  });

  it('COM-04: a duplicate trigger of a sent announcement does nothing; a draft, scheduled or cancelled one is not fanned out', async () => {
    const a = await sending();
    await runFanOut(a.id);
    const before = w.messages.length;
    expect(await runFanOut(a.id)).toEqual({ kind: 'not_sending', status: 'sent' });
    expect(w.messages.length).toBe(before);
    const d = await draft();
    expect(await runFanOut(d.id)).toEqual({ kind: 'not_sending', status: 'draft' });
    expect(await runFanOut(ID(9999))).toEqual({ kind: 'missing' });
  });

  it('R15 / OQ-360: before the tenant preference backfill is done, the fan-out defers (retried) and writes nothing', async () => {
    const a = await sending();
    w.backfillDone = false;
    await expect(runFanOut(a.id)).rejects.toBeInstanceOf(NoticeDeferred);
    expect(w.backfillScheduled).toEqual([TENANT]);
    expect(w.notifications).toEqual([]);
  });

  it('COM-04: the default chunk is bounded', () => {
    expect(ANNOUNCEMENT_CHUNK_SIZE).toBe(500);
  });
});

describe('COM-04 the scheduled send on the simulated clock (tenant job)', () => {
  const scheduler = () =>
    new AnnouncementScheduler({
      uow,
      clock: { now: () => w.now },
      properties: {
        properties: async (tenantId: string) =>
          tenantId === TENANT ? [{ id: PROPERTY, status: w.propertyStatus, timezone: 'Asia/Kolkata' }] : [],
      },
      modules: { isEnabled: async () => w.moduleOn },
      monitor: {
        count: (m: string) => void w.monitor.push(m),
        alert: (m: string) => void w.monitor.push(`alert:${m}`),
      },
    });

  async function scheduled(at: Date) {
    const a = await draft();
    const r = await new AnnouncementService(serviceDeps()).send(
      admin,
      PROPERTY,
      a.id,
      { version: 1, scheduledAt: at, idempotency: idem(`sched-${a.id.slice(-8)}-key`) },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    return a;
  }

  it('COM-04: fires at its time (not before), once; a cancelled one never fires', async () => {
    const at = new Date(NOW.getTime() + 30 * 60_000);
    const a = await scheduled(at);
    const c = await scheduled(at);
    await new AnnouncementService(serviceDeps()).cancel(admin, PROPERTY, c.id, { version: 2 }, meta);
    w.now = new Date(at.getTime() - 60_000);
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 0 });
    w.now = at;
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 1 });
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 0 });
    const fired = w.outbox.filter((e) => e.type === CommunicationsEvents.AnnouncementSendRequested);
    expect(fired.map((e) => e.aggregateId)).toEqual([a.id]);
    expect(w.announcements.find((x) => x.id === a.id)).toMatchObject({ status: 'sending', sendStartedAt: at });
    expect(w.announcements.find((x) => x.id === c.id)?.status).toBe('cancelled');
  });

  it('COM-04: a past-due one (the worker was down) is caught up at the next tick', async () => {
    const at = new Date(NOW.getTime() + 10 * 60_000);
    const a = await scheduled(at);
    w.now = new Date(at.getTime() + 2 * 86_400_000);
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 1 });
    expect(w.outbox.at(-1)).toMatchObject({ aggregateId: a.id });
  });

  it('R43 / OQ-403 pattern: a property whose module is disabled is skipped and fires once enabled again', async () => {
    const at = new Date(NOW.getTime() + 10 * 60_000);
    await scheduled(at);
    w.now = at;
    w.moduleOn = false;
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 0 });
    w.moduleOn = true;
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 1 });
  });

  it('COM-04: a sending fan-out that stopped is resumed after the resume delay, not before', async () => {
    const a = await draft();
    await sendNow(a.id, 1);
    expect(ANNOUNCEMENT_SEND_RESUME_AFTER_MINUTES).toBe(5);
    w.now = new Date(NOW.getTime() + 4 * 60_000);
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ resumed: 0 });
    w.now = new Date(NOW.getTime() + 6 * 60_000);
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ resumed: 1 });
    expect(w.outbox.filter((e) => e.aggregateId === a.id)).toHaveLength(2);
    // The resume marks progress, so the next tick does not resume it again.
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ resumed: 0 });
  });

  it('ORG-07: an archived property fires nothing', async () => {
    const at = new Date(NOW.getTime() + 10 * 60_000);
    await scheduled(at);
    w.now = at;
    w.propertyStatus = 'archived';
    expect(await scheduler().runTenant(TENANT)).toMatchObject({ fired: 0 });
  });
});

describe('BR-ACC-01 / COM-04 /me/announcements', () => {
  it('BR-ACC-01: a consumer reads only the announcements addressed to them; another is 404 (logged)', async () => {
    const mine = await draft({ audience: { kind: 'members', memberIds: [MEMBER(1)] } });
    const theirs = await draft({ audience: { kind: 'members', memberIds: [MEMBER(2)] } });
    await sendNow(mine.id, 1, 'send-key-mine01');
    await sendNow(theirs.id, 1, 'send-key-their1');
    await runFanOut(mine.id);
    await runFanOut(theirs.id);
    const me = new MyAnnouncementService(serviceDeps());
    const list = await me.list(resident, { limit: 10 }, meta);
    expect(list.ok && list.value.items.map((i) => i.id)).toEqual([mine.id]);
    const got = await me.get(resident, mine.id, meta);
    expect(got.ok && got.value).toMatchObject({ id: mine.id, title: mine.title, body: mine.body });
    const other = await me.get(resident, theirs.id, meta);
    expect(other.ok || other.error.code).toBe('NOT_FOUND');
    expect(w.denials).toHaveLength(1);
  });

  it('OQ-326: the detail carries signed downloads of the confirmed files', async () => {
    const a = await draft({ audience: { kind: 'members', memberIds: [MEMBER(1)] } });
    const s = new AnnouncementService(serviceDeps());
    const u = await s.requestAttachmentUpload(
      admin,
      PROPERTY,
      a.id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );
    if (!u.ok) throw new Error('upload');
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    await sendNow(a.id, 1);
    await runFanOut(a.id);
    const got = await new MyAnnouncementService(serviceDeps()).get(resident, a.id, meta);
    expect(got.ok && got.value.attachments).toEqual([
      expect.objectContaining({ fileName: 'map.png', downloadUrl: `https://downloads.invalid/${u.value.key}` }),
    ]);
  });

  it("ORG-04: the active property's communications module disabled is MODULE_DISABLED", async () => {
    w.moduleOn = false;
    const r = await new MyAnnouncementService(serviceDeps()).list(resident, { limit: 10 }, meta);
    expect(r.ok || r.error.code).toBe('MODULE_DISABLED');
  });
});

describe('COM-04 the notice renders the announcement title and link (dispatch facts)', () => {
  it('COM-04: resolveNotices reads the title through the bound title query', async () => {
    const A = ID(4242);
    const [resolved] = await resolveNotices(
      {
        properties: { facts },
        members: directory,
        staffNames: { displayNames: async () => new Map() },
        display: {
          invoices: async () => [],
          receipts: async () => [],
          payments: async () => [],
          bookings: async () => [],
          unitCodes: async () => new Map(),
          tenantName: async () => null,
        },
        webBaseUrl: 'https://app.example.test',
        announcementTitles: { titles: async (_t, _p, ids) => new Map(ids.map((id) => [id, 'Water supply'])) },
      },
      TENANT,
      [
        {
          propertyId: PROPERTY,
          recipient: { kind: 'member', id: MEMBER(1) },
          unitId: null,
          data: { announcementId: A },
        },
      ],
    );
    expect(resolved?.facts.announcementTitle).toBe('Water supply');
  });
});

/** Type witness: the statuses this file moves through. */
export const MOVED: readonly AnnouncementStatus[] = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'];
