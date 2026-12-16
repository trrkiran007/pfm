import {
  AnnouncementAttachmentSchema,
  AnnouncementAttachmentUploadView,
  AnnouncementAudienceCountsSchema,
  AnnouncementSchema,
  AnnouncementsResponse,
  ErrorEnvelopeSchema,
  MyAnnouncementSchema,
  MyAnnouncementsResponse,
} from '@propsquare/contracts';
import { loadEnv as ctLoadEnv } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices as ctBuildServices } from '../src/composition/build';
import { startHarness, type Harness } from './support/harness';
import {
  LINE as CT_LINE,
  makeProperty as ctMakeProperty,
  postInvoice as ctPostInvoice,
} from './support/receivables-s2';
import { todayIst as ctTodayIst } from './support/receivables-invariants';
import {
  auditRows,
  buildWorld,
  createProperty as ctCreateProperty,
  freshToken as ctFreshToken,
  type World,
} from './support/world';

/**
 * I7 slice 7 (COM-04, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336, OQ-338, BR-ACC-01, NFR-08; I7.md "Endpoints"): the staff
 * announcement routes and `/me/announcements` against the real database. Every endpoint has a happy path, validation, permission,
 * tenant and property isolation (404, the attempt logged), MODULE_DISABLED through HTTP and, for the send, idempotency. The
 * fan-out itself runs in the worker; the recipients `/me` reads are seeded as the fan-out writes them. Synthetic data only.
 */
let h: Harness;
let w: World;
let residentMember: string;
let otherMember: string;
let betaMember: string;

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXE = Uint8Array.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

