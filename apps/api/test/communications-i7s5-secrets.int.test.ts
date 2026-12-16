import { createLogger, loadEnv } from '@propsquare/platform';
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildServices, type Built } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, uniqueEmail, type TenantWorld } from './support/world';

/**
 * I7 slice 5 over HTTP (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 "Secrets", CLAUDE.md sections 10 and 11): the API as it is
 * composed by default (no sender injected) sends an email OTP and an email invitation through SecretMessageCommand: untracked,
 * after identity's commit, one hop. A tenantless OTP leaves no row; an invitation leaves one row with the destination as a keyed
 * HMAC. With synthetic secrets, no text or jsonb column of any schema and no log line holds the secret or the invited address.
 * The world is built by the standard harness (fake senders); the default-composed API shares its database and signing key.
 */
let h: Harness;
let a: TenantWorld;
let built: Built;
let app: Awaited<ReturnType<typeof createApp>>;
const lines: string[] = [];
const OTP_CODE = '907153';
let tokenSerial = 0;
const tokens: string[] = [];
const { privateKey } = generateKeyPairSync('ed25519');
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const send = (method: 'post' | 'get', path: string, token: string | null, body?: object) => {
  let r = request(app.getHttpServer())[method](`/api/v1${path}`);
  if (token) r = r.set('authorization', `Bearer ${token}`);
  return body ? r.send(body) : r;
};

beforeAll(async () => {
  h = await startHarness({ env: { AUTH_JWT_PRIVATE_KEY: PEM } });
  a = (await buildWorld(h)).alpha;
  const logger = createLogger({
    service: 'propsquare-api-i7s5',
    version: '0.0.0-test',
    level: 'debug',
    destination: new Writable({
      write(chunk: Buffer, _e, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    }),
  });
  built = await buildServices({
    env: loadEnv({
      NODE_ENV: 'test',
      DATABASE_URL: h.db.url('ps_app'),
      REDIS_URL: 'redis://127.0.0.1:6399',
      AUTH_JWT_PRIVATE_KEY: PEM,
    }),
    clock: h.clock,
    logger,
    // Synthetic secrets so the scan below can look for exact values (a CSPRNG in production).
    identityRandom: {
      otpCode: () => OTP_CODE,
      token: () => {
        const t = `SynthSecretTok${String(++tokenSerial).padStart(4, '0')}abcdefghijklmnopqrstuvwxyz`;
        tokens.push(t);
        return t;
      },
    },
  });
  app = await createApp(
    {
      readiness: { database: async () => true, redis: async () => true },
      info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '0.0.0' },
      clock: h.clock,
      services: built.services,
    },
    { logger },
  );
  await app.init();
}, 600_000);

afterAll(async () => {
  await app?.close().catch(() => undefined);
  await built?.pool.end().catch(() => undefined);
  await h?.close();
});

const emails = () => built.messaging!.email.sent;
const secretRows = (where = 'true', params: unknown[] = []) =>
  h.db.superPool.query<Record<string, unknown>>(`SELECT * FROM communications.secret_message WHERE ${where}`, params);

