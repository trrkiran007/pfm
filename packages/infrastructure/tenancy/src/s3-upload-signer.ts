import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { UploadSigner } from '@propsquare/application-tenancy';
import { S3PostUploadSigner } from '@propsquare/platform';

/**
 * OQ-134: the signed upload (presigned POST) and the stored-object check are the shared platform signer beside
 * `createS3Client`; receivables takes the same one from platform. Re-exported here so tenancy's callers keep their names.
 */
export { FakeUploadSigner, type S3Config } from '@propsquare/platform';

/**
 * API-07: files move through signed links so browser, mobile and desktop clients behave the same.
 * Uploads use a presigned POST so the size limit and content type are enforced by the store (the platform signer); tenancy
 * adds the short-lived signed download links of logos and amenity photos.
 */
export class S3UploadSigner extends S3PostUploadSigner implements UploadSigner {
  presignDownload(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), {
      expiresIn: expiresInSeconds,
    });
  }
}
