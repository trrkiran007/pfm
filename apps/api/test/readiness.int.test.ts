import type { INestApplication } from '@nestjs/common';
import { ErrorEnvelopeSchema, ReadinessResponseSchema } from '@propsquare/contracts';
import { createPool, createRedis, pingDatabase, pingRedis, type Pool, type Redis } from '@propsquare/platform';
import { SystemClock } from '@propsquare/platform';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/create-app';

let pg: StartedPostgreSqlContainer;
let rd: StartedRedisContainer;
let pool: Pool;
let redis: Redis;
let app: INestApplication;

beforeAll(async () => {
  [pg, rd] = await Promise.all([
    new PostgreSqlContainer('postgres:16-alpine').withDatabase('propsquare').start(),
    new RedisContainer('redis:7-alpine').start(),
  ]);
  pool = createPool({ connectionString: pg.getConnectionUri(), max: 2 });
  pool.on('error', () => undefined); // a stopped container emits idle-client errors
  redis = createRedis(rd.getConnectionUrl());
  redis.on('error', () => undefined);
  await new Promise<void>((resolve) => (redis.status === 'ready' ? resolve() : redis.once('ready', () => resolve())));
  app = await createApp({
    readiness: { database: () => pingDatabase(pool), redis: () => pingRedis(redis) },
    info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '0.1.0' },
    clock: new SystemClock(),
  });
  await app.init();
});

afterAll(async () => {
  await app?.close();
  redis?.disconnect();
  await pool?.end().catch(() => undefined);
  await Promise.all([pg?.stop().catch(() => undefined), rd?.stop().catch(() => undefined)]);
});

describe('API-01 readiness against real PostgreSQL and Redis', () => {
  it('API-01: ready is 200 with both dependencies up', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(200);
    expect(ReadinessResponseSchema.parse(res.body)).toEqual({
      status: 'ready',
      checks: { database: 'up', redis: 'up' },
    });
  });

  it('API-01: ready is 503 NOT_READY once PostgreSQL is stopped, while liveness stays 200', async () => {
    await pg.stop();
    const res = await request(app.getHttpServer()).get('/api/v1/health/ready').expect(503);
    expect(ErrorEnvelopeSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.error.code).toBe('NOT_READY');
    expect(res.body.error.details).toEqual([{ database: 'down', redis: 'up' }]);
    await request(app.getHttpServer()).get('/api/v1/health').expect(200);
  });
});
