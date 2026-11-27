import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  ReceiptTokenHasher,
  ReceiptTokenIssuer,
  ReceiptTokenRenderReader,
  ReceiptVerificationLookup,
  VerifiableReceipt,
} from '@propsquare/application-receivables';
import { withRequestTransaction, type Pool } from '@propsquare/platform';
import { open, seal } from './bank-vault';

/**
 * ADR-0008 / RCT-08 / OQ-120: receipt verification tokens. Two purpose keys are derived from each version of RECEIVABLES_KEK
 * by labelled HMAC-SHA256 (no new secret): the HMAC key that verification uses, and a separate seal key under which the
 * renderer's copy of the token is kept (AES-256-GCM, the receipt id authenticated). The seal key is never the HMAC key.
 */
const hmacLabel = (version: number) => `propsquare.receivables.receipt-verification-token.v${version}`;
const sealLabel = (version: number) => `propsquare.receivables.receipt-token-seal.v${version}`;
/** The associated data of a sealed token: its key version and its receipt, so a copy cannot move to another receipt. */
const sealAad = (version: number, receiptId: string) => `receivables.receipt-token:v${version}:${receiptId}`;

/** ADR-0008 / RCT-08: the subkey that keys the HMAC of receipt verification tokens (version 1), derived from RECEIVABLES_KEK. */
export function receiptTokenKey(kek: Buffer, version = 1): Buffer {
  return createHmac('sha256', kek).update(hmacLabel(version)).digest();
}

/** OQ-120: the subkey that seals the renderer's copy of a token, derived for this purpose only. */
export function receiptTokenSealKey(kek: Buffer, version = 1): Buffer {
  return createHmac('sha256', kek).update(sealLabel(version)).digest();
}

/** The number of random bytes in a token: 128 bits, the ADR-0008 minimum. */
export const RECEIPT_TOKEN_BYTES = 16;

/**
 * OQ-120: issues, verifies and unseals receipt tokens with versioned keys. `kek` is the current version (`version`); the
 * keys of versions still stored are in `previous`, so a rotation never breaks an issued receipt (rotation configuration is
 * I8 hardening). The raw token leaves only through `issue` (to be sealed) and `unseal` (to the renderer).
 */
export class ReceiptTokenVault implements ReceiptTokenIssuer, ReceiptTokenHasher {
  private readonly keks: ReadonlyMap<number, Buffer>;

  constructor(
    kek: Buffer,
    private readonly version = 1,
    previous: ReadonlyMap<number, Buffer> = new Map(),
  ) {
    for (const k of [kek, ...previous.values()])
      if (k.length !== 32) throw new Error('a receivables key must be 32 bytes');
    this.keks = new Map([...previous, [version, kek]]);
  }

  private kekOf(version: number): Buffer {
    const kek = this.keks.get(version);
    if (!kek) throw new Error(`the receipt token key version ${version} is not configured`);
    return kek;
  }

  hmacOf(token: string, version: number): Uint8Array {
    return createHmac('sha256', receiptTokenKey(this.kekOf(version), version))
      .update(token)
      .digest();
  }

  /**
   * RCT-08 / OQ-120 (I5 slice 6): the HMAC of a token under every configured key version, so the public lookup finds a receipt
   * whatever version made it; the match is then checked under the version recorded on that receipt (`verify`).
   */
  candidates(token: string): { hmac: Uint8Array; version: number }[] {
    return [...this.keks.keys()]
      .sort((a, b) => b - a)
      .map((version) => ({ hmac: this.hmacOf(token, version), version }));
  }

  /** ADR-0008: verification compares the HMAC under the version recorded on the receipt, in constant time. */
  verify(token: string, hmac: Uint8Array, version: number): boolean {
    const mine = Buffer.from(this.hmacOf(token, version));
    const theirs = Buffer.from(hmac);
    return mine.length === theirs.length && timingSafeEqual(mine, theirs);
  }

  async issue(receiptId: string) {
    const token = randomBytes(RECEIPT_TOKEN_BYTES).toString('base64url');
    const key = receiptTokenSealKey(this.kekOf(this.version), this.version);
    const sealed = seal(key, Buffer.from(token, 'utf8'), sealAad(this.version, receiptId));
    return {
      hmac: this.hmacOf(token, this.version),
      hmacKeyVersion: this.version,
      sealed: new Uint8Array(sealed),
      sealKeyVersion: this.version,
    };
  }

