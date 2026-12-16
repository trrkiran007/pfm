import { createLogger, loadEnv } from '@propsquare/platform';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildServices, type Built } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { startHarness, type Harness } from './support/harness';
import { drainMemberInvitations } from './support/consumers';
import { csvPost } from './support/registry';
import { acceptInviteRaw, auditRows, buildWorld, lastCode, uniqueEmail, type World } from './support/world';

/**
 * I7 slice 5 fix pass over HTTP (owner rulings R32 M2, m7, OQ-389 and R34 M5): the API as composed by default. A mobile-only
 * invitation is never sent: it awaits an in-person share, and staff share it with a fresh token returned once (the previous token
 * stops working; permission, isolation, audit and a repeated request are covered). The email OTP is sent after the response, on
 * a bounded executor (a slow provider never holds the request). Outside development and test the API refuses to start without the
 * dedicated destination HMAC key, or with MESSAGING_EMAIL_PROVIDER=none unless the email OTP is declared disabled. Synthetic data.
 */
let h: Harness;
let w: World;
let built: Built;
let app: Awaited<ReturnType<typeof createApp>>;
const { privateKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const b64 = (n: number) => Buffer.alloc(32, n).toString('base64');
let serial = 0;
const mobile = () => `+9197${String(Date.now() % 1_000_000).padStart(6, '0')}${String(++serial).padStart(2, '0')}`;
const send = (method: 'post' | 'get', path: string, token: string | null, body?: object) => {
  let r = request(app.getHttpServer())[method](`/api/v1${path}`);
  if (token) r = r.set('authorization', `Bearer ${token}`);
  return body ? r.send(body) : r;
};
const quietLogger = () =>
  createLogger({
    service: 'propsquare-api-i7s5-fix',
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

const invitationRow = async (id: string) =>
  (
    await h.db.superPool.query<{ delivery_status: string | null; sent_at: Date | null; version: number }>(
      `SELECT delivery_status, sent_at, version FROM identity.invitation WHERE id = $1`,
      [id],
    )
  ).rows[0];
const tokenHash = async (id: string) =>
  (
    await h.db.superPool.query<{ token_hash: string }>(
      `SELECT token_hash FROM identity.invitation_token WHERE invitation_id = $1`,
      [id],
    )
  ).rows[0]?.token_hash;

async function mobileInvitation() {
  const res = await send('post', '/tenant/invitations', w.alpha.admin.accessToken, {
    mobile: mobile(),
    role: 'ACCOUNTANT',
    propertyIds: [w.alpha.p1],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; delivery?: string };
}

describe('R34 (M5) a mobile-only invitation is shared in person', () => {
  it('R34: a mobile invitation is not sent: it answers awaiting_in_person, sent_at stays null', async () => {
    const before = built.messaging!.email.sent.length;
    const inv = await mobileInvitation();
    expect(inv.delivery).toBe('awaiting_in_person');
    expect(inv.version).toBe(1);
    expect(await invitationRow(inv.id)).toMatchObject({ delivery_status: 'awaiting_in_person', sent_at: null });
    expect(built.messaging!.email.sent.length).toBe(before);
  });

  it('R34: staff share it: a fresh token returned once replaces the old one; audited without the token', async () => {
    const inv = await mobileInvitation();
    const old = await tokenHash(inv.id);
    const res = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ invitationId: inv.id, version: 2 });
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const now = await tokenHash(inv.id);
    expect(now).not.toBe(old);
    expect(now).toBe(createHash('sha256').update(res.body.token).digest('hex'));
    expect(await invitationRow(inv.id)).toMatchObject({
      delivery_status: 'shared_in_person',
      sent_at: null,
      version: 2,
    });
    const audit = await auditRows(h, `action = 'identity.invitation.shared' AND entity_id = $1`, [inv.id]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tenant_id: w.alpha.tenantId, actor_user_id: w.alpha.admin.userId });
    expect(JSON.stringify(audit[0])).not.toContain(res.body.token);
  });

  it('R34: the same request again (a stale version) is 409 VERSION_CONFLICT and issues no token', async () => {
    const inv = await mobileInvitation();
    expect(
      (await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 })).status,
    ).toBe(200);
    const after = await tokenHash(inv.id);
    const again = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 1 });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('VERSION_CONFLICT');
    expect(await tokenHash(inv.id)).toBe(after);
  });

  it('R34: without staff:update it is 403; an email invitation (sent) is 409 INVALID_STATE', async () => {
    const inv = await mobileInvitation();
    const denied = await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.frontDesk.accessToken, {
      version: 1,
    });
    expect(denied.status).toBe(403);
    const byEmail = await send('post', '/tenant/invitations', w.alpha.admin.accessToken, {
      email: uniqueEmail('i7s5fix.share'),
      role: 'ACCOUNTANT',
      propertyIds: [w.alpha.p1],
    });
    expect(byEmail.status).toBe(201);
    const refused = await send('post', `/tenant/invitations/${byEmail.body.id}/share`, w.alpha.admin.accessToken, {
      version: 1,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('INVALID_STATE');
  });

  it('@isolation R34 / NFR-08: another tenant’s administrator gets 404 and the token is unchanged', async () => {
    const inv = await mobileInvitation();
    const before = await tokenHash(inv.id);
    const res = await send('post', `/tenant/invitations/${inv.id}/share`, w.beta.admin.accessToken, { version: 1 });
    expect(res.status).toBe(404);
    expect(await tokenHash(inv.id)).toBe(before);
  });

  it('R34: a version that is not a positive whole number is 400', async () => {
    const inv = await mobileInvitation();
    expect(
      (await send('post', `/tenant/invitations/${inv.id}/share`, w.alpha.admin.accessToken, { version: 0 })).status,
    ).toBe(400);
  });
});

