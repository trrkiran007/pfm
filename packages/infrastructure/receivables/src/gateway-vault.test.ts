import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReceivablesGatewayVault } from './gateway-vault';

/**
 * PAY-08 / BR-PAY-09 (I5 slice 1): the gateway secrets are sealed under a data key per credential. A key version still stored keeps
 * decrypting after rotation; a value cannot be moved to another credential; the plaintext never appears in the sealed bytes.
 * Synthetic secrets only (OQ-101): no real gateway key is used in any test.
 */
const SECRETS = { keySecret: 'SYNTH-key-secret-0001', webhookSecret: 'SYNTH-webhook-secret-0001' };
const CRED_A = '0196f700-0000-7000-8000-00000000000a';
const CRED_B = '0196f700-0000-7000-8000-00000000000b';
const kek1 = randomBytes(32);
const kek2 = randomBytes(32);

describe('PAY-08 gateway secret envelope (KEK rotation, credential binding)', () => {
  it('PAY-08: sealed secrets open with the vault that sealed them', async () => {
    const vault = new ReceivablesGatewayVault(kek1, 1);
    const sealed = await vault.seal(SECRETS, CRED_A);
    expect(await vault.open(sealed, CRED_A)).toEqual(SECRETS);
  });

  it('PAY-08: the key secret and the webhook secret never appear in the sealed bytes', async () => {
    const sealed = await new ReceivablesGatewayVault(kek1, 1).seal(SECRETS, CRED_A);
    const bytes = Buffer.concat([
      Buffer.from(sealed.wrappedDek),
      Buffer.from(sealed.keySecretSealed),
      Buffer.from(sealed.webhookSecretSealed),
    ]).toString('latin1');
    expect(bytes).not.toContain(SECRETS.keySecret);
    expect(bytes).not.toContain(SECRETS.webhookSecret);
  });

  it('PAY-08: after rotation to version 2, a value sealed under version 1 still opens (kek_version selects the key)', async () => {
    const before = await new ReceivablesGatewayVault(kek1, 1).seal(SECRETS, CRED_A);
    const rotated = new ReceivablesGatewayVault(kek2, 2, new Map([[1, kek1]]));
    expect(await rotated.open(before, CRED_A)).toEqual(SECRETS);
    const after = await rotated.seal(SECRETS, CRED_B);
    expect(after.kekVersion).toBe(2);
    expect(await rotated.open(after, CRED_B)).toEqual(SECRETS);
  });

  it('PAY-08: a version that is no longer configured cannot open a value (fail closed)', async () => {
    const sealed = await new ReceivablesGatewayVault(kek1, 1).seal(SECRETS, CRED_A);
    await expect(new ReceivablesGatewayVault(kek2, 2).open(sealed, CRED_A)).rejects.toThrow();
  });

  it('BR-PAY-09: a sealed credential cannot be opened as another credential (the id is authenticated)', async () => {
    const vault = new ReceivablesGatewayVault(kek1, 1);
    const sealed = await vault.seal(SECRETS, CRED_A);
    await expect(vault.open(sealed, CRED_B)).rejects.toThrow();
  });
});
