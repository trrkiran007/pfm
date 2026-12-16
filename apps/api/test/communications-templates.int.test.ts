import { NOTICE_CATALOGUE } from '@propsquare/domain-communications';
import { seedPlatformTemplates } from '@propsquare/infrastructure-communications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type World } from './support/world';

/**
 * I7 slice 1 (COM-05, COM-08, COM-15, OQ-330, OQ-334, OQ-338, BR-ACC-01, ADR-0007, ADM-05, NFR-08): the template endpoints
 * against the real database. Every endpoint has a happy path, validation, permission and tenant-isolation test; writes are
 * audited; test sends reach only the fake channels.
 */
let h: Harness;
let w: World;
const KEY = (n: number) => `template-test-send-${String(n).padStart(4, '0')}`;

type Item = {
  id: string;
  templateKey: string;
  channel: string;
  source: string;
  version: number;
  subject: string | null;
  whatsapp: { approvalStatus: string | null; usable: boolean; mappingId: string | null } | null;
};

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  await seedPlatformTemplates(h.db.appPool, { ids: h.ids, clock: h.clock });
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const base = (p: string) => `/properties/${p}/notification-templates`;
const list = async (token: string, p: string, query?: Record<string, string>) => {
  const res = await h.get(base(p), token, query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.items as Item[];
};
const find = async (token: string, p: string, key: string, channel: string) => {
  const items = await list(token, p, { templateKey: key, channel });
  const it = items[0];
  if (!it) throw new Error(`${key}/${channel} missing`);
  return it;
};
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

describe('COM-05 / COM-08 GET /properties/{propertyId}/notification-templates', () => {
  it('COM-08: staff see the effective template of every offered key per channel (platform defaults); unoffered and secret keys are absent', async () => {
    const items = await list(w.alpha.pm.accessToken, w.alpha.p1);
    const keys = new Set(items.map((i) => i.templateKey));
    expect(keys.has('booking.confirmed')).toBe(true);
    expect(keys.has('receivables.invoice.issued')).toBe(true);
    for (const k of ['identity.invitation', 'identity.otp']) expect(keys.has(k), k).toBe(false);
    // I7 slice 2 (OQ-340 / R1, migration 0120): booking_money and staff_operational are now offered by every property.
    for (const k of ['booking.deposit_released', 'staff.invoice_run.posted']) expect(keys.has(k), k).toBe(true);
    expect(items.every((i) => i.source === 'platform')).toBe(true);
    const offered = NOTICE_CATALOGUE.filter((e) => !e.secret && e.notificationType);
    expect(items).toHaveLength(offered.length * 3);
    const wa = items.find((i) => i.templateKey === 'booking.reminder' && i.channel === 'whatsapp');
    expect(wa?.whatsapp).toMatchObject({ approvalStatus: 'paused', usable: false });
  });

  it('API-08: fields trims the items; the filters narrow them', async () => {
    const res = await h.get(base(w.alpha.p1), w.alpha.auditor.accessToken, {
      templateKey: 'booking.confirmed',
      fields: 'id,channel',
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(3);
    expect(Object.keys(res.body.items[0]).sort()).toEqual(['channel', 'id']);
  });

  it('API-08: an unknown channel filter is 400 VALIDATION_FAILED', async () => {
    const res = await h.get(base(w.alpha.p1), w.alpha.pm.accessToken, { channel: 'fax' });
    expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('OQ-338: a consumer is 403; accountant, front desk and auditor read', async () => {
    const res = await h.get(base(w.alpha.p1), w.alpha.consumer.accessToken);
    expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
    for (const p of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor])
      expect((await h.get(base(w.alpha.p1), p.accessToken)).status).toBe(200);
  });

  it('@isolation BR-ACC-01: another tenant and another property of the tenant are 404, each attempt audited', async () => {
    for (const p of [w.beta.pm, w.alpha.pm2]) {
      const before = await denials(p.userId);
      const res = await h.get(base(w.alpha.p1), p.accessToken);
      expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
      expect(await denials(p.userId)).toBe(before + 1);
    }
  });
});

describe('COM-05 PUT /properties/{propertyId}/notification-templates/{templateId} and reset', () => {
  let overrideId = '';

  it('COM-05: editing the platform default creates the property override, audited; the list then shows the override', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.confirmed', 'email');
    const res = await h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.pm.accessToken, {
      version: def.version,
      subject: 'Booked: {{booking.amenity}}',
      body: 'Hello {{recipient.name}}, your {{term.amenity}} booking starts {{booking.start}}. {{booking.link}}',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ source: 'property', version: 1, subject: 'Booked: {{booking.amenity}}' });
    expect(res.body.id).not.toBe(def.id);
    overrideId = res.body.id;
    const rows = await auditRows(h, `action = 'communications.template.overridden' AND entity_id = $1`, [overrideId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: w.alpha.tenantId,
      property_id: w.alpha.p1,
      actor_user_id: w.alpha.pm.userId,
    });
    const now = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.confirmed', 'email');
    expect([now.id, now.source]).toEqual([overrideId, 'property']);
    // Another property of the tenant still sees the default.
    const p2 = await find(w.alpha.pm2.accessToken, w.alpha.p2, 'booking.confirmed', 'email');
    expect(p2.source).toBe('platform');
  });

  it('COM-05: editing the override bumps its version; a stale version is 409 VERSION_CONFLICT', async () => {
    const ok = await h.put(`${base(w.alpha.p1)}/${overrideId}`, w.alpha.admin.accessToken, {
      version: 1,
      body: 'Short',
    });
    expect([ok.status, ok.body.version]).toEqual([200, 2]);
    const stale = await h.put(`${base(w.alpha.p1)}/${overrideId}`, w.alpha.admin.accessToken, {
      version: 1,
      body: 'X',
    });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('COM-05 / OQ-353: an unknown merge field is 400 TEMPLATE_MERGE_FIELD_UNKNOWN; a malformed placeholder or a missing version is 400 VALIDATION_FAILED', async () => {
    const unknown = await h.put(`${base(w.alpha.p1)}/${overrideId}`, w.alpha.pm.accessToken, {
      version: 2,
      body: 'Total {{invoice.total}}',
    });
    expect([unknown.status, unknown.body.error.code]).toEqual([400, 'TEMPLATE_MERGE_FIELD_UNKNOWN']);
    expect(unknown.body.error.details).toEqual([{ field: 'body', mergeField: 'invoice.total' }]);
    const malformed = await h.put(`${base(w.alpha.p1)}/${overrideId}`, w.alpha.pm.accessToken, {
      version: 2,
      body: 'Hello {{recipient.name',
    });
    expect([malformed.status, malformed.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const noVersion = await h.put(`${base(w.alpha.p1)}/${overrideId}`, w.alpha.pm.accessToken, { body: 'x' });
    expect([noVersion.status, noVersion.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it("OQ-334: a WhatsApp template takes only a mapping of its own key (another key's mapping or free text is 400) that is approved (422 TEMPLATE_NOT_APPROVED)", async () => {
    const wa = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.reminder', 'whatsapp');
    const confirmed = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.confirmed', 'whatsapp');
    const otherKey = await h.put(`${base(w.alpha.p1)}/${confirmed.id}`, w.alpha.pm.accessToken, {
      version: confirmed.version,
      whatsappTemplateId: wa.whatsapp?.mappingId,
    });
    expect([otherKey.status, otherKey.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const text = await h.put(`${base(w.alpha.p1)}/${confirmed.id}`, w.alpha.pm.accessToken, {
      version: confirmed.version,
      body: 'free text',
    });
    expect([text.status, text.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const reminderSelf = await h.put(`${base(w.alpha.p1)}/${wa.id}`, w.alpha.pm.accessToken, {
      version: wa.version,
      whatsappTemplateId: wa.whatsapp?.mappingId,
    });
    expect([reminderSelf.status, reminderSelf.body.error.code]).toEqual([422, 'TEMPLATE_NOT_APPROVED']);
  });

  it('OQ-338: accountant, front desk and auditor may not edit (403)', async () => {
    for (const p of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor]) {
      const res = await h.put(`${base(w.alpha.p1)}/${overrideId}`, p.accessToken, { version: 2, body: 'x' });
      expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
    }
  });

  it("@isolation BR-ACC-01: another tenant's override is 404 through its own property path; another property's path is 404", async () => {
    // Self-contained (the filtered isolation run skips the tests above): its own override of another key.
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.cancelled', 'email');
    const own = await h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.pm.accessToken, {
      version: def.version,
      body: 'Mine',
    });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const overrideId = own.body.id as string;
    const before = await denials(w.beta.pm.userId);
    const viaOwn = await h.put(`${base(w.beta.p1)}/${overrideId}`, w.beta.pm.accessToken, { version: 2, body: 'x' });
    expect([viaOwn.status, viaOwn.body.error.code]).toEqual([404, 'NOT_FOUND']);
    expect(await denials(w.beta.pm.userId)).toBe(before + 1);
    const viaP2 = await h.put(`${base(w.alpha.p2)}/${overrideId}`, w.alpha.pm2.accessToken, { version: 2, body: 'x' });
    expect([viaP2.status, viaP2.body.error.code]).toEqual([404, 'NOT_FOUND']);
    const resetCross = await h.post(`${base(w.beta.p1)}/${overrideId}/reset`, w.beta.admin.accessToken, { version: 2 });
    expect(resetCross.status).toBe(404);
  });

  it('COM-05: reset removes the override (audited) and answers the default; resetting a default is 409 INVALID_STATE', async () => {
    const res = await h.post(`${base(w.alpha.p1)}/${overrideId}/reset`, w.alpha.pm.accessToken, { version: 2 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ source: 'platform', templateKey: 'booking.confirmed', channel: 'email' });
    expect(
      await auditRows(h, `action = 'communications.template.reset' AND entity_id = $1`, [overrideId]),
    ).toHaveLength(1);
    const again = await h.post(`${base(w.alpha.p1)}/${res.body.id}/reset`, w.alpha.pm.accessToken, { version: 1 });
    expect([again.status, again.body.error.code]).toEqual([409, 'INVALID_STATE']);
    const bad = await h.post(`${base(w.alpha.p1)}/${res.body.id}/reset`, w.alpha.pm.accessToken, {});
    expect(bad.status).toBe(400);
    const forbidden = await h.post(`${base(w.alpha.p1)}/${res.body.id}/reset`, w.alpha.frontDesk.accessToken, {
      version: 1,
    });
    expect(forbidden.status).toBe(403);
  });
});

describe('COM-05 POST .../preview', () => {
  it('COM-05: the stored template renders with synthetic sample data; a draft renders before saving', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'receivables.invoice.issued', 'email');
    const res = await h.post(`${base(w.alpha.p1)}/${def.id}/preview`, w.alpha.pm.accessToken, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // R22 / OQ-369 (A15): the default names the account by {{account.label}} (migration 0123), not {{term.unit}} {{unit.code}}.
    expect(res.body.rendered).toMatchObject({ channel: 'email', subject: 'Invoice SR/2026-27/000042 for A-101' });
    expect(res.body.rendered.text).toContain('₹12,500.00');
    const draft = await h.post(`${base(w.alpha.p1)}/${def.id}/preview`, w.alpha.admin.accessToken, {
      subject: '<b>{{invoice.number}}</b>',
      body: 'Due {{invoice.dueDate}} <script>',
    });
    expect(draft.status).toBe(200);
    expect(draft.body.rendered.html).toContain('&lt;script&gt;');
  });

  it('COM-05 / OQ-353: an unknown field in a draft is 400; a consumer is 403; another tenant is 404', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'receivables.invoice.issued', 'email');
    const bad = await h.post(`${base(w.alpha.p1)}/${def.id}/preview`, w.alpha.pm.accessToken, { body: '{{otp.code}}' });
    expect([bad.status, bad.body.error.code]).toEqual([400, 'TEMPLATE_MERGE_FIELD_UNKNOWN']);
    const consumer = await h.post(`${base(w.alpha.p1)}/${def.id}/preview`, w.alpha.consumer.accessToken, {});
    expect(consumer.status).toBe(403);
    const beta = await h.post(`${base(w.alpha.p1)}/${def.id}/preview`, w.beta.pm.accessToken, {});
    expect(beta.status).toBe(404);
  });
});

describe('COM-05 POST .../test-send (ADR-0007, ADR-0018)', () => {
  it("COM-05: an email test goes to the caller's own verified email on the fake channel; the key replays it; the answer is masked", async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'email');
    const sent = () => h.built.messaging!.email.sent.filter((m) => m.to === w.alpha.pm.email).length;
    const before = sent();
    const first = await h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
      token: w.alpha.pm.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(1) },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ templateId: def.id, channel: 'email' });
    expect(first.body.sentTo).toMatch(/^.•••@.•••\.test$/);
    expect(JSON.stringify(first.body)).not.toContain(w.alpha.pm.email);
    expect(sent()).toBe(before + 1);
    const again = await h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
      token: w.alpha.pm.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(1) },
    });
    expect([again.status, again.body]).toEqual([200, first.body]);
    expect(sent()).toBe(before + 1);
    const rows = await auditRows(h, `action = 'communications.template.test-sent' AND actor_user_id = $1`, [
      w.alpha.pm.userId,
    ]);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(w.alpha.pm.email);
  });

  it('ADR-0007: a missing key is 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'email');
    const res = await h.post(`${base(w.alpha.p1)}/${def.id}/test-send`, w.alpha.pm.accessToken, {});
    expect([res.status, res.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
  });

  it('OQ-330 / OQ-355: WhatsApp needs the caller’s consent (422 WHATSAPP_CONSENT_REQUIRED: the caller has recorded none); in-app is 409', async () => {
    const wa = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'whatsapp');
    const res = await h.req('post', `${base(w.alpha.p1)}/${wa.id}/test-send`, {
      token: w.alpha.pm.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(2) },
    });
    expect([res.status, res.body.error.code]).toEqual([422, 'WHATSAPP_CONSENT_REQUIRED']);
    const inApp = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'in_app');
    const r2 = await h.req('post', `${base(w.alpha.p1)}/${inApp.id}/test-send`, {
      token: w.alpha.pm.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(3) },
    });
    expect([r2.status, r2.body.error.code]).toEqual([409, 'INVALID_STATE']);
    expect(h.built.messaging!.whatsapp.sent).toHaveLength(0);
  });

  it('COM-01: a channel that cannot send is 503 CHANNEL_UNAVAILABLE and the key stays free', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'email');
    h.built.messaging!.email.failNext('transient');
    const res = await h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
      token: w.alpha.admin.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(4) },
    });
    expect([res.status, res.body.error.code]).toEqual([503, 'CHANNEL_UNAVAILABLE']);
    const retry = await h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
      token: w.alpha.admin.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(4) },
    });
    expect(retry.status).toBe(200);
  });

  it('OQ-338 / @isolation BR-ACC-01: an accountant is 403; another tenant is 404 and nothing is sent', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'email');
    const total = h.built.messaging!.email.sent.length;
    const acc = await h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
      token: w.alpha.accountant.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(5) },
    });
    expect(acc.status).toBe(403);
    const beta = await h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
      token: w.beta.admin.accessToken,
      body: {},
      headers: { 'Idempotency-Key': KEY(6) },
    });
    expect(beta.status).toBe(404);
    expect(h.built.messaging!.email.sent.length).toBe(total);
  });
});

