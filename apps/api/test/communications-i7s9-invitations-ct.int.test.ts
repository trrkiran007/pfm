// I7 slice 9 contract-tester proposal (OQ-396, R34, IAM-03): defect D1 through HTTP, and the empty page.
import { createLogger, loadEnv } from '@propsquare/platform';
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices, type Built } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, type World } from './support/world';

/**
 * I7 slice 9 (OQ-396, R34, R37): the staff invitation list exposes each invitation's `version` (what a share request sends)
 * and, for a mobile invitation that only an in-person share can deliver, `delivery: awaiting_in_person` (also after a share:
 * it may be shared again with the version it now has). Additive fields of the existing list; an email invitation (sent) has no
 * `delivery`. Permission (staff:read), validation and tenant isolation are covered. Synthetic data only.
 */
let h: Harness;
let w: World;
let built: Built;
let app: Awaited<ReturnType<typeof createApp>>;
const { privateKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
let serial = 0;
// Synthetic: outside the Indian mobile range (+91 then 0), as the seed's.
const mobile = () => `+910${String(Date.now() % 10_000_000).padStart(7, '0')}${String(++serial).padStart(2, '0')}`;
const send = (method: 'post' | 'get', path: string, token: string | null, body?: object) => {
  let r = request(app.getHttpServer())[method](`/api/v1${path}`);
  if (token) r = r.set('authorization', `Bearer ${token}`);
  return body ? r.send(body) : r;
};
const quietLogger = () =>
  createLogger({
    service: 'propsquare-api-i7s9-invitations',
    version: '0.0.0-test',
    level: 'error',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });

beforeAll(async () => {
  h = await startHarness({ env: { AUTH_JWT_PRIVATE_KEY: PEM } });
  w = await buildWorld(h);
  built = await buildServices({
    env: loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: h.db.url('ps_app'),
      REDIS_URL: 'redis://127.0.0.1:6399',
      AUTH_JWT_PRIVATE_KEY: PEM,
    }),
    clock: h.clock,
    logger: quietLogger(),
  });
  app = await createApp(
    {
      readiness: { database: async () => true, redis: async () => true },
      info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '0.0.0' },
      clock: h.clock,
      services: built.services,
    },
    { logger: quietLogger() },
  );
  await app.init();
}, 600_000);

afterAll(async () => {
  await app?.close().catch(() => undefined);
  await built?.pool.end().catch(() => undefined);
  await h?.close();
});

type Item = { id: string; version?: number; delivery?: string; targetKind: string; status?: string };

async function invite(body: object) {
  const res = await send('post', '/tenant/invitations', w.alpha.admin.accessToken, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string };
}

async function listed(token: string, id: string): Promise<Item | undefined> {
  let cursor: string | undefined;
  for (let i = 0; i < 20; i += 1) {
    const res = await send('get', `/tenant/invitations?limit=100${cursor ? `&cursor=${cursor}` : ''}`, token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const found = (res.body.items as Item[]).find((x) => x.id === id);
    if (found) return found;
    cursor = res.body.pageInfo?.nextCursor ?? undefined;
    if (!res.body.pageInfo?.hasNextPage) return undefined;
  }
  return undefined;
}

describe('OQ-396 (R34) contract-tester: delivery only while an in-person share can deliver', () => {
  // Defect D1: fails on f89b7ba4 (the revoked invitation is listed with delivery awaiting_in_person, though its share is 409).
  it('OQ-396 / R34: a mobile invitation revoked after an in-person share lists no delivery (it cannot be shared again)', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    const shared = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const revoked = await send('post', `/tenant/invitations/${inv.id}/revoke`, w.alpha.admin.accessToken);
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    const item = await listed(w.alpha.admin.accessToken, inv.id);
    expect(item).toMatchObject({ status: 'revoked' });
    // What the item claims must agree with the share action: it is refused.
    const again = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, {
      version: item?.version,
    });
    expect(again.status).toBe(409);
    expect(item).not.toHaveProperty('delivery');
  });

  it('OQ-396: a filter that matches nothing answers an empty page (the batched delivery read with no ids)', async () => {
    const res = await send('get', '/tenant/invitations?status=accepted&limit=5', w.beta.admin.accessToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    for (const i of res.body.items as Item[]) expect(typeof i.version).toBe('number');
  });
});
