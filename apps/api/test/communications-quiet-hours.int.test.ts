import { ErrorEnvelopeSchema } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, createProperty, type World } from './support/world';

/**
 * I7 slice 8 (COM-09, BR-COM-05, OQ-325, Q-12, BR-ACC-01, NFR-08; ADR-0018 Addendum G): the quiet hours on
 * GET and PUT /properties/{propertyId}/communication-settings against the real database, behind the P1 flag `com.quiet_hours`.
 * Flag off: the answer is exactly as before (no quiet-hours field) and a PUT that sets them is 404 FEATURE_DISABLED. Flag on:
 * the default 22:00 to 07:00 off, a stored window at the shared version, audited; validation, permission, version, module,
 * timezone and tenant-isolation cases. Synthetic data only.
 */
let h: Harness;
let w: World;
const url = (p: string) => `/properties/${p}/communication-settings`;
const night = { enabled: true, start: '22:00', end: '07:00' };
const DEFAULT = { enabled: false, start: '22:00', end: '07:00' };

/** Turns `com.quiet_hours` on for a tenant (a tenant row over the platform default, off: migration 0114). */
async function flagOn(tenantId: string): Promise<() => Promise<void>> {
  const id = h.ids.next();
  await h.db.superPool.query(
    `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES ($1, $2, 'com.quiet_hours', true)`,
    [id, tenantId],
  );
  return async () => void (await h.db.superPool.query(`DELETE FROM tenancy.feature_flag WHERE id = $1`, [id]));
}
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

