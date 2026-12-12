import type { INestApplication } from '@nestjs/common';
import { FakeInvitationSender, FakeOtpSender, Argon2PasswordHasher } from '@propsquare/infrastructure-identity';
import { FakeUploadSigner } from '@propsquare/infrastructure-tenancy';
import { InMemoryRateLimiter, loadEnv, UuidV7Generator, type Logger } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import request from 'supertest';
import type { Test } from 'supertest';
import { buildServices, type Built } from '../../src/composition/build';
import type { FakeCheckoutPort } from '../../src/http/fake-checkout';
import { createApp } from '../../src/create-app';
import { startDb, type TestDb } from './db';

export const TEST_PASSWORD = 'Test-Passw0rd-2026!';
export const MIN_CLIENT_VERSION = '1.2.0';
export const DEVICE = { platform: 'script' as const, name: 'vitest' };

/**
 * A clock that follows real time plus a movable offset, so tokens and timestamps stay realistic while
 * tests can jump forward (OTP expiry, invitation expiry) and back again. Same contract as FixedClock.advanceMs.
 */
export class OffsetClock implements Clock {
  private offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  advanceMs(ms: number): void {
    this.offsetMs += ms;
  }
  reset(): void {
    this.offsetMs = 0;
  }
  /** Moves the clock so that it reads `at` now (test setup; time keeps running from there). */
  setAt(at: Date): void {
    this.offsetMs = at.getTime() - Date.now();
  }
}

/** 06:00 UTC on the 20th of the current real month: a fixed day late in a month, whatever the real date (BIL-14 tests). */
export function twentiethOfThisMonth(): Date {
  const real = new Date();
  return new Date(Date.UTC(real.getUTCFullYear(), real.getUTCMonth(), 20, 6, 0, 0));
}

export interface Harness {
  readonly db: TestDb;
  readonly built: Built;
  readonly app: INestApplication;
  readonly clock: OffsetClock;
  readonly otp: FakeOtpSender;
  readonly invites: FakeInvitationSender;
  readonly uploads: FakeUploadSigner;
  readonly ids: UuidV7Generator;
  readonly server: ReturnType<INestApplication['getHttpServer']>;
  /** I5 slice 8 (OQ-101): the fake gateway's local checkout step, when the harness serves it. */
  readonly fakeCheckout?: FakeCheckoutPort | undefined;
  req(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, o?: ReqOptions): Test;
  get(path: string, token?: string | null, query?: Record<string, string | number | undefined>): Test;
  post(path: string, token?: string | null, body?: unknown): Test;
  patch(path: string, token: string | null, body?: unknown): Test;
  put(path: string, token: string | null, body?: unknown): Test;
  del(path: string, token?: string | null): Test;
  close(): Promise<void>;
}

export interface ReqOptions {
  token?: string | null | undefined;
  body?: unknown;
  query?: Record<string, string | number | undefined> | undefined;
  headers?: Record<string, string> | undefined;
}

export interface HarnessOptions {
  /** Add the in-memory 20/min/IP auth limiter (off by default so suites can sign in freely). */
  rateLimiter?: boolean;
  /** Listen on a random port (needed for the fetch-based generated client). */
  listen?: boolean;
  /** With `listen`: the port to bind (default: a random one). The browser journey picks its ports before the web build. */
  port?: number;
  /** CORS origins the API answers (the browser journey's web origin). Off unless given. */
  corsOrigins?: readonly string[];
  /** The minimum client version the API reports (API-05). The configured default is 0.0.0 (env.example). */
  minClientVersion?: string;
  /** I5 slice 6 fix: trust this many proxy hops (production trusts 1), so X-Forwarded-For names the source. Off by default. */
  trustProxy?: number;
  /** I5 slice 6 fix: the logger of the access and error log lines (a test captures them). None by default. */
  logger?: Logger;
  /** I5 slice 8 (OQ-101): serve the fake gateway's local checkout step, returning the browser only to these origins. */
  fakeCheckout?: { readonly returnOrigins: readonly string[] };
  /** I6 slice 8 fix (NFR-13): the payment metrics and alerts of the receivables services (a test captures them). */
  gatewayMonitor?: NonNullable<Parameters<typeof buildServices>[0]['gatewayMonitor']>;
  /** I7 slice 4 (OQ-333): extra environment settings (synthetic webhook settings), over the test defaults. */
  env?: Record<string, string>;
  /** I7 slice 4 (ADR-0018): the SNS signing-certificate source (a synthetic one; production fetches over HTTPS). */
  snsCertificates?: NonNullable<Parameters<typeof buildServices>[0]['snsCertificates']>;
  /** I7 slice 4 (ADR-0018): the SNS subscription confirmer (a recording fake). */
  snsSubscriptions?: NonNullable<Parameters<typeof buildServices>[0]['snsSubscriptions']>;
  /** I7 slice 4 (NFR-13): the communications metrics and alerts (a test captures them). */
  communicationsMonitor?: NonNullable<Parameters<typeof buildServices>[0]['communicationsMonitor']>;
}

