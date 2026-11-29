import { S3Client } from '@aws-sdk/client-s3';
import type { PutObjectCommand } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S3ReceivablesObjectStore } from './object-store';

/**
 * I5 slice 0 (BIL-07, CLAUDE.md section 11): a document is written with server-side encryption when the environment configures
 * it (S3_SERVER_SIDE_ENCRYPTION). The local object store (SeaweedFS) refuses SSE-S3 requests, so the local stack leaves it off.
 */
const base = {
  region: 'ap-south-1',
  bucket: 'propsquare-unit',
  accessKeyId: 'AKIAUNITONLY',
  secretAccessKey: 'unit-only',
};

afterEach(() => {
  vi.restoreAllMocks();
});

async function sentPut(cfg: ConstructorParameters<typeof S3ReceivablesObjectStore>[0]) {
  const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
  await new S3ReceivablesObjectStore(cfg).putObject(
    'receivables/k/k/invoices/k.pdf',
    Buffer.from('%PDF'),
    'application/pdf',
  );
  const command = send.mock.calls[0]![0] as PutObjectCommand;
  return command.input;
}

describe('BIL-07 / CLAUDE.md section 11: server-side encryption of stored documents', () => {
  it('BIL-07: a configured store writes every document with SSE-S3 (AES256)', async () => {
    const input = await sentPut({ ...base, serverSideEncryption: 'AES256' });
    expect(input.ServerSideEncryption).toBe('AES256');
  });

  it('BIL-07: a store without the setting writes no encryption header (the local stack cannot accept one)', async () => {
    const input = await sentPut({ ...base });
    expect(input).not.toHaveProperty('ServerSideEncryption');
  });
});
