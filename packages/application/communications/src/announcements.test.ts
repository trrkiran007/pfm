import type { IdempotencyClaim, OutboxEvent, RequestMeta } from '@propsquare/application-kernel';
import type { AnnouncementStatus, AudienceSpec, ChannelKind, PreferenceEntry } from '@propsquare/domain-communications';
import type { Actor, Grant, TenantRole, Uuid } from '@propsquare/shared-kernel';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ANNOUNCEMENT_CHUNK_SIZE,
  ANNOUNCEMENT_FANOUT_CONSUMER,
  ANNOUNCEMENT_SEND_RESUME_AFTER_MINUTES,
  AnnouncementAttachmentPurge,
  AnnouncementFanOut,
  AnnouncementScheduler,
  AnnouncementService,
  StoredAudienceUnreadable,
  announcementAttachmentKey,
  announcementPendingAttachmentKey,
  resolveAudienceDetail,
  type AnnouncementSchedulerDeps,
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
  /** R48: the unit's primary member (the bill-to of a unit account); absent means primary. */
  primary?: boolean;
}
/** R48: a billable account is a unit's or a member's (exactly one). */
interface Account {
  id: string;
  tenantId: string;
  propertyId: string;
  unitId: string | null;
  memberId: string | null;
}
interface Invoice {
  tenantId: string;
  propertyId: string;
  accountId: string;
  dueDate: string;
  status: string;
}
interface Mapping {
  templateKey: string;
  providerTemplateName: string;
  variables: string[];
  approvalStatus: 'pending' | 'approved' | 'rejected';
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
  accounts: Account[];
  invoices: Invoice[];
  defaulterReads: { today: string; minDaysOverdue: number }[];
  occupantReads: number[];
  mappings: Mapping[];
  unreadable: Set<string>;
  copies: { from: string; to: string }[];
  deleted: string[];
  quotaAt: Date[];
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
          cancelReason: null,
          resumeCount: 0,
          createdBy: scope.userId ?? null,
          createdAt: w.now,
          updatedAt: w.now,
          version: 1,
        };
        w.announcements.push(a);
        return a;
      },
      get: async (id) => {
        if (w.unreadable.has(id) && ann().some((a) => a.id === id)) throw new StoredAudienceUnreadable(id);
        return ann().find((a) => a.id === id) ?? null;
      },
      getMany: async (ids) => ann().filter((a) => ids.includes(a.id)),
      page: async (filter, request) => {
        const all = ann()
          .filter((a) => !filter.status || a.status === filter.status)
          .sort((a, b) => (a.id < b.id ? 1 : -1));
        const start = request.cursor ? all.findIndex((a) => a.id === request.cursor) + 1 : 0;
        const items = all.slice(start, start + request.limit);
        return { items, nextCursor: start + request.limit < all.length ? (items.at(-1)?.id ?? null) : null };
      },
      updateContent: async (id, content, expectedVersion, scheduledAt) => {
        const a = ann().find((x) => x.id === id);
        if (!a || a.version !== expectedVersion || (a.status !== 'draft' && a.status !== 'scheduled')) return null;
        return replace({
          ...a,
          ...content,
          ...(scheduledAt && a.status === 'scheduled' ? { scheduledAt } : {}),
          version: a.version + 1,
          updatedAt: w.now,
        });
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
          .filter(
            (a) =>
              a.status === 'scheduled' &&
              a.scheduledAt &&
              a.scheduledAt.getTime() <= now.getTime() &&
              a.resumeCount <= 5,
          )
          .slice(0, limit)
          .map((a) => ({ id: a.id, scheduledAt: a.scheduledAt!, version: a.version })),
      staleSending: async (before, limit, maxResumes) =>
        ann()
          .filter(
            (a) =>
              a.status === 'sending' &&
              a.updatedAt.getTime() < before.getTime() &&
              (maxResumes === undefined || a.resumeCount <= maxResumes),
          )
          .slice(0, limit)
          .map((a) => ({ id: a.id, tenantId, propertyId: a.propertyId, resumeCount: a.resumeCount })),
      recordResume: async (id) => {
        const a = ann().find((x) => x.id === id);
        if (a) replace({ ...a, resumeCount: a.resumeCount + 1, updatedAt: w.now });
      },
      stopResuming: async (id, cap) => {
        const a = w.announcements.find((x) => x.id === id && x.tenantId === tenantId);
        if (a) w.announcements = w.announcements.map((x) => (x === a ? { ...x, resumeCount: cap + 1 } : x));
      },
      bumpVersion: async (id) => {
        const a = ann().find((x) => x.id === id);
        if (a) replace({ ...a, version: a.version + 1, updatedAt: w.now });
      },
      titles: async (ids) =>
        new Map(
          ann()
            .filter((a) => ids.includes(a.id))
            .map((a) => [a.id, a.title] as const),
        ),
    },
    announcementAttachments: {
      insert: async (row) =>
        void w.attachments.push({
          ...row,
          tenantId,
          propertyId: propertyId!,
          confirmedAt: null,
          expiredAt: null,
          createdAt: w.now,
        }),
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
        if (!x || x.confirmedAt || x.expiredAt) return false;
        w.attachments = w.attachments.map((a) => (a === x ? { ...a, confirmedAt: at } : a));
        return true;
      },
      pendingCount: async (announcementId) =>
        w.attachments.filter((a) => inScope(a) && a.announcementId === announcementId && !a.confirmedAt && !a.expiredAt)
          .length,
      expiredPending: async (before, limit) =>
        w.attachments
          .filter((a) => inScope(a) && !a.confirmedAt && !a.expiredAt && a.createdAt.getTime() < before.getTime())
          .slice(0, limit),
      expire: async (id, at) => {
        const x = w.attachments.find((a) => inScope(a) && a.id === id);
        if (!x || x.confirmedAt || x.expiredAt) return false;
        w.attachments = w.attachments.map((a) => (a === x ? { ...a, expiredAt: at } : a));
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
    whatsappMappings: { list: async () => w.mappings.map((m) => ({ ...m })) as never },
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
  // R48: Receivables answers the overdue accounts (ids and their party); Residency the primary member of a unit account.
  defaulters: {
    defaulterAccounts: async (input: {
      tenantId: string;
      propertyId: string;
      today: string;
      minDaysOverdue: number;
      after: string | null;
      limit: number;
    }) => {
      published('defaulterAccounts');
      w.defaulterReads.push({ today: input.today, minDaysOverdue: input.minDaysOverdue });
      const d = new Date(`${input.today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - input.minDaysOverdue);
      const cutoff = d.toISOString().slice(0, 10);
      const overdue = new Set(
        w.invoices
          .filter(
            (i) =>
              i.tenantId === input.tenantId &&
              i.propertyId === input.propertyId &&
              ['posted', 'partially_paid'].includes(i.status) &&
              i.dueDate <= cutoff,
          )
          .map((i) => i.accountId),
      );
      const all = w.accounts
        .filter((a) => overdue.has(a.id))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .filter((a) => input.after === null || a.id > input.after);
      const items = all.slice(0, input.limit).map((a) => ({ accountId: a.id, unitId: a.unitId, memberId: a.memberId }));
      return { items, next: all.length > items.length ? (items.at(-1)?.accountId ?? null) : null };
    },
  },
  occupants: {
    getPrimaryOccupants: async (tenantId: string, propertyId: string, unitIds: readonly string[]) => {
      published('getPrimaryOccupants');
      w.occupantReads.push(unitIds.length);
      return w.occupancies
        .filter(
          (o) =>
            o.tenantId === tenantId &&
            o.propertyId === propertyId &&
            unitIds.includes(o.unitId) &&
            o.active &&
            o.primary !== false,
        )
        .map((o) => ({ unitId: o.unitId, memberId: o.memberId }));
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
    quota: {
      isAnnouncementQuotaExhausted: async (_t: string, at: Date) => {
        w.quotaAt.push(at);
        return w.quotaExhausted;
      },
    },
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
      copyObject: async (from, to) => {
        w.copies.push({ from, to });
        const o = w.stored.get(from);
        if (!o) throw new Error('NoSuchKey');
        w.stored.set(to, { ...o });
      },
      deleteObject: async (key) => {
        w.deleted.push(key);
        w.stored.delete(key);
      },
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

function schedulerDeps(over: Partial<AnnouncementSchedulerDeps> = {}): AnnouncementSchedulerDeps {
  const s = serviceDeps();
  return {
    uow,
    clock: s.clock,
    properties: {
      properties: async (tenantId: string) =>
        tenantId === TENANT ? [{ id: PROPERTY, status: w.propertyStatus, timezone: w.timezone }] : [],
    },
    modules: { isEnabled: async () => w.moduleOn },
    monitor: {
      count: (m: string) => void w.monitor.push(m),
      alert: (m: string) => void w.monitor.push(`alert:${m}`),
    },
    quota: s.quota,
    audience: audienceDirectory,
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
    accounts: [],
    invoices: [],
    defaulterReads: [],
    occupantReads: [],
    // R46: the harness's WhatsApp is ready (the linked v2 mapping approved) unless a test says otherwise.
    mappings: [
      {
        templateKey: 'communications.announcement',
        providerTemplateName: 'ps_communications_announcement',
        variables: ['property.name', 'announcement.title'],
        approvalStatus: 'approved',
      },
      {
        templateKey: 'communications.announcement',
        providerTemplateName: 'ps_communications_announcement_v2',
        variables: ['property.name', 'announcement.title', 'announcement.link'],
        approvalStatus: 'approved',
      },
    ],
    unreadable: new Set(),
    copies: [],
    deleted: [],
    quotaAt: [],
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
      // A15 (R49, OQ-423): another user than the author (an author holding announcement:create edits their own draft).
      const other = actor(role, { userId: ID(15) });
      const u = await s.update(other, PROPERTY, a.id, { version: a.version, title: 'Changed' }, meta);
      expect(u.ok || u.error).toMatchObject({ code: 'FORBIDDEN', details: [{ permission: 'announcement:update' }] });
      const c = await s.cancel(other, PROPERTY, a.id, { version: a.version }, meta);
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
    // A15 (R48): the defaulters are overdue accounts; these three are member accounts (their member is the bill-to).
    w.accounts = [1, 2, 3].map((n) => ({
      id: ID(600 + n),
      tenantId: TENANT,
      propertyId: PROPERTY,
      unitId: null,
      memberId: MEMBER(n),
    }));
    w.invoices = [
      { tenantId: TENANT, propertyId: PROPERTY, accountId: ID(601), dueDate: '2026-12-04', status: 'posted' },
      { tenantId: TENANT, propertyId: PROPERTY, accountId: ID(602), dueDate: '2026-12-05', status: 'partially_paid' },
      { tenantId: TENANT, propertyId: PROPERTY, accountId: ID(603), dueDate: '2026-11-01', status: 'paid' },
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
    // A15 (R50 M1, OQ-422): the upload goes to the pending key; the final key is written only by the confirm's copy.
    expect(r.value.key).toBe(`announcements-pending/${TENANT}/${PROPERTY}/${a.id}/${r.value.attachmentId}`);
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
    // A15 (R50 M1): downloads sign the final key, never the pending one.
    const finalKey = announcementAttachmentKey(TENANT, PROPERTY, a.id, u.value.attachmentId);
    expect(read.ok && read.value.attachments).toEqual([
      expect.objectContaining({ id: u.value.attachmentId, downloadUrl: `https://downloads.invalid/${finalKey}` }),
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
  const scheduler = () => new AnnouncementScheduler(schedulerDeps());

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
    // A15 (R47, OQ-435): caught up within 24 hours of its time (2 days late is now cancelled too_late, tested below).
    w.now = new Date(at.getTime() + 23 * 3_600_000);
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
    // A15 (R50 m5): the confirm bumped the version to 2.
    await sendNow(a.id, 2);
    await runFanOut(a.id);
    const got = await new MyAnnouncementService(serviceDeps()).get(resident, a.id, meta);
    // A15 (R50 M1): the final key.
    const finalKey = announcementAttachmentKey(TENANT, PROPERTY, a.id, u.value.attachmentId);
    expect(got.ok && got.value.attachments).toEqual([
      expect.objectContaining({ fileName: 'map.png', downloadUrl: `https://downloads.invalid/${finalKey}` }),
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

// ---------------------------------------------------------------------------------------------------------------------------
// Contract-test proposals (I7 slice 7, CT). Target: packages/application/communications/src/announcements.test.ts (append).
// Kills the application survivors listed in mutants.md.
// ---------------------------------------------------------------------------------------------------------------------------
describe('CT COM-04 / BR-ACC-01 AnnouncementService additions', () => {
  it('BR-ACC-01: a property facts answer for another property than the one asked is 404 (logged), never served', async () => {
    const s = new AnnouncementService({
      ...serviceDeps(),
      properties: { facts: async (t: string) => facts(t, [OTHER_PROPERTY]) },
    });
    const r = await s.create(admin, PROPERTY, draftInput(), meta);
    expect(r.ok || r.error.code).toBe('NOT_FOUND');
    expect(w.announcements).toEqual([]);
    expect(w.denials.length).toBeGreaterThan(0);
  });

  const ctUpload = (id: string) =>
    new AnnouncementService(serviceDeps()).requestAttachmentUpload(
      admin,
      PROPERTY,
      id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );

  // Adapted (R50 M1, OQ-422): at most 3 requests wait for their confirm, so the fourth is requested once two are confirmed.
  it('OQ-326: four files requested, the fourth while one still waits: the fourth confirm is refused (at most 3 confirmed)', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const ups: { attachmentId: string; key: string }[] = [];
    const request = async () => {
      const u = await ctUpload(a.id);
      if (!u.ok) throw new Error('upload');
      w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
      ups.push(u.value);
    };
    for (let i = 0; i < 3; i += 1) await request();
    for (const u of ups.slice(0, 2))
      expect((await s.confirmAttachment(admin, PROPERTY, a.id, u.attachmentId, meta)).ok).toBe(true);
    await request();
    expect((await s.confirmAttachment(admin, PROPERTY, a.id, ups[2]!.attachmentId, meta)).ok).toBe(true);
    const fourth = await s.confirmAttachment(admin, PROPERTY, a.id, ups[3]!.attachmentId, meta);
    expect(fourth.ok || fourth.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'attachments' }] });
    expect(w.attachments.filter((x) => x.confirmedAt).length).toBe(3);
  });

  it('OQ-326: confirming an already confirmed file again after the send is the same answer (idempotent), not INVALID_STATE', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const u = await ctUpload(a.id);
    if (!u.ok) throw new Error('upload');
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    const first = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(first.ok).toBe(true);
    // Adapted (R50 m5): the confirm bumped the version to 2, so the send is at 2.
    expect((await sendNow(a.id, 2, 'ct-send-conf-01')).ok).toBe(true);
    const again = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(again.ok && again.value).toEqual(first.ok && first.value);
  });

  it('OQ-326: a send that lands between the object check and the row lock wins: the file is not confirmed (INVALID_STATE)', async () => {
    const a = await draft();
    const u = await ctUpload(a.id);
    if (!u.ok) throw new Error('upload');
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    const deps = serviceDeps();
    const racing = new AnnouncementService({
      ...deps,
      storage: {
        ...deps.storage,
        readPrefix: async (key: string, n: number) => {
          await sendNow(a.id, 1, 'ct-send-race-01');
          return deps.storage.readPrefix(key, n);
        },
      },
    });
    const r = await racing.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(r.ok || r.error.code).toBe('INVALID_STATE');
    expect(w.attachments.find((x) => x.id === u.value.attachmentId)?.confirmedAt).toBeNull();
  });

  it('COM-04: a structure node or unit type with no unit resolves to nobody, never the whole property', async () => {
    const resolveCt = (spec: AudienceSpec) =>
      resolveAudience({ audience: audienceDirectory }, TENANT, { id: PROPERTY, timezone: 'Asia/Kolkata' }, spec, NOW);
    const UNKNOWN = ID(7777);
    expect(await resolveCt({ kind: 'structure_nodes', structureNodeIds: [UNKNOWN] })).toEqual([]);
    expect(await resolveCt({ kind: 'unit_types', unitTypeIds: [UNKNOWN] })).toEqual([]);
  });

  it('OQ-326: the signed upload is bounded by the declared size, not the 5 MB maximum', async () => {
    const seen: number[] = [];
    const deps = serviceDeps();
    const s = new AnnouncementService({
      ...deps,
      storage: {
        ...deps.storage,
        presignUpload: async (input: Parameters<typeof deps.storage.presignUpload>[0]) => {
          seen.push(input.maxBytes);
          return deps.storage.presignUpload(input);
        },
      },
    });
    const a = await draft();
    const u = await s.requestAttachmentUpload(
      admin,
      PROPERTY,
      a.id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );
    expect(u.ok).toBe(true);
    expect(seen).toEqual([2048]);
  });

  // resolveAudience over published queries that answer unsorted, duplicated or paged ids (the use case owns the final shape).
  const ctId = (n: number) => `0196f3e4-5555-7aaa-8bbb-${String(n).padStart(12, '0')}`;
  function ctAudience(opts: { defaulters?: string[]; archived?: Set<string>; members?: string[] } = {}) {
    const todays: string[] = [];
    const activeCalls: number[] = [];
    const deps = {
      audience: {
        units: { getUnitFacts: async () => [] },
        members: {
          audienceMemberIds: async () => ({ items: opts.members ?? [], next: null }),
          activeMemberIds: async (input: { memberIds: readonly string[] }) => {
            activeCalls.push(input.memberIds.length);
            return input.memberIds.filter((id) => !opts.archived?.has(id));
          },
        },
        // Adapted (R48): the defaulters are member accounts whose member is the bill-to (account id = member id here).
        defaulters: {
          defaulterAccounts: async (input: { today: string; after: string | null; limit: number }) => {
            todays.push(input.today);
            const all = (opts.defaulters ?? []).filter((id) => input.after === null || id > input.after);
            const items = all.slice(0, input.limit);
            return {
              items: items.map((id) => ({ accountId: id, unitId: null, memberId: id })),
              next: all.length > items.length ? (items.at(-1) ?? null) : null,
            };
          },
        },
        occupants: { getPrimaryOccupants: async () => [] },
      },
    };
    return { deps: deps as never, todays, activeCalls };
  }
  const PROP_IST = { id: PROPERTY, timezone: 'Asia/Kolkata' };

  it('OQ-327: a defaulter whose bill-to member is archived is not in the audience (bill-to passes the active check)', async () => {
    const { deps } = ctAudience({ defaulters: [ctId(1), ctId(2)], archived: new Set([ctId(2)]) });
    expect(await resolveAudience(deps, TENANT, PROP_IST, { kind: 'defaulters', minDaysOverdue: 1 }, NOW)).toEqual([
      ctId(1),
    ]);
  });

  it('BR-MNY-06 / OQ-327: the defaulters day is the property day (IST), not the UTC day', async () => {
    const { deps, todays } = ctAudience({ defaulters: [ctId(1)] });
    await resolveAudience(
      deps,
      TENANT,
      PROP_IST,
      { kind: 'defaulters', minDaysOverdue: 1 },
      new Date('2026-12-14T20:00:00.000Z'),
    );
    expect(todays).toEqual(['2026-12-15']);
  });

  it('COM-04: more defaulters than one page are all checked, page by page, once each', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => ctId(i + 1));
    const { deps, activeCalls } = ctAudience({ defaulters: many });
    const out = await resolveAudience(deps, TENANT, PROP_IST, { kind: 'defaulters', minDaysOverdue: 1 }, NOW);
    expect(out).toEqual(many);
    expect(activeCalls).toEqual([1000, 500]);
  });

  it('COM-04: the audience is de-duplicated and ascending whatever order the published query answers in', async () => {
    const { deps } = ctAudience({ members: [ctId(3), ctId(1), ctId(3), ctId(2)] });
    expect(await resolveAudience(deps, TENANT, PROP_IST, { kind: 'property' }, NOW)).toEqual([
      ctId(1),
      ctId(2),
      ctId(3),
    ]);
  });

  it('COM-04: one failing property never stops the others; the tick then fails so the queue retries it', async () => {
    const a = await draft();
    const at = new Date(NOW.getTime() + 10 * 60_000);
    const r = await new AnnouncementService(serviceDeps()).send(
      admin,
      PROPERTY,
      a.id,
      { version: 1, scheduledAt: at, idempotency: idem('ct-sched-fail-1') },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    w.now = at;
    // Adapted (R47): the job also re-checks the plan and the audience at fire time (schedulerDeps binds them).
    const job = new AnnouncementScheduler({
      ...schedulerDeps(),
      properties: {
        properties: async () => [
          { id: OTHER_PROPERTY, status: 'active', timezone: 'Asia/Kolkata' },
          { id: PROPERTY, status: 'active', timezone: 'Asia/Kolkata' },
        ],
      },
      modules: {
        isEnabled: async (_t: string, p: string) => {
          if (p === OTHER_PROPERTY) throw new Error('ct: module read failed');
          return true;
        },
      },
    });
    await expect(job.runTenant(TENANT)).rejects.toThrow('ct: module read failed');
    expect(w.announcements.find((x) => x.id === a.id)?.status).toBe('sending');
    expect(
      w.outbox.filter((e) => e.type === CommunicationsEvents.AnnouncementSendRequested).map((e) => e.aggregateId),
    ).toEqual([a.id]);
  });

  async function ctSending(over: Record<string, unknown> = {}, key = 'ct-send-fan-001') {
    const a = await draft(over);
    const r = await sendNow(a.id, 1, key);
    if (!r.ok) throw new Error(r.error.code);
    return a;
  }

  it('COM-04: the audience is resolved as of the moment sending started, not when the worker gets to it', async () => {
    const a = await ctSending();
    const asOf: Date[] = [];
    const wrapped = {
      ...audienceDirectory,
      members: {
        ...audienceDirectory.members,
        audienceMemberIds: async (input: Parameters<typeof audienceDirectory.members.audienceMemberIds>[0]) => {
          asOf.push(input.asOf);
          return audienceDirectory.members.audienceMemberIds(input);
        },
      },
    };
    w.now = new Date(NOW.getTime() + 2 * 86_400_000);
    await runFanOut(a.id, { audience: wrapped as never });
    expect(asOf.map((d) => d.toISOString())).toEqual([NOW.toISOString()]);
  });

  it('BR-COM-02: once resolved, the recipient list is fixed: a member who joins before a resumed fan-out is not added', async () => {
    const a = await ctSending();
    w.txSeq = 0;
    // Transactions: 1 read, 2 recipients, 3 resolved mark, 4 the first peek: die there (after the list is fixed).
    w.failAtTx = 4;
    await expect(runFanOut(a.id)).rejects.toThrow('crash');
    w.failAtTx = null;
    expect(w.recipients).toHaveLength(5);
    w.members.push(member(6));
    expect(await runFanOut(a.id)).toEqual({ kind: 'sent', recipients: 5, notified: 5 });
    expect(w.recipients.map((r) => r.memberId)).not.toContain(MEMBER(6));
  });

  it('ORG-07: a property archived after the send started gets no notice (skipped property_archived); the announcement completes', async () => {
    const a = await ctSending({ channels: ['in_app', 'email'] });
    w.propertyStatus = 'archived';
    const out = await runFanOut(a.id);
    expect(out).toMatchObject({ kind: 'sent' });
    expect(w.messages).toEqual([]);
    expect(w.inApp).toEqual([]);
  });

  it('BR-ACC-01: /me without a read grant at the active property is refused even when the user maps to a recipient', async () => {
    const a = await draft({ audience: { kind: 'members', memberIds: [MEMBER(1)] } });
    await sendNow(a.id, 1, 'ct-send-me-0001');
    await runFanOut(a.id);
    const stranger = actor('CONSUMER', {
      userId: RESIDENT_USER,
      grants: [{ role: 'CONSUMER', tenantId: TENANT, propertyId: OTHER_PROPERTY } as Grant],
    });
    const me = new MyAnnouncementService(serviceDeps());
    const got = await me.get(stranger, a.id, meta);
    expect(got.ok).toBe(false);
    const list = await me.list(stranger, { limit: 10 }, meta);
    expect(list.ok).toBe(false);
  });

  it('OQ-326 / API-07: the upload link lives 600 s and every download link 300 s (short-lived signed URLs)', async () => {
    const uploads: number[] = [];
    const downloads: number[] = [];
    const deps = serviceDeps();
    const storage = {
      ...deps.storage,
      presignUpload: async (input: Parameters<typeof deps.storage.presignUpload>[0]) => {
        uploads.push(input.expiresInSeconds);
        return deps.storage.presignUpload(input);
      },
      presignDownload: async (key: string, seconds: number) => {
        downloads.push(seconds);
        return deps.storage.presignDownload(key, seconds);
      },
    };
    const s = new AnnouncementService({ ...deps, storage });
    const a = await draft({ audience: { kind: 'members', memberIds: [MEMBER(1)] } });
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
    await s.get(admin, PROPERTY, a.id, meta);
    // Adapted (R50 m5): the confirm bumped the version to 2.
    await sendNow(a.id, 2, 'ct-send-ttl-001');
    await runFanOut(a.id);
    await new MyAnnouncementService({ ...deps, storage }).get(resident, a.id, meta);
    expect(uploads).toEqual([600]);
    expect(downloads.length).toBeGreaterThanOrEqual(2);
    expect(new Set(downloads)).toEqual(new Set([300]));
  });

  it('BR-COM-01: WhatsApp needs the member’s consent: enabled in the preferences but not consented is no WhatsApp message', async () => {
    w.prefs.set(`member:${MEMBER(1)}`, [{ type: 'announcement', channel: 'whatsapp', enabled: true }]);
    w.prefs.set(`member:${MEMBER(2)}`, [{ type: 'announcement', channel: 'whatsapp', enabled: true }]);
    w.consent.add(MEMBER(2));
    const a = await ctSending({ channels: ['whatsapp'] }, 'ct-send-wa-0001');
    await runFanOut(a.id);
    const wa = w.messages.filter((m) => m.channel === 'whatsapp').map((m) => m.recipientId);
    expect(wa).toContain(MEMBER(2));
    expect(wa).not.toContain(MEMBER(1));
  });

  it('COM-04: the preview counts only the channels the announcement uses', async () => {
    const a = await draft({ channels: ['in_app'] });
    const r = await new AnnouncementService(serviceDeps()).preview(admin, PROPERTY, a.id, meta);
    if (!r.ok) throw new Error(r.error.code);
    expect(r.value.channels.email).toBe(0);
    expect(r.value.channels.whatsapp).toBe(0);
    expect(r.value.channels.in_app).toBe(r.value.recipients);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// PROBE F1 (I7 slice 7 CT). Target: packages/application/communications/src/announcements.test.ts (append at the end).
// FAILS on c113a2c4: a send-now on a scheduled announcement, at the version just read, answers 409 VERSION_CONFLICT.
// ---------------------------------------------------------------------------------------------------------------------------
describe('CT probe F1 OQ-335 send now on a scheduled announcement', () => {
  it('OQ-335 / CLAUDE.md section 8: at the current version the answer is never VERSION_CONFLICT (a legal start, or 409 INVALID_STATE)', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const scheduled = await s.send(
      admin,
      PROPERTY,
      a.id,
      { version: 1, scheduledAt: new Date(NOW.getTime() + 3_600_000), idempotency: idem('k-sched-0000001') },
      meta,
    );
    expect(scheduled.ok && scheduled.value.body).toMatchObject({ status: 'scheduled', version: 2 });
    // The client reloads and asks to send it now, at the version it just read.
    const read = await s.get(admin, PROPERTY, a.id, meta);
    const version = read.ok ? read.value.version : -1;
    expect(version).toBe(2);
    const now = await s.send(
      admin,
      PROPERTY,
      a.id,
      { version, scheduledAt: null, idempotency: idem('k-now-00000001') },
      meta,
    );
    // Adapted (owner ruling R49, OQ-432): send now on a scheduled announcement is allowed: scheduled -> sending, 200.
    expect(now.ok && now.value).toMatchObject({ status: 200, body: { status: 'sending', version: 3 } });
    expect(w.outbox.filter((e) => e.type === CommunicationsEvents.AnnouncementSendRequested)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 7 fix pass (owner rulings R46 to R50, 2026-12-14).
// ---------------------------------------------------------------------------------------------------------------------------

async function sendingFix(over: Record<string, unknown> = {}, key = 'fix-send-000001') {
  const a = await draft(over);
  const r = await sendNow(a.id, 1, key);
  if (!r.ok) throw new Error(r.error.code);
  return a;
}

async function scheduledFix(at: Date, over: Record<string, unknown> = {}, actorOf: Actor = admin) {
  const created = await new AnnouncementService(serviceDeps()).create(actorOf, PROPERTY, draftInput(over), meta);
  if (!created.ok) throw new Error(created.error.code);
  const r = await new AnnouncementService(serviceDeps()).send(
    actorOf,
    PROPERTY,
    created.value.id,
    { version: 1, scheduledAt: at, idempotency: idem(`fix-${created.value.id.slice(-8)}-s`) },
    meta,
  );
  if (!r.ok) throw new Error(r.error.code);
  return created.value;
}

const optInWhatsApp = (n: number) => {
  w.prefs.set(`member:${MEMBER(n)}`, [{ type: 'announcement', channel: 'whatsapp', enabled: true }]);
  w.consent.add(MEMBER(n));
};
const stored = (id: string) => w.announcements.find((x) => x.id === id)!;
const outboxOf = (type: string) => w.outbox.filter((e) => e.type === type);

describe('R46 / OQ-421 / OQ-433 WhatsApp only through the approved mapping that carries the link', () => {
  it('R46: while the linked v2 mapping is pending, the fan-out records WhatsApp skipped template_not_approved: no message, no alert', async () => {
    w.mappings = w.mappings.map((m) =>
      m.variables.includes('announcement.link') ? { ...m, approvalStatus: 'pending' } : m,
    );
    optInWhatsApp(2);
    const a = await sendingFix({ channels: ['in_app', 'whatsapp'] });
    expect(await runFanOut(a.id)).toMatchObject({ kind: 'sent', recipients: 5 });
    expect(w.messages.filter((m) => m.channel === 'whatsapp')).toEqual([]);
    expect(w.notifications.find((n) => n.recipientKey === `member:${MEMBER(2)}`)?.decisions).toEqual(
      expect.arrayContaining([
        { channel: 'whatsapp', outcome: 'skipped', reason: 'template_not_approved', heldUntil: null },
      ]),
    );
    expect(w.inApp).toHaveLength(5);
    expect(w.monitor.filter((m) => m.startsWith('alert:'))).toEqual([]);
  });

  it('R46: an approved v1 mapping without the link is not enough (v2 rejected): skipped template_not_approved', async () => {
    w.mappings = w.mappings.map((m) =>
      m.variables.includes('announcement.link') ? { ...m, approvalStatus: 'rejected' } : m,
    );
    optInWhatsApp(2);
    const a = await sendingFix({ channels: ['whatsapp'] });
    await runFanOut(a.id);
    expect(w.messages).toEqual([]);
  });

  it('R46: once the linked mapping is approved, WhatsApp is queued for the consenting member', async () => {
    optInWhatsApp(2);
    const a = await sendingFix({ channels: ['whatsapp'] });
    await runFanOut(a.id);
    expect(w.messages.map((m) => `${m.channel}:${m.recipientId}`)).toEqual([`whatsapp:${MEMBER(2)}`]);
  });

  it('R46 / BR-COM-05: the preview leaves WhatsApp out of its count while the linked mapping is not approved', async () => {
    optInWhatsApp(2);
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const ready = await s.preview(admin, PROPERTY, a.id, meta);
    expect(ready.ok && ready.value.channels.whatsapp).toBe(1);
    w.mappings = w.mappings.map((m) => ({ ...m, approvalStatus: 'pending' }));
    const pending = await s.preview(admin, PROPERTY, a.id, meta);
    expect(pending.ok && pending.value).toEqual({ recipients: 5, channels: { in_app: 5, email: 5, whatsapp: 0 } });
  });
});

describe('R47 / OQ-417 / OQ-434 / OQ-435 a scheduled announcement is checked again when it is due', () => {
  const T0 = new Date(NOW.getTime() + 30 * 86_400_000);
  const job = () => new AnnouncementScheduler(schedulerDeps());

  it('R47 / OQ-417: the plan is re-checked for the month it fires in; used up, it is cancelled plan_limit_reached by the system, audited, the author told; never sent', async () => {
    const a = await scheduledFix(T0);
    w.now = T0;
    w.quotaExhausted = true;
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 0, cancelled: 1 });
    expect(w.quotaAt.at(-1)).toEqual(T0);
    expect(stored(a.id)).toMatchObject({ status: 'cancelled', cancelReason: 'plan_limit_reached', cancelledAt: T0 });
    expect(outboxOf(CommunicationsEvents.AnnouncementSendRequested)).toEqual([]);
    expect(outboxOf(CommunicationsEvents.AnnouncementAutoCancelled)).toEqual([
      expect.objectContaining({
        aggregateId: a.id,
        propertyId: PROPERTY,
        payload: { announcementId: a.id, cancelReason: 'plan_limit_reached', authorUserId: USER },
      }),
    ]);
    expect(w.audit.at(-1)).toMatchObject({
      action: 'communications.announcement.auto_cancelled',
      actorKind: 'system',
      entityId: a.id,
      after: expect.objectContaining({ status: 'cancelled', cancelReason: 'plan_limit_reached' }),
    });
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 0, cancelled: 0 });
  });

  it('R47 / OQ-434: an audience that resolves to nobody when due is cancelled audience_empty; the staff view shows the reason', async () => {
    const a = await scheduledFix(T0, { audience: { kind: 'members', memberIds: [MEMBER(1)] } });
    w.members = w.members.map((m) => (m.id === MEMBER(1) ? { ...m, status: 'archived' } : m));
    w.now = T0;
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 0, cancelled: 1 });
    const read = await new AnnouncementService(serviceDeps()).get(admin, PROPERTY, a.id, meta);
    expect(read.ok && read.value).toMatchObject({ status: 'cancelled', cancelReason: 'audience_empty' });
    expect(outboxOf(CommunicationsEvents.AnnouncementAutoCancelled).map((e) => e.payload)).toEqual([
      { announcementId: a.id, cancelReason: 'audience_empty', authorUserId: USER },
    ]);
  });

  it('R47 / OQ-435: exactly 24 hours late still fires; later it is cancelled too_late with the alert announcement_schedule_missed, never sent', async () => {
    const late = await scheduledFix(T0);
    const onTime = await scheduledFix(new Date(T0.getTime() + 1));
    w.now = new Date(T0.getTime() + 24 * 3_600_000 + 1);
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 1, cancelled: 1 });
    expect(stored(onTime.id).status).toBe('sending');
    expect(stored(late.id)).toMatchObject({ status: 'cancelled', cancelReason: 'too_late' });
    expect(outboxOf(CommunicationsEvents.AnnouncementSendRequested).map((e) => e.aggregateId)).toEqual([onTime.id]);
    expect(w.monitor).toContain('alert:announcement_schedule_missed');
    expect(outboxOf(CommunicationsEvents.AnnouncementAutoCancelled).map((e) => e.payload)).toEqual([
      { announcementId: late.id, cancelReason: 'too_late', authorUserId: USER },
    ]);
  });

  it('R47: a scheduled announcement changed between the tick read and its lock waits for the next tick (decided on what it is)', async () => {
    const a = await scheduledFix(T0);
    w.now = T0;
    const deps = schedulerDeps();
    let edited = false;
    const racing = new AnnouncementScheduler({
      ...deps,
      quota: {
        isAnnouncementQuotaExhausted: async (t: string, at: Date) => {
          if (!edited) {
            edited = true;
            const r = await new AnnouncementService(serviceDeps()).update(
              manager,
              PROPERTY,
              a.id,
              { version: 2, title: 'Changed' },
              meta,
            );
            if (!r.ok) throw new Error(r.error.code);
          }
          return deps.quota.isAnnouncementQuotaExhausted(t, at);
        },
      },
    });
    expect(await racing.runTenant(TENANT)).toMatchObject({ fired: 0, cancelled: 0 });
    expect(stored(a.id)).toMatchObject({ status: 'scheduled', version: 3 });
    expect(await racing.runTenant(TENANT)).toMatchObject({ fired: 1 });
  });
});

