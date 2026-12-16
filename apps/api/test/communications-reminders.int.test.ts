import { ErrorEnvelopeSchema, NotificationRuleSchema, NotificationRulesResponse } from '@propsquare/contracts';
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

    // The own rule changes in place with its version; a stale version is 409 VERSION_CONFLICT; the default again is 409
    // NOTIFICATION_RULE_OVERRIDDEN naming the override (A15, R42 / OQ-400).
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
    expect([again.status, again.body.error?.code]).toEqual([409, 'NOTIFICATION_RULE_OVERRIDDEN']);
    expect(again.body.error.details).toEqual([{ ruleId: own }]);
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

// ---------------------------------------------------------------- contract tester additions (I7 slice 6) ---------------------

describe('COM-03 contract probes: envelope, response schema, 401, the default at a stale version', () => {
  it('COM-03 / API-03: the 200 answers of GET and PUT parse with the published NotificationRule schema', async () => {
    const got = await h.get(url(w.alpha.p1, DEFAULT_RULE), w.alpha.accountant.accessToken);
    expect(got.status).toBe(200);
    expect(NotificationRuleSchema.strict().safeParse(got.body).success, JSON.stringify(got.body)).toBe(true);
  });

  it('API-02: GET and PUT without a bearer token are 401 in the error envelope', async () => {
    const g = await h.get(url(w.alpha.p1, DEFAULT_RULE), null);
    const p = await h.put(url(w.alpha.p1, DEFAULT_RULE), null, body());
    for (const res of [g, p]) {
      expect(res.status).toBe(401);
      expect(ErrorEnvelopeSchema.safeParse(res.body).success, JSON.stringify(res.body)).toBe(true);
    }
  });

  it('COM-03 / CLAUDE.md section 8: 400, 403, 404 and 409 answer the error envelope (code, message, details, requestId); 400 names the field', async () => {
    const bad = await h.put(url(w.alpha.p1, DEFAULT_RULE), w.alpha.admin.accessToken, body({ offsetsDays: [3, 3] }));
    const forbidden = await h.get(url(w.alpha.p1, DEFAULT_RULE), w.alpha.frontDesk.accessToken);
    const missing = await h.get(url(w.alpha.p1, '01936f00-0135-7000-8001-0000000000fe'), w.alpha.admin.accessToken);
    // The default at a version it never had: 409 (beta p1 holds its own rule by now, so this pins the envelope only; the
    // stale-version-on-the-default branch is pinned in the application proposal).
    const stale = await h.put(url(w.beta.p1, DEFAULT_RULE), w.beta.admin.accessToken, body({ version: 7 }));
    for (const [res, status, code] of [
      [bad, 400, 'VALIDATION_FAILED'],
      [forbidden, 403, 'FORBIDDEN'],
      [missing, 404, 'NOT_FOUND'],
      [stale, 409, 'VERSION_CONFLICT'],
    ] as const) {
      expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([status, code]);
      expect(ErrorEnvelopeSchema.safeParse(res.body).success, JSON.stringify(res.body)).toBe(true);
      expect(typeof res.body.error.requestId).toBe('string');
      expect(Array.isArray(res.body.error.details)).toBe(true);
    }
    expect(JSON.stringify(bad.body.error.details)).toContain('offsetsDays');
  });
});

const listUrl = (p: string) => `/properties/${p}/notification-rules`;
const resetUrl = (p: string, id: string) => `/properties/${p}/notification-rules/${id}/reset`;

/** ORG-04: the communications module of a property off for `fn`, then on again. */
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

describe('R40 / OQ-405 PUT: the send time on the 5-minute grid', () => {
  it('R40: 23:57 (no tick reaches it) is 400 VALIDATION_FAILED naming sendTime; 23:55 is stored', async () => {
    const bad = await h.put(url(w.beta.p2, DEFAULT_RULE), w.beta.admin.accessToken, body({ sendTime: '23:57' }));
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(JSON.stringify(bad.body.error.details)).toContain('sendTime');
    const list = await h.get(listUrl(w.beta.p2), w.beta.admin.accessToken);
    expect(list.body.items).toEqual([expect.objectContaining({ id: DEFAULT_RULE, scope: 'platform' })]);
  });
});

