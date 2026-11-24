import { invoicePdfKey } from '@propsquare/application-receivables';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3ReceivablesObjectStore } from '../src/object-store';

/**
 * I4 slice 7 (BIL-07, API-07): the receivables object store is the S3 API of the Compose object store (SeaweedFS's S3
 * gateway, the same image as docker-compose.yml). Objects are written under UUID keys and read back through signed GET links
 * whose lifetime is honoured by the store itself.
 */
const BUCKET = 'propsquare-test';
const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000b001';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-00000000b002';
const INVOICE = '0193a1c2-7b4e-7c1d-9f00-00000000b003';
const PDF = Buffer.from('%PDF-1.4\n% invoice bytes\n%%EOF\n', 'latin1');

const S3_IDENTITY = JSON.stringify({
  identities: [
    {
      name: 'receivables-test',
      credentials: [{ accessKey: 'AKIATESTONLY', secretKey: 'test-only-secret' }],
      actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
    },
  ],
});

let container: StartedTestContainer;
let store: S3ReceivablesObjectStore;

async function createBucket(endpoint: string): Promise<void> {
  const s3 = new S3Client({
    endpoint,
    forcePathStyle: true,
    region: 'ap-south-1',
    credentials: { accessKeyId: 'AKIATESTONLY', secretAccessKey: 'test-only-secret' },
  });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
      return;
    } catch (e) {
      if (attempt >= 60) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

beforeAll(async () => {
  // A test-only identity, as the Compose stack configures one: without an identity SeaweedFS does not check presigned
  // signatures or their expiry (observed: an expired link answered 200), so the expiry test needs the identity.
  container = await new GenericContainer('chrislusf/seaweedfs:latest')
    .withCommand(['server', '-dir=/data', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json'])
    .withCopyContentToContainer([{ content: S3_IDENTITY, target: '/etc/seaweedfs/s3.json' }])
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(180_000)
    .start();
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(8333)}`;
  await createBucket(endpoint);
  store = new S3ReceivablesObjectStore({
    endpoint,
    region: 'ap-south-1',
    bucket: BUCKET,
    accessKeyId: 'AKIATESTONLY',
    secretAccessKey: 'test-only-secret',
  });
}, 300_000);

afterAll(async () => {
  await container?.stop();
});

describe('BIL-07 receivables object store (S3 API, UUID keys, signed GET links)', () => {
  it('BIL-07: a PDF put under its invoice key reads back byte for byte', async () => {
    const key = invoicePdfKey(TENANT, PROPERTY, INVOICE);
    await store.putObject(key, PDF, 'application/pdf');
    expect((await store.read(key)).equals(PDF)).toBe(true);
  });

  it('BIL-07 / API-07: a signed GET link carries its lifetime and fetches the object while it is valid', async () => {
    const key = invoicePdfKey(TENANT, PROPERTY, INVOICE);
    const link = await store.presignGet(key, 300);
    expect(link.url).toContain('X-Amz-Expires=300');
    expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now() + 290_000);
    const res = await fetch(link.url);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
  });

  it('BIL-07 / API-07: a signed GET link stops working once its lifetime has passed', async () => {
    const key = invoicePdfKey(TENANT, PROPERTY, INVOICE);
    const link = await store.presignGet(key, 1);
    await new Promise((r) => setTimeout(r, 2500));
    const res = await fetch(link.url);
    expect(res.status).toBe(403);
  });
});