describe('COM-09 / Q-12 with the flag com.quiet_hours off (the default)', () => {
  it('COM-09 / Q-12: GET answers exactly as before (no quiet-hours field)', async () => {
    const res = await h.get(url(w.alpha.p1), w.alpha.admin.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      ['enabledChannels', 'planChannels', 'propertyId', 'updatedAt', 'version'].sort(),
    );
  });

  it('COM-09: a PUT that sets quiet hours is 404 FEATURE_DISABLED and writes nothing; a PUT without them works as before', async () => {
    const res = await h.put(url(w.alpha.p1), w.alpha.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email'],
      quietHours: night,
    });
    expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([404, 'FEATURE_DISABLED']);
    expect(ErrorEnvelopeSchema.safeParse(res.body).success).toBe(true);
    const rows = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.property_channel_setting WHERE property_id = $1`,
      [w.alpha.p1],
    );
    expect(rows.rows[0]?.n).toBe(0);
    const plain = await h.put(url(w.alpha.p1), w.alpha.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email'],
    });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect('quietHours' in plain.body).toBe(false);
    const [audit] = await auditRows(h, `action = 'communications.channel-settings.updated' AND property_id = $1`, [
      w.alpha.p1,
    ]);
    expect(audit?.after).toEqual({ enabledChannels: ['in_app', 'email'] });
  });
});

describe('COM-09 GET and PUT communication-settings with quiet hours (flag on)', () => {
  let off: () => Promise<void>;
  beforeAll(async () => {
    off = await flagOn(w.alpha.tenantId);
  });
  afterAll(async () => {
    await off();
  });

  it('COM-09 / OQ-325: GET adds the quiet hours: the default 22:00 to 07:00, off, until set', async () => {
    const res = await h.get(url(w.alpha.p2), w.alpha.pm2.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ version: 0, quietHours: DEFAULT });
  });

  it('COM-09: the tenant admin sets 22:00 to 07:00 on (next version, audited before and after); the property manager reads it', async () => {
    const before = (await h.get(url(w.alpha.p1), w.alpha.admin.accessToken)).body;
    const res = await h.put(url(w.alpha.p1), w.alpha.admin.accessToken, {
      version: before.version,
      enabledChannels: ['in_app', 'email'],
      quietHours: night,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ version: before.version + 1, quietHours: night });
    const audits = await auditRows(h, `action = 'communications.channel-settings.updated' AND property_id = $1`, [
      w.alpha.p1,
    ]);
    expect(audits.at(-1)).toMatchObject({
      before: { enabledChannels: ['in_app', 'email'], quietHours: DEFAULT },
      after: { enabledChannels: ['in_app', 'email'], quietHours: night },
    });
    const read = await h.get(url(w.alpha.p1), w.alpha.pm.accessToken);
    expect(read.body).toMatchObject({ version: before.version + 1, quietHours: night });
  });

  it('COM-09 / OQ-449: validation: a bad HH:MM, start equal to end, a missing field and an unknown one are 400 VALIDATION_FAILED', async () => {
    for (const quietHours of [
      { enabled: true, start: '24:00', end: '07:00' },
      { enabled: true, start: '22:00', end: '7:00' },
      { enabled: true, start: '22:00', end: '22:00' },
      { start: '22:00', end: '07:00' },
      { ...night, bypass: ['announcement'] },
    ]) {
      const res = await h.put(url(w.alpha.p2), w.alpha.admin.accessToken, {
        version: 0,
        enabledChannels: ['in_app', 'email'],
        quietHours,
      });
      expect([res.status, res.body.error?.code], JSON.stringify(quietHours)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('COM-09: a stale version is 409 VERSION_CONFLICT and the stored window is unchanged', async () => {
    const cur = (await h.get(url(w.alpha.p1), w.alpha.admin.accessToken)).body;
    const res = await h.put(url(w.alpha.p1), w.alpha.admin.accessToken, {
      version: cur.version - 1,
      enabledChannels: ['in_app', 'email'],
      quietHours: { ...night, enabled: false },
    });
    expect([res.status, res.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    expect((await h.get(url(w.alpha.p1), w.alpha.admin.accessToken)).body.quietHours).toEqual(cur.quietHours);
  });

  it('COM-09: accountant, front desk, auditor and consumer are 403 FORBIDDEN', async () => {
    for (const who of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      const res = await h.put(url(w.alpha.p1), who.accessToken, {
        version: 0,
        enabledChannels: ['in_app', 'email'],
        quietHours: night,
      });
      expect([res.status, res.body.error?.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
  });

  it('COM-09 / OQ-453: enabling quiet hours on a property whose stored timezone is not valid is 422 PROPERTY_TIMEZONE_INVALID', async () => {
    const tok = w.alpha.admin.accessToken;
    const p = await createProperty(h, tok, 'Quiet Zone Meadows');
    await h.db.superPool.query(`UPDATE tenancy.property SET timezone = 'Mars/Olympus_Mons' WHERE id = $1`, [p]);
    const on = await h.put(url(p), tok, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night });
    expect([on.status, on.body.error?.code], JSON.stringify(on.body)).toEqual([422, 'PROPERTY_TIMEZONE_INVALID']);
    const offWindow = await h.put(url(p), tok, {
      version: 0,
      enabledChannels: ['in_app', 'email'],
      quietHours: { ...night, enabled: false },
    });
    expect(offWindow.status, JSON.stringify(offWindow.body)).toBe(200);
  });

  it('ORG-04: with the communications module disabled the quiet-hours write is 403 MODULE_DISABLED', async () => {
    const tok = w.alpha.admin.accessToken;
    const p = await createProperty(h, tok, 'Quiet Module Meadows');
    const mods = await h.get(`/properties/${p}/modules`, tok);
    const disabled = await h.patch(`/properties/${p}/modules`, tok, {
      version: mods.body.version,
      modules: { communications: false },
    });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    const res = await h.put(url(p), tok, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night });
    expect([res.status, res.body.error?.code]).toEqual([403, 'MODULE_DISABLED']);
  });

  it("@isolation BR-ACC-01 / NFR-08: another tenant's property or a property outside the grant is 404 (logged); beta's window is never changed", async () => {
    const offBeta = await flagOn(w.beta.tenantId);
    try {
      const seeded = await h.put(url(w.beta.p1), w.beta.admin.accessToken, {
        version: 0,
        enabledChannels: ['in_app', 'email'],
        quietHours: { enabled: true, start: '21:00', end: '06:00' },
      });
      expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
      const before = await denials(w.alpha.admin.userId);
      const read = await h.get(url(w.beta.p1), w.alpha.admin.accessToken);
      expect(read.status).toBe(404);
      const write = await h.put(url(w.beta.p1), w.alpha.admin.accessToken, {
        version: 1,
        enabledChannels: ['in_app', 'email'],
        quietHours: night,
      });
      expect(write.status).toBe(404);
      expect(await denials(w.alpha.admin.userId)).toBe(before + 2);
      const outside = await h.put(url(w.alpha.p2), w.alpha.pm.accessToken, {
        version: 0,
        enabledChannels: ['in_app', 'email'],
        quietHours: night,
      });
      expect(outside.status).toBe(404);
      const still = await h.get(url(w.beta.p1), w.beta.admin.accessToken);
      expect(still.body).toMatchObject({ version: 1, quietHours: { enabled: true, start: '21:00', end: '06:00' } });
    } finally {
      await offBeta();
    }
  });

  it("@isolation NFR-08: the flag is the tenant's own: beta (flag off) still gets 404 FEATURE_DISABLED while alpha's is on", async () => {
    const res = await h.put(url(w.beta.p2), w.beta.admin.accessToken, {
      version: 0,
      enabledChannels: ['in_app', 'email'],
      quietHours: night,
    });
    expect([res.status, res.body.error?.code]).toEqual([404, 'FEATURE_DISABLED']);
    expect('quietHours' in (await h.get(url(w.beta.p2), w.beta.admin.accessToken)).body).toBe(false);
  });
});

// ---- I7 slice 8 fix pass (R56.3): the contract-tester proposals ----

describe('CT COM-09 the error envelope and the stored state through HTTP (flag on)', () => {
  let off: () => Promise<void>;
  beforeAll(async () => {
    off = await flagOn(w.alpha.tenantId);
  });
  afterAll(async () => {
    await off();
  });

  it('COM-09: 400 VALIDATION_FAILED, 409 VERSION_CONFLICT and 422 PROPERTY_TIMEZONE_INVALID answer the documented error envelope', async () => {
    const tok = w.alpha.admin.accessToken;
    const p = await createProperty(h, tok, 'Quiet Envelope Meadows');
    const bad = await h.put(url(p), tok, {
      version: 0,
      enabledChannels: ['in_app', 'email'],
      quietHours: { enabled: true, start: '22:00', end: '22:00' },
    });
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(ErrorEnvelopeSchema.safeParse(bad.body).success, JSON.stringify(bad.body)).toBe(true);
    const first = await h.put(url(p), tok, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const stale = await h.put(url(p), tok, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    expect(ErrorEnvelopeSchema.safeParse(stale.body).success, JSON.stringify(stale.body)).toBe(true);
    const z = await createProperty(h, tok, 'Quiet Envelope Zone Meadows');
    await h.db.superPool.query(`UPDATE tenancy.property SET timezone = 'Mars/Olympus_Mons' WHERE id = $1`, [z]);
    const tz = await h.put(url(z), tok, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: night });
    expect([tz.status, tz.body.error?.code]).toEqual([422, 'PROPERTY_TIMEZONE_INVALID']);
    expect(ErrorEnvelopeSchema.safeParse(tz.body).success, JSON.stringify(tz.body)).toBe(true);
    // The refused write stored nothing.
    const rows = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM communications.property_channel_setting WHERE property_id = $1`,
      [z],
    );
    expect(rows.rows[0]?.n).toBe(0);
  });

  it('COM-09: a PUT without quietHours keeps the stored window (enabled included) and answers it', async () => {
    const tok = w.alpha.admin.accessToken;
    const p = await createProperty(h, tok, 'Quiet Keep Meadows');
    const window = { enabled: true, start: '21:15', end: '06:30' };
    const set = await h.put(url(p), tok, { version: 0, enabledChannels: ['in_app', 'email'], quietHours: window });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const keep = await h.put(url(p), tok, { version: 1, enabledChannels: ['in_app'] });
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
    expect(keep.body).toMatchObject({ version: 2, enabledChannels: ['in_app'], quietHours: window });
    expect((await h.get(url(p), tok)).body.quietHours).toEqual(window);
  });
});
