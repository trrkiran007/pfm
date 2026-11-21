import { Argon2PasswordHasher, totpAt } from '@propsquare/infrastructure-identity';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEVICE, startHarness, TEST_PASSWORD, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  freshToken,
  lastCode,
  login,
  loginPassword,
  provisionTenant,
  uniqueEmail,
  type World,
} from './support/world';

let h: Harness;
let w: World;
const MIN = 60_000;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  h.clock.reset();
  await h?.close();
});

const bodyOf = (res: { body: { error?: { code: string; message: string; details: unknown[] } } }) => res.body.error;
const otpRequest = (email: string, purpose?: 'login' | 'password_reset') =>
  h.post('/auth/otp/request', null, { email, ...(purpose ? { purpose } : {}) });

/**
 * A front-desk user with a known password in the demo tenant, created through the invitation flow.
 * The session and device created by accepting the invitation are ended so each test starts with none.
 */
async function newUser() {
  const u = await createStaff(h, w.alpha.admin.accessToken, 'FRONT_DESK', [w.alpha.p1], 'fd');
  const dev = await h.db.superPool.query('SELECT device_id FROM identity.session WHERE id = $1', [u.sessionId]);
  await h.del(`/me/devices/${dev.rows[0].device_id as string}`, u.accessToken).expect(200);
  return u;
}

/** A verified user inserted directly: no invitation, so no OTP has been issued for it yet. */
async function dbUser() {
  const email = uniqueEmail('direct');
  await h.db.superPool.query(
    `INSERT INTO identity."user" (id, email, email_verified_at, password_hash, status) VALUES ($1, $2, now(), $3, 'active')`,
    [h.ids.next(), email, await new Argon2PasswordHasher().hash(TEST_PASSWORD)],
  );
  return { email };
}

