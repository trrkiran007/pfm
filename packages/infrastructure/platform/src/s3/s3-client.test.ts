import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createS3Client } from './s3-client';

/**
 * I5 slice 0 fix F1 (CLAUDE.md section 7 and 11): one place builds the S3 client, from validated configuration. The receivables
 * object store and the tenancy upload signer receive their client from it; nothing else constructs one in source.
 */
const base = { region: 'ap-south-1', accessKeyId: 'AKIAUNITONLY', secretAccessKey: 'unit-only' };

describe('F1 shared S3 client factory', () => {
  it('F1: with an endpoint the client is path-style against that endpoint (the local object store)', async () => {
    const client = createS3Client({ ...base, endpoint: 'http://localhost:9000' });
    expect(client.config.forcePathStyle).toBe(true);
    const endpoint = await client.config.endpoint();
    expect({ hostname: endpoint.hostname, port: endpoint.port, protocol: endpoint.protocol }).toEqual({
      hostname: 'localhost',
      port: 9000,
      protocol: 'http:',
    });
    expect(await client.config.region()).toBe('ap-south-1');
  });

  it('F1: without an endpoint the client uses the AWS default host and virtual-hosted style', async () => {
    const client = createS3Client({ region: 'ap-south-1' });
    expect(client.config.forcePathStyle).toBe(false);
    expect(await client.config.region()).toBe('ap-south-1');
  });

  it('F1: the credentials are taken from the validated configuration, never from ambient defaults', async () => {
    const client = createS3Client({ ...base, endpoint: 'http://localhost:9000' });
    const credentials = await client.config.credentials();
    expect(credentials.accessKeyId).toBe('AKIAUNITONLY');
  });

  it('F1: an endpoint that is not an http(s) URL is refused before any client exists', () => {
    expect(() => createS3Client({ ...base, endpoint: 'localhost:9000' })).toThrow(/endpoint/);
    expect(() => createS3Client({ ...base, endpoint: 'ftp://files.example' })).toThrow(/endpoint/);
  });

  it('F1: an empty region is refused', () => {
    expect(() => createS3Client({ region: '', endpoint: 'http://localhost:9000' })).toThrow(/region/);
  });

  it('F1: one half of a credential pair is refused, never a partly signed client', () => {
    expect(() => createS3Client({ region: 'ap-south-1', accessKeyId: 'AKIAUNITONLY' })).toThrow(/credential/);
    expect(() => createS3Client({ region: 'ap-south-1', secretAccessKey: 'unit-only' })).toThrow(/credential/);
  });
});

describe('F1 guard: no S3 client is constructed outside the factory', () => {
  it('F1: `new S3Client` appears in source only inside platform/src/s3/s3-client.ts', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repo = resolve(here, '../../../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(name) && !/\.test\.|\/test\//.test(path)) {
          if (/new\s+S3Client\s*\(/.test(readFileSync(path, 'utf8')))
            hits.push(relative(repo, path).split(sep).join('/'));
        }
      }
    };
    for (const root of ['apps', 'packages']) walk(join(repo, root));
    expect(hits).toEqual(['packages/infrastructure/platform/src/s3/s3-client.ts']);
  });
});
