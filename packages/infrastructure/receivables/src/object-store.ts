import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ImageFingerprint, ReceivablesObjectStore } from '@propsquare/application-receivables';
import { fingerprintMatches, fingerprintOfBytes } from './fake-object-store';
import { createS3Client } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';

export interface ReceivablesS3Config {
  /** Omitted for AWS; set for the Compose object store and Akamai Object Storage (ADR-0009). */
  readonly endpoint?: string | undefined;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId?: string | undefined;
  readonly secretAccessKey?: string | undefined;
  /**
   * CLAUDE.md section 11 (encryption at rest): the server-side encryption of every stored document (S3_SERVER_SIDE_ENCRYPTION).
   * Set outside the local stack, whose object store refuses SSE-S3 requests.
   */
  readonly serverSideEncryption?: 'AES256' | undefined;
  /** M5: the instant a link is signed at (the injected clock). The system clock when omitted (local tools only). */
  readonly clock?: Clock | undefined;
}

/** API-07: the adapter's hard ceiling on a link lifetime; the stored setting is bounded tighter (60 to 900) in the application. */
export const MAX_ADAPTER_LINK_SECONDS = 900;

/**
 * BIL-07 / BIL-13 / API-07: the receivables documents in the S3 API, with the same client set-up as the tenancy signer
 * (path-style against a local endpoint, explicit credentials when given). Keys come from `storage-keys.ts` and name UUIDs only.
 */
export class S3ReceivablesObjectStore implements ReceivablesObjectStore {
  private readonly s3: S3Client;
  private readonly clock: Clock;

  constructor(private readonly cfg: ReceivablesS3Config) {
    this.clock = cfg.clock ?? { now: () => new Date() };
    // I5 slice 0 fix F1: the client comes from the shared factory (validated endpoint, region and credential pair).
    this.s3 = createS3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
  }

  async putObject(key: string, body: Buffer, contentType: 'application/pdf'): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ...(this.cfg.serverSideEncryption ? { ServerSideEncryption: this.cfg.serverSideEncryption } : {}),
      }),
    );
  }

  async presignGet(key: string, lifetimeSeconds: number): Promise<{ url: string; expiresAt: string }> {
    if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 1 || lifetimeSeconds > MAX_ADAPTER_LINK_SECONDS)
      throw new Error(`a document link lasts 1 to ${MAX_ADAPTER_LINK_SECONDS} whole seconds (API-07)`);
    const signingDate = this.clock.now();
    const url = await getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), {
      expiresIn: lifetimeSeconds,
      signingDate,
    });
    return { url, expiresAt: new Date(signingDate.getTime() + lifetimeSeconds * 1000).toISOString() };
  }

  /**
   * I5 slice 6 (RCT-04): the bytes of one stored object (the template images a render embeds), or null when none; with
   * `expected` (m2), only while they are still the bytes fingerprinted when the template named them.
   */
  async getObject(key: string, expected?: ImageFingerprint | null): Promise<Uint8Array | null> {
    try {
      const body = new Uint8Array(await this.read(key));
      return !expected || fingerprintMatches(body, expected) ? body : null;
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      const name = (e as { name?: string }).name;
      if (status === 404 || name === 'NoSuchKey' || name === 'NotFound') return null;
      throw e;
    }
  }

  /** m2: the SHA-256 and size of one stored object, or null when none. */
  async fingerprintOf(key: string): Promise<ImageFingerprint | null> {
    const body = await this.getObject(key);
    return body ? fingerprintOfBytes(body) : null;
  }

  /** The stored bytes of one object (tests and re-render checks; no request path reads a document back). */
  async read(key: string): Promise<Buffer> {
    const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
    if (!res.Body) throw new Error('object has no body');
    return Buffer.from(await res.Body.transformToByteArray());
  }
}
