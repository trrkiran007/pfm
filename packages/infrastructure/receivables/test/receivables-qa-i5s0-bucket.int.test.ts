import {
  CreateBucketCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { invoicePdfKey, statementPdfKey } from '@propsquare/application-receivables';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3ReceivablesObjectStore } from '../src/object-store';

/**
 * QA probes of I5 slice 0 (BIL-07, API-07, ADR-0008, CLAUDE.md sections 7 and 11): the receivables bucket on the Compose object
 * store (SeaweedFS) refuses anonymous reads, listing, writes and deletes; signed links work inside their lifetime only and only for
 * their own key; keys are UUID-only; and the intended production policy parses to what the writer claims, with no grant at all.
 */
const BUCKET = 'propsquare-qa-bucket';
const ACCESS_KEY = 'AKIAQABUCKETTESTONLY';
const SECRET_KEY = 'qa-bucket-test-only-secret';
const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000d001';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-00000000d002';
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-00000000d003';
const OTHER = '0193a1c2-7b4e-7c1d-9f00-00000000d004';
const PDF = Buffer.from('%PDF-1.4\n% qa bucket\n%%EOF\n', 'latin1');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

let container: StartedTestContainer;
let endpoint: string;
let client: S3Client;
let store: S3ReceivablesObjectStore;

beforeAll(async () => {
  const identity = JSON.stringify({
    identities: [
      {
        name: 'qa-bucket',
        credentials: [{ accessKey: ACCESS_KEY, secretKey: SECRET_KEY }],
        actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
      },
    ],
  });
  container = await new GenericContainer('chrislusf/seaweedfs:latest')
    .withCommand(['server', '-dir=/data', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json'])
    .withCopyContentToContainer([{ content: identity, target: '/etc/seaweedfs/s3.json' }])
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(180_000)
    .start();
  endpoint = `http://${container.getHost()}:${container.getMappedPort(8333)}`;
  client = new S3Client({
    endpoint,
    forcePathStyle: true,
    region: 'ap-south-1',
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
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
  store = new S3ReceivablesObjectStore({
    endpoint,
    region: 'ap-south-1',
    bucket: BUCKET,
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
  });
  await store.putObject(invoicePdfKey(TENANT, PROPERTY, INVOICE), PDF, 'application/pdf');
  await store.putObject(
    invoicePdfKey(TENANT, PROPERTY, OTHER),
    Buffer.from('%PDF-1.4\n% other\n%%EOF\n', 'latin1'),
    'application/pdf',
  );
}, 300_000);

afterAll(async () => {
  await container?.stop().catch(() => undefined);
});

const key = () => invoicePdfKey(TENANT, PROPERTY, INVOICE);

describe('BIL-07 / API-07 probe 6: anonymous access to the bucket', () => {
  it('BIL-07 / API-07: anonymous HEAD, GET, ranged GET, list (v1, v2, uploads, versions), PUT and DELETE are all refused and change nothing', async () => {
    const url = `${endpoint}/${BUCKET}/${key()}`;
    const refused = async (res: Response) => {
      expect([401, 403]).toContain(res.status);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(PDF)).toBe(false);
    };
    await refused(await fetch(url));
    await refused(await fetch(url, { method: 'HEAD' }));
    await refused(await fetch(url, { headers: { Range: 'bytes=0-7' } }));
    for (const q of [
      '',
      '?list-type=2',
      '?list-type=2&prefix=receivables/',
      '?uploads',
      '?versions',
      '?acl',
      '?policy',
    ])
      await refused(await fetch(`${endpoint}/${BUCKET}${q}`));
    await refused(await fetch(`${endpoint}/${BUCKET}/anon-write.pdf`, { method: 'PUT', body: PDF }));
    await refused(await fetch(url, { method: 'DELETE' }));
    await refused(await fetch(endpoint)); // service-level bucket listing
    expect((await store.read(key())).equals(PDF)).toBe(true);
    await expect(client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: 'anon-write.pdf' }))).rejects.toThrow();
  });

  it('BIL-07 / API-07: a request signed with the wrong secret is refused', async () => {
    const bad = new S3Client({
      endpoint,
      forcePathStyle: true,
      region: 'ap-south-1',
      credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: 'not-the-secret' },
    });
    await expect(bad.send(new ListObjectsV2Command({ Bucket: BUCKET }))).rejects.toThrow();
    await expect(bad.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key() }))).rejects.toThrow();
  });
});

describe('BIL-07 / API-07 probe 6: signed links', () => {
  it('BIL-07 / API-07: a signed link works inside its lifetime and not after it (link of 3 s: valid at 1 s, refused at 5 s), repeatably', async () => {
    const link = await store.presignGet(key(), 3);
    expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(3000);
    expect(new URL(link.url).searchParams.get('X-Amz-Expires')).toBe('3');
    await new Promise((r) => setTimeout(r, 1000));
    const ok = await fetch(link.url);
    expect(ok.status).toBe(200);
    expect(Buffer.from(await ok.arrayBuffer()).equals(PDF)).toBe(true);
    expect((await fetch(link.url)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 4000));
    expect((await fetch(link.url)).status).toBe(403);
  });

  it('BIL-07 / API-07 / ADR-0008: a signed link cannot be bent to another key, another method or a longer lifetime', async () => {
    const link = await store.presignGet(key(), 60);
    const u = new URL(link.url);
    const otherKey = new URL(link.url);
    otherKey.pathname = otherKey.pathname.replace(INVOICE, OTHER);
    expect((await fetch(otherKey)).status).toBe(403);
    const longer = new URL(link.url);
    longer.searchParams.set('X-Amz-Expires', '86400');
    expect((await fetch(longer)).status).toBe(403);
    const asPut = await fetch(u, { method: 'PUT', body: PDF });
    expect(asPut.status).toBe(403);
    const asDelete = await fetch(u, { method: 'DELETE' });
    expect(asDelete.status).toBe(403);
    const asBucketList = new URL(link.url);
    asBucketList.pathname = `/${BUCKET}`;
    expect((await fetch(asBucketList)).status).toBe(403);
    expect((await store.read(key())).equals(PDF)).toBe(true);
  });

  it('BIL-07 / API-07: the adapter refuses lifetimes of 0, negative, fractional, NaN and above 900 seconds, and accepts the edges 1 and 900', async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 901, 86_400, Number.POSITIVE_INFINITY])
      await expect(store.presignGet(key(), bad), String(bad)).rejects.toThrow(/1 to 900/);
    await expect(store.presignGet(key(), 1)).resolves.toBeDefined();
    await expect(store.presignGet(key(), 900)).resolves.toBeDefined();
  });
});

