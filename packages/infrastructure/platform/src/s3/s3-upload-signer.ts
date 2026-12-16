import { createHash } from 'node:crypto';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { createS3Client } from './s3-client';

/** The validated settings of the signed-upload store (the S3_* environment, read through the config parsing). */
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
 * OQ-134 (API-07, CLAUDE.md sections 2 and 4): the shared S3 upload signer, beside `createS3Client`. Uploads use a presigned POST so
 * the size limit and content type are enforced by the store; `inspectObject` reads what was stored under a key. Tenancy (logos,
 * amenity photos) extends it with its download links; receivables (instrument photos) uses it as it is. Its client comes from the
 * shared factory (I5 slice 0 fix F1).
 */
export class S3PostUploadSigner {
  protected readonly s3: S3Client;

  constructor(protected readonly cfg: S3Config) {
    this.s3 = createS3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    });
  }

  async presignUpload(input: {
    key: string;
    contentType: string;
    maxBytes: number;
    expiresInSeconds: number;
  }): Promise<{ url: string; fields: Record<string, string>; expiresAt: string }> {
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

  /** AMN-01 / architect m6: the stored object's type and size (HEAD), or null when no object exists under the key. */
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

  /**
   * I7 slice 7 (OQ-326): the first `bytes` bytes of the stored object (a ranged GET, never the whole file), for the magic-byte
   * check of a confirm step; null when no object exists under the key.
   */
  async readPrefix(key: string, bytes: number): Promise<Uint8Array | null> {
    try {
      const got = await this.s3.send(
        new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, Range: `bytes=0-${Math.max(0, bytes - 1)}` }),
      );
      const body = got.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
      if (!body?.transformToByteArray) return new Uint8Array();
      return (await body.transformToByteArray()).slice(0, bytes);
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      const name = (e as { name?: string }).name;
      if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') return null;
      throw e;
    }
  }

  /**
   * I7 slice 7 fix (R50 M1, OQ-422): a server-side copy within the bucket (CopyObject), with the configured encryption. A confirm
   * copies the checked upload from its pending key to the final key, so a later post to the upload policy changes only the
   * pending object. A missing source throws (NoSuchKey).
   */
  async copyObject(fromKey: string, toKey: string): Promise<void> {
    const sse = this.cfg.serverSideEncryption;
    await this.s3.send(
      new CopyObjectCommand({
        Bucket: this.cfg.bucket,
        CopySource: `${this.cfg.bucket}/${fromKey.split('/').map(encodeURIComponent).join('/')}`,
        Key: toKey,
        ...(sse ? { ServerSideEncryption: sse } : {}),
      }),
    );
  }

  /** R50 M1: removes the object under `key` (S3 answers success for an absent key). */
  async deleteObject(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
  }
}

/** The leading bytes of an honest upload of each type the fake knows (OQ-326 magic bytes). */
const FAKE_SIGNATURES: Readonly<Record<string, readonly number[]>> = {
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/jpeg': [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46],
};

/** Test/dev fake: deterministic URLs, no network. `stored` plays the browser's upload into the fake store. */
export class FakeUploadSigner {
  private readonly objects = new Map<string, { contentType: string; sizeBytes: number; head?: Uint8Array }>();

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
    const o = this.objects.get(key);
    return o ? { contentType: o.contentType, sizeBytes: o.sizeBytes } : null;
  }
  /** OQ-326: the head bytes the test stored, else the declared type's signature (an honest upload), else null (no object). */
  async readPrefix(key: string, bytes: number): Promise<Uint8Array | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    const head = o.head ?? Uint8Array.from(FAKE_SIGNATURES[o.contentType] ?? []);
    return head.slice(0, bytes);
  }
  /**
   * I5 slice 6 fix (m2): the fingerprint of the fake object (the fake keeps no bytes, so it fingerprints the key, type and size
   * it was told about; a second `stored` with another size or type is another fingerprint), or null when nothing is stored.
   */
  async fingerprintOf(key: string): Promise<{ sha256: string; sizeBytes: number } | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    return {
      sha256: createHash('sha256').update(`${key}|${o.contentType}|${o.sizeBytes}`).digest('hex'),
      sizeBytes: o.sizeBytes,
    };
  }
  /** R50 M1: copies what is stored (a later `stored` under the source changes nothing at the copy); a missing source throws. */
  async copyObject(fromKey: string, toKey: string): Promise<void> {
    const o = this.objects.get(fromKey);
    if (!o) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
    this.objects.set(toKey, { ...o, ...(o.head ? { head: Uint8Array.from(o.head) } : {}) });
  }
  /** R50 M1: removes the object; an absent one is no error. */
  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }
  /** Test helper: the object now exists in the store under `key`. */
  stored(key: string, object: { contentType: string; sizeBytes: number; head?: Uint8Array }): void {
    this.objects.set(key, { ...object });
  }
}
