import { createHash } from 'node:crypto';
import { IDEMPOTENCY_KEY_RE } from '@propsquare/contracts';

/**
 * Canonical JSON for request fingerprints: object keys sorted at every depth, bigint as decimal string, so two
 * payloads with the same content hash the same regardless of key order (ADR-0007).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((k) => [k, sortKeys(source[k])]),
    );
  }
  return value;
}

/** SHA-256 (hex) of method, route and canonical body. Tenant and actor are part of the stored key, not the hash. */
export function requestFingerprint(input: { method: string; route: string; body: unknown }): string {
  return createHash('sha256')
    .update(`${input.method.toUpperCase()}\n${input.route}\n${canonicalJson(input.body)}`)
    .digest('hex');
}

export type IdempotencyKeyCheck =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly code: 'IDEMPOTENCY_KEY_REQUIRED' | 'IDEMPOTENCY_KEY_INVALID' };

/** Presentation check of the header value (ADR-0007): missing or empty is REQUIRED, malformed is INVALID. */
export function validateIdempotencyKey(raw: string | undefined): IdempotencyKeyCheck {
  if (raw === undefined || raw === '') return { ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' };
  if (!IDEMPOTENCY_KEY_RE.test(raw)) return { ok: false, code: 'IDEMPOTENCY_KEY_INVALID' };
  return { ok: true, key: raw };
}
