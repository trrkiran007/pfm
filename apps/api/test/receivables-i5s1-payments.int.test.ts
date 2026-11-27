import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import { expectDocumented } from './support/receivables-qa-s3';
import { newKey, sql } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * I5 slice 1 (PAY-02, BR-PAY-06, BR-PAY-07, OQ-103, PAY-08, BR-PAY-09, OQ-73, BR-ACC-01): the payment settings and the write-only
 * gateway credential over HTTP. Every route: happy path, validation, permission, tenant and property isolation (a 404 with an
 * access-denial row). The credential secret scan covers every response, the audit log, the stored responses of the idempotency
 * ledger, the sealed rows and the server log. Synthetic values only (OQ-101).
 */
let h: LoggedHarness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startLoggedHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const KEY_ID = 'rzp_test_EXAMPLE0001';
const KEY_SECRET = 'SYNTH-SCAN-KEY-7f3a91c2d4';
const WEBHOOK_SECRET = 'SYNTH-SCAN-WEBHOOK-b8e05d6f1a';
const creds = (over: Record<string, unknown> = {}) => ({
  keyId: KEY_ID,
  keySecret: KEY_SECRET,
  webhookSecret: WEBHOOK_SECRET,
  ...over,
});

const settingsPath = (p: string) => `/properties/${p}/payment-settings`;
const gatewayPath = (p: string, e: string) => `/properties/${p}/collecting-entities/${e}/gateway-credential`;
const putCredential = (p: string, e: string, token: string, body: unknown = creds(), key = newKey(h)) =>
  h.req('put', gatewayPath(p, e), { token, body, headers: { 'Idempotency-Key': key } });