describe('R32 M2 the email OTP is sent after the response', () => {
  it('M2: a slow provider never holds the request; a known and an unknown address answer alike', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const started: string[] = [];
    const slow = await buildServices({
      env: loadEnv({
        NODE_ENV: 'test',
        DATABASE_URL: h.db.url('ps_app'),
        REDIS_URL: 'redis://127.0.0.1:6399',
        AUTH_JWT_PRIVATE_KEY: PEM,
      }),
      clock: h.clock,
      otpSender: {
        send: async (to) => {
          started.push(to.value);
          await gate;
        },
      },
    });
    const app2 = await createApp(
      {
        readiness: { database: async () => true, redis: async () => true },
        info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '0.0.0' },
        clock: h.clock,
        services: slow.services,
      },
      {},
    );
    await app2.init();
    try {
      const known = await request(app2.getHttpServer())
        .post('/api/v1/auth/otp/request')
        .send({ email: w.alpha.auditor.email });
      const unknown = await request(app2.getHttpServer())
        .post('/api/v1/auth/otp/request')
        .send({ email: uniqueEmail('i7s5fix.nobody') });
      expect([known.status, unknown.status]).toEqual([200, 200]);
      expect(Object.keys(known.body).sort()).toEqual(Object.keys(unknown.body).sort());
      expect(started).toContain(w.alpha.auditor.email);
    } finally {
      release();
      await app2.close().catch(() => undefined);
      await slow.pool.end().catch(() => undefined);
    }
  });
});

