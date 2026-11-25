import { createRequire } from 'node:module';
import { invoicePdfKey, statementPdfKey } from '@propsquare/application-receivables';
import { S3ReceivablesObjectStore } from '@propsquare/infrastructure-receivables';
import { FakeOtpSender, FakeInvitationSender } from '@propsquare/infrastructure-identity';
import { FakeUploadSigner } from '@propsquare/infrastructure-tenancy';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb } from './support/db';
import { OffsetClock, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';
import { csvPost } from './support/registry';
import { drainMemberInvitations } from './support/consumers';
import { buildServices } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { UuidV7Generator, loadEnv } from '@propsquare/platform';
import request from 'supertest';

/**
 * I4 slice 7 fix pass 2, R1 / M5 / F1 (owner-stored setting, coordinator ruling R1): the signed-link lifetime is a stored
 * per-property setting (default 300 s, bounds 60 to 900), exposed through billing-settings. A changed setting changes the
 * expiry of the staff and the consumer links, for invoice PDFs and statement exports alike (API-07, CLAUDE.md 1.12).
 */
const BUCKET = 'i4s7fix2-links';
const ACCESS = 'AKIAFIX2TESTONLY';
const SECRET = 'fix2-test-only-secret';
const PDF = Buffer.from('%PDF-1.4\n% fix2 links\n%%EOF\n', 'latin1');

let seaweed: StartedTestContainer;
let store: S3ReceivablesObjectStore;
let h: Harness;
let a: TenantWorld;
let staff: string;
let consumer: string;
let P: PropertyFixture;
let invoiceId: string;
let accountId: string;
let exportId: string;

async function startStore(): Promise<S3ReceivablesObjectStore> {
  const identity = JSON.stringify({
    identities: [
      {
        name: 'fix2',
        credentials: [{ accessKey: ACCESS, secretKey: SECRET }],
        actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
      },
    ],
  });
  seaweed = await new GenericContainer('chrislusf/seaweedfs:latest')
    .withCommand(['server', '-dir=/data', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json'])
    .withCopyContentToContainer([{ content: identity, target: '/etc/seaweedfs/s3.json' }])
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(180_000)
    .start();
  const endpoint = `http://${seaweed.getHost()}:${seaweed.getMappedPort(8333)}`;
  const req = createRequire(require.resolve('@propsquare/infrastructure-receivables'));
  const { S3Client, CreateBucketCommand } = req('@aws-sdk/client-s3');
  const client = new S3Client({
    endpoint,
    forcePathStyle: true,
    region: 'ap-south-1',
    credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
  });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.send(new CreateBucketCommand({ Bucket: BUCKET }));
      break;
    } catch (e) {
      if (attempt >= 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return new S3ReceivablesObjectStore({
    endpoint,
    region: 'ap-south-1',
    bucket: BUCKET,
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
  });
}

async function startS3Harness(objects: S3ReceivablesObjectStore): Promise<Harness> {
  const db = await startDb();
  const clock = new OffsetClock();
  const otp = new FakeOtpSender();
  const invites = new FakeInvitationSender();
  const uploads = new FakeUploadSigner();
  const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: db.url('ps_app'), REDIS_URL: 'redis://127.0.0.1:6399' });
  const built = await buildServices({
    env,
    clock,
    otpSender: otp,
    invitationSender: invites,
    uploads,
    receivablesObjects: objects,
  });
  const app = await createApp(
    {
      readiness: { database: async () => true, redis: async () => true },
      info: { service: 'propsquare-api', version: '0.0.0-test', minClientVersion: '1.2.0' },
      clock,
      services: built.services,
    },
    {},
  );
  await app.init();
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

const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';

/** An active owner of L-1: invited by import, accepting the invite, and switched into the property. */
async function occupantFor(mobile: string): Promise<string> {
  const row = `Occupant ${mobile.slice(-4)},${mobile},,en,,L-1,owner,2026-01-01,,yes`;
  await expectStatus(
    await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'),
    200,
  );
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: 'Occupant' });
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
}

beforeAll(async () => {
  store = await startStore();
  h = await startS3Harness(store);
  const w = await buildWorld(h);
  a = w.alpha;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'Fix2 Links', { unitCodes: ['L-1'] });
  consumer = await occupantFor('+919800007501');
  const posted = await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['L-1']!, [LINE])), 201);
  invoiceId = posted.id as string;
  accountId = (await accountOf(h, P.id, P.units['L-1']!))!.id;
  const key = invoicePdfKey(a.tenantId, P.id, invoiceId);
  await store.putObject(key, PDF, 'application/pdf');
  await sql(h, 'UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1', [invoiceId, key]);
  const made = await h.req('post', `/properties/${P.id}/accounts/${accountId}/statement-exports`, {
    token: staff,
    body: { from: '2026-04-01', to: '2026-06-30' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  exportId = (await expectStatus(made, 201)).id as string;
  const skey = statementPdfKey(a.tenantId, P.id, exportId);
  await store.putObject(skey, PDF, 'application/pdf');
  await sql(
    h,
    `UPDATE receivables.statement_export SET state = 'rendered', pdf_key = $2, rendered_at = now() WHERE id = $1`,
    [exportId, skey],
  );
}, 900_000);

afterAll(async () => {
  await h?.close();
  await seaweed?.stop().catch(() => undefined);
});

const lifetimeOf = (url: string) => Number(new URL(url).searchParams.get('X-Amz-Expires'));

describe('R1 / API-07 the signed-link lifetime is a stored setting', () => {
  it('API-07: billing settings carry signedLinkSeconds, 300 by default', async () => {
    const res = await h.get(`/properties/${P.id}/billing-settings`, staff);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.signedLinkSeconds).toBe(300);
  });

  it('API-07: the setting is validated: 59 and 901 are 400 VALIDATION_FAILED, and nothing is stored', async () => {
    for (const bad of [59, 901]) {
      const res = await h.patch(`/properties/${P.id}/billing-settings`, staff, { version: 1, signedLinkSeconds: bad });
      expect(res.status, String(bad)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    const after = await h.get(`/properties/${P.id}/billing-settings`, staff);
    expect(after.body.signedLinkSeconds).toBe(300);
  });

  it('API-07: a changed setting changes the lifetime of the staff and the consumer links (invoice PDF and statement export)', async () => {
    const changed = await h.patch(`/properties/${P.id}/billing-settings`, staff, {
      version: (await h.get(`/properties/${P.id}/billing-settings`, staff)).body.version,
      signedLinkSeconds: 120,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.signedLinkSeconds).toBe(120);

    const staffPdf = await h.get(`/properties/${P.id}/invoices/${invoiceId}/pdf`, staff);
    const mePdf = await h.get(`/me/invoices/${invoiceId}/pdf`, consumer, { propertyId: P.id });
    const staffExport = await h.get(`/properties/${P.id}/accounts/${accountId}/statement-exports/${exportId}`, staff);
    const meExport = await h.get(`/me/accounts/${accountId}/statement-exports/${exportId}`, consumer, {
      propertyId: P.id,
    });
    for (const res of [staffPdf, mePdf, staffExport, meExport]) expect(res.status, JSON.stringify(res.body)).toBe(200);
    for (const res of [staffPdf, mePdf, staffExport, meExport]) expect(lifetimeOf(res.body.url)).toBe(120);
  });
});
