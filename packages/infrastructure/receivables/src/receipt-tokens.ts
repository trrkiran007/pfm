import { createHmac, randomBytes } from 'node:crypto';
import type { ReceiptTokenIssuer } from '@propsquare/application-receivables';

/** The labelled derivation of the receipt-token subkey from the receivables key (no new secret; ADR-0008, ADR-0014). */
const RECEIPT_TOKEN_LABEL = 'propsquare.receivables.receipt-verification-token.v1';

/** ADR-0008 / RCT-08: the subkey that keys the HMAC of receipt verification tokens, derived from RECEIVABLES_KEK. */
export function receiptTokenKey(kek: Buffer): Buffer {
  return createHmac('sha256', kek).update(RECEIPT_TOKEN_LABEL).digest();
}

/** The number of random bytes in a token: 128 bits, the ADR-0008 minimum. */
export const RECEIPT_TOKEN_BYTES = 16;

/**
 * ADR-0008 point 5: a verification token is 128 bits from the CSPRNG, URL-safe; only its HMAC-SHA256 under the subkey is kept.
 * Slice 2 discards the raw token at once (it is printed on the PDF from slice 6); `hmacOf` is the lookup the public page uses.
 */
export class HmacReceiptTokens implements ReceiptTokenIssuer {
  constructor(private readonly key: Buffer) {
    if (key.length < 32) throw new Error('the receipt token key must be at least 32 bytes');
  }

  hmacOf(token: string): Uint8Array {
    return createHmac('sha256', this.key).update(token).digest();
  }

  async issue(): Promise<{ readonly hmac: Uint8Array }> {
    const token = randomBytes(RECEIPT_TOKEN_BYTES).toString('base64url');
    return { hmac: this.hmacOf(token) };
  }
}
