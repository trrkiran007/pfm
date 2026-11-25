import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, type World } from './support/world';

/**
 * API-08 (I4 slice 0 review, m6): a forged cursor is client input. It never produces a server error, on any
 * cursor-paged operation of the committed OpenAPI document, so a list added later is covered without editing this file.
 */
interface Operation {
  readonly parameters?: readonly { readonly name?: string }[];
}
const document = JSON.parse(
  readFileSync(join(__dirname, '../../../packages/contracts/openapi/openapi.json'), 'utf8'),
) as { paths: Record<string, { get?: Operation }> };
const PAGED = Object.entries(document.paths)
  .filter(([, ops]) => ops.get?.parameters?.some((p) => p.name === 'cursor'))
  .map(([path]) => path.replace('/api/v1', ''));

const encode = (value: string) => Buffer.from(value).toString('base64url');
const NUL = String.fromCharCode(0);
const FORGED = {
  text: encode('x'),
  jsonPair: encode(JSON.stringify(['x', 'y'])),
  jsonBadId: encode(JSON.stringify(['2026-11-22T10:00:00.000Z', 'y'])),
  jsonBadTime: encode(JSON.stringify(['2026-02-31T10:00:00.000Z', '01936f00-0000-7000-8000-000000000001'])),
  jsonNul: encode(JSON.stringify([`a${NUL}b`, '01936f00-0000-7000-8000-000000000001'])),
  nulPair: encode(`x${NUL}y`),
  pipeBadId: encode(`2026-11-22T10:00:00.000Z|${'-'.repeat(36)}`),
  pipeBadTime: encode('2026-02-31T10:00:00.000Z|01936f00-0000-7000-8000-000000000001'),
};

let h: Harness;
let w: World;
let amenityId: string;
let blackoutId: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  const { p1, pm } = w.alpha;
  const amenity = await h
    .post(`/properties/${p1}/amenities`, pm.accessToken, {
      name: 'Cursor Court',
      category: 'Sports court',
      mode: 'exclusive',
    })
    .expect(201);
  amenityId = amenity.body.id as string;
  const blackout = await h
    .post(`/properties/${p1}/amenities/${amenityId}/blackouts`, pm.accessToken, {
      startsAt: '2030-01-06T02:30:00.000Z',
      endsAt: '2030-01-06T05:30:00.000Z',
      reason: 'Cursor sweep',
    })
    .expect(201);
  blackoutId = blackout.body.id as string;
}, 240_000);

afterAll(async () => {
  await h?.close();
});

describe('API-08 forged cursors', () => {
  it.each(PAGED)('API-08: Given a forged cursor, When GET %s, Then it is never a server error', async (path) => {
    const { admin, consumer, p1 } = w.alpha;
    const url = path.replace('{propertyId}', p1).replace('{amenityId}', amenityId).replace('{blackoutId}', blackoutId);
    const token = path.startsWith('/platform')
      ? w.platformToken
      : path.startsWith('/me/')
        ? consumer.accessToken
        : admin.accessToken;
    const statuses: Record<string, number> = {};
    for (const [name, cursor] of Object.entries(FORGED)) statuses[name] = (await h.get(url, token, { cursor })).status;
    const serverErrors = Object.entries(statuses).filter(([, status]) => status >= 500);
    expect(serverErrors, JSON.stringify(statuses)).toEqual([]);
    expect(
      Object.values(statuses).every((status) => status === 200 || status === 400),
      JSON.stringify(statuses),
    ).toBe(true);
  });
});