describe('COM-15 / OQ-334 /platform/messaging/whatsapp-templates (ADM-05)', () => {
  it('COM-15: the platform admin lists the mappings with their approval status; a tenant admin gets 404', async () => {
    const res = await h.get('/platform/messaging/whatsapp-templates', w.platformToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const confirmed = (res.body.items as Array<{ templateKey: string; approvalStatus: string }>).find(
      (m) => m.templateKey === 'booking.confirmed',
    );
    expect(confirmed?.approvalStatus).toBe('approved');
    const no = await h.get('/platform/messaging/whatsapp-templates', w.alpha.admin.accessToken);
    expect(no.status).toBe(404);
  });

  it('COM-15: sync copies the fake provider statuses, audited per change; the property then sees the mapping unusable', async () => {
    const listed = (await h.get('/platform/messaging/whatsapp-templates', w.platformToken)).body.items as Array<{
      templateKey: string;
      providerTemplateName: string;
      language: string;
      approvalStatus: string;
    }>;
    h.built.messaging!.whatsappDirectory.set(
      listed.map((m) => ({
        name: m.providerTemplateName,
        language: m.language,
        status: (m.templateKey === 'booking.approved' ? 'paused' : m.approvalStatus) as 'paused',
      })),
    );
    const res = await h.post('/platform/messaging/whatsapp-templates/sync', w.platformToken, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.changed).toBe(1);
    const rows = await auditRows(h, `action = 'communications.whatsapp-template.status-synced'`);
    expect(rows.map((r) => [r.tenant_id, r.actor_kind])).toEqual([[null, 'platform_admin']]);
    const wa = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.approved', 'whatsapp');
    expect(wa.whatsapp).toMatchObject({ approvalStatus: 'paused', usable: false });
    const no = await h.post('/platform/messaging/whatsapp-templates/sync', w.alpha.admin.accessToken, {});
    expect(no.status).toBe(404);
  });

  it('COM-15: the provider unavailable is 503 CHANNEL_UNAVAILABLE', async () => {
    h.built.messaging!.whatsappDirectory.unavailable(true);
    try {
      const res = await h.post('/platform/messaging/whatsapp-templates/sync', w.platformToken, {});
      expect([res.status, res.body.error.code]).toEqual([503, 'CHANNEL_UNAVAILABLE']);
    } finally {
      h.built.messaging!.whatsappDirectory.unavailable(false);
    }
  });
});

describe('ORG-04 the communications module', () => {
  it('ORG-04: with the module disabled the template endpoints are 403 MODULE_DISABLED', async () => {
    const mods = await h.get(`/properties/${w.alpha.p2}/modules`, w.alpha.admin.accessToken);
    expect(mods.status).toBe(200);
    const off = await h.patch(`/properties/${w.alpha.p2}/modules`, w.alpha.admin.accessToken, {
      version: mods.body.version,
      modules: { communications: false },
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const res = await h.get(base(w.alpha.p2), w.alpha.pm2.accessToken);
    expect([res.status, res.body.error.code]).toEqual([403, 'MODULE_DISABLED']);
  });
});

describe('I7 slice 1 fix pass (R6, R7, R9, R10, m6) at the API', () => {
  const revisions = async (templateId: string) =>
    (
      await h.db.superPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM communications.notification_template_revision WHERE template_id = $1`,
        [templateId],
      )
    ).rows[0]?.n;

  it('OQ-349: creating and editing an override each append one revision; a preview appends none', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'receivables.receipt.cancelled', 'email');
    const created = await h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.pm.accessToken, {
      version: def.version,
      body: 'Revision one {{receipt.number}}',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = created.body.id as string;
    expect(await revisions(id)).toBe(1);
    const first = await h.db.superPool.query(
      `SELECT body, change, template_version FROM communications.notification_template_revision WHERE template_id = $1`,
      [id],
    );
    await h.post(`${base(w.alpha.p1)}/${id}/preview`, w.alpha.pm.accessToken, {});
    expect(await revisions(id)).toBe(1);
    const edited = await h.put(`${base(w.alpha.p1)}/${id}`, w.alpha.pm.accessToken, {
      version: 1,
      body: 'Revision two',
    });
    expect(edited.status).toBe(200);
    expect(await revisions(id)).toBe(2);
    const again = await h.db.superPool.query(
      `SELECT body, change, template_version FROM communications.notification_template_revision
        WHERE template_id = $1 AND template_version = 1`,
      [id],
    );
    expect(again.rows).toEqual(first.rows);
    expect(first.rows[0]).toMatchObject({ change: 'created', template_version: 1 });
  });

  it('OQ-348: resetting an override whose platform default is gone is 409 TEMPLATE_DEFAULT_MISSING and keeps the override', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'receivables.receipt.duplicate', 'in_app');
    const created = await h.put(`${base(w.alpha.p1)}/${def.id}`, w.alpha.pm.accessToken, {
      version: def.version,
      body: 'Copy {{receipt.number}}',
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = created.body.id as string;
    // Test-only: the superuser hides the platform default for this key, then restores it.
    await h.db.superPool.query(
      `UPDATE communications.notification_template SET deleted_at = now() WHERE id = $1 AND tenant_id IS NULL`,
      [def.id],
    );
    try {
      const res = await h.post(`${base(w.alpha.p1)}/${id}/reset`, w.alpha.pm.accessToken, { version: 1 });
      expect([res.status, res.body.error.code]).toEqual([409, 'TEMPLATE_DEFAULT_MISSING']);
      const kept = await h.db.superPool.query(
        `SELECT deleted_at, version FROM communications.notification_template WHERE id = $1`,
        [id],
      );
      expect(kept.rows[0]).toEqual({ deleted_at: null, version: 1 });
    } finally {
      await h.db.superPool.query(`UPDATE communications.notification_template SET deleted_at = NULL WHERE id = $1`, [
        def.id,
      ]);
    }
  });

  it('OQ-352: two concurrent test sends with the same key make exactly one provider send; the other is 409 IDEMPOTENCY_IN_PROGRESS or the replay', async () => {
    const def = await find(w.alpha.pm.accessToken, w.alpha.p1, 'booking.cancelled', 'email');
    const before = h.built.messaging!.email.sent.length;
    const send = () =>
      h.req('post', `${base(w.alpha.p1)}/${def.id}/test-send`, {
        token: w.alpha.pm.accessToken,
        body: {},
        headers: { 'Idempotency-Key': KEY(40) },
      });
    const answers = await Promise.all([send(), send()]);
    expect(h.built.messaging!.email.sent.length).toBe(before + 1);
    const statuses = answers.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([200, 409]).toContain(statuses[1]);
    for (const r of answers.filter((x) => x.status === 409)) expect(r.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
  });

  it('OQ-351: the template endpoints answer the notification_template permissions (a consumer is 403 on the list; staff read)', async () => {
    expect((await h.get(base(w.alpha.p1), w.alpha.consumer.accessToken)).status).toBe(403);
    for (const p of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor])
      expect((await h.get(base(w.alpha.p1), p.accessToken, { limit: '1' })).status, p.role).toBe(200);
  });

  it('m6 / API-08: the template list pages by limit and cursor without repeats; a bad cursor is 400', async () => {
    const all = await list(w.alpha.pm.accessToken, w.alpha.p1);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const q: Record<string, string> = { limit: '7' };
      if (cursor) q.cursor = cursor;
      const res = await h.get(base(w.alpha.p1), w.alpha.pm.accessToken, q);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.items.length).toBeLessThanOrEqual(7);
      seen.push(...(res.body.items as Item[]).map((i) => i.id));
      cursor = res.body.pageInfo.nextCursor;
      expect(res.body.pageInfo.hasNextPage).toBe(cursor !== null);
    } while (cursor);
    expect(seen).toEqual(all.map((i) => i.id));
    const bad = await h.get(base(w.alpha.p1), w.alpha.pm.accessToken, { cursor: 'not|a|template' });
    expect([bad.status, bad.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('m6 / API-08: the platform mapping list pages by limit and cursor, answers pageInfo and honours fields', async () => {
    const first = await h.get('/platform/messaging/whatsapp-templates', w.platformToken, {
      limit: '10',
      fields: 'id,approvalStatus',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.items).toHaveLength(10);
    expect(Object.keys(first.body.items[0]).sort()).toEqual(['approvalStatus', 'id']);
    expect(first.body.pageInfo.hasNextPage).toBe(true);
    const next = await h.get('/platform/messaging/whatsapp-templates', w.platformToken, {
      limit: '10',
      cursor: first.body.pageInfo.nextCursor,
    });
    expect(next.status).toBe(200);
    const ids = new Set((first.body.items as Array<{ id: string }>).map((m) => m.id));
    expect((next.body.items as Array<{ id: string }>).some((m) => ids.has(m.id))).toBe(false);
  });
});
