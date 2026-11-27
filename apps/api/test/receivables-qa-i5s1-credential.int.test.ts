import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import { expectDocumented } from './support/receivables-qa-s3';
import { BANK, newGstin, newKey, sql } from './support/receivables-s2';
import { auditRows, buildWorld, type Persona, type TenantWorld } from './support/world';

/**
 * QA probe, I5 slice 1 (PAY-08, BR-PAY-09, OQ-73, OQ-97, ADR-0007, BR-ACC-01, CLAUDE.md section 11): the write-only gateway
 * credential over HTTP, adversarially.
 * - Permissions (OQ-73): only the tenant admin writes; billing_setup readers (TA, PM, accountant, auditor) read the masked view;
 *   front desk and consumer are refused.
 * - Isolation: another tenant (through alpha's path and through its own path with alpha's entity id), a property manager of
 *   another property, and alpha's own entity named under the wrong property all get 404 with a denial row; nothing is written.
 * - Idempotency: replay returns the first body and writes nothing; the same key with a different body, or on another entity, is
 *   422 IDEMPOTENCY_KEY_REUSED; keys are scoped per tenant (beta reusing alpha's key gets its own result).
 * - Concurrency: parallel replacements leave exactly one live credential and an unbroken replaced_by chain, never a 500.
 * - Planted secrets: every request in this file carries unique synthetic secrets; none appears, in clear, hex or base64, in any
 *   response, the server log, or any row of any table in the database (scanned as the container superuser).
 * Synthetic values only (OQ-101).
 */
let h: LoggedHarness;
let a: TenantWorld;
let b: TenantWorld;
let entityP1: string;
let entityP2: string;
let entityBeta: string;

const PLANT = `QAPLANT${Date.now().toString(36)}`;
let plantSerial = 0;
const planted: string[] = [];
const secret = (label: string) => {
  const s = `${PLANT}-${label}-${++plantSerial}`;
  planted.push(s);
  return s;
};
const responses: string[] = [];
const keep = <T extends { status: number; text: string; headers: Record<string, unknown> }>(res: T): T => {
  responses.push(res.text ?? '', JSON.stringify(res.headers ?? {}));
  return res;
};

const creds = (over: Record<string, unknown> = {}) => ({
  keyId: `rzp_test_QA${String(++plantSerial).padStart(6, '0')}`,
  keySecret: secret('key'),
  webhookSecret: secret('hook'),
  ...over,
});
const gw = (p: string, e: string) => `/properties/${p}/collecting-entities/${e}/gateway-credential`;
const put = async (p: string, e: string, token: string, body: unknown = creds(), key: string | null = newKey(h)) =>
  keep(await h.req('put', gw(p, e), { token, body, headers: key ? { 'Idempotency-Key': key } : {} }));
const get = async (p: string, e: string, token: string) => keep(await h.get(gw(p, e), token));
const denials = async (actor: Persona) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actor.userId])).length;
const credentialRows = async (entity: string) =>
  sql<{ id: string; status: string; replaced_by: string | null; key_id: string }>(
    h,
    `SELECT id::text, status, replaced_by::text AS replaced_by, key_id FROM receivables.gateway_credential
      WHERE collecting_entity_id = $1 ORDER BY id`,
    [entity],
  );

