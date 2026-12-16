import { seedPlatformTemplates } from '@propsquare/infrastructure-communications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type World } from './support/world';

/**
 * I7 slice 1 contract-tester gaps for the seven template routes (COM-05, COM-15, OQ-338, BR-ACC-01, ADR-0007, ADM-01, ADM-05,
 * NFR-08), placed by the fix pass (R13 / OQ-355). The defaults and mappings come from migration 0117; the seeder only sets the
 * fake provider statuses (R6 / OQ-348). Every test is self-contained (its own
 * template key), so a filtered run (-t @isolation) works.
 */
let h: Harness;
let w: World;
let keyN = 100;
const KEY = () => `template-gaps-send-${String(++keyN).padStart(4, '0')}`;
const base = (p: string) => `/properties/${p}/notification-templates`;
const BAD_ID = '00000000-0000-4000-8000-000000000000'; // a v4 UUID: the v7 pipe refuses it

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  await seedPlatformTemplates(h.db.appPool, { ids: h.ids, clock: h.clock });
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const find = async (token: string, p: string, templateKey: string, channel: string) => {
  const res = await h.get(base(p), token, { templateKey, channel });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const it = res.body.items[0] as { id: string; version: number } | undefined;
  if (!it) throw new Error(`${templateKey}/${channel} missing`);
  return it;
};
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;
const send = (token: string, p: string, id: string, key: string) =>
  h.req('post', `${base(p)}/${id}/test-send`, { token, body: {}, headers: { 'Idempotency-Key': key } });

