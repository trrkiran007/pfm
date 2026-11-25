import { describe, expect, it } from 'vitest';
import { S3UploadSigner } from './s3-upload-signer';

/**
 * I5 slice 0 fix F2 (architect M1, CLAUDE.md section 11): when the stack is configured for server-side encryption, a signed upload
 * carries the SSE header as a form field and as a pinned policy condition, so the production bucket policy's encryption rule accepts
 * it. Unset, neither appears (the local object store refuses SSE-S3).
 */
const KEY = 'tenants/0193a1c2-7b4e-7c1d-9f00-0000000000a1/branding/0193a1c2-7b4e-7c1d-9f00-0000000000b2.png';
const base = {
  endpoint: 'http://localhost:9999',
  region: 'ap-south-1',
  bucket: 'propsquare-test',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret-example-key',
};
const upload = {
  key: KEY,
  contentType: 'image/png',
  maxBytes: 2_097_152,
  expiresInSeconds: 600,
} as const;

function policyOf(fields: Record<string, string>): { conditions: unknown[] } {
  return JSON.parse(Buffer.from(fields.Policy as string, 'base64').toString('utf8')) as { conditions: unknown[] };
}

describe('F2 signed uploads and server-side encryption (CLAUDE.md 11)', () => {
  it('F2: with S3_SERVER_SIDE_ENCRYPTION set, the presigned POST carries the AES256 field and a pinned policy condition', async () => {
    const signer = new S3UploadSigner({ ...base, serverSideEncryption: 'AES256' });
    const r = await signer.presignUpload(upload);
    expect(r.fields['x-amz-server-side-encryption']).toBe('AES256');
    expect(policyOf(r.fields).conditions).toEqual(
      expect.arrayContaining([{ 'x-amz-server-side-encryption': 'AES256' }]),
    );
    // the existing binding of key, type and size still holds
    expect(policyOf(r.fields).conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', 1, 2_097_152],
        ['eq', '$Content-Type', 'image/png'],
      ]),
    );
  });

  it('F2: with the setting unset, neither the field nor the condition is added (as today)', async () => {
    const signer = new S3UploadSigner({ ...base });
    const r = await signer.presignUpload(upload);
    expect(r.fields).not.toHaveProperty('x-amz-server-side-encryption');
    expect(JSON.stringify(policyOf(r.fields).conditions)).not.toContain('x-amz-server-side-encryption');
  });
});
