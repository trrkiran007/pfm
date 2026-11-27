import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  ReceiptTokenCodec,
  ReceiptTokenIssuer,
  ReceiptTokenRenderReader,
  ReceiptVerificationLookup,
  VerifiableReceipt,
} from '@propsquare/application-receivables';
import { composeVerificationToken, parseVerificationToken } from '@propsquare/domain-receivables';
import { isUuid } from '@propsquare/shared-kernel';
import { withRequestTransaction, type Pool } from '@propsquare/platform';
import { open, seal } from './bank-vault';

/**
 * ADR-0008 Addenda A2 and B / RCT-08 / OQ-120 / OQ-159: receipt verification tokens. Three purpose keys are derived from each
 * version of RECEIVABLES_KEK by labelled HMAC-SHA256 (no new secret): the HMAC key that verification uses, the seal key under
 * which the renderer's copy of the token is kept (AES-256-GCM, the receipt id authenticated), and the tenant key that encrypts the
 * token's tenant block (AES-256, one block). No two purposes share a key.
 */
const hmacLabel = (version: number) => `propsquare.receivables.receipt-verification-token.v${version}`;
const sealLabel = (version: number) => `propsquare.receivables.receipt-token-seal.v${version}`;
const tenantLabel = (version: number) => `propsquare.receivables.receipt-token-tenant.v${version}`;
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

/** OQ-159: the subkey that encrypts the tenant block of a token (AES-256, one block), derived for this purpose only. */
export function receiptTokenTenantKey(kek: Buffer, version = 1): Buffer {
  return createHmac('sha256', kek).update(tenantLabel(version)).digest();
}

/** The number of random bytes in a token: 128 bits, the ADR-0008 minimum. */
export const RECEIPT_TOKEN_BYTES = 16;

/** OQ-159: a token whose block decrypts to no UUID is looked up under this tenant, which owns nothing (comparable cost). */
const STAND_IN_TENANT = '00000000-0000-7000-8000-000000000000';

const uuidBytes = (uuid: string): Buffer => Buffer.from(uuid.replace(/-/g, ''), 'hex');
const uuidOf = (bytes: Buffer): string => {
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

/** AES-256 on exactly one 16-byte block (no mode, no padding): the tenant UUID is one block. */
function encryptBlock(key: Buffer, block: Buffer): Buffer {
  const c = createCipheriv('aes-256-ecb', key, null).setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}
function decryptBlock(key: Buffer, block: Buffer): Buffer {
  const d = createDecipheriv('aes-256-ecb', key, null).setAutoPadding(false);
  return Buffer.concat([d.update(block), d.final()]);
}

/**
 * OQ-120 / OQ-159: issues, opens, verifies and unseals receipt tokens with versioned keys. `kek` is the current version
 * (`version`); the keys of versions still stored are in `previous`, so a rotation never breaks an issued receipt (rotation
 * configuration is I8 hardening; ADR-0017 records version 1 only until then). A token is the key-version byte, the tenant UUID
 * encrypted under that version's tenant key, and 128 random bits; the raw token leaves only through `issue` (to be sealed) and
 * `unseal` (to the renderer).
 */
export class ReceiptTokenVault implements ReceiptTokenIssuer, ReceiptTokenCodec {
  private readonly keks: ReadonlyMap<number, Buffer>;

  constructor(
    kek: Buffer,
    private readonly version = 1,
    previous: ReadonlyMap<number, Buffer> = new Map(),
  ) {
    if (!Number.isInteger(version) || version < 1 || version > 255) throw new Error('a token key version is one byte');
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

  /** OQ-159: a fresh token of the tenant under the current key version (the issuer seals it; tests read it). */
  async issueToken(tenantId: string): Promise<{ readonly token: string }> {
    if (!isUuid(tenantId)) throw new Error('a token names a tenant UUID');
    const block = encryptBlock(receiptTokenTenantKey(this.kekOf(this.version), this.version), uuidBytes(tenantId));
    return {
      token: composeVerificationToken(
        this.version,
        new Uint8Array(block),
        new Uint8Array(randomBytes(RECEIPT_TOKEN_BYTES)),
      ),
    };
  }

  /**
   * OQ-159: the tenant the token's prefix names and the HMAC of the whole token under the token's key version. A version that
   * is not configured, or a block that decrypts to no UUID, opens under the current key to a stand-in tenant that owns nothing,
   * so every token costs one decryption, one HMAC and one lookup.
   */
  open(token: string): { tenantId: string; hmac: Uint8Array; keyVersion: number } {
    const parts = parseVerificationToken(token);
    const keyVersion = parts && this.keks.has(parts.keyVersion) ? parts.keyVersion : this.version;
    const block = Buffer.from(parts?.tenantBlock ?? new Uint8Array(16));
    const opened = uuidOf(decryptBlock(receiptTokenTenantKey(this.kekOf(keyVersion), keyVersion), block));
    const tenantId = parts && parts.keyVersion === keyVersion && isUuid(opened) ? opened : STAND_IN_TENANT;
    return { tenantId, hmac: this.hmacOf(token, keyVersion), keyVersion };
  }

  /** ADR-0008: verification compares the HMAC under the version recorded on the receipt, in constant time. */
  verify(token: string, hmac: Uint8Array, version: number): boolean {
    if (!this.keks.has(version)) return false;
    const mine = Buffer.from(this.hmacOf(token, version));
    const theirs = Buffer.from(hmac);
    return mine.length === theirs.length && timingSafeEqual(mine, theirs);
  }

  async issue(receiptId: string, tenantId: string) {
    const { token } = await this.issueToken(tenantId);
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
        // m8 (migration 0076): ps_app cannot select the sealed column; only this function answers it, under the RLS context.
        const { rows } = await client.query<{ sealed: Buffer | null; version: number | null }>(
          `SELECT sealed, key_version AS version FROM receivables.receipt_token_for_render($1)`,
          [receiptId],
        );
        return rows[0] ?? null;
      },
    );
    if (!row || row.sealed === null || row.version === null) return null;
    return this.vault.unseal(new Uint8Array(row.sealed), row.version, receiptId);
  }
}

