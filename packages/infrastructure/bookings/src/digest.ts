import { createHash } from 'node:crypto';
import type { TermsDigest } from '@propsquare/application-bookings';

/** BKG-02 termsHash: SHA-256 hex of the canonical terms text (CLAUDE.md section 8: hashes never leave the server as keys). */
export class Sha256TermsDigest implements TermsDigest {
  sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  }
}
