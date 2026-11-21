import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptValue,
  encryptValue,
  newDataKey,
  parseKek,
  PLATFORM_SCOPE,
  unwrapDataKey,
  wrapDataKey,
} from './pii-crypto';

const SUBJECT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const AUDIT = '0193a1c2-7b4e-7c1d-9f00-0000000000c3';

describe('OQ-16 / ADR-0014 key encryption key', () => {
  it('OQ-16: parseKek accepts exactly 32 base64 bytes', () => {
    const key = randomBytes(32);
    expect(parseKek(key.toString('base64')).equals(key)).toBe(true);
  });

  it.each([undefined, '', Buffer.alloc(16).toString('base64'), Buffer.alloc(33).toString('base64'), 'not base64!!'])(
    'OQ-16: parseKek rejects %j',
    (v) => {
      expect(() => parseKek(v)).toThrow(/AUDIT_KEK/);
    },
  );

  it('ADR-0014: the platform scope sentinel is the all-zero uuid', () => {
    expect(PLATFORM_SCOPE).toBe('00000000-0000-0000-0000-000000000000');
  });
});

describe('OQ-16 data key wrapping', () => {
  const kek = randomBytes(32);

  it('OQ-16: a wrapped data key unwraps to the same key and the wrapped form does not contain it', () => {
    const dek = newDataKey();
    expect(dek).toHaveLength(32);
    const wrapped = wrapDataKey(kek, dek, TENANT, SUBJECT);
    expect(wrapped.includes(dek)).toBe(false);
    expect(unwrapDataKey(kek, wrapped, TENANT, SUBJECT).equals(dek)).toBe(true);
  });

  it('OQ-16: every key and every wrapping is fresh (random DEK, random IV)', () => {
    expect(newDataKey().equals(newDataKey())).toBe(false);
    const dek = newDataKey();
    expect(wrapDataKey(kek, dek, TENANT, SUBJECT).equals(wrapDataKey(kek, dek, TENANT, SUBJECT))).toBe(false);
  });

  it('OQ-16: unwrapping needs the same KEK, tenant scope and subject (keys cannot be swapped between subjects or tenants)', () => {
    const wrapped = wrapDataKey(kek, newDataKey(), TENANT, SUBJECT);
    expect(() => unwrapDataKey(randomBytes(32), wrapped, TENANT, SUBJECT)).toThrow();
    expect(() => unwrapDataKey(kek, wrapped, PLATFORM_SCOPE, SUBJECT)).toThrow();
    expect(() => unwrapDataKey(kek, wrapped, TENANT, AUDIT)).toThrow();
  });

  it('OQ-16: tampering with a wrapped key or truncating it is detected', () => {
    const wrapped = wrapDataKey(kek, newDataKey(), TENANT, SUBJECT);
    const flipped = Buffer.from(wrapped);
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 0xff;
    expect(() => unwrapDataKey(kek, flipped, TENANT, SUBJECT)).toThrow();
    expect(() => unwrapDataKey(kek, wrapped.subarray(0, 20), TENANT, SUBJECT)).toThrow(/too short/);
  });
});

describe('OQ-16 value encryption', () => {
  const dek = newDataKey();

  it.each([
    ['text', 'ravi@example.test'],
    ['number', 42],
    ['object', { name: 'Ravi', phone: '+919876543210' }],
    ['array', ['a', 'b']],
    ['boolean', false],
  ])('OQ-16: a %s value round-trips through AES-256-GCM', (_n, value) => {
    const sealed = encryptValue(dek, value, AUDIT, 0);
    expect(decryptValue(dek, sealed, AUDIT, 0)).toEqual(value);
  });

  it('OQ-16: the ciphertext does not contain the plaintext', () => {
    const sealed = encryptValue(dek, 'ravi@example.test', AUDIT, 0);
    expect(sealed.toString('utf8')).not.toContain('ravi@example.test');
    expect(sealed.toString('base64')).not.toContain(Buffer.from('ravi@example.test').toString('base64'));
  });

  it('OQ-16: the ciphertext is bound to its audit row and index: it cannot be replayed on another record or slot', () => {
    const sealed = encryptValue(dek, 'secret', AUDIT, 0);
    expect(() => decryptValue(dek, sealed, AUDIT, 1)).toThrow();
    expect(() => decryptValue(dek, sealed, SUBJECT, 0)).toThrow();
  });

  it("OQ-16: another subject's key cannot decrypt", () => {
    expect(() => decryptValue(newDataKey(), encryptValue(dek, 'secret', AUDIT, 0), AUDIT, 0)).toThrow();
  });

  it('OQ-16: encrypting the same value twice gives different ciphertexts', () => {
    expect(encryptValue(dek, 'x', AUDIT, 0).equals(encryptValue(dek, 'x', AUDIT, 0))).toBe(false);
  });
});
