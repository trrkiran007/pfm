import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** All-zero tenant scope for platform-level audit rows (ADR-0014). */
export const PLATFORM_SCOPE = '00000000-0000-0000-0000-000000000000';

const IV_LEN = 12;
const TAG_LEN = 16;

/** Parse the base64 32-byte key-encryption key from configuration. */
export function parseKek(base64: string | undefined): Buffer {
  if (!base64) throw new Error('AUDIT_KEK is not configured');
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('AUDIT_KEK must decode to 32 bytes');
  return key;
}

function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

function open(key: Buffer, sealed: Buffer, aad: string): Buffer {
  if (sealed.length < IV_LEN + TAG_LEN) throw new Error('ciphertext too short');
  const iv = sealed.subarray(0, IV_LEN);
  const tag = sealed.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.subarray(IV_LEN + TAG_LEN)), decipher.final()]);
}

export const newDataKey = (): Buffer => randomBytes(32);

/** Wrap a subject's data key with the KEK; AAD binds it to (scope, subject) so keys cannot be swapped. */
export const wrapDataKey = (kek: Buffer, dek: Buffer, scope: string, subjectId: string): Buffer =>
  seal(kek, dek, `dek:${scope}:${subjectId}`);
export const unwrapDataKey = (kek: Buffer, wrapped: Buffer, scope: string, subjectId: string): Buffer =>
  open(kek, wrapped, `dek:${scope}:${subjectId}`);

/** Encrypt one PII value (JSON-serialised) bound to its audit row and index. */
export const encryptValue = (dek: Buffer, value: unknown, auditId: string, idx: number): Buffer =>
  seal(dek, Buffer.from(JSON.stringify(value), 'utf8'), `pii:${auditId}:${idx}`);
export const decryptValue = (dek: Buffer, sealed: Buffer, auditId: string, idx: number): unknown =>
  JSON.parse(open(dek, sealed, `pii:${auditId}:${idx}`).toString('utf8'));
