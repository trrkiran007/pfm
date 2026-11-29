import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { BankVault, SealedBankDetails } from '@propsquare/application-receivables';
import { validateBankDetails, type BankDetails } from '@propsquare/domain-receivables';

export const IV_LEN = 12;
export const TAG_LEN = 16;

/** The receivables key-encryption key from configuration: base64 for 32 bytes (RECEIVABLES_KEK). */
export function parseReceivablesKek(base64: string | undefined): Buffer {
  if (!base64) throw new Error('RECEIVABLES_KEK is not configured');
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('RECEIVABLES_KEK must decode to 32 bytes');
  return key;
}

/** AES-256-GCM: iv (12) || tag (16) || ciphertext, with the label and identifiers authenticated as associated data. */
export function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

export function open(key: Buffer, sealed: Buffer, aad: string): Buffer {
  if (sealed.length < IV_LEN + TAG_LEN) throw new Error('ciphertext too short');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV_LEN));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(sealed.subarray(IV_LEN, IV_LEN + TAG_LEN));
  return Buffer.concat([decipher.update(sealed.subarray(IV_LEN + TAG_LEN)), decipher.final()]);
}

/** The associated data of a wrapped data key: its key version and its entity. */
const wrapLabel = (version: number, entityId: string) => `receivables.dek:v${version}:${entityId}`;

/**
 * RWA-01 envelope encryption: a random data key per entity, wrapped by the key-encryption key of a version; the bank details are
 * sealed under the data key. The entity id is authenticated, so a value cannot be moved to another
 * entity (entity ids are unique UUIDs), and so is the key version. Plaintext never leaves this module except through `open`, which the application calls only to mask a read.
 */
export class ReceivablesBankVault implements BankVault {
  private readonly keys: ReadonlyMap<number, Buffer>;

  /**
   * `kek` seals under `version` (written as `kek_version`). A value is opened with the key of its own version, so
   * `previous` holds the keys of versions still stored (rotation by re-wrapping, ADR-0014).
   */
  constructor(
    kek: Buffer,
    private readonly version = 1,
    previous: ReadonlyMap<number, Buffer> = new Map(),
  ) {
    this.keys = new Map([...previous, [version, kek]]);
  }

  private keyOf(version: number): Buffer {
    const key = this.keys.get(version);
    if (!key) throw new Error(`the receivables key version ${version} is not configured`);
    return key;
  }

  async seal(details: BankDetails, entityId: string): Promise<SealedBankDetails> {
    const dek = randomBytes(32);
    const wrappedDek = seal(this.keyOf(this.version), dek, wrapLabel(this.version, entityId));
    const sealed = seal(dek, Buffer.from(JSON.stringify(details), 'utf8'), `receivables.bank:${entityId}`);
    return { kekVersion: this.version, wrappedDek: new Uint8Array(wrappedDek), sealed: new Uint8Array(sealed) };
  }

  async open(sealed: SealedBankDetails, entityId: string): Promise<BankDetails> {
    const { kekVersion } = sealed;
    const dek = open(this.keyOf(kekVersion), Buffer.from(sealed.wrappedDek), wrapLabel(kekVersion, entityId));
    const plain = open(dek, Buffer.from(sealed.sealed), `receivables.bank:${entityId}`);
    // OQ-85: a decrypted value must still be a complete bank detail set; the error never echoes its content.
    let parsed: unknown;
    try {
      parsed = JSON.parse(plain.toString('utf8'));
    } catch {
      throw new Error('stored bank details are not in the expected shape');
    }
    const checked = validateBankDetails((parsed ?? {}) as Partial<Record<keyof BankDetails, unknown>>);
    if (!checked.ok) throw new Error('stored bank details are not in the expected shape');
    return checked.value;
  }
}