async function member(token: string, propertyId: string, n: number): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/members`, token, {
    name: `Synthetic Resident ${n}`,
    mobile: `+9190000007${String(n).padStart(2, '0')}`,
    email: `resident${n}@example.test`,
  });
  if (res.status !== 201) throw new Error(`member: ${res.status} ${JSON.stringify(res.body)}`);
  await h.db.superPool.query(`UPDATE residency.member SET status = 'active' WHERE id = $1`, [res.body.id]);
  return res.body.id as string;
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  residentMember = await member(w.alpha.admin.accessToken, w.alpha.p1, 1);
  otherMember = await member(w.alpha.admin.accessToken, w.alpha.p1, 2);
  betaMember = await member(w.beta.admin.accessToken, w.beta.p1, 3);
  // The consumer of alpha is the first resident (a member linked to the user), as the join flow would leave it.
  await h.db.superPool.query(`UPDATE residency.member SET user_id = $1 WHERE id = $2`, [
    w.alpha.consumer.userId,
    residentMember,
  ]);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const list = (p: string) => `/properties/${p}/announcements`;
const one = (p: string, id: string) => `${list(p)}/${id}`;
const draft = (over: Record<string, unknown> = {}) => ({
  title: 'Water supply interruption',
  body: 'Water supply will be interrupted on Sunday from 10:00 to 14:00.',
  audience: { kind: 'property' },
  channels: ['in_app', 'email'],
  ...over,
});
const key = () => `announce-${h.ids.next()}`;
const send = (p: string, id: string, token: string, body: Record<string, unknown>, k: string | null = key()) =>
  h.req('post', `${one(p, id)}/send`, { token, body, headers: k ? { 'Idempotency-Key': k } : {} });
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;
async function create(token: string, p: string, over: Record<string, unknown> = {}) {
  const res = await h.post(list(p), token, draft(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; status: string };
}
async function withCommunicationsOff(propertyId: string, fn: () => Promise<void>): Promise<void> {
  const toggle = async (on: boolean) => {
    const current = await h.get(`/properties/${propertyId}`, w.alpha.admin.accessToken);
    const res = await h.patch(`/properties/${propertyId}/modules`, w.alpha.admin.accessToken, {
      modules: { communications: on },
      version: current.body.version,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  await toggle(false);
  try {
    await fn();
  } finally {
    await toggle(true);
  }
}

describe('COM-04 POST and GET /properties/{propertyId}/announcements', () => {
  it('COM-04 / OQ-338: tenant admin, property manager, accountant and front desk create drafts (201, audited); the answer is the strict view', async () => {
    for (const who of [w.alpha.admin, w.alpha.pm, w.alpha.accountant, w.alpha.frontDesk]) {
      const res = await h.post(list(w.alpha.p1), who.accessToken, draft());
      expect(res.status, `${who.role} ${JSON.stringify(res.body)}`).toBe(201);
      expect(AnnouncementSchema.strict().safeParse(res.body).success, JSON.stringify(res.body)).toBe(true);
      expect(res.body).toMatchObject({
        propertyId: w.alpha.p1,
        status: 'draft',
        audience: { kind: 'property' },
        channels: ['in_app', 'email'],
        scheduledAt: null,
        recipientCount: null,
        attachments: [],
        version: 1,
      });
      const audits = await auditRows(h, `action = 'communications.announcement.created' AND entity_id = $1`, [
        res.body.id,
      ]);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        entity_type: 'announcement',
        property_id: w.alpha.p1,
        actor_user_id: who.userId,
      });
    }
  });

  it('COM-04: validation: a long or two-line title, an empty body, two audience kinds, an unknown kind or channel, a malformed id and unknown fields are 400', async () => {
    for (const b of [
      draft({ title: 'x'.repeat(151) }),
      draft({ title: 'one\ntwo' }),
      draft({ body: '' }),
      draft({ audience: { kind: 'property', memberIds: [residentMember] } }),
      draft({ audience: { kind: 'tower' } }),
      draft({ audience: { kind: 'members', memberIds: ['GM-1'] } }),
      draft({ audience: { kind: 'defaulters', minDaysOverdue: 0 } }),
      draft({ channels: ['sms'] }),
      draft({ channels: [] }),
      draft({ tenantId: w.beta.tenantId }),
    ]) {
      const res = await h.post(list(w.alpha.p1), w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('OQ-338: auditor and consumer cannot create (403 FORBIDDEN); nothing is stored', async () => {
    const before = await h.db.superPool.query(`SELECT count(*)::int AS n FROM communications.announcement`);
    for (const who of [w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.post(list(w.alpha.p1), who.accessToken, draft());
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
    const after = await h.db.superPool.query(`SELECT count(*)::int AS n FROM communications.announcement`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('API-08: the list is cursor-paged newest first, filtered by status, narrowed by fields; the auditor reads; the consumer is 403', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p2);
    const b = await create(w.alpha.admin.accessToken, w.alpha.p2);
    const first = await h.get(list(w.alpha.p2), w.alpha.auditor.accessToken, { limit: 1 });
    // The auditor is scoped to p1 only: p2 is another property (404, logged); the tenant admin pages p2.
    expect(first.status).toBe(404);
    const p1 = await h.get(list(w.alpha.p2), w.alpha.admin.accessToken, { limit: 1 });
    expect(p1.status, JSON.stringify(p1.body)).toBe(200);
    expect(AnnouncementsResponse.safeParse(p1.body).success).toBe(true);
    expect(p1.body.items.map((i: { id: string }) => i.id)).toEqual([b.id]);
    expect(p1.body.pageInfo.hasNextPage).toBe(true);
    const p2 = await h.get(list(w.alpha.p2), w.alpha.admin.accessToken, {
      limit: 1,
      cursor: p1.body.pageInfo.nextCursor,
    });
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([a.id]);
    const narrowed = await h.get(list(w.alpha.p2), w.alpha.admin.accessToken, { fields: 'id,status', status: 'draft' });
    expect(narrowed.body.items[0]).toEqual({ id: b.id, status: 'draft' });
    const none = await h.get(list(w.alpha.p2), w.alpha.admin.accessToken, { status: 'sent' });
    expect(none.body.items).toEqual([]);
    const auditorP1 = await h.get(list(w.alpha.p1), w.alpha.auditor.accessToken);
    expect(auditorP1.status).toBe(200);
    for (const q of [{ limit: 0 }, { status: 'overdue' }, { offset: 10 }]) {
      const bad = await h.get(list(w.alpha.p2), w.alpha.admin.accessToken, q);
      expect([bad.status, bad.body.error?.code], JSON.stringify(q)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const consumer = await h.get(list(w.alpha.p1), w.alpha.consumer.accessToken);
    expect([consumer.status, consumer.body.error?.code]).toEqual([403, 'FORBIDDEN']);
  });

  it('BR-ACC-01: GET one answers the view; a malformed or unknown id is 404', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const res = await h.get(one(w.alpha.p1, a.id), w.alpha.auditor.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: a.id, status: 'draft', version: 1 });
    expect((await h.get(one(w.alpha.p1, 'GM-1'), w.alpha.admin.accessToken)).status).toBe(404);
    expect((await h.get(one(w.alpha.p1, h.ids.next()), w.alpha.admin.accessToken)).status).toBe(404);
  });
});

describe('COM-04 PATCH /properties/{propertyId}/announcements/{announcementId}', () => {
  it('COM-04: tenant admin and property manager edit a draft with its version (audited); a stale version is 409 VERSION_CONFLICT', async () => {
    const a = await create(w.alpha.accountant.accessToken, w.alpha.p1);
    const res = await h.patch(one(w.alpha.p1, a.id), w.alpha.pm.accessToken, {
      version: 1,
      title: 'Lift maintenance',
      audience: { kind: 'members', memberIds: [otherMember, residentMember] },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      title: 'Lift maintenance',
      audience: { kind: 'members', memberIds: [otherMember, residentMember].sort() },
      version: 2,
    });
    expect(
      await auditRows(h, `action = 'communications.announcement.updated' AND entity_id = $1`, [a.id]),
    ).toHaveLength(1);
    const stale = await h.patch(one(w.alpha.p1, a.id), w.alpha.admin.accessToken, { version: 1, title: 'Again' });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('OQ-338: accountant, front desk, auditor and consumer cannot edit (403); validation is 400; a sending one is 409 INVALID_STATE', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    for (const who of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.patch(one(w.alpha.p1, a.id), who.accessToken, { version: 1, title: 'x' });
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
    for (const b of [{ title: 'x' }, { version: 1 }, { version: 1, status: 'sent' }, { version: 1, body: '' }]) {
      const res = await h.patch(one(w.alpha.p1, a.id), w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const sent = await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1 });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const late = await h.patch(one(w.alpha.p1, a.id), w.alpha.admin.accessToken, { version: 1, title: 'Too late' });
    expect([late.status, late.body.error?.code]).toEqual([409, 'INVALID_STATE']);
  });
});

describe('BR-COM-05 / COM-06 POST .../announcements/{announcementId}/audience-preview', () => {
  it('BR-COM-05: counts per channel only; a resident who opted out of announcement email is not counted for email', async () => {
    const a = await create(w.alpha.pm.accessToken, w.alpha.p1, {
      audience: { kind: 'members', memberIds: [residentMember, otherMember] },
      channels: ['in_app', 'email', 'whatsapp'],
    });
    const before = await h.post(`${one(w.alpha.p1, a.id)}/audience-preview`, w.alpha.frontDesk.accessToken, {});
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(AnnouncementAudienceCountsSchema.strict().safeParse(before.body).success).toBe(true);
    expect(before.body).toMatchObject({ recipients: 2, channels: { email: 2, whatsapp: 0 } });
    expect(JSON.stringify(before.body)).not.toContain('resident');
    const prefs = await h.get('/me/notification-preferences', w.alpha.consumer.accessToken);
    const off = await h.put('/me/notification-preferences', w.alpha.consumer.accessToken, {
      version: prefs.body.version,
      changes: [{ type: 'announcement', channel: 'email', enabled: false }],
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const after = await h.post(`${one(w.alpha.p1, a.id)}/audience-preview`, w.alpha.frontDesk.accessToken, {});
    expect(after.body).toMatchObject({ recipients: 2, channels: { email: 1 } });
    const restore = await h.put('/me/notification-preferences', w.alpha.consumer.accessToken, {
      version: off.body.version,
      changes: [{ type: 'announcement', channel: 'email', enabled: true }],
    });
    expect(restore.status).toBe(200);
  });

  it('COM-04 / OQ-327: every audience kind is wired through the published queries; one that resolves no member is 422 AUDIENCE_EMPTY (another property’s member included)', async () => {
    const node = await h.post(`/properties/${w.alpha.p2}/structure-nodes`, w.alpha.admin.accessToken, {
      name: 'Tower Z',
      kind: 'tower',
      parentId: null,
    });
    const nodeId = (node.body?.id as string | undefined) ?? h.ids.next();
    for (const audience of [
      { kind: 'structure_nodes', structureNodeIds: [nodeId] },
      { kind: 'unit_types', unitTypeIds: [h.ids.next()] },
      { kind: 'occupancy_types', occupancyTypes: ['owner'] },
      { kind: 'defaulters', minDaysOverdue: 1 },
      { kind: 'members', memberIds: [residentMember, betaMember] },
    ]) {
      const a = await create(w.alpha.admin.accessToken, w.alpha.p2, { audience });
      const res = await h.post(`${one(w.alpha.p2, a.id)}/audience-preview`, w.alpha.admin.accessToken, {});
      expect([res.status, res.body.error?.code], JSON.stringify(audience)).toEqual([422, 'AUDIENCE_EMPTY']);
      expect(ErrorEnvelopeSchema.safeParse(res.body).success).toBe(true);
    }
    const whole = await create(w.alpha.admin.accessToken, w.alpha.p1, { audience: { kind: 'property' } });
    const res = await h.post(`${one(w.alpha.p1, whole.id)}/audience-preview`, w.alpha.admin.accessToken, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.recipients).toBe(2);
  });

  it('OQ-338 (I7.md: preview is announcement C): auditor and consumer are 403 FORBIDDEN', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    for (const who of [w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.post(`${one(w.alpha.p1, a.id)}/audience-preview`, who.accessToken, {});
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });
});

describe('COM-04 / OQ-336 POST .../announcements/{announcementId}/send (Idempotency-Key)', () => {
  it('COM-04: send now: draft -> sending with the fan-out event in the same transaction (audited); the same key replays; another key is 409 INVALID_STATE', async () => {
    const a = await create(w.alpha.frontDesk.accessToken, w.alpha.p1);
    const k = key();
    const res = await send(w.alpha.p1, a.id, w.alpha.frontDesk.accessToken, { version: 1 }, k);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(AnnouncementSchema.strict().safeParse(res.body).success).toBe(true);
    expect(res.body).toMatchObject({ id: a.id, status: 'sending', sendStartedAt: expect.any(String), version: 2 });
    const events = await h.db.superPool.query(
      `SELECT tenant_id, property_id, payload FROM communications.outbox_event WHERE type = $1 AND aggregate_id = $2`,
      ['communications.announcement.send-requested.v1', a.id],
    );
    expect(events.rows).toEqual([
      { tenant_id: w.alpha.tenantId, property_id: w.alpha.p1, payload: { announcementId: a.id } },
    ]);
    expect(
      await auditRows(h, `action = 'communications.announcement.send_requested' AND entity_id = $1`, [a.id]),
    ).toHaveLength(1);
    const replay = await send(w.alpha.p1, a.id, w.alpha.frontDesk.accessToken, { version: 1 }, k);
    expect([replay.status, replay.body]).toEqual([200, res.body]);
    const other = await send(w.alpha.p1, a.id, w.alpha.frontDesk.accessToken, { version: 2 });
    expect([other.status, other.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    const count = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.outbox_event WHERE type = $1 AND aggregate_id = $2`,
      ['communications.announcement.send-requested.v1', a.id],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('BR-COM-02 / ADR-0007 @concurrency: five parallel sends with one key give one transition, one event and the same answer', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const k = key();
    const all = await Promise.all(
      Array.from({ length: 5 }, () => send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1 }, k)),
    );
    const done = all.filter((r) => r.status === 200);
    expect(done.length).toBeGreaterThanOrEqual(1);
    for (const r of all) expect([200, 409]).toContain(r.status);
    for (const r of done) expect(r.body).toEqual(done[0]!.body);
    const count = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.outbox_event WHERE type = $1 AND aggregate_id = $2`,
      ['communications.announcement.send-requested.v1', a.id],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('COM-04: a scheduled send: draft -> scheduled, no fan-out event yet; a past or too distant instant is 400; a stale version is 409', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const now = h.clock.now().getTime();
    for (const at of [new Date(now - 60_000), new Date(now + 91 * 86_400_000)]) {
      const bad = await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, {
        version: 1,
        scheduledAt: at.toISOString(),
      });
      expect([bad.status, bad.body.error?.code], at.toISOString()).toEqual([400, 'VALIDATION_FAILED']);
    }
    const stale = await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 7 });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    const at = new Date(now + 3_600_000).toISOString();
    const res = await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1, scheduledAt: at });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'scheduled', scheduledAt: at, sendStartedAt: null });
    const events = await h.db.superPool.query(`SELECT 1 FROM communications.outbox_event WHERE aggregate_id = $1`, [
      a.id,
    ]);
    expect(events.rows).toHaveLength(0);
    expect(
      await auditRows(h, `action = 'communications.announcement.scheduled' AND entity_id = $1`, [a.id]),
    ).toHaveLength(1);
  });

  it('ADR-0007: no key is 400 IDEMPOTENCY_KEY_REQUIRED; validation is 400; auditor and consumer are 403', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const none = await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1 }, null);
    expect([none.status, none.body.error?.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    for (const b of [{}, { version: 1, scheduledAt: '20-12-2026' }, { version: 1, channels: ['email'] }]) {
      const res = await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
    for (const who of [w.alpha.auditor, w.alpha.consumer]) {
      const res = await send(w.alpha.p1, a.id, who.accessToken, { version: 1 });
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('OQ-336: at 100% of the plan’s monthly volume the send is 422 PLAN_LIMIT_REACHED and nothing changes; an empty audience is 422 AUDIENCE_EMPTY', async () => {
    // The demo plan has no monthly volume; this test gives beta's plan one (10) and the month 10 emails, then restores both.
    const plan = await h.db.superPool.query<{ id: string; limits: Record<string, unknown> }>(
      `SELECT p.id, p.limits FROM tenancy.tenant t JOIN tenancy.plan p ON p.id = t.plan_id WHERE t.id = $1`,
      [w.beta.tenantId],
    );
    const { id: planId, limits } = plan.rows[0]!;
    const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' })
      .format(h.clock.now())
      .slice(0, 7);
    const counter = h.ids.next();
    await h.db.superPool.query(`UPDATE tenancy.plan SET limits = $2::jsonb WHERE id = $1`, [
      planId,
      JSON.stringify({ ...limits, monthlyNotifications: 10 }),
    ]);
    await h.db.superPool.query(
      `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, $3, 'email', 10)`,
      [counter, w.beta.tenantId, month],
    );
    try {
      const a = await create(w.beta.admin.accessToken, w.beta.p1);
      const res = await send(w.beta.p1, a.id, w.beta.admin.accessToken, { version: 1 });
      expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([422, 'PLAN_LIMIT_REACHED']);
      expect((await h.get(one(w.beta.p1, a.id), w.beta.admin.accessToken)).body).toMatchObject({
        status: 'draft',
        version: 1,
      });
    } finally {
      await h.db.superPool.query(`DELETE FROM communications.usage_counter WHERE id = $1`, [counter]);
      await h.db.superPool.query(`UPDATE tenancy.plan SET limits = $2::jsonb WHERE id = $1`, [
        planId,
        JSON.stringify(limits),
      ]);
    }
    const empty = await create(w.beta.admin.accessToken, w.beta.p1, {
      audience: { kind: 'members', memberIds: [residentMember] },
    });
    const res = await send(w.beta.p1, empty.id, w.beta.admin.accessToken, { version: 1 });
    expect([res.status, res.body.error?.code]).toEqual([422, 'AUDIENCE_EMPTY']);
  });
});

describe('COM-04 / OQ-335 POST .../announcements/{announcementId}/cancel', () => {
  it('OQ-335: a draft and a scheduled one are cancelled with their version (audited); a sending one is 409 INVALID_STATE; stale is 409', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const at = new Date(h.clock.now().getTime() + 7_200_000).toISOString();
    expect((await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1, scheduledAt: at })).status).toBe(200);
    const stale = await h.post(`${one(w.alpha.p1, a.id)}/cancel`, w.alpha.pm.accessToken, { version: 1 });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    const res = await h.post(`${one(w.alpha.p1, a.id)}/cancel`, w.alpha.pm.accessToken, { version: 2 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'cancelled', cancelledAt: expect.any(String), version: 3 });
    expect(
      await auditRows(h, `action = 'communications.announcement.cancelled' AND entity_id = $1`, [a.id]),
    ).toHaveLength(1);
    const d = await create(w.alpha.admin.accessToken, w.alpha.p1);
    expect((await h.post(`${one(w.alpha.p1, d.id)}/cancel`, w.alpha.admin.accessToken, { version: 1 })).status).toBe(
      200,
    );
    const s = await create(w.alpha.admin.accessToken, w.alpha.p1);
    expect((await send(w.alpha.p1, s.id, w.alpha.admin.accessToken, { version: 1 })).status).toBe(200);
    const late = await h.post(`${one(w.alpha.p1, s.id)}/cancel`, w.alpha.admin.accessToken, { version: 2 });
    expect([late.status, late.body.error?.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('OQ-338: accountant, front desk, auditor and consumer cannot cancel (403); validation is 400', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    for (const who of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.post(`${one(w.alpha.p1, a.id)}/cancel`, who.accessToken, { version: 1 });
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
    for (const b of [{}, { version: 0 }, { version: 1, reason: 'x' }]) {
      const res = await h.post(`${one(w.alpha.p1, a.id)}/cancel`, w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });
});

describe('OQ-326 / API-07 attachments: signed upload and magic-byte confirm', () => {
  it('OQ-326: a signed upload under a UUID key; confirm checks the stored object; the read signs a download; at most three', async () => {
    const a = await create(w.alpha.frontDesk.accessToken, w.alpha.p1);
    const upload = async (contentType = 'image/png', sizeBytes = 2048) =>
      h.post(`${one(w.alpha.p1, a.id)}/attachments/upload-url`, w.alpha.frontDesk.accessToken, {
        fileName: 'notice.png',
        contentType,
        sizeBytes,
      });
    const res = await upload();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(AnnouncementAttachmentUploadView.strict().safeParse(res.body).success).toBe(true);
    // A15 (R50 M1, OQ-422): the upload goes to the pending key; the confirm copies the checked object to `announcements/...`.
    expect(res.body.key).toBe(
      `announcements-pending/${w.alpha.tenantId}/${w.alpha.p1}/${a.id}/${res.body.attachmentId}`,
    );
    const confirmUrl = (attachmentId: string) => `${one(w.alpha.p1, a.id)}/attachments/${attachmentId}/confirm`;
    const missing = await h.post(confirmUrl(res.body.attachmentId), w.alpha.frontDesk.accessToken, {});
    expect([missing.status, missing.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    h.uploads.stored(res.body.key, { contentType: 'image/png', sizeBytes: 2048, head: EXE });
    const forged = await h.post(confirmUrl(res.body.attachmentId), w.alpha.frontDesk.accessToken, {});
    expect([forged.status, forged.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    h.uploads.stored(res.body.key, { contentType: 'image/png', sizeBytes: 2048, head: PNG });
    const ok = await h.post(confirmUrl(res.body.attachmentId), w.alpha.frontDesk.accessToken, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(AnnouncementAttachmentSchema.strict().safeParse(ok.body).success).toBe(true);
    expect(ok.body).toMatchObject({ id: res.body.attachmentId, contentType: 'image/png', sizeBytes: 2048 });
    const again = await h.post(confirmUrl(res.body.attachmentId), w.alpha.frontDesk.accessToken, {});
    expect([again.status, again.body.id]).toEqual([200, res.body.attachmentId]);
    expect(
      await auditRows(h, `action = 'communications.announcement.attachment_confirmed' AND entity_id = $1`, [a.id]),
    ).toHaveLength(1);
    const read = await h.get(one(w.alpha.p1, a.id), w.alpha.auditor.accessToken);
    expect(read.body.attachments).toEqual([
      expect.objectContaining({ id: res.body.attachmentId, downloadUrl: expect.any(String) }),
    ]);
    for (let i = 0; i < 2; i += 1) {
      const more = await upload('application/pdf', 1024);
      h.uploads.stored(more.body.key, { contentType: 'application/pdf', sizeBytes: 1024 });
      expect((await h.post(confirmUrl(more.body.attachmentId), w.alpha.frontDesk.accessToken, {})).status).toBe(200);
    }
    const fourth = await upload();
    expect([fourth.status, fourth.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('OQ-326: validation (type, size, name, unknown fields) is 400; auditor and consumer are 403; a sent one is 409 INVALID_STATE', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const url = `${one(w.alpha.p1, a.id)}/attachments/upload-url`;
    for (const b of [
      { fileName: 'a.exe', contentType: 'application/x-msdownload', sizeBytes: 10 },
      { fileName: 'a.pdf', contentType: 'application/pdf', sizeBytes: 5 * 1024 * 1024 + 1 },
      { fileName: '', contentType: 'image/png', sizeBytes: 10 },
      { fileName: 'a.png', contentType: 'image/png', sizeBytes: 10, key: 'x' },
    ]) {
      const res = await h.post(url, w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const body = { fileName: 'a.png', contentType: 'image/png', sizeBytes: 10 };
    for (const who of [w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.post(url, who.accessToken, body);
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
    expect((await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1 })).status).toBe(200);
    const late = await h.post(url, w.alpha.admin.accessToken, body);
    expect([late.status, late.body.error?.code]).toEqual([409, 'INVALID_STATE']);
  });
});

describe('COM-04 / BR-ACC-02 GET /me/announcements and /me/announcements/{announcementId}', () => {
  it('BR-ACC-02: a resident reads only the sending or sent announcements addressed to them; another one is 404 (logged)', async () => {
    const mine = await create(w.alpha.admin.accessToken, w.alpha.p1, { title: 'For the resident' });
    const notMine = await create(w.alpha.admin.accessToken, w.alpha.p1, { title: 'For someone else' });
    const unsent = await create(w.alpha.admin.accessToken, w.alpha.p1, { title: 'Still a draft' });
    for (const a of [mine, notMine])
      expect((await send(w.alpha.p1, a.id, w.alpha.admin.accessToken, { version: 1 })).status).toBe(200);
    // The fan-out's recipient rows, as the worker writes them (synthetic).
    const recipient = (announcementId: string, memberId: string) =>
      h.db.superPool.query(
        `INSERT INTO communications.announcement_recipient (id, tenant_id, property_id, announcement_id, member_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [h.ids.next(), w.alpha.tenantId, w.alpha.p1, announcementId, memberId],
      );
    await recipient(mine.id, residentMember);
    await recipient(notMine.id, otherMember);
    await recipient(unsent.id, residentMember);
    const res = await h.get('/me/announcements', w.alpha.consumer.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(MyAnnouncementsResponse.safeParse(res.body).success).toBe(true);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([mine.id]);
    const got = await h.get(`/me/announcements/${mine.id}`, w.alpha.consumer.accessToken);
    expect(got.status).toBe(200);
    expect(MyAnnouncementSchema.strict().safeParse(got.body).success, JSON.stringify(got.body)).toBe(true);
    expect(got.body).toMatchObject({ id: mine.id, title: 'For the resident', propertyId: w.alpha.p1 });
    const before = await denials(w.alpha.consumer.userId);
    for (const id of [notMine.id, unsent.id]) {
      const other = await h.get(`/me/announcements/${id}`, w.alpha.consumer.accessToken);
      expect([other.status, other.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    }
    expect(await denials(w.alpha.consumer.userId)).toBe(before + 2);
    const bad = await h.get('/me/announcements', w.alpha.consumer.accessToken, { limit: 0 });
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    const staff = await h.get('/me/announcements', w.alpha.pm.accessToken);
    expect(staff.status).toBe(200);
    expect(staff.body.items).toEqual([]);
  });
});

