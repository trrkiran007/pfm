import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, newGstin, newKey, sql } from './support/receivables-s2';
import { buildWorld, createProperty, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 3 fix pass 2 over HTTP (owner rulings OQ-135 and OQ-136 of 2026-11-27; API-07, ADR-0007, PAY-05, RWA-01): the
 * instrument upload requires an Idempotency-Key (missing or malformed 400, a repeat returns the same key and link, the key reused
 * for another request 422); an entity edit that removes the tax registration while the bounce charge head is taxed answers the
 * documented `bounceChargeNotPostable` warning. Every answer against the documented statuses, codes and shapes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;

const upload = (token: string | null, body: unknown, headers: Record<string, string> = {}, p = P) =>
  h.req('post', `/properties/${p}/payments/instrument-uploads`, { token, body, headers });

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-135 / API-07 the instrument upload requires an Idempotency-Key', () => {
  it('OQ-135: without the header 400 IDEMPOTENCY_KEY_REQUIRED, a malformed one 400 IDEMPOTENCY_KEY_INVALID; nothing is issued', async () => {
    const count = async () =>
      (await sql<{ n: number }>(h, `SELECT count(*)::int AS n FROM receivables.payment_instrument_upload`))[0]!.n;
    const before = await count();
    const missing = await upload(a.accountant.accessToken, { contentType: 'image/png' });
    expect(missing.status, JSON.stringify(missing.body)).toBe(400);
    expect(missing.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expectDocumented('requestPaymentInstrumentUpload', missing, 'missing key');
    const malformed = await upload(
      a.accountant.accessToken,
      { contentType: 'image/png' },
      { 'Idempotency-Key': 'short' },
    );
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expectDocumented('requestPaymentInstrumentUpload', malformed, 'malformed key');
    expect(await count()).toBe(before);
  });

  it('OQ-135: a repeat returns the same key and link (201, one upload row); the key on another body is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const key = newKey(h);
    const one = await upload(a.accountant.accessToken, { contentType: 'image/jpeg' }, { 'Idempotency-Key': key });
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expectShape('PaymentInstrumentUpload', one.body, 'first');
    const two = await upload(a.accountant.accessToken, { contentType: 'image/jpeg' }, { 'Idempotency-Key': key });
    expect(two.status).toBe(201);
    expectDocumented('requestPaymentInstrumentUpload', two, 'repeat');
    expect(two.body.key).toBe(one.body.key);
    expect(two.body.url).toBe(one.body.url);
    const issued = await sql<{ n: number }>(
      h,
      `SELECT count(*)::int AS n FROM receivables.payment_instrument_upload WHERE object_key = $1`,
      [one.body.key],
    );
    expect(issued[0]!.n).toBe(1);
    const reused = await upload(
      a.accountant.accessToken,
      { contentType: 'application/pdf' },
      { 'Idempotency-Key': key },
    );
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expectDocumented('requestPaymentInstrumentUpload', reused, 'reused');
  });

  it('OQ-135 / BR-ACC-01: the permission and tenant checks still answer first (403 and 404, documented)', async () => {
    const forbidden = await upload(
      a.auditor.accessToken,
      { contentType: 'image/png' },
      { 'Idempotency-Key': newKey(h) },
    );
    expect(forbidden.status).toBe(403);
    expectDocumented('requestPaymentInstrumentUpload', forbidden, 'auditor');
    const foreign = await upload(
      await freshToken(h, w.beta.admin),
      { contentType: 'image/png' },
      { 'Idempotency-Key': newKey(h) },
    );
    expect(foreign.status).toBe(404);
    expectDocumented('requestPaymentInstrumentUpload', foreign, 'foreign');
  });
});

describe('OQ-136 (b) removing the tax registration under a taxed bounce charge head', () => {
  it('OQ-136: the edit answers 200 with the documented bounceChargeNotPostable warning; the settings still name the head', async () => {
    const p = await createProperty(h, admin, `Fix2 Registration ${h.ids.next().slice(-8)}`);
    const entity = await h.req('post', `/properties/${p}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Three Fix Two Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(entity.status, JSON.stringify(entity.body)).toBe(201);
    const head = await h.post(`/properties/${p}/charge-heads`, admin, {
      name: 'Cheque bounce charge (taxed)',
      taxRateBp: 1800,
      hsnSac: '999599',
      ledgerCode: 'GL-4903',
      allocationPriority: 903,
    });
    expect(head.status, JSON.stringify(head.body)).toBe(201);
    const read = await h.get(`/properties/${p}/payment-settings`, admin);
    const saved = await h.patch(`/properties/${p}/payment-settings`, admin, {
      version: read.body.version,
      bounceChargeHeadId: head.body.id,
      bounceChargeMinor: 50_000,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const edited = await h.patch(`/properties/${p}/collecting-entities/${entity.body.id}`, admin, {
      version: entity.body.version,
      taxRegistration: null,
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expectDocumented('updateCollectingEntity', edited, 'registration removed');
    expectShape('CollectingEntity', edited.body, 'registration removed');
    expect(edited.body).toMatchObject({
      taxRegistration: null,
      version: entity.body.version + 1,
      bounceChargeNotPostable: { chargeHeadId: head.body.id },
    });
    const again = await h.get(`/properties/${p}/collecting-entities/${entity.body.id}`, admin);
    expect(again.body).not.toHaveProperty('bounceChargeNotPostable');
    const after = await h.get(`/properties/${p}/payment-settings`, admin);
    expect(after.body.bounceChargeHeadId).toBe(head.body.id);
  });
});