describe('R47 / OQ-434 the author is told when the system cancels (intake)', () => {
  it('R47: the event names the author; no author leaves the payload null (the editors are told, delivery.test)', async () => {
    const created = await new AnnouncementService(serviceDeps()).create(admin, PROPERTY, draftInput(), meta);
    if (!created.ok) throw new Error('create');
    w.announcements = w.announcements.map((x) => (x.id === created.value.id ? { ...x, createdBy: null } : x));
    const r = await new AnnouncementService(serviceDeps()).send(
      admin,
      PROPERTY,
      created.value.id,
      { version: 1, scheduledAt: new Date(NOW.getTime() + 3_600_000), idempotency: idem('fix-noauthor-01') },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    w.now = new Date(NOW.getTime() + 3 * 86_400_000);
    await new AnnouncementScheduler(schedulerDeps()).runTenant(TENANT);
    expect(outboxOf(CommunicationsEvents.AnnouncementAutoCancelled).map((e) => e.payload)).toEqual([
      { announcementId: created.value.id, cancelReason: 'too_late', authorUserId: null },
    ]);
  });
});

describe('R49 / OQ-432 send now on a scheduled announcement', () => {
  it('R49: under the row lock the plan and the audience are checked again; the move is scheduled -> sending (audited from scheduled)', async () => {
    const a = await scheduledFix(new Date(NOW.getTime() + 3_600_000));
    const s = new AnnouncementService(serviceDeps());
    w.quotaExhausted = true;
    const refused = await s.send(
      admin,
      PROPERTY,
      a.id,
      { version: 2, scheduledAt: null, idempotency: idem('fix-now-q-0001') },
      meta,
    );
    expect(refused.ok || refused.error.code).toBe('PLAN_LIMIT_REACHED');
    expect(stored(a.id).status).toBe('scheduled');
    w.quotaExhausted = false;
    const stale = await s.send(
      admin,
      PROPERTY,
      a.id,
      { version: 1, scheduledAt: null, idempotency: idem('fix-now-v-0001') },
      meta,
    );
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
    const sent = await s.send(
      admin,
      PROPERTY,
      a.id,
      { version: 2, scheduledAt: null, idempotency: idem('fix-now-ok-001') },
      meta,
    );
    expect(sent.ok && sent.value.body).toMatchObject({
      status: 'sending',
      version: 3,
      scheduledAt: expect.any(String),
    });
    expect(w.audit.at(-1)).toMatchObject({
      action: 'communications.announcement.send_requested',
      before: expect.objectContaining({ status: 'scheduled' }),
      after: expect.objectContaining({ status: 'sending' }),
    });
  });

  it('R49: an audience that became empty refuses the send now 422 AUDIENCE_EMPTY; it stays scheduled', async () => {
    const a = await scheduledFix(new Date(NOW.getTime() + 3_600_000), {
      audience: { kind: 'members', memberIds: [MEMBER(1)] },
    });
    w.members = w.members.map((m) => (m.id === MEMBER(1) ? { ...m, status: 'archived' } : m));
    const r = await sendNow(a.id, 2, 'fix-now-e-0001');
    expect(r.ok || r.error.code).toBe('AUDIENCE_EMPTY');
    expect(stored(a.id).status).toBe('scheduled');
  });
});

describe('R49 / OQ-423 an author holding announcement:create composes their own announcement', () => {
  const author = actor('FRONT_DESK', { userId: ID(16) });

  it('OQ-423: the author attaches, confirms and edits their own draft; announcement:update is not needed', async () => {
    const created = await new AnnouncementService(serviceDeps()).create(author, PROPERTY, draftInput(), meta);
    if (!created.ok) throw new Error('create');
    const s = new AnnouncementService(serviceDeps());
    const id = created.value.id;
    const u = await s.requestAttachmentUpload(
      author,
      PROPERTY,
      id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );
    if (!u.ok) throw new Error(u.error.code);
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    expect((await s.confirmAttachment(author, PROPERTY, id, u.value.attachmentId, meta)).ok).toBe(true);
    const edited = await s.update(author, PROPERTY, id, { version: 2, title: 'Mine' }, meta);
    expect(edited.ok && edited.value).toMatchObject({ title: 'Mine', version: 3 });
  });

  it("OQ-423: someone else's draft or scheduled announcement needs announcement:update (403) for attach, confirm and edit", async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const up = await s.requestAttachmentUpload(
      author,
      PROPERTY,
      a.id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );
    expect(up.ok || up.error).toMatchObject({ code: 'FORBIDDEN', details: [{ permission: 'announcement:update' }] });
    const mine = await s.requestAttachmentUpload(
      admin,
      PROPERTY,
      a.id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );
    if (!mine.ok) throw new Error('upload');
    w.stored.set(mine.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    const conf = await s.confirmAttachment(author, PROPERTY, a.id, mine.value.attachmentId, meta);
    expect(conf.ok || conf.error).toMatchObject({
      code: 'FORBIDDEN',
      details: [{ permission: 'announcement:update' }],
    });
    const sch = await scheduledFix(new Date(NOW.getTime() + 3_600_000));
    const edit = await s.update(author, PROPERTY, sch.id, { version: 2, title: 'Not mine' }, meta);
    expect(edit.ok || edit.error).toMatchObject({
      code: 'FORBIDDEN',
      details: [{ permission: 'announcement:update' }],
    });
    expect(stored(sch.id).title).toBe(sch.title);
  });
});

describe('R69 / OQ-423 sending or scheduling someone else’s announcement needs announcement:update', () => {
  const at = () => new Date(NOW.getTime() + 3_600_000);
  const sendAs = (who: Actor, id: string, version: number, scheduledAt: Date | null, key: string) =>
    new AnnouncementService(serviceDeps()).send(
      who,
      PROPERTY,
      id,
      { version, scheduledAt, idempotency: idem(key) },
      meta,
    );

  it("R69: front desk and the accountant may not send now or schedule another user's draft (403, nothing moves)", async () => {
    const a = await draft();
    for (const role of ['FRONT_DESK', 'ACCOUNTANT'] as const) {
      const other = actor(role, { userId: ID(17) });
      for (const scheduledAt of [null, at()]) {
        const r = await sendAs(other, a.id, a.version, scheduledAt, `r69-${role}-${scheduledAt ? 's' : 'n'}`);
        expect(r.ok || r.error).toMatchObject({ code: 'FORBIDDEN', details: [{ permission: 'announcement:update' }] });
      }
    }
    expect(stored(a.id)).toMatchObject({ status: 'draft', version: a.version });
  });

  it('R69: an author holding only announcement:create sends and schedules their own draft', async () => {
    const author = actor('ACCOUNTANT', { userId: ID(18) });
    const s = new AnnouncementService(serviceDeps());
    const now = await s.create(author, PROPERTY, draftInput(), meta);
    const later = await s.create(author, PROPERTY, draftInput(), meta);
    if (!now.ok || !later.ok) throw new Error('create');
    const sent = await sendAs(author, now.value.id, now.value.version, null, 'r69-own-now');
    expect(sent.ok && sent.value.body.status).toBe('sending');
    const scheduled = await sendAs(author, later.value.id, later.value.version, at(), 'r69-own-later');
    expect(scheduled.ok && scheduled.value.body.status).toBe('scheduled');
  });

  it("R69: the property manager (announcement:update) sends someone else's draft", async () => {
    const a = await draft();
    const pm = actor('PROPERTY_MANAGER', { userId: ID(19) });
    const sent = await sendAs(pm, a.id, a.version, null, 'r69-pm');
    expect(sent.ok && sent.value.body.status).toBe('sending');
  });
});

describe('R49 / OQ-437 a scheduled announcement is edited until it is due', () => {
  const at = new Date(NOW.getTime() + 3_600_000);

  it('OQ-437: a PATCH of a scheduled announcement is version-checked and it stays scheduled; a new time is validated', async () => {
    const a = await scheduledFix(at);
    const s = new AnnouncementService(serviceDeps());
    const stale = await s.update(manager, PROPERTY, a.id, { version: 1, title: 'Old' }, meta);
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
    const past = await s.update(
      manager,
      PROPERTY,
      a.id,
      { version: 2, scheduledAt: new Date(NOW.getTime() - 1) },
      meta,
    );
    expect(past.ok || past.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'scheduledAt' }] });
    const far = await s.update(
      manager,
      PROPERTY,
      a.id,
      { version: 2, scheduledAt: new Date(NOW.getTime() + 91 * 86_400_000) },
      meta,
    );
    expect(far.ok || far.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'scheduledAt' }] });
    const later = new Date(NOW.getTime() + 2 * 3_600_000);
    const ok1 = await s.update(manager, PROPERTY, a.id, { version: 2, title: 'Moved', scheduledAt: later }, meta);
    expect(ok1.ok && ok1.value).toMatchObject({
      status: 'scheduled',
      title: 'Moved',
      scheduledAt: later.toISOString(),
      version: 3,
    });
    expect(w.outbox).toEqual([]);
  });

  it('OQ-437: a new time re-checks the plan (422 PLAN_LIMIT_REACHED); a new audience re-checks emptiness (422 AUDIENCE_EMPTY)', async () => {
    const a = await scheduledFix(at);
    const s = new AnnouncementService(serviceDeps());
    w.quotaExhausted = true;
    const quota = await s.update(
      manager,
      PROPERTY,
      a.id,
      { version: 2, scheduledAt: new Date(at.getTime() + 60_000) },
      meta,
    );
    expect(quota.ok || quota.error.code).toBe('PLAN_LIMIT_REACHED');
    // Checked as at the send (OQ-336, request time); the month it fires in is checked again when it is due (R47).
    expect(w.quotaAt.at(-1)).toEqual(NOW);
    w.quotaExhausted = false;
    const empty = await s.update(
      manager,
      PROPERTY,
      a.id,
      { version: 2, audience: { kind: 'occupancy_types', occupancyTypes: ['family'] } },
      meta,
    );
    expect(empty.ok || empty.error.code).toBe('AUDIENCE_EMPTY');
    expect(stored(a.id)).toMatchObject({ status: 'scheduled', version: 2, scheduledAt: at });
  });

  it('OQ-437: a time on a draft is refused (400 scheduledAt: a draft is scheduled by the send)', async () => {
    const a = await draft();
    const r = await new AnnouncementService(serviceDeps()).update(
      manager,
      PROPERTY,
      a.id,
      { version: 1, scheduledAt: at },
      meta,
    );
    expect(r.ok || r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'scheduledAt' }] });
  });
});

