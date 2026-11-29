import { randomBytes } from 'node:crypto';
import type { GatewaySecretVault, GatewaySecrets, SealedGatewaySecrets } from '@propsquare/application-receivables';
import { open, seal } from './bank-vault';

/**
 * PAY-08 / BR-PAY-09: envelope encryption of the gateway secrets, the same scheme as the bank details (ADR-0014 pattern): a random
 * data key per credential, wrapped by the receivables key-encryption key of its version, and the two secrets sealed under the data
 * key with the credential id authenticated as associated data. A value cannot be moved to another credential, and a key version
 * still stored keeps decrypting after rotation (`previous`).
 */
export class ReceivablesGatewayVault implements GatewaySecretVault {
  private readonly keys: ReadonlyMap<number, Buffer>;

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

  async seal(secrets: GatewaySecrets, credentialId: string): Promise<SealedGatewaySecrets> {
    const dek = randomBytes(32);
    const wrappedDek = seal(this.keyOf(this.version), dek, wrapLabel(this.version, credentialId));
    return {
      kekVersion: this.version,
      wrappedDek: new Uint8Array(wrappedDek),
      keySecretSealed: new Uint8Array(seal(dek, Buffer.from(secrets.keySecret, 'utf8'), keyLabel(credentialId))),
      webhookSecretSealed: new Uint8Array(
        seal(dek, Buffer.from(secrets.webhookSecret, 'utf8'), webhookLabel(credentialId)),
      ),
    };
  }

  async open(sealed: SealedGatewaySecrets, credentialId: string): Promise<GatewaySecrets> {
    const dek = open(
      this.keyOf(sealed.kekVersion),
      Buffer.from(sealed.wrappedDek),
      wrapLabel(sealed.kekVersion, credentialId),
    );
    return {
      keySecret: open(dek, Buffer.from(sealed.keySecretSealed), keyLabel(credentialId)).toString('utf8'),
      webhookSecret: open(dek, Buffer.from(sealed.webhookSecretSealed), webhookLabel(credentialId)).toString('utf8'),
    };
  }
}

const wrapLabel = (version: number, credentialId: string) => `receivables.gateway-dek:v${version}:${credentialId}`;
const keyLabel = (credentialId: string) => `receivables.gateway-key:${credentialId}`;
const webhookLabel = (credentialId: string) => `receivables.gateway-webhook:${credentialId}`;