describe('@isolation NFR-08 / BR-ACC-01 announcements across tenants and properties', () => {
  it('NFR-08 @isolation: another tenant’s announcement, under either property path, is 404 on every route and each attempt is logged; nothing changes', async () => {
    const b = await create(w.beta.admin.accessToken, w.beta.p1);
    const att = await h.post(`${one(w.beta.p1, b.id)}/attachments/upload-url`, w.beta.admin.accessToken, {
      fileName: 'a.png',
      contentType: 'image/png',
      sizeBytes: 10,
    });
    expect(att.status).toBe(200);
    const t = w.alpha.admin.accessToken;
    const before = await denials(w.alpha.admin.userId);
    let attempts = 0;
    for (const p of [w.alpha.p1, w.beta.p1]) {
      for (const res of [
        await h.get(one(p, b.id), t),
        await h.patch(one(p, b.id), t, { version: 1, title: 'Taken over' }),
        await h.post(`${one(p, b.id)}/audience-preview`, t, {}),
        await send(p, b.id, t, { version: 1 }),
        await h.post(`${one(p, b.id)}/cancel`, t, { version: 1 }),
        await h.post(`${one(p, b.id)}/attachments/upload-url`, t, {
          fileName: 'a.png',
          contentType: 'image/png',
          sizeBytes: 10,
        }),
        await h.post(`${one(p, b.id)}/attachments/${att.body.attachmentId}/confirm`, t, {}),
      ]) {
        attempts += 1;
        expect([res.status, res.body.error?.code], `${p} #${attempts}`).toEqual([404, 'NOT_FOUND']);
      }
    }
    const listOther = await h.get(list(w.beta.p1), t);
    const createOther = await h.post(list(w.beta.p1), t, draft());
    for (const res of [listOther, createOther]) expect(res.status).toBe(404);
    expect(await denials(w.alpha.admin.userId)).toBe(before + attempts + 2);
    const still = await h.get(one(w.beta.p1, b.id), w.beta.admin.accessToken);
    expect(still.body).toMatchObject({ status: 'draft', version: 1, title: 'Water supply interruption' });
    const consumerBefore = await denials(w.alpha.consumer.userId);
    const me = await h.get(`/me/announcements/${b.id}`, w.alpha.consumer.accessToken);
    expect(me.status).toBe(404);
    expect(await denials(w.alpha.consumer.userId)).toBe(consumerBefore + 1);
  });

  it('NFR-08 @isolation: a property manager scoped to p1 gets 404 (logged) for p2’s announcements and list', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p2);
    const before = await denials(w.alpha.pm.userId);
    for (const res of [
      await h.get(list(w.alpha.p2), w.alpha.pm.accessToken),
      await h.get(one(w.alpha.p2, a.id), w.alpha.pm.accessToken),
      await h.get(one(w.alpha.p1, a.id), w.alpha.pm.accessToken),
      await send(w.alpha.p2, a.id, w.alpha.pm.accessToken, { version: 1 }),
    ])
      expect(res.status).toBe(404);
    expect(await denials(w.alpha.pm.userId)).toBe(before + 4);
  });
});