describe('R50 M1 / m5 / OQ-422 attachments: pending upload, copy on confirm, purge', () => {
  const up = (id: string, s = new AnnouncementService(serviceDeps())) =>
    s.requestAttachmentUpload(
      admin,
      PROPERTY,
      id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );

  it('R50 M1: the confirm copies the checked object to the final key; re-posting to the upload policy afterwards changes nothing recipients download', async () => {
    const a = await draft({ audience: { kind: 'members', memberIds: [MEMBER(1)] } });
    const s = new AnnouncementService(serviceDeps());
    const u = await up(a.id, s);
    if (!u.ok) throw new Error('upload');
    const pending = announcementPendingAttachmentKey(TENANT, PROPERTY, a.id, u.value.attachmentId);
    const finalKey = announcementAttachmentKey(TENANT, PROPERTY, a.id, u.value.attachmentId);
    expect(u.value.key).toBe(pending);
    w.stored.set(pending, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    expect((await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta)).ok).toBe(true);
    expect(w.copies).toEqual([{ from: pending, to: finalKey }]);
    expect(w.deleted).toContain(pending);
    // The uploader posts again to the still-valid policy: only the pending key changes.
    w.stored.set(pending, { contentType: 'image/png', sizeBytes: 2048, prefix: EXE });
    await sendNow(a.id, 2, 'fix-m1-send-001');
    await runFanOut(a.id);
    const got = await new MyAnnouncementService(serviceDeps()).get(resident, a.id, meta);
    expect(got.ok && got.value.attachments.map((x) => x.downloadUrl)).toEqual([
      `https://downloads.invalid/${finalKey}`,
    ]);
    expect(w.stored.get(finalKey)?.prefix).toEqual(PNG);
  });

  it('R50 M1: the bytes checked are the copy at the final key (a re-post between the check and the copy cannot slip through)', async () => {
    const a = await draft();
    const deps = serviceDeps();
    const u = await up(a.id);
    if (!u.ok) throw new Error('upload');
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    const s = new AnnouncementService({
      ...deps,
      storage: {
        ...deps.storage,
        copyObject: async (from: string, to: string) => {
          w.stored.set(from, { contentType: 'image/png', sizeBytes: 2048, prefix: EXE });
          return deps.storage.copyObject(from, to);
        },
      },
    });
    const r = await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(r.ok || r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'file' }] });
    expect(w.attachments[0]?.confirmedAt).toBeNull();
  });

  it('R50 m5: confirming a file bumps the announcement version (an edit at the old version is 409)', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const u = await up(a.id, s);
    if (!u.ok) throw new Error('upload');
    w.stored.set(u.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(stored(a.id).version).toBe(2);
    const stale = await s.update(manager, PROPERTY, a.id, { version: 1, title: 'x' }, meta);
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
    // A second confirm of the same file is the same answer and no new version.
    await s.confirmAttachment(admin, PROPERTY, a.id, u.value.attachmentId, meta);
    expect(stored(a.id).version).toBe(2);
  });

  it('R50 M1 / OQ-422: at most 3 uploads wait for their confirm; a purged one frees its place', async () => {
    const a = await draft();
    for (let i = 0; i < 3; i += 1) expect((await up(a.id)).ok).toBe(true);
    const fourth = await up(a.id);
    expect(fourth.ok || fourth.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'attachments' }] });
    w.now = new Date(NOW.getTime() + 24 * 3_600_000 + 60_000);
    await purge().runTenant(TENANT);
    expect((await up(a.id)).ok).toBe(true);
  });

  const purge = () =>
    new AnnouncementAttachmentPurge({
      uow,
      clock: { now: () => w.now },
      properties: { properties: async () => [{ id: PROPERTY, status: 'active', timezone: 'Asia/Kolkata' }] },
      storage: { deleteObject: async (key: string) => void w.deleted.push(key) },
      monitor: {
        count: (m: string) => void w.monitor.push(m),
        alert: (m: string) => void w.monitor.push(`alert:${m}`),
      },
    });

  it('R50 M1 / OQ-422: the tenant job purges requests unconfirmed after 24 hours (pending and any final copy removed, the row expired); a confirm afterwards is 409', async () => {
    const a = await draft();
    const old = await up(a.id);
    if (!old.ok) throw new Error('upload');
    w.now = new Date(NOW.getTime() + 23 * 3_600_000);
    const recent = await up(a.id);
    if (!recent.ok) throw new Error('upload');
    w.now = new Date(NOW.getTime() + 24 * 3_600_000 + 60_000);
    expect(await purge().runTenant(TENANT)).toEqual({ properties: 1, expired: 1 });
    expect(w.deleted).toEqual([
      announcementPendingAttachmentKey(TENANT, PROPERTY, a.id, old.value.attachmentId),
      announcementAttachmentKey(TENANT, PROPERTY, a.id, old.value.attachmentId),
    ]);
    expect(w.attachments.find((x) => x.id === old.value.attachmentId)?.expiredAt).toEqual(w.now);
    expect(w.attachments.find((x) => x.id === recent.value.attachmentId)?.expiredAt).toBeNull();
    w.stored.set(old.value.key, { contentType: 'image/png', sizeBytes: 2048, prefix: PNG });
    const late = await new AnnouncementService(serviceDeps()).confirmAttachment(
      admin,
      PROPERTY,
      a.id,
      old.value.attachmentId,
      meta,
    );
    expect(late.ok || late.error.code).toBe('INVALID_STATE');
    expect(await purge().runTenant(TENANT)).toEqual({ properties: 1, expired: 0 });
  });

  it('R49 / OQ-423: a scheduled announcement takes files (it is still editable)', async () => {
    const a = await scheduledFix(new Date(NOW.getTime() + 3_600_000));
    expect((await up(a.id)).ok).toBe(true);
  });
});

