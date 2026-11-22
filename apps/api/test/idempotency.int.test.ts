import 'reflect-metadata';
import {
  Body,
  Controller,
  Inject,
  Module,
  Param,
  Post,
  Res,
  type DynamicModule,
  type INestApplication,
} from '@nestjs/common';
import { APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { abortable, idempotentWrite, type IdempotentResponse } from '@propsquare/application-kernel';
import { ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import {
  appendOutboxEvent,
  PgIdempotencyLedger,
  SystemClock,
  UuidV7Generator,
  withTenantTransaction,
  type Pool,
} from '@propsquare/platform';
import type { Response } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorEnvelopeFilter } from '../src/http/error-envelope.filter';
import { CurrentActor } from '../src/http/decorators';
import { Idempotent, IdempotencyInterceptor, IdempotencyKey, type BoundIdempotency } from '../src/http/idempotency';
import { setActor } from '../src/http/request-context';
import { unwrap } from '../src/http/result';
import { startDb, type TestDb } from './support/db';

const PROBE = Symbol('PROBE');
const USER_1 = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const USER_2 = '0193a1c2-7b4e-7c1d-9f00-0000000000d2';
const TENANT_A = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const TENANT_B = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const RETENTION_MS = 24 * 3600 * 1000;

/**
 * The test-only "context": one idempotent write whose effect is an outbox event of the property registry schema,
 * so the effect and the key claim are proven to share one transaction (ADR-0007). No business behaviour is added.
 */
class ProbeWrites {
  private readonly ids = new UuidV7Generator();
  private readonly clock = new SystemClock();
  constructor(private readonly pool: Pool) {}

  record(
    actor: Actor,
    idem: BoundIdempotency,
    body: Record<string, unknown>,
  ): Promise<Result<IdempotentResponse<unknown>, DomainError>> {
    const tenantId = actor.activeTenantId as string;
    return abortable(async () =>
      ok(
        await withTenantTransaction(this.pool, { tenantId }, async ({ client }) =>
          idempotentWrite(
            new PgIdempotencyLedger(client, { schema: 'property_registry', retentionMs: RETENTION_MS }),
            { key: idem.key, tenantId, actorId: actor.userId, requestHash: idem.requestHash, now: this.clock.now() },
            async () => {
              const aggregateId = this.ids.next();
              await appendOutboxEvent(
                client,
                'property_registry',
                {
                  type: 'property-registry.probe.recorded.v1',
                  tenantId,
                  propertyId: null,
                  aggregateId,
                  payload: { name: String(body.name ?? '') },
                },
                { ids: this.ids, clock: this.clock },
              );
              return { status: 201, body: { id: aggregateId, name: String(body.name ?? '') } };
            },
          ),
        ),
      ),
    );
  }
}

@Controller('probe')
class ProbeController {
  constructor(@Inject(PROBE) private readonly writes: ProbeWrites) {}

  @Post('writes')
  @Idempotent()
  async write(
    @Body() body: Record<string, unknown>,
    @IdempotencyKey() idem: BoundIdempotency,
    @CurrentActor() actor: Actor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = unwrap(await this.writes.record(actor, idem, body));
    res.status(r.status);
    return r.body;
  }

  /** A marked route with a path parameter: the same key on another item is a different request (M1). */
  @Post('items/:itemId/writes')
  @Idempotent()
  async writeOn(
    @Param('itemId') itemId: string,
    @Body() body: Record<string, unknown>,
    @IdempotencyKey() idem: BoundIdempotency,
    @CurrentActor() actor: Actor,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = unwrap(await this.writes.record(actor, { ...idem }, { ...body, itemId }));
    res.status(r.status);
    return r.body;
  }

  @Post('plain')
  plain(@Body() body: Record<string, unknown>) {
    return { echoed: body.name ?? null };
  }
}

@Module({})
class ProbeModule {
  static forRoot(writes: ProbeWrites): DynamicModule {
    return {
      module: ProbeModule,
      controllers: [ProbeController],
      providers: [
        { provide: PROBE, useValue: writes },
        { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
      ],
    };
  }
}

let db: TestDb;
let app: INestApplication;
let server: ReturnType<INestApplication['getHttpServer']>;

beforeAll(async () => {
  db = await startDb();
  const module = ProbeModule.forRoot(new ProbeWrites(db.appPool));
  app = await NestFactory.create(module, { logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new ErrorEnvelopeFilter());
  // Stand-in for AuthGuard: the actor comes from test headers, the production guard is covered elsewhere.
  app.use((req: Parameters<typeof setActor>[0], _res: unknown, next: () => void) => {
    const userId = req.header('x-test-user');
    const tenantId = req.header('x-test-tenant');
    if (userId)
      setActor(req, {
        userId,
        sessionId: 's',
        isPlatformAdmin: false,
        activeTenantId: tenantId ?? null,
        activePropertyId: null,
        grants: [],
      });
    next();
  });
  await app.init();
  server = app.getHttpServer();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

const write = (user: string, tenant: string, key: string | undefined, body: Record<string, unknown>) => {
  let r = request(server).post('/api/probe/writes').set('x-test-user', user).set('x-test-tenant', tenant).send(body);
  if (key !== undefined) r = r.set('Idempotency-Key', key);
  return r;
};

async function recordedEvents(tenantId: string): Promise<number> {
  const r = await db.superPool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM property_registry.outbox_event WHERE tenant_id = $1 AND type = 'property-registry.probe.recorded.v1'`,
    [tenantId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

describe('ADR-0007 Idempotency-Key on a marked route (HTTP)', () => {
  it('ADR-0007: Given a marked route, When the key is missing, Then 400 IDEMPOTENCY_KEY_REQUIRED and nothing is written', async () => {
    const before = await recordedEvents(TENANT_A);
    const res = await write(USER_1, TENANT_A, undefined, { name: 'no-key' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(await recordedEvents(TENANT_A)).toBe(before);
  });

  it('ADR-0007: Given a malformed key, When sent, Then 400 IDEMPOTENCY_KEY_INVALID', async () => {
    const res = await write(USER_1, TENANT_A, 'short key', { name: 'bad-key' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
  });

  it('ADR-0007: Given a new key, When repeated with the same payload, Then the first 201 is replayed and the effect is written once', async () => {
    const key = 'http-replay-0000000001';
    const before = await recordedEvents(TENANT_A);
    const first = await write(USER_1, TENANT_A, key, { name: 'alpha' });
    expect(first.status).toBe(201);
    const again = await write(USER_1, TENANT_A, key, { name: 'alpha' });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect((await recordedEvents(TENANT_A)) - before).toBe(1);
  });

  it('ADR-0007: Given a completed key, When sent with another payload, Then 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const key = 'http-reused-0000000002';
    await write(USER_1, TENANT_A, key, { name: 'beta' });
    const res = await write(USER_1, TENANT_A, key, { name: 'beta-changed' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('M1 / ADR-0007: Given a key used on item A, When the same key and body are sent for item B, Then 422 IDEMPOTENCY_KEY_REUSED and nothing is replayed', async () => {
    const key = 'http-m1-path-param-0004';
    const post = (item: string, name: string) =>
      request(server)
        .post(`/api/probe/items/${item}/writes`)
        .set('x-test-user', USER_1)
        .set('x-test-tenant', TENANT_A)
        .set('Idempotency-Key', key)
        .send({ name });
    const itemA = '0193a1c2-7b4e-7c1d-9f00-00000000001a';
    const itemB = '0193a1c2-7b4e-7c1d-9f00-00000000001b';
    const first = await post(itemA, 'same');
    expect(first.status).toBe(201);
    const other = await post(itemB, 'same');
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const replayA = await post(itemA, 'same');
    expect(replayA.status).toBe(201);
    expect(replayA.body).toEqual(first.body);
  });

  it('ADR-0007: Given one key used by another user of the same tenant, Then keys are scoped per actor and the write proceeds', async () => {
    const key = 'http-actor-scope-003';
    await write(USER_1, TENANT_A, key, { name: 'gamma' });
    const other = await write(USER_2, TENANT_A, key, { name: 'gamma' });
    expect(other.status).toBe(201);
    expect(other.body.name).toBe('gamma');
  });

  it('ADR-0007: Given one key used in another tenant, Then the key is scoped per tenant and the write proceeds', async () => {
    const key = 'http-tenant-scope-0004';
    await write(USER_1, TENANT_A, key, { name: 'delta' });
    const other = await write(USER_1, TENANT_B, key, { name: 'delta' });
    expect(other.status).toBe(201);
  });

  it('ADR-0007: Given a route not marked idempotent, When called without a key, Then it is served and no key is required', async () => {
    const res = await request(server).post('/api/probe/plain').send({ name: 'eps' });
    expect(res.status).toBe(201);
    expect(res.body.echoed).toBe('eps');
  });

  it('ADR-0007 @concurrency: Given ten parallel requests with one key over HTTP, Then one effect is written and every response is the same', async () => {
    const key = 'http-parallel-000000005';
    const before = await recordedEvents(TENANT_A);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => write(USER_1, TENANT_A, key, { name: 'zeta' })),
    );
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect((await recordedEvents(TENANT_A)) - before).toBe(1);
    for (const r of responses) expect(r.body).toEqual(responses[0]?.body);
  }, 120_000);
});
