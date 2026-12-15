import { createLogger, loadEnv } from '@propsquare/platform';
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices, type Built } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, uniqueEmail, type World } from './support/world';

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

type Item = { id: string; version?: number; delivery?: string; targetKind: string };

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

describe('OQ-396 (R34) the staff invitation list carries delivery and version', () => {
  it('OQ-396: a mobile invitation lists delivery awaiting_in_person and its version; an email one lists only its version', async () => {
    const byMobile = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    const byEmail = await invite({
      email: uniqueEmail('i7s9.list'),
      role: 'ACCOUNTANT',
      propertyIds: [w.alpha.p1],
    });
    expect(await listed(w.alpha.admin.accessToken, byMobile.id)).toMatchObject({
      targetKind: 'mobile',
      delivery: 'awaiting_in_person',
      version: 1,
    });
    const email = await listed(w.alpha.admin.accessToken, byEmail.id);
    expect(email).toMatchObject({ targetKind: 'email', version: 1 });
    expect(email).not.toHaveProperty('delivery');
  });

  it('OQ-396: after an in-person share the list shows the new version, still shareable in person', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    const shared = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const item = await listed(w.alpha.admin.accessToken, inv.id);
    expect(item).toMatchObject({ delivery: 'awaiting_in_person', version: 2 });
    // The listed version is the one a second share sends.
    const again = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, {
      version: item?.version,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.version).toBe(3);
  });

  it('OQ-396: the list is staff:read only (a consumer is 403) and an unknown status filter is 400', async () => {
    expect((await send('get', '/tenant/invitations', w.alpha.consumer.accessToken)).status).toBe(403);
    expect((await send('get', '/tenant/invitations?status=sideways', w.alpha.admin.accessToken)).status).toBe(400);
  });

  it('@isolation OQ-396 / NFR-08: another tenant’s list never shows the invitation, its delivery or its version', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    expect(await listed(w.beta.admin.accessToken, inv.id)).toBeUndefined();
  });
});