  /** OQ-120: the renderer's unseal; the error never echoes the content. */
  unseal(sealed: Uint8Array, version: number, receiptId: string): string {
    const key = receiptTokenSealKey(this.kekOf(version), version);
    return open(key, Buffer.from(sealed), sealAad(version, receiptId)).toString('utf8');
  }
}

/**
 * OQ-120 (F1): the renderer-only read of a receipt's token, in its own transaction under the RLS context of the scope (a
 * receipt of another tenant or property is not found). Bound only where receipts are rendered (slice 6); no use case reads it.
 */
export class PgReceiptTokenRenderReader implements ReceiptTokenRenderReader {
  constructor(
    private readonly pool: Pool,
    private readonly vault: ReceiptTokenVault,
  ) {}

  async tokenForRender(
    scope: { readonly tenantId: string; readonly propertyId: string },
    receiptId: string,
  ): Promise<string | null> {
    const row = await withRequestTransaction(
      this.pool,
      { tenantId: scope.tenantId, propertyId: scope.propertyId, userId: null },
      async ({ client }) => {
        const { rows } = await client.query<{ sealed: Buffer | null; version: number | null }>(
          `SELECT verification_sealed AS sealed, verification_seal_key_version AS version FROM receivables.receipt
            WHERE id = $1 AND tenant_id = $2 AND property_id = $3`,
          [receiptId, scope.tenantId, scope.propertyId],
        );
        return rows[0] ?? null;
      },
    );
    if (!row || row.sealed === null || row.version === null) return null;
    return this.vault.unseal(new Uint8Array(row.sealed), row.version, receiptId);
  }
}

/**
 * RCT-08 / NFR-08 (I5 slice 6): the public verification read. One ps_app transaction with no tenant and no property in context
 * that sets only `app.receipt_verification` (the candidate HMACs, hex, transaction-local, bound as a parameter) and selects the
 * five public facts and what the tenancy read and the constant-time check need, nothing of the payer. No ps_system scope is
 * used. Under the ADR-0004 rules (no policy widens tenant_isolation) it finds nothing: the narrow read this setting is meant
 * for needs an owner ruling (I5 slice 6 report), so every token answers 404 until then (fail closed).
 */
export class PgReceiptVerificationLookup implements ReceiptVerificationLookup {
  constructor(private readonly pool: Pool) {}

  async find(hmacs: readonly Uint8Array[]): Promise<VerifiableReceipt | null> {
    if (hmacs.length === 0 || hmacs.length > 16) return null;
    const hex = hmacs.map((h) => Buffer.from(h).toString('hex'));
    if (!hex.every((h) => /^[0-9a-f]{32,128}$/.test(h))) return null;
    return withRequestTransaction(this.pool, { tenantId: null, propertyId: null, userId: null }, async ({ client }) => {
      await client.query(`SELECT set_config('app.receipt_verification', $1, true)`, [hex.join(',')]);
      const { rows } = await client.query<{
        tenant_id: string;
        property_id: string;
        number: string;
        issue_date: string;
        amount_minor: bigint;
        state: VerifiableReceipt['state'];
        token_hmac: Buffer;
        verification_hmac_key_version: number;
      }>(
        `SELECT tenant_id, property_id, number, issue_date::text AS issue_date, amount_minor, state, token_hmac,
                verification_hmac_key_version
           FROM receivables.receipt WHERE token_hmac = ANY($1::bytea[]) LIMIT 2`,
        [hmacs.map((h) => Buffer.from(h))],
      );
      // receipt_token_once: one receipt per HMAC; two answers would mean a collision across versions, so none is shown.
      if (rows.length !== 1) return null;
      const r = rows[0]!;
      return {
        tenantId: r.tenant_id,
        propertyId: r.property_id,
        number: r.number,
        issueDate: r.issue_date,
        amountMinor: BigInt(r.amount_minor),
        state: r.state,
        tokenHmac: new Uint8Array(r.token_hmac),
        tokenHmacKeyVersion: r.verification_hmac_key_version,
      };
    });
  }
}
