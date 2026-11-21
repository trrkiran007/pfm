import { ErrorEnvelopeSchema, HealthResponseSchema, ReadinessResponseSchema } from '@propsquare/contracts';
import { FixedClock } from '@propsquare/shared-kernel';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../create-app';

const probe = { db: true, redis: true };
let app: INestApplication;
const http = () => request(app.getHttpServer());

beforeAll(async () => {
  app = await createApp({
    readiness: { database: async () => probe.db, redis: async () => probe.redis },
    info: { service: 'propsquare-api', version: '9.9.9', minClientVersion: '1.2.0' },
    clock: new FixedClock(new Date('2026-04-01T10:00:00Z')),
  });
  await app.init();
});
afterAll(async () => {
  await app.close();
});

const expectEnvelope = (body: unknown, code: string) => {
  const parsed = ErrorEnvelopeSchema.safeParse(body);
  expect(parsed.success, JSON.stringify(body)).toBe(true);
  expect((body as { error: { code: string } }).error.code).toBe(code);
};

describe('API health', () => {
  it('API-01: GET /api/v1/health returns 200 matching HealthResponseSchema', async () => {
    const res = await http().get('/api/v1/health').expect(200);
    expect(HealthResponseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body).toEqual({
      status: 'ok',
      service: 'propsquare-api',
      version: '9.9.9',
      time: '2026-04-01T10:00:00.000Z',
    });
  });

  it('API-01: GET /api/v1/health/ready returns 200 when database and redis are up', async () => {
    probe.db = true;
    probe.redis = true;
    const res = await http().get('/api/v1/health/ready').expect(200);
    expect(ReadinessResponseSchema.parse(res.body)).toEqual({
      status: 'ready',
      checks: { database: 'up', redis: 'up' },
    });
  });

  it.each([
    ['database', false, true, { database: 'down', redis: 'up' }],
    ['redis', true, false, { database: 'up', redis: 'down' }],
    ['both', false, false, { database: 'down', redis: 'down' }],
  ])('API-01: ready is 503 NOT_READY when %s is down', async (_n, db, redis, checks) => {
    probe.db = db;
    probe.redis = redis;
    const res = await http().get('/api/v1/health/ready').expect(503);
    expectEnvelope(res.body, 'NOT_READY');
    expect(res.body.error.details).toEqual([checks]);
    probe.db = true;
    probe.redis = true;
  });
});

describe('Section 11 error envelope and request id', () => {
  it('Section 11: unknown route returns 404 NOT_FOUND envelope with requestId', async () => {
    const res = await http().get('/api/v1/nope').expect(404);
    expectEnvelope(res.body, 'NOT_FOUND');
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
    expect(res.body.error.requestId).not.toBe('unknown');
  });

  it('Section 11: unversioned or wrong-prefix route is also an envelope', async () => {
    const res = await http().get('/health').expect(404);
    expectEnvelope(res.body, 'NOT_FOUND');
  });

  it('Section 10: well-formed x-request-id is echoed on header and in error envelope', async () => {
    const res = await http().get('/api/v1/health').set('x-request-id', 'trace-abc.123:x').expect(200);
    expect(res.headers['x-request-id']).toBe('trace-abc.123:x');
    const err = await http().get('/api/v1/nope').set('x-request-id', 'trace-abc.123:x').expect(404);
    expect(err.body.error.requestId).toBe('trace-abc.123:x');
  });

  it('Section 10: malformed x-request-id is replaced with a generated one', async () => {
    for (const bad of ['has space', 'a'.repeat(129), 'bad<script>']) {
      const res = await http().get('/api/v1/health').set('x-request-id', bad).expect(200);
      expect(res.headers['x-request-id']).not.toBe(bad);
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('Section 10: a request id is generated when none is sent', async () => {
    const res = await http().get('/api/v1/health').expect(200);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('API-05 client version gate', () => {
  it('API-05: version below minimum returns 426 CLIENT_UPDATE_REQUIRED', async () => {
    const res = await http().get('/api/v1/health/ready').set('x-client-version', '1.1.9').expect(426);
    expectEnvelope(res.body, 'CLIENT_UPDATE_REQUIRED');
    expect(res.body.error.details).toEqual([{ minimumVersion: '1.2.0' }]);
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('API-05: gate applies to unknown routes too (before routing)', async () => {
    const res = await http().get('/api/v1/nope').set('x-client-version', '0.0.1').expect(426);
    expectEnvelope(res.body, 'CLIENT_UPDATE_REQUIRED');
  });

  it('API-05: malformed version returns 400 VALIDATION_FAILED', async () => {
    const res = await http().get('/api/v1/health/ready').set('x-client-version', 'banana').expect(400);
    expectEnvelope(res.body, 'VALIDATION_FAILED');
  });

  it('API-05: missing header is allowed', async () => {
    await http().get('/api/v1/health/ready').expect(200);
  });

  it('API-05: equal or newer versions are allowed', async () => {
    await http().get('/api/v1/health/ready').set('x-client-version', '1.2.0').expect(200);
    await http().get('/api/v1/health/ready').set('x-client-version', '1.10.0').expect(200);
    await http().get('/api/v1/health/ready').set('x-client-version', '2.0.0-rc.1').expect(200);
  });

  it('API-05: /api/v1/health is exempt even for old or malformed versions', async () => {
    await http().get('/api/v1/health').set('x-client-version', '0.0.1').expect(200);
    await http().get('/api/v1/health').set('x-client-version', 'banana').expect(200);
  });
});
