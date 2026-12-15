import {
  AnnouncementAttachmentPurge,
  AnnouncementFanOut,
  AnnouncementScheduler,
  AnnouncementService,
  CommunicationsEvents,
  MyAnnouncementService,
  StoredAudienceUnreadable,
  announcementAttachmentKey,
  announcementPendingAttachmentKey,
  createAnnouncementTitleQuery,
  type AnnouncementFanOutDeps,
  type AnnouncementSchedulerDeps,
  type AnnouncementServiceDeps,
  type CommunicationsAnnouncementUnitOfWork,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AnnouncementCancelReasons,
  AnnouncementStatuses as CtStatuses,
  AudienceKinds as CtKinds,
} from '@propsquare/domain-communications';
import { FakeUploadSigner, UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import type { Actor, Clock, Grant, TenantRole } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMMUNICATIONS_ANNOUNCEMENT_TABLES, PgCommunicationsAnnouncementUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 7 (COM-04, BR-COM-02, OQ-326, OQ-335, OQ-336, NFR-08; I7.md "Announcements (COM-04)"): migration 0138 and the
 * announcement adapters against a real PostgreSQL. RLS is enabled and forced on the three tables; the runtime role never
 * deletes; reporting and the system role have no access. The use cases run on the real unit of work; other contexts' published
 * queries are in-memory fakes at the port. The fan-out writes every recipient exactly once per channel across a worker killed
 * mid-batch and parallel workers (@concurrency); another tenant or property sees nothing (@isolation). Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
let now = new Date('2026-12-14T04:30:00.000Z');
const clock: Clock = { now: () => now };
const meta: RequestMeta = { requestId: 'req-int', ip: null, userAgent: null };
const KEK = Buffer.alloc(32, 7);
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const PROPERTY_A = ids.next();
const PROPERTY_A2 = ids.next();
const PROPERTY_B = ids.next();
const USER = ids.next();
const RESIDENT_USER = ids.next();
const NODE = ids.next();
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Member {
  id: string;
  tenantId: string;
  propertyId: string;
  unitId: string;
}
const members: Member[] = [];
const units: { id: string; tenantId: string; propertyId: string; ancestry: string[]; unitTypeId: string }[] = [];
let quotaExhausted = false;
const denials: { permission: string }[] = [];
const storage = new FakeUploadSigner();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const realUow = () => new PgCommunicationsAnnouncementUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock });
const superRows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
  (await db.superPool.query(sql, params)).rows as T[];

/** A worker killed mid-batch: the n-th transaction rolls back after its writes. */
function killingUow(killAt: number): CommunicationsAnnouncementUnitOfWork & { readonly seen: () => number } {
  const real = realUow();
  let n = 0;
  return {
    seen: () => n,
    run: (scope, fn) => {
      n += 1;
      const mine = n;
      return real.run(scope, async (tx) => {
        const out = await fn(tx);
        if (mine === killAt) throw new Error('killed: the worker died mid-batch');
        return out;
      });
    },
  };
}

const sorted = (xs: string[]) => [...new Set(xs)].sort();
const audience = {
  units: {
    getUnitFacts: async (tenantId: string, propertyId: string) =>
      units.filter((u) => u.tenantId === tenantId && u.propertyId === propertyId),
  },
  members: {
    audienceMemberIds: async (input: {
      tenantId: string;
      propertyId: string;
      filter: { kind: string; unitIds?: readonly string[] };
      after: string | null;
      limit: number;
    }) => {
      const own = members.filter((m) => m.tenantId === input.tenantId && m.propertyId === input.propertyId);
      const picked = input.filter.kind === 'units' ? own.filter((m) => input.filter.unitIds!.includes(m.unitId)) : own;
      const all = sorted(picked.map((m) => m.id)).filter((id) => input.after === null || id > input.after);
      const items = all.slice(0, input.limit);
      return { items, next: all.length > items.length ? (items.at(-1) ?? null) : null };
    },
    activeMemberIds: async (input: { tenantId: string; propertyId: string; memberIds: readonly string[] }) =>
      sorted(
        members
          .filter((m) => m.tenantId === input.tenantId && m.propertyId === input.propertyId)
          .filter((m) => input.memberIds.includes(m.id))
          .map((m) => m.id),
      ),
  },
  // A15 (R48): the defaulters read is Receivables' overdue accounts; the bill-to of a unit account comes from Residency.
  defaulters: { defaulterAccounts: async () => ({ items: [], next: null }) },
  occupants: { getPrimaryOccupants: async () => [] },
};
const PROPERTIES = [
  { tenantId: TENANT_A, id: PROPERTY_A },
  { tenantId: TENANT_A, id: PROPERTY_A2 },
  { tenantId: TENANT_B, id: PROPERTY_B },
];
const facts = async (tenantId: string, list: readonly string[]) =>
  PROPERTIES.filter((p) => p.tenantId === tenantId && list.includes(p.id)).map((p) => ({
    id: p.id,
    name: 'Synthetic Meadows',
    status: 'active',
    timezone: 'Asia/Kolkata',
    notificationTypes: ['announcement'],
  }));
const directory = {
  getMembers: async (tenantId: string, propertyId: string, list: readonly string[]) => {
    const wanted = new Set(list);
    return members
      .filter((m) => m.tenantId === tenantId && m.propertyId === propertyId && wanted.has(m.id))
      .map((m) => ({
        id: m.id,
        name: 'Synthetic Resident',
        email: `r-${m.id}@example.test`,
        mobile: null,
        status: 'active',
      }));
  },
};

const serviceDeps = (): AnnouncementServiceDeps => ({
  uow: realUow(),
  denials: { recordDenied: async (d) => void denials.push(d) },
  ids,
  clock,
  properties: { facts },
  modules: { isEnabled: async () => true },
  plans: { enabledChannels: async () => ['in_app', 'email', 'whatsapp'], monthlyNotificationLimit: async () => null },
  directory,
  quota: { isAnnouncementQuotaExhausted: async () => quotaExhausted },
  audience,
  storage,
  memberOfUser: {
    memberIdForUser: async ({ userId, propertyId }) =>
      userId === RESIDENT_USER ? (members.find((m) => m.propertyId === propertyId)?.id ?? null) : null,
  },
});

const fanOutDeps = (uow: CommunicationsAnnouncementUnitOfWork = realUow()): AnnouncementFanOutDeps => ({
  uow,
  ids,
  clock,
  properties: { facts },
  plans: { enabledChannels: async () => ['in_app', 'email', 'whatsapp'], monthlyNotificationLimit: async () => null },
  directory,
  audience,
  backfill: { isDone: async () => true, schedule: async () => undefined },
  monitor: { count: () => undefined, alert: () => undefined },
});

/** R47: the tenant job's dependencies (the plan and the audience are checked again when a scheduled one is due). */
const schedulerDeps = (over: Partial<AnnouncementSchedulerDeps> = {}): AnnouncementSchedulerDeps => ({
  uow: realUow(),
  clock,
  properties: {
    properties: async (tenantId) =>
      PROPERTIES.filter((p) => p.tenantId === tenantId).map((p) => ({
        id: p.id,
        status: 'active',
        timezone: 'Asia/Kolkata',
      })),
  },
  modules: { isEnabled: async () => true },
  monitor: { count: () => undefined, alert: () => undefined },
  quota: { isAnnouncementQuotaExhausted: async () => quotaExhausted },
  audience,
  ...over,
});