describe('IAM-01 OTP login', () => {
  it('IAM-01: Given a known email, When requesting and verifying the code, Then the user is signed in with tokens', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    expect(req.body).toEqual({ challengeId: expect.any(String), expiresAt: expect.any(String) });
    const res = await h
      .post('/auth/otp/verify', null, {
        challengeId: req.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'login'),
        device: DEVICE,
      })
      .expect(200);
    expect(res.body).toMatchObject({
      userId: u.userId,
      context: { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1, scope: 'tenant' },
    });
    expect(res.body.accessToken.split('.')).toHaveLength(3);
    expect(res.body.refreshToken.length).toBeGreaterThan(30);
    const me = await h.get('/me', res.body.accessToken).expect(200);
    expect(me.body.user).toMatchObject({ id: u.userId, email: u.email, emailVerified: true, hasPassword: true });
  });

  it('IAM-01: OTP sign-in works with a mobile number too (E.164) and verifies the mobile', async () => {
    const mobile = `+9198${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const inv = await h
      .post('/tenant/invitations', w.alpha.admin.accessToken, { mobile, role: 'FRONT_DESK', propertyIds: [w.alpha.p1] })
      .expect(201);
    expect(inv.body).toMatchObject({ targetKind: 'mobile', target: mobile, role: 'FRONT_DESK', status: 'pending' });
    const token = h.invites.sent.filter((m) => m.to.value === mobile).at(-1)?.token as string;
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    expect(otp.body.targetKind).toBe('mobile');
    expect(otp.body.maskedTarget).toMatch(/^\+91\*+\d{4}$/);
    const accepted = await h
      .post('/invitations/accept', null, {
        token,
        challengeId: otp.body.challengeId,
        code: lastCode(h, mobile, 'invitation'),
        device: DEVICE,
      })
      .expect(200);
    const again = await h.post('/auth/otp/request', null, { mobile }).expect(200);
    const login2 = await h
      .post('/auth/otp/verify', null, {
        challengeId: again.body.challengeId,
        mobile,
        code: lastCode(h, mobile, 'login'),
        device: DEVICE,
      })
      .expect(200);
    expect(login2.body.userId).toBe(accepted.body.userId);
    const me = await h.get('/me', login2.body.accessToken).expect(200);
    expect(me.body.user).toMatchObject({ mobile, mobileVerified: true, hasPassword: false });
  });

  it('IAM-01: validation: missing, malformed or doubled identifiers and bad codes are 400', async () => {
    for (const body of [
      {},
      { email: 'not-an-email' },
      { mobile: '9876543210' },
      { email: 'a@b.test', mobile: '+919876543210' },
    ]) {
      const r = await h.post('/auth/otp/request', null, body).expect(400);
      expect(bodyOf(r)?.code).toBe('VALIDATION_FAILED');
    }
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    for (const code of ['12345', 'abcdef', '1234567', '']) {
      await h
        .post('/auth/otp/verify', null, { challengeId: req.body.challengeId, email: u.email, code, device: DEVICE })
        .expect(400);
    }
    await h
      .post('/auth/otp/verify', null, { challengeId: 'nope', email: u.email, code: '123456', device: DEVICE })
      .expect(400);
    await h
      .post('/auth/otp/verify', null, { challengeId: req.body.challengeId, email: u.email, code: '123456' })
      .expect(400);
  });

  it('IAM-01: unknown account: the request answers like a known one but no code is delivered, and any code fails with OTP_INVALID', async () => {
    const ghost = uniqueEmail('ghost');
    const sentBefore = h.otp.sent.length;
    const req = await otpRequest(ghost).expect(200);
    expect(req.body).toEqual({ challengeId: expect.any(String), expiresAt: expect.any(String) });
    expect(h.otp.sent.length).toBe(sentBefore);
    const res = await h
      .post('/auth/otp/verify', null, {
        challengeId: req.body.challengeId,
        email: ghost,
        code: '000000',
        device: DEVICE,
      })
      .expect(422);
    expect(bodyOf(res)?.code).toBe('OTP_INVALID');
  });

  it('IAM-01: a code is bound to its identifier: another identifier cannot use it', async () => {
    const a = await newUser();
    const b = await newUser();
    const req = await otpRequest(a.email).expect(200);
    const res = await h
      .post('/auth/otp/verify', null, {
        challengeId: req.body.challengeId,
        email: b.email,
        code: lastCode(h, a.email, 'login'),
        device: DEVICE,
      })
      .expect(422);
    expect(bodyOf(res)?.code).toBe('OTP_INVALID');
  });

  it('IAM-01: a code issued for login cannot reset a password (purpose mismatch)', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email, 'login').expect(200);
    const res = await h
      .post('/auth/password/reset/confirm', null, {
        challengeId: req.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'login'),
        newPassword: 'Another-Passw0rd-1!',
      })
      .expect(422);
    expect(bodyOf(res)?.code).toBe('OTP_INVALID');
    await login(h, u.email, TEST_PASSWORD);
  });

  it('IAM-01: a verified code can be used once only', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    const body = {
      challengeId: req.body.challengeId,
      email: u.email,
      code: lastCode(h, u.email, 'login'),
      device: DEVICE,
    };
    await h.post('/auth/otp/verify', null, body).expect(200);
    const again = await h.post('/auth/otp/verify', null, body).expect(422);
    expect(bodyOf(again)?.code).toBe('OTP_INVALID');
  });

  it('IAM-01: one identity across tenants: the same user can hold grants in two tenants', async () => {
    const u = await newUser();
    await h
      .post('/tenant/invitations', w.beta.admin.accessToken, {
        email: u.email,
        role: 'AUDITOR',
        propertyIds: [w.beta.p1],
      })
      .expect(201);
    const accept = await acceptInviteRaw(h, u.email, { password: null });
    expect(accept.status).toBe(200);
    expect(accept.body.userId).toBe(u.userId);
    expect(accept.body.context).toEqual({ tenantId: null, propertyId: null, scope: 'tenant' });
  });
});

describe('IAM-01 password login', () => {
  it('IAM-01: Given the right email and password, Then 200 with tokens, a session and a device', async () => {
    const u = await newUser();
    const res = await loginPassword(h, u.email).expect(200);
    expect(res.body.userId).toBe(u.userId);
    const sessions = await h.get('/me/sessions', res.body.accessToken).expect(200);
    expect(
      sessions.body.items.some((s: { id: string; current: boolean }) => s.id === res.body.sessionId && s.current),
    ).toBe(true);
  });

  it('IAM-01: validation: non-email, empty password and over-long password are 400', async () => {
    await h.post('/auth/login', null, { email: 'nope', password: 'x', device: DEVICE }).expect(400);
    await h.post('/auth/login', null, { email: 'a@b.test', password: '', device: DEVICE }).expect(400);
    await h.post('/auth/login', null, { email: 'a@b.test', password: 'x'.repeat(129), device: DEVICE }).expect(400);
    await h.post('/auth/login', null, { email: 'a@b.test', password: 'x' }).expect(400);
    await h
      .post('/auth/login', null, { email: 'a@b.test', password: 'x', device: { platform: 'toaster' } })
      .expect(400);
  });

  it('IAM-01: email and mobile must be verified before first use: an unverified email cannot use its password', async () => {
    const email = uniqueEmail('unverified');
    await h.db.superPool.query(
      `INSERT INTO identity."user" (id, email, password_hash, status) VALUES ($1, $2, $3, 'active')`,
      [h.ids.next(), email, await new Argon2PasswordHasher().hash(TEST_PASSWORD)],
    );
    const res = await loginPassword(h, email).expect(422);
    expect(bodyOf(res)?.code).toBe('UNVERIFIED_IDENTIFIER');
    expect(res.body.error.message).toMatch(/verify/i);
    // A wrong password still looks like any other wrong password.
    const wrong = await loginPassword(h, email, 'Wrong-Passw0rd-1!').expect(401);
    expect(bodyOf(wrong)?.code).toBe('INVALID_CREDENTIALS');
    // OTP sign-in proves possession and verifies the email; afterwards the password works.
    const req = await otpRequest(email).expect(200);
    await h
      .post('/auth/otp/verify', null, {
        challengeId: req.body.challengeId,
        email,
        code: lastCode(h, email, 'login'),
        device: DEVICE,
      })
      .expect(200);
    await loginPassword(h, email).expect(200);
  });

  it('IAM-01: unknown account and wrong password fail identically (no account enumeration)', async () => {
    const u = await newUser();
    const wrong = await loginPassword(h, u.email, 'Wrong-Passw0rd-1!').expect(401);
    const unknown = await loginPassword(h, uniqueEmail('nobody'), 'Wrong-Passw0rd-1!').expect(401);
    expect(wrong.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    const strip = (b: { error: Record<string, unknown> }) => ({ ...b.error, requestId: undefined });
    expect(strip(unknown.body)).toEqual(strip(wrong.body));
  });

  it('IAM-01: a user without a password (OTP-only) gets the same uniform failure', async () => {
    const email = uniqueEmail('otponly');
    await h
      .post('/tenant/invitations', w.alpha.admin.accessToken, { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] })
      .expect(201);
    await acceptInviteRaw(h, email, { password: null }).then((r) => expect(r.status).toBe(200));
    const res = await loginPassword(h, email, 'Any-Passw0rd-123!').expect(401);
    expect(bodyOf(res)?.code).toBe('INVALID_CREDENTIALS');
  });

  it('IAM-01: failed and successful logins are audited (ADM-01), failures for unknown accounts as anonymous', async () => {
    const u = await newUser();
    await loginPassword(h, u.email, 'Wrong-Passw0rd-1!').expect(401);
    await loginPassword(h, uniqueEmail('nobody2'), 'x').expect(401);
    await loginPassword(h, u.email).expect(200);
    const rows = await auditRows(h, `actor_user_id = $1 AND action LIKE 'identity.login.%'`, [u.userId]);
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['identity.login.failed', 'identity.login.succeeded']),
    );
    const failed = rows.find((r) => r.action === 'identity.login.failed');
    expect(failed?.after).toMatchObject({ method: 'bad_password' });
    const anon = await auditRows(
      h,
      `actor_kind = 'anonymous' AND action = 'identity.login.failed' AND actor_user_id IS NULL`,
    );
    expect(anon.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(u.email); // no email in clear in audit JSON (ADR-0014)
  });
});

describe('BR-ACC-03 OTP limits', () => {
  it('BR-ACC-03: the 6th OTP request within an hour is 429 RATE_LIMITED, even for unknown identifiers', async () => {
    const u = await dbUser();
    for (let i = 1; i <= 5; i++) await otpRequest(u.email).expect(200);
    const sixth = await otpRequest(u.email).expect(429);
    expect(bodyOf(sixth)?.code).toBe('RATE_LIMITED');
    expect(sixth.body.error.details).toEqual([{ retryAfterSeconds: 3600 }]);
    const ghost = uniqueEmail('ghost');
    for (let i = 1; i <= 5; i++) await otpRequest(ghost).expect(200);
    await otpRequest(ghost).expect(429);
  });

  it('BR-ACC-03: the hourly window slides: after an hour a new code can be requested', async () => {
    const u = await dbUser();
    for (let i = 1; i <= 5; i++) await otpRequest(u.email).expect(200);
    await otpRequest(u.email).expect(429);
    h.clock.advanceMs(61 * MIN);
    try {
      await otpRequest(u.email).expect(200);
    } finally {
      h.clock.reset();
    }
  });

  it('BR-ACC-03: limits are per identifier: another identifier is unaffected', async () => {
    const a = await dbUser();
    const b = await dbUser();
    for (let i = 1; i <= 5; i++) await otpRequest(a.email).expect(200);
    await otpRequest(a.email).expect(429);
    await otpRequest(b.email).expect(200);
  });

  it('BR-ACC-03: a code expires after 5 minutes', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    const code = lastCode(h, u.email, 'login');
    h.clock.advanceMs(5 * MIN + 1000);
    try {
      const res = await h
        .post('/auth/otp/verify', null, { challengeId: req.body.challengeId, email: u.email, code, device: DEVICE })
        .expect(422);
      expect(bodyOf(res)?.code).toBe('OTP_EXPIRED');
    } finally {
      h.clock.reset();
    }
  });

  it('BR-ACC-03: a code is still valid just inside 5 minutes', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    const code = lastCode(h, u.email, 'login');
    h.clock.advanceMs(5 * MIN - 5000);
    try {
      await h
        .post('/auth/otp/verify', null, { challengeId: req.body.challengeId, email: u.email, code, device: DEVICE })
        .expect(200);
    } finally {
      h.clock.reset();
    }
  });

  it('BR-ACC-03: after 5 wrong attempts even the right code fails', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    const right = lastCode(h, u.email, 'login');
    const wrong = right === '000000' ? '111111' : '000000';
    const verify = (code: string) =>
      h.post('/auth/otp/verify', null, { challengeId: req.body.challengeId, email: u.email, code, device: DEVICE });
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) codes.push(bodyOf(await verify(wrong))?.code as string);
    expect(codes).toEqual(['OTP_INVALID', 'OTP_INVALID', 'OTP_INVALID', 'OTP_INVALID', 'OTP_ATTEMPTS_EXCEEDED']);
    const after = await verify(right).expect(429);
    expect(bodyOf(after)?.code).toBe('OTP_ATTEMPTS_EXCEEDED');
    // A fresh code works again.
    const req2 = await otpRequest(u.email).expect(200);
    await h
      .post('/auth/otp/verify', null, {
        challengeId: req2.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'login'),
        device: DEVICE,
      })
      .expect(200);
  });

  it('BR-ACC-03: attempt counting is race-safe: 12 parallel wrong guesses count exactly 5 attempts, then the right code fails', async () => {
    const u = await newUser();
    const req = await otpRequest(u.email).expect(200);
    const right = lastCode(h, u.email, 'login');
    const wrong = right === '000000' ? '111111' : '000000';
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        h.post('/auth/otp/verify', null, {
          challengeId: req.body.challengeId,
          email: u.email,
          code: wrong,
          device: DEVICE,
        }),
      ),
    );
    const codes = results.map((r) => r.body.error.code as string);
    expect(codes.filter((c) => c === 'OTP_INVALID')).toHaveLength(4);
    expect(codes.filter((c) => c === 'OTP_ATTEMPTS_EXCEEDED')).toHaveLength(8);
    const row = await h.db.superPool.query('SELECT attempts, consumed_at FROM identity.otp_challenge WHERE id = $1', [
      req.body.challengeId,
    ]);
    expect(row.rows[0]).toMatchObject({ attempts: 5, consumed_at: null });
    await h
      .post('/auth/otp/verify', null, {
        challengeId: req.body.challengeId,
        email: u.email,
        code: right,
        device: DEVICE,
      })
      .expect(429);
  });

  it('BR-ACC-03: OTP codes and identifiers are stored only as HMACs, never in clear', async () => {
    const u = await newUser();
    await otpRequest(u.email).expect(200);
    const code = lastCode(h, u.email, 'login');
    const { rows } = await h.db.superPool.query('SELECT identifier_hash, code_hash FROM identity.otp_challenge');
    const text = JSON.stringify(rows);
    expect(text).not.toContain(u.email);
    expect(text).not.toContain(`login:${code}`);
    for (const r of rows) expect(r.identifier_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('NFR-07 account lockout', () => {
  it('NFR-07: 10 wrong passwords lock password sign-in (423 ACCOUNT_LOCKED) even for the right password; OTP sign-in still works', async () => {
    const u = await newUser();
    const codes: string[] = [];
    for (let i = 0; i < 10; i++)
      codes.push(bodyOf(await loginPassword(h, u.email, 'Wrong-Passw0rd-1!'))?.code as string);
    expect(new Set(codes)).toEqual(new Set(['INVALID_CREDENTIALS']));
    const locked = await loginPassword(h, u.email, 'Wrong-Passw0rd-1!').expect(423);
    expect(bodyOf(locked)?.code).toBe('ACCOUNT_LOCKED');
    const right = await loginPassword(h, u.email).expect(423);
    expect(bodyOf(right)?.code).toBe('ACCOUNT_LOCKED');
    expect(right.body.error.message).toMatch(/code/i);

    const req = await otpRequest(u.email).expect(200);
    await h
      .post('/auth/otp/verify', null, {
        challengeId: req.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'login'),
        device: DEVICE,
      })
      .expect(200);

    const logged = await auditRows(h, `actor_user_id = $1 AND action = 'identity.login.failed'`, [u.userId]);
    expect(logged.some((r) => (r.after as { method?: string }).method === 'locked')).toBe(true);
  });

  it('NFR-07: the lock ends after 15 minutes and a successful login resets the failure counter', async () => {
    const u = await newUser();
    for (let i = 0; i < 10; i++) await loginPassword(h, u.email, 'Wrong-Passw0rd-1!');
    await loginPassword(h, u.email).expect(423);
    h.clock.advanceMs(15 * MIN + 1000);
    try {
      await loginPassword(h, u.email).expect(200);
      for (let i = 0; i < 9; i++) await loginPassword(h, u.email, 'Wrong-Passw0rd-1!').expect(401);
      await loginPassword(h, u.email).expect(200); // below threshold: not locked, and resets
      for (let i = 0; i < 9; i++) await loginPassword(h, u.email, 'Wrong-Passw0rd-1!').expect(401);
      await loginPassword(h, u.email).expect(200);
    } finally {
      h.clock.reset();
    }
  });

  it('NFR-07: nine wrong passwords do not lock', async () => {
    const u = await newUser();
    for (let i = 0; i < 9; i++) await loginPassword(h, u.email, 'Wrong-Passw0rd-1!').expect(401);
    await loginPassword(h, u.email).expect(200);
  });
});

describe('IAM-02 password reset', () => {
  it('IAM-02: reset by OTP sets the new password and revokes ALL sessions', async () => {
    const u = await newUser();
    const s1 = await login(h, u.email);
    const s2 = await login(h, u.email);
    await h.get('/me', s1.accessToken).expect(200);
    await h.get('/me', s2.accessToken).expect(200);

    const req = await h.post('/auth/password/reset/request', null, { email: u.email }).expect(200);
    const newPassword = 'Brand-New-Passw0rd-7!';
    await h
      .post('/auth/password/reset/confirm', null, {
        challengeId: req.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'password_reset'),
        newPassword,
      })
      .expect(200, { ok: true });

    await h.get('/me', s1.accessToken).expect(401);
    await h.get('/me', s2.accessToken).expect(401);
    await h.post('/auth/refresh', null, { refreshToken: s1.refreshToken }).expect(401);
    await loginPassword(h, u.email, TEST_PASSWORD).expect(401);
    await loginPassword(h, u.email, newPassword).expect(200);
    const row = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.session WHERE user_id = $1 AND status = 'revoked' AND revoked_reason = 'password_changed'`,
      [u.userId],
    );
    expect(row.rows[0].n).toBe(2);
    expect((await auditRows(h, `action = 'identity.user.password-reset' AND entity_id = $1`, [u.userId])).length).toBe(
      1,
    );
  });

  it('IAM-02: reset also clears an account lockout', async () => {
    const u = await newUser();
    for (let i = 0; i < 10; i++) await loginPassword(h, u.email, 'Wrong-Passw0rd-1!');
    await loginPassword(h, u.email).expect(423);
    const req = await h.post('/auth/password/reset/request', null, { email: u.email }).expect(200);
    await h
      .post('/auth/password/reset/confirm', null, {
        challengeId: req.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'password_reset'),
        newPassword: 'Reset-Passw0rd-42!',
      })
      .expect(200);
    await loginPassword(h, u.email, 'Reset-Passw0rd-42!').expect(200);
  });

  it('IAM-02: validation: weak or short new passwords are 400 and a wrong code is 422', async () => {
    const u = await newUser();
    const req = await h.post('/auth/password/reset/request', null, { email: u.email }).expect(200);
    const base = { challengeId: req.body.challengeId, email: u.email, code: lastCode(h, u.email, 'password_reset') };
    await h.post('/auth/password/reset/confirm', null, { ...base, newPassword: 'short' }).expect(400);
    const same = await h
      .post('/auth/password/reset/confirm', null, { ...base, newPassword: `${u.email}-pass` })
      .expect(400);
    expect(same.body.error.code).toBe('VALIDATION_FAILED');
    await h
      .post('/auth/password/reset/confirm', null, {
        challengeId: 'x',
        email: u.email,
        code: '123456',
        newPassword: 'Long-Enough-Pw-1!',
      })
      .expect(400);
    const wrongCode = await h
      .post('/auth/password/reset/confirm', null, {
        ...base,
        code: base.code === '000000' ? '111111' : '000000',
        newPassword: 'Long-Enough-Pw-1!',
      })
      .expect(422);
    expect(bodyOf(wrongCode)?.code).toBe('OTP_INVALID');
    await loginPassword(h, u.email).expect(200); // password unchanged
  });

  it('IAM-02: requesting a reset for an unknown account looks identical and sends nothing', async () => {
    const before = h.otp.sent.length;
    const res = await h.post('/auth/password/reset/request', null, { email: uniqueEmail('ghost') }).expect(200);
    expect(res.body).toEqual({ challengeId: expect.any(String), expiresAt: expect.any(String) });
    expect(h.otp.sent.length).toBe(before);
  });

  it('IAM-02: PUT /me/password needs the current password, changes it and keeps only the current session', async () => {
    const u = await newUser();
    const s1 = await login(h, u.email);
    const s2 = await login(h, u.email);
    await h
      .put('/me/password', s1.accessToken, { currentPassword: 'Wrong-Passw0rd-1!', newPassword: 'Changed-Passw0rd-3!' })
      .expect(401);
    await h.put('/me/password', s1.accessToken, { newPassword: 'Changed-Passw0rd-3!' }).expect(401);
    await h.put('/me/password', s1.accessToken, { currentPassword: TEST_PASSWORD, newPassword: 'short' }).expect(400);
    await h
      .put('/me/password', s1.accessToken, { currentPassword: TEST_PASSWORD, newPassword: 'Changed-Passw0rd-3!' })
      .expect(200, { ok: true });
    await h.get('/me', s1.accessToken).expect(200);
    await h.get('/me', s2.accessToken).expect(401);
    await loginPassword(h, u.email, 'Changed-Passw0rd-3!').expect(200);
    await h.put('/me/password', null, { newPassword: 'Changed-Passw0rd-3!' }).expect(401);
  });
});

