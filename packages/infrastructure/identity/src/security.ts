import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import type {
  AccessTokenClaims,
  AccessTokenIssuer,
  InvitationSender,
  OtpSender,
  PasswordHasher,
  RandomSource,
  SecretHasher,
  TotpService,
} from '@propsquare/application-identity';
import { SESSION_POLICY, type Identifier, type OtpPurpose } from '@propsquare/domain-identity';
import type { TenantRole } from '@propsquare/shared-kernel';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { importPKCS8, importSPKI, jwtVerify, SignJWT, type CryptoKey, type KeyObject } from 'jose';

/** NFR-07 / ADR-0013: Argon2id with OWASP parameters (19 MiB, 2 iterations, 1 lane). */
export class Argon2PasswordHasher implements PasswordHasher {
  hash(password: string) {
    return argonHash(password, { algorithm: 2, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
  }
  async verify(hash: string, password: string) {
    try {
      return await argonVerify(hash, password);
    } catch {
      return false;
    }
  }
}

/** HMAC with a server pepper for OTP codes and identifiers; SHA-256 for high-entropy tokens. */
export class HmacSecretHasher implements SecretHasher {
  constructor(private readonly pepper: string) {
    if (pepper.length < 16) throw new Error('AUTH_OTP_PEPPER must be at least 16 characters');
  }
  hmac(value: string) {
    return createHmac('sha256', this.pepper).update(value, 'utf8').digest('hex');
  }
  sha256(value: string) {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }
  equals(a: string, b: string) {
    const x = Buffer.from(a, 'hex');
    const y = Buffer.from(b, 'hex');
    return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
  }
}

export class CryptoRandomSource implements RandomSource {
  otpCode(digits: number) {
    return String(randomInt(0, 10 ** digits)).padStart(digits, '0');
  }
  token(bytes = 32) {
    return randomBytes(bytes).toString('base64url');
  }
}

/** ADR-0013: EdDSA (Ed25519) access tokens, 15 minutes, verified with the public key. */
export class JoseAccessTokenIssuer implements AccessTokenIssuer {
  private constructor(
    private readonly privateKey: CryptoKey | KeyObject,
    private readonly publicKey: CryptoKey | KeyObject,
    private readonly kid: string,
    private readonly now: () => Date,
  ) {}

  static async fromPem(privatePem: string, publicPem: string, kid: string, now: () => Date = () => new Date()) {
    return new JoseAccessTokenIssuer(
      await importPKCS8(privatePem, 'EdDSA'),
      await importSPKI(publicPem, 'EdDSA'),
      kid,
      now,
    );
  }

  /** Development/test only: an ephemeral key pair (tokens die with the process). */
  static async ephemeral(now: () => Date = () => new Date()) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return new JoseAccessTokenIssuer(privateKey, publicKey, 'ephemeral', now);
  }

  async issue(claims: AccessTokenClaims) {
    const iat = Math.floor(this.now().getTime() / 1000);
    const exp = iat + SESSION_POLICY.accessTokenTtlSeconds;
    const token = await new SignJWT({ sid: claims.sid, tid: claims.tid, pid: claims.pid, scp: claims.scp })
      .setProtectedHeader({ alg: 'EdDSA', kid: this.kid, typ: 'JWT' })
      .setSubject(claims.sub)
      .setIssuer('propsquare.app')
      .setAudience('propsquare-api')
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.privateKey);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  async verify(token: string): Promise<AccessTokenClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        issuer: 'propsquare.app',
        audience: 'propsquare-api',
        algorithms: ['EdDSA'],
        currentDate: this.now(),
      });
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      const opt = (v: unknown) =>
        v === null || v === undefined ? null : typeof v === 'string' && uuid.test(v) ? v : undefined;
      const tid = opt(payload.tid);
      const pid = opt(payload.pid);
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string' || tid === undefined || pid === undefined)
        return null;
      if (payload.scp !== 'tenant' && payload.scp !== 'platform') return null;
      return { sub: payload.sub, sid: payload.sid, tid, pid, scp: payload.scp };
    } catch {
      return null;
    }
  }
}

// ---------- TOTP (IAM-08): RFC 6238, SHA-1, 30 s, 6 digits; secret sealed with AES-256-GCM ----------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const base32Encode = (buf: Buffer) => {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
};
const base32Decode = (s: string) => {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('bad base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

export function totpAt(secretB32: string, time: Date, step = 30, digits = 6): string {
  const counter = Math.floor(time.getTime() / 1000 / step);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const offset = (h[h.length - 1] as number) & 0xf;
  const code =
    (((h[offset] as number) & 0x7f) << 24) |
    ((h[offset + 1] as number) << 16) |
    ((h[offset + 2] as number) << 8) |
    (h[offset + 3] as number);
  return String(code % 10 ** digits).padStart(digits, '0');
}

export class RfcTotpService implements TotpService {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error('MFA_SECRET_KEY must decode to 32 bytes');
  }
  newSecret() {
    return base32Encode(randomBytes(20));
  }
  otpauthUri(secret: string, label: string) {
    return `otpauth://totp/${encodeURIComponent(`PropSquare:${label}`)}?secret=${secret}&issuer=PropSquare&algorithm=SHA1&digits=6&period=30`;
  }
  /** Accepts the current step and one step either side (clock drift). */
  verify(secret: string, code: string, now: Date) {
    if (!/^\d{6}$/.test(code)) return false;
    return [-1, 0, 1].some((d) => {
      const expected = totpAt(secret, new Date(now.getTime() + d * 30_000));
      return timingSafeEqual(Buffer.from(expected), Buffer.from(code));
    });
  }
  seal(secret: string) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]);
  }
  open(sealed: Uint8Array) {
    const b = Buffer.from(sealed);
    const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
}

// ---------- Delivery fakes (OQ-19, OQ-12): real SMS/email adapters arrive with LG-03 / I7 ----------

export interface SentOtp {
  readonly to: Identifier;
  readonly code: string;
  readonly purpose: OtpPurpose;
}
export interface SentInvitation {
  readonly to: Identifier;
  readonly token: string;
  readonly tenantName: string;
  readonly role: TenantRole;
}

/** Captures messages in memory; tests read `sent`. In local dev a logger callback prints them. */
export class FakeOtpSender implements OtpSender {
  readonly sent: SentOtp[] = [];
  constructor(private readonly onSend?: (m: SentOtp) => void) {}
  async send(to: Identifier, code: string, purpose: OtpPurpose) {
    const m = { to, code, purpose };
    this.sent.push(m);
    if (this.sent.length > 1000) this.sent.shift();
    this.onSend?.(m);
  }
}

export class FakeInvitationSender implements InvitationSender {
  readonly sent: SentInvitation[] = [];
  constructor(private readonly onSend?: (m: SentInvitation) => void) {}
  async send(input: { to: Identifier; token: string; tenantName: string; role: TenantRole; expiresAt: Date }) {
    const m = { to: input.to, token: input.token, tenantName: input.tenantName, role: input.role };
    this.sent.push(m);
    if (this.sent.length > 1000) this.sent.shift();
    this.onSend?.(m);
  }
}