/** The whole API against a throwaway PostgreSQL: production pipeline, fake senders and clock injected. */
export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const db = await startDb();
  const clock = new OffsetClock();
  const otp = new FakeOtpSender();
  const invites = new FakeInvitationSender();
  const uploads = new FakeUploadSigner();
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: db.url('ps_app'),
    REDIS_URL: 'redis://127.0.0.1:6399',
    ...(opts.env ?? {}),
  });
  const built = await buildServices({
    env,
    clock,
    otpSender: otp,
    invitationSender: invites,
    uploads,
    ...(opts.gatewayMonitor ? { gatewayMonitor: opts.gatewayMonitor } : {}),
    ...(opts.snsCertificates ? { snsCertificates: opts.snsCertificates } : {}),
    ...(opts.snsSubscriptions ? { snsSubscriptions: opts.snsSubscriptions } : {}),
    ...(opts.communicationsMonitor ? { communicationsMonitor: opts.communicationsMonitor } : {}),
  });
  const app = await createApp(
    {
      readiness: { database: async () => true, redis: async () => true },
      info: {
        service: 'propsquare-api',
        version: '0.0.0-test',
        minClientVersion: opts.minClientVersion ?? MIN_CLIENT_VERSION,
      },
      clock,
      services: built.services,
    },
    {
      ...(opts.rateLimiter ? { rateLimiter: new InMemoryRateLimiter() } : {}),
      ...(opts.corsOrigins ? { corsOrigins: opts.corsOrigins } : {}),
      ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
      ...(opts.logger ? { logger: opts.logger } : {}),
      ...(opts.fakeCheckout && built.fakeCheckout
        ? { fakeCheckout: { port: built.fakeCheckout, returnOrigins: opts.fakeCheckout.returnOrigins } }
        : {}),
    },
  );
  await app.init();
  if (opts.listen) await app.listen(opts.port ?? 0, '127.0.0.1');
  const server = app.getHttpServer();

  const req: Harness['req'] = (method, path, o = {}) => {
    let r = request(server)[method](`/api/v1${path}`);
    if (o.token) r = r.set('authorization', `Bearer ${o.token}`);
    for (const [k, v] of Object.entries(o.headers ?? {})) r = r.set(k, v);
    if (o.query) r = r.query(o.query);
    if (o.body !== undefined) r = r.send(o.body as object);
    return r;
  };
  return {
    db,
    built,
    app,
    clock,
    otp,
    invites,
    uploads,
    ids: new UuidV7Generator(),
    server,
    fakeCheckout: opts.fakeCheckout ? built.fakeCheckout : undefined,
    req,
    get: (path, token, query) => req('get', path, { token, query }),
    post: (path, token, body) => req('post', path, { token, body: body ?? {} }),
    patch: (path, token, body) => req('patch', path, { token, body: body ?? {} }),
    put: (path, token, body) => req('put', path, { token, body: body ?? {} }),
    del: (path, token) => req('delete', path, { token }),
    async close() {
      await app.close().catch(() => undefined);
      await built.pool.end().catch(() => undefined);
      await db.stop();
    },
  };
}

/** Insert a platform admin (only a privileged connection can: no API grants it, ADR-0012). */
export async function seedPlatformAdmin(h: Harness, email = 'platform.admin@example.test') {
  const id = h.ids.next();
  const hash = await new Argon2PasswordHasher().hash(TEST_PASSWORD);
  await h.db.superPool.query(
    `INSERT INTO identity."user" (id, email, email_verified_at, password_hash, display_name, status)
     VALUES ($1, $2, now(), $3, 'Platform Admin', 'active')`,
    [id, email, hash],
  );
  await h.db.superPool.query('INSERT INTO identity.platform_admin (user_id) VALUES ($1)', [id]);
  return { userId: id, email, password: TEST_PASSWORD };
}