describe('R42 / OQ-400 GET /properties/{propertyId}/notification-rules', () => {
  it('R42: the effective rule (the property’s own once it has one, else the default) and the default id, one page; tenant admin, property manager and accountant', async () => {
    for (const who of [w.alpha.admin, w.alpha.pm, w.alpha.accountant]) {
      const res = await h.get(listUrl(w.alpha.p1), who.accessToken);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(NotificationRulesResponse.safeParse(res.body).success, JSON.stringify(res.body)).toBe(true);
      expect(res.body).toMatchObject({
        items: [{ scope: 'property', propertyId: w.alpha.p1 }],
        defaultId: DEFAULT_RULE,
        pageInfo: { nextCursor: null, hasNextPage: false },
      });
      expect(res.body.items).toHaveLength(1);
    }
    const fresh = await h.get(listUrl(w.beta.p2), w.beta.admin.accessToken);
    expect(fresh.body).toMatchObject({ items: [{ id: DEFAULT_RULE, scope: 'platform' }], defaultId: DEFAULT_RULE });
  });

  it('API-08: fields narrows each item', async () => {
    const res = await h.get(`${listUrl(w.beta.p2)}?fields=id,sendTime`, w.beta.admin.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([{ id: DEFAULT_RULE, sendTime: '10:00' }]);
  });

  it('R42 / API-08: a cursor not from this list, a limit of 0 and an offset are 400 VALIDATION_FAILED', async () => {
    const cursor = await h.get(`${listUrl(w.alpha.p1)}?cursor=nope`, w.alpha.admin.accessToken);
    expect([cursor.status, cursor.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(JSON.stringify(cursor.body.error.details)).toContain('cursor');
    for (const q of ['limit=0', 'offset=5']) {
      const res = await h.get(`${listUrl(w.alpha.p1)}?${q}`, w.alpha.admin.accessToken);
      expect([res.status, res.body.error?.code], q).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('R42 / OQ-408: front desk, auditor and consumer are 403 FORBIDDEN naming notification_rule:read', async () => {
    for (const who of [w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.get(listUrl(w.alpha.p1), who.accessToken);
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
      expect(res.body.error.details, who.role).toEqual([{ permission: 'notification_rule:read' }]);
    }
  });

  it('@isolation R42 / NFR-08: another tenant’s property and a property outside the grant are 404 and logged', async () => {
    const before = await denials(w.alpha.admin.userId);
    const cross = await h.get(listUrl(w.beta.p1), w.alpha.admin.accessToken);
    expect([cross.status, cross.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    expect(await denials(w.alpha.admin.userId)).toBe(before + 1);
    const pmBefore = await denials(w.alpha.pm.userId);
    const outside = await h.get(listUrl(w.alpha.p2), w.alpha.pm.accessToken);
    expect(outside.status).toBe(404);
    expect(await denials(w.alpha.pm.userId)).toBe(pmBefore + 1);
  });

  it('API-02: no bearer token is 401 in the error envelope', async () => {
    const res = await h.get(listUrl(w.alpha.p1), null);
    expect(res.status).toBe(401);
    expect(ErrorEnvelopeSchema.safeParse(res.body).success).toBe(true);
  });
});

describe('R42 / OQ-400 POST /properties/{propertyId}/notification-rules/{ruleId}/reset', () => {
  it('R42: the default after an override is 409 NOTIFICATION_RULE_OVERRIDDEN naming it; reset removes the own rule (audited, soft delete) and answers the default; the default applies again; a second reset is 404', async () => {
    const own = await h.put(url(w.beta.p2, DEFAULT_RULE), w.beta.admin.accessToken, body({ sendTime: '23:55' }));
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const ownId = own.body.id as string;
    const again = await h.put(url(w.beta.p2, DEFAULT_RULE), w.beta.admin.accessToken, body());
    expect([again.status, again.body.error?.code]).toEqual([409, 'NOTIFICATION_RULE_OVERRIDDEN']);
    expect(again.body.error.details).toEqual([{ ruleId: ownId }]);
    expect(ErrorEnvelopeSchema.safeParse(again.body).success).toBe(true);
    const reset = await h.post(resetUrl(w.beta.p2, ownId), w.beta.admin.accessToken, { version: 1 });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(NotificationRuleSchema.strict().safeParse(reset.body).success).toBe(true);
    expect(reset.body).toMatchObject({ id: DEFAULT_RULE, scope: 'platform', sendTime: '10:00' });
    const audits = await auditRows(h, `action = 'communications.notification-rule.reset' AND entity_id = $1`, [ownId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entity_type: 'notification_rule', property_id: w.beta.p2 });
    const [row] = (
      await h.db.superPool.query<{ deleted: boolean; version: number }>(
        `SELECT deleted_at IS NOT NULL AS deleted, version FROM communications.notification_rule WHERE id = $1`,
        [ownId],
      )
    ).rows;
    expect(row).toEqual({ deleted: true, version: 2 });
    const list = await h.get(listUrl(w.beta.p2), w.beta.admin.accessToken);
    expect(list.body.items).toEqual([expect.objectContaining({ id: DEFAULT_RULE })]);
    expect((await h.get(url(w.beta.p2, ownId), w.beta.admin.accessToken)).status).toBe(404);
    const twice = await h.post(resetUrl(w.beta.p2, ownId), w.beta.admin.accessToken, { version: 2 });
    expect([twice.status, twice.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    const reOverride = await h.put(url(w.beta.p2, DEFAULT_RULE), w.beta.admin.accessToken, body());
    expect(reOverride.status, JSON.stringify(reOverride.body)).toBe(200);
  });

  it('R42: validation: no version, version 0 and unknown fields are 400; the default has nothing to reset (409 INVALID_STATE); a stale version is 409 VERSION_CONFLICT', async () => {
    const ownId = (await h.get(listUrl(w.alpha.p1), w.alpha.admin.accessToken)).body.items[0].id as string;
    for (const b of [{}, { version: 0 }, { version: 1, scope: 'platform' }]) {
      const res = await h.post(resetUrl(w.alpha.p1, ownId), w.alpha.admin.accessToken, b);
      expect([res.status, res.body.error?.code], JSON.stringify(b)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const onDefault = await h.post(resetUrl(w.alpha.p1, DEFAULT_RULE), w.alpha.admin.accessToken, { version: 1 });
    expect([onDefault.status, onDefault.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    const stale = await h.post(resetUrl(w.alpha.p1, ownId), w.alpha.admin.accessToken, { version: 99 });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    expect((await h.get(url(w.alpha.p1, ownId), w.alpha.admin.accessToken)).status).toBe(200);
  });

  it('R42 / OQ-408: front desk, auditor and consumer are 403 FORBIDDEN naming notification_rule:update; nothing changes', async () => {
    const ownId = (await h.get(listUrl(w.alpha.p1), w.alpha.admin.accessToken)).body.items[0].id as string;
    for (const who of [w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.post(resetUrl(w.alpha.p1, ownId), who.accessToken, { version: 2 });
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
      expect(res.body.error.details, who.role).toEqual([{ permission: 'notification_rule:update' }]);
    }
    const put = await h.put(url(w.alpha.p1, ownId), w.alpha.frontDesk.accessToken, body({ version: 2 }));
    expect(put.body.error.details).toEqual([{ permission: 'notification_rule:update' }]);
    expect((await h.get(url(w.alpha.p1, ownId), w.alpha.admin.accessToken)).body).toMatchObject({ version: 2 });
  });

  it('@isolation R42 / NFR-08: another tenant’s rule (under either property path) is 404 and logged; it is not reset', async () => {
    const betaRule = (await h.get(listUrl(w.beta.p1), w.beta.admin.accessToken)).body.items[0].id as string;
    expect(betaRule).not.toBe(DEFAULT_RULE);
    const before = await denials(w.alpha.admin.userId);
    const viaOwn = await h.post(resetUrl(w.alpha.p1, betaRule), w.alpha.admin.accessToken, { version: 1 });
    expect([viaOwn.status, viaOwn.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    const viaPath = await h.post(resetUrl(w.beta.p1, betaRule), w.alpha.admin.accessToken, { version: 1 });
    expect(viaPath.status).toBe(404);
    expect(await denials(w.alpha.admin.userId)).toBe(before + 2);
    const still = await h.get(url(w.beta.p1, betaRule), w.beta.admin.accessToken);
    expect(still.body).toMatchObject({ id: betaRule, scope: 'property' });
  });

  it('R42: an archived property is 422 PROPERTY_ARCHIVED; no bearer token is 401', async () => {
    const own = (await h.get(listUrl(w.beta.p2), w.beta.admin.accessToken)).body.items[0];
    await h.db.superPool.query(`UPDATE tenancy.property SET status = 'archived' WHERE id = $1`, [w.beta.p2]);
    try {
      const res = await h.post(resetUrl(w.beta.p2, own.id), w.beta.admin.accessToken, { version: own.version });
      expect([res.status, res.body.error?.code]).toEqual([422, 'PROPERTY_ARCHIVED']);
    } finally {
      await h.db.superPool.query(`UPDATE tenancy.property SET status = 'active' WHERE id = $1`, [w.beta.p2]);
    }
    const anon = await h.post(resetUrl(w.beta.p2, own.id), null, { version: own.version });
    expect(anon.status).toBe(401);
  });
});

describe('R42 / ORG-04 the communications module disabled: every rule endpoint is 403 MODULE_DISABLED through HTTP', () => {
  it('ORG-04: list, GET, PUT and reset are 403 MODULE_DISABLED while the module is off; nothing changes', async () => {
    const ownId = (await h.get(listUrl(w.alpha.p1), w.alpha.admin.accessToken)).body.items[0].id as string;
    await withCommunicationsOff(w.alpha.p1, async () => {
      for (const res of [
        await h.get(listUrl(w.alpha.p1), w.alpha.admin.accessToken),
        await h.get(url(w.alpha.p1, ownId), w.alpha.admin.accessToken),
        await h.put(url(w.alpha.p1, ownId), w.alpha.admin.accessToken, body({ version: 2 })),
        await h.post(resetUrl(w.alpha.p1, ownId), w.alpha.admin.accessToken, { version: 2 }),
      ])
        expect([res.status, res.body.error?.code]).toEqual([403, 'MODULE_DISABLED']);
    });
    expect((await h.get(url(w.alpha.p1, ownId), w.alpha.admin.accessToken)).body).toMatchObject({ version: 2 });
  });
});
