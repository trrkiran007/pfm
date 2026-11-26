import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import { expectDocumented } from './support/receivables-qa-s3';
import { sql } from './support/receivables-s2';
import { auditRows, buildWorld, type Persona, type TenantWorld } from './support/world';

/**
 * QA probe, I5 slice 1 (PAY-02, BR-PAY-06, BR-PAY-07, OQ-103, OQ-110, BR-MNY-01, BR-ACC-01): GET and PATCH
 * /properties/{propertyId}/payment-settings over HTTP, adversarially.
 * - Permissions per OQ-110: tenant admin and property manager read and update; accountant and auditor read; front desk and
 *   consumer nothing. A refused write changes nothing (no version bump, no audit row).
 * - Isolation: another tenant and a property manager of another property get 404 and a denial row; nothing changes.
 * - Versions: stale and future versions are 409 VERSION_CONFLICT; malformed versions are 400; parallel writers at one version
 *   give exactly one 200.
 * - BR-MNY-01 at the JSON seam: 2^53-1 round-trips for every paise field (and is stored exactly in the row and the audit row);
 *   2^53, a raw 9007199254740993, fractions, strings and null for a non-nullable field are 400.
 * - OQ-103: a bounce charge head of another property or tenant is refused.
 * Synthetic data only.
 */
let h: LoggedHarness;
let a: TenantWorld;
let b: TenantWorld;
const MAX = Number.MAX_SAFE_INTEGER;

beforeAll(async () => {
  h = await startLoggedHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const path = (p: string) => `/properties/${p}/payment-settings`;
const read = async (p: string) => (await h.get(path(p), a.admin.accessToken)).body as Record<string, unknown>;
const denials = async (actor: Persona) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actor.userId])).length;
const settingsAudits = async (p: string) =>
  (await auditRows(h, `action = 'receivables.payment_settings.updated' AND property_id = $1`, [p])).length;