describe('R32 m7 / OQ-389 start-up refusals outside development and test', () => {
  const prod = (over: Record<string, string>) =>
    buildServices({
      env: loadEnv({
        DATABASE_URL: h.db.url('ps_app'),
        REDIS_URL: 'redis://127.0.0.1:6399',
        AUDIT_KEK: b64(21),
        RECEIVABLES_KEK: b64(33),
        MFA_SECRET_KEY: b64(22),
        AUTH_OTP_PEPPER: b64(23),
        AUTH_JWT_PRIVATE_KEY: PEM,
        S3_ENDPOINT: 'http://127.0.0.1:9',
        S3_ACCESS_KEY_ID: 'synthetic',
        S3_SECRET_ACCESS_KEY: 'synthetic',
        NODE_ENV: 'production',
        MESSAGING_WHATSAPP_PROVIDER: 'none',
        COMMUNICATIONS_DESTINATION_HMAC_KEY: b64(44),
        ...over,
      }),
      pool: h.db.appPool,
    });

  it('m7: without COMMUNICATIONS_DESTINATION_HMAC_KEY the API refuses to start (the key is never echoed)', async () => {
    const err = await prod({
      MESSAGING_EMAIL_PROVIDER: 'none',
      MESSAGING_EMAIL_OTP_DISABLED: 'true',
      COMMUNICATIONS_DESTINATION_HMAC_KEY: '',
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/COMMUNICATIONS_DESTINATION_HMAC_KEY/);
  });

  it('OQ-389: MESSAGING_EMAIL_PROVIDER=none refuses to start unless MESSAGING_EMAIL_OTP_DISABLED=true', async () => {
    await expect(prod({ MESSAGING_EMAIL_PROVIDER: 'none' })).rejects.toThrow(/MESSAGING_EMAIL_OTP_DISABLED/);
    const ok = await prod({ MESSAGING_EMAIL_PROVIDER: 'none', MESSAGING_EMAIL_OTP_DISABLED: 'true' });
    expect(ok.services.access).toBeDefined();
  });

  it('OQ-389: an SMTP provider without its sending settings refuses to start (no lazy build outside development and test)', async () => {
    await expect(prod({ MESSAGING_EMAIL_PROVIDER: 'smtp' })).rejects.toThrow(/SMTP/);
  });
});

describe('OQ-398 (R36) an email invitation attaches the member mobile', () => {
  const inviteMember = async (memberMobile: string, email: string) => {
    const csv =
      [
        'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
        `OQ398 Member,${memberMobile},${email},en,,,,,,`,
      ].join('\r\n') + '\r\n';
    const res = await csvPost(
      h,
      `/properties/${w.alpha.p1}/members/import?invite=true`,
      w.alpha.admin.accessToken,
      csv,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ created: 1, invitesQueued: 1 });
    await drainMemberInvitations(h);
  };
  const userRow = async (id: string) =>
    (
      await h.db.superPool.query<{ mobile: string | null; mobile_verified_at: Date | null }>(
        `SELECT mobile, mobile_verified_at FROM identity."user" WHERE id = $1`,
        [id],
      )
    ).rows[0];

  it('OQ-398: a member invited by email accepts by email, then signs in by mobile OTP as the same user; audited without the number', async () => {
    const memberMobile = mobile();
    const email = uniqueEmail('oq398');
    await inviteMember(memberMobile, email);
    const accepted = await acceptInviteRaw(h, email, { displayName: 'OQ398 Member' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const userId = accepted.body.userId as string;
    expect(await userRow(userId)).toEqual({ mobile: memberMobile, mobile_verified_at: null });

    const req = await h.post('/auth/otp/request', null, { mobile: memberMobile });
    expect(req.status).toBe(200);
    const code = await vi.waitFor(() => lastCode(h, memberMobile, 'login'));
    const verified = await h.post('/auth/otp/verify', null, {
      challengeId: req.body.challengeId,
      mobile: memberMobile,
      code,
      device: { platform: 'script', name: 'vitest' },
    });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(verified.body.userId).toBe(userId);

    const audit = await auditRows(h, `action = 'identity.user.mobile_attached' AND entity_id = $1`, [userId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tenant_id: w.alpha.tenantId, actor_user_id: userId, entity_type: 'user' });
    expect(JSON.stringify(audit[0])).not.toContain(memberMobile.slice(3));
  });

  it('OQ-398: when another user holds the mobile, the acceptance succeeds and nothing is attached', async () => {
    const held = mobile();
    const holder = await h.post('/tenant/invitations', w.alpha.admin.accessToken, {
      mobile: held,
      role: 'ACCOUNTANT',
      propertyIds: [w.alpha.p1],
    });
    expect(holder.status, JSON.stringify(holder.body)).toBe(201);
    const holderAccepted = await acceptInviteRaw(h, held, { displayName: 'OQ398 Holder' });
    expect(holderAccepted.status, JSON.stringify(holderAccepted.body)).toBe(200);

    const email = uniqueEmail('oq398-held');
    await inviteMember(held, email);
    const accepted = await acceptInviteRaw(h, email, { displayName: 'OQ398 Member' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.userId).not.toBe(holderAccepted.body.userId);
    expect(await userRow(accepted.body.userId as string)).toEqual({ mobile: null, mobile_verified_at: null });
    expect((await userRow(holderAccepted.body.userId as string))?.mobile).toBe(held);
    expect(
      await auditRows(h, `action = 'identity.user.mobile_attached' AND entity_id = $1`, [accepted.body.userId]),
    ).toHaveLength(0);
  });
});

describe('R39 / OQ-398 the kept member mobile is cleared once the invitation is accepted or revoked', () => {
  const memberMobileOf = async (email: string) =>
    (
      await h.db.superPool.query<{ id: string; m: string | null }>(
        `SELECT id, member_mobile AS m FROM identity.invitation WHERE target_value = $1`,
        [email],
      )
    ).rows[0];
  const importMember = async (memberMobile: string, email: string) => {
    const csv =
      [
        'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
        `R39 Member,${memberMobile},${email},en,,,,,,`,
      ].join('\r\n') + '\r\n';
    const res = await csvPost(
      h,
      `/properties/${w.alpha.p1}/members/import?invite=true`,
      w.alpha.admin.accessToken,
      csv,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await drainMemberInvitations(h);
  };

  it('R39: after the acceptance (and its attach attempt) the invitation no longer holds the mobile', async () => {
    const memberMobile = mobile();
    const email = uniqueEmail('r39-accept');
    await importMember(memberMobile, email);
    expect((await memberMobileOf(email))?.m).toBe(memberMobile);
    const accepted = await acceptInviteRaw(h, email, { displayName: 'R39 Member' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect((await memberMobileOf(email))?.m).toBeNull();
  });

  it('R39: a revoked invitation no longer holds the mobile', async () => {
    const email = uniqueEmail('r39-revoke');
    await importMember(mobile(), email);
    const row = await memberMobileOf(email);
    expect(row?.m).not.toBeNull();
    const revoked = await h.post(`/tenant/invitations/${row!.id}/revoke`, w.alpha.admin.accessToken, {});
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    expect((await memberMobileOf(email))?.m).toBeNull();
  });
});
