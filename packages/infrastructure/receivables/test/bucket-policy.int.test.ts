import {
  CreateBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { invoicePdfKey, statementPdfKey } from '@propsquare/application-receivables';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3ReceivablesObjectStore } from '../src/object-store';

/**
 * I5 slice 0 (BIL-07, API-07, ADR-0008, CLAUDE.md section 11): what the Compose object store (SeaweedFS, the image of
 * docker-compose.yml, with an identity configured as the stack does) enforces of the receivables bucket policy, and what it
 * cannot. The intended production policy is infra/terraform/object-storage/receivables-bucket-policy.json (checked by its own
 * unit test); SeaweedFS does not apply bucket policies to requests, so the checks below are made on the requests themselves.
 */
const BUCKET = 'propsquare-policy-test';
const ACCESS_KEY = 'AKIAPOLICYTESTONLY';
const SECRET_KEY = 'policy-test-only-secret';
const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000c001';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-00000000c002';
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-00000000c003';
const EXPORT = '0193a1c2-7b4e-7c1d-9f00-00000000c004';
const PDF = Buffer.from('%PDF-1.4\n% policy test\n%%EOF\n', 'latin1');
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

let container: StartedTestContainer;
let endpoint: string;
let client: S3Client;
let store: S3ReceivablesObjectStore;

beforeAll(async () => {
  const identity = JSON.stringify({
    identities: [
      {
        name: 'policy-test',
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
}, 300_000);

afterAll(async () => {
  await container?.stop().catch(() => undefined);
});

describe('BIL-07 / API-07 receivables bucket: anonymous access, encryption, key shape and signed links', () => {
  it('BIL-07 / API-07: an anonymous read of a stored document is refused (public access blocked)', async () => {
    const key = invoicePdfKey(TENANT, PROPERTY, INVOICE);
    await store.putObject(key, PDF, 'application/pdf');
    const res = await fetch(`${endpoint}/${BUCKET}/${key}`);
    expect(res.status).toBe(403);
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(false);
  });

  it('BIL-07 / API-07: an anonymous listing of the bucket is refused', async () => {
    const res = await fetch(`${endpoint}/${BUCKET}?list-type=2`);
    expect(res.status).toBe(403);
  });

  it('BIL-07 / CLAUDE.md section 11 (local gap): the local store refuses SSE-S3 requests, so the local stack writes plain objects', async () => {
    // SeaweedFS cannot store an SSE-S3 object (the request fails with InternalError). The encryption control is therefore the
    // production bucket policy (DenyUnencryptedUploads) with S3_SERVER_SIDE_ENCRYPTION set; it cannot be enforced locally.
    const key = statementPdfKey(TENANT, PROPERTY, EXPORT);
    await expect(
      client.send(
        new PutObjectCommand({ Bucket: BUCKET, Key: `${key}.sse`, Body: PDF, ServerSideEncryption: 'AES256' }),
      ),
    ).rejects.toThrow();
    await store.putObject(key, PDF, 'application/pdf');
    const head = await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    expect(head.ServerSideEncryption).toBeUndefined();
  });

  it('ADR-0008 / BIL-07: every object key in the bucket is UUID-only (no invoice or receipt number in a key)', async () => {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: 'receivables/' }));
    const keys = (listed.Contents ?? []).map((o) => o.Key ?? '');
    expect(keys.length).toBeGreaterThan(0);
    const shape = new RegExp(`^receivables/${UUID}/${UUID}/(invoices|statements)/${UUID}\\.pdf$`);
    for (const k of keys) expect(k).toMatch(shape);
  });

  it('BIL-07 / API-07: a signed GET link fetches the document within its lifetime and is refused after it', async () => {
    const key = invoicePdfKey(TENANT, PROPERTY, INVOICE);
    const link = await store.presignGet(key, 1);
    expect((await fetch(link.url)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2500));
    expect((await fetch(link.url)).status).toBe(403);
  });

  it('BIL-07 / API-07: a link lifetime outside 1 to 900 seconds is refused by the adapter', async () => {
    const key = invoicePdfKey(TENANT, PROPERTY, INVOICE);
    await expect(store.presignGet(key, 901)).rejects.toThrow(/1 to 900/);
    await expect(store.presignGet(key, 0)).rejects.toThrow(/1 to 900/);
  });
});
