import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld } from './support/world';

/** A6 / API-08: receivables cursors behave as on every other list: an invalid one returns the first page. */
let h: Harness;
let a: TenantWorld;
let p: string;

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  p = await createProperty(h, a.admin.accessToken, 'Paging Property');
  const bank = {
    accountHolderName: 'Paging Trust',
    accountNumber: '400500600700',
    ifsc: 'TEST0000001',
    bankName: 'Synthetic Test Bank',
  };
  const create = (body: Record<string, unknown>, idem: string) =>
    h.req('post', `/properties/${p}/collecting-entities`, {
      token: a.admin.accessToken,
      body: { legalName: 'Paging Trust', bank, ...body },
      headers: { 'Idempotency-Key': idem },
    });
  const first = await create({}, 'paging-test-key-first-0001');
  expect(first.status).toBe(201);
  const change = await create(
    { replacesEntityId: first.body.id, replacesVersion: first.body.version },
    'paging-test-key-change-0001',
  );
  expect(change.status).toBe(201);
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const encode = (value: string) => Buffer.from(value).toString('base64url');
const INVALID: [string, string][] = [
  ['plain text', 'x'],
  ['encoded text', encode('x')],
  ['a bad id', encode('-'.repeat(36))],
  ['a NUL', encode(`a${String.fromCharCode(0)}b`)],
  ['two values', encode(JSON.stringify(['a', 'b']))],
];

describe.each(['collecting-entities', 'number-series'])('API-08 the %s list', (path) => {
  const list = (query: Record<string, string | number | undefined>) =>
    h.get(`/properties/${p}/${path}`, a.admin.accessToken, query);

  it.each(INVALID)('API-08: a cursor that is %s answers 200 with the first page', async (_name, cursor) => {
    const first = await list({ limit: 1 });
    const res = await list({ limit: 1, cursor });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual(first.body);
  });

  it('API-08: the cursor walks every row once, in id order', async () => {
    const all = (await list({})).body.items.map((r: { id: string }) => r.id) as string[];
    expect(all).toEqual([...all].sort());
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const res = await list({ limit: 1, cursor });
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((r: { id: string }) => r.id));
      cursor = res.body.pageInfo.nextCursor ?? undefined;
    } while (cursor && seen.length <= all.length);
    expect(seen).toEqual(all);
  });
});