describe('IAM-07 sessions, refresh and devices', () => {
  it('IAM-07: refresh rotates the token and returns a working access token for the same session', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    const r = await h.post('/auth/refresh', null, { refreshToken: s.refreshToken }).expect(200);
    expect(r.body.refreshToken).not.toBe(s.refreshToken);
    expect(r.body.sessionId).toBe(s.sessionId);
    expect(r.body.context).toEqual(s.context);
    await h.get('/me', r.body.accessToken).expect(200);
    const r2 = await h.post('/auth/refresh', null, { refreshToken: r.body.refreshToken }).expect(200);
    expect(r2.body.refreshToken).not.toBe(r.body.refreshToken);
  });

  it('IAM-07: reusing an old refresh token revokes the session; the newest token and access token then fail', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    const r1 = await h.post('/auth/refresh', null, { refreshToken: s.refreshToken }).expect(200);
    const reuse = await h.post('/auth/refresh', null, { refreshToken: s.refreshToken }).expect(401);
    expect(bodyOf(reuse)?.code).toBe('SESSION_REVOKED');
    const newest = await h.post('/auth/refresh', null, { refreshToken: r1.body.refreshToken }).expect(401);
    expect(bodyOf(newest)?.code).toBe('SESSION_REVOKED');
    await h.get('/me', r1.body.accessToken).expect(401);
    await h.get('/me', s.accessToken).expect(401);
    const row = await h.db.superPool.query('SELECT status, revoked_reason FROM identity.session WHERE id = $1', [
      s.sessionId,
    ]);
    expect(row.rows[0]).toEqual({ status: 'revoked', revoked_reason: 'reuse_detected' });
    const audit = await auditRows(h, `action = 'identity.session.reuse-detected' AND entity_id = $1`, [s.sessionId]);
    expect(audit).toHaveLength(1);
  });

  it('IAM-07: concurrent refresh with the same token: exactly 1 of 5 succeeds', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => h.post('/auth/refresh', null, { refreshToken: s.refreshToken })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((x) => x === 200)).toHaveLength(1);
    expect(statuses.filter((x) => x === 401)).toHaveLength(4);
  });

  it('IAM-07: validation and unknown tokens: too short is 400, unknown is 401', async () => {
    await h.post('/auth/refresh', null, { refreshToken: 'short' }).expect(400);
    await h.post('/auth/refresh', null, {}).expect(400);
    const unknown = await h.post('/auth/refresh', null, { refreshToken: 'A'.repeat(43) }).expect(401);
    expect(bodyOf(unknown)?.code).toBe('SESSION_REVOKED');
  });

  it('IAM-07: the access token lives 15 minutes (injected clock); refresh issues a fresh one', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    h.clock.advanceMs(14 * MIN);
    try {
      await h.get('/me', s.accessToken).expect(200);
      h.clock.advanceMs(2 * MIN);
      await h.get('/me', s.accessToken).expect(401);
      const r = await h.post('/auth/refresh', null, { refreshToken: s.refreshToken }).expect(200);
      await h.get('/me', r.body.accessToken).expect(200);
    } finally {
      h.clock.reset();
    }
  });

  it('IAM-07: the refresh token expires after 30 days without use (sliding)', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    h.clock.advanceMs(31 * 24 * 60 * MIN);
    try {
      await h.post('/auth/refresh', null, { refreshToken: s.refreshToken }).expect(401);
    } finally {
      h.clock.reset();
    }
  });

  it('IAM-07: refresh tokens are stored only as SHA-256 hashes', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    const { rows } = await h.db.superPool.query('SELECT hash FROM identity.refresh_token WHERE session_id = $1', [
      s.sessionId,
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].hash).not.toBe(s.refreshToken);
  });

  it('IAM-07: logout ends that session only; refresh and access tokens stop working', async () => {
    const u = await newUser();
    const a = await login(h, u.email);
    const b = await login(h, u.email);
    await h.post('/auth/logout', a.accessToken).expect(200, { ok: true });
    await h.get('/me', a.accessToken).expect(401);
    await h.post('/auth/refresh', null, { refreshToken: a.refreshToken }).expect(401);
    await h.get('/me', b.accessToken).expect(200);
    await h.post('/auth/logout', null).expect(401);
  });

  it('IAM-07: logout-all signs out every device and reports how many sessions ended', async () => {
    const u = await newUser();
    const a = await login(h, u.email);
    const b = await login(h, u.email);
    const c = await login(h, u.email);
    const res = await h.post('/auth/logout-all', b.accessToken).expect(200);
    expect(res.body).toEqual({ revoked: 3 });
    for (const s of [a, b, c]) await h.get('/me', s.accessToken).expect(401);
    await loginPassword(h, u.email).expect(200);
  });

  it('IAM-07: session list shows active sessions with the current one flagged; revoke one signs only it out', async () => {
    const u = await newUser();
    const a = await login(h, u.email);
    const b = await login(h, u.email);
    const list = await h.get('/me/sessions', a.accessToken).expect(200);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items.find((s: { id: string }) => s.id === a.sessionId).current).toBe(true);
    expect(list.body.items.find((s: { id: string }) => s.id === b.sessionId).current).toBe(false);
    await h.del(`/me/sessions/${b.sessionId}`, a.accessToken).expect(200, { ok: true });
    await h.get('/me', b.accessToken).expect(401);
    await h.get('/me', a.accessToken).expect(200);
    const after = await h.get('/me/sessions', a.accessToken).expect(200);
    expect(after.body.items).toHaveLength(1);
  });

  it('IAM-07: a session of another user, an unknown session and a non-v7 id are all 404', async () => {
    const u = await newUser();
    const other = await newUser();
    const a = await login(h, u.email);
    const o = await login(h, other.email);
    await h.del(`/me/sessions/${o.sessionId}`, a.accessToken).expect(404);
    await h.get('/me', o.accessToken).expect(200);
    await h.del(`/me/sessions/${h.ids.next()}`, a.accessToken).expect(404);
    await h.del('/me/sessions/not-a-uuid', a.accessToken).expect(404);
    await h.del(`/me/sessions/${a.sessionId}`, null).expect(401);
  });

  it("API-02: device list and per-device sign-out ends only that device's sessions", async () => {
    const u = await newUser();
    const a = await login(h, u.email);
    const b = await login(h, u.email);
    const devices = await h.get('/me/devices', a.accessToken).expect(200);
    expect(devices.body.items).toHaveLength(2);
    expect(devices.body.items[0]).toEqual({
      id: expect.any(String),
      platform: 'script',
      appVersion: null,
      name: 'vitest',
      createdAt: expect.any(String),
      lastSeenAt: expect.any(String),
    });
    const sessionDevice = (
      await h.db.superPool.query('SELECT device_id FROM identity.session WHERE id = $1', [b.sessionId])
    ).rows[0].device_id as string;
    const res = await h.del(`/me/devices/${sessionDevice}`, a.accessToken).expect(200);
    expect(res.body).toEqual({ revoked: 1 });
    await h.get('/me', b.accessToken).expect(401);
    await h.get('/me', a.accessToken).expect(200);
    const left = await h.get('/me/devices', a.accessToken).expect(200);
    expect(left.body.items).toHaveLength(1);
  });

  it("API-02: another user's device, an unknown device and a non-v7 id are 404", async () => {
    const u = await newUser();
    const other = await newUser();
    const a = await login(h, u.email);
    await login(h, other.email);
    const theirs = (await h.db.superPool.query('SELECT id FROM identity.device WHERE user_id = $1', [other.userId]))
      .rows[0].id as string;
    await h.del(`/me/devices/${theirs}`, a.accessToken).expect(404);
    await h.del(`/me/devices/${h.ids.next()}`, a.accessToken).expect(404);
    await h.del('/me/devices/xyz', a.accessToken).expect(404);
  });

  it('API-02: tokens are accepted only in the Authorization header as Bearer (no cookies, no query string)', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    await h.req('get', '/me', { headers: { cookie: `access_token=${s.accessToken}` } }).expect(401);
    await h.req('get', '/me', { query: { access_token: s.accessToken } }).expect(401);
    await h.req('get', '/me', { headers: { authorization: s.accessToken } }).expect(401);
    await h.req('get', '/me', { headers: { authorization: `Basic ${s.accessToken}` } }).expect(401);
    await h.req('get', '/me', { token: 'garbage.token.value' }).expect(401);
    await h.req('get', '/me', { token: s.accessToken }).expect(200);
  });

  it('IAM-07: session changes are audited', async () => {
    const u = await newUser();
    const a = await login(h, u.email);
    await h.post('/auth/logout', a.accessToken).expect(200);
    const rows = await auditRows(h, `actor_user_id = $1 AND action = 'identity.session.logged-out'`, [u.userId]);
    expect(rows).toHaveLength(1);
  });
});

