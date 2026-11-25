import { requestFingerprint } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * Major 1 of the I4 slice 1 fix pass (OQ-85, ADR-0014, ADR-0007): the idempotency record of a receivables write
 * holds a KEYED request hash. A body with bank details must not leave an unkeyed SHA-256 of itself in the database.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const ACCOUNT = '442211009988';
const bank = {
  accountHolderName: 'Fingerprint Holder',
  accountNumber: ACCOUNT,
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};
let serial = 0;
const registration = () => `29FGPRT${String(++serial).padStart(4, '0')}F1Z5`;
const body = (over: Record<string, unknown> = {}) => ({
  legalName: 'Fingerprint Trust',
  taxRegistration: registration(),
  bank,
  effectiveFrom: '2024-04-01',
  ...over,
});
const storedHash = async (key: string) =>
  (
    await h.db.superPool.query<{ request_hash: string }>(
      // The stored key is `${actorId}:${key}` (see the unit of work); the caller's key is the part after the colon.
      `SELECT request_hash FROM receivables.idempotency_key WHERE split_part(key, ':', 2) = $1`,
      [key],
    )
  ).rows[0]?.request_hash;

describe('OQ-85 / ADR-0007 the stored request hash of a receivables write is keyed', () => {
  it('OQ-85: the stored hash is not the unkeyed SHA-256 of method, route and body, and no bank value is in the row', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Fingerprint ${h.ids.next().slice(-8)}`);
    const key = `fp-key-${h.ids.next()}`;
    const payload = body();
    const res = await h.req('post', `/properties/${p}/collecting-entities`, {
      token: a.admin.accessToken,
      body: payload,
      headers: { 'Idempotency-Key': key },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const stored = await storedHash(key);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    // The unkeyed fingerprint of the same request, as the platform computes it for the other contexts.
    const unkeyed = requestFingerprint({
      method: 'POST',
      route: `/api/v1/properties/${p}/collecting-entities`,
      body: payload,
    });
    expect(stored).not.toBe(unkeyed);
    const row = await h.db.superPool.query(
      `SELECT row_to_json(r)::text AS text FROM receivables.idempotency_key r WHERE split_part(key, ':', 2) = $1`,
      [key],
    );
    expect(row.rows[0].text).not.toContain(ACCOUNT);
    expect(row.rows[0].text).not.toContain('Fingerprint Holder');
  });

  it('OQ-85: a replay of the same key and body returns the first result, and another body on the key is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Replay ${h.ids.next().slice(-8)}`);
    const key = `fp-replay-${h.ids.next()}`;
    const payload = body();
    const first = await h.req('post', `/properties/${p}/collecting-entities`, {
      token: a.admin.accessToken,
      body: payload,
      headers: { 'Idempotency-Key': key },
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await h.req('post', `/properties/${p}/collecting-entities`, {
      token: a.admin.accessToken,
      body: payload,
      headers: { 'Idempotency-Key': key },
    });
    expect(again.body.id).toBe(first.body.id);
    const other = await h.req('post', `/properties/${p}/collecting-entities`, {
      token: a.admin.accessToken,
      body: body({ legalName: 'Another Trust' }),
      headers: { 'Idempotency-Key': key },
    });
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});