async function entity(propertyId: string, token: string): Promise<string> {
  const res = await h.req('post', `/properties/${propertyId}/collecting-entities`, {
    token,
    body: { legalName: 'QA Gateway Trust', taxRegistration: newGstin(), bank: BANK },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  if (res.status === 201) return res.body.id as string;
  const list = await h.get(`/properties/${propertyId}/collecting-entities`, token);
  expect(list.status, JSON.stringify(res.body)).toBe(200);
  return list.body.items[0].id as string;
}

beforeAll(async () => {
  h = await startLoggedHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  entityP1 = await entity(a.p1, a.admin.accessToken);
  entityP2 = await entity(a.p2, a.admin.accessToken);
  entityBeta = await entity(b.p1, b.admin.accessToken);
}, 300_000);
afterAll(async () => {
  await h?.close();
});

describe('OQ-73 QA probe: gateway credential permissions per role', () => {
  it('OQ-73: only the tenant admin writes; PM, accountant, front desk, auditor and consumer are 403 and write nothing', async () => {
    const before = await credentialRows(entityP1);
    for (const who of ['pm', 'accountant', 'frontDesk', 'auditor', 'consumer'] as const) {
      const res = await put(a.p1, entityP1, a[who].accessToken);
      expect(res.status, who).toBe(403);
      expect(res.body.error.code, who).toBe('FORBIDDEN');
      expectDocumented('putGatewayCredential', res, `PUT ${who}`);
    }
    expect(await credentialRows(entityP1)).toEqual(before);
    const ok = await put(a.p1, entityP1, a.admin.accessToken);
    expect(ok.status, ok.text).toBe(200);
    expectDocumented('putGatewayCredential', ok, 'PUT admin');
  });

  it('PAY-08: billing_setup readers (TA, PM, accountant, auditor) read the masked view; front desk and consumer are 403', async () => {
    const want = { admin: 200, pm: 200, accountant: 200, auditor: 200, frontDesk: 403, consumer: 403 } as const;
    for (const [who, status] of Object.entries(want)) {
      const res = await get(a.p1, entityP1, (a[who as keyof typeof want] as Persona).accessToken);
      expect(res.status, who).toBe(status);
      expectDocumented('getGatewayCredential', res, `GET ${who}`);
      if (status === 200) {
        expect(Object.keys(res.body).sort()).toEqual(
          [
            'collectingEntityId',
            'configured',
            'credentialId',
            'keyIdMasked',
            'provider',
            'updatedAt',
            'webhookPath',
          ].sort(),
        );
        expect(res.body.configured).toBe(true);
      }
    }
  });

  it('BR-PAY-09: the view never shows the full key id; the webhook path names the live credential row', async () => {
    const body = creds({ keyId: 'rzp_test_QAFULLKEY9876' });
    const res = await put(a.p1, entityP1, a.admin.accessToken, body);
    expect(res.status).toBe(200);
    const view = await get(a.p1, entityP1, a.admin.accessToken);
    expect(view.text).not.toContain('rzp_test_QAFULLKEY9876');
    expect(view.body.keyIdMasked).toBe(`${'X'.repeat('rzp_test_QAFULLKEY9876'.length - 4)}9876`);
    const live = (await credentialRows(entityP1)).filter((r) => r.status === 'live');
    expect(live).toHaveLength(1);
    expect(view.body.credentialId).toBe(live[0]!.id);
    expect(view.body.webhookPath).toBe(`/api/v1/webhooks/payments/razorpay/${a.tenantId}/${live[0]!.id}`);
  });

  it('PAY-08: a short key id (8 characters or fewer) is fully masked', async () => {
    const res = await put(a.p2, entityP2, a.admin.accessToken, creds({ keyId: 'rzp_ab12' }));
    expect(res.status).toBe(200);
    expect(res.body.keyIdMasked).toBe('XXXXXXXX');
  });
});

describe('BR-ACC-01 / NFR-08 QA probe: gateway credential isolation', () => {
  it('BR-ACC-01: beta admin on alpha p1 path is 404 for GET and PUT, with denial rows; nothing is written', async () => {
    const before = await credentialRows(entityP1);
    const d0 = await denials(b.admin);
    const g = await get(a.p1, entityP1, b.admin.accessToken);
    const p = await put(a.p1, entityP1, b.admin.accessToken);
    expect([g.status, p.status]).toEqual([404, 404]);
    expectDocumented('getGatewayCredential', g, 'cross-tenant GET');
    expectDocumented('putGatewayCredential', p, 'cross-tenant PUT');
    expect(await denials(b.admin)).toBeGreaterThanOrEqual(d0 + 2);
    expect(await credentialRows(entityP1)).toEqual(before);
  });

  it("BR-ACC-01: beta admin naming alpha's entity under beta's own property is 404 with denial rows; nothing is written", async () => {
    const before = await credentialRows(entityP1);
    const d0 = await denials(b.admin);
    const g = await get(b.p1, entityP1, b.admin.accessToken);
    const p = await put(b.p1, entityP1, b.admin.accessToken);
    expect([g.status, p.status]).toEqual([404, 404]);
    expect(await denials(b.admin)).toBeGreaterThanOrEqual(d0 + 2);
    expect(await credentialRows(entityP1)).toEqual(before);
    const anyBeta = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.gateway_credential WHERE tenant_id = $1 AND collecting_entity_id = $2`,
      [b.tenantId, entityP1],
    );
    expect(anyBeta[0]!.n).toBe('0');
  });

  it("BR-ACC-01: alpha's own p1 entity named under p2 is 404 with a denial row (cross-property), even for the tenant admin", async () => {
    const before = await credentialRows(entityP1);
    const d0 = await denials(a.admin);
    const g = await get(a.p2, entityP1, a.admin.accessToken);
    const p = await put(a.p2, entityP1, a.admin.accessToken);
    expect([g.status, p.status]).toEqual([404, 404]);
    expect(await denials(a.admin)).toBeGreaterThanOrEqual(d0 + 2);
    expect(await credentialRows(entityP1)).toEqual(before);
  });

  it('BR-ACC-01: a property manager of p2 reading the p1 credential is 404 with a denial row', async () => {
    const d0 = await denials(a.pm2);
    const g = await get(a.p1, entityP1, a.pm2.accessToken);
    expect(g.status).toBe(404);
    expect(await denials(a.pm2)).toBeGreaterThanOrEqual(d0 + 1);
  });

  it('VALIDATION_FAILED: a malformed entity id is 400; an unknown one is 404', async () => {
    expect((await get(a.p1, 'not-a-uuid', a.admin.accessToken)).status).toBe(400);
    expect((await put(a.p1, 'not-a-uuid', a.admin.accessToken)).status).toBe(400);
    expect((await put(a.p1, '0196f7aa-0000-7000-8000-00000000f00d', a.admin.accessToken)).status).toBe(404);
  });
});

describe('ADR-0007 QA probe: gateway credential idempotency', () => {
  it('ADR-0007: a replay returns the first body byte for byte and writes no row and no audit row', async () => {
    const key = newKey(h);
    const body = creds();
    const first = await put(a.p1, entityP1, a.admin.accessToken, body, key);
    expect(first.status).toBe(200);
    const rows = await credentialRows(entityP1);
    const audits = (await auditRows(h, `action = 'receivables.gateway_credential.saved' AND property_id = $1`, [a.p1]))
      .length;
    for (let i = 0; i < 3; i++) {
      const again = await put(a.p1, entityP1, a.admin.accessToken, body, key);
      expect(again.status).toBe(200);
      expect(again.body).toEqual(first.body);
    }
    expect(await credentialRows(entityP1)).toEqual(rows);
    expect(
      (await auditRows(h, `action = 'receivables.gateway_credential.saved' AND property_id = $1`, [a.p1])).length,
    ).toBe(audits);
  });

  it('ADR-0007: a replay after a later replacement still returns the first body and does not revive the old credential', async () => {
    const key = newKey(h);
    const body = creds();
    const first = await put(a.p1, entityP1, a.admin.accessToken, body, key);
    const later = await put(a.p1, entityP1, a.admin.accessToken);
    expect([first.status, later.status]).toEqual([200, 200]);
    const replay = await put(a.p1, entityP1, a.admin.accessToken, body, key);
    expect(replay.body).toEqual(first.body);
    const live = (await credentialRows(entityP1)).filter((r) => r.status === 'live');
    expect(live.map((r) => r.id)).toEqual([later.body.credentialId]);
  });

  it('IDEMPOTENCY_KEY_REUSED: the same key with another secret, another key id, or on another entity is 422 and writes nothing', async () => {
    const key = newKey(h);
    const body = creds();
    expect((await put(a.p1, entityP1, a.admin.accessToken, body, key)).status).toBe(200);
    const rows1 = await credentialRows(entityP1);
    const rows2 = await credentialRows(entityP2);
    for (const [p, e, over] of [
      [a.p1, entityP1, { keySecret: secret('reuse') }],
      [a.p1, entityP1, { webhookSecret: secret('reuse') }],
      [a.p1, entityP1, { keyId: 'rzp_test_QAOTHER01' }],
      [a.p2, entityP2, {}],
    ] as const) {
      const res = await put(p, e, a.admin.accessToken, { ...body, ...over }, key);
      expect(res.status, JSON.stringify(Object.keys(over))).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(await credentialRows(entityP1)).toEqual(rows1);
    expect(await credentialRows(entityP2)).toEqual(rows2);
  });

  it("ADR-0007: keys are scoped per tenant: beta reusing alpha's key gets its own credential, never alpha's response", async () => {
    const key = newKey(h);
    const alpha = await put(a.p1, entityP1, a.admin.accessToken, creds(), key);
    const beta = await put(b.p1, entityBeta, b.admin.accessToken, creds(), key);
    expect([alpha.status, beta.status]).toEqual([200, 200]);
    expect(beta.body.collectingEntityId).toBe(entityBeta);
    expect(beta.body.credentialId).not.toBe(alpha.body.credentialId);
    expect(JSON.stringify(beta.body)).not.toContain(entityP1);
  });

  it('IDEMPOTENCY_KEY_REQUIRED: no key, an empty key and an over-long key are 400 and write nothing', async () => {
    const before = await credentialRows(entityP1);
    const none = await put(a.p1, entityP1, a.admin.accessToken, creds(), null);
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    for (const key of ['', 'k'.repeat(10_000)]) {
      const res = await put(a.p1, entityP1, a.admin.accessToken, creds(), key);
      expect(res.status, `len ${key.length}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `len ${key.length}`).toBeLessThan(500);
    }
    expect(await credentialRows(entityP1)).toEqual(before);
  });
});