const actor = (
  role: TenantRole,
  tenantId = TENANT_A,
  propertyId: string | null = PROPERTY_A,
  userId = USER,
): Actor => ({
  userId,
  sessionId: ids.next(),
  isPlatformAdmin: false,
  activeTenantId: tenantId,
  activePropertyId: propertyId,
  grants: [{ role, tenantId, propertyId: role === 'TENANT_ADMIN' ? null : propertyId } as Grant],
});

function addMembers(n: number, tenantId = TENANT_A, propertyId = PROPERTY_A, ancestry: string[] = [NODE]): Member[] {
  const made: Member[] = [];
  for (let i = 0; i < n; i += 1) {
    const unitId = ids.next();
    units.push({ id: unitId, tenantId, propertyId, ancestry, unitTypeId: NODE });
    made.push({ id: ids.next(), tenantId, propertyId, unitId });
  }
  members.push(...made);
  return made;
}

async function draft(over: Record<string, unknown> = {}, who: Actor = actor('TENANT_ADMIN'), propertyId = PROPERTY_A) {
  const r = await new AnnouncementService(serviceDeps()).create(
    who,
    propertyId,
    {
      title: 'Water supply on Sunday',
      body: 'The water supply stops from 10:00 to 14:00 on Sunday.',
      audience: { kind: 'property' },
      channels: ['in_app', 'email'],
      ...over,
    },
    meta,
  );
  if (!r.ok) throw new Error(`draft: ${r.error.code}`);
  return r.value;
}

const sendNow = (id: string, version: number, key: string, propertyId = PROPERTY_A, who = actor('TENANT_ADMIN')) =>
  new AnnouncementService(serviceDeps()).send(
    who,
    propertyId,
    id,
    { version, scheduledAt: null, idempotency: { key, requestHash: `hash-${key}` } },
    meta,
  );

const fanOut = (id: string, uow?: CommunicationsAnnouncementUnitOfWork, tenantId = TENANT_A, propertyId = PROPERTY_A) =>
  new AnnouncementFanOut({ ...fanOutDeps(uow), chunkSize: 500 }).run({
    tenantId,
    propertyId,
    announcementId: id,
    eventId: ids.next(),
  });

const countsOf = async (id: string) =>
  (
    await superRows<{ email: number; email_people: number; in_app: number; notified: number; recipients: number }>(
      `SELECT
         (SELECT count(*)::int FROM communications.message WHERE source_event_id = $1 AND channel = 'email') AS email,
         (SELECT count(DISTINCT recipient_id)::int FROM communications.message
           WHERE source_event_id = $1 AND channel = 'email') AS email_people,
         (SELECT count(*)::int FROM communications.in_app_item WHERE source_event_id = $1) AS in_app,
         (SELECT count(*)::int FROM communications.announcement_recipient
           WHERE announcement_id = $2 AND notified_at IS NOT NULL) AS notified,
         (SELECT count(*)::int FROM communications.announcement_recipient WHERE announcement_id = $2) AS recipients`,
      [`announcement:${id}`, id],
    )
  )[0]!;

describe('COM-04 migration 0138: announcement, announcement_attachment, announcement_recipient', () => {
  it('NFR-08: RLS is enabled and forced on every table, with the tenant and RESTRICTIVE property policies', async () => {
    const rows = await superRows<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'communications' AND c.relname = ANY($1::text[])`,
      [[...COMMUNICATIONS_ANNOUNCEMENT_TABLES]],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...COMMUNICATIONS_ANNOUNCEMENT_TABLES].sort());
    for (const r of rows) expect([r.relname, r.on, r.forced]).toEqual([r.relname, true, true]);
    const policies = await superRows<{ p: string; permissive: string }>(
      `SELECT tablename || '.' || policyname AS p, permissive FROM pg_policies
        WHERE schemaname = 'communications' AND tablename = ANY($1::text[]) ORDER BY 1`,
      [[...COMMUNICATIONS_ANNOUNCEMENT_TABLES]],
    );
    expect(policies).toEqual(
      [...COMMUNICATIONS_ANNOUNCEMENT_TABLES].sort().flatMap((t) => [
        { p: `${t}.property_scope`, permissive: 'RESTRICTIVE' },
        { p: `${t}.tenant_isolation`, permissive: 'PERMISSIVE' },
      ]),
    );
  });

  it('COM-04: ps_app never deletes; reporting and the system role have no access', async () => {
    const rows = await superRows<{ g: string }>(
      `SELECT grantee || ':' || table_name || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = ANY($1::text[])
          AND (grantee IN ('ps_readonly', 'ps_system') OR (grantee = 'ps_app' AND privilege_type = 'DELETE'))`,
      [[...COMMUNICATIONS_ANNOUNCEMENT_TABLES]],
    );
    expect(rows).toEqual([]);
  });

  it('COM-04 / OQ-326: the database refuses a long title, an unknown audience kind or channel, a scheduled row without its time, a numbered key and a second row per member', async () => {
    const a = ids.next();
    const insert = (over: Record<string, string>) =>
      db.superPool.query(
        `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status, scheduled_at)
         VALUES ($1, $2, $3, ${over.title ?? "'T'"}, 'B', ${over.audience ?? `'{"kind":"property"}'`}::jsonb,
                 ${over.channels ?? "ARRAY['email']"}::text[], ${over.status ?? "'draft'"}, ${over.scheduledAt ?? 'NULL'})`,
        [ids.next(), TENANT_A, PROPERTY_A],
      );
    await expect(insert({ title: `repeat('x', 151)` })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ audience: `'{"kind":"tower"}'` })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ channels: "ARRAY['sms']" })).rejects.toMatchObject({ code: '23514' });
    await expect(insert({ status: "'scheduled'" })).rejects.toMatchObject({ code: '23514' });
    await db.superPool.query(
      `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels)
       VALUES ($1, $2, $3, 'T', 'B', '{"kind":"property"}', ARRAY['email'])`,
      [a, TENANT_A, PROPERTY_A],
    );
    await expect(
      db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes)
         VALUES ($1, $2, $3, $4, 'announcements/GM-2026-27-00001.pdf', 'a.pdf', 'application/pdf', 10)`,
        [ids.next(), TENANT_A, PROPERTY_A, a],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    const m = ids.next();
    const recipient = () =>
      db.superPool.query(
        `INSERT INTO communications.announcement_recipient (id, tenant_id, property_id, announcement_id, member_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [ids.next(), TENANT_A, PROPERTY_A, a, m],
      );
    await recipient();
    await expect(recipient()).rejects.toMatchObject({ code: '23505' });
  });
});

describe('COM-04 the use cases on PostgreSQL', () => {
  it('COM-04: create, edit with version, list, send now, fan-out, /me read and the notice title', async () => {
    const [m1] = addMembers(3, TENANT_A, PROPERTY_A2);
    const admin = actor('TENANT_ADMIN', TENANT_A, PROPERTY_A2);
    const s = new AnnouncementService(serviceDeps());
    const a = await draft({}, admin, PROPERTY_A2);
    const edited = await s.update(admin, PROPERTY_A2, a.id, { version: 1, title: 'Water supply update' }, meta);
    expect(edited.ok && edited.value).toMatchObject({ title: 'Water supply update', version: 2 });
    const stale = await s.update(admin, PROPERTY_A2, a.id, { version: 1, title: 'Stale' }, meta);
    expect(stale.ok || stale.error.code).toBe('VERSION_CONFLICT');
    const list = await s.list(admin, PROPERTY_A2, { limit: 10 }, meta);
    expect(list.ok && list.value.items.map((i) => i.id)).toEqual([a.id]);
    const sent = await sendNow(a.id, 2, 'pg-send-000000001', PROPERTY_A2, admin);
    expect(sent.ok && sent.value).toMatchObject({ replayed: false, body: { status: 'sending', version: 3 } });
    const events = await superRows<{ type: string }>(
      `SELECT type FROM communications.outbox_event WHERE aggregate_id = $1`,
      [a.id],
    );
    expect(events).toEqual([{ type: CommunicationsEvents.AnnouncementSendRequested }]);
    expect(await fanOut(a.id, undefined, TENANT_A, PROPERTY_A2)).toEqual({ kind: 'sent', recipients: 3, notified: 3 });
    expect(await countsOf(a.id)).toEqual({ email: 3, email_people: 3, in_app: 3, notified: 3, recipients: 3 });
    const resident = actor('CONSUMER', TENANT_A, PROPERTY_A2, RESIDENT_USER);
    const mine = await new MyAnnouncementService(serviceDeps()).list(resident, { limit: 10 }, meta);
    expect(mine.ok && mine.value.items.map((i) => i.id)).toEqual([a.id]);
    expect(m1).toBeDefined();
    const titles = await createAnnouncementTitleQuery(realUow()).titles(TENANT_A, PROPERTY_A2, [a.id]);
    expect([...titles.entries()]).toEqual([[a.id, 'Water supply update']]);
  });

  it('OQ-326: a signed upload, the magic-byte confirm and the signed download on the read', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const u = await s.requestAttachmentUpload(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      a.id,
      { contentType: 'image/png', sizeBytes: 2048, fileName: 'map.png' },
      meta,
    );
    if (!u.ok) throw new Error(u.error.code);
    storage.stored(u.value.key, { contentType: 'image/png', sizeBytes: 2048, head: PNG });
    const c = await s.confirmAttachment(actor('TENANT_ADMIN'), PROPERTY_A, a.id, u.value.attachmentId, meta);
    expect(c.ok).toBe(true);
    const read = await s.get(actor('TENANT_ADMIN'), PROPERTY_A, a.id, meta);
    // A15 (R50 M1, OQ-422): the download signs the final key (the confirm copied the pending upload there).
    const finalKey = announcementAttachmentKey(TENANT_A, PROPERTY_A, a.id, u.value.attachmentId);
    expect(read.ok && read.value.attachments).toEqual([
      expect.objectContaining({ fileName: 'map.png', downloadUrl: `https://downloads.invalid/${finalKey}` }),
    ]);
  });

  it('OQ-336: at 100% of the plan the send is 422 PLAN_LIMIT_REACHED; nothing is written', async () => {
    addMembers(1);
    const a = await draft();
    quotaExhausted = true;
    try {
      const r = await sendNow(a.id, 1, 'pg-send-limit-0001');
      expect(r.ok || r.error.code).toBe('PLAN_LIMIT_REACHED');
    } finally {
      quotaExhausted = false;
    }
    expect(await superRows(`SELECT 1 FROM communications.outbox_event WHERE aggregate_id = $1`, [a.id])).toEqual([]);
    expect(await superRows(`SELECT status FROM communications.announcement WHERE id = $1`, [a.id])).toEqual([
      { status: 'draft' },
    ]);
  });

  it('BR-COM-02 / ADR-0007 @concurrency: a parallel second send with the same key is a replay; with another key 409', async () => {
    // Its own audience: test:concurrency runs this test alone (-t @concurrency), without the members the others add.
    addMembers(1);
    const a = await draft();
    const [x, y] = await Promise.all([sendNow(a.id, 1, 'pg-par-key-00001'), sendNow(a.id, 1, 'pg-par-key-00001')]);
    expect([x.ok && x.value.replayed, y.ok && y.value.replayed].sort()).toEqual([false, true]);
    const other = await sendNow(a.id, 1, 'pg-par-key-00002');
    expect(other.ok || other.error.code).toBe('INVALID_STATE');
    const events = await superRows(`SELECT 1 FROM communications.outbox_event WHERE aggregate_id = $1`, [a.id]);
    expect(events).toHaveLength(1);
  });
});