describe('R50 M3 a fan-out that keeps stopping, an invalid zone and an unreadable audience', () => {
  const job = () => new AnnouncementScheduler(schedulerDeps());

  it('R50 M3: a stopped fan-out is resumed 5 times; the next stop alerts announcement_fanout_stuck once and nothing re-emits it; it stays sending', async () => {
    const a = await sendingFix();
    const resumed: number[] = [];
    for (let i = 1; i <= 8; i += 1) {
      w.now = new Date(NOW.getTime() + i * 6 * 60_000);
      resumed.push((await job().runTenant(TENANT)).resumed);
    }
    expect(resumed).toEqual([1, 1, 1, 1, 1, 0, 0, 0]);
    expect(w.monitor.filter((m) => m === 'alert:announcement_fanout_stuck')).toHaveLength(1);
    expect(outboxOf(CommunicationsEvents.AnnouncementSendRequested)).toHaveLength(6);
    expect(stored(a.id).status).toBe('sending');
  });

  it('R50 M3: an invalid property timezone is 422 PROPERTY_TIMEZONE_INVALID from the preview and the send', async () => {
    const a = await draft();
    w.timezone = 'Mars/Olympus_Mons';
    const s = new AnnouncementService(serviceDeps());
    const p = await s.preview(admin, PROPERTY, a.id, meta);
    expect(p.ok || p.error.code).toBe('PROPERTY_TIMEZONE_INVALID');
    const r = await sendNow(a.id, 1);
    expect(r.ok || r.error.code).toBe('PROPERTY_TIMEZONE_INVALID');
    expect(stored(a.id).status).toBe('draft');
  });

  it('R50 M3 / OQ-409 pattern: the tenant job counts and skips a property whose zone is invalid', async () => {
    await scheduledFix(new Date(NOW.getTime() + 3_600_000));
    w.timezone = 'Mars/Olympus_Mons';
    w.now = new Date(NOW.getTime() + 3_600_000);
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 0, cancelled: 0 });
    expect(w.monitor).toContain('announcement_scheduler_skipped');
  });

  it('R50 M3: a stored audience that no longer parses stops the fan-out (alerted once, never resumed)', async () => {
    const a = await sendingFix();
    w.unreadable.add(a.id);
    expect(await runFanOut(a.id)).toEqual({ kind: 'stuck' });
    expect(w.monitor).toContain('alert:announcement_audience_unreadable');
    w.now = new Date(NOW.getTime() + 6 * 60_000);
    expect(await job().runTenant(TENANT)).toMatchObject({ resumed: 0 });
    expect(w.monitor.filter((m) => m === 'alert:announcement_audience_unreadable')).toHaveLength(1);
  });

  it('R50 M3: a due scheduled announcement whose audience no longer parses is never fired and alerted once', async () => {
    const at = new Date(NOW.getTime() + 3_600_000);
    const a = await scheduledFix(at);
    w.unreadable.add(a.id);
    w.now = at;
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 0 });
    expect(await job().runTenant(TENANT)).toMatchObject({ fired: 0 });
    expect(w.monitor.filter((m) => m === 'alert:announcement_audience_unreadable')).toHaveLength(1);
    expect(stored(a.id).status).toBe('scheduled');
  });
});