/**
 * RCT-08 / NFR-08 / OQ-159 (ADR-0008 Addendum B): the public verification read. One ordinary ps_app transaction under the tenant
 * the token carries (ADR-0004: no policy exception, no ps_system, no new role), selecting the receipt with that HMAC and the
 * property name from its stored facts (same schema, same transaction; nothing of the payer). The constant-time check is the
 * caller's. Null when that tenant holds no such receipt.
 */
export class PgReceiptVerificationLookup implements ReceiptVerificationLookup {
  constructor(private readonly pool: Pool) {}

  async find(tenantId: string, hmac: Uint8Array): Promise<VerifiableReceipt | null> {
    if (!isUuid(tenantId) || hmac.length < 16 || hmac.length > 64) return null;
    return withRequestTransaction(this.pool, { tenantId, propertyId: null, userId: null }, async ({ client }) => {
      const { rows } = await client.query<{
        number: string;
        issue_date: string;
        amount_minor: bigint;
        state: VerifiableReceipt['state'];
        token_hmac: Buffer;
        verification_hmac_key_version: number;
        property_name: string | null;
      }>(
        `SELECT r.number, r.issue_date::text AS issue_date, r.amount_minor, r.state, r.token_hmac,
                r.verification_hmac_key_version, d.facts->>'propertyName' AS property_name
           FROM receivables.receipt r
           LEFT JOIN receivables.receipt_document d
             ON d.tenant_id = r.tenant_id AND d.property_id = r.property_id AND d.receipt_id = r.id
          WHERE r.tenant_id = $1 AND r.token_hmac = $2
          LIMIT 2`,
        [tenantId, Buffer.from(hmac)],
      );
      // receipt_token_once: one receipt per HMAC; two answers would mean a collision, so none is shown.
      if (rows.length !== 1) return null;
      const r = rows[0]!;
      return {
        number: r.number,
        issueDate: r.issue_date,
        amountMinor: BigInt(r.amount_minor),
        state: r.state,
        propertyName: r.property_name,
        tokenHmac: new Uint8Array(r.token_hmac),
        tokenHmacKeyVersion: r.verification_hmac_key_version,
      };
    });
  }
}
