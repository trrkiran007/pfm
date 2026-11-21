import { SignJWT, importPKCS8 } from 'jose';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  Argon2PasswordHasher,
  CryptoRandomSource,
  FakeInvitationSender,
  FakeOtpSender,
  HmacSecretHasher,
  JoseAccessTokenIssuer,
  RfcTotpService,
  totpAt,
} from './security';

describe('NFR-07 Argon2id password hashing', () => {
  const hasher = new Argon2PasswordHasher();

  it('NFR-07: hashes with Argon2id and the OWASP parameters (19 MiB, 2 iterations, 1 lane), salted per hash', async () => {
    const a = await hasher.hash('correct horse battery staple');
    const b = await hasher.hash('correct horse battery staple');
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('correct horse');
  });

  it('NFR-07: verify accepts the right password and rejects wrong, empty and garbage-hash inputs without throwing', async () => {
    const h = await hasher.hash('s3cret-Passw0rd!');
    expect(await hasher.verify(h, 's3cret-Passw0rd!')).toBe(true);
    expect(await hasher.verify(h, 's3cret-Passw0rd')).toBe(false);
    expect(await hasher.verify(h, '')).toBe(false);
    expect(await hasher.verify('not-a-hash', 'x')).toBe(false);
    expect(await hasher.verify('', 'x')).toBe(false);
  });
});