describe('R50 m1 a resolve chunk writes only while the announcement is sending and unresolved', () => {
  it('R50 m1: recipients resolved by another worker meanwhile: this run writes none', async () => {
    const a = await sendingFix();
    const wrapped = {
      ...audienceDirectory,
      members: {
        ...audienceDirectory.members,
        audienceMemberIds: async (input: Parameters<typeof audienceDirectory.members.audienceMemberIds>[0]) => {
          w.announcements = w.announcements.map((x) =>
            x.id === a.id ? { ...x, recipientsResolvedAt: NOW, recipientCount: 0 } : x,
          );
          return audienceDirectory.members.audienceMemberIds(input);
        },
      },
    };
    expect(await runFanOut(a.id, { audience: wrapped as never })).toEqual({ kind: 'sent', recipients: 0, notified: 0 });
    expect(w.recipients).toEqual([]);
  });
});

describe('R48 / OQ-327 defaulters are the bill-to members of overdue accounts', () => {
  it("R48: a unit account's bill-to is the unit's primary member now (batched); an account without one is counted and skipped; archived members never", async () => {
    w.members = w.members.map((m) => (m.id === MEMBER(4) ? { ...m, status: 'archived' } : m));
    w.accounts = [
      { id: ID(701), tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(1), memberId: null },
      { id: ID(702), tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(5), memberId: null }, // nobody active: skipped
      { id: ID(703), tenantId: TENANT, propertyId: PROPERTY, unitId: null, memberId: MEMBER(4) }, // archived: out
      { id: ID(704), tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(3), memberId: null },
    ];
    w.invoices = w.accounts.map((x) => ({
      tenantId: TENANT,
      propertyId: PROPERTY,
      accountId: x.id,
      dueDate: '2026-11-01',
      status: 'posted',
    }));
    const out = await resolveAudienceDetail(
      { audience: audienceDirectory },
      TENANT,
      { id: PROPERTY, timezone: 'Asia/Kolkata' },
      { kind: 'defaulters', minDaysOverdue: 1 },
      NOW,
    );
    expect(out).toEqual({ memberIds: [MEMBER(1), MEMBER(3)], noBillTo: 1 });
    expect(w.occupantReads).toEqual([3]);
  });

  it('R48: the fan-out counts the overdue accounts it could not address', async () => {
    w.accounts = [
      { id: ID(702), tenantId: TENANT, propertyId: PROPERTY, unitId: UNIT(5), memberId: null },
      { id: ID(705), tenantId: TENANT, propertyId: PROPERTY, unitId: null, memberId: MEMBER(2) },
    ];
    w.invoices = w.accounts.map((x) => ({
      tenantId: TENANT,
      propertyId: PROPERTY,
      accountId: x.id,
      dueDate: '2026-11-01',
      status: 'posted',
    }));
    const a = await sendingFix({ audience: { kind: 'defaulters', minDaysOverdue: 1 } });
    expect(await runFanOut(a.id)).toMatchObject({ kind: 'sent', recipients: 1 });
    expect(w.monitor).toContain('announcement_defaulter_no_bill_to');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 8 (COM-09, BR-COM-05, OQ-325; P1 behind `com.quiet_hours`): the fan-out holds external channels inside the window.
// ---------------------------------------------------------------------------------------------------------------------------

describe('COM-09 / BR-COM-05 the announcement fan-out inside quiet hours (I7 slice 8)', () => {
  /** 23:30 IST on 14 December, inside 22:00 to 07:00; the window ends at 07:00 IST (01:30Z on the 15th). */
  const QUIET_NOW = new Date('2026-12-14T18:00:00.000Z');
  const QUIET_END = new Date('2026-12-15T01:30:00.000Z');
  let flag = true;
  let setting: { enabled: boolean; start: string; end: string } | null = {
    enabled: true,
    start: '22:00',
    end: '07:00',
  };
  const quietFanOut = (id: string) =>
    runFanOut(id, {
      quietHoursFlag: { isOn: async () => flag },
      uow: {
        run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsAnnouncementTx) => Promise<T>) =>
          uow.run(scope, (tx) =>
            fn({
              ...tx,
              channelSettings: {
                get: async () => {
                  const row = await tx.channelSettings.get();
                  return row && setting ? { ...row, quietHours: setting } : row;
                },
              },
              quietHoursBypass: {
                get: async () => ({ notificationTypes: ['payment_received'], templateKeys: ['identity.otp'] }),
              },
            }),
          ),
      },
    });

  beforeEach(() => {
    flag = true;
    setting = { enabled: true, start: '22:00', end: '07:00' };
  });

  it('COM-09 / BR-COM-05: an announcement sent inside the window is held on email and WhatsApp (not_before, held_for), in-app at once', async () => {
    optInWhatsApp(2);
    const a = await sendingFix();
    w.now = QUIET_NOW;
    expect(await quietFanOut(a.id)).toMatchObject({ kind: 'sent', recipients: 5 });
    expect(w.inApp).toHaveLength(5);
    expect(w.messages.length).toBeGreaterThan(0);
    for (const m of w.messages)
      expect([m.channel, m.notBefore, m.heldFor]).toEqual([m.channel, QUIET_END, 'quiet_hours']);
    expect(w.messages.filter((m) => m.channel === 'whatsapp')).toHaveLength(1);
    expect(w.notifications.find((n) => n.recipientKey === `member:${MEMBER(2)}`)?.decisions).toEqual([
      { channel: 'in_app', outcome: 'allowed', reason: null, heldUntil: null },
      { channel: 'email', outcome: 'held', reason: null, heldUntil: QUIET_END.toISOString() },
      { channel: 'whatsapp', outcome: 'held', reason: null, heldUntil: QUIET_END.toISOString() },
    ]);
    expect(outboxOf(CommunicationsEvents.MessageQueued).map((e) => e.payload.notBefore)).toEqual(
      w.messages.map(() => QUIET_END.toISOString()),
    );
  });

  it('COM-09 / Q-12: flag off, or the property quiet hours off: the fan-out holds nothing', async () => {
    flag = false;
    const a = await sendingFix();
    w.now = QUIET_NOW;
    await quietFanOut(a.id);
    setting = { enabled: false, start: '22:00', end: '07:00' };
    flag = true;
    const b = await sendingFix({}, 'fix-send-000002');
    await quietFanOut(b.id);
    expect(w.messages.length).toBeGreaterThan(0);
    expect(w.messages.every((m) => m.notBefore === null && m.heldFor === undefined)).toBe(true);
  });

  it('COM-09 / OQ-453: an invalid property timezone holds nothing and is counted; every recipient is still notified', async () => {
    const a = await sendingFix();
    w.now = QUIET_NOW;
    w.timezone = 'Mars/Olympus';
    expect(await quietFanOut(a.id)).toMatchObject({ kind: 'sent', recipients: 5 });
    expect(w.messages.every((m) => m.notBefore === null)).toBe(true);
    expect(w.monitor).toContain('quiet_hours_timezone_invalid');
  });

  it('BR-COM-05 (audience preview): a recipient held by quiet hours still counts as reached (the preview never reads the window)', async () => {
    const a = await draft();
    w.now = QUIET_NOW;
    const r = await new AnnouncementService(serviceDeps()).preview(admin, PROPERTY, a.id, meta);
    expect(r.ok && r.value.channels.email).toBe(5);
  });
});

// ---- I7 slice 8 fix pass (R56.3): the contract-tester proposals ----

describe('CT COM-09 / OQ-453 the fan-out names its stage when a property zone is invalid', () => {
  it('OQ-453: an invalid property timezone at fan-out is counted quiet_hours_timezone_invalid with stage fan_out (not intake)', async () => {
    const counted: { metric: string; attrs: Record<string, string> }[] = [];
    const a = await sendingFix();
    w.now = new Date('2026-12-14T18:00:00.000Z'); // 23:30 IST
    w.timezone = 'Mars/Olympus';
    await runFanOut(a.id, {
      quietHoursFlag: { isOn: async () => true },
      monitor: {
        count: (metric: string, attrs: Record<string, string> = {}) =>
          void counted.push({ metric, attrs: { ...attrs } }),
        alert: () => undefined,
      },
      uow: {
        run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsAnnouncementTx) => Promise<T>) =>
          uow.run(scope, (tx) =>
            fn({
              ...tx,
              channelSettings: {
                get: async () => {
                  const row = await tx.channelSettings.get();
                  return row ? { ...row, quietHours: { enabled: true, start: '22:00', end: '07:00' } } : row;
                },
              },
              quietHoursBypass: { get: async () => ({ notificationTypes: ['payment_received'], templateKeys: [] }) },
            }),
          ),
      },
    });
    const invalid = counted.filter((c) => c.metric === 'quiet_hours_timezone_invalid');
    expect(invalid.length).toBeGreaterThan(0);
    for (const c of invalid) expect(c.attrs).toEqual({ tenantId: TENANT, stage: 'fan_out' });
  });
});

