import { createLogger, loadEnv } from '@propsquare/platform';
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices, type Built } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, raiseInvitationLimits, uniqueEmail, type World } from './support/world';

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
  // FIXTURE (R68): this suite creates many staff in one tenant within the hour; the limit is not under test here.
  await raiseInvitationLimits(h, w.alpha);
  await raiseInvitationLimits(h, w.beta);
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
    // A15 (R61, fix pass): a shared invitation lists shared_in_person (was awaiting_in_person before the share was recorded).
    expect(item).toMatchObject({ delivery: 'shared_in_person', version: 2 });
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

describe('R61 / OQ-461 the invitation delivery: awaiting, shared, and only while pending', () => {
  it('R61: a pending mobile invitation answers awaiting_in_person on create and in the list; the share records shared_in_person', async () => {
    const created = await send('post', '/tenant/invitations', w.alpha.admin.accessToken, {
      mobile: mobile(),
      role: 'ACCOUNTANT',
      propertyIds: [w.alpha.p1],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ status: 'pending', delivery: 'awaiting_in_person', version: 1 });
    const id = created.body.id as string;
    expect(await listed(w.alpha.admin.accessToken, id)).toMatchObject({ delivery: 'awaiting_in_person', version: 1 });
    const shared = await send('post', `/tenant/invitations/${id}/share`, w.alpha.admin.accessToken, { version: 1 });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(shared.body).toMatchObject({ invitationId: id, version: 2, delivery: 'shared_in_person' });
    expect(await listed(w.alpha.admin.accessToken, id)).toMatchObject({ delivery: 'shared_in_person', version: 2 });
  });

  it('R61: a re-issue (a second share, confirmed in the web) issues another link; the list stays shared_in_person and the first link stops working', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    const first = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 2 });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toMatchObject({ version: 3, delivery: 'shared_in_person' });
    expect(again.body.token).not.toBe(first.body.token);
    expect(await listed(w.alpha.admin.accessToken, inv.id)).toMatchObject({ delivery: 'shared_in_person', version: 3 });
    const stale = await send('post', '/invitations/otp', null, { token: first.body.token });
    expect(stale.status, JSON.stringify(stale.body)).not.toBe(200);
  });

  it('R61 / D1: a revoked or expired mobile invitation carries no delivery, whatever was recorded', async () => {
    const awaiting = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    expect((await send('post', `/tenant/invitations/${awaiting.id}/revoke`, w.alpha.admin.accessToken)).status).toBe(
      200,
    );
    const revoked = await listed(w.alpha.admin.accessToken, awaiting.id);
    expect(revoked).toMatchObject({ status: 'revoked' });
    expect(revoked).not.toHaveProperty('delivery');
    const shared = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    expect(
      (await send('post', `/tenant/invitations/${shared.id}/share`, w.alpha.admin.accessToken, { version: 1 })).status,
    ).toBe(200);
    // Fixture: the expiry moved into the past (the stored state stays shared_in_person).
    await h.db.superPool.query(`UPDATE identity.invitation SET expires_at = now() - interval '1 hour' WHERE id = $1`, [
      shared.id,
    ]);
    const expired = await listed(w.alpha.admin.accessToken, shared.id);
    expect(expired).toMatchObject({ status: 'expired' });
    expect(expired).not.toHaveProperty('delivery');
  });
});

describe('R64 m4 / OQ-396 GET /tenant/invitations/{invitationId}: the share screen reads one invitation', () => {
  it('R61: answers the invitation as the list shows it (version, delivery awaiting then shared)', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    const before = await send('get', `/tenant/invitations/${inv.id}`, w.alpha.admin.accessToken);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body).toMatchObject({ id: inv.id, status: 'pending', version: 1, delivery: 'awaiting_in_person' });
    expect(before.body).toEqual(await listed(w.alpha.admin.accessToken, inv.id));
    expect(
      (await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 })).status,
    ).toBe(200);
    const after = await send('get', `/tenant/invitations/${inv.id}?fields=version,delivery`, w.alpha.admin.accessToken);
    expect(after.body).toEqual({ id: inv.id, version: 2, delivery: 'shared_in_person' });
  });

  it('IAM-03: staff:read only (a consumer is 403); a malformed id is 404, a bad query is 400', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    expect((await send('get', `/tenant/invitations/${inv.id}`, w.alpha.consumer.accessToken)).status).toBe(403);
    // A malformed id answers 404 like a missing one (H-2, ADR-0008); an over-long `fields` is 400 VALIDATION_FAILED.
    expect((await send('get', '/tenant/invitations/not-a-uuid', w.alpha.admin.accessToken)).status).toBe(404);
    const long = await send(
      'get',
      `/tenant/invitations/${inv.id}?fields=${'x'.repeat(501)}`,
      w.alpha.admin.accessToken,
    );
    expect(long.status).toBe(400);
    expect(long.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('@isolation NFR-08 / BR-ACC-01: another tenant’s invitation is 404 NOT_FOUND, never its delivery or version', async () => {
    const inv = await invite({ mobile: mobile(), role: 'ACCOUNTANT', propertyIds: [w.alpha.p1] });
    const res = await send('get', `/tenant/invitations/${inv.id}`, w.beta.admin.accessToken);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(JSON.stringify(res.body)).not.toContain('delivery');
  });
});