describe('IAM-06 / ORG-08 contexts', () => {
  /** Staff of Alpha p1 who also audits Beta p1: two tenants, so no context is auto-selected. */
  async function multiTenantUser() {
    const u = await createStaff(h, w.alpha.admin.accessToken, 'FRONT_DESK', [w.alpha.p1], 'multi');
    await h
      .post('/tenant/invitations', w.beta.admin.accessToken, {
        email: u.email,
        role: 'AUDITOR',
        propertyIds: [w.beta.p1, w.beta.p2],
      })
      .expect(201);
    await acceptInviteRaw(h, u.email, { password: null }).then((r) => expect(r.status).toBe(200));
    const s = await login(h, u.email);
    return { u, s };
  }

  it('IAM-06: /me/contexts lists every tenant and property with names, roles and tenantWide', async () => {
    const { s } = await multiTenantUser();
    expect(s.context).toEqual({ tenantId: null, propertyId: null, scope: 'tenant' });
    const res = await h.get('/me/contexts', s.accessToken).expect(200);
    expect(res.body.platformAdmin).toBe(false);
    const byName = Object.fromEntries(res.body.contexts.map((c: { tenant: { name: string } }) => [c.tenant.name, c]));
    expect(Object.keys(byName).sort()).toEqual(['Alpha Estates', 'Beta Estates']);
    expect(byName['Alpha Estates']).toMatchObject({
      tenant: { id: w.alpha.tenantId },
      tenantWide: false,
      roles: ['FRONT_DESK'],
      properties: [{ id: w.alpha.p1, name: 'Alpha Estates Green', status: 'active' }],
    });
    expect(byName['Beta Estates'].roles).toEqual(['AUDITOR']);
    expect(byName['Beta Estates'].properties.map((p: { name: string }) => p.name).sort()).toEqual([
      'Beta Estates Club',
      'Beta Estates Green',
    ]);
  });

  it('IAM-06: a tenant admin sees all properties of the tenant; a platform admin is flagged', async () => {
    const t = await login(h, w.alpha.admin.email);
    const res = await h.get('/me/contexts', t.accessToken).expect(200);
    expect(res.body.contexts).toHaveLength(1);
    expect(res.body.contexts[0]).toMatchObject({ tenantWide: true, roles: ['TENANT_ADMIN'] });
    expect(res.body.contexts[0].properties).toHaveLength(2);
    const p = await login(h, w.platform.email);
    const pr = await h.get('/me/contexts', p.accessToken).expect(200);
    expect(pr.body).toEqual({ contexts: [], platformAdmin: true });
  });

  it('IAM-06: without a context, tenant routes answer 404 until one is chosen; then the switch works without logging out', async () => {
    const { s } = await multiTenantUser();
    await h.get('/properties', s.accessToken).expect(404);
    const alphaToken = await h.post('/auth/context', s.accessToken, { tenantId: w.alpha.tenantId }).expect(200);
    expect(alphaToken.body.context).toEqual({ tenantId: w.alpha.tenantId, propertyId: null, scope: 'tenant' });
    const props = await h.get('/properties', alphaToken.body.accessToken).expect(200);
    expect(props.body.items.map((p: { id: string }) => p.id)).toEqual([w.alpha.p1]);
    const me = await h.get('/me', alphaToken.body.accessToken).expect(200);
    expect(me.body.context).toEqual({ tenantId: w.alpha.tenantId, propertyId: null, scope: 'tenant' });
    expect(me.body.grants).toEqual([{ role: 'FRONT_DESK', tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 }]);
  });

  it('IAM-06: the token of the previous context stops working after a switch (401)', async () => {
    const { s } = await multiTenantUser();
    const toAlpha = await h.post('/auth/context', s.accessToken, { tenantId: w.alpha.tenantId }).expect(200);
    await h.get('/properties', toAlpha.body.accessToken).expect(200);
    const toBeta = await h
      .post('/auth/context', toAlpha.body.accessToken, { tenantId: w.beta.tenantId, propertyId: w.beta.p2 })
      .expect(200);
    await h.get('/properties', toAlpha.body.accessToken).expect(401);
    await h.get('/me', s.accessToken).expect(401);
    const props = await h.get('/properties', toBeta.body.accessToken).expect(200);
    expect(props.body.items.map((p: { id: string }) => p.id).sort()).toEqual([w.beta.p1, w.beta.p2].sort());
    const me = await h.get('/me', toBeta.body.accessToken).expect(200);
    expect(me.body.context).toEqual({ tenantId: w.beta.tenantId, propertyId: w.beta.p2, scope: 'tenant' });
    // The refresh token is unchanged by a switch and keeps the new context.
    const r = await h.post('/auth/refresh', null, { refreshToken: s.refreshToken }).expect(200);
    expect(r.body.context).toEqual({ tenantId: w.beta.tenantId, propertyId: w.beta.p2, scope: 'tenant' });
  });

  it('IAM-06: switching to a tenant, or a property, without a grant is 404 and nothing changes', async () => {
    const t = await login(h, w.alpha.pm.email);
    await h.post('/auth/context', t.accessToken, { tenantId: w.beta.tenantId }).expect(404);
    await h.post('/auth/context', t.accessToken, { tenantId: w.alpha.tenantId, propertyId: w.alpha.p2 }).expect(404);
    await h.post('/auth/context', t.accessToken, { tenantId: h.ids.next() }).expect(404);
    await h.get('/me', t.accessToken).expect(200); // token still valid: failed switches change nothing
  });

  it('IAM-06: validation: tenant scope needs a valid tenantId; invalid ids are 400', async () => {
    const t = await login(h, w.alpha.pm.email);
    await h.post('/auth/context', t.accessToken, {}).expect(400);
    await h.post('/auth/context', t.accessToken, { tenantId: 'nope' }).expect(400);
    await h.post('/auth/context', t.accessToken, { tenantId: w.alpha.tenantId, propertyId: 'nope' }).expect(400);
    await h.post('/auth/context', t.accessToken, { scope: 'galaxy' }).expect(400);
    await h.post('/auth/context', null, { tenantId: w.alpha.tenantId }).expect(401);
  });

  it('IAM-06: platform scope is only for platform admins (others get 404, the admin gets platform tokens)', async () => {
    const t = await login(h, w.alpha.admin.email);
    await h.post('/auth/context', t.accessToken, { scope: 'platform' }).expect(404);
    await h.get('/platform/tenants', t.accessToken).expect(404);
    const p = await login(h, w.platform.email);
    const noContext = await login(h, w.platform.email);
    const sw = await h.post('/auth/context', p.accessToken, { scope: 'platform' }).expect(200);
    expect(sw.body.context).toEqual({ tenantId: null, propertyId: null, scope: 'platform' });
    await h.get('/platform/tenants', sw.body.accessToken).expect(200);
    // Before switching, the admin's token is a normal tenant-scope token: no console. After switching the old token is dead.
    await h.get('/platform/tenants', noContext.accessToken).expect(404);
    await h.get('/platform/tenants', p.accessToken).expect(401);
    const me = await h.get('/me', sw.body.accessToken).expect(200);
    expect(me.body.context.scope).toBe('platform');
    expect(me.body.isPlatformAdmin).toBe(true);
  });

  it('IAM-06: a context switch is audited in the tenant', async () => {
    const t = await login(h, w.alpha.pm.email);
    await h.post('/auth/context', t.accessToken, { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 }).expect(200);
    const rows = await auditRows(
      h,
      `tenant_id = $1 AND action = 'identity.session.context-switched' AND actor_user_id = $2`,
      [w.alpha.tenantId, w.alpha.pm.userId],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.at(-1)?.after).toMatchObject({ tenantId: w.alpha.tenantId, propertyId: w.alpha.p1, scope: 'tenant' });
  });
});

