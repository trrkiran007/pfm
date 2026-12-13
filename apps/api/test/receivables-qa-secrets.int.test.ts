import { generateKeyPairSync } from 'node:crypto';
import { loadEnv } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServices } from '../src/composition/build';
import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import { type TenantWorld, type World, buildWorld, createProperty } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 1 secrets (RWA-01, ADR-0014 pattern, CLAUDE.md sections 10 and 11): what
 * the server logs while bank details pass through it, and how the receivables key is handled outside development.
 */
let h: LoggedHarness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startLoggedHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const ACCOUNT = '246813579024';
const ACCOUNT_2 = '135792468011';
const HOLDER = 'Log Marker Holder';
const BANK_NAME = 'Log Marker Bank';
const IFSC = 'LOGG0MARK99';
const bank = { accountHolderName: HOLDER, accountNumber: ACCOUNT, ifsc: IFSC, bankName: BANK_NAME };
let gstins = 0;
const gstin = () => `33LOGGE${String(++gstins).padStart(4, '0')}L1Z5`;
let keys = 0;
const key = () => `qa-log-key-${Date.now().toString(36)}-${++keys}-${Math.random().toString(36).slice(2, 10)}`;
const admin = () => a.admin.accessToken;
const body = (over: Record<string, unknown> = {}) => ({
  legalName: 'Log Trust',
  taxRegistration: gstin(),
  bank,
  effectiveFrom: '2025-01-15',
  ...over,
});
const post = (p: string, b: unknown, token = admin()) =>
  h.req('post', `/properties/${p}/collecting-entities`, {
    token,
    body: b,
    headers: { 'Idempotency-Key': key() },
  });

describe('CLAUDE.md section 10 no bank details, names or tokens in logs', () => {
  it('RWA-01: across success, validation, conflict, forbidden, not-found and server-error paths no log line holds bank details', async () => {
    const p = await createProperty(h, admin(), `Logs ${Math.random().toString(36).slice(2, 7)}`);
    const q = await createProperty(h, admin(), `Logs2 ${Math.random().toString(36).slice(2, 7)}`);
    const reg = gstin();
    const NUL = String.fromCharCode(0);
    const created = await post(p, body({ taxRegistration: reg, invoicePrefix: 'LG1', openingPrefix: 'LG2' }));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await post(p, body({ bank: { ...bank, ifsc: 'bad' } }));
    await post(p, body({ bank: { ...bank, accountNumber: `${ACCOUNT}x` } }));
    await post(q, body({ taxRegistration: reg, invoicePrefix: 'LG1', openingPrefix: 'LG2' }));
    await post(p, body({ legalName: `Bad${NUL}Name`, invoicePrefix: 'LG5', openingPrefix: 'LG6' }));
    await post(p, body({ effectiveFrom: '1999-01-15' }));
    await post(a.pm.accessToken, body());
    await post(h.ids.next(), body());
    await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, admin(), {
      version: 1,
      bank: { ...bank, accountNumber: ACCOUNT_2 },
    });
    await h.patch(`/properties/${p}/collecting-entities/${created.body.id}`, admin(), {
      version: 9,
      bank: { ...bank, accountNumber: ACCOUNT_2 },
    });
    await h.get(`/properties/${p}/collecting-entities`, admin());
    const logs = h.logs();
    expect(logs.length, 'the logger captured the requests').toBeGreaterThan(500);
    for (const secret of [ACCOUNT, ACCOUNT_2, IFSC, HOLDER, BANK_NAME]) expect(logs, secret).not.toContain(secret);
    expect(logs).not.toContain(admin());
  });

  it('RWA-01: request log lines carry the method, path and status but never the body', () => {
    const lines = h
      .logs()
      .split('\n')
      .filter((l) => l.includes('/collecting-entities'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).not.toMatch(/accountNumber|accountHolderName|ifsc/i);
  });
});

describe('CLAUDE.md section 11 key handling outside development and test', () => {
  const b64 = (n: number) => Buffer.alloc(32, n).toString('base64');
  const { privateKey } = generateKeyPairSync('ed25519');
  const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const secrets = {
    AUDIT_KEK: b64(21),
    MFA_SECRET_KEY: b64(22),
    AUTH_OTP_PEPPER: 'a-long-enough-test-pepper-value',
    AUTH_JWT_PRIVATE_KEY: PEM,
    S3_ENDPOINT: 'http://127.0.0.1:9',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    // A15 fixture (R32 m7, OQ-389): production also needs the destination HMAC key, and `none` the email-OTP override.
    COMMUNICATIONS_DESTINATION_HMAC_KEY: b64(45),
    MESSAGING_EMAIL_OTP_DISABLED: 'true',
  };
  const env = (over: Record<string, string>) =>
    loadEnv({ DATABASE_URL: h.db.url('ps_app'), REDIS_URL: 'redis://127.0.0.1:6399', ...secrets, ...over });
  const build = (over: Record<string, string>) => buildServices({ env: env(over), pool: h.db.appPool });

  it.each(['staging', 'production'])(
    'RWA-01: in %s the service refuses to start without RECEIVABLES_KEK (no development fallback)',
    async (nodeEnv) => {
      await expect(build({ NODE_ENV: nodeEnv })).rejects.toThrow(/RECEIVABLES_KEK/);
    },
  );

  it('RWA-01: an empty RECEIVABLES_KEK in production is refused like a missing one', async () => {
    await expect(build({ NODE_ENV: 'production', RECEIVABLES_KEK: '' })).rejects.toThrow(/RECEIVABLES_KEK/);
  });

  it.each([
    ['too short', 'AAAA'],
    ['a 64 character hex string', 'ab'.repeat(32)],
    ['31 bytes', Buffer.alloc(31, 5).toString('base64')],
    ['33 bytes', Buffer.alloc(33, 5).toString('base64')],
  ])(
    'RWA-01: a RECEIVABLES_KEK that is %s is refused at start, and the error does not echo the key',
    async (_n, value) => {
      const err = await build({ NODE_ENV: 'production', RECEIVABLES_KEK: value }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err, 'the service started with an invalid key').not.toBeNull();
      expect(err!.message).toMatch(/RECEIVABLES_KEK/);
      expect(err!.message).not.toContain(value);
    },
  );

  it('RWA-01: a valid 32 byte RECEIVABLES_KEK starts the service in production', async () => {
    // A15 (R29 m5): outside development and test the messaging providers are named explicitly (none is a valid choice).
    const built = await build({
      NODE_ENV: 'production',
      RECEIVABLES_KEK: b64(33),
      MESSAGING_EMAIL_PROVIDER: 'none',
      MESSAGING_WHATSAPP_PROVIDER: 'none',
    });
    expect(built.services.receivables).toBeDefined();
  });

  it('RWA-01: the receivables key is separate from the audit key: bank details sealed under one key do not open under the other', async () => {
    const { ReceivablesBankVault } = await import('@propsquare/infrastructure-receivables');
    const sealed = await new ReceivablesBankVault(Buffer.alloc(32, 41)).seal(bank, 'entity-1');
    await expect(new ReceivablesBankVault(Buffer.alloc(32, 42)).open(sealed, 'entity-1')).rejects.toThrow();
    await expect(new ReceivablesBankVault(Buffer.alloc(32, 41)).open(sealed, 'entity-2')).rejects.toThrow();
    expect(await new ReceivablesBankVault(Buffer.alloc(32, 41)).open(sealed, 'entity-1')).toEqual(bank);
  });
});
