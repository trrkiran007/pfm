import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { S3ReceivablesObjectStore } from '@propsquare/infrastructure-receivables';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

/**
 * I4 slice 7 worker tests: the documents go to the Compose object store's S3 API (SeaweedFS, the image of docker-compose.yml)
 * with a test-only identity, so presigned links are checked as they are in the stack. Nothing here is a real credential.
 */
const BUCKET = 'propsquare-worker-test';
const ACCESS_KEY = 'AKIAWORKERTESTONLY';
const SECRET_KEY = 'worker-test-only-secret';

export interface WorkerObjectStore {
  readonly store: S3ReceivablesObjectStore;
  stop(): Promise<void>;
}

export async function startObjectStore(): Promise<WorkerObjectStore> {
  const identity = JSON.stringify({
    identities: [
      {
        name: 'worker-test',
        credentials: [{ accessKey: ACCESS_KEY, secretKey: SECRET_KEY }],
        actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
      },
    ],
  });
  const container: StartedTestContainer = await new GenericContainer('chrislusf/seaweedfs:latest')
    .withCommand(['server', '-dir=/data', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json'])
    .withCopyContentToContainer([{ content: identity, target: '/etc/seaweedfs/s3.json' }])
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(180_000)
    .start();
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(8333)}`;
  const client = new S3Client({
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
  const store = new S3ReceivablesObjectStore({
    endpoint,
    region: 'ap-south-1',
    bucket: BUCKET,
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
  });
  return {
    store,
    async stop() {
      await container.stop().catch(() => undefined);
    },
  };
}