describe('PAY-02 / BR-PAY-06 / BR-PAY-07 / OQ-103 payment settings', () => {
  it('PAY-02: a property with no change reads the BRD defaults at version 1, for the accountant too', async () => {
    const res = await h.get(settingsPath(a.p1), a.accountant.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      partialPaymentsEnabled: false,
      partialMinimumMinor: null,
      creditOnReceipt: false,
      frontDeskCashLimitMinor: 2000000,
      backdateLimitDays: 30,
      bounceChargeHeadId: null,
      bounceChargeMinor: null,
      onlineOrderValidityMinutes: 1440,
      version: 1,
    });
    expectDocumented('getPaymentSettings', res, 'getPaymentSettings');
  });

  it('BR-PAY-07: the tenant administrator changes the front-desk limit at version 1 and the new version is read back', async () => {
    const res = await h.patch(settingsPath(a.p1), a.admin.accessToken, {
      version: 1,
      frontDeskCashLimitMinor: 1500000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ frontDeskCashLimitMinor: 1500000, version: 2 });
    expectDocumented('updatePaymentSettings', res, 'updatePaymentSettings');
    const read = await h.get(settingsPath(a.p1), a.admin.accessToken);
    expect(read.body).toMatchObject({ frontDeskCashLimitMinor: 1500000, version: 2 });
  });

  it('PAY-02: the property manager may change the payment settings', async () => {
    const res = await h.patch(settingsPath(a.p1), a.pm.accessToken, {
      version: 2,
      partialPaymentsEnabled: true,
      partialMinimumMinor: 50000,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ partialPaymentsEnabled: true, partialMinimumMinor: 50000, version: 3 });
  });

  it('PAY-02 / OQ-110: the accountant reads them and may not change them (FORBIDDEN, no version bump)', async () => {
    const res = await h.patch(settingsPath(a.p1), a.accountant.accessToken, { version: 3, creditOnReceipt: true });
    expect(res.status).toBe(403);
    expectDocumented('updatePaymentSettings', res, 'accountant update');
    expect((await h.get(settingsPath(a.p1), a.admin.accessToken)).body.version).toBe(3);
  });

  it('BR-PAY-06: a back-dating limit above a year, a negative cash limit and an empty patch are validation errors', async () => {
    for (const body of [
      { version: 3, backdateLimitDays: 366 },
      { version: 3, frontDeskCashLimitMinor: -1 },
      { version: 3 },
    ]) {
      const res = await h.patch(settingsPath(a.p1), a.admin.accessToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('updatePaymentSettings', res, 'validation');
    }
  });

  it('BR-MNY-01 / review m2: paise are whole numbers up to 2^53-1 where the API parses them (moved from the domain, which takes bigint)', async () => {
    for (const field of ['partialMinimumMinor', 'frontDeskCashLimitMinor', 'bounceChargeMinor'])
      for (const value of [1.5, 2 ** 53, '1000', 1e300]) {
        const body = { version: 3, [field]: value };
        const res = await h.patch(settingsPath(a.p1), a.admin.accessToken, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
        expectDocumented('updatePaymentSettings', res, 'paise validation');
      }
    expect((await h.get(settingsPath(a.p1), a.admin.accessToken)).body.version).toBe(3);
  });

  it('BR-MNY-01 / review m2: the largest paise amount, 2^53-1, is stored as bigint and read back as the same JSON integer', async () => {
    const before = await h.get(settingsPath(a.p2), a.admin.accessToken);
    const other = await h.patch(settingsPath(a.p2), a.admin.accessToken, {
      version: before.body.version,
      frontDeskCashLimitMinor: Number.MAX_SAFE_INTEGER,
    });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(other.body.frontDeskCashLimitMinor).toBe(Number.MAX_SAFE_INTEGER);
    const read = await h.get(settingsPath(a.p2), a.admin.accessToken);
    expect(read.body.frontDeskCashLimitMinor).toBe(Number.MAX_SAFE_INTEGER);
    const stored = await sql<{ v: string }>(
      h,
      `SELECT front_desk_cash_limit_minor::text AS v FROM receivables.property_billing WHERE property_id = $1`,
      [a.p2],
    );
    expect(stored[0]?.v).toBe('9007199254740991');
  });

  it('OQ-103: a bounce charge names a charge head of the property and an amount, together or not at all', async () => {
    const half = await h.patch(settingsPath(a.p1), a.admin.accessToken, { version: 3, bounceChargeMinor: 50000 });
    expect(half.status).toBe(400);
    const unknown = await h.patch(settingsPath(a.p1), a.admin.accessToken, {
      version: 3,
      bounceChargeHeadId: '0196f7aa-0000-7000-8000-00000000dead',
      bounceChargeMinor: 50000,
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-ACC-01 / OQ-99: a stale version is a 409 VERSION_CONFLICT and changes nothing', async () => {
    const res = await h.patch(settingsPath(a.p1), a.admin.accessToken, { version: 1, creditOnReceipt: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
    expectDocumented('updatePaymentSettings', res, 'stale');
    expect((await h.get(settingsPath(a.p1), a.admin.accessToken)).body.creditOnReceipt).toBe(false);
  });

  it('ADM-01: each change writes one audit row without any secret', async () => {
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'receivables.payment_settings.updated' AND property_id = $1`,
      [a.p1],
    );
    expect(Number(rows[0]!.n)).toBeGreaterThanOrEqual(2);
  });

  it('BR-ACC-01: another tenant gets a 404 and its attempt is logged as a denial', async () => {
    const res = await h.get(settingsPath(a.p1), b.admin.accessToken);
    expect(res.status).toBe(404);
    expectDocumented('getPaymentSettings', res, 'cross-tenant read');
    // BR-ACC-01: the attempt is recorded once, by the acting user (the denial row names the actor, not the property).
    const denied = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND actor_user_id = $1`,
      [b.admin.userId],
    );
    expect(Number(denied[0]!.n)).toBeGreaterThanOrEqual(1);
  });
});

describe('PAY-08 / BR-PAY-09 / OQ-97 gateway credential (write-only)', () => {
  let entity: string;
  const propertyId = (): string => a.p1;
  beforeAll(async () => {
    // The property manager and the accountant are scoped to p1 only, so the credential tests use p1 (its collecting entity).
    const list = await h.get(`/properties/${a.p1}/collecting-entities`, a.admin.accessToken);
    expect(list.status).toBe(200);
    if (list.body.items.length === 0) {
      const created = await h.req('post', `/properties/${a.p1}/collecting-entities`, {
        token: a.admin.accessToken,
        body: {
          legalName: 'Gateway Trust',
          taxRegistration: '29GATEW1234F1Z5',
          bank: {
            accountHolderName: 'Gateway Trust',
            accountNumber: '777788889999',
            ifsc: 'TEST0GATE01',
            bankName: 'Synthetic Test Bank',
          },
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      entity = created.body.id as string;
    } else entity = list.body.items[0].id as string;
  }, 120_000);

  it('PAY-08: a collecting entity with no credential reads as not configured', async () => {
    const res = await h.get(gatewayPath(propertyId(), entity), a.admin.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: false, credentialId: null, keyIdMasked: null, webhookPath: null });
    expectDocumented('getGatewayCredential', res, 'getGatewayCredential');
  });

  it('PAY-08: the tenant administrator stores the credential; the response shows only the masked key id and the webhook path', async () => {
    const res = await putCredential(propertyId(), entity, a.admin.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ configured: true, provider: 'razorpay', keyIdMasked: 'XXXXXXXXXXXXXXXX0001' });
    expect(res.body.webhookPath).toBe(`/api/v1/webhooks/payments/razorpay/${a.tenantId}/${res.body.credentialId}`);
    expect(JSON.stringify(res.body)).not.toContain(KEY_SECRET);
    expect(JSON.stringify(res.body)).not.toContain(WEBHOOK_SECRET);
    expectDocumented('putGatewayCredential', res, 'putGatewayCredential');
  });

  it('PAY-08: a replacement keeps one live credential; the old row is replaced and names its successor', async () => {
    const first = await h.get(gatewayPath(propertyId(), entity), a.admin.accessToken);
    const second = await putCredential(
      propertyId(),
      entity,
      a.admin.accessToken,
      creds({ keyId: 'rzp_test_EXAMPLE0002' }),
    );
    expect(second.status).toBe(200);
    expect(second.body.keyIdMasked).toBe('XXXXXXXXXXXXXXXX0002');
    const live = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.gateway_credential WHERE collecting_entity_id = $1 AND status = 'live'`,
      [entity],
    );
    expect(live[0]!.n).toBe('1');
    const old = await sql<{ status: string; replaced_by: string }>(
      h,
      `SELECT status, replaced_by::text AS replaced_by FROM receivables.gateway_credential WHERE id = $1`,
      [first.body.credentialId],
    );
    expect(old[0]).toEqual({ status: 'replaced', replaced_by: second.body.credentialId });
  });

  it('OQ-73: only the tenant administrator writes the credential (the property manager and the accountant are refused)', async () => {
    for (const persona of [a.pm, a.accountant]) {
      const res = await putCredential(propertyId(), entity, persona.accessToken);
      expect(res.status).toBe(403);
      expectDocumented('putGatewayCredential', res, 'putGatewayCredential forbidden');
    }
  });

  it('API-05 / ADR-0007: a write without an Idempotency-Key is refused; a replay returns the first response; a different body with the same key is 422', async () => {
    const none = await h.req('put', gatewayPath(propertyId(), entity), { token: a.admin.accessToken, body: creds() });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const key = newKey(h);
    const first = await putCredential(
      propertyId(),
      entity,
      a.admin.accessToken,
      creds({ keyId: 'rzp_test_IDEM00001' }),
      key,
    );
    const replay = await putCredential(
      propertyId(),
      entity,
      a.admin.accessToken,
      creds({ keyId: 'rzp_test_IDEM00001' }),
      key,
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    const reused = await putCredential(
      propertyId(),
      entity,
      a.admin.accessToken,
      creds({ keyId: 'rzp_test_IDEM00002' }),
      key,
    );
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('PAY-08: an invalid key id or a secret with a space is a validation error that echoes no secret', async () => {
    const badId = await putCredential(propertyId(), entity, a.admin.accessToken, creds({ keyId: 'rzp test' }));
    expect(badId.status).toBe(400);
    const badSecret = await putCredential(
      propertyId(),
      entity,
      a.admin.accessToken,
      creds({ keySecret: 'has a space 1234' }),
    );
    expect(badSecret.status).toBe(400);
    expect(JSON.stringify(badSecret.body)).not.toContain('has a space');
    expectDocumented('putGatewayCredential', badSecret, 'validation');
  });

  it('BR-ACC-01: an unknown collecting entity is a 404', async () => {
    const res = await h.get(gatewayPath(propertyId(), '0196f7aa-0000-7000-8000-00000000beef'), a.admin.accessToken);
    expect(res.status).toBe(404);
  });

  it('BR-ACC-01: another tenant gets a 404 for the credential and cannot write it', async () => {
    const read = await h.get(gatewayPath(propertyId(), entity), b.admin.accessToken);
    expect(read.status).toBe(404);
    const write = await putCredential(propertyId(), entity, b.admin.accessToken);
    expect(write.status).toBe(404);
  });

  it('CLAUDE.md 11 / BR-PAY-09: no secret appears in any response, the audit log, the idempotency ledger, the sealed rows or the server log', async () => {
    const audit = await sql<{ d: string }>(
      h,
      `SELECT coalesce(string_agg(row_to_json(l)::text, ' '), '') AS d FROM audit.audit_log l WHERE property_id = $1`,
      [propertyId()],
    );
    const ledger = await sql<{ d: string }>(
      h,
      `SELECT coalesce(string_agg(response::text, ' '), '') AS d FROM receivables.idempotency_key WHERE tenant_id = $1`,
      [a.tenantId],
    );
    const sealed = await sql<{ d: string }>(
      h,
      `SELECT coalesce(string_agg(encode(key_secret_sealed, 'hex') || encode(webhook_secret_sealed, 'hex') || encode(wrapped_dek, 'hex'), ' '), '') AS d
         FROM receivables.gateway_credential WHERE collecting_entity_id = $1`,
      [entity],
    );
    const shown = await h.get(gatewayPath(propertyId(), entity), a.admin.accessToken);
    const scanned = [JSON.stringify(shown.body), audit[0]!.d, ledger[0]!.d, sealed[0]!.d, h.logs()];
    for (const text of scanned) {
      expect(text).not.toContain(KEY_SECRET);
      expect(text).not.toContain(WEBHOOK_SECRET);
    }
    expect(audit[0]!.d).toContain('receivables.gateway_credential.saved');
  });
});
