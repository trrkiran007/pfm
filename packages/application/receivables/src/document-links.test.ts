import { describe, expect, it } from 'vitest';
import { presignDocumentLink } from './document-links';
import type { ReceivablesObjectStore } from './ports';

/** M5 / m11 / API-07: one link function for invoices and statements; the lifetime is the stored setting's bounds (60 to 900). */
function recordingStore() {
  const calls: Array<{ key: string; lifetime: number }> = [];
  const store: ReceivablesObjectStore = {
    putObject: async () => undefined,
    presignGet: async (key, lifetimeSeconds) => {
      calls.push({ key, lifetime: lifetimeSeconds });
      return { url: `https://objects.test/${key}`, expiresAt: '2026-11-24T10:05:00.000Z' };
    },
  };
  return { store, calls };
}

describe('M5 API-07 one signed document link for invoices and statements', () => {
  it('M5: a lifetime from 60 to 900 whole seconds is signed once and returned with its expiry', async () => {
    const { store, calls } = recordingStore();
    const r = await presignDocumentLink(store, 'receivables/t/p/invoices/i.pdf', 300);
    expect(r.ok && r.value.expiresAt).toBe('2026-11-24T10:05:00.000Z');
    expect(calls).toEqual([{ key: 'receivables/t/p/invoices/i.pdf', lifetime: 300 }]);
  });

  it('M5 / m11: a lifetime outside 60 to 900, or not whole, is a validation failure and no link is signed', async () => {
    const { store, calls } = recordingStore();
    for (const bad of [59, 901, 0, 120.5]) {
      const r = await presignDocumentLink(store, 'receivables/t/p/invoices/i.pdf', bad);
      expect(r.ok, String(bad)).toBe(false);
      expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    }
    expect(calls).toEqual([]);
  });
});
