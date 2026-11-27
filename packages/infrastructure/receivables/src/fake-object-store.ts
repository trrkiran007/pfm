import type { ReceivablesObjectStore } from '@propsquare/application-receivables';
import type { Clock } from '@propsquare/shared-kernel';

/**
 * I4 slice 7 (BIL-07, BIL-13, API-07): an in-memory object store for tests and for a local composition without an object
 * endpoint. It keeps the bytes under the key it is given and signs links with the same expiry rule as the S3 adapter (the
 * instant is the clock's now plus the lifetime). Never bound in production: the S3 adapter is.
 */
export class FakeReceivablesObjectStore implements ReceivablesObjectStore {
  readonly objects = new Map<string, { readonly body: Uint8Array; readonly contentType: string }>();

  constructor(private readonly clock: Clock) {}

  async putObject(key: string, body: Uint8Array, contentType: 'application/pdf'): Promise<void> {
    this.objects.set(key, { body, contentType });
  }

  /** I5 slice 6 (RCT-04): the bytes stored under a key, or null. */
  async getObject(key: string): Promise<Uint8Array | null> {
    return this.objects.get(key)?.body ?? null;
  }

  async presignGet(key: string, lifetimeSeconds: number): Promise<{ url: string; expiresAt: string }> {
    const expiresAt = new Date(this.clock.now().getTime() + lifetimeSeconds * 1000).toISOString();
    return { url: `https://objects.invalid/${key}?X-Expires=${expiresAt}&X-Signature=fake`, expiresAt };
  }
}
