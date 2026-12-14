import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeUploadSigner, S3PostUploadSigner } from './s3-upload-signer';

/**
 * OQ-134 (CLAUDE.md sections 2 and 4, architect m6): the S3 upload signer lives in infrastructure/platform beside
 * `createS3Client`, so tenancy (logos, amenity photos) and receivables (instrument photos) take it from the same shared
 * place and no context's infrastructure borrows another's. Synthetic configuration only; no network.
 */
const KEY = 'receivables/0193a1c2-7b4e-7c1d-9f00-0000000000a1/0193a1c2-7b4e-7c1d-9f00-0000000000a2/instruments/x';
const base = {
  endpoint: 'http://localhost:9999',
  region: 'ap-south-1',
  bucket: 'propsquare-test',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret-example-key',
};
const upload = { key: KEY, contentType: 'image/jpeg', maxBytes: 5_242_880, expiresInSeconds: 600 } as const;
const policyOf = (fields: Record<string, string>) =>
  JSON.parse(Buffer.from(fields.Policy as string, 'base64').toString('utf8')) as { conditions: unknown[] };

describe('OQ-134 the shared S3 upload signer (API-07)', () => {
  it('OQ-134: the platform signer binds key, content type and size in a presigned POST and never shows the secret', async () => {
    const r = await new S3PostUploadSigner(base).presignUpload(upload);
    expect(r.url).toContain('propsquare-test');
    expect(r.fields.key).toBe(KEY);
    expect(r.fields['Content-Type']).toBe('image/jpeg');
    expect(policyOf(r.fields).conditions).toEqual(
      expect.arrayContaining([
        ['content-length-range', 1, 5_242_880],
        ['eq', '$Content-Type', 'image/jpeg'],
      ]),
    );
    expect(r.fields).not.toHaveProperty('x-amz-server-side-encryption');
    expect(JSON.stringify(r)).not.toContain('secret-example-key');
  });

  it('OQ-134: with server-side encryption configured the field and a pinned condition are added', async () => {
    const r = await new S3PostUploadSigner({ ...base, serverSideEncryption: 'AES256' }).presignUpload(upload);
    expect(r.fields['x-amz-server-side-encryption']).toBe('AES256');
    expect(policyOf(r.fields).conditions).toEqual(
      expect.arrayContaining([{ 'x-amz-server-side-encryption': 'AES256' }]),
    );
  });

  it('OQ-134: the platform fake is deterministic and offline, and answers what the test stored', async () => {
    const f = new FakeUploadSigner();
    const r = await f.presignUpload(upload);
    expect(r.url).toBe(`https://uploads.invalid/${KEY}`);
    expect(await f.inspectObject(KEY)).toBeNull();
    f.stored(KEY, { contentType: 'image/jpeg', sizeBytes: 10 });
    expect(await f.inspectObject(KEY)).toEqual({ contentType: 'image/jpeg', sizeBytes: 10 });
    expect(await f.presignDownload(KEY)).toBe(`https://downloads.invalid/${KEY}`);
  });
});

describe('OQ-134 guard: the presigned POST is made in one place', () => {
  it('OQ-134: `@aws-sdk/s3-presigned-post` is imported in source only by platform/src/s3/s3-upload-signer.ts', () => {
    const repo = resolve(__dirname, '../../../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(name) && !/\.test\.|\/test\//.test(path)) {
          if (/from\s+['"]@aws-sdk\/s3-presigned-post['"]/.test(readFileSync(path, 'utf8')))
            hits.push(relative(repo, path).split(sep).join('/'));
        }
      }
    };
    for (const root of ['apps', 'packages']) walk(join(repo, root));
    expect(hits).toEqual(['packages/infrastructure/platform/src/s3/s3-upload-signer.ts']);
  });
});

/**
 * I7 slice 7 (OQ-326, API-07): the confirm step of an announcement file reads the stored object's leading bytes (a ranged GET of
 * the first bytes only) to check its type by magic bytes. The fake keeps the head bytes a test stored, or the signature of the
 * declared type when none was given (an honest upload). Synthetic configuration only; no network.
 */
describe('OQ-326 readPrefix: the leading bytes of a stored object', () => {
  const PDF = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

  it('OQ-326: the platform signer asks for the first bytes only (Range) and answers them; no object is null', async () => {
    const signer = new S3PostUploadSigner(base);
    const sent: { Bucket?: string; Key?: string; Range?: string }[] = [];
    (signer as unknown as { s3: { send: (c: { input: Record<string, string> }) => Promise<unknown> } }).s3.send =
      async (c) => {
        sent.push(c.input);
        if (c.input.Key === 'missing') throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: { transformToByteArray: async () => PDF } };
      };
    expect(await signer.readPrefix(KEY, 8)).toEqual(PDF);
    expect(sent).toEqual([{ Bucket: 'propsquare-test', Key: KEY, Range: 'bytes=0-7' }]);
    expect(await signer.readPrefix('missing', 8)).toBeNull();
  });

  it("OQ-326: the fake answers the stored head, else the declared type's signature, else null", async () => {
    const f = new FakeUploadSigner();
    expect(await f.readPrefix(KEY, 8)).toBeNull();
    f.stored(KEY, { contentType: 'application/pdf', sizeBytes: 10, head: Uint8Array.from([0x4d, 0x5a, 0x90, 0x00]) });
    expect(await f.readPrefix(KEY, 2)).toEqual(Uint8Array.from([0x4d, 0x5a]));
    f.stored(KEY, { contentType: 'application/pdf', sizeBytes: 10 });
    expect(Array.from((await f.readPrefix(KEY, 5))!)).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);
  });
});