describe('ADR-0008 / BIL-07 probe 6: keys are UUID-only', () => {
  it('ADR-0008: the key builders name only UUIDs for any ids, and every key in the bucket has that shape', async () => {
    const shape = new RegExp(`^receivables/${UUID}/${UUID}/(invoices|statements)/${UUID}\\.pdf$`);
    for (let i = 0; i < 25; i += 1) {
      const [t, p, d] = [randomUUID(), randomUUID(), randomUUID()];
      expect(invoicePdfKey(t, p, d)).toMatch(shape);
      expect(statementPdfKey(t, p, d)).toMatch(shape);
    }
    const listed = await client.send(new ListObjectsV2Command({ Bucket: BUCKET }));
    const keys = (listed.Contents ?? []).map((o) => o.Key ?? '');
    expect(keys.length).toBeGreaterThanOrEqual(2);
    for (const k of keys) expect(k).toMatch(shape);
    // A link is a path of the same key: no number can be in a URL either.
    const link = await store.presignGet(key(), 60);
    expect(new URL(link.url).pathname).toBe(`/${BUCKET}/${key()}`);
  });
});

describe('BIL-07 / NFR-08 probe 6: the intended production policy document', () => {
  const POLICY_PATH = resolve(__dirname, '../../../../infra/terraform/object-storage/receivables-bucket-policy.json');
  type Stmt = {
    Sid: string;
    Effect: string;
    Principal: unknown;
    Action: string | string[];
    Resource: string | string[];
    Condition: Record<string, Record<string, string>>;
  };
  const doc = JSON.parse(readFileSync(POLICY_PATH, 'utf8')) as { Version: string; Statement: Stmt[] };
  const list = (v: string | string[]) => (Array.isArray(v) ? v : [v]);
  const byId = (sid: string) => doc.Statement.find((s) => s.Sid === sid)!;

  it('BIL-07: exactly the three claimed statements exist, all Deny, unique Sids, no Allow, no NotPrincipal/NotAction/NotResource', () => {
    expect(doc.Version).toBe('2012-10-17');
    expect(doc.Statement.map((s) => s.Sid)).toEqual([
      'DenyInsecureTransport',
      'DenyAnonymousReadAndList',
      'DenyUnencryptedUploads',
    ]);
    for (const s of doc.Statement) {
      expect(s.Effect).toBe('Deny');
      expect(Object.keys(s).sort()).toEqual(['Action', 'Condition', 'Effect', 'Principal', 'Resource', 'Sid']);
      for (const a of list(s.Action)) expect(a).toMatch(/^s3:([A-Za-z]+|\*)$/);
    }
  });

  it('BIL-07 / API-07: TLS-only denies every action on the bucket and its objects when SecureTransport is false', () => {
    const s = byId('DenyInsecureTransport');
    expect(list(s.Action)).toEqual(['s3:*']);
    expect(list(s.Resource).sort()).toEqual(['arn:aws:s3:::BUCKET_NAME', 'arn:aws:s3:::BUCKET_NAME/*']);
    expect(s.Condition).toEqual({ Bool: { 'aws:SecureTransport': 'false' } });
  });

  it('BIL-07 / API-07: anonymous read and list are denied on the bucket and objects, keyed on a missing principal ARN', () => {
    const s = byId('DenyAnonymousReadAndList');
    expect(list(s.Action).sort()).toEqual(['s3:GetObject', 's3:ListBucket']);
    expect(list(s.Resource).sort()).toEqual(['arn:aws:s3:::BUCKET_NAME', 'arn:aws:s3:::BUCKET_NAME/*']);
    expect(s.Condition).toEqual({ Null: { 'aws:PrincipalArn': 'true' } });
  });

  it('CLAUDE.md 11: an upload without server-side encryption is denied, on objects only', () => {
    const s = byId('DenyUnencryptedUploads');
    expect(list(s.Action)).toEqual(['s3:PutObject']);
    expect(list(s.Resource)).toEqual(['arn:aws:s3:::BUCKET_NAME/*']);
    expect(s.Condition).toEqual({ Null: { 's3:x-amz-server-side-encryption': 'true' } });
  });

  it('NFR-08: no statement grants anything, so the wildcard principal appears only in denials and the policy opens no access by itself', () => {
    expect(doc.Statement.filter((s) => s.Effect !== 'Deny')).toEqual([]);
    expect(JSON.stringify(doc)).not.toMatch(/\d{12}/); // no account id
  });

  it('BIL-07: substituting the bucket name leaves every resource a valid bucket or object ARN', () => {
    const text = JSON.stringify(doc).replaceAll('BUCKET_NAME', 'propsquare-prod-docs');
    const parsed = JSON.parse(text) as typeof doc;
    for (const s of parsed.Statement)
      for (const r of list(s.Resource)) expect(r).toMatch(/^arn:aws:s3:::propsquare-prod-docs(\/\*)?$/);
  });
});
