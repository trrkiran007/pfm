import { seedPlatformTemplates } from '@propsquare/infrastructure-communications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type World } from './support/world';

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, NFR-10, OQ-324, OQ-329, OQ-330, OQ-336, OQ-355, BR-ACC-01, NFR-08): the preference,
 * communication-settings and usage endpoints against the real database. Every endpoint has a happy path, validation, permission
 * and tenant-isolation test (each isolation test seeds its own rows); writes are audited; a stale version is 409.
 */
let h: Harness;
let w: World;
let memberId: string;

type Entry = { type: string; category: string; channel: string; enabled: boolean; locked: boolean };
type Prefs = {
  recipient: { kind: string; propertyId: string | null };
  entries: Entry[];
  whatsappConsent: { granted: boolean; at: string | null };
  version: number;
  updatedAt: string | null;
};

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  await seedPlatformTemplates(h.db.appPool, { ids: h.ids, clock: h.clock });
  // The consumer of alpha becomes a resident of p1 (a member linked to the user), as the join flow would leave it.
  const res = await h.post(`/properties/${w.alpha.p1}/members`, w.alpha.admin.accessToken, {
    name: 'Synthetic Resident',
    mobile: '+919000000201',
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

const PREFS = '/me/notification-preferences';
const getPrefs = async (token: string) => {
  const res = await h.get(PREFS, token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as Prefs;
};
const entry = (p: Prefs, type: string, channel: string) =>
  p.entries.find((e) => e.type === type && e.channel === channel);
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

describe('COM-06 / OQ-330 GET and PUT /me/notification-preferences', () => {
  it('COM-06: a resident reads the member matrix with the defaults (email and in-app on, WhatsApp off; financial in-app locked)', async () => {
    const p = await getPrefs(w.alpha.consumer.accessToken);
    expect(p.recipient).toEqual({ kind: 'member', propertyId: w.alpha.p1 });
    expect(p.version).toBe(0);
    expect(entry(p, 'announcement', 'email')).toEqual({
      type: 'announcement',
      category: 'announcement',
      channel: 'email',
      enabled: true,
      locked: false,
    });
    expect(entry(p, 'booking_confirmed', 'whatsapp')?.enabled).toBe(false);
    expect(entry(p, 'invoice_posted', 'in_app')).toMatchObject({ enabled: true, locked: true, category: 'financial' });
    expect(p.entries.some((e) => e.category === 'staff')).toBe(false);
    expect(p.whatsappConsent).toEqual({ granted: false, at: null });
  });

  it('COM-06: staff read their own user matrix (staff types included)', async () => {
    const p = await getPrefs(w.alpha.pm.accessToken);
    expect(p.recipient).toEqual({ kind: 'user', propertyId: null });
    expect(entry(p, 'approval_needed', 'email')?.enabled).toBe(true);
  });

  it('COM-06: a change is stored at version 1 and audited; a stale version is 409 VERSION_CONFLICT', async () => {
    const res = await h.put(PREFS, w.alpha.consumer.accessToken, {
      version: 0,
      changes: [{ type: 'announcement', channel: 'email', enabled: false }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.version).toBe(1);
    expect(entry(res.body as Prefs, 'announcement', 'email')?.enabled).toBe(false);
    const audits = await auditRows(h, `action = 'communications.preferences.updated' AND entity_id = $1`, [memberId]);
    expect(audits).toHaveLength(1);
    const stale = await h.put(PREFS, w.alpha.consumer.accessToken, {
      version: 0,
      changes: [{ type: 'announcement', channel: 'email', enabled: true }],
    });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('COM-06 / OQ-324: in-app off for invoice_posted is 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED', async () => {
    const p = await getPrefs(w.alpha.consumer.accessToken);
    const res = await h.put(PREFS, w.alpha.consumer.accessToken, {
      version: p.version,
      changes: [{ type: 'invoice_posted', channel: 'in_app', enabled: false }],
    });
    expect([res.status, res.body.error.code]).toEqual([422, 'FINANCIAL_NOTICE_CHANNEL_REQUIRED']);
  });

  it('OQ-330 / NFR-10: WhatsApp on needs a grant in the same request; the grant is recorded (who, when, source) and a revoke turns it off', async () => {
    const p = await getPrefs(w.alpha.consumer.accessToken);
    const on = [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }];
    const refused = await h.put(PREFS, w.alpha.consumer.accessToken, { version: p.version, changes: on });
    expect([refused.status, refused.body.error.code]).toEqual([422, 'WHATSAPP_CONSENT_REQUIRED']);
    const granted = await h.put(PREFS, w.alpha.consumer.accessToken, {
      version: p.version,
      changes: on,
      whatsappConsent: 'grant',
    });
    expect(granted.status, JSON.stringify(granted.body)).toBe(200);
    expect(granted.body.whatsappConsent.granted).toBe(true);
    const rows = await h.db.superPool.query(
      `SELECT tenant_id, property_id, recipient_kind, action, source FROM communications.channel_consent WHERE recipient_id = $1`,
      [memberId],
    );
    expect(rows.rows).toEqual([
      {
        tenant_id: w.alpha.tenantId,
        property_id: w.alpha.p1,
        recipient_kind: 'member',
        action: 'granted',
        source: 'me_preferences',
      },
    ]);
    const revoked = await h.put(PREFS, w.alpha.consumer.accessToken, {
      version: granted.body.version,
      changes: [],
      whatsappConsent: 'revoke',
    });
    expect(revoked.status).toBe(200);
    expect((revoked.body as Prefs).entries.filter((e) => e.channel === 'whatsapp').every((e) => !e.enabled)).toBe(true);
    expect(revoked.body.whatsappConsent).toEqual({ granted: false, at: null });
  });

  it('COM-06: validation: an unknown type, a channel outside MVP, a missing version, an empty request and unknown fields are 400', async () => {
    for (const body of [
      { version: 0, changes: [{ type: 'not_a_type', channel: 'email', enabled: true }] },
      { version: 0, changes: [{ type: 'announcement', channel: 'sms', enabled: true }] },
      { changes: [{ type: 'announcement', channel: 'email', enabled: true }] },
      { version: 0, changes: [] },
      { version: 0, changes: [], whatsappConsent: 'maybe' },
      { version: 0, changes: [], whatsappConsent: 'grant', quietHours: { start: '22:00' } },
    ]) {
      const res = await h.put(PREFS, w.alpha.pm.accessToken, body);
      expect([res.status, res.body.error?.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('BR-ACC-01: unauthenticated is 401', async () => {
    expect((await h.get(PREFS, '')).status).toBe(401);
  });

  it('@isolation NFR-08: preferences of one tenant are never read or changed from another (each tenant answers its own)', async () => {
    // Seeds its own rows: beta's pm stores a change; alpha's pm stays at the defaults.
    const b = await h.put(PREFS, w.beta.pm.accessToken, {
      version: 0,
      changes: [{ type: 'announcement', channel: 'email', enabled: false }],
    });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const a = await getPrefs(w.alpha.pm.accessToken);
    expect(entry(a, 'announcement', 'email')?.enabled).toBe(true);
    const rows = await h.db.superPool.query(
      `SELECT DISTINCT tenant_id FROM communications.notification_preference WHERE recipient_id = $1`,
      [w.beta.pm.userId],
    );
    expect(rows.rows).toEqual([{ tenant_id: w.beta.tenantId }]);
  });
});

describe('OQ-330 / OQ-355 the WhatsApp test send uses the recorded consent (the port rebound from NoRecordedConsent)', () => {
  it('OQ-330: after the caller grants consent, a WhatsApp test send of an approved mapping reaches the fake channel', async () => {
    const who = w.alpha.pm2;
    await h.db.superPool.query(`UPDATE identity."user" SET mobile = $1, mobile_verified_at = now() WHERE id = $2`, [
      '+919000000202',
      who.userId,
    ]);
    const list = await h.get(`/properties/${w.alpha.p2}/notification-templates`, who.accessToken, {
      templateKey: 'booking.confirmed',
      channel: 'whatsapp',
    });
    const wa = (list.body.items as Array<{ id: string }>)[0];
    if (!wa) throw new Error('booking.confirmed whatsapp missing');
    const send = (key: string) =>
      h.req('post', `/properties/${w.alpha.p2}/notification-templates/${wa.id}/test-send`, {
        token: who.accessToken,
        body: {},
        headers: { 'Idempotency-Key': key },
      });
    const before = await send('i7s2-consent-0001');
    expect([before.status, before.body.error?.code]).toEqual([422, 'WHATSAPP_CONSENT_REQUIRED']);
    const sent = h.built.messaging!.whatsapp.sent.length;
    const grant = await h.put(PREFS, who.accessToken, { version: 0, changes: [], whatsappConsent: 'grant' });
    expect(grant.status, JSON.stringify(grant.body)).toBe(200);
    const after = await send('i7s2-consent-0002');
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(h.built.messaging!.whatsapp.sent).toHaveLength(sent + 1);
  });
});

describe('COM-08 GET and PUT /properties/{propertyId}/communication-settings', () => {
  const url = (p: string) => `/properties/${p}/communication-settings`;

  it('COM-08: the default is in-app and email (version 0); the plan channels are listed', async () => {
    const res = await h.get(url(w.alpha.p2), w.alpha.pm2.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      propertyId: w.alpha.p2,
      enabledChannels: ['in_app', 'email'],
      planChannels: expect.arrayContaining(['in_app', 'email', 'whatsapp']),
      version: 0,
      updatedAt: null,
    });
  });

  it('COM-08: the tenant admin enables WhatsApp (version 1, audited); a stale version is 409 VERSION_CONFLICT', async () => {
    const res = await h.put(url(w.alpha.p1), w.alpha.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email', 'whatsapp'],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ enabledChannels: ['in_app', 'email', 'whatsapp'], version: 1 });
    const audits = await auditRows(h, `action = 'communications.channel-settings.updated' AND property_id = $1`, [
      w.alpha.p1,
    ]);
    expect(audits).toHaveLength(1);
    const pm = await h.put(url(w.alpha.p1), w.alpha.pm.accessToken, {
      version: 1,
      enabledChannels: ['in_app', 'email'],
    });
    expect(pm.status, JSON.stringify(pm.body)).toBe(200);
    const stale = await h.put(url(w.alpha.p1), w.alpha.admin.accessToken, { version: 1, enabledChannels: ['in_app'] });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('COM-08: in-app off is 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED; a channel the plan lacks is 422 CHANNEL_NOT_IN_PLAN', async () => {
    const r = await h.put(url(w.alpha.p2), w.alpha.admin.accessToken, { version: 0, enabledChannels: ['email'] });
    expect([r.status, r.body.error.code]).toEqual([422, 'FINANCIAL_NOTICE_CHANNEL_REQUIRED']);
    await h.db.superPool.query(
      `UPDATE tenancy.plan SET enabled_channels = ARRAY['in_app', 'email'] WHERE id = (SELECT plan_id FROM tenancy.tenant WHERE id = $1)`,
      [w.beta.tenantId],
    );
    try {
      const n = await h.put(url(w.beta.p2), w.beta.admin.accessToken, {
        version: 0,
        enabledChannels: ['in_app', 'whatsapp'],
      });
      expect([n.status, n.body.error.code]).toEqual([422, 'CHANNEL_NOT_IN_PLAN']);
    } finally {
      await h.db.superPool.query(
        `UPDATE tenancy.plan SET enabled_channels = ARRAY['in_app', 'email', 'whatsapp'] WHERE id = (SELECT plan_id FROM tenancy.tenant WHERE id = $1)`,
        [w.beta.tenantId],
      );
    }
  });

  it('COM-08: validation: an unknown channel, quiet-hours fields (slice 8) and a missing version are 400', async () => {
    for (const body of [
      { version: 0, enabledChannels: ['in_app', 'fax'] },
      { version: 0, enabledChannels: ['in_app'], quietHours: { start: '22:00', end: '07:00' } },
      { enabledChannels: ['in_app'] },
      { version: 0, enabledChannels: [] },
    ]) {
      const res = await h.put(url(w.alpha.p2), w.alpha.admin.accessToken, body);
      expect([res.status, res.body.error?.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('COM-08: accountant, front desk, auditor and consumer are 403 FORBIDDEN', async () => {
    for (const who of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.get(url(w.alpha.p1), who.accessToken);
      expect([res.status, res.body.error.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('@isolation BR-ACC-01 / NFR-08: another tenant’s property or a property outside the grant is 404 and the attempt is logged', async () => {
    // Seeds its own row: beta's p1 stores a setting that alpha must never see or change.
    const seeded = await h.put(url(w.beta.p1), w.beta.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email', 'whatsapp'],
    });
    expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
    const before = await denials(w.alpha.admin.userId);
    const read = await h.get(url(w.beta.p1), w.alpha.admin.accessToken);
    expect(read.status).toBe(404);
    const write = await h.put(url(w.beta.p1), w.alpha.admin.accessToken, { version: 1, enabledChannels: ['in_app'] });
    expect(write.status).toBe(404);
    expect(await denials(w.alpha.admin.userId)).toBe(before + 2);
    const other = await h.get(url(w.alpha.p2), w.alpha.pm.accessToken);
    expect(other.status).toBe(404);
    const still = await h.get(url(w.beta.p1), w.beta.admin.accessToken);
    expect(still.body).toMatchObject({ enabledChannels: ['in_app', 'email', 'whatsapp'], version: 1 });
  });
});

describe('BR-COM-06 / OQ-336 GET /tenant/notification-usage', () => {
  const URL = '/tenant/notification-usage';

  it('BR-COM-06: the tenant admin reads the month, the plan limit, the counts per channel and the alert', async () => {
    const res = await h.get(URL, w.alpha.admin.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const plan = await h.db.superPool.query(
      `SELECT (p.limits ->> 'monthlyNotifications')::int AS l FROM tenancy.tenant t JOIN tenancy.plan p ON p.id = t.plan_id WHERE t.id = $1`,
      [w.alpha.tenantId],
    );
    expect(res.body).toMatchObject({
      usageMonth: expect.stringMatching(/^\d{4}-\d{2}$/),
      timeZone: 'Asia/Kolkata',
      limit: plan.rows[0]?.l ?? null,
      quotaExhausted: false,
      alertedAt: null,
    });
    const past = await h.get(URL, w.alpha.admin.accessToken, { usageMonth: '2026-01' });
    expect(past.body).toMatchObject({ usageMonth: '2026-01', total: 0, byChannel: [] });
  });

  it('BR-COM-06: a malformed month is 400 VALIDATION_FAILED', async () => {
    const res = await h.get(URL, w.alpha.admin.accessToken, { usageMonth: '2026-13' });
    expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('BR-COM-06: property manager, accountant, auditor and consumer are 403 FORBIDDEN', async () => {
    for (const who of [w.alpha.pm, w.alpha.accountant, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.get(URL, who.accessToken);
      expect([res.status, res.body.error.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('@isolation NFR-08: each tenant admin reads only its own tenant’s counts', async () => {
    // Seeds its own rows: beta counts 7 emails in January 2026; alpha's January stays empty.
    await h.db.superPool.query(
      `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count) VALUES ($1, $2, '2026-01', 'email', 7)`,
      [h.ids.next(), w.beta.tenantId],
    );
    const beta = await h.get(URL, w.beta.admin.accessToken, { usageMonth: '2026-01' });
    expect(beta.body).toMatchObject({ total: 7, byChannel: [{ channel: 'email', count: 7 }] });
    const alpha = await h.get(URL, w.alpha.admin.accessToken, { usageMonth: '2026-01' });
    expect(alpha.body).toMatchObject({ total: 0, byChannel: [] });
  });
});

describe('OQ-329 PATCH /me/profile keeps accepting notificationPrefs and tells Communications', () => {
  it('OQ-329: a changed email flag writes residency.member.notification-prefs-changed.v1 in the same transaction', async () => {
    const profile = await h.get('/me/profile', w.alpha.consumer.accessToken);
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    const res = await h.patch('/me/profile', w.alpha.consumer.accessToken, {
      version: profile.body.version,
      notificationPrefs: { ...profile.body.notificationPrefs, email: !profile.body.notificationPrefs.email },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const events = await h.db.superPool.query(
      `SELECT payload FROM residency.outbox_event WHERE aggregate_id = $1 AND type = 'residency.member.notification-prefs-changed.v1'`,
      [memberId],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]?.payload).toMatchObject({
      memberVersion: res.body.version,
      notificationPrefs: { email: !profile.body.notificationPrefs.email },
      previousNotificationPrefs: { email: profile.body.notificationPrefs.email },
    });
  });

  it('OQ-329: member.created.v1 now carries the I2 flags', async () => {
    const events = await h.db.superPool.query(
      `SELECT payload FROM residency.outbox_event WHERE aggregate_id = $1 AND type = 'residency.member.created.v1'`,
      [memberId],
    );
    expect(events.rows[0]?.payload).toMatchObject({
      notificationPrefs: { email: expect.any(Boolean), sms: expect.any(Boolean), push: expect.any(Boolean) },
    });
  });
});

// ---------------------------------------------------------------- I7 slice 2 fix pass (owner rulings R14 to R17) ----------------

describe('R14 fix pass: preferences, consent, channel settings and property settings', () => {
  it('R14 m3: a consumer without a member in the active property is 422 ACTIVE_PROPERTY_REQUIRED on GET and PUT', async () => {
    const g = await h.get(PREFS, w.beta.consumer.accessToken);
    expect([g.status, g.body.error?.code]).toEqual([422, 'ACTIVE_PROPERTY_REQUIRED']);
    const p = await h.put(PREFS, w.beta.consumer.accessToken, {
      version: 0,
      changes: [{ type: 'announcement', channel: 'email', enabled: false }],
    });
    expect([p.status, p.body.error?.code]).toEqual([422, 'ACTIVE_PROPERTY_REQUIRED']);
    const rows = await h.db.superPool.query(
      `SELECT 1 FROM communications.notification_preference WHERE recipient_id = $1`,
      [w.beta.consumer.userId],
    );
    expect(rows.rows).toEqual([]);
  });

  it('R14 m6: the consent source is not client-writable (an unknown source field is 400 and nothing is recorded)', async () => {
    const before = await h.db.superPool.query(`SELECT count(*)::int AS n FROM communications.channel_consent`);
    const res = await h.put(PREFS, w.alpha.frontDesk2.accessToken, {
      version: 0,
      changes: [],
      whatsappConsent: 'grant',
      source: 'seed',
    });
    expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    const after = await h.db.superPool.query(`SELECT count(*)::int AS n FROM communications.channel_consent`);
    expect(after.rows).toEqual(before.rows);
  });

  it('@concurrency COM-06 / R14: two first PUT /me/notification-preferences at version 0 answer one 200 and one 409 VERSION_CONFLICT', async () => {
    const put = (enabled: boolean) =>
      h.put(PREFS, w.alpha.frontDesk.accessToken, {
        version: 0,
        changes: [{ type: 'announcement', channel: 'email', enabled }],
      });
    const results = await Promise.all([put(false), put(true)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe('VERSION_CONFLICT');
    const rows = await h.db.superPool.query(
      `SELECT DISTINCT version FROM communications.notification_preference WHERE recipient_id = $1`,
      [w.alpha.frontDesk.userId],
    );
    expect(rows.rows).toEqual([{ version: 1 }]);
  });

  it('R14 m4 / OQ-330: a staff user who is also a resident and consents as the member may send a WhatsApp test in that property', async () => {
    const who = w.alpha.pm;
    const res = await h.post(`/properties/${w.alpha.p1}/members`, w.alpha.admin.accessToken, {
      name: 'Synthetic Staff Resident',
      mobile: '+919000000204',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await h.db.superPool.query(`UPDATE residency.member SET user_id = $1, status = 'active' WHERE id = $2`, [
      who.userId,
      res.body.id,
    ]);
    await h.db.superPool.query(`UPDATE identity."user" SET mobile = $1, mobile_verified_at = now() WHERE id = $2`, [
      '+919000000203',
      who.userId,
    ]);
    const list = await h.get(`/properties/${w.alpha.p1}/notification-templates`, who.accessToken, {
      templateKey: 'booking.confirmed',
      channel: 'whatsapp',
    });
    const wa = (list.body.items as Array<{ id: string }>)[0];
    if (!wa) throw new Error('booking.confirmed whatsapp missing');
    const send = (key: string) =>
      h.req('post', `/properties/${w.alpha.p1}/notification-templates/${wa.id}/test-send`, {
        token: who.accessToken,
        body: {},
        headers: { 'Idempotency-Key': key },
      });
    const before = await send('i7s2-fix-m4-0001');
    expect([before.status, before.body.error?.code]).toEqual([422, 'WHATSAPP_CONSENT_REQUIRED']);
    const grant = await h.put(PREFS, who.accessToken, { version: 0, changes: [], whatsappConsent: 'grant' });
    expect(grant.status, JSON.stringify(grant.body)).toBe(200);
    expect(grant.body.recipient).toEqual({ kind: 'member', propertyId: w.alpha.p1 });
    const after = await send('i7s2-fix-m4-0002');
    expect(after.status, JSON.stringify(after.body)).toBe(200);
  });

  it('R14 / OQ-358: after a plan downgrade the stored channel stays stored (dispatch skips it, channel_not_in_plan) and the next save is 422 CHANNEL_NOT_IN_PLAN', async () => {
    const url = `/properties/${w.beta.p2}/communication-settings`;
    const first = await h.put(url, w.beta.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email', 'whatsapp'],
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await h.db.superPool.query(
      `UPDATE tenancy.plan SET enabled_channels = ARRAY['in_app', 'email'] WHERE id = (SELECT plan_id FROM tenancy.tenant WHERE id = $1)`,
      [w.beta.tenantId],
    );
    try {
      const read = await h.get(url, w.beta.admin.accessToken);
      expect(read.body).toMatchObject({
        enabledChannels: ['in_app', 'email', 'whatsapp'],
        planChannels: ['in_app', 'email'],
      });
      const again = await h.put(url, w.beta.admin.accessToken, {
        version: 1,
        enabledChannels: ['in_app', 'email', 'whatsapp'],
      });
      expect([again.status, again.body.error?.code]).toEqual([422, 'CHANNEL_NOT_IN_PLAN']);
      const fixed = await h.put(url, w.beta.admin.accessToken, { version: 1, enabledChannels: ['in_app', 'email'] });
      expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    } finally {
      await h.db.superPool.query(
        `UPDATE tenancy.plan SET enabled_channels = ARRAY['in_app', 'email', 'whatsapp'] WHERE id = (SELECT plan_id FROM tenancy.tenant WHERE id = $1)`,
        [w.beta.tenantId],
      );
    }
  });

  it('R14 m9 / OQ-340: notificationTypes is not client-writable through the property or property settings PATCH', async () => {
    const column = async () =>
      (
        await h.db.superPool.query(`SELECT settings -> 'notificationTypes' AS t FROM tenancy.property WHERE id = $1`, [
          w.alpha.p2,
        ])
      ).rows[0]?.t as string[];
    const before = await column();
    expect(before).toContain('booking_money');
    const prop = await h.get(`/properties/${w.alpha.p2}`, w.alpha.admin.accessToken);
    const patched = await h.patch(`/properties/${w.alpha.p2}`, w.alpha.admin.accessToken, {
      version: prop.body.version,
      notificationTypes: ['announcement'],
    });
    expect(patched.status).toBeLessThan(500);
    const settings = await h.get(`/properties/${w.alpha.p2}/settings`, w.alpha.admin.accessToken);
    const s = await h.patch(`/properties/${w.alpha.p2}/settings`, w.alpha.admin.accessToken, {
      version: settings.body.version,
      settings: { notificationTypes: ['announcement'] },
    });
    expect([s.status, s.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await column()).toEqual(before);
  });
});
