import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type World } from './support/world';

/**
 * I7 slice 3 (COM-01, COM-07, BR-ACC-01, NFR-08, API-08): the in-app centre (`/me/notifications`) and the delivery log
 * (`/properties/{propertyId}/messages`) against the real database. Every endpoint has a happy path, validation, permission and
 * tenant-isolation test. Rows are seeded as intake would write them (synthetic; no contact or text is ever stored).
 */
let h: Harness;
let w: World;
let memberId: string;

const ITEMS = '/me/notifications';
const messagesOf = (propertyId: string) => `/properties/${propertyId}/messages`;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  const res = await h.post(`/properties/${w.alpha.p1}/members`, w.alpha.admin.accessToken, {
    name: 'Synthetic Resident',
    mobile: '+919000000301',
  });
  if (res.status !== 201) throw new Error(`member: ${res.status} ${JSON.stringify(res.body)}`);
  memberId = res.body.id as string;
  await h.db.superPool.query(`UPDATE residency.member SET user_id = $1, status = 'active' WHERE id = $2`, [
    w.alpha.consumer.userId,
    memberId,
  ]);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

/** One notice as intake stores it: the notification, an in-app item and (optionally) a sent email with its history. */
async function seedNotice(o: {
  tenantId: string;
  propertyId: string;
  recipient: { kind: 'member' | 'user'; id: string };
  message?: boolean;
}): Promise<{ itemId: string; messageId: string | null }> {
  const q = (sql: string, params: unknown[]) => h.db.superPool.query(sql, params);
  const source = h.ids.next();
  const notificationId = h.ids.next();
  const itemId = h.ids.next();
  await q(
    `INSERT INTO communications.notification (id, tenant_id, property_id, source_event_id, source_type, template_key,
       notification_type, recipient_key, data, decisions)
     VALUES ($1, $2, $3, $4, 'receivables.notification.requested.v1', 'receivables.invoice.issued', 'invoice_posted', $5,
       '{"dueDate":"2026-12-15","totalMinor":"1250000"}', '[]')`,
    [notificationId, o.tenantId, o.propertyId, source, `${o.recipient.kind}:${o.recipient.id}`],
  );
  await q(
    `INSERT INTO communications.in_app_item (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind,
       recipient_id, template_key, notification_type, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'receivables.invoice.issued', 'invoice_posted', '{"dueDate":"2026-12-15"}')`,
    [itemId, o.tenantId, o.propertyId, notificationId, source, o.recipient.kind, o.recipient.id],
  );
  if (!o.message) return { itemId, messageId: null };
  const messageId = h.ids.next();
  await q(
    `INSERT INTO communications.message (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind,
       recipient_id, channel, template_key, notification_type, data, status, attempts, provider_message_id, masked_destination)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'email', 'receivables.invoice.issued', 'invoice_posted', '{}', 'sent', 1,
       'fake-email-1', 'r•••@e•••.test')`,
    [messageId, o.tenantId, o.propertyId, notificationId, source, o.recipient.kind, o.recipient.id],
  );
  for (const [from, to] of [
    [null, 'queued'],
    ['queued', 'sent'],
  ] as const)
    await q(
      `INSERT INTO communications.message_event (id, tenant_id, property_id, message_id, from_status, to_status, at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [h.ids.next(), o.tenantId, o.propertyId, messageId, from, to],
    );
  return { itemId, messageId };
}

const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

describe('COM-01 GET /me/notifications and /me/notifications/unread-count', () => {
  it('COM-01: a resident lists their own items (as member and as user), newest first, with the unread count; another person’s items never appear', async () => {
    const a = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
    });
    const b = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'user', id: w.alpha.consumer.userId },
    });
    await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: h.ids.next() },
    });
    const res = await h.get(ITEMS, w.alpha.consumer.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = (res.body.items as { id: string }[]).map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining([a.itemId, b.itemId]));
    expect(ids).toHaveLength(2);
    expect(res.body.items[0]).toMatchObject({
      templateKey: 'receivables.invoice.issued',
      notificationType: 'invoice_posted',
      readAt: null,
    });
    expect(res.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
    const count = await h.get(`${ITEMS}/unread-count`, w.alpha.consumer.accessToken);
    expect([count.status, count.body]).toEqual([200, { count: 2 }]);
  });

  it('API-08: the list pages by cursor and honours fields', async () => {
    const first = await h.get(ITEMS, w.alpha.consumer.accessToken, { limit: 1, fields: 'id,readAt' });
    expect(first.status).toBe(200);
    expect(Object.keys(first.body.items[0]).sort()).toEqual(['id', 'readAt']);
    expect(first.body.pageInfo.hasNextPage).toBe(true);
    const next = await h.get(ITEMS, w.alpha.consumer.accessToken, { limit: 1, cursor: first.body.pageInfo.nextCursor });
    expect(next.status).toBe(200);
    expect(next.body.items[0].id).not.toBe(first.body.items[0].id);
  });

  it('COM-01: validation: a limit out of range or an empty cursor is 400', async () => {
    for (const query of [{ limit: 0 }, { limit: 201 }, { cursor: '' }]) {
      const res = await h.get(ITEMS, w.alpha.consumer.accessToken, query);
      expect([res.status, res.body.error?.code], JSON.stringify(query)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('IAM-05: unauthenticated is 401', async () => {
    expect((await h.get(ITEMS, null)).status).toBe(401);
    expect((await h.get(`${ITEMS}/unread-count`, null)).status).toBe(401);
  });

  it('NFR-08 @isolation: another tenant’s consumer and staff see none of these items', async () => {
    await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
    });
    for (const token of [w.beta.consumer.accessToken, w.beta.admin.accessToken]) {
      const res = await h.get(ITEMS, token);
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([]);
      expect((await h.get(`${ITEMS}/unread-count`, token)).body).toEqual({ count: 0 });
    }
  });
});

describe('COM-01 POST /me/notifications/{itemId}/read and /me/notifications/read-all', () => {
  it('COM-01: marking read keeps the first instant; read-all marks the rest and the count drops to 0', async () => {
    const { itemId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
    });
    const first = await h.post(`${ITEMS}/${itemId}/read`, w.alpha.consumer.accessToken);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.readAt).toEqual(expect.any(String));
    const again = await h.post(`${ITEMS}/${itemId}/read`, w.alpha.consumer.accessToken);
    expect(again.body.readAt).toBe(first.body.readAt);
    const all = await h.post(`${ITEMS}/read-all`, w.alpha.consumer.accessToken);
    expect(all.status).toBe(200);
    expect(all.body.updated).toBeGreaterThanOrEqual(0);
    expect((await h.get(`${ITEMS}/unread-count`, w.alpha.consumer.accessToken)).body).toEqual({ count: 0 });
  });

  it('BR-ACC-01: another person’s item is 404 (the attempt is logged); a malformed id is 404 (H-2)', async () => {
    const { itemId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
    });
    const before = await denials(w.alpha.pm.userId);
    const res = await h.post(`${ITEMS}/${itemId}/read`, w.alpha.pm.accessToken);
    expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    expect(await denials(w.alpha.pm.userId)).toBe(before + 1);
    // H-2: a malformed path id answers 404, like a missing record.
    const bad = await h.post(`${ITEMS}/not-a-uuid/read`, w.alpha.consumer.accessToken);
    expect(bad.status).toBe(404);
  });

  it('NFR-08 @isolation: another tenant cannot mark this tenant’s item read; read-all there changes nothing here', async () => {
    const { itemId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
    });
    const res = await h.post(`${ITEMS}/${itemId}/read`, w.beta.consumer.accessToken);
    expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    expect((await h.post(`${ITEMS}/read-all`, w.beta.consumer.accessToken)).body).toEqual({ updated: 0 });
    const row = await h.db.superPool.query(`SELECT read_at FROM communications.in_app_item WHERE id = $1`, [itemId]);
    expect(row.rows[0].read_at).toBeNull();
  });
});

describe('COM-07 GET /properties/{propertyId}/messages and /messages/{messageId}', () => {
  it('COM-07: the accountant lists the property’s messages (masked destination, codes); the auditor reads one with its status history', async () => {
    const { messageId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
      message: true,
    });
    const list = await h.get(messagesOf(w.alpha.p1), w.alpha.accountant.accessToken, { status: 'sent' });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const row = (list.body.items as { id: string }[]).find((m) => m.id === messageId);
    expect(row).toMatchObject({
      channel: 'email',
      status: 'sent',
      maskedDestination: 'r•••@e•••.test',
      recipient: { kind: 'member', id: memberId },
    });
    const one = await h.get(`${messagesOf(w.alpha.p1)}/${messageId}`, w.alpha.auditor.accessToken);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.events.map((e: { toStatus: string }) => e.toStatus)).toEqual(['queued', 'sent']);
    expect(JSON.stringify(one.body)).not.toMatch(/@example|\+91/);
  });

  it('COM-07: validation: an unknown status or channel, a malformed member id is 400; a malformed property id is 404 (H-2)', async () => {
    for (const query of [{ status: 'lost' }, { channel: 'in_app' }, { memberId: 'm-1' }]) {
      const res = await h.get(messagesOf(w.alpha.p1), w.alpha.accountant.accessToken, query);
      expect([res.status, res.body.error?.code], JSON.stringify(query)).toEqual([400, 'VALIDATION_FAILED']);
    }
    // H-2: a malformed path id answers 404, like a missing record.
    expect((await h.get(messagesOf('not-a-uuid'), w.alpha.accountant.accessToken)).status).toBe(404);
  });

  it('BR-ACC-01: a consumer is 403; staff of another property only are 404 or 403, never the log', async () => {
    const consumer = await h.get(messagesOf(w.alpha.p1), w.alpha.consumer.accessToken);
    expect([consumer.status, consumer.body.error.code]).toEqual([403, 'FORBIDDEN']);
    const other = await h.get(messagesOf(w.alpha.p1), w.alpha.pm2.accessToken);
    expect([403, 404]).toContain(other.status);
  });

  it('BR-ACC-01: a message of another property is 404 under this property’s path', async () => {
    const { messageId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
      message: true,
    });
    const res = await h.get(`${messagesOf(w.alpha.p2)}/${messageId}`, w.alpha.admin.accessToken);
    expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('NFR-08 @isolation: another tenant’s staff get 404 for this tenant’s property and message', async () => {
    const { messageId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
      message: true,
    });
    const list = await h.get(messagesOf(w.alpha.p1), w.beta.admin.accessToken);
    expect([list.status, list.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const one = await h.get(`${messagesOf(w.alpha.p1)}/${messageId}`, w.beta.admin.accessToken);
    expect([one.status, one.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const own = await h.get(messagesOf(w.beta.p1), w.beta.admin.accessToken);
    expect(own.status).toBe(200);
    expect((own.body.items as { id: string }[]).some((m) => m.id === messageId)).toBe(false);
  });
});

describe('R24 / OQ-368, R25 m2 and m7: the delivery log permission and property (I7 slice 3 fix pass)', () => {
  it('R24 / OQ-368: every staff role reads the log under notification_message read; a consumer is 403 FORBIDDEN', async () => {
    for (const p of [w.alpha.admin, w.alpha.pm, w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor]) {
      const res = await h.get(messagesOf(w.alpha.p1), p.accessToken);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const consumer = await h.get(messagesOf(w.alpha.p1), w.alpha.consumer.accessToken);
    expect([consumer.status, consumer.body.error.code]).toEqual([403, 'FORBIDDEN']);
  });

  it('R24 / OQ-368: a message of another property is 404 and the attempt is logged under notification_message:read', async () => {
    const { messageId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p2,
      recipient: { kind: 'member', id: memberId },
      message: true,
    });
    const res = await h.get(`${messagesOf(w.alpha.p1)}/${messageId}`, w.alpha.admin.accessToken);
    expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const logged = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [
      w.alpha.admin.userId,
      messageId,
    ]);
    expect(logged.at(-1)?.after).toMatchObject({ permission: 'notification_message:read' });
  });

  it('R25 m2: a tenant admin’s log of one property never lists a message of another property of the tenant', async () => {
    const { messageId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p2,
      recipient: { kind: 'member', id: memberId },
      message: true,
    });
    const list = await h.get(messagesOf(w.alpha.p1), w.alpha.admin.accessToken, { limit: 200 });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body.items as { id: string }[]).map((m) => m.id)).not.toContain(messageId);
    const own = await h.get(messagesOf(w.alpha.p2), w.alpha.admin.accessToken, { limit: 200 });
    expect((own.body.items as { id: string }[]).map((m) => m.id)).toContain(messageId);
  });

  it('R25 m7: marking another person’s item read is logged under notification_message:read (not announcement:read)', async () => {
    const { itemId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId: w.alpha.p1,
      recipient: { kind: 'member', id: memberId },
    });
    const res = await h.post(`${ITEMS}/${itemId}/read`, w.alpha.pm.accessToken);
    expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const logged = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2`, [
      w.alpha.pm.userId,
      itemId,
    ]);
    expect(logged.at(-1)?.after).toMatchObject({ permission: 'notification_message:read' });
  });
});

