import { GetObjectCommand, HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { UploadSigner } from '@propsquare/application-tenancy';
import { createS3Client } from '@propsquare/platform';

export interface S3Config {
  readonly endpoint?: string | undefined;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId?: string | undefined;
  readonly secretAccessKey?: string | undefined;
  /**
   * I5 slice 0 fix F2 (CLAUDE.md 11): S3_SERVER_SIDE_ENCRYPTION. When set, every signed upload names the encryption as a form field
   * and a pinned policy condition, so the production bucket policy's encryption rule accepts the upload. Unset for the local store.
   */
  readonly serverSideEncryption?: 'AES256' | undefined;
}

/**
 * API-07: files move through signed links so browser, mobile and desktop clients behave the same.
 * Uploads use a presigned POST so the size limit and content type are enforced by the store.
 */
export class S3UploadSigner implements UploadSigner {
  private readonly s3: S3Client;

  constructor(private readonly cfg: S3Config) {
    // I5 slice 0 fix F1: the client comes from the shared factory (validated endpoint, region and credential pair).
    this.s3 = createS3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
  }

  async presignUpload(input: { key: string; contentType: string; maxBytes: number; expiresInSeconds: number }) {
    const sse = this.cfg.serverSideEncryption;
    const { url, fields } = await createPresignedPost(this.s3, {
      Bucket: this.cfg.bucket,
      Key: input.key,
      Conditions: [
        ['content-length-range', 1, input.maxBytes],
        ['eq', '$Content-Type', input.contentType],
        ...(sse ? [{ 'x-amz-server-side-encryption': sse }] : []),
      ],
      Fields: { 'Content-Type': input.contentType, ...(sse ? { 'x-amz-server-side-encryption': sse } : {}) },
      Expires: input.expiresInSeconds,
    });
    return { url, fields, expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000).toISOString() };
  }

  /** AMN-01: the stored object's type and size (HEAD), or null when no object exists under the key. */
  async inspectObject(key: string): Promise<{ contentType: string; sizeBytes: number } | null> {
    try {
      const head = await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return { contentType: head.ContentType ?? '', sizeBytes: Number(head.ContentLength ?? 0) };
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      const name = (e as { name?: string }).name;
      if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') return null;
      throw e;
    }
  }

  presignDownload(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), {
      expiresIn: expiresInSeconds,
    });
  }
}

/** Test/dev fake: deterministic URLs, no network. `stored` plays the browser's upload into the fake store. */
export class FakeUploadSigner implements UploadSigner {
  private readonly objects = new Map<string, { contentType: string; sizeBytes: number }>();

  async presignUpload(input: { key: string; contentType: string; maxBytes: number; expiresInSeconds: number }) {
    return {
      url: `https://uploads.invalid/${input.key}`,
      fields: { key: input.key, 'Content-Type': input.contentType },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000).toISOString(),
    };
  }
  async presignDownload(key: string) {
    return `https://downloads.invalid/${key}`;
  }
  async inspectObject(key: string): Promise<{ contentType: string; sizeBytes: number } | null> {
    return this.objects.get(key) ?? null;
  }
  /** Test helper: the object now exists in the store under `key`. */
  stored(key: string, object: { contentType: string; sizeBytes: number }): void {
    this.objects.set(key, { ...object });
  }
}
