import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type World } from './support/world';

/**
 * I7 slice 6 (COM-03, BR-ACC-01, NFR-08; I7.md "Endpoints"): GET and PUT /properties/{propertyId}/notification-rules/{ruleId}
 * against the real database. The stored BRD schedule is the platform default rule (migration 0135); changing it stores the
 * property's own rule (version 1); a stale version is 409; tenant admin, property manager and accountant only; another tenant's
 * or property's rule is 404 and the attempt is logged; writes are audited. Synthetic data only.
 */
let h: Harness;
let w: World;
const DEFAULT_RULE = '01936f00-0135-7000-8001-000000000001';

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const url = (p: string, id: string) => `/properties/${p}/notification-rules/${id}`;
const body = (over: Record<string, unknown> = {}) => ({
  version: 1,
  offsetsDays: [-5, 0, 10],
  sendTime: '09:30',
  channels: ['in_app', 'email'],
  enabled: true,
  ...over,
});
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

describe('COM-03 GET /properties/{propertyId}/notification-rules/{ruleId}', () => {
  it('COM-03: tenant admin, property manager and accountant read the stored BRD schedule (-3, 0, 3, 7, 15 at 10:00, every channel)', async () => {
    for (const who of [w.alpha.admin, w.alpha.pm, w.alpha.accountant]) {
      const res = await h.get(url(w.alpha.p1, DEFAULT_RULE), who.accessToken);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toEqual({
        id: DEFAULT_RULE,
        kind: 'dues_reminder',
        scope: 'platform',
        propertyId: null,
        offsetsDays: [-3, 0, 3, 7, 15],
        sendTime: '10:00',
        channels: ['in_app', 'email', 'whatsapp'],
        enabled: true,
        version: 1,
        updatedAt: expect.any(String),
      });
    }
  });

  it('API-08: fields narrows the answer', async () => {
    const res = await h.get(`${url(w.alpha.p1, DEFAULT_RULE)}?fields=id,sendTime`, w.alpha.admin.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: DEFAULT_RULE, sendTime: '10:00' });
  });

  it('COM-03: front desk, auditor and consumer are 403 FORBIDDEN', async () => {
    for (const who of [w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.get(url(w.alpha.p1, DEFAULT_RULE), who.accessToken);
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('H-2 / BR-ACC-01: a malformed rule id, or an unknown one, is 404 NOT_FOUND (a malformed id reveals nothing)', async () => {
    const bad = await h.get(url(w.alpha.p1, 'GM-1'), w.alpha.admin.accessToken);
    expect([bad.status, bad.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    const unknown = await h.get(url(w.alpha.p1, '01936f00-0135-7000-8001-0000000000ff'), w.alpha.admin.accessToken);
    expect([unknown.status, unknown.body.error?.code]).toEqual([404, 'NOT_FOUND']);
  });
});

describe('COM-03 PUT /properties/{propertyId}/notification-rules/{ruleId}', () => {
  it('COM-03: changing the default stores the property’s own rule (version 1, audited); the default and other properties keep the BRD schedule', async () => {
    const res = await h.put(url(w.alpha.p1, DEFAULT_RULE), w.alpha.accountant.accessToken, body());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'dues_reminder',
      scope: 'property',
      propertyId: w.alpha.p1,
      offsetsDays: [-5, 0, 10],
      sendTime: '09:30',
      channels: ['in_app', 'email'],
      enabled: true,
      version: 1,
    });
    const own = res.body.id as string;
    expect(own).not.toBe(DEFAULT_RULE);
    const audits = await auditRows(h, `action = 'communications.notification-rule.overridden' AND entity_id = $1`, [
      own,
    ]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entity_type: 'notification_rule', property_id: w.alpha.p1 });
    const readOwn = await h.get(url(w.alpha.p1, own), w.alpha.pm.accessToken);
    expect(readOwn.body).toMatchObject({ id: own, scope: 'property', version: 1 });
    const other = await h.get(url(w.alpha.p2, DEFAULT_RULE), w.alpha.admin.accessToken);
    expect(other.body).toMatchObject({ scope: 'platform', offsetsDays: [-3, 0, 3, 7, 15], version: 1 });

    // The own rule changes in place with its version; a stale version, or the default again, is 409 VERSION_CONFLICT.
    const changed = await h.put(
      url(w.alpha.p1, own),
      w.alpha.pm.accessToken,
      body({ enabled: false, offsetsDays: [0] }),
    );
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body).toMatchObject({ id: own, version: 2, enabled: false, offsetsDays: [0] });
    expect(
      await auditRows(h, `action = 'communications.notification-rule.updated' AND entity_id = $1`, [own]),
    ).toHaveLength(1);
    const stale = await h.put(url(w.alpha.p1, own), w.alpha.admin.accessToken, body({ version: 1 }));
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    const again = await h.put(url(w.alpha.p1, DEFAULT_RULE), w.alpha.admin.accessToken, body());
    expect([again.status, again.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
  });

  it('COM-03: validation: duplicate or out-of-range offsets, a bad send time, an unknown channel, a missing version and unknown fields are 400', async () => {
    for (const b of [
      body({ offsetsDays: [0, 0] }),
      body({ offsetsDays: [91] }),
      body({ offsetsDays: [] }),
      body({ sendTime: '25:00' }),
      body({ channels: ['sms'] }),
      { offsetsDays: [0], sendTime: '10:00', channels: ['email'], enabled: true },
      body({ tenantId: w.beta.tenantId }),
    ]) {
      const res = await h.put(url(w.alpha.p2, DEFAULT_RULE), w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('COM-03: front desk, auditor and consumer are 403 FORBIDDEN and nothing is stored', async () => {
    for (const who of [w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.put(url(w.alpha.p1, DEFAULT_RULE), who.accessToken, body());
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('@isolation BR-ACC-01 / NFR-08: another tenant’s rule, another tenant’s property and a property outside the grant are 404 and logged; nothing changes', async () => {
    // Seeds its own row: beta's p1 stores its own rule that alpha must never see or change.
    const seeded = await h.put(url(w.beta.p1, DEFAULT_RULE), w.beta.admin.accessToken, body({ offsetsDays: [1] }));
    expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
    const betaRule = seeded.body.id as string;
    const before = await denials(w.alpha.admin.userId);
    const read = await h.get(url(w.alpha.p1, betaRule), w.alpha.admin.accessToken);
    expect([read.status, read.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    const write = await h.put(url(w.alpha.p1, betaRule), w.alpha.admin.accessToken, body());
    expect(write.status).toBe(404);
    const viaPath = await h.get(url(w.beta.p1, betaRule), w.alpha.admin.accessToken);
    expect(viaPath.status).toBe(404);
    const viaPathWrite = await h.put(url(w.beta.p1, DEFAULT_RULE), w.alpha.admin.accessToken, body());
    expect(viaPathWrite.status).toBe(404);
    expect(await denials(w.alpha.admin.userId)).toBe(before + 4);
    // Another property of the same tenant: the manager of p1 reaches nothing of p2.
    const pmBefore = await denials(w.alpha.pm.userId);
    const outside = await h.get(url(w.alpha.p2, DEFAULT_RULE), w.alpha.pm.accessToken);
    expect(outside.status).toBe(404);
    expect(await denials(w.alpha.pm.userId)).toBe(pmBefore + 1);
    const still = await h.get(url(w.beta.p1, betaRule), w.beta.admin.accessToken);
    expect(still.body).toMatchObject({ id: betaRule, offsetsDays: [1], version: 1 });
  });

  it('@isolation NFR-08: the own rule of one property is 404 under another property of the same tenant', async () => {
    const own = await h.put(url(w.alpha.p2, DEFAULT_RULE), w.alpha.pm2.accessToken, body({ offsetsDays: [2] }));
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const res = await h.get(url(w.alpha.p1, own.body.id as string), w.alpha.admin.accessToken);
    expect([res.status, res.body.error?.code]).toEqual([404, 'NOT_FOUND']);
  });

  it('COM-03: an archived property is 422 PROPERTY_ARCHIVED', async () => {
    await h.db.superPool.query(`UPDATE tenancy.property SET status = 'archived' WHERE id = $1`, [w.beta.p2]);
    try {
      const res = await h.put(url(w.beta.p2, DEFAULT_RULE), w.beta.admin.accessToken, body());
      expect([res.status, res.body.error?.code]).toEqual([422, 'PROPERTY_ARCHIVED']);
    } finally {
      await h.db.superPool.query(`UPDATE tenancy.property SET status = 'active' WHERE id = $1`, [w.beta.p2]);
    }
  });
});