let headSerial = 0;
async function chargeHead(propertyId: string, token: string): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, {
    name: `QA bounce head ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 700 + ++headSerial,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

describe('OQ-110 QA probe: payment settings permissions per role', () => {
  const READ = { admin: 200, pm: 200, accountant: 200, auditor: 200, frontDesk: 403, consumer: 403 } as const;
  const WRITE = { admin: 200, pm: 200, accountant: 403, auditor: 403, frontDesk: 403, consumer: 403 } as const;

  it('OQ-110: GET per role (TA, PM, accountant, auditor read; front desk and consumer refused)', async () => {
    for (const [who, status] of Object.entries(READ)) {
      const p = a[who as keyof typeof READ] as Persona;
      const res = await h.get(path(a.p1), p.accessToken);
      expect(res.status, who).toBe(status);
      expectDocumented('getPaymentSettings', res, `GET ${who}`);
      if (status === 403) expect(res.body.error.code, who).toBe('FORBIDDEN');
      if (status === 200) expect(JSON.stringify(res.body)).not.toMatch(/tenantId|propertyId/);
    }
  });

  it('OQ-110: PATCH per role; each refusal leaves the version and the audit count unchanged', async () => {
    for (const [who, status] of Object.entries(WRITE)) {
      const p = a[who as keyof typeof WRITE] as Persona;
      const before = await read(a.p1);
      const audits = await settingsAudits(a.p1);
      const res = await h.patch(path(a.p1), p.accessToken, {
        version: before.version,
        backdateLimitDays: (before.backdateLimitDays as number) === 30 ? 31 : 30,
      });
      expect(res.status, `${who} ${JSON.stringify(res.body)}`).toBe(status);
      expectDocumented('updatePaymentSettings', res, `PATCH ${who}`);
      const after = await read(a.p1);
      if (status === 200) {
        expect(after.version, who).toBe((before.version as number) + 1);
        expect(await settingsAudits(a.p1), who).toBe(audits + 1);
      } else {
        expect(res.body.error.code, who).toBe('FORBIDDEN');
        expect(after, who).toEqual(before);
        expect(await settingsAudits(a.p1), who).toBe(audits);
      }
    }
  });
});

describe('BR-ACC-01 / NFR-08 QA probe: payment settings isolation', () => {
  it('BR-ACC-01: another tenant admin reading or patching alpha p1 gets 404 with a denial row each time; nothing changes', async () => {
    const before = await read(a.p1);
    const d0 = await denials(b.admin);
    const g = await h.get(path(a.p1), b.admin.accessToken);
    expect(g.status).toBe(404);
    expect(g.body.error.code).toBe('NOT_FOUND');
    const p = await h.patch(path(a.p1), b.admin.accessToken, { version: before.version, creditOnReceipt: true });
    expect(p.status).toBe(404);
    expectDocumented('updatePaymentSettings', p, 'cross-tenant patch');
    expect(await denials(b.admin)).toBeGreaterThanOrEqual(d0 + 2);
    expect(await read(a.p1)).toEqual(before);
    expect(JSON.stringify(g.body) + JSON.stringify(p.body)).not.toContain('frontDeskCashLimitMinor');
  });

  it('BR-ACC-01: a property manager of p2 reading or patching p1 gets 404 with a denial row; nothing changes', async () => {
    const before = await read(a.p1);
    const d0 = await denials(a.pm2);
    const g = await h.get(path(a.p1), a.pm2.accessToken);
    const p = await h.patch(path(a.p1), a.pm2.accessToken, { version: before.version, creditOnReceipt: true });
    expect([g.status, p.status]).toEqual([404, 404]);
    expect(await denials(a.pm2)).toBeGreaterThanOrEqual(d0 + 2);
    expect(await read(a.p1)).toEqual(before);
  });

  it('BR-ACC-01: an unknown property is 404 with a denial row; a malformed property id is 400', async () => {
    const d0 = await denials(a.admin);
    const res = await h.get(path('0196f7aa-0000-7000-8000-0000000c0ffe'), a.admin.accessToken);
    expect(res.status).toBe(404);
    expect(await denials(a.admin)).toBeGreaterThanOrEqual(d0 + 1);
    const bad = await h.get(path('not-a-uuid'), a.admin.accessToken);
    expect(bad.status).toBe(400);
  });

  it('BR-ACC-01: a change on p1 never shows on p2 or on beta (settings are per property)', async () => {
    const p2Before = await read(a.p2);
    const bBefore = (await h.get(path(b.p1), b.admin.accessToken)).body;
    const cur = await read(a.p1);
    const res = await h.patch(path(a.p1), a.admin.accessToken, { version: cur.version, frontDeskCashLimitMinor: 1234 });
    expect(res.status).toBe(200);
    expect(await read(a.p2)).toEqual(p2Before);
    expect((await h.get(path(b.p1), b.admin.accessToken)).body).toEqual(bBefore);
  });
});

describe('ADR-0007 / CLAUDE.md section 8 QA probe: payment settings versions', () => {
  it('VERSION_CONFLICT: a stale and a future version are 409 and change nothing', async () => {
    const cur = await read(a.p1);
    for (const version of [(cur.version as number) - 1, (cur.version as number) + 1, (cur.version as number) + 1000]) {
      const res = await h.patch(path(a.p1), a.admin.accessToken, { version, creditOnReceipt: !cur.creditOnReceipt });
      expect(res.status, String(version)).toBe(409);
      expect(res.body.error.code).toBe('VERSION_CONFLICT');
    }
    expect(await read(a.p1)).toEqual(cur);
  });

  it('VALIDATION_FAILED: a missing, zero, negative, fractional or string version is 400', async () => {
    const cur = await read(a.p1);
    for (const version of [undefined, 0, -1, 1.5, String(cur.version), null]) {
      const body: Record<string, unknown> = { creditOnReceipt: true };
      if (version !== undefined) body.version = version;
      const res = await h.patch(path(a.p1), a.admin.accessToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect(await read(a.p1)).toEqual(cur);
  });

  it('VERSION_CONFLICT: eight parallel writers at one version give exactly one 200 and seven 409, never a 500', async () => {
    const cur = await read(a.p1);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        h.patch(path(a.p1), i % 2 ? a.admin.accessToken : a.pm.accessToken, {
          version: cur.version,
          frontDeskCashLimitMinor: 3_000_000 + i,
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
    const winner = results.find((r) => r.status === 200)!;
    const after = await read(a.p1);
    expect(after.version).toBe((cur.version as number) + 1);
    expect(after.frontDeskCashLimitMinor).toBe(winner.body.frontDeskCashLimitMinor);
  });
});

describe('BR-MNY-01 QA probe: paise at the JSON seam', () => {
  let head: string;
  beforeAll(async () => {
    head = await chargeHead(a.p2, a.admin.accessToken);
  });

  it('BR-MNY-01: 2^53-1 round-trips for every paise field and is stored exactly, in the row and in the audit row', async () => {
    const cur = (await h.get(path(a.p2), a.admin.accessToken)).body;
    const res = await h.patch(path(a.p2), a.admin.accessToken, {
      version: cur.version,
      partialPaymentsEnabled: true,
      partialMinimumMinor: MAX,
      frontDeskCashLimitMinor: MAX,
      bounceChargeHeadId: head,
      bounceChargeMinor: MAX,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ partialMinimumMinor: MAX, frontDeskCashLimitMinor: MAX, bounceChargeMinor: MAX });
    // The raw JSON text carries the exact integer, not an exponent or a string.
    expect(res.text).toContain('"partialMinimumMinor":9007199254740991');
    expect(res.text).toContain('"bounceChargeMinor":9007199254740991');
    const row = await sql<{ a: string; b: string; c: string }>(
      h,
      `SELECT partial_minimum_minor::text AS a, front_desk_cash_limit_minor::text AS b, bounce_charge_minor::text AS c
         FROM receivables.property_billing WHERE property_id = $1`,
      [a.p2],
    );
    expect(row[0]).toEqual({ a: '9007199254740991', b: '9007199254740991', c: '9007199254740991' });
    const audit = await sql<{ after: string }>(
      h,
      `SELECT after::text AS after FROM audit.audit_log WHERE action = 'receivables.payment_settings.updated' AND property_id = $1
        ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [a.p2],
    );
    expect(audit[0]?.after).toMatch(/"bounceChargeMinor":\s*"?9007199254740991"?/);
    expect(audit[0]?.after).toMatch(/"frontDeskCashLimitMinor":\s*"?9007199254740991"?/);
    const back = await h.get(path(a.p2), a.admin.accessToken);
    expect(back.body).toMatchObject({ partialMinimumMinor: MAX, frontDeskCashLimitMinor: MAX, bounceChargeMinor: MAX });
  });

  it('BR-MNY-01: 2^53, a raw 9007199254740993, -1, 0.5, 1e21, a string and null on a non-nullable field are 400 and change nothing', async () => {
    const cur = (await h.get(path(a.p2), a.admin.accessToken)).body;
    const bodies: Record<string, unknown>[] = [
      { frontDeskCashLimitMinor: 2 ** 53 },
      { frontDeskCashLimitMinor: -1 },
      { frontDeskCashLimitMinor: 0.5 },
      { frontDeskCashLimitMinor: 1e21 },
      { frontDeskCashLimitMinor: '100' },
      { frontDeskCashLimitMinor: null },
      { partialMinimumMinor: 0 },
      { partialMinimumMinor: 2 ** 53 },
      { bounceChargeMinor: 0 },
      { backdateLimitDays: -1 },
      { backdateLimitDays: 1.5 },
      { backdateLimitDays: 366 },
      { backdateLimitDays: null },
      { partialPaymentsEnabled: 'true' },
      { creditOnReceipt: 1 },
      { partialPaymentsEnabled: null },
    ];
    for (const over of bodies) {
      const res = await h.patch(path(a.p2), a.admin.accessToken, { version: cur.version, ...over });
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('updatePaymentSettings', res, JSON.stringify(over));
    }
    // A JSON number beyond 2^53 that JavaScript rounds (…993 parses as …992) is still refused.
    const raw = await request(h.server)
      .patch(`/api/v1${path(a.p2)}`)
      .set('authorization', `Bearer ${a.admin.accessToken}`)
      .set('content-type', 'application/json')
      .send(`{"version":${cur.version},"frontDeskCashLimitMinor":9007199254740993}`);
    expect(raw.status).toBe(400);
    expect((await h.get(path(a.p2), a.admin.accessToken)).body).toEqual(cur);
  });

  it('BR-PAY-06: the back-date limit accepts 0 and 365 exactly; the cash limit accepts 0', async () => {
    for (const over of [{ backdateLimitDays: 0 }, { backdateLimitDays: 365 }, { frontDeskCashLimitMinor: 0 }]) {
      const cur = (await h.get(path(a.p2), a.admin.accessToken)).body;
      const res = await h.patch(path(a.p2), a.admin.accessToken, { version: cur.version, ...over });
      expect(res.status, JSON.stringify(over)).toBe(200);
      expect(res.body).toMatchObject(over);
    }
  });

  it('OQ-111: partialMinimumMinor null clears the minimum; OQ-103: both bounce fields null clears the charge', async () => {
    const cur = (await h.get(path(a.p2), a.admin.accessToken)).body;
    const res = await h.patch(path(a.p2), a.admin.accessToken, {
      version: cur.version,
      partialMinimumMinor: null,
      bounceChargeHeadId: null,
      bounceChargeMinor: null,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ partialMinimumMinor: null, bounceChargeHeadId: null, bounceChargeMinor: null });
  });

  it('OQ-103: a bounce charge head of another property or of another tenant is 400 and changes nothing', async () => {
    const p1Head = await chargeHead(a.p1, a.admin.accessToken);
    const betaHead = await chargeHead(b.p1, b.admin.accessToken);
    for (const foreign of [p1Head, betaHead]) {
      const cur = (await h.get(path(a.p2), a.admin.accessToken)).body;
      const res = await h.patch(path(a.p2), a.admin.accessToken, {
        version: cur.version,
        bounceChargeHeadId: foreign,
        bounceChargeMinor: 50_000,
      });
      expect(res.status, foreign).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect((await h.get(path(a.p2), a.admin.accessToken)).body).toEqual(cur);
    }
  });

  it('CLAUDE.md section 6: identity and scope fields in a patch body never move the row (mass assignment)', async () => {
    const cur = (await h.get(path(a.p2), a.admin.accessToken)).body;
    const res = await h.patch(path(a.p2), a.admin.accessToken, {
      version: cur.version,
      frontDeskCashLimitMinor: 777,
      tenantId: b.tenantId,
      propertyId: b.p1,
      id: b.p1,
    });
    expect([200, 400]).toContain(res.status);
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.property_billing WHERE tenant_id = $1 AND property_id = $2`,
      [b.tenantId, b.p1],
    );
    const betaNow = (await h.get(path(b.p1), b.admin.accessToken)).body;
    expect(betaNow.frontDeskCashLimitMinor).not.toBe(777);
    expect(Number(rows[0]!.n)).toBeLessThanOrEqual(1);
  });
});