describe('ADR-0013 secret hashing and randomness', () => {
  it('ADR-0013: HMAC needs a pepper of at least 16 characters, is deterministic and depends on the pepper', () => {
    expect(() => new HmacSecretHasher('short')).toThrow(/16 characters/);
    const a = new HmacSecretHasher('a-sufficiently-long-pepper');
    const b = new HmacSecretHasher('another-sufficiently-long-pepper');
    expect(a.hmac('login:123456')).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hmac('login:123456')).toBe(a.hmac('login:123456'));
    expect(a.hmac('login:123456')).not.toBe(b.hmac('login:123456'));
    expect(a.hmac('login:123456')).not.toBe(a.hmac('login:123457'));
  });

  it('ADR-0013: sha256 matches the known test vector (refresh and invitation tokens)', () => {
    expect(new HmacSecretHasher('a-sufficiently-long-pepper').sha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('ADR-0013: equals compares hex digests in constant time and rejects length mismatch, empty and non-hex input', () => {
    const h = new HmacSecretHasher('a-sufficiently-long-pepper');
    const d = h.hmac('x');
    expect(h.equals(d, d)).toBe(true);
    expect(h.equals(d, h.hmac('y'))).toBe(false);
    expect(h.equals(d, d.slice(0, 62))).toBe(false);
    expect(h.equals('', '')).toBe(false);
    expect(h.equals('zz', 'zz')).toBe(false);
  });

  it('BR-ACC-03: OTP codes are always exactly 6 digits (zero padded) and vary', () => {
    const r = new CryptoRandomSource();
    const codes = Array.from({ length: 300 }, () => r.otpCode(6));
    for (const c of codes) expect(c).toMatch(/^\d{6}$/);
    expect(new Set(codes).size).toBeGreaterThan(250);
    expect(r.otpCode(4)).toMatch(/^\d{4}$/);
  });

  it('ADR-0013: tokens carry 256 bits, are URL-safe and unique', () => {
    const r = new CryptoRandomSource();
    const t = r.token(32);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set(Array.from({ length: 100 }, () => r.token())).size).toBe(100);
    expect(r.token(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

describe('ADR-0013 EdDSA access tokens', () => {
  const claims = {
    sub: '0193a1c2-7b4e-7c1d-9f00-0000000000a1',
    sid: '0193a1c2-7b4e-7c1d-9f00-0000000000a2',
    tid: '0193a1c2-7b4e-7c1d-9f00-0000000000a3',
    pid: null,
    scp: 'tenant' as const,
  };
  const T0 = new Date('2026-04-01T10:00:00Z');

  it('ADR-0013: an issued token verifies to the same claims and expires in 15 minutes', async () => {
    const issuer = await JoseAccessTokenIssuer.ephemeral(() => T0);
    const t = await issuer.issue(claims);
    expect(t.expiresAt).toEqual(new Date(T0.getTime() + 15 * 60_000));
    expect(await issuer.verify(t.token)).toEqual(claims);
    const header = JSON.parse(Buffer.from(t.token.split('.')[0] as string, 'base64url').toString('utf8'));
    expect(header).toMatchObject({ alg: 'EdDSA', typ: 'JWT' });
  });

  it('ADR-0013: platform tokens carry no tenant or property', async () => {
    const issuer = await JoseAccessTokenIssuer.ephemeral(() => T0);
    const t = await issuer.issue({ ...claims, tid: null, pid: null, scp: 'platform' });
    expect(await issuer.verify(t.token)).toMatchObject({ tid: null, pid: null, scp: 'platform' });
  });

  it('ADR-0013: a token is rejected after 15 minutes, tampered, signed by another key, or malformed', async () => {
    let now = T0;
    const issuer = await JoseAccessTokenIssuer.ephemeral(() => now);
    const other = await JoseAccessTokenIssuer.ephemeral(() => now);
    const { token } = await issuer.issue(claims);
    now = new Date(T0.getTime() + 14 * 60_000);
    expect(await issuer.verify(token)).not.toBeNull();
    now = new Date(T0.getTime() + 16 * 60_000);
    expect(await issuer.verify(token)).toBeNull();
    now = T0;
    const [h, p, s] = token.split('.') as [string, string, string];
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), scp: 'platform' }),
    ).toString('base64url');
    expect(await issuer.verify(`${h}.${forged}.${s}`)).toBeNull();
    expect(await other.verify(token)).toBeNull();
    for (const bad of ['', 'abc', 'a.b.c', `${h}.${p}.`, `${h}.${p}`]) expect(await issuer.verify(bad)).toBeNull();
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${p}.`;
    expect(await issuer.verify(none)).toBeNull();
  });

  it('ADR-0013: tokens with a wrong issuer, audience, scope or malformed ids are rejected even when correctly signed', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const issuer = await JoseAccessTokenIssuer.fromPem(privatePem, publicPem, 'k1', () => T0);
    const key = await importPKCS8(privatePem, 'EdDSA');
    const iat = Math.floor(T0.getTime() / 1000);
    const sign = (payload: Record<string, unknown>, iss = 'propsquare.app', aud = 'propsquare-api') =>
      new SignJWT(payload)
        .setProtectedHeader({ alg: 'EdDSA' })
        .setSubject(claims.sub)
        .setIssuer(iss)
        .setAudience(aud)
        .setIssuedAt(iat)
        .setExpirationTime(iat + 900)
        .sign(key);
    const ok = { sid: claims.sid, tid: claims.tid, pid: null, scp: 'tenant' };
    expect(await issuer.verify(await sign(ok))).toMatchObject({ sub: claims.sub });
    expect(await issuer.verify(await sign(ok, 'evil.app'))).toBeNull();
    expect(await issuer.verify(await sign(ok, 'propsquare.app', 'other-api'))).toBeNull();
    expect(await issuer.verify(await sign({ ...ok, scp: 'root' }))).toBeNull();
    expect(await issuer.verify(await sign({ ...ok, tid: 'not-a-uuid' }))).toBeNull();
    expect(await issuer.verify(await sign({ ...ok, pid: 42 }))).toBeNull();
    expect(await issuer.verify(await sign({ tid: claims.tid, pid: null, scp: 'tenant' }))).toBeNull(); // no sid
  });
});

describe('IAM-08 TOTP (RFC 6238)', () => {
  // RFC 6238 appendix B, SHA-1, secret "12345678901234567890".
  const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ])('IAM-08: RFC 6238 vector at T=%i is %s (8 digits) and its last six digits for 6 digits', (t, code) => {
    expect(totpAt(SECRET, new Date(t * 1000), 30, 8)).toBe(code);
    expect(totpAt(SECRET, new Date(t * 1000))).toBe(code.slice(2));
  });

  const svc = new RfcTotpService(randomBytes(32));
  const now = new Date('2026-04-01T10:00:00Z');

  it('IAM-08: secrets are 160-bit base32 and the otpauth URI follows the key-URI format', () => {
    const s = svc.newSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(svc.newSecret()).not.toBe(s);
    const uri = svc.otpauthUri(s, 'a@example.test');
    expect(uri).toBe(
      `otpauth://totp/PropSquare%3Aa%40example.test?secret=${s}&issuer=PropSquare&algorithm=SHA1&digits=6&period=30`,
    );
  });

  it('IAM-08: the current code and one step either side are accepted; two steps away, malformed or wrong codes are not', () => {
    const s = svc.newSecret();
    for (const d of [-1, 0, 1]) expect(svc.verify(s, totpAt(s, new Date(now.getTime() + d * 30_000)), now)).toBe(true);
    for (const d of [-3, 3]) expect(svc.verify(s, totpAt(s, new Date(now.getTime() + d * 30_000)), now)).toBe(false);
    const good = totpAt(s, now);
    const bad = good === '000000' ? '000001' : '000000';
    expect(svc.verify(s, bad, now)).toBe(false);
    for (const m of ['12345', '1234567', 'abcdef', '', ' 123456']) expect(svc.verify(s, m, now)).toBe(false);
  });

  it('IAM-08: the stored secret is sealed with AES-256-GCM (random IV), opens to the secret, and tampering or another key fails', () => {
    const s = svc.newSecret();
    const sealed = svc.seal(s);
    expect(Buffer.from(sealed).toString('latin1')).not.toContain(s);
    expect(Buffer.from(sealed).equals(Buffer.from(svc.seal(s)))).toBe(false);
    expect(svc.open(sealed)).toBe(s);
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 1;
    expect(() => svc.open(tampered)).toThrow();
    expect(() => new RfcTotpService(randomBytes(32)).open(sealed)).toThrow();
    expect(() => new RfcTotpService(randomBytes(16))).toThrow(/32 bytes/);
  });
});

describe('OQ-12 delivery fakes', () => {
  it('OQ-12: the fake OTP sender records messages, calls the dev hook, and keeps at most 1000', async () => {
    const seen: string[] = [];
    const f = new FakeOtpSender((m) => seen.push(m.code));
    await f.send({ kind: 'email', value: 'a@example.test' }, '123456', 'login');
    expect(f.sent).toEqual([{ to: { kind: 'email', value: 'a@example.test' }, code: '123456', purpose: 'login' }]);
    expect(seen).toEqual(['123456']);
    for (let i = 0; i < 1100; i++)
      await f.send({ kind: 'mobile', value: '+919876543210' }, String(i).padStart(6, '0'), 'login');
    expect(f.sent).toHaveLength(1000);
  });

  it('OQ-12: the fake invitation sender records the token and tenant, not the expiry', async () => {
    const f = new FakeInvitationSender();
    await f.send({
      to: { kind: 'email', value: 'a@example.test' },
      token: 't'.repeat(43),
      tenantName: 'Acme',
      role: 'AUDITOR',
      expiresAt: new Date(),
    });
    expect(f.sent[0]).toEqual({
      to: { kind: 'email', value: 'a@example.test' },
      token: 't'.repeat(43),
      tenantName: 'Acme',
      role: 'AUDITOR',
    });
  });
});