describe('IAM-08 two-factor authentication (flag iam.mfa)', () => {
  async function enrolled() {
    const u = await newUser();
    const s = await login(h, u.email);
    const enroll = await h.post('/auth/mfa/enroll', s.accessToken).expect(200);
    expect(enroll.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(enroll.body.otpauthUri).toContain('otpauth://totp/');
    expect(enroll.body.otpauthUri).toContain(`secret=${enroll.body.secret}`);
    await h
      .post('/auth/mfa/activate', s.accessToken, { code: totpAt(enroll.body.secret, h.clock.now()) })
      .expect(200, { ok: true });
    return { u, s, secret: enroll.body.secret as string };
  }

  it('IAM-08: enrol and activate with a TOTP; afterwards login needs the code (401 MFA_REQUIRED without it)', async () => {
    const { u, secret } = await enrolled();
    const me = await h
      .get('/me', (await login(h, u.email, TEST_PASSWORD, { totp: totpAt(secret, h.clock.now()) })).accessToken)
      .expect(200);
    expect(me.body.user.mfaEnabled).toBe(true);
    const missing = await loginPassword(h, u.email).expect(401);
    expect(bodyOf(missing)?.code).toBe('MFA_REQUIRED');
    const wrongCode = totpAt(secret, h.clock.now()) === '000000' ? '111111' : '000000';
    const wrong = await loginPassword(h, u.email, TEST_PASSWORD, { totp: wrongCode }).expect(401);
    expect(bodyOf(wrong)?.code).toBe('INVALID_CREDENTIALS');
    await loginPassword(h, u.email, TEST_PASSWORD, { totp: totpAt(secret, h.clock.now()) }).expect(200);
  });

  it('IAM-08: OTP sign-in also requires the authenticator code once 2FA is on', async () => {
    const { u, secret } = await enrolled();
    const req = await otpRequest(u.email).expect(200);
    const body = {
      challengeId: req.body.challengeId,
      email: u.email,
      code: lastCode(h, u.email, 'login'),
      device: DEVICE,
    };
    const res = await h.post('/auth/otp/verify', null, body).expect(401);
    expect(bodyOf(res)?.code).toBe('MFA_REQUIRED');
    // the code was consumed by the failed attempt? A new challenge with the TOTP works.
    const req2 = await otpRequest(u.email).expect(200);
    await h
      .post('/auth/otp/verify', null, {
        challengeId: req2.body.challengeId,
        email: u.email,
        code: lastCode(h, u.email, 'login'),
        totp: totpAt(secret, h.clock.now()),
        device: DEVICE,
      })
      .expect(200);
  });

  it('IAM-08: a wrong activation code is 422, a malformed one 400, activation before enrolment 409, double enrolment 409', async () => {
    const u = await newUser();
    const s = await login(h, u.email);
    await h.post('/auth/mfa/activate', s.accessToken, { code: '123456' }).expect(409);
    const enroll = await h.post('/auth/mfa/enroll', s.accessToken).expect(200);
    const good = totpAt(enroll.body.secret, h.clock.now());
    const bad = good === '000000' ? '111111' : '000000';
    const r = await h.post('/auth/mfa/activate', s.accessToken, { code: bad }).expect(422);
    expect(bodyOf(r)?.code).toBe('OTP_INVALID');
    await h.post('/auth/mfa/activate', s.accessToken, { code: 'abc' }).expect(400);
    await h.post('/auth/mfa/activate', s.accessToken, { code: good }).expect(200);
    const again = await h.post('/auth/mfa/enroll', s.accessToken).expect(409);
    expect(bodyOf(again)?.code).toBe('CONFLICT');
    await h.post('/auth/mfa/enroll', null).expect(401);
    await h.post('/auth/mfa/activate', null, { code: good }).expect(401);
  });

  it('IAM-08: the TOTP secret is stored encrypted at rest, never in clear', async () => {
    const { u, secret } = await enrolled();
    const row = await h.db.superPool.query('SELECT mfa_secret_enc FROM identity."user" WHERE id = $1', [u.userId]);
    const raw = row.rows[0].mfa_secret_enc as Buffer;
    expect(raw.length).toBeGreaterThan(28);
    expect(raw.toString('utf8')).not.toContain(secret);
    expect(raw.toString('base64')).not.toContain(secret);
  });

  it('IAM-08: tenant setting mfaRequiredForStaff blocks entering that tenant until the user has enrolled', async () => {
    const pa = w.platformToken;
    const { tenantId, admin } = await provisionTenant(h, pa, { name: 'Mfa Estates' });
    const p1 = await createProperty(h, admin.accessToken, 'Mfa Green');
    const staff = await createStaff(h, admin.accessToken, 'ACCOUNTANT', [p1], 'mfastaff');
    const consumer = await createStaff(h, admin.accessToken, 'CONSUMER', [p1], 'mfaconsumer');
    const t = await h.get('/tenant', admin.accessToken).expect(200);
    await h
      .patch('/tenant', admin.accessToken, { version: t.body.version, settings: { mfaRequiredForStaff: true } })
      .expect(200);

    // Staff without 2FA: login yields no tenant context, switching is blocked with enrolment guidance.
    const s = await login(h, staff.email);
    expect(s.context.tenantId).toBeNull();
    const blocked = await h.post('/auth/context', s.accessToken, { tenantId }).expect(401);
    expect(bodyOf(blocked)?.code).toBe('MFA_REQUIRED');
    expect(blocked.body.error.details).toEqual([{ enrollmentRequired: true }]);
    await h.get('/properties', s.accessToken).expect(404);

    // Consumers are not staff: they are not blocked.
    const c = await login(h, consumer.email);
    expect(c.context.tenantId).toBe(tenantId);

    // Enrol (allowed without a tenant context), then switching works.
    const enroll = await h.post('/auth/mfa/enroll', s.accessToken).expect(200);
    await h.post('/auth/mfa/activate', s.accessToken, { code: totpAt(enroll.body.secret, h.clock.now()) }).expect(200);
    const s2 = await login(h, staff.email, TEST_PASSWORD, { totp: totpAt(enroll.body.secret, h.clock.now()) });
    const ok = await h.post('/auth/context', s2.accessToken, { tenantId }).expect(200);
    await h.get('/properties', ok.body.accessToken).expect(200);
  });

  it('IAM-08: with the flag off for a tenant, enrolment answers 404 FEATURE_DISABLED and the tenant setting is not enforced', async () => {
    const { tenantId, admin } = await provisionTenant(h, w.platformToken, { name: 'NoMfa Estates' });
    const p1 = await createProperty(h, admin.accessToken, 'NoMfa Green');
    const staff = await createStaff(h, admin.accessToken, 'ACCOUNTANT', [p1], 'nomfa');
    const t = await h.get('/tenant', admin.accessToken).expect(200);
    await h
      .patch('/tenant', admin.accessToken, { version: t.body.version, settings: { mfaRequiredForStaff: true } })
      .expect(200);
    await h.put('/platform/feature-flags', w.platformToken, { key: 'iam.mfa', enabled: false, tenantId }).expect(200);

    const s = await login(h, staff.email);
    expect(s.context.tenantId).toBe(tenantId); // flag off: policy is not enforced
    const enroll = await h.post('/auth/mfa/enroll', s.accessToken).expect(404);
    expect(bodyOf(enroll)?.code).toBe('FEATURE_DISABLED');
    const activate = await h.post('/auth/mfa/activate', s.accessToken, { code: '123456' }).expect(404);
    expect(bodyOf(activate)?.code).toBe('FEATURE_DISABLED');
    // Other tenants keep the feature.
    const other = await h.post('/auth/mfa/enroll', await freshToken(h, w.alpha.pm)).expect(200);
    expect(other.body.secret).toBeTruthy();
  });
});

describe('IAM-09 deactivate staff', () => {
  it('IAM-09: deactivating staff revokes grants and sessions at once (next request 401), keeps history and audits', async () => {
    const admin = w.alpha.admin.accessToken;
    const fd = await createStaff(h, admin, 'FRONT_DESK', [w.alpha.p1, w.alpha.p2], 'victim');
    const s1 = await login(h, fd.email);
    const s2 = await login(h, fd.email);
    const sw = await h
      .post('/auth/context', s2.accessToken, { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 })
      .expect(200);
    await h.get('/properties', s1.accessToken).expect(200);

    const res = await h.post(`/tenant/users/${fd.userId}/deactivate`, admin).expect(200);
    expect(res.body.revokedAssignments).toBe(2);
    expect(res.body.revokedSessions).toBeGreaterThanOrEqual(3);
    await h.get('/properties', s1.accessToken).expect(401);
    await h.get('/properties', sw.body.accessToken).expect(401);
    await h.get('/me', fd.accessToken).expect(401);
    await h.post('/auth/refresh', null, { refreshToken: s1.refreshToken }).expect(401);

    const rows = await h.db.superPool.query(
      `SELECT status, revoked_by, revoked_at FROM identity.role_assignment WHERE user_id = $1 AND tenant_id = $2`,
      [fd.userId, w.alpha.tenantId],
    );
    expect(rows.rows).toHaveLength(2);
    for (const r of rows.rows)
      expect(r).toMatchObject({ status: 'revoked', revoked_by: w.alpha.admin.userId, revoked_at: expect.any(Date) });
    const audit = await auditRows(h, `action = 'identity.user.deactivated' AND entity_id = $1`, [fd.userId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.before).toEqual({
      assignments: expect.arrayContaining([{ role: 'FRONT_DESK', propertyId: w.alpha.p1 }]),
    });
    // The person still exists (global identity) but holds no grants any more.
    const again = await login(h, fd.email);
    expect(again.context.tenantId).toBeNull();
    const ctx = await h.get('/me/contexts', again.accessToken).expect(200);
    expect(ctx.body.contexts).toEqual([]);
    const users = await h.get('/tenant/users', admin, { limit: 200 }).expect(200);
    expect(users.body.items.map((i: { userId: string }) => i.userId)).not.toContain(fd.userId);
    const ev = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.outbox_event WHERE type = 'identity.user.deactivated.v1' AND aggregate_id = $1`,
      [fd.userId],
    );
    expect(ev.rows[0].n).toBe(1);
  });

  it("IAM-09: only the tenant's own grants are revoked: other tenants keep theirs", async () => {
    const admin = w.alpha.admin.accessToken;
    const u = await createStaff(h, admin, 'AUDITOR', [w.alpha.p1], 'dual');
    await h
      .post('/tenant/invitations', w.beta.admin.accessToken, {
        email: u.email,
        role: 'AUDITOR',
        propertyIds: [w.beta.p1],
      })
      .expect(201);
    await acceptInviteRaw(h, u.email, { password: null }).then((r) => expect(r.status).toBe(200));
    await h.post(`/tenant/users/${u.userId}/deactivate`, admin).expect(200);
    const s = await login(h, u.email);
    expect(s.context.tenantId).toBe(w.beta.tenantId);
    await h.get('/properties', s.accessToken).expect(200);
  });

  it('IAM-09: a property manager may deactivate front desk in their property but not another property manager', async () => {
    const pm = w.alpha.pm.accessToken;
    const fd = await createStaff(h, w.alpha.admin.accessToken, 'FRONT_DESK', [w.alpha.p1], 'fdvictim');
    const pm2 = await createStaff(h, w.alpha.admin.accessToken, 'PROPERTY_MANAGER', [w.alpha.p1], 'pmpeer');
    const denied = await h.post(`/tenant/users/${pm2.userId}/deactivate`, pm).expect(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');
    await h.get('/me', pm2.accessToken).expect(200); // untouched
    await h.post(`/tenant/users/${fd.userId}/deactivate`, pm).expect(200);
    await h.get('/me', fd.accessToken).expect(401);
  });

  it('IAM-09: a user cannot deactivate themselves (409 INVALID_STATE)', async () => {
    const u = await createStaff(h, w.alpha.admin.accessToken, 'PROPERTY_MANAGER', [w.alpha.p1], 'selfpm');
    const r = await h.post(`/tenant/users/${u.userId}/deactivate`, u.accessToken).expect(409);
    expect(r.body.error.code).toBe('INVALID_STATE');
    const t = await h.post(`/tenant/users/${w.alpha.admin.userId}/deactivate`, w.alpha.admin.accessToken).expect(409);
    expect(t.body.error.code).toBe('INVALID_STATE');
    await h.get('/me', u.accessToken).expect(200);
  });

  it('IAM-09: roles without staff update permission get 403; unknown and non-v7 ids are 404', async () => {
    const target = await createStaff(h, w.alpha.admin.accessToken, 'AUDITOR', [w.alpha.p1], 'target');
    for (const p of [w.alpha.accountant, w.alpha.frontDesk, w.alpha.auditor, w.alpha.consumer]) {
      await h.post(`/tenant/users/${target.userId}/deactivate`, await freshToken(h, p)).expect(403);
    }
    await h.post(`/tenant/users/${h.ids.next()}/deactivate`, w.alpha.admin.accessToken).expect(404);
    await h.post('/tenant/users/not-a-uuid/deactivate', w.alpha.admin.accessToken).expect(404);
    await h.post(`/tenant/users/${target.userId}/deactivate`, null).expect(401);
    await h.get('/me', target.accessToken).expect(200);
  });

  it('IAM-09: users of another tenant cannot be deactivated (404) and are untouched', async () => {
    await h.post(`/tenant/users/${w.beta.frontDesk.userId}/deactivate`, w.alpha.admin.accessToken).expect(404);
    await h.get('/me', w.beta.frontDesk.accessToken).expect(200);
    const left = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1 AND status = 'active'`,
      [w.beta.frontDesk.userId],
    );
    expect(left.rows[0].n).toBe(1);
  });
});