describe('R56 / COM-09 the fan-out reads the window under a share lock and fails safe (I7 slice 8 fix pass)', () => {
  const QUIET_NOW = new Date('2026-12-14T18:00:00.000Z');
  const reads: unknown[] = [];
  const counted: string[] = [];
  const fanOut = (id: string, isOn: () => Promise<boolean>) =>
    runFanOut(id, {
      quietHoursFlag: { isOn },
      monitor: { count: (metric: string) => void counted.push(metric), alert: () => undefined },
      uow: {
        run: <T>(scope: CommunicationsScope, fn: (tx: CommunicationsAnnouncementTx) => Promise<T>) =>
          uow.run(scope, (tx) =>
            fn({
              ...tx,
              channelSettings: {
                get: async (o?: unknown) => {
                  reads.push(o ?? null);
                  const row = await tx.channelSettings.get();
                  return row ? { ...row, quietHours: { enabled: true, start: '22:00', end: '07:00' } } : row;
                },
              },
              quietHoursBypass: { get: async () => ({ notificationTypes: [], templateKeys: [] }) },
            }),
          ),
      },
    });

  beforeEach(() => {
    reads.length = 0;
    counted.length = 0;
  });

  it('R56.2: with the flag on, each chunk reads the setting FOR SHARE (a window PUT waits for the chunk to commit); flag off as before', async () => {
    const a = await sendingFix();
    w.now = QUIET_NOW;
    await fanOut(a.id, async () => true);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((o) => JSON.stringify(o) === JSON.stringify({ forShare: true }))).toBe(true);
    reads.length = 0;
    const b = await sendingFix({}, 'fix-send-000002');
    await fanOut(b.id, async () => false);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((o) => o === null)).toBe(true);
  });

  it('R56: a flag read failure at fan-out is counted quiet_hours_flag_unavailable, holds nothing and notifies everyone', async () => {
    const a = await sendingFix();
    w.now = QUIET_NOW;
    expect(
      await fanOut(a.id, async () => {
        throw new Error('flag read failed');
      }),
    ).toMatchObject({ kind: 'sent', recipients: 5 });
    expect(counted).toContain('quiet_hours_flag_unavailable');
    expect(w.messages.length).toBeGreaterThan(0);
    expect(w.messages.every((m) => m.notBefore === null)).toBe(true);
  });
});