describe('OQ-331 / OQ-343 identity secrets through SecretMessageCommand (default composition)', () => {
  it('OQ-343: an email sign-in OTP is sent untracked with the code and leaves no secret_message row', async () => {
    const before = emails().length;
    const res = await send('post', '/auth/otp/request', null, { email: a.accountant.email });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // R32 M2: the email OTP is sent after the response, on the bounded executor.
    await vi.waitFor(() => expect(emails().length).toBeGreaterThan(before));
    const sent = emails().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: a.accountant.email });
    expect(sent[0]!.clientReference).toMatch(/^untracked-/);
    expect(sent[0]!.text).toContain(OTP_CODE);
    expect((await secretRows(`purpose = 'otp'`)).rows).toEqual([]);
  });

  it('OQ-331: an email invitation is sent once with the /invite#token= link (R32 m9); one row, the HMAC and a masked address only', async () => {
    const to = uniqueEmail('i7s5.invitee');
    const before = emails().length;
    const res = await send('post', '/tenant/invitations', a.admin.accessToken, {
      email: to,
      role: 'ACCOUNTANT',
      propertyIds: [a.p1],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const sent = emails().slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(to);
    expect(sent[0]!.clientReference).toMatch(/^untracked-/);
    const token = tokens.find((t) => sent[0]!.text.includes(t));
    expect(token, 'the link carries the issued token').toBeDefined();
    expect(sent[0]!.text).toContain(`/invite#token=${token}`);
    const rows = (await secretRows(`purpose = 'invitation' AND tenant_id = $1`, [a.tenantId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ property_id: a.p1, status: 'sent', template_key: 'identity.invitation' });
    expect(rows[0]!.destination_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows[0]).toLowerCase()).not.toContain(to.toLowerCase());
  });

  it('OQ-331: no text or jsonb column of any schema, and no log line, holds an OTP code, an invitation token or the invited address', async () => {
    const invited = emails()
      .filter((m) => m.text.includes('/invite#token='))
      .map((m) => m.to);
    const needles = [OTP_CODE, ...tokens.filter((t) => emails().some((m) => m.text.includes(t))), ...invited];
    expect(needles.length).toBeGreaterThanOrEqual(3);
    const { rows: cols } = await h.db.superPool.query<{ s: string; t: string; c: string }>(
      `SELECT c.table_schema AS s, c.table_name AS t, c.column_name AS c
         FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE t.table_type = 'BASE TABLE'
          AND c.table_schema NOT IN ('pg_catalog', 'information_schema', 'ps_migrations')
          AND c.data_type IN ('text', 'character varying', 'character', 'jsonb', 'json')`,
    );
    expect(cols.length).toBeGreaterThan(100);
    const found: string[] = [];
    for (const col of cols)
      for (const n of needles) {
        // The invited address is kept by identity's own invitation (its purpose); the scan looks for it everywhere else.
        if (invited.includes(n) && col.s === 'identity') continue;
        const { rows } = await h.db.superPool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM "${col.s}"."${col.t}" WHERE strpos("${col.c}"::text, $1) > 0`,
          [n],
        );
        if (rows[0]!.n > 0) found.push(`${col.s}.${col.t}.${col.c}`);
      }
    expect(found).toEqual([]);
    const logs = lines.join('');
    expect(logs.length).toBeGreaterThan(0);
    for (const n of needles) expect(logs.includes(n), 'a log line holds a secret or the address').toBe(false);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-343 / ADR-0018 addendum D the API destination HMAC key (mutation review)', () => {
  it('OQ-343: the row keeps HMAC-SHA-256 of "email:<address lower-cased>" under the key derived from the OTP pepper with the v1 label (the worker derives the same) (X02)', async () => {
    const { createHmac } = await import('node:crypto');
    const to = uniqueEmail('i7s5.hmac');
    const res = await send('post', '/tenant/invitations', a.admin.accessToken, {
      email: to,
      role: 'ACCOUNTANT',
      propertyIds: [a.p1],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // The local default pepper of the test composition (no AUTH_OTP_PEPPER in its env); not a secret.
    const key = createHmac('sha256', 'dev-only-pepper-not-a-secret')
      .update('propsquare/communications/secret-destination/v1')
      .digest();
    const expected = createHmac('sha256', key).update(`email:${to.toLowerCase()}`).digest('hex');
    expect((await secretRows('destination_hmac = $1', [expected])).rows).toHaveLength(1);
  });
});

describe('ADR-0018 addendum D the lazy provider email of the API (mutation review)', () => {
  it('OQ-389: a provider named without its sending settings fails closed per send (channel_not_configured, row failed), never through the local fake (X01)', async () => {
    const b2 = await buildServices({
      env: loadEnv({
        NODE_ENV: 'test',
        DATABASE_URL: h.db.url('ps_app'),
        REDIS_URL: 'redis://127.0.0.1:6399',
        AUTH_JWT_PRIVATE_KEY: PEM,
        MESSAGING_EMAIL_PROVIDER: 'smtp',
      }),
      clock: h.clock,
    });
    const app2 = await createApp(
      {
        readiness: { database: async () => true, redis: async () => true },
        info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '0.0.0' },
        clock: h.clock,
        services: b2.services,
      },
      {},
    );
    await app2.init();
    try {
      const to = uniqueEmail('i7s5.notconfigured');
      const res = await request(app2.getHttpServer())
        .post('/api/v1/tenant/invitations')
        .set('authorization', `Bearer ${a.admin.accessToken}`)
        .send({ email: to, role: 'ACCOUNTANT', propertyIds: [a.p1] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(b2.messaging?.email.sent ?? []).toEqual([]);
      const rows = (await secretRows(`purpose = 'invitation' AND tenant_id = $1 AND status = 'failed'`, [a.tenantId]))
        .rows;
      expect(rows.map((r) => r.failure_code)).toContain('channel_not_configured');
    } finally {
      await app2.close().catch(() => undefined);
      await b2.pool.end().catch(() => undefined);
    }
  });
});
