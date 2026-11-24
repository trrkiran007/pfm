import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ReceivablesObjectStore } from '@propsquare/application-receivables';

export interface ReceivablesS3Config {
  /** Omitted for AWS; set for the Compose object store and Akamai Object Storage (ADR-0009). */
  readonly endpoint?: string | undefined;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId?: string | undefined;
  readonly secretAccessKey?: string | undefined;
}

/**
 * BIL-07 / BIL-13 / API-07: the receivables documents in the S3 API, with the same client set-up as the tenancy signer
 * (path-style against a local endpoint, explicit credentials when given). Keys come from `storage-keys.ts` and name UUIDs only.
 */
export class S3ReceivablesObjectStore implements ReceivablesObjectStore {
  private readonly s3: S3Client;

  constructor(private readonly cfg: ReceivablesS3Config) {
    this.s3 = new S3Client({
      region: cfg.region,
      ...(cfg.endpoint ? { endpoint: cfg.endpoint, forcePathStyle: true } : {}),
      ...(cfg.accessKeyId && cfg.secretAccessKey
        ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } }
        : {}),
    });
  }

  async putObject(key: string, body: Buffer, contentType: 'application/pdf'): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async presignGet(key: string, lifetimeSeconds: number): Promise<{ url: string; expiresAt: string }> {
    const url = await getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), {
      expiresIn: lifetimeSeconds,
    });
    return { url, expiresAt: new Date(Date.now() + lifetimeSeconds * 1000).toISOString() };
  }

  /** The stored bytes of one object (tests and re-render checks; no request path reads a document back). */
  async read(key: string): Promise<Buffer> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    if (!res.Body) throw new Error('object has no body');
    return Buffer.from(await res.Body.transformToByteArray());
  }
}