describe('PRP-07 GET /properties/{propertyId}/messages?unitId= (the unit detail’s communications; I7 exit fix pass, R67)', () => {
  /** A sent email of the property, recorded against `unitId`. */
  async function messageForUnit(propertyId: string, unitId: string): Promise<string> {
    const { messageId } = await seedNotice({
      tenantId: w.alpha.tenantId,
      propertyId,
      recipient: { kind: 'member', id: memberId },
      message: true,
    });
    await h.db.superPool.query(`UPDATE communications.message SET unit_id = $2 WHERE id = $1`, [messageId, unitId]);
    return messageId!;
  }
  const idsOf = (res: { body: { items: { id: string }[] } }) => res.body.items.map((m) => m.id).sort();

  it('PRP-07: only that unit’s messages are listed; another unit’s are excluded; a unit of another property gives an empty list', async () => {
    const u1 = h.ids.next();
    const u2 = h.ids.next();
    const uOther = h.ids.next();
    const a = await messageForUnit(w.alpha.p1, u1);
    const b = await messageForUnit(w.alpha.p1, u1);
    const c = await messageForUnit(w.alpha.p1, u2);
    const d = await messageForUnit(w.alpha.p2, uOther);
    const one = await h.get(messagesOf(w.alpha.p1), w.alpha.accountant.accessToken, { unitId: u1, limit: 200 });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(idsOf(one)).toEqual([a, b].sort());
    expect(one.body.items.every((m: { unitId: string }) => m.unitId === u1)).toBe(true);
    const two = await h.get(messagesOf(w.alpha.p1), w.alpha.accountant.accessToken, { unitId: u2, limit: 200 });
    expect(idsOf(two)).toEqual([c]);
    // A unit of another property under this property's path: an empty list (the property scope applies first).
    const other = await h.get(messagesOf(w.alpha.p1), w.alpha.admin.accessToken, { unitId: uOther, limit: 200 });
    expect([other.status, other.body.items]).toEqual([200, []]);
    const own = await h.get(messagesOf(w.alpha.p2), w.alpha.admin.accessToken, { unitId: uOther, limit: 200 });
    expect(idsOf(own)).toEqual([d]);
  });

  it('PRP-07 @isolation: another tenant’s admin asking for this tenant’s property and unit gets 404, and the denial is logged', async () => {
    const u = h.ids.next();
    await messageForUnit(w.alpha.p1, u);
    const before = await denials(w.beta.admin.userId);
    const res = await h.get(messagesOf(w.alpha.p1), w.beta.admin.accessToken, { unitId: u });
    expect([res.status, res.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    expect(JSON.stringify(res.body)).not.toContain(u);
    expect(await denials(w.beta.admin.userId)).toBe(before + 1);
  });
});
