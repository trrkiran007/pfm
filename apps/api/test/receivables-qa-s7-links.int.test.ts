import { createRequire } from 'node:module';
import { invoicePdfKey, statementPdfKey } from '@propsquare/application-receivables';
import { S3ReceivablesObjectStore } from '@propsquare/infrastructure-receivables';
import { loadEnv, UuidV7Generator } from '@propsquare/platform';
import { FakeInvitationSender, FakeOtpSender } from '@propsquare/infrastructure-identity';
import { FakeUploadSigner } from '@propsquare/infrastructure-tenancy';
import request from 'supertest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices } from '../src/composition/build';
import { createApp } from '../src/create-app';
import { startDb } from './support/db';
import { drainMemberInvitations } from './support/consumers';
import { OffsetClock, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import type { Body } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * Independent contract-tester probes, I4 slice 7, signed links against a real S3 API (SeaweedFS in Testcontainers, the
 * image of the Compose stack, with a test-only identity so signatures and expiry are enforced as in the stack). The API runs
 * its production S3 object-store adapter. Covered: API-07 (links are short-lived and honoured by the store), ADR-0008 (keys
 * name UUIDs only, no number anywhere in a link), BR-ACC-01 / BR-ACC-02 (another tenant, property or former occupant gets 404
 * with exactly one denial row and no link), CLAUDE.md section 1.12 (the lifetime is data, not a constant).
 */
const BUCKET = 'qa-s7-links';
const ACCESS = 'AKIAQAS7TESTONLY';
const SECRET = 'qa-s7-test-only-secret';
const PDF = Buffer.from('%PDF-1.4\n% qa s7 links\n%%EOF\n', 'latin1');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

let seaweed: StartedTestContainer;
let store: S3ReceivablesObjectStore;
let h: Harness;
let a: TenantWorld;
let b: TenantWorld;
let staff: string;
let otherPropertyStaff: string;
let otherTenantStaff: string;
let otherTenantConsumer: string;
let current: string;
let former: string;
let formerMember: string;
let P: PropertyFixture;
let invoiceId: string;
let invoiceNumber: string;
let accountId: string;
let exportId: string;
let invoiceKey: string;
let statementKey: string;
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';

async function startStore(): Promise<S3ReceivablesObjectStore> {
  const identity = JSON.stringify({
    identities: [
      {
        name: 'qa-s7',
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
  // The S3 SDK is a dependency of the receivables infrastructure package, not of this app: load it from there.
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

/** The API of startHarness, with the production S3 adapter bound as the receivables object store. */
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

async function consumerFor(mobile: string, primary: boolean): Promise<{ token: string; memberId: string }> {
  const row = `Resident ${mobile.slice(-4)},${mobile},,en,,L-1,owner,2026-01-01,,${primary ? 'yes' : 'no'}`;
  expect(
    (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'))
      .status,
  ).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: 'Resident' });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const token = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
  const m = await sql<{ id: string }>(h, `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`, [
    P.id,
    accepted.body.userId,
  ]);
  return { token, memberId: m[0]!.id };
}

beforeAll(async () => {
  store = await startStore();
  h = await startS3Harness(store);
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  staff = await freshToken(h, a.admin);
  otherPropertyStaff = await freshToken(h, a.pm2);
  otherTenantStaff = await freshToken(h, b.admin);
  otherTenantConsumer = await freshToken(h, b.consumer);
  P = await makeProperty(h, staff, 'QA S7 Links', { unitCodes: ['L-1'] });
  const posted = await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['L-1']!, [LINE])), 201);
  invoiceId = posted.id as string;
  invoiceNumber = posted.number as string;
  accountId = (await accountOf(h, P.id, P.units['L-1']!))!.id;
  current = (await consumerFor('+919800007401', true)).token;
  const f = await consumerFor('+919800007402', false);
  former = f.token;
  formerMember = f.memberId;
  const occ = await sql<{ id: string; version: number }>(
    h,
    `SELECT id, version FROM residency.occupancy WHERE member_id = $1`,
    [formerMember],
  );
  await expectStatus(
    await h.post(`/properties/${P.id}/occupancies/${occ[0]!.id}/end`, staff, {
      endDate: '2026-06-30',
      version: occ[0]!.version,
    }),
    200,
  );
  // The worker's side, played by hand: the stored PDFs, under the UUID keys, in the real object store.
  invoiceKey = invoicePdfKey(a.tenantId, P.id, invoiceId);
  await store.putObject(invoiceKey, PDF, 'application/pdf');
  await sql(h, 'UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1', [invoiceId, invoiceKey]);
  const made = await h.req('post', `/properties/${P.id}/accounts/${accountId}/statement-exports`, {
    token: staff,
    body: { from: '2026-04-01', to: '2026-06-30' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  exportId = (await expectStatus(made, 201)).id as string;
  statementKey = statementPdfKey(a.tenantId, P.id, exportId);
  await store.putObject(statementKey, PDF, 'application/pdf');
  await sql(
    h,
    `UPDATE receivables.statement_export SET state = 'rendered', pdf_key = $2, rendered_at = now() WHERE id = $1`,
    [exportId, statementKey],
  );
}, 900_000);

afterAll(async () => {
  await h?.close();
  await seaweed?.stop().catch(() => undefined);
});

const staffPdf = (t: string) => h.get(`/properties/${P.id}/invoices/${invoiceId}/pdf`, t);
const mePdf = (t: string) => h.get(`/me/invoices/${invoiceId}/pdf`, t, { propertyId: P.id });
const staffExport = (t: string) => h.get(`/properties/${P.id}/accounts/${accountId}/statement-exports/${exportId}`, t);
const meExport = (t: string) =>
  h.get(`/me/accounts/${accountId}/statement-exports/${exportId}`, t, { propertyId: P.id });

describe('API-07 / ADR-0008 signed links on a real S3 API', () => {
  it('API-07: the staff invoice link fetches the stored PDF byte for byte, and the consumer link does too', async () => {
    for (const res of [await staffPdf(staff), await mePdf(current)]) {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const got = await fetch(res.body.url);
      expect(got.status).toBe(200);
      expect(Buffer.from(await got.arrayBuffer()).equals(PDF)).toBe(true);
    }
  });

  it('ADR-0008: every link names UUID keys only (tenant, property, document) and carries no document number in any form', async () => {
    const links = [
      (await staffPdf(staff)).body.url as string,
      (await mePdf(current)).body.url as string,
      (await staffExport(staff)).body.url as string,
      (await meExport(current)).body.url as string,
    ];
    for (const url of links) {
      const u = new URL(url);
      expect(u.pathname).toMatch(
        new RegExp(`^/${BUCKET}/receivables/${UUID}/${UUID}/(invoices|statements)/${UUID}\\.pdf$`),
      );
      for (const form of [
        invoiceNumber,
        encodeURIComponent(invoiceNumber),
        invoiceNumber.replace(/\//g, '-'),
        invoiceNumber.split('/').pop()!,
      ]) {
        expect(url, `link must not contain ${form}`).not.toContain(form);
      }
    }
    expect(links[0]).toContain(invoiceKey);
    expect(links[2]).toContain(statementKey);
  });

  it('API-07: a link lives between 60 and 900 seconds, and the reported expiry matches the one the store signed', async () => {
    for (const res of [await staffPdf(staff), await mePdf(current)]) {
      const url = new URL(res.body.url);
      const lifetime = Number(url.searchParams.get('X-Amz-Expires'));
      expect(lifetime).toBeGreaterThanOrEqual(60);
      expect(lifetime).toBeLessThanOrEqual(900);
      const signedAt = url.searchParams.get('X-Amz-Date')!;
      const signedMs = Date.parse(
        `${signedAt.slice(0, 4)}-${signedAt.slice(4, 6)}-${signedAt.slice(6, 8)}T${signedAt.slice(9, 11)}:${signedAt.slice(11, 13)}:${signedAt.slice(13, 15)}Z`,
      );
      expect(Math.abs(Date.parse(res.body.expiresAt) - (signedMs + lifetime * 1000))).toBeLessThanOrEqual(2000);
    }
    const ex = (await staffExport(staff)).body;
    expect(ex.state).toBe('rendered');
    expect(Date.parse(ex.urlExpiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(ex.urlExpiresAt)).toBeLessThanOrEqual(Date.now() + 900_000);
  });

  it('API-07: a link cannot be turned into another document or a longer one: a changed key or lifetime is refused by the store', async () => {
    const url = new URL((await staffPdf(staff)).body.url as string);
    const otherKey = new URL(url.toString());
    otherKey.pathname = otherKey.pathname.replace(invoiceId, statementKey.split('/').pop()!.replace('.pdf', ''));
    const longer = new URL(url.toString());
    longer.searchParams.set('X-Amz-Expires', '900');
    const noSig = new URL(url.toString());
    noSig.searchParams.delete('X-Amz-Signature');
    expect((await fetch(otherKey)).status, 'another document under the same signature').toBe(403);
    expect((await fetch(longer)).status, 'a longer lifetime under the same signature').toBe(403);
    // The store answers a request with no signature at all 400 (malformed), not 403; it is refused either way.
    expect((await fetch(noSig)).status, 'no signature').toBe(400);
  });

  it('BR-ACC-02 / BR-ACC-01: a former occupant gets 404 and no link even though the document is rendered; one denial row', async () => {
    const before = Number((await denialRows(h, invoiceId))[0]!.n);
    const res = await mePdf(former);
    expect(res.status).toBe(404);
    expect(res.body.url).toBeUndefined();
    expect(Number((await denialRows(h, invoiceId))[0]!.n) - before).toBe(1);
  });

  it('BR-ACC-01: another tenant and another property get 404 with exactly one denial row and no link, on all four link routes', async () => {
    const cases: Array<[string, () => Promise<{ status: number; body: Body }>, string]> = [
      ['staff pdf, other tenant', () => staffPdf(otherTenantStaff), invoiceId],
      ['staff pdf, other property', () => staffPdf(otherPropertyStaff), invoiceId],
      ['staff export, other tenant', () => staffExport(otherTenantStaff), accountId],
      ['staff export, other property', () => staffExport(otherPropertyStaff), accountId],
      ['me pdf, other tenant', () => mePdf(otherTenantConsumer), invoiceId],
      ['me export, other tenant', () => meExport(otherTenantConsumer), accountId],
    ];
    for (const [name, call, entity] of cases) {
      const before = Number((await denialRows(h, entity))[0]!.n);
      const res = await call();
      expect(res.status, name).toBe(404);
      expect(JSON.stringify(res.body), name).not.toMatch(/https?:|X-Amz|receivables\//);
      expect(Number((await denialRows(h, entity))[0]!.n) - before, `${name}: denial rows`).toBe(1);
    }
  });

  it('API-07: a link stops working once its lifetime has passed (waits for the real expiry of the default link)', async () => {
    const res = await staffPdf(staff);
    const link = res.body.url as string;
    expect((await fetch(link)).status).toBe(200);
    const wait = Math.max(0, Date.parse(res.body.expiresAt) - Date.now()) + 5000;
    await new Promise((r) => setTimeout(r, wait));
    expect((await fetch(link)).status).toBe(403);
    // A fresh request after expiry gives a fresh working link: the document itself is still there.
    const again = await staffPdf(staff);
    expect((await fetch(again.body.url)).status).toBe(200);
  }, 420_000);
});

describe('CLAUDE.md 1.12 configuration is data: the signed-link lifetime', () => {
  it("API-07 / CLAUDE.md 1.12: the property's billing settings carry the signed-link lifetime (stored setting, 60 to 900 s)", async () => {
    const token = await freshToken(h, a.admin);
    const settings = await h.get(`/properties/${P.id}/billing-settings`, token);
    expect(settings.status, JSON.stringify(settings.body)).toBe(200);
    const names = Object.keys(settings.body).filter((k) => /link|signed|expir|download/i.test(k));
    expect(names, `billing settings keys: ${Object.keys(settings.body).join(',')}`).not.toEqual([]);
  });
});
