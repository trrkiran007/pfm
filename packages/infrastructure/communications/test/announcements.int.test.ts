import {
  AnnouncementFanOut,
  AnnouncementScheduler,
  AnnouncementService,
  CommunicationsEvents,
  MyAnnouncementService,
  createAnnouncementTitleQuery,
  type AnnouncementFanOutDeps,
  type AnnouncementServiceDeps,
  type CommunicationsAnnouncementUnitOfWork,
} from '@propsquare/application-communications';
import type { RequestMeta } from '@propsquare/application-kernel';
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
  defaulters: { defaulterMemberIds: async () => ({ items: [], next: null }) },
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
    expect(read.ok && read.value.attachments).toEqual([
      expect.objectContaining({ fileName: 'map.png', downloadUrl: `https://downloads.invalid/${u.value.key}` }),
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
    const scheduler = new AnnouncementScheduler({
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
    });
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
    const scheduler = new AnnouncementScheduler({
      uow: realUow(),
      clock: { now: () => new Date(now.getTime() + 3_600_000) },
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
    });
    expect(await scheduler.runTenant(TENANT_B)).toMatchObject({ fired: 0, resumed: 0 });
    expect((await countsOf(a.id)).recipients).toBe(0);
  });
});