describe('ADR-0007 COM-05 test-send idempotency at the API', () => {
  it('ADR-0007: the same key on another template is 422 IDEMPOTENCY_KEY_REUSED and sends nothing', async () => {
    const a = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const b = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.reminder', 'email');
    const key = KEY();
    const first = await send(w.alpha.pm.accessToken, w.alpha.p1, a.id, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const total = h.built.messaging!.email.sent.length;
    const reused = await send(w.alpha.pm.accessToken, w.alpha.p1, b.id, key);
    expect([reused.status, reused.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect(h.built.messaging!.email.sent.length).toBe(total);
  });

  it('ADR-0007 / OQ-352: CHANNEL_UNAVAILABLE writes no audit row and releases the claim; the retry sends and audits once', async () => {
    const t = await find(w.alpha.admin.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const audits = async () =>
      (
        await auditRows(h, `action = 'communications.template.test-sent' AND actor_user_id = $1`, [
          w.alpha.admin.userId,
        ])
      ).length;
    const before = await audits();
    const key = KEY();
    h.built.messaging!.email.failNext('transient');
    const failed = await send(w.alpha.admin.accessToken, w.alpha.p1, t.id, key);
    expect([failed.status, failed.body.error.code]).toEqual([503, 'CHANNEL_UNAVAILABLE']);
    expect(await audits()).toBe(before);
    const stored = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.idempotency_key WHERE key LIKE '%' || $1`,
      [key],
    );
    expect(stored.rows[0].n).toBe(0);
    const retry = await send(w.alpha.admin.accessToken, w.alpha.p1, t.id, key);
    expect(retry.status).toBe(200);
    expect(await audits()).toBe(before + 1);
  });

  it('ADR-0007: a malformed Idempotency-Key is 400', async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const res = await send(w.alpha.pm.accessToken, w.alpha.p1, t.id, 'bad key!');
    expect(res.status).toBe(400);
  });
});

describe('@isolation BR-ACC-01 cross-property and cross-tenant for every template write', () => {
  it('@isolation BR-ACC-01: staff of another property get 404 for reset, preview and test-send, each attempt audited', async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'in_app');
    const email = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const sent = h.built.messaging!.email.sent.length;
    for (const [label, call] of [
      ['reset', () => h.post(`${base(w.alpha.p1)}/${t.id}/reset`, w.alpha.pm2.accessToken, { version: 1 })],
      ['preview', () => h.post(`${base(w.alpha.p1)}/${t.id}/preview`, w.alpha.pm2.accessToken, {})],
      ['test-send', () => send(w.alpha.pm2.accessToken, w.alpha.p1, email.id, KEY())],
    ] as const) {
      const before = await denials(w.alpha.pm2.userId);
      const res = await call();
      expect([res.status, res.body.error?.code], label).toEqual([404, 'NOT_FOUND']);
      expect(await denials(w.alpha.pm2.userId), label).toBe(before + 1);
    }
    expect(h.built.messaging!.email.sent.length).toBe(sent);
  });

  it("@isolation BR-ACC-01: a p1 template id through the p2 path is 404 for p2's own manager (path/property mismatch)", async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    // A default id is visible in every property; the p2 manager may act on it only through p2. Through p1 it is 404.
    const res = await h.post(`${base(w.alpha.p1)}/${t.id}/preview`, w.alpha.pm2.accessToken, {});
    expect(res.status).toBe(404);
    const own = await h.post(`${base(w.alpha.p2)}/${t.id}/preview`, w.alpha.pm2.accessToken, {});
    expect(own.status, JSON.stringify(own.body)).toBe(200);
  });
});

describe('OQ-338 consumers and non-writing staff', () => {
  it('OQ-338: a consumer is 403 on edit, reset and test-send; nothing is written or sent', async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const sent = h.built.messaging!.email.sent.length;
    const put = await h.put(`${base(w.alpha.p1)}/${t.id}`, w.alpha.consumer.accessToken, {
      version: t.version,
      body: 'x',
    });
    expect([put.status, put.body.error.code]).toEqual([403, 'FORBIDDEN']);
    const reset = await h.post(`${base(w.alpha.p1)}/${t.id}/reset`, w.alpha.consumer.accessToken, { version: 1 });
    expect(reset.status).toBe(403);
    const ts = await send(w.alpha.consumer.accessToken, w.alpha.p1, t.id, KEY());
    expect(ts.status).toBe(403);
    expect(h.built.messaging!.email.sent.length).toBe(sent);
  });

  it('OQ-338 / OQ-351: accountant, front desk and auditor may not preview (403: preview needs notification_template:update)', async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    for (const p of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor]) {
      const res = await h.post(`${base(w.alpha.p1)}/${t.id}/preview`, p.accessToken, {});
      expect([res.status, res.body.error.code], p.role).toEqual([403, 'FORBIDDEN']);
    }
  });
});

describe('ADM-05 the platform messaging routes', () => {
  it('ADM-05: a consumer and a property manager get 404 on the mapping list and sync', async () => {
    for (const p of [w.alpha.consumer, w.alpha.pm, w.beta.admin]) {
      expect((await h.get('/platform/messaging/whatsapp-templates', p.accessToken)).status, p.role).toBe(404);
      expect((await h.post('/platform/messaging/whatsapp-templates/sync', p.accessToken, {})).status, p.role).toBe(404);
    }
    expect((await h.get('/platform/messaging/whatsapp-templates', null)).status).toBe(401);
  });

  it('ADM-06: the platform console token does not reach a property template list', async () => {
    const res = await h.get(base(w.alpha.p1), w.platformToken);
    expect([403, 404]).toContain(res.status);
  });
});

describe('API validation: path ids and draft bodies', () => {
  it('BR-ACC-01 / H-2: a non-v7 template or property id is 404 NOT_FOUND on every template route (reveals nothing)', async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const tok = w.alpha.pm.accessToken;
    const cases = [
      await h.get(base(BAD_ID), tok),
      await h.put(`${base(w.alpha.p1)}/${BAD_ID}`, tok, { version: 1, body: 'x' }),
      await h.post(`${base(w.alpha.p1)}/${BAD_ID}/reset`, tok, { version: 1 }),
      await h.post(`${base(w.alpha.p1)}/${BAD_ID}/preview`, tok, {}),
      await send(tok, w.alpha.p1, BAD_ID, KEY()),
      await h.post(`${base(BAD_ID)}/${t.id}/preview`, tok, {}),
    ];
    for (const res of cases) expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('COM-05: a malformed placeholder in a preview draft is 400; a subject with a line break is 400', async () => {
    const t = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.rejected', 'email');
    const bad = await h.post(`${base(w.alpha.p1)}/${t.id}/preview`, w.alpha.pm.accessToken, {
      body: 'Hi {{recipient.name',
    });
    expect([bad.status, bad.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const header = await h.put(`${base(w.alpha.p1)}/${t.id}`, w.alpha.pm.accessToken, {
      version: t.version,
      subject: 'a\nBcc: x@example.test',
    });
    expect(header.status).toBe(400);
  });
});

describe('ADM-01 and versions: edits, resets and concurrent overrides', () => {
  it('ADM-01: an override update is audited with before and after; a stale reset is 409', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'receivables.receipt.issued', 'in_app');
    const created = await h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.pm.accessToken, {
      version: def.version,
      body: 'First {{receipt.amount}}',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = created.body.id as string;
    const updated = await h.put(`${base(w.alpha.p1)}/${id}`, w.alpha.pm.accessToken, { version: 1, body: 'Second' });
    expect(updated.status).toBe(200);
    const rows = await auditRows(h, `action = 'communications.template.updated' AND entity_id = $1`, [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: w.alpha.tenantId,
      property_id: w.alpha.p1,
      actor_user_id: w.alpha.pm.userId,
    });
    expect(JSON.stringify(rows[0]?.before)).toContain('First');
    expect(JSON.stringify(rows[0]?.after)).toContain('Second');
    const stale = await h.post(`${base(w.alpha.p1)}/${id}/reset`, w.alpha.pm.accessToken, { version: 1 });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('COM-05: two concurrent edits of one default create one override; the other is 409 VERSION_CONFLICT', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'receivables.payment.failed', 'email');
    const [a, b] = await Promise.all([
      h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.pm.accessToken, { version: def.version, body: 'From PM' }),
      h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.admin.accessToken, { version: def.version, body: 'From admin' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const live = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.notification_template
        WHERE tenant_id = $1 AND property_id = $2 AND template_key = 'receivables.payment.failed' AND channel = 'email'
          AND deleted_at IS NULL`,
      [w.alpha.tenantId, w.alpha.p1],
    );
    expect(live.rows[0].n).toBe(1);
    const overridden = await auditRows(
      h,
      `action = 'communications.template.overridden' AND tenant_id = $1 AND after->>'templateKey' = 'receivables.payment.failed'`,
      [w.alpha.tenantId],
    );
    expect(overridden).toHaveLength(1);
  });
});
