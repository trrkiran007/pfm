import { describe, expect, it } from 'vitest';
import { S3ReceivablesObjectStore } from './object-store';

/** API-07 (I4 slice 7 fix 2, M5 / m11): links are signed locally; no request is sent by these tests. */
const KEY =
  'receivables/0190a1b2-0000-7000-8000-000000000001/0190a1b2-0000-7000-8000-000000000002/invoices/0190a1b2-0000-7000-8000-000000000003.pdf';

function storeAt(now: string) {
  return new S3ReceivablesObjectStore({
    endpoint: 'http://127.0.0.1:9',
    region: 'ap-south-1',
    bucket: 'fix2-presign',
    accessKeyId: 'AKIAFIX2TESTONLY',
    secretAccessKey: 'fix2-test-only-secret',
    clock: { now: () => new Date(now) },
  });
}

describe('M5 / API-07 the signing time and the expiry of a link come from the injected clock', () => {
  it('M5: the link is signed at the clock instant and expires lifetime seconds later', async () => {
    const link = await storeAt('2026-11-24T10:00:00.000Z').presignGet(KEY, 300);
    const u = new URL(link.url);
    expect(u.searchParams.get('X-Amz-Date')).toBe('20261124T100000Z');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(link.expiresAt).toBe('2026-11-24T10:05:00.000Z');
  });

  it('M5 / m11: a lifetime that is not a whole number of seconds from 1 to 900 is refused, and nothing is signed', async () => {
    const store = storeAt('2026-11-24T10:00:00.000Z');
    for (const bad of [0, -5, 901, 1.5, Number.NaN]) {
      await expect(store.presignGet(KEY, bad), String(bad)).rejects.toThrow();
    }
  });
});