describe('PAY-08 QA probe: parallel replacements', () => {
  it('PAY-08: six parallel PUTs leave exactly one live credential and an unbroken replaced_by chain, never a 500', async () => {
    const before = await credentialRows(entityP2);
    const results = await Promise.all(Array.from({ length: 6 }, () => put(a.p2, entityP2, a.admin.accessToken)));
    for (const r of results) expect([200, 409], r.text).toContain(r.status);
    const ok = results.filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    const rows = await credentialRows(entityP2);
    expect(rows.length).toBe(before.length + ok.length);
    const live = rows.filter((r) => r.status === 'live');
    expect(live).toHaveLength(1);
    const ids = new Set(rows.map((r) => r.id));
    for (const r of rows.filter((x) => x.status === 'replaced')) {
      expect(ids.has(r.replaced_by!), r.id).toBe(true);
      expect(r.replaced_by).not.toBe(r.id);
    }
    // Following replaced_by from any credential reaches the live one without a cycle.
    const next = new Map(rows.map((r) => [r.id, r.replaced_by]));
    for (const start of rows) {
      let cur: string | null | undefined = start.id;
      for (let hops = 0; cur && next.get(cur); hops++) {
        expect(hops).toBeLessThan(rows.length);
        cur = next.get(cur);
      }
      expect(cur).toBe(live[0]!.id);
    }
    const view = await get(a.p2, entityP2, a.admin.accessToken);
    expect(view.body.credentialId).toBe(live[0]!.id);
  });
});

