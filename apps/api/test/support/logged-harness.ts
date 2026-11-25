import { FakeInvitationSender, FakeOtpSender } from '@propsquare/infrastructure-identity';
import { FakeUploadSigner } from '@propsquare/infrastructure-tenancy';
import { createLogger, loadEnv, UuidV7Generator } from '@propsquare/platform';
import request from 'supertest';
import type { Test } from 'supertest';
import { Writable } from 'node:stream';
import { buildServices } from '../../src/composition/build';
import { createApp } from '../../src/create-app';
import { OffsetClock, type Harness } from './harness';
import { startDb } from './db';

/**
 * The API pipeline of `startHarness` with a real pino logger writing to memory, so a test can assert what the server
 * logged (CLAUDE.md section 10: no PII, no secrets in logs). Same production pipeline, fakes at the adapter boundary.
 */
export interface LoggedHarness extends Harness {
  /** Every log line written so far, as text. */
  readonly logs: () => string;
}

export async function startLoggedHarness(): Promise<LoggedHarness> {
  const db = await startDb();
  const clock = new OffsetClock();
  const otp = new FakeOtpSender();
  const invites = new FakeInvitationSender();
  const uploads = new FakeUploadSigner();
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  const logger = createLogger({
    service: 'propsquare-api-qa',
    version: '0.0.0-test',
    level: 'debug',
    destination: sink,
  });
  const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: db.url('ps_app'), REDIS_URL: 'redis://127.0.0.1:6399' });
  const built = await buildServices({ env, clock, otpSender: otp, invitationSender: invites, uploads, logger });
  const app = await createApp(
    {
      readiness: { database: async () => true, redis: async () => true },
      info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '1.2.0' },
      clock,
      services: built.services,
    },
    { logger },
  );
  await app.init();
  const server = app.getHttpServer();
  const req: Harness['req'] = (method, path, o = {}) => {
    let r: Test = request(server)[method](`/api/v1${path}`);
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
    req,
    get: (path, token, query) => req('get', path, { token, query }),
    post: (path, token, body) => req('post', path, { token, body: body ?? {} }),
    patch: (path, token, body) => req('patch', path, { token, body: body ?? {} }),
    put: (path, token, body) => req('put', path, { token, body: body ?? {} }),
    del: (path, token) => req('delete', path, { token }),
    logs: () => lines.join(''),
    async close() {
      await app.close().catch(() => undefined);
      await built.pool.end().catch(() => undefined);
      await db.stop();
    },
  };
}
