import { createHmac } from 'node:crypto';
import { canonicalJson } from '@propsquare/platform';

/** The labelled derivation of the fingerprint subkey from the receivables key (no new secret; OQ-85, ADR-0014). */
const FINGERPRINT_LABEL = 'propsquare.receivables.idempotency-fingerprint.v1';

/**
 * OQ-85 / ADR-0007: the subkey that keys the request fingerprint of receivables writes, derived from RECEIVABLES_KEK.
 * A body with bank details therefore leaves nothing a reader of the database could check against a guessed account.
 */
export function deriveFingerprintKey(kek: Buffer): Buffer {
  return createHmac('sha256', kek).update(FINGERPRINT_LABEL).digest();
}

/** HMAC-SHA256 (hex) of method, route and canonical body under the derived subkey. Same rule as the platform's hash. */
export function keyedRequestFingerprint(
  fingerprintKey: Buffer,
  input: { readonly method: string; readonly route: string; readonly body: unknown },
): string {
  return createHmac('sha256', fingerprintKey)
    .update(`${input.method.toUpperCase()}\n${input.route}\n${canonicalJson(input.body)}`)
    .digest('hex');
}