describe('BR-PAY-09 / CLAUDE.md section 11 QA probe: planted secrets never leave', () => {
  it('BR-PAY-09: invalid bodies carrying planted secrets are 400 and never echo them', async () => {
    const long = `${secret('long')}${'Z'.repeat(300)}`;
    planted.push(long);
    const bodies = [
      creds({ keySecret: long }),
      creds({ webhookSecret: `${secret('space')} x` }),
      creds({ keySecret: `${secret('ctrl')}\u0001` }),
      creds({ keyId: `${secret('asid')} bad` }),
      creds({ keySecret: 42 }),
      { keySecret: secret('partial') },
      creds({ webhookSecret: 'short' }),
    ];
    for (const body of bodies) {
      const res = await put(a.p1, entityP1, a.admin.accessToken, body);
      expect(res.status, Object.keys(body).join()).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('putGatewayCredential', res, 'planted validation');
    }
  });

  it('BR-PAY-09: an oversized body (413) and a non-JSON body carrying a planted secret never echo it', async () => {
    const big = await h.req('put', gw(a.p1, entityP1), {
      token: a.admin.accessToken,
      body: creds({ keySecret: `${secret('huge')}${'Y'.repeat(2_000_000)}` }),
      headers: { 'Idempotency-Key': newKey(h) },
    });
    keep(big);
    expect([400, 413]).toContain(big.status);
    const s = secret('text');
    const raw = await h
      .req('put', gw(a.p1, entityP1), { token: a.admin.accessToken, headers: { 'Idempotency-Key': newKey(h) } })
      .set('content-type', 'application/json')
      .send(`{"keyId":"rzp_test_QA1","keySecret":"${s}",`);
    keep(raw);
    expect(raw.status).toBe(400);
  });

  it('BR-PAY-09: no planted secret appears in any response, the server log, or any row of any table (clear, hex or base64)', async () => {
    // Every planted value of this file, plus the hex and base64 forms of each.
    const needles = planted.flatMap((s) => [
      s,
      Buffer.from(s, 'utf8').toString('hex'),
      Buffer.from(s, 'utf8').toString('base64').replace(/=+$/, ''),
    ]);
    const leaks: string[] = [];
    const corpus = [...responses, h.logs()];
    for (const n of needles) for (const [i, text] of corpus.entries()) if (text.includes(n)) leaks.push(`corpus[${i}]`);
    // The prefix alone catches any fragment of any planted value.
    for (const [i, text] of corpus.entries()) if (text.includes(PLANT)) leaks.push(`corpus[${i}] prefix`);

    const tables = await sql<{ s: string; t: string }>(
      h,
      `SELECT table_schema AS s, table_name AS t FROM information_schema.tables
        WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`,
    );
    expect(tables.length).toBeGreaterThan(20);
    const prefixHex = Buffer.from(PLANT, 'utf8').toString('hex');
    const prefixB64 = Buffer.from(PLANT, 'utf8').toString('base64').slice(0, 8);
    for (const { s, t } of tables) {
      const found = await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM "${s}"."${t}" x
          WHERE x::text LIKE '%' || $1 || '%' OR x::text LIKE '%' || $2 || '%' OR x::text LIKE '%' || $3 || '%'`,
        [PLANT, prefixHex, prefixB64],
      );
      if (found[0]!.n !== '0') leaks.push(`${s}.${t}: ${found[0]!.n} rows`);
    }
    expect(leaks).toEqual([]);
    // Positive control: the same row-text scan finds a value that is stored in clear (the key id), and the log is not empty.
    const control = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.gateway_credential x WHERE x::text LIKE '%' || $1 || '%'`,
      ['rzp_test_QAFULLKEY9876'],
    );
    expect(Number(control[0]!.n)).toBeGreaterThanOrEqual(1);
    expect(h.logs().length).toBeGreaterThan(1000);
    // The scan did see the work: credentials exist and their sealed columns are non-empty.
    const sealed = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.gateway_credential
        WHERE tenant_id = $1 AND length(key_secret_sealed) > 0 AND length(webhook_secret_sealed) > 0`,
      [a.tenantId],
    );
    expect(Number(sealed[0]!.n)).toBeGreaterThan(5);
  });
});