describe('ORG-04 the communications module disabled: every announcement endpoint is 403 MODULE_DISABLED through HTTP', () => {
  it('ORG-04: staff routes and /me are 403 MODULE_DISABLED while the module is off; nothing changes', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const t = w.alpha.admin.accessToken;
    await withCommunicationsOff(w.alpha.p1, async () => {
      for (const res of [
        await h.post(list(w.alpha.p1), t, draft()),
        await h.get(list(w.alpha.p1), t),
        await h.get(one(w.alpha.p1, a.id), t),
        await h.patch(one(w.alpha.p1, a.id), t, { version: 1, title: 'Off' }),
        await h.post(`${one(w.alpha.p1, a.id)}/audience-preview`, t, {}),
        await send(w.alpha.p1, a.id, t, { version: 1 }),
        await h.post(`${one(w.alpha.p1, a.id)}/cancel`, t, { version: 1 }),
        await h.post(`${one(w.alpha.p1, a.id)}/attachments/upload-url`, t, {
          fileName: 'a.png',
          contentType: 'image/png',
          sizeBytes: 10,
        }),
        await h.post(`${one(w.alpha.p1, a.id)}/attachments/${h.ids.next()}/confirm`, t, {}),
        await h.get('/me/announcements', w.alpha.consumer.accessToken),
        await h.get(`/me/announcements/${a.id}`, w.alpha.consumer.accessToken),
      ])
        expect([res.status, res.body.error?.code]).toEqual([403, 'MODULE_DISABLED']);
    });
    expect((await h.get(one(w.alpha.p1, a.id), t)).body).toMatchObject({ status: 'draft', version: 1 });
  });

  it('BR-ACC-01: an archived property refuses writes (422 PROPERTY_ARCHIVED); no bearer token is 401', async () => {
    const a = await create(w.beta.admin.accessToken, w.beta.p2);
    await h.db.superPool.query(`UPDATE tenancy.property SET status = 'archived' WHERE id = $1`, [w.beta.p2]);
    try {
      const created = await h.post(list(w.beta.p2), w.beta.admin.accessToken, draft());
      expect([created.status, created.body.error?.code]).toEqual([422, 'PROPERTY_ARCHIVED']);
      const sent = await send(w.beta.p2, a.id, w.beta.admin.accessToken, { version: 1 });
      expect([sent.status, sent.body.error?.code]).toEqual([422, 'PROPERTY_ARCHIVED']);
    } finally {
      await h.db.superPool.query(`UPDATE tenancy.property SET status = 'active' WHERE id = $1`, [w.beta.p2]);
    }
    for (const res of [await h.get(list(w.beta.p2), null), await h.get('/me/announcements', null)]) {
      expect(res.status).toBe(401);
      expect(ErrorEnvelopeSchema.safeParse(res.body).success).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// Contract-test proposals (I7 slice 7, CT). Target: apps/api/test/communications-announcements.int.test.ts (append at the end).
// Its imports are at the top of the file.
// ---------------------------------------------------------------------------------------------------------------------------

describe('CT COM-04 / OQ-327 each audience kind resolves exactly the right members through the real published queries', () => {
  it('COM-04: structure node (with descendants), unit type, occupancy type, member list and whole property, counted by the preview on PostgreSQL', async () => {
    const tok = w.alpha.admin.accessToken;
    const P = await ctCreateProperty(h, tok, 'CT Audience Meadows');
    const ok = async (res: { status: number; body: Record<string, unknown> }, status = 201) => {
      expect(res.status, JSON.stringify(res.body)).toBe(status);
      return res.body as { id: string };
    };
    await ok(
      await h.put(`/properties/${P}/structure-levels`, tok, {
        levels: [
          { level: 1, name: 'Tower' },
          { level: 2, name: 'Floor' },
        ],
      }),
      200,
    );
    const tower = await ok(await h.post(`/properties/${P}/structure-nodes`, tok, { name: 'Tower Q', parentId: null }));
    const floor = await ok(
      await h.post(`/properties/${P}/structure-nodes`, tok, {
        name: 'Floor Q1',
        parentId: tower.id,
        kind: 'residential_floor',
      }),
    );
    const tower2 = await ok(await h.post(`/properties/${P}/structure-nodes`, tok, { name: 'Tower R', parentId: null }));
    const flat2 = await ok(await h.post(`/properties/${P}/unit-types`, tok, { name: 'CT Flat 2BHK', kind: 'flat' }));
    const flat3 = await ok(await h.post(`/properties/${P}/unit-types`, tok, { name: 'CT Flat 3BHK', kind: 'flat' }));
    const unit = async (code: string, unitTypeId: string, structureNodeId: string | null) =>
      (await ok(await h.post(`/properties/${P}/units`, tok, { code, unitTypeId, structureNodeId }))).id;
    const uFloor = await unit('Q-101', flat2.id, floor.id); // under Tower Q through Floor Q1 (a descendant)
    const uTower = await unit('Q-G01', flat3.id, tower.id); // directly under Tower Q
    const uOther = await unit('R-101', flat2.id, tower2.id); // Tower R
    const m = async (n: number) => member(tok, P, 40 + n);
    const [m1, m2, m3, m4, m5] = [await m(1), await m(2), await m(3), await m(4), await m(5)];
    const occupy = async (unitId: string, memberId: string, type: string) =>
      ok(
        await h.post(`/properties/${P}/units/${unitId}/occupancies`, tok, {
          memberId,
          type,
          startDate: '2026-01-01',
          isPrimary: type === 'owner',
        }),
      );
    await occupy(uFloor, m1, 'owner');
    await occupy(uTower, m2, 'tenant_occupant');
    await occupy(uOther, m3, 'owner');
    await occupy(uOther, m4, 'family');
    // m5 has no occupancy at all.
    const recipients = async (audience: Record<string, unknown>) => {
      const a = await create(tok, P, { audience });
      const res = await h.post(`${one(P, a.id)}/audience-preview`, tok, {});
      return res.status === 200 ? (res.body.recipients as number) : `${res.status} ${res.body.error?.code}`;
    };
    expect(await recipients({ kind: 'structure_nodes', structureNodeIds: [tower.id] }), 'tower with descendants').toBe(
      2,
    );
    expect(await recipients({ kind: 'structure_nodes', structureNodeIds: [floor.id] }), 'floor only').toBe(1);
    expect(await recipients({ kind: 'unit_types', unitTypeIds: [flat3.id] }), 'one unit type').toBe(1);
    expect(await recipients({ kind: 'unit_types', unitTypeIds: [flat2.id] }), 'flat2: m1, m3, m4').toBe(3);
    expect(await recipients({ kind: 'occupancy_types', occupancyTypes: ['owner'] }), 'owners').toBe(2);
    expect(await recipients({ kind: 'occupancy_types', occupancyTypes: ['family', 'tenant_occupant'] })).toBe(2);
    expect(
      await recipients({ kind: 'members', memberIds: [m1, m5, residentMember, betaMember] }),
      "another property's and another tenant's members are out",
    ).toBe(2);
    expect(await recipients({ kind: 'property' }), 'every member not archived').toBe(5);
    await h.db.superPool.query(`UPDATE residency.member SET status = 'archived' WHERE id = $1`, [m5]);
    expect(await recipients({ kind: 'property' }), 'archived never').toBe(4);
  });
});

describe('CT OQ-327 / BR-BIL-06 the defaulters audience through the API composition (real Receivables read)', () => {
  it('OQ-327: the bill-to member of an open invoice due exactly N days ago is a defaulter at N, not at N + 1; paid is never', async () => {
    const tok = w.alpha.admin.accessToken;
    const fx = await ctMakeProperty(h, tok, 'CT Defaulters');
    const debtor = await member(tok, fx.id, 61);
    const payer = await member(tok, fx.id, 62);
    const posted = async (memberId: string) => {
      const res = await ctPostInvoice(h, tok, fx.id, { target: { memberId }, lines: [CT_LINE] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body as { id: string; dueDate: string };
    };
    const owed = await posted(debtor);
    const settled = await posted(payer);
    await h.db.superPool.query(
      `UPDATE receivables.invoice SET status = 'paid', amount_paid_minor = total_minor WHERE id = $1`,
      [settled.id],
    );
    // The simulated clock moves to 3 property days after the due date (and back afterwards).
    const DAY = 86_400_000;
    const shift = Date.parse(`${owed.dueDate}T00:00:00Z`) - Date.parse(`${ctTodayIst(h)}T00:00:00Z`) + 3 * DAY;
    h.clock.advanceMs(shift);
    try {
      expect(ctTodayIst(h)).toBe(
        new Date(Date.parse(`${owed.dueDate}T00:00:00Z`) + 3 * DAY).toISOString().slice(0, 10),
      );
      const later = await ctFreshToken(h, w.alpha.admin);
      const preview = async (minDaysOverdue: number) => {
        const a = await create(later, fx.id, { audience: { kind: 'defaulters', minDaysOverdue } });
        const res = await h.post(`${one(fx.id, a.id)}/audience-preview`, later, {});
        return res.status === 200 ? res.body.recipients : res.body.error?.code;
      };
      expect(await preview(1)).toBe(1);
      expect(await preview(3), 'due exactly 3 days ago is 3 days overdue').toBe(1);
      expect(await preview(4)).toBe('AUDIENCE_EMPTY');
    } finally {
      h.clock.advanceMs(-shift);
    }
  });
});

describe('CT COM-04 error envelopes of the announcement routes', () => {
  it('API-01: 400, 401, 403, 404, 409 and 422 answers are the documented envelope with a requestId', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1, {
      audience: { kind: 'members', memberIds: [residentMember] },
    });
    const empty = await create(w.alpha.admin.accessToken, w.alpha.p1, {
      audience: { kind: 'occupancy_types', occupancyTypes: ['lessee'] },
    });
    const answers = [
      await h.post(list(w.alpha.p1), w.alpha.admin.accessToken, draft({ title: '' })),
      await h.req('get', list(w.alpha.p1), {}),
      await h.post(list(w.alpha.p1), w.alpha.auditor.accessToken, draft()),
      await h.get(one(w.alpha.p1, h.ids.next()), w.alpha.admin.accessToken),
      await h.patch(one(w.alpha.p1, a.id), w.alpha.admin.accessToken, { version: 99, title: 'Stale' }),
      await send(w.alpha.p1, empty.id, w.alpha.admin.accessToken, { version: 1 }),
    ];
    expect(answers.map((r) => r.status)).toEqual([400, 401, 403, 404, 409, 422]);
    for (const r of answers) {
      expect(ErrorEnvelopeSchema.safeParse(r.body).success, JSON.stringify(r.body)).toBe(true);
      expect(typeof r.body.error.requestId).toBe('string');
      expect(Array.isArray(r.body.error.details)).toBe(true);
    }
    expect(answers[5]!.body.error.code).toBe('AUDIENCE_EMPTY');
  });
});

// B04 (OQ-326): the composition refuses a signer that cannot read the stored object back (imports at the top).

describe('CT OQ-326 the API refuses to start without a signer that can inspect stored objects', () => {
  it('OQ-326: a signer without inspectObject or readPrefix makes buildServices throw (never unchecked files)', async () => {
    for (const drop of ['inspectObject', 'readPrefix']) {
      const partial: Record<string, unknown> = {};
      for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(h.uploads)))
        if (k !== 'constructor' && k !== drop)
          partial[k] = (h.uploads as unknown as Record<string, (...a: unknown[]) => unknown>)[k]!.bind(h.uploads);
      let built = null as { pool?: { end(): Promise<void> } } | null;
      try {
        built = (await ctBuildServices({
          env: ctLoadEnv({ NODE_ENV: 'test', DATABASE_URL: h.db.url('ps_app'), REDIS_URL: 'redis://127.0.0.1:6399' }),
          clock: h.clock,
          uploads: partial as never,
        })) as unknown as typeof built;
      } catch (e) {
        expect(String(e), drop).toMatch(/cannot inspect stored objects/);
        continue;
      } finally {
        await built?.pool?.end().catch(() => undefined);
      }
      expect.fail(`buildServices started with a signer lacking ${drop}`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// PROBE F1 (I7 slice 7 CT). Target: apps/api/test/communications-announcements.int.test.ts (append at the end).
// FAILS on c113a2c4: POST .../send without scheduledAt on a scheduled announcement, at its current version, is 409
// VERSION_CONFLICT (the use case moves `from: 'draft'` whatever the state), and a reload cannot fix it.
// ---------------------------------------------------------------------------------------------------------------------------
describe('CT probe F1 OQ-335 send now on a scheduled announcement (PostgreSQL)', () => {
  it('OQ-335: at the version just read the answer is a start (200 sending) or 409 INVALID_STATE, never VERSION_CONFLICT', async () => {
    const tok = w.alpha.admin.accessToken;
    const a = await create(tok, w.alpha.p1, { audience: { kind: 'members', memberIds: [residentMember] } });
    const at = new Date(h.clock.now().getTime() + 3_600_000).toISOString();
    expect((await send(w.alpha.p1, a.id, tok, { version: 1, scheduledAt: at })).status).toBe(200);
    const read = await h.get(one(w.alpha.p1, a.id), tok);
    expect(read.body).toMatchObject({ status: 'scheduled', version: 2 });
    const now = await send(w.alpha.p1, a.id, tok, { version: read.body.version });
    expect(now.status === 200 ? now.body.status : now.body.error?.code).toMatch(/^(sending|INVALID_STATE)$/);
    // Adapted (owner ruling R49, OQ-432): send-now on a scheduled announcement is allowed: 200 sending, never INVALID_STATE.
    expect([now.status, now.body.status, now.body.version], JSON.stringify(now.body)).toEqual([200, 'sending', 3]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// I7 slice 7 fix pass (owner rulings R47, R49, R50; 2026-12-14) through HTTP on PostgreSQL.
// ---------------------------------------------------------------------------------------------------------------------------
describe("R49 / OQ-423 own-or-update: composing someone else's announcement needs announcement:update", () => {
  it("OQ-423: the accountant edits, attaches to and confirms on its own draft; on the admin's draft it is 403 FORBIDDEN", async () => {
    const acc = w.alpha.accountant.accessToken;
    const mine = await create(acc, w.alpha.p1);
    const theirs = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const edit = await h.patch(one(w.alpha.p1, mine.id), acc, { version: 1, title: 'Edited by its author' });
    expect([edit.status, edit.body.title], JSON.stringify(edit.body)).toEqual([200, 'Edited by its author']);
    const up = await h.post(`${one(w.alpha.p1, mine.id)}/attachments/upload-url`, acc, {
      fileName: 'a.png',
      contentType: 'image/png',
      sizeBytes: 8,
    });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    h.uploads.stored(up.body.key, { contentType: 'image/png', sizeBytes: 8, head: PNG });
    const ok = await h.post(`${one(w.alpha.p1, mine.id)}/attachments/${up.body.attachmentId}/confirm`, acc, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const refused = [
      await h.patch(one(w.alpha.p1, theirs.id), acc, { version: 1, title: 'Not mine' }),
      await h.post(`${one(w.alpha.p1, theirs.id)}/attachments/upload-url`, acc, {
        fileName: 'a.png',
        contentType: 'image/png',
        sizeBytes: 8,
      }),
    ];
    for (const r of refused) expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([403, 'FORBIDDEN']);
    const pmUp = await h.post(`${one(w.alpha.p1, theirs.id)}/attachments/upload-url`, w.alpha.pm.accessToken, {
      fileName: 'b.png',
      contentType: 'image/png',
      sizeBytes: 8,
    });
    expect(pmUp.status).toBe(200);
    h.uploads.stored(pmUp.body.key, { contentType: 'image/png', sizeBytes: 8, head: PNG });
    const foreignConfirm = await h.post(
      `${one(w.alpha.p1, theirs.id)}/attachments/${pmUp.body.attachmentId}/confirm`,
      acc,
      {},
    );
    expect([foreignConfirm.status, foreignConfirm.body.error?.code]).toEqual([403, 'FORBIDDEN']);
  });
});

describe("R69 / OQ-423 sending or scheduling someone else's announcement needs announcement:update", () => {
  it("R69: front desk and the accountant get 403 on the admin's draft (now and scheduled); on their own it is sent; the property manager sends another's", async () => {
    const theirs = await create(w.alpha.admin.accessToken, w.alpha.p1);
    const at = new Date(h.clock.now().getTime() + 3_600_000).toISOString();
    for (const who of [w.alpha.frontDesk, w.alpha.accountant]) {
      for (const body of [{ version: 1 }, { version: 1, scheduledAt: at }]) {
        const r = await send(w.alpha.p1, theirs.id, who.accessToken, body);
        expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([403, 'FORBIDDEN']);
        expect(ErrorEnvelopeSchema.safeParse(r.body).success).toBe(true);
      }
    }
    expect((await h.get(one(w.alpha.p1, theirs.id), w.alpha.admin.accessToken)).body).toMatchObject({
      status: 'draft',
      version: 1,
    });
    const own = await create(w.alpha.accountant.accessToken, w.alpha.p1);
    const scheduled = await send(w.alpha.p1, own.id, w.alpha.accountant.accessToken, { version: 1, scheduledAt: at });
    expect([scheduled.status, scheduled.body.status], JSON.stringify(scheduled.body)).toEqual([200, 'scheduled']);
    const pm = await send(w.alpha.p1, theirs.id, w.alpha.pm.accessToken, { version: 1 });
    expect([pm.status, pm.body.status], JSON.stringify(pm.body)).toEqual([200, 'sending']);
  });
});

describe('R49 / OQ-437 PATCH a scheduled announcement', () => {
  it('OQ-437: a scheduled one is edited and moved at its version and stays scheduled; a time on a draft is 400', async () => {
    const tok = w.alpha.admin.accessToken;
    const a = await create(tok, w.alpha.p1, { audience: { kind: 'members', memberIds: [residentMember] } });
    const draftTime = await h.patch(one(w.alpha.p1, a.id), tok, {
      version: 1,
      scheduledAt: new Date(h.clock.now().getTime() + 3_600_000).toISOString(),
    });
    expect([draftTime.status, draftTime.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    const at = new Date(h.clock.now().getTime() + 3_600_000).toISOString();
    expect((await send(w.alpha.p1, a.id, tok, { version: 1, scheduledAt: at })).status).toBe(200);
    const later = new Date(h.clock.now().getTime() + 7_200_000).toISOString();
    const moved = await h.patch(one(w.alpha.p1, a.id), tok, { version: 2, title: 'Moved', scheduledAt: later });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(AnnouncementSchema.strict().safeParse(moved.body).success, JSON.stringify(moved.body)).toBe(true);
    expect(moved.body).toMatchObject({ status: 'scheduled', title: 'Moved', scheduledAt: later, version: 3 });
    const stale = await h.patch(one(w.alpha.p1, a.id), tok, { version: 2, title: 'Stale' });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    const past = await h.patch(one(w.alpha.p1, a.id), tok, {
      version: 3,
      scheduledAt: new Date(h.clock.now().getTime() - 60_000).toISOString(),
    });
    expect([past.status, past.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('R47 / R50 the view, the time zone and the uploads through HTTP', () => {
  it('R47: every view carries cancelReason (null unless the system cancelled it)', async () => {
    const a = await create(w.alpha.admin.accessToken, w.alpha.p1);
    expect(a).toMatchObject({ cancelReason: null });
    const c = await h.post(`${one(w.alpha.p1, a.id)}/cancel`, w.alpha.admin.accessToken, { version: 1 });
    expect(c.body).toMatchObject({ status: 'cancelled', cancelReason: null });
  });

  it('R50 M3: a property whose stored time zone is not a valid zone is 422 PROPERTY_TIMEZONE_INVALID at preview and send', async () => {
    const tok = w.alpha.admin.accessToken;
    const P = await ctCreateProperty(h, tok, 'CT Zone Meadows');
    const m = await member(tok, P, 71);
    const a = await create(tok, P, { audience: { kind: 'members', memberIds: [m] } });
    await h.db.superPool.query(`UPDATE tenancy.property SET timezone = 'Mars/Olympus_Mons' WHERE id = $1`, [P]);
    const preview = await h.post(`${one(P, a.id)}/audience-preview`, tok, {});
    const sent = await send(P, a.id, tok, { version: 1 });
    for (const r of [preview, sent]) {
      expect([r.status, r.body.error?.code], JSON.stringify(r.body)).toEqual([422, 'PROPERTY_TIMEZONE_INVALID']);
      expect(ErrorEnvelopeSchema.safeParse(r.body).success).toBe(true);
    }
    expect((await h.get(one(P, a.id), tok)).body).toMatchObject({ status: 'draft', version: 1 });
  });

  it('R50 M1 / m5: the confirm copies to the final key and bumps the version; a re-post to the upload key changes nothing; at most 3 wait', async () => {
    const tok = w.alpha.admin.accessToken;
    const a = await create(tok, w.alpha.p1);
    const upload = () =>
      h.post(`${one(w.alpha.p1, a.id)}/attachments/upload-url`, tok, {
        fileName: 'map.png',
        contentType: 'image/png',
        sizeBytes: 8,
      });
    const u = await upload();
    expect(u.status).toBe(200);
    h.uploads.stored(u.body.key, { contentType: 'image/png', sizeBytes: 8, head: PNG });
    const ok = await h.post(`${one(w.alpha.p1, a.id)}/attachments/${u.body.attachmentId}/confirm`, tok, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const finalKey = `announcements/${w.alpha.tenantId}/${w.alpha.p1}/${a.id}/${u.body.attachmentId}`;
    expect(await h.uploads.inspectObject(finalKey)).toEqual({ contentType: 'image/png', sizeBytes: 8 });
    // A re-post under the (still signed) upload policy lands on the pending key only: the checked copy is unchanged.
    h.uploads.stored(u.body.key, { contentType: 'image/png', sizeBytes: 8, head: EXE });
    expect(Array.from((await h.uploads.readPrefix(finalKey, 8))!)).toEqual(Array.from(PNG));
    const read = await h.get(one(w.alpha.p1, a.id), tok);
    expect(read.body.version).toBe(2);
    expect(read.body.attachments[0].downloadUrl).toContain(finalKey);
    for (let i = 0; i < 3; i += 1) expect((await upload()).status).toBe(200);
    const fourth = await upload();
    expect([fourth.status, fourth.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('R50 M1 / OQ-422 the API refuses to start without a signer that can copy and delete stored objects', () => {
  it('OQ-422: a signer without copyObject or deleteObject makes buildServices throw (the confirm copies to the final key)', async () => {
    for (const drop of ['copyObject', 'deleteObject']) {
      const partial: Record<string, unknown> = {};
      for (const k of Object.getOwnPropertyNames(Object.getPrototypeOf(h.uploads)))
        if (k !== 'constructor' && k !== drop)
          partial[k] = (h.uploads as unknown as Record<string, (...a: unknown[]) => unknown>)[k]!.bind(h.uploads);
      let built = null as { pool?: { end(): Promise<void> } } | null;
      try {
        built = (await ctBuildServices({
          env: ctLoadEnv({ NODE_ENV: 'test', DATABASE_URL: h.db.url('ps_app'), REDIS_URL: 'redis://127.0.0.1:6399' }),
          clock: h.clock,
          uploads: partial as never,
        })) as unknown as typeof built;
      } catch (e) {
        expect(String(e), drop).toMatch(/cannot copy or delete stored objects/);
        continue;
      } finally {
        await built?.pool?.end().catch(() => undefined);
      }
      expect.fail(`buildServices started with a signer lacking ${drop}`);
    }
  });
});
