import { describe, expect, it } from 'vitest';
import { FakeUploadSigner, S3UploadSigner } from './s3-upload-signer';

const KEY = 'tenants/0193a1c2-7b4e-7c1d-9f00-0000000000a1/branding/0193a1c2-7b4e-7c1d-9f00-0000000000b2.png';

describe('API-07 signed upload and download links', () => {
  const signer = new S3UploadSigner({
    endpoint: 'http://localhost:9999',
    region: 'ap-south-1',
    bucket: 'propsquare-test',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret-example-key',
  });

  it('API-07: the presigned POST binds the object key, content type and a size range, and expires', async () => {
    const r = await signer.presignUpload({
      key: KEY,
      contentType: 'image/png',
      maxBytes: 2_097_152,
      expiresInSeconds: 600,
    });
    expect(r.url).toContain('propsquare-test');
    expect(r.fields.key).toBe(KEY);
    expect(r.fields['Content-Type']).toBe('image/png');
    expect(r.fields['X-Amz-Algorithm']).toBe('AWS4-HMAC-SHA256');
    const policy = JSON.parse(Buffer.from(r.fields.Policy as string, 'base64').toString('utf8')) as {
      conditions: unknown[];
      expiration: string;
    };
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', 1, 2_097_152],
        ['eq', '$Content-Type', 'image/png'],
      ]),
    );
    expect(policy.conditions).toEqual(expect.arrayContaining([{ key: KEY }, { bucket: 'propsquare-test' }]));
    const exp = new Date(policy.expiration).getTime();
    expect(exp).toBeGreaterThan(Date.now());
    expect(exp).toBeLessThan(Date.now() + 11 * 60_000);
    expect(new Date(r.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(JSON.stringify(r)).not.toContain('secret-example-key');
  });

  it('API-07: the download link is signed, short lived and names only the object', async () => {
    const url = new URL(await signer.presignDownload(KEY, 900));
    expect(url.pathname).toContain(KEY);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(url.toString()).not.toContain('secret-example-key');
  });

  it('API-07: the test fake is deterministic and offline', async () => {
    const f = new FakeUploadSigner();
    const r = await f.presignUpload({ key: KEY, contentType: 'image/png', maxBytes: 1, expiresInSeconds: 60 });
    expect(r.url).toBe(`https://uploads.invalid/${KEY}`);
    expect(r.fields).toEqual({ key: KEY, 'Content-Type': 'image/png' });
    expect(await f.presignDownload(KEY)).toBe(`https://downloads.invalid/${KEY}`);
  });
});