describe('COM-04 the scheduled send on the simulated clock (PostgreSQL)', () => {
  it('COM-04: a scheduled send fires at its time, a cancelled one never does, a past-due one is caught up', async () => {
    const s = new AnnouncementService(serviceDeps());
    const admin = actor('TENANT_ADMIN');
    const start = now;
    const schedule = async (minutes: number, key: string) => {
      const a = await draft();
      const r = await s.send(
        admin,
        PROPERTY_A,
        a.id,
        {
          version: 1,
          scheduledAt: new Date(start.getTime() + minutes * 60_000),
          idempotency: { key, requestHash: key },
        },
        meta,
      );
      if (!r.ok) throw new Error(r.error.code);
      return a;
    };
    const due = await schedule(30, 'pg-sched-key-001');
    const cancelled = await schedule(30, 'pg-sched-key-002');
    const late = await schedule(10, 'pg-sched-key-003');
    expect((await s.cancel(admin, PROPERTY_A, cancelled.id, { version: 2 }, meta)).ok).toBe(true);
    // R47: the job's dependencies gain the plan and the audience (schedulerDeps).
    const scheduler = new AnnouncementScheduler(schedulerDeps());
    try {
      now = new Date(start.getTime() + 5 * 60_000);
      expect(await scheduler.runTenant(TENANT_A)).toMatchObject({ fired: 0 });
      // The worker was down from minute 5 to minute 45: both due ones fire at the next tick (catch-up).
      now = new Date(start.getTime() + 45 * 60_000);
      expect(await scheduler.runTenant(TENANT_A)).toMatchObject({ fired: 2 });
      expect(await scheduler.runTenant(TENANT_A)).toMatchObject({ fired: 0 });
      const rows = await superRows<{ id: string; status: string }>(
        `SELECT id::text, status FROM communications.announcement WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[due.id, cancelled.id, late.id]],
      );
      expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
        [due.id]: 'sending',
        [cancelled.id]: 'cancelled',
        [late.id]: 'sending',
      });
      const fired = await superRows<{ aggregate_id: string }>(
        `SELECT aggregate_id::text FROM communications.outbox_event WHERE type = $1 AND aggregate_id = ANY($2::uuid[])`,
        [CommunicationsEvents.AnnouncementSendRequested, [due.id, cancelled.id, late.id]],
      );
      expect(fired.map((r) => r.aggregate_id).sort()).toEqual([due.id, late.id].sort());
    } finally {
      now = start;
    }
  });
});

describe('BR-COM-02 @concurrency the fan-out at scale', () => {
  it('BR-COM-02 @concurrency: 7,500 recipients x 2 channels, a worker killed mid-batch and two workers resuming: every recipient exactly once per channel', async () => {
    const big = ids.next();
    PROPERTIES.push({ tenantId: TENANT_A, id: big });
    addMembers(7500, TENANT_A, big);
    const admin = actor('TENANT_ADMIN', TENANT_A, big);
    const a = await draft({}, admin, big);
    const sent = await sendNow(a.id, 1, 'pg-big-send-0001', big, admin);
    expect(sent.ok).toBe(true);
    // Transactions: 1 read, 15 recipient chunks, 1 resolved mark, then a peek and a write per notify chunk: kill the 6th write.
    const dying = killingUow(1 + 15 + 1 + 2 * 6);
    await expect(fanOut(a.id, dying, TENANT_A, big)).rejects.toThrow('killed');
    const mid = await countsOf(a.id);
    expect(mid.recipients).toBe(7500);
    expect(mid.notified).toBe(2500);
    expect(mid.email).toBe(2500);
    const [w1, w2] = await Promise.all([
      fanOut(a.id, undefined, TENANT_A, big),
      fanOut(a.id, undefined, TENANT_A, big),
    ]);
    expect([w1.kind, w2.kind]).toContain('sent');
    expect(await countsOf(a.id)).toEqual({
      email: 7500,
      email_people: 7500,
      in_app: 7500,
      notified: 7500,
      recipients: 7500,
    });
    const dupes = await superRows(
      `SELECT recipient_id, channel FROM communications.message WHERE source_event_id = $1
          GROUP BY recipient_id, channel HAVING count(*) > 1`,
      [`announcement:${a.id}`],
    );
    expect(dupes).toEqual([]);
    expect(await superRows(`SELECT status FROM communications.announcement WHERE id = $1`, [a.id])).toEqual([
      { status: 'sent' },
    ]);
  }, 600_000);

  it('BR-COM-02 @concurrency: a 5,000-unit structure-node fan-out killed while writing recipients resumes with no duplicates', async () => {
    const big = ids.next();
    const tower = ids.next();
    PROPERTIES.push({ tenantId: TENANT_A, id: big });
    addMembers(5000, TENANT_A, big, [tower, ids.next()]);
    addMembers(10, TENANT_A, big, [ids.next()]); // another tower: not in the audience
    const admin = actor('TENANT_ADMIN', TENANT_A, big);
    const a = await draft(
      { audience: { kind: 'structure_nodes', structureNodeIds: [tower] }, channels: ['in_app'] },
      admin,
      big,
    );
    expect((await sendNow(a.id, 1, 'pg-tower-send-01', big, admin)).ok).toBe(true);
    await expect(fanOut(a.id, killingUow(4), TENANT_A, big)).rejects.toThrow('killed');
    expect((await countsOf(a.id)).recipients).toBe(1000);
    expect(await fanOut(a.id, undefined, TENANT_A, big)).toEqual({ kind: 'sent', recipients: 5000, notified: 5000 });
    expect(await countsOf(a.id)).toEqual({ email: 0, email_people: 0, in_app: 5000, notified: 5000, recipients: 5000 });
  }, 600_000);
});

describe('@isolation NFR-08 announcements across tenants and properties', () => {
  it('NFR-08 @isolation: another tenant and another property get 404 (logged); RLS hides the rows', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    denials.length = 0;
    const other = await s.get(actor('TENANT_ADMIN', TENANT_B, PROPERTY_B), PROPERTY_B, a.id, meta);
    expect(other.ok || other.error.code).toBe('NOT_FOUND');
    const pm = await s.get(actor('PROPERTY_MANAGER', TENANT_A, PROPERTY_A2), PROPERTY_A2, a.id, meta);
    expect(pm.ok || pm.error.code).toBe('NOT_FOUND');
    expect(denials).toHaveLength(2);
    for (const table of COMMUNICATIONS_ANNOUNCEMENT_TABLES) {
      const seen = await withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
        tx.client.query(`SELECT 1 FROM communications.${table}`),
      );
      expect(seen.rows, table).toEqual([]);
    }
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels)
           VALUES ($1, $2, $3, 'T', 'B', '{"kind":"property"}', ARRAY['email'])`,
          [ids.next(), TENANT_A, PROPERTY_A],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('NFR-08 @isolation: the fan-out and the scheduled job of tenant B never touch tenant A', async () => {
    addMembers(1);
    const a = await draft();
    expect((await sendNow(a.id, 1, 'pg-iso-send-0001')).ok).toBe(true);
    expect(await fanOut(a.id, undefined, TENANT_B, PROPERTY_B)).toEqual({ kind: 'missing' });
    expect(await fanOut(a.id, undefined, TENANT_A, PROPERTY_A2)).toEqual({ kind: 'missing' });
    const scheduler = new AnnouncementScheduler(
      schedulerDeps({ clock: { now: () => new Date(now.getTime() + 3_600_000) } }),
    );
    expect(await scheduler.runTenant(TENANT_B)).toMatchObject({ fired: 0, resumed: 0 });
    expect((await countsOf(a.id)).recipients).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Contract-test proposals (I7 slice 7, CT). Target: packages/infrastructure/communications/test/announcements.int.test.ts
// (append at end). The RESTRICTIVE property policy at the database with no repository filter (M14 USING true, M18 WITH CHECK
// true) and the repository survivors listed in mutants.md. Synthetic data only.
// ---------------------------------------------------------------------------------------------------------------------------
describe('CT NFR-08 the announcement property policy at the database (no repository filter)', () => {
  const rawIds = (tenantId: string | null, propertyId: string | null, table: string) =>
    (async () => {
      const client = await db.appPool.connect();
      try {
        await client.query('BEGIN');
        if (tenantId) await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        if (propertyId) await client.query(`SELECT set_config('app.property_id', $1, true)`, [propertyId]);
        const { rows } = await client.query<{ id: string }>(`SELECT id::text FROM communications.${table}`);
        return rows.map((r) => r.id);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    })();

  it('NFR-08 @isolation: on ps_app, another property of the tenant never reads a property’s announcement, file or recipient', async () => {
    addMembers(1);
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const u = await s.requestAttachmentUpload(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      a.id,
      { contentType: 'image/png', sizeBytes: 8, fileName: 'map.png' },
      meta,
    );
    if (!u.ok) throw new Error(u.error.code);
    const sent = await sendNow(a.id, 1, `ct-pol-${a.id.slice(-8)}`);
    if (!sent.ok) throw new Error(sent.error.code);
    await fanOut(a.id);
    const own = async (table: string, col: string) =>
      (await superRows<{ id: string }>(`SELECT id::text FROM communications.${table} WHERE ${col} = $1`, [a.id])).map(
        (r) => r.id,
      );
    const cases: [string, string[]][] = [
      ['announcement', await own('announcement', 'id')],
      ['announcement_attachment', await own('announcement_attachment', 'announcement_id')],
      ['announcement_recipient', await own('announcement_recipient', 'announcement_id')],
    ];
    for (const [table, mine] of cases) {
      expect(mine.length, table).toBeGreaterThan(0);
      const other = await rawIds(TENANT_A, PROPERTY_A2, table);
      for (const id of mine) expect(other, table).not.toContain(id);
      const same = await rawIds(TENANT_A, PROPERTY_A, table);
      for (const id of mine) expect(same, table).toContain(id);
      expect(await rawIds(null, null, table), table).toEqual([]);
    }
  });

  it('NFR-08 @isolation: on ps_app, a write in another property’s scope is refused by the policy (42501)', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: PROPERTY_A2 }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels)
           VALUES ($1, $2, $3, 'T', 'B', '{"kind":"property"}', ARRAY['email'])`,
          [ids.next(), TENANT_A, PROPERTY_A],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('CT COM-04 / OQ-335 the announcement repository guards on PostgreSQL (its own contract, no use case in front)', () => {
  const scope = { tenantId: TENANT_A, propertyId: PROPERTY_A, userId: USER };
  const content = {
    title: 'Edited title',
    body: 'Edited body.',
    audience: { kind: 'property' as const },
    channels: ['email' as const],
  };

  it('OQ-335: updateContent refuses a stale version and a row that is not a draft', async () => {
    const a = await draft();
    const stale = await realUow().run(scope, (tx) =>
      tx.announcements.updateContent(a.id, content as never, a.version + 1),
    );
    expect(stale).toBeNull();
    const fresh = await realUow().run(scope, (tx) => tx.announcements.updateContent(a.id, content as never, a.version));
    expect(fresh).toMatchObject({ title: 'Edited title', version: a.version + 1 });
  });

  it('OQ-335: transition refuses a move whose `from` is not the row status (a cancelled row never starts sending)', async () => {
    const a = await draft();
    const cancelled = await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'cancelled' }, { cancelledAt: now }, a.version),
    );
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    const restarted = await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'sending' }, { sendStartedAt: now }, null),
    );
    expect(restarted).toBeNull();
    const [row] = await superRows<{ status: string }>(`SELECT status FROM communications.announcement WHERE id = $1`, [
      a.id,
    ]);
    expect(row?.status).toBe('cancelled');
  });

  it('COM-04: the scheduled time survives the move to sending (a transition without the field keeps it)', async () => {
    const a = await draft();
    const at = new Date(now.getTime() + 3_600_000);
    await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'scheduled' }, { scheduledAt: at }, a.version),
    );
    const moved = await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'scheduled', to: 'sending' }, { sendStartedAt: at }, null),
    );
    expect(moved?.scheduledAt?.toISOString()).toBe(at.toISOString());
  });

  it('BR-COM-02: recipients are resolved once: a second mark (a resumed fan-out) keeps the first time and count', async () => {
    const a = await draft();
    await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'sending' }, { sendStartedAt: now }, a.version),
    );
    const first = new Date(now.getTime() + 1000);
    await realUow().run(scope, (tx) => tx.announcements.markRecipientsResolved(a.id, 7, first));
    await realUow().run(scope, (tx) =>
      tx.announcements.markRecipientsResolved(a.id, 9, new Date(first.getTime() + 60_000)),
    );
    const [row] = await superRows<{ at: Date; n: number }>(
      `SELECT recipients_resolved_at AS at, recipient_count AS n FROM communications.announcement WHERE id = $1`,
      [a.id],
    );
    expect([row?.at.toISOString(), row?.n]).toEqual([first.toISOString(), 7]);
  });

  it('COM-04: a sending row is stale only when its last progress is strictly before the cutoff', async () => {
    const a = await draft();
    await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'sending' }, { sendStartedAt: now }, a.version),
    );
    const [row] = await superRows<{ u: Date }>(
      `SELECT updated_at AS u FROM communications.announcement WHERE id = $1`,
      [a.id],
    );
    const at = row!.u;
    const staleAt = await realUow().run(scope, (tx) => tx.announcements.staleSending(at, 100));
    expect(staleAt.map((x) => x.id)).not.toContain(a.id);
    const staleAfter = await realUow().run(scope, (tx) =>
      tx.announcements.staleSending(new Date(at.getTime() + 1), 100),
    );
    expect(staleAfter.map((x) => x.id)).toContain(a.id);
  });

  it('OQ-326: a file is read only under its own announcement; a confirm happens once (a second confirm is false and keeps the time)', async () => {
    const a = await draft();
    const b = await draft();
    const u = await new AnnouncementService(serviceDeps()).requestAttachmentUpload(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      a.id,
      { contentType: 'image/png', sizeBytes: 8, fileName: 'map.png' },
      meta,
    );
    if (!u.ok) throw new Error(u.error.code);
    const fileId = u.value.attachmentId;
    expect(await realUow().run(scope, (tx) => tx.announcementAttachments.get(fileId, b.id))).toBeNull();
    expect(await realUow().run(scope, (tx) => tx.announcementAttachments.get(fileId, a.id))).toMatchObject({
      id: fileId,
    });
    const first = new Date(now.getTime() + 1000);
    expect(await realUow().run(scope, (tx) => tx.announcementAttachments.confirm(fileId, first))).toBe(true);
    expect(
      await realUow().run(scope, (tx) =>
        tx.announcementAttachments.confirm(fileId, new Date(first.getTime() + 60_000)),
      ),
    ).toBe(false);
    const [row] = await superRows<{ c: Date }>(
      `SELECT confirmed_at AS c FROM communications.announcement_attachment WHERE id = $1`,
      [fileId],
    );
    expect(row?.c.toISOString()).toBe(first.toISOString());
  });

  it('BR-COM-02: the recipient repository counts, locks and pages per announcement', async () => {
    const a = await draft();
    const b = await draft();
    const [m1, m2, m3] = [ids.next(), ids.next(), ids.next()].sort();
    await realUow().run(scope, async (tx) => {
      await tx.announcementRecipients.insertMany(a.id, [m1!, m2!]);
      await tx.announcementRecipients.insertMany(b.id, [m1!, m2!, m3!]);
    });
    // count and pendingCount are per announcement (never the tenant's rows of other announcements).
    expect(await realUow().run(scope, (tx) => tx.announcementRecipients.count(a.id))).toBe(2);
    expect(await realUow().run(scope, (tx) => tx.announcementRecipients.pendingCount(b.id))).toBe(3);
    await realUow().run(scope, (tx) => tx.announcementRecipients.markNotified(a.id, [m1!], now));
    expect(await realUow().run(scope, (tx) => tx.announcementRecipients.pendingCount(a.id))).toBe(1);
    // A member already notified (by another worker that committed after this one peeked) is never locked again.
    expect(await realUow().run(scope, (tx) => tx.announcementRecipients.lockPending(a.id, [m1!, m2!]))).toEqual([m2]);
  });

  it('COM-04: /me pages never repeat the announcement at the cursor', async () => {
    const m = ids.next();
    const made: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const x = await draft();
      await realUow().run(scope, async (tx) => {
        await tx.announcements.transition(x.id, { from: 'draft', to: 'sending' }, { sendStartedAt: now }, x.version);
        await tx.announcementRecipients.insertMany(x.id, [m]);
      });
      made.push(x.id);
    }
    const p1 = await realUow().run(scope, (tx) => tx.announcementRecipients.pageForMembers([m], { limit: 1 }));
    expect(p1.items).toHaveLength(1);
    expect(p1.nextCursor).toBe(p1.items[0]);
    const p2 = await realUow().run(scope, (tx) =>
      tx.announcementRecipients.pageForMembers([m], { limit: 1, cursor: p1.nextCursor! }),
    );
    expect(p2.items).toHaveLength(1);
    expect(p2.items).not.toEqual(p1.items);
    expect([...p1.items, ...p2.items].sort()).toEqual([...made].sort());
  });

  it('COM-04: touch is the progress mark: a touched sending row is no longer stale', async () => {
    const a = await draft();
    await realUow().run(scope, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'sending' }, { sendStartedAt: now }, a.version),
    );
    const saved = now;
    try {
      now = new Date(saved.getTime() + 10 * 60_000);
      const cutoff = new Date(now.getTime() - 5 * 60_000);
      expect(
        (await realUow().run(scope, (tx) => tx.announcements.staleSending(cutoff, 100))).map((x) => x.id),
      ).toContain(a.id);
      await realUow().run(scope, (tx) => tx.announcements.touch(a.id));
      expect(
        (await realUow().run(scope, (tx) => tx.announcements.staleSending(cutoff, 100))).map((x) => x.id),
      ).not.toContain(a.id);
    } finally {
      now = saved;
    }
  });
});

// M10, M11, M19 (an allowlist widened in the migration) and M13 (the storage key unique). Its import is at the top.

describe('CT COM-04 migration 0138 allowlists match the domain exactly; one row per stored object', () => {
  const arrayAfter = (def: string, marker: string) => {
    const at = def.indexOf(marker);
    expect(at, marker).toBeGreaterThanOrEqual(0);
    const open = def.indexOf('ARRAY[', at);
    const body = def.slice(open, def.indexOf(']', open));
    return [...body.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
  };

  it('COM-04 / OQ-335: the audience kinds, statuses and channels the database accepts are exactly the domain lists', async () => {
    const defs = (
      await superRows<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
          WHERE conrelid = 'communications.announcement'::regclass AND contype = 'c'`,
      )
    ).map((r) => r.def);
    const one = (needle: string) => {
      const hit = defs.filter((d) => d.includes(needle));
      expect(hit.length, needle).toBeGreaterThan(0);
      return hit[0]!;
    };
    expect(arrayAfter(one("->> 'kind'"), "->> 'kind'")).toEqual([...CtKinds].sort());
    expect(arrayAfter(one('status = ANY'), 'status = ANY')).toEqual([...CtStatuses].sort());
    expect(arrayAfter(one('channels <@'), 'channels <@')).toEqual(['email', 'in_app', 'whatsapp']);
  });

  it('OQ-326: two attachment rows never share a storage key', async () => {
    const a = await draft();
    const key = `announcements/${TENANT_A}/${PROPERTY_A}/${a.id}/${ids.next()}`;
    const insert = () =>
      db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes)
         VALUES ($1, $2, $3, $4, $5, 'a.pdf', 'application/pdf', 10)`,
        [ids.next(), TENANT_A, PROPERTY_A, a.id, key],
      );
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
  });

  it('OQ-335: the database refuses a body of 5,001 characters and a `sent` row without its sent time and resolved recipients', async () => {
    const insert = (body: string, status: string, extra = '') =>
      db.superPool.query(
        `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status${extra ? ', send_started_at' : ''})
         VALUES ($1, $2, $3, 'T', ${body}, '{"kind":"property"}', ARRAY['email'], '${status}'${extra ? `, ${extra}` : ''})`,
        [ids.next(), TENANT_A, PROPERTY_A],
      );
    await insert(`repeat('x', 5000)`, 'draft');
    await expect(insert(`repeat('x', 5001)`, 'draft')).rejects.toMatchObject({ code: '23514' });
    await expect(insert(`'B'`, 'sent', 'now()')).rejects.toMatchObject({ code: '23514' });
  });

  it('OQ-326: the database refuses a file of 5 MB + 1 byte and takes exactly 5 MB', async () => {
    const a = await draft();
    const insert = (size: number) =>
      db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes)
         VALUES ($1, $2, $3, $4, $5, 'a.pdf', 'application/pdf', $6)`,
        [ids.next(), TENANT_A, PROPERTY_A, a.id, `announcements/${TENANT_A}/${PROPERTY_A}/${a.id}/${ids.next()}`, size],
      );
    await insert(5 * 1024 * 1024);
    await expect(insert(5 * 1024 * 1024 + 1)).rejects.toMatchObject({ code: '23514' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// PROBE F2 (I7 slice 7 CT). Target: packages/infrastructure/communications/test/announcements.int.test.ts (append at end).
// FAILS on c113a2c4: OQ-326 (accepted) says attachments are "linked from email and WhatsApp", and the brief says WhatsApp
// carries the deep link by announcement UUID. The only WhatsApp mapping of `communications.announcement` (0117,
// ps_communications_announcement_v1) has the variables recipient.name, property.name and announcement.title: no
// announcement.link, so a WhatsApp recipient gets no way to the announcement or its files. OQ-388 fixed the same gap for
// receipts with `_v2` mappings loaded `pending`.
// ---------------------------------------------------------------------------------------------------------------------------
describe('CT probe F2 OQ-326 the WhatsApp announcement carries the deep link', () => {
  it('OQ-326: a platform WhatsApp mapping of communications.announcement has the announcement.link variable', async () => {
    const rows = await superRows<{ name: string; variables: string[]; approval_status: string }>(
      `SELECT provider_template_name AS name, variables, approval_status FROM communications.whatsapp_template
        WHERE tenant_id IS NULL AND template_key = 'communications.announcement'`,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.some((r) => r.variables.includes('announcement.link')),
      JSON.stringify(rows),
    ).toBe(true);
    // Adapted (owner ruling R46): the link travels in the `_v2` mapping, loaded pending (0141, the 0132 precedent); v1 stays.
    expect(rows.find((r) => r.name === 'ps_communications_announcement_v2')).toEqual({
      name: 'ps_communications_announcement_v2',
      variables: ['recipient.name', 'property.name', 'announcement.title', 'announcement.link'],
      approval_status: 'pending',
    });
    expect(rows.find((r) => r.name === 'ps_communications_announcement_v1')?.variables).not.toContain(
      'announcement.link',
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 7 fix pass (owner rulings R46 to R50, 2026-12-14): migrations 0139 to 0142 and the adapters they need.
// ---------------------------------------------------------------------------------------------------------------------------

const scopeA = { tenantId: TENANT_A, propertyId: PROPERTY_A, userId: USER };
const toSending = async (id: string, version: number) =>
  realUow().run(scopeA, (tx) =>
    tx.announcements.transition(id, { from: 'draft', to: 'sending' }, { sendStartedAt: now }, version),
  );

describe('R47 / R50 migration 0139: cancel reason, resume count, expired uploads', () => {
  it('R47: the database takes exactly the domain cancel reasons, and a reason only on a cancelled row', async () => {
    const [def] = await superRows<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'communications.announcement'::regclass AND conname = 'announcement_cancel_reason'`,
    );
    expect(
      [...def!.def.matchAll(/'([a-z_]+)'/g)]
        .map((m) => m[1])
        .filter((x) => x !== 'cancelled')
        .sort(),
    ).toEqual([...AnnouncementCancelReasons].sort());
    const insert = (status: string, reason: string) =>
      db.superPool.query(
        `INSERT INTO communications.announcement (id, tenant_id, property_id, title, body, audience, channels, status, cancelled_at, cancel_reason)
         VALUES ($1, $2, $3, 'T', 'B', '{"kind":"property"}', ARRAY['email'], $4, now(), $5)`,
        [ids.next(), TENANT_A, PROPERTY_A, status, reason],
      );
    await insert('cancelled', 'too_late');
    await expect(insert('cancelled', 'cancelled_by_user')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('draft', 'too_late')).rejects.toMatchObject({ code: '23514' });
  });

  it('R50 M3: resume_count starts at 0 and is never negative; an upload is never both confirmed and expired', async () => {
    const a = await draft();
    expect(await superRows(`SELECT resume_count FROM communications.announcement WHERE id = $1`, [a.id])).toEqual([
      { resume_count: 0 },
    ]);
    await expect(
      db.superPool.query(`UPDATE communications.announcement SET resume_count = -1 WHERE id = $1`, [a.id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes, confirmed_at, expired_at)
         VALUES ($1, $2, $3, $4, $5, 'a.pdf', 'application/pdf', 10, now(), now())`,
        [ids.next(), TENANT_A, PROPERTY_A, a.id, `announcements/${TENANT_A}/${PROPERTY_A}/${a.id}/${ids.next()}`],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('R50 nit migration 0140: files and recipients belong to an announcement of their own tenant and property', () => {
  it("NFR-08: a file or a recipient naming another tenant's (or property's) announcement is refused by the foreign key", async () => {
    const a = await draft();
    const file = (tenantId: string, propertyId: string) =>
      db.superPool.query(
        `INSERT INTO communications.announcement_attachment
           (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes)
         VALUES ($1, $2, $3, $4, $5, 'a.pdf', 'application/pdf', 10)`,
        [ids.next(), tenantId, propertyId, a.id, `announcements/${tenantId}/${propertyId}/${a.id}/${ids.next()}`],
      );
    const recipient = (tenantId: string, propertyId: string) =>
      db.superPool.query(
        `INSERT INTO communications.announcement_recipient (id, tenant_id, property_id, announcement_id, member_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [ids.next(), tenantId, propertyId, a.id, ids.next()],
      );
    await expect(file(TENANT_B, PROPERTY_B)).rejects.toMatchObject({ code: '23503' });
    await expect(file(TENANT_A, PROPERTY_A2)).rejects.toMatchObject({ code: '23503' });
    await expect(recipient(TENANT_B, PROPERTY_B)).rejects.toMatchObject({ code: '23503' });
    await expect(recipient(TENANT_A, PROPERTY_A2)).rejects.toMatchObject({ code: '23503' });
    await file(TENANT_A, PROPERTY_A);
    await recipient(TENANT_A, PROPERTY_A);
  });
});

describe('R47 migration 0142: the auto-cancelled notice platform templates', () => {
  it('R47 / OQ-434: one platform default per text channel with a loaded revision, and a pending v1 WhatsApp mapping', async () => {
    const rows = await superRows<{ channel: string; revisions: number; wa: string | null }>(
      `SELECT t.channel, (SELECT count(*)::int FROM communications.notification_template_revision r
                           WHERE r.template_id = t.id AND r.change = 'loaded') AS revisions,
              w.provider_template_name AS wa
         FROM communications.notification_template t
         LEFT JOIN communications.whatsapp_template w ON w.id = t.whatsapp_template_id
        WHERE t.tenant_id IS NULL AND t.deleted_at IS NULL AND t.template_key = 'communications.announcement.auto_cancelled'
        ORDER BY t.channel`,
    );
    expect(rows).toEqual([
      { channel: 'email', revisions: 1, wa: null },
      { channel: 'in_app', revisions: 1, wa: null },
      { channel: 'whatsapp', revisions: 1, wa: 'ps_communications_announcement_auto_cancelled_v1' },
    ]);
    const [m] = await superRows<{ approval_status: string }>(
      `SELECT approval_status FROM communications.whatsapp_template
        WHERE tenant_id IS NULL AND provider_template_name = 'ps_communications_announcement_auto_cancelled_v1'`,
    );
    expect(m?.approval_status).toBe('pending');
  });
});

describe('R46 / R47 / R49 / R50 the announcement repositories on PostgreSQL', () => {
  it('R47: a system cancel stores its reason; the row reads it back', async () => {
    const a = await draft();
    const at = new Date(now.getTime() + 3_600_000);
    await realUow().run(scopeA, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'scheduled' }, { scheduledAt: at }, a.version),
    );
    const c = await realUow().run(scopeA, (tx) =>
      tx.announcements.transition(
        a.id,
        { from: 'scheduled', to: 'cancelled' },
        { cancelledAt: now, cancelReason: 'audience_empty' },
        a.version + 1,
      ),
    );
    expect(c).toMatchObject({ status: 'cancelled', cancelReason: 'audience_empty', version: a.version + 2 });
    expect(await realUow().run(scopeA, (tx) => tx.announcements.get(a.id))).toMatchObject({
      cancelReason: 'audience_empty',
      resumeCount: 0,
    });
  });

  it('R49 / OQ-437: updateContent edits a scheduled row (and its time) at its version; it stays scheduled; a sending row is refused', async () => {
    const a = await draft();
    const at = new Date(now.getTime() + 3_600_000);
    await realUow().run(scopeA, (tx) =>
      tx.announcements.transition(a.id, { from: 'draft', to: 'scheduled' }, { scheduledAt: at }, a.version),
    );
    const later = new Date(at.getTime() + 60_000);
    const content = {
      title: 'Moved',
      body: 'B',
      audience: { kind: 'property' as const },
      channels: ['email' as const],
    };
    const moved = await realUow().run(scopeA, (tx) => tx.announcements.updateContent(a.id, content, 2, later));
    expect(moved).toMatchObject({ status: 'scheduled', title: 'Moved', version: 3 });
    expect(moved?.scheduledAt?.toISOString()).toBe(later.toISOString());
    const b = await draft();
    await toSending(b.id, b.version);
    expect(await realUow().run(scopeA, (tx) => tx.announcements.updateContent(b.id, content, 2))).toBeNull();
  });

  it('R50 m5: bumpVersion moves the version by one', async () => {
    const a = await draft();
    await realUow().run(scopeA, (tx) => tx.announcements.bumpVersion(a.id));
    expect((await realUow().run(scopeA, (tx) => tx.announcements.get(a.id)))?.version).toBe(a.version + 1);
  });

  it('R50 M3: resumes are counted; past the cap a sending row is no longer stale-listed; stopResuming jumps past the cap', async () => {
    const a = await draft();
    const b = await draft();
    await toSending(a.id, a.version);
    await toSending(b.id, b.version);
    const later = new Date(now.getTime() + 3_600_000);
    const stale = async () =>
      (await realUow().run(scopeA, (tx) => tx.announcements.staleSending(later, 100, 5))).filter(
        (x) => x.id === a.id || x.id === b.id,
      );
    expect(await stale()).toEqual([
      { id: a.id, tenantId: TENANT_A, propertyId: PROPERTY_A, resumeCount: 0 },
      { id: b.id, tenantId: TENANT_A, propertyId: PROPERTY_A, resumeCount: 0 },
    ]);
    for (let i = 0; i < 6; i += 1) await realUow().run(scopeA, (tx) => tx.announcements.recordResume(a.id));
    await realUow().run(scopeA, (tx) => tx.announcements.stopResuming(b.id, 5));
    expect(await stale()).toEqual([]);
    expect(
      await superRows(`SELECT resume_count FROM communications.announcement WHERE id = ANY($1::uuid[]) ORDER BY id`, [
        [a.id, b.id].sort(),
      ]),
    ).toEqual([{ resume_count: 6 }, { resume_count: 6 }]);
  });

  it('R47 / R50 M3: dueScheduled answers ids, times and versions, never a row past the resume cap', async () => {
    const a = await draft();
    const b = await draft();
    const at = new Date(now.getTime() + 60_000);
    for (const x of [a, b])
      await realUow().run(scopeA, (tx) =>
        tx.announcements.transition(x.id, { from: 'draft', to: 'scheduled' }, { scheduledAt: at }, x.version),
      );
    await realUow().run(scopeA, (tx) => tx.announcements.stopResuming(b.id, 5));
    const due = (await realUow().run(scopeA, (tx) => tx.announcements.dueScheduled(at, 100))).filter(
      (x) => x.id === a.id || x.id === b.id,
    );
    expect(due).toEqual([{ id: a.id, scheduledAt: at, version: 2 }]);
  });

  it('R50 M3: a stored audience that no longer parses is StoredAudienceUnreadable (never a silent skip)', async () => {
    const a = await draft();
    await db.superPool.query(
      `UPDATE communications.announcement SET audience = '{"kind":"members","memberIds":["not-a-uuid"]}' WHERE id = $1`,
      [a.id],
    );
    await expect(realUow().run(scopeA, (tx) => tx.announcements.get(a.id))).rejects.toBeInstanceOf(
      StoredAudienceUnreadable,
    );
  });

  it('R50 M1: pending uploads are counted, listed when old, expired once; an expired one is never confirmed', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const up = async () => {
      const u = await s.requestAttachmentUpload(
        actor('TENANT_ADMIN'),
        PROPERTY_A,
        a.id,
        { contentType: 'image/png', sizeBytes: 8, fileName: 'map.png' },
        meta,
      );
      if (!u.ok) throw new Error(u.error.code);
      return u.value;
    };
    const first = await up();
    const second = await up();
    expect(first.key).toBe(announcementPendingAttachmentKey(TENANT_A, PROPERTY_A, a.id, first.attachmentId));
    expect(await realUow().run(scopeA, (tx) => tx.announcementAttachments.pendingCount(a.id))).toBe(2);
    // I7 slice 8 fix pass (incident): the uploads are created at the test clock (`now`), so the age and the cutoff are taken on
    // that clock too; the real clock made every upload of the file look a day old once the wall date passed the test date.
    await db.superPool.query(`UPDATE communications.announcement_attachment SET created_at = $2 WHERE id = $1`, [
      first.attachmentId,
      new Date(now.getTime() - 25 * 3_600_000),
    ]);
    const old = await realUow().run(scopeA, (tx) =>
      tx.announcementAttachments.expiredPending(new Date(now.getTime() - 24 * 3_600_000), 100),
    );
    expect(old.map((x) => x.id)).toEqual([first.attachmentId]);
    expect(await realUow().run(scopeA, (tx) => tx.announcementAttachments.expire(first.attachmentId, now))).toBe(true);
    expect(await realUow().run(scopeA, (tx) => tx.announcementAttachments.expire(first.attachmentId, now))).toBe(false);
    expect(await realUow().run(scopeA, (tx) => tx.announcementAttachments.confirm(first.attachmentId, now))).toBe(
      false,
    );
    expect(await realUow().run(scopeA, (tx) => tx.announcementAttachments.pendingCount(a.id))).toBe(1);
    expect(
      await realUow().run(scopeA, (tx) => tx.announcementAttachments.get(second.attachmentId, a.id)),
    ).toMatchObject({
      expiredAt: null,
      storageKey: announcementAttachmentKey(TENANT_A, PROPERTY_A, a.id, second.attachmentId),
    });
  });

  it('R46: the announcement transaction reads the WhatsApp mappings visible to the tenant (the platform v1 and v2)', async () => {
    const names = (await realUow().run(scopeA, (tx) => tx.whatsappMappings.list()))
      .filter((m) => m.templateKey === 'communications.announcement')
      .map((m) => m.providerTemplateName)
      .sort();
    expect(names).toEqual(['ps_communications_announcement_v1', 'ps_communications_announcement_v2']);
  });
});

describe('R47 / R50 the use cases on PostgreSQL', () => {
  it('R47 / OQ-435: a scheduled announcement more than 24 hours late is cancelled too_late by the system: reason stored, audited, the auto-cancelled event written', async () => {
    addMembers(1);
    const a = await draft();
    const at = new Date(now.getTime() + 60_000);
    const s = new AnnouncementService(serviceDeps());
    const r = await s.send(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      a.id,
      { version: 1, scheduledAt: at, idempotency: { key: 'pg-late-key-0001', requestHash: 'h' } },
      meta,
    );
    if (!r.ok) throw new Error(r.error.code);
    const alerts: string[] = [];
    const job = new AnnouncementScheduler(
      schedulerDeps({
        clock: { now: () => new Date(at.getTime() + 25 * 3_600_000) },
        monitor: { count: () => undefined, alert: (n) => void alerts.push(n) },
      }),
    );
    // The database is shared by the file: earlier scheduled rows are as late, so the count is at least this one.
    expect((await job.runTenant(TENANT_A)).cancelled).toBeGreaterThanOrEqual(1);
    expect(
      await superRows(`SELECT status, cancel_reason FROM communications.announcement WHERE id = $1`, [a.id]),
    ).toEqual([{ status: 'cancelled', cancel_reason: 'too_late' }]);
    const events = await superRows<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM communications.outbox_event WHERE aggregate_id = $1 ORDER BY occurred_at`,
      [a.id],
    );
    expect(events).toEqual([
      {
        type: CommunicationsEvents.AnnouncementAutoCancelled,
        payload: { announcementId: a.id, cancelReason: 'too_late', authorUserId: USER },
      },
    ]);
    const audit = await superRows<{ action: string; actor_kind: string }>(
      `SELECT action, actor_kind FROM audit.audit_log WHERE entity_id = $1 AND action = 'communications.announcement.auto_cancelled'`,
      [a.id],
    );
    expect(audit).toEqual([{ action: 'communications.announcement.auto_cancelled', actor_kind: 'system' }]);
    expect(alerts).toContain('announcement_schedule_missed');
  });

  it('R50 M1 / m5: the confirm copies the pending upload to the final key, bumps the version and the purge never touches it', async () => {
    const a = await draft();
    const s = new AnnouncementService(serviceDeps());
    const u = await s.requestAttachmentUpload(
      actor('TENANT_ADMIN'),
      PROPERTY_A,
      a.id,
      { contentType: 'image/png', sizeBytes: 8, fileName: 'map.png' },
      meta,
    );
    if (!u.ok) throw new Error(u.error.code);
    storage.stored(u.value.key, { contentType: 'image/png', sizeBytes: 8, head: PNG });
    expect((await s.confirmAttachment(actor('TENANT_ADMIN'), PROPERTY_A, a.id, u.value.attachmentId, meta)).ok).toBe(
      true,
    );
    const finalKey = announcementAttachmentKey(TENANT_A, PROPERTY_A, a.id, u.value.attachmentId);
    expect(await storage.inspectObject(finalKey)).toEqual({ contentType: 'image/png', sizeBytes: 8 });
    expect(await storage.inspectObject(u.value.key)).toBeNull();
    expect(await superRows(`SELECT version FROM communications.announcement WHERE id = $1`, [a.id])).toEqual([
      { version: 2 },
    ]);
    await db.superPool.query(
      `UPDATE communications.announcement_attachment SET created_at = now() - interval '48 hours' WHERE id = $1`,
      [u.value.attachmentId],
    );
    const purge = new AnnouncementAttachmentPurge({
      uow: realUow(),
      clock: { now: () => new Date() },
      properties: schedulerDeps().properties,
      storage,
      monitor: { count: () => undefined, alert: () => undefined },
    });
    await purge.runTenant(TENANT_A);
    expect(await storage.inspectObject(finalKey)).toEqual({ contentType: 'image/png', sizeBytes: 8 });
  });
});
