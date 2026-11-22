import { describe, expect, it } from 'vitest';
import { parseReceivablesKek, ReceivablesBankVault } from './bank-vault';

const KEK = Buffer.alloc(32, 5).toString('base64');
const BANK = {
  accountHolderName: 'Green Meadows Maintenance Trust',
  accountNumber: '123456789012',
  ifsc: 'TEST0001234',
  bankName: 'Synthetic Test Bank',
};
const ENTITY = '0195f3a0-0000-7000-8000-000000000011';
const OTHER_ENTITY = '0195f3a0-0000-7000-8000-000000000012';

describe('RWA-01 bank details envelope encryption', () => {
  it('RWA-01: the key-encryption key must be configured and decode to 32 bytes', () => {
    expect(() => parseReceivablesKek(undefined)).toThrow(/RECEIVABLES_KEK/);
    expect(() => parseReceivablesKek(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
    expect(parseReceivablesKek(KEK)).toHaveLength(32);
  });

  it('RWA-01: sealed bank details never carry the account number or the IFSC in clear', async () => {
    const vault = new ReceivablesBankVault(parseReceivablesKek(KEK));
    const sealed = await vault.seal(BANK, ENTITY);
    const bytes = Buffer.concat([Buffer.from(sealed.wrappedDek), Buffer.from(sealed.sealed)]);
    expect(bytes.includes(Buffer.from('123456789012'))).toBe(false);
    expect(bytes.includes(Buffer.from('TEST0001234'))).toBe(false);
  });

  it('RWA-01 / OQ-85: a decrypted value that is not a bank detail set is refused, and the error names no value', async () => {
    const vault = new ReceivablesBankVault(Buffer.from(KEK, 'base64'));
    const sealed = await vault.seal({ accountHolderName: 'Synthetic Holder' } as unknown as typeof BANK, ENTITY);
    const err = await vault.open(sealed, ENTITY).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).not.toContain('Synthetic Holder');
  });

  it('RWA-01: open returns the sealed details', async () => {
    const vault = new ReceivablesBankVault(parseReceivablesKek(KEK));
    const sealed = await vault.seal(BANK, ENTITY);
    expect(await vault.open(sealed, ENTITY)).toEqual(BANK);
  });

  it('RWA-01: every seal uses a new data key and nonce', async () => {
    const vault = new ReceivablesBankVault(parseReceivablesKek(KEK));
    const a = await vault.seal(BANK, ENTITY);
    const b = await vault.seal(BANK, ENTITY);
    expect(Buffer.from(a.sealed).equals(Buffer.from(b.sealed))).toBe(false);
    expect(Buffer.from(a.wrappedDek).equals(Buffer.from(b.wrappedDek))).toBe(false);
  });

  it('RWA-01: a sealed value opened for another entity fails (the entity id is authenticated)', async () => {
    const vault = new ReceivablesBankVault(parseReceivablesKek(KEK));
    const sealed = await vault.seal(BANK, ENTITY);
    await expect(vault.open(sealed, OTHER_ENTITY)).rejects.toThrow();
  });

  it('RWA-01: a tampered ciphertext fails to open', async () => {
    const vault = new ReceivablesBankVault(parseReceivablesKek(KEK));
    const sealed = await vault.seal(BANK, ENTITY);
    const tampered = Buffer.from(sealed.sealed);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    await expect(vault.open({ wrappedDek: sealed.wrappedDek, sealed: tampered }, ENTITY)).rejects.toThrow();
  });

  it('RWA-01: a different key-encryption key cannot open the details', async () => {
    const a = new ReceivablesBankVault(parseReceivablesKek(KEK));
    const b = new ReceivablesBankVault(parseReceivablesKek(Buffer.alloc(32, 6).toString('base64')));
    const sealed = await a.seal(BANK, ENTITY);
    await expect(b.open(sealed, ENTITY)).rejects.toThrow();
  });
});
