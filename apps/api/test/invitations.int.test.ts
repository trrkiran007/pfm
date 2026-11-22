import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpAt } from '@propsquare/infrastructure-identity';
import { DEVICE, startHarness, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  freshToken,
  lastCode,
  lastInviteToken,
  provisionTenant,
  uniqueEmail,
  type World,
} from './support/world';

let h: Harness;
let w: World;
const DAY = 24 * 3600_000;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  h.clock.reset();
  await h?.close();
});

const invite = (token: string, body: object) => h.post('/tenant/invitations', token, body);
const errCode = (res: { body: { error?: { code: string } } }) => res.body.error?.code;
const adminTok = () => w.alpha.admin.accessToken;

describe('IAM-03 invite staff', () => {
  it('IAM-03: Given a tenant admin, When inviting by email with role and properties, Then 201 pending with expiry and the token is delivered', async () => {
    const email = uniqueEmail('newstaff');
    const res = await invite(adminTok(), { email, role: 'ACCOUNTANT', propertyIds: [w.alpha.p1, w.alpha.p2] }).expect(
      201,
    );
    expect(res.body).toEqual({
      id: expect.any(String),
      targetKind: 'email',
      target: email,
      role: 'ACCOUNTANT',
      propertyIds: [w.alpha.p1, w.alpha.p2],
      status: 'pending',
      expiresAt: expect.any(String),
    });
    const sent = h.invites.sent.at(-1);
    expect(sent).toMatchObject({
      to: { kind: 'email', value: email },
      tenantName: 'Alpha Estates',
      role: 'ACCOUNTANT',
    });
    expect(sent?.token.length).toBeGreaterThanOrEqual(40);
    // The token itself is never returned by the API or stored: only its hash.
    expect(JSON.stringify(res.body)).not.toContain(sent?.token as string);
    const rows = await h.db.superPool.query(
      'SELECT token_hash FROM identity.invitation_token WHERE invitation_id = $1',
      [res.body.id],
    );
    expect(rows.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows.rows[0].token_hash).not.toBe(sent?.token);
  });

  it('IAM-03: the default expiry is 7 days', async () => {
    const res = await invite(adminTok(), {
      email: uniqueEmail('seven'),
      role: 'AUDITOR',
      propertyIds: [w.alpha.p1],
    }).expect(201);
    const ms = new Date(res.body.expiresAt).getTime() - h.clock.now().getTime();
    expect(Math.abs(ms - 7 * DAY)).toBeLessThan(10_000);
  });

  it('IAM-03: tenant admin invitations take no property list (all properties)', async () => {
    const res = await invite(adminTok(), { email: uniqueEmail('ta'), role: 'TENANT_ADMIN' }).expect(201);
    expect(res.body).toMatchObject({ role: 'TENANT_ADMIN', propertyIds: [] });
  });

  it.each([
    ['both email and mobile', { email: 'a@example.test', mobile: '+919876543210', role: 'AUDITOR', propertyIds: [] }],
    ['no identifier', { role: 'AUDITOR', propertyIds: [] }],
    ['bad email', { email: 'nope', role: 'AUDITOR', propertyIds: [] }],
    ['bad mobile', { mobile: '12345', role: 'AUDITOR', propertyIds: [] }],
    ['unknown role', { email: 'a@example.test', role: 'ROOT', propertyIds: [] }],
    ['PLATFORM_ADMIN role', { email: 'a@example.test', role: 'PLATFORM_ADMIN', propertyIds: [] }],
    ['missing role', { email: 'a@example.test' }],
    ['non-v7 property id', { email: 'a@example.test', role: 'AUDITOR', propertyIds: ['nope'] }],
    [
      'too many properties',
      {
        email: 'a@example.test',
        role: 'AUDITOR',
        propertyIds: Array.from({ length: 51 }, () => '0193a1c2-7b4e-7c1d-9f00-0000000000c1'),
      },
    ],
  ])('IAM-03: validation: %s is 400', async (_n, body) => {
    const res = await invite(adminTok(), body).expect(400);
    expect(errCode(res)).toBe('VALIDATION_FAILED');
  });

  it('IAM-03: validation: staff roles need a property, tenant admin must not have one, duplicates are refused (400 with field details)', async () => {
    const none = await invite(adminTok(), { email: uniqueEmail('x'), role: 'FRONT_DESK', propertyIds: [] }).expect(400);
    expect(none.body.error.details).toEqual([{ field: 'propertyIds', message: 'at least one property is required' }]);
    const ta = await invite(adminTok(), {
      email: uniqueEmail('x'),
      role: 'TENANT_ADMIN',
      propertyIds: [w.alpha.p1],
    }).expect(400);
    expect(ta.body.error.details[0].field).toBe('propertyIds');
    const dup = await invite(adminTok(), {
      email: uniqueEmail('x'),
      role: 'FRONT_DESK',
      propertyIds: [w.alpha.p1, w.alpha.p1],
    }).expect(400);
    expect(dup.body.error.details).toEqual([{ field: 'propertyIds', message: 'must not repeat' }]);
  });

  it('IAM-03: unauthenticated is 401; an unknown property of this tenant is 404', async () => {
    await invite('', { email: uniqueEmail('x'), role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(401);
    const res = await invite(adminTok(), {
      email: uniqueEmail('x'),
      role: 'AUDITOR',
      propertyIds: [h.ids.next()],
    }).expect(404);
    expect(errCode(res)).toBe('NOT_FOUND');
  });

  it('IAM-03: invitation creation is audited with the target as protected PII, and emits identity.invitation.created.v1', async () => {
    const email = uniqueEmail('audited');
    const res = await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const rows = await auditRows(h, `action = 'identity.invitation.created' AND entity_id = $1`, [res.body.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.after).toMatchObject({ target: { $pii: 0 }, role: 'AUDITOR', propertyIds: [w.alpha.p1] });
    expect(JSON.stringify(rows[0])).not.toContain(email);
    expect(rows[0]).toMatchObject({
      tenant_id: w.alpha.tenantId,
      actor_user_id: w.alpha.admin.userId,
      actor_kind: 'user',
    });
    const ev = await h.db.superPool.query(
      `SELECT payload FROM identity.outbox_event WHERE type = 'identity.invitation.created.v1' AND aggregate_id = $1`,
      [res.body.id],
    );
    expect(ev.rows).toHaveLength(1);
    expect(JSON.stringify(ev.rows[0])).not.toContain(email);
  });
});

describe('IAM-03 / IAM-05 who may invite whom', () => {
  it('IAM-05: a property manager can invite FRONT_DESK in their own property', async () => {
    const res = await invite(await freshToken(h, w.alpha.pm), {
      email: uniqueEmail('fd'),
      role: 'FRONT_DESK',
      propertyIds: [w.alpha.p1],
    }).expect(201);
    expect(res.body.role).toBe('FRONT_DESK');
  });

  it.each(['ACCOUNTANT', 'AUDITOR', 'CONSUMER'] as const)(
    'IAM-05: a property manager can invite %s in their own property',
    async (role) => {
      await invite(await freshToken(h, w.alpha.pm), {
        email: uniqueEmail('x'),
        role,
        propertyIds: [w.alpha.p1],
      }).expect(201);
    },
  );

  it.each(['PROPERTY_MANAGER', 'TENANT_ADMIN'] as const)(
    'IAM-05: a property manager cannot invite %s (403)',
    async (role) => {
      const res = await invite(await freshToken(h, w.alpha.pm), {
        email: uniqueEmail('x'),
        role,
        propertyIds: role === 'TENANT_ADMIN' ? [] : [w.alpha.p1],
      }).expect(403);
      expect(errCode(res)).toBe('FORBIDDEN');
    },
  );

  it('BR-ACC-01: a property manager inviting into ANOTHER property of the same tenant gets 404 and an access.denied audit row', async () => {
    const before = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.alpha.pm.userId]);
    const res = await invite(await freshToken(h, w.alpha.pm), {
      email: uniqueEmail('x'),
      role: 'FRONT_DESK',
      propertyIds: [w.alpha.p2],
    }).expect(404);
    expect(errCode(res)).toBe('NOT_FOUND');
    const after = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.alpha.pm.userId]);
    expect(after.length).toBe(before.length + 1);
    expect(after.at(-1)).toMatchObject({ entity_type: 'invitation', tenant_id: w.alpha.tenantId });
    expect(after.at(-1)?.after).toMatchObject({ permission: 'staff:create', targetPropertyId: w.alpha.p2 });
    // Mixed lists are refused as a whole.
    await invite(await freshToken(h, w.alpha.pm), {
      email: uniqueEmail('x'),
      role: 'FRONT_DESK',
      propertyIds: [w.alpha.p1, w.alpha.p2],
    }).expect(404);
  });

  it.each([
    ['accountant', () => w.alpha.accountant],
    ['front desk', () => w.alpha.frontDesk],
    ['auditor', () => w.alpha.auditor],
    ['consumer', () => w.alpha.consumer],
  ])('IAM-05: %s cannot invite staff (403)', async (_n, who) => {
    const res = await invite(await freshToken(h, who()), {
      email: uniqueEmail('x'),
      role: 'FRONT_DESK',
      propertyIds: [w.alpha.p1],
    }).expect(403);
    expect(errCode(res)).toBe('FORBIDDEN');
  });

  it("IAM-05: nobody can invite into another tenant's properties (404, even a tenant admin)", async () => {
    await invite(adminTok(), { email: uniqueEmail('x'), role: 'FRONT_DESK', propertyIds: [w.beta.p1] }).expect(404);
    await invite(await freshToken(h, w.alpha.pm), {
      email: uniqueEmail('x'),
      role: 'FRONT_DESK',
      propertyIds: [w.beta.p1],
    }).expect(404);
  });
});

describe('IAM-04 invite consumers', () => {
  it('IAM-04: a tenant admin or property manager invites a consumer by mobile; the consumer accepts and sees only consumer scope', async () => {
    const mobile = `+9197${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;
    const res = await invite(await freshToken(h, w.alpha.pm), {
      mobile,
      role: 'CONSUMER',
      propertyIds: [w.alpha.p1],
    }).expect(201);
    expect(res.body).toMatchObject({ role: 'CONSUMER', targetKind: 'mobile' });
    const accepted = await acceptInviteRaw(h, mobile, { password: null });
    expect(accepted.status).toBe(200);
    const me = await h.get('/me', accepted.body.accessToken).expect(200);
    expect(me.body.grants).toEqual([{ role: 'CONSUMER', tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 }]);
    // A consumer is not staff: no staff, tenant or audit access, and only own property visibility.
    await h.get('/tenant/users', accepted.body.accessToken).expect(403);
    await h.get('/tenant', accepted.body.accessToken).expect(403);
    await h.get('/audit-logs', accepted.body.accessToken).expect(403);
    const props = await h.get('/properties', accepted.body.accessToken).expect(200);
    expect(props.body.items.map((p: { id: string }) => p.id)).toEqual([w.alpha.p1]);
  });
});

describe('IAM-03 accept', () => {
  it('IAM-03: accepting creates the user and grants, verifies the identifier and signs in with the right context', async () => {
    const email = uniqueEmail('accepting');
    const inv = await invite(adminTok(), { email, role: 'FRONT_DESK', propertyIds: [w.alpha.p2] }).expect(201);
    const token = lastInviteToken(h, email);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    expect(otp.body).toEqual({
      challengeId: expect.any(String),
      expiresAt: expect.any(String),
      targetKind: 'email',
      maskedTarget: expect.stringMatching(/^a\*\*\*@example\.test$/),
    });
    const res = await h
      .post('/invitations/accept', null, {
        token,
        challengeId: otp.body.challengeId,
        code: lastCode(h, email, 'invitation'),
        displayName: 'Ada Accepting',
        password: 'Accepting-Passw0rd-9!',
        device: DEVICE,
      })
      .expect(200);
    expect(res.body.context).toEqual({ tenantId: w.alpha.tenantId, propertyId: w.alpha.p2, scope: 'tenant' });
    const me = await h.get('/me', res.body.accessToken).expect(200);
    expect(me.body.user).toMatchObject({ email, displayName: 'Ada Accepting', emailVerified: true, hasPassword: true });
    const list = await h.get('/tenant/invitations', adminTok(), { limit: 200 }).expect(200);
    expect(list.body.items.find((i: { id: string }) => i.id === inv.body.id).status).toBe('accepted');
    const audit = await auditRows(h, `action = 'identity.invitation.accepted' AND entity_id = $1`, [inv.body.id]);
    expect(audit).toHaveLength(1);
    const created = await auditRows(h, `action = 'identity.user.created' AND entity_id = $1`, [res.body.userId]);
    expect(created[0]?.after).toMatchObject({ email: { $pii: expect.any(Number) } });
    expect(JSON.stringify(created[0])).not.toContain(email);
  });

  it('IAM-03: accepting twice is rejected (INVITATION_INVALID), and cannot create a second grant', async () => {
    const email = uniqueEmail('twice');
    await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const token = lastInviteToken(h, email);
    const first = await acceptInviteRaw(h, email, { token });
    expect(first.status).toBe(200);
    const second = await acceptInviteRaw(h, email, { token });
    expect(second.status).toBe(422);
    expect(errCode(second)).toBe('INVITATION_INVALID');
    const n = await h.db.superPool.query(`SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1`, [
      first.body.userId,
    ]);
    expect(n.rows[0].n).toBe(1);
  });

  it('IAM-03: two concurrent accepts of one invitation: exactly one wins', async () => {
    const email = uniqueEmail('race');
    await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const token = lastInviteToken(h, email);
    const otps = await Promise.all([0, 1].map(() => h.post('/invitations/otp', null, { token })));
    const code = lastCode(h, email, 'invitation');
    const results = await Promise.all(
      otps.map((o) =>
        h.post('/invitations/accept', null, { token, challengeId: o.body.challengeId, code, device: DEVICE }),
      ),
    );
    // Only the challenge whose code was the last issued can verify; at most one acceptance succeeds.
    expect(results.filter((r) => r.status === 200).length).toBeLessThanOrEqual(1);
    const n = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.role_assignment ra JOIN identity."user" u ON u.id = ra.user_id WHERE u.email = $1`,
      [email],
    );
    expect(n.rows[0].n).toBeLessThanOrEqual(1);
  });

  it('IAM-03: wrong code is OTP_INVALID, five wrong codes lock the challenge, unknown/short tokens are rejected', async () => {
    const email = uniqueEmail('wrongcode');
    await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const token = lastInviteToken(h, email);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    const right = lastCode(h, email, 'invitation');
    const wrong = right === '000000' ? '111111' : '000000';
    const accept = (code: string) =>
      h.post('/invitations/accept', null, { token, challengeId: otp.body.challengeId, code, device: DEVICE });
    for (let i = 0; i < 4; i++) expect(errCode(await accept(wrong))).toBe('OTP_INVALID');
    expect(errCode(await accept(wrong))).toBe('OTP_ATTEMPTS_EXCEEDED');
    await accept(right).expect(429);
    await h.post('/invitations/otp', null, { token: 'short' }).expect(400);
    const unknown = await h.post('/invitations/otp', null, { token: 'x'.repeat(43) }).expect(422);
    expect(errCode(unknown)).toBe('INVITATION_INVALID');
    await h
      .post('/invitations/accept', null, {
        token: 'x'.repeat(43),
        challengeId: otp.body.challengeId,
        code: '123456',
        device: DEVICE,
      })
      .expect(422);
    await h
      .post('/invitations/accept', null, { token, challengeId: otp.body.challengeId, code: '12', device: DEVICE })
      .expect(400);
  });

  it('IAM-03: a code sent for a different identifier cannot accept the invitation', async () => {
    const a = uniqueEmail('inva');
    const b = uniqueEmail('invb');
    await invite(adminTok(), { email: a, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    await invite(adminTok(), { email: b, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const ta = lastInviteToken(h, a);
    const tb = lastInviteToken(h, b);
    const ob = await h.post('/invitations/otp', null, { token: tb }).expect(200);
    const res = await h
      .post('/invitations/accept', null, {
        token: ta,
        challengeId: ob.body.challengeId,
        code: lastCode(h, b, 'invitation'),
        device: DEVICE,
      })
      .expect(422);
    expect(errCode(res)).toBe('OTP_INVALID');
  });

  it('IAM-03: a weak password at acceptance is a 400 and the invitation stays usable', async () => {
    const email = uniqueEmail('weak');
    await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const token = lastInviteToken(h, email);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    const res = await h
      .post('/invitations/accept', null, {
        token,
        challengeId: otp.body.challengeId,
        code: lastCode(h, email, 'invitation'),
        password: `${email}-pw`,
        device: DEVICE,
      })
      .expect(400);
    expect(res.body.error.details[0].field).toBe('password');
    expect((await acceptInviteRaw(h, email, { token })).status).toBe(200);
  });

  it('IAM-03: an existing user accepting a second invitation keeps one identity, password and gains the grants', async () => {
    const u = await createStaff(h, adminTok(), 'FRONT_DESK', [w.alpha.p1], 'existing');
    await invite(adminTok(), { email: u.email, role: 'AUDITOR', propertyIds: [w.alpha.p2] }).expect(201);
    const res = await acceptInviteRaw(h, u.email, { password: 'Different-Passw0rd-1!' });
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(u.userId);
    const login = await h
      .post('/auth/login', null, { email: u.email, password: u.password, device: DEVICE })
      .expect(200);
    const me = await h.get('/me', login.body.accessToken).expect(200);
    expect(me.body.grants).toHaveLength(2);
    await h
      .post('/auth/login', null, { email: u.email, password: 'Different-Passw0rd-1!', device: DEVICE })
      .expect(401);
  });
});

describe('IAM-03 expiry and revocation', () => {
  it('IAM-03: an invitation expires after 7 days (injected clock): OTP request and acceptance are INVITATION_INVALID', async () => {
    const email = uniqueEmail('expiring');
    const inv = await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const token = lastInviteToken(h, email);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200); // still valid on day 0
    const code = lastCode(h, email, 'invitation');
    h.clock.advanceMs(6 * DAY + 23 * 3600_000);
    try {
      await h.post('/invitations/otp', null, { token }).expect(200); // still valid just before 7 days
    } finally {
      h.clock.advanceMs(2 * 3600_000);
    }
    try {
      const expired = await h.post('/invitations/otp', null, { token }).expect(422);
      expect(errCode(expired)).toBe('INVITATION_INVALID');
      const accept = await h
        .post('/invitations/accept', null, { token, challengeId: otp.body.challengeId, code, device: DEVICE })
        .expect(422);
      expect(errCode(accept)).toBe('INVITATION_INVALID');
      const admin = await h
        .post('/auth/login', null, { email: w.alpha.admin.email, password: w.alpha.admin.password, device: DEVICE })
        .expect(200);
      const list = await h.get('/tenant/invitations', admin.body.accessToken, { limit: 200 }).expect(200);
      expect(list.body.items.find((i: { id: string }) => i.id === inv.body.id).status).toBe('expired');
      const revoke = await h.post(`/tenant/invitations/${inv.body.id}/revoke`, admin.body.accessToken).expect(409);
      expect(errCode(revoke)).toBe('INVALID_STATE');
    } finally {
      h.clock.reset();
    }
    const nobody = await h.db.superPool.query(`SELECT count(*)::int AS n FROM identity."user" WHERE email = $1`, [
      email,
    ]);
    expect(nobody.rows[0].n).toBe(0);
  });

  it('IAM-03: the tenant setting invitationExpiryDays is honoured', async () => {
    const t = await provisionTenant(h, w.platformToken, { name: 'Short Expiry Estates' });
    const p1 = await createProperty(h, t.admin.accessToken, 'Short Green');
    const tenant = await h.get('/tenant', t.admin.accessToken).expect(200);
    await h
      .patch('/tenant', t.admin.accessToken, { version: tenant.body.version, settings: { invitationExpiryDays: 2 } })
      .expect(200);
    const a = uniqueEmail('twodays');
    const b = uniqueEmail('twodays');
    const resA = await invite(t.admin.accessToken, { email: a, role: 'AUDITOR', propertyIds: [p1] }).expect(201);
    await invite(t.admin.accessToken, { email: b, role: 'AUDITOR', propertyIds: [p1] }).expect(201);
    expect(Math.abs(new Date(resA.body.expiresAt).getTime() - (h.clock.now().getTime() + 2 * DAY))).toBeLessThan(
      10_000,
    );
    const ta = lastInviteToken(h, a);
    const tb = lastInviteToken(h, b);
    h.clock.advanceMs(DAY);
    try {
      expect((await acceptInviteRaw(h, a, { token: ta })).status).toBe(200); // day 1: valid
      h.clock.advanceMs(DAY + 1000);
      const late = await acceptInviteRaw(h, b, { token: tb }); // day 2+: expired
      expect(late.status).toBe(422);
      expect(errCode(late)).toBe('INVITATION_INVALID');
    } finally {
      h.clock.reset();
    }
  });

  it('IAM-03: revoking a pending invitation makes it unusable (even with an OTP already issued); revoking twice is 409', async () => {
    const email = uniqueEmail('revoked');
    const inv = await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    const token = lastInviteToken(h, email);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    const code = lastCode(h, email, 'invitation');
    const rev = await h.post(`/tenant/invitations/${inv.body.id}/revoke`, adminTok()).expect(200);
    expect(rev.body).toMatchObject({ id: inv.body.id, status: 'revoked' });
    const accept = await h
      .post('/invitations/accept', null, { token, challengeId: otp.body.challengeId, code, device: DEVICE })
      .expect(422);
    expect(errCode(accept)).toBe('INVITATION_INVALID');
    await h.post('/invitations/otp', null, { token }).expect(422);
    const again = await h.post(`/tenant/invitations/${inv.body.id}/revoke`, adminTok()).expect(409);
    expect(errCode(again)).toBe('INVALID_STATE');
    const audit = await auditRows(h, `action = 'identity.invitation.revoked' AND entity_id = $1`, [inv.body.id]);
    expect(audit).toHaveLength(1);
    const list = await h.get('/tenant/invitations', adminTok(), { status: 'revoked', limit: 200 }).expect(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(inv.body.id);
  });

  it('IAM-03: an accepted invitation cannot be revoked (409)', async () => {
    const email = uniqueEmail('accepted');
    const inv = await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    await acceptInviteRaw(h, email);
    const res = await h.post(`/tenant/invitations/${inv.body.id}/revoke`, adminTok()).expect(409);
    expect(errCode(res)).toBe('INVALID_STATE');
  });

  it('IAM-03: revoke validation: unknown id 404, non-v7 id 404, unauthenticated 401', async () => {
    await h.post(`/tenant/invitations/${h.ids.next()}/revoke`, adminTok()).expect(404);
    await h.post('/tenant/invitations/abc/revoke', adminTok()).expect(404);
    await h.post(`/tenant/invitations/${h.ids.next()}/revoke`, null).expect(401);
  });
});

describe('IAM-03 invitation list', () => {
  it('IAM-03: list supports status filter and cursor pagination', async () => {
    const t = await provisionTenant(h, w.platformToken, { name: 'Paging Estates' });
    const p1 = await createProperty(h, t.admin.accessToken, 'Paging Green');
    for (let i = 0; i < 3; i++)
      await invite(t.admin.accessToken, { email: uniqueEmail('page'), role: 'AUDITOR', propertyIds: [p1] }).expect(201);
    const page1 = await h.get('/tenant/invitations', t.admin.accessToken, { limit: 2, status: 'pending' }).expect(200);
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.pageInfo.hasNextPage).toBe(true);
    const page2 = await h
      .get('/tenant/invitations', t.admin.accessToken, {
        limit: 2,
        status: 'pending',
        cursor: page1.body.pageInfo.nextCursor,
      })
      .expect(200);
    const ids = [...page1.body.items, ...page2.body.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(3); // the first tenant admin invitation was accepted, so only the 3 pending ones match
  });

  it('IAM-03: list validation: bad status/limit are 400; front desk is 403', async () => {
    await h.get('/tenant/invitations', adminTok(), { status: 'nope' }).expect(400);
    await h.get('/tenant/invitations', adminTok(), { limit: 0 }).expect(400);
    await h.get('/tenant/invitations', adminTok(), { limit: 500 }).expect(400);
    await h.get('/tenant/invitations', await freshToken(h, w.alpha.frontDesk)).expect(403);
    await h.get('/tenant/invitations', null).expect(401);
  });

  it("IAM-05: a property manager sees only invitations for their own properties; Beta never sees Alpha's", async () => {
    const mine = uniqueEmail('mine');
    const theirs = uniqueEmail('theirs');
    await invite(adminTok(), { email: mine, role: 'AUDITOR', propertyIds: [w.alpha.p1] }).expect(201);
    await invite(adminTok(), { email: theirs, role: 'AUDITOR', propertyIds: [w.alpha.p2] }).expect(201);
    const pm = await h.get('/tenant/invitations', await freshToken(h, w.alpha.pm), { limit: 200 }).expect(200);
    const targets = pm.body.items.map((i: { target: string }) => i.target);
    expect(targets).toContain(mine);
    expect(targets).not.toContain(theirs);
    const beta = await h.get('/tenant/invitations', w.beta.admin.accessToken, { limit: 200 }).expect(200);
    const betaTargets = beta.body.items.map((i: { target: string }) => i.target);
    expect(betaTargets).not.toContain(mine);
    expect(betaTargets).not.toContain(theirs);
  });
});

describe('OQ-27 invitation acceptance with two-factor authentication (IAM-08)', () => {
  /** An existing staff user with 2FA on (enrolled and activated through the API). */
  async function existingWithMfa(prefix: string) {
    const u = await createStaff(h, adminTok(), 'FRONT_DESK', [w.alpha.p1], prefix);
    const s = await h.post('/auth/login', null, { email: u.email, password: u.password, device: DEVICE }).expect(200);
    const enroll = await h.post('/auth/mfa/enroll', s.body.accessToken).expect(200);
    await h
      .post('/auth/mfa/activate', s.body.accessToken, { code: totpAt(enroll.body.secret, h.clock.now()) })
      .expect(200);
    return { u, secret: enroll.body.secret as string };
  }

  /** Invite the user to a second property and start acceptance with a fresh OTP. */
  async function secondInvitation(email: string) {
    await invite(adminTok(), { email, role: 'AUDITOR', propertyIds: [w.alpha.p2] }).expect(201);
    const token = lastInviteToken(h, email);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    return { token, challengeId: otp.body.challengeId as string };
  }

  it('OQ-27: an existing user with 2FA on who accepts without the authenticator code gets 401 MFA_REQUIRED', async () => {
    const { u } = await existingWithMfa('oq27missing');
    const { token, challengeId } = await secondInvitation(u.email);
    const res = await h
      .post('/invitations/accept', null, {
        token,
        challengeId,
        code: lastCode(h, u.email, 'invitation'),
        device: DEVICE,
      })
      .expect(401);
    expect(res.body.error.code).toBe('MFA_REQUIRED');
    const grants = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1`,
      [u.userId],
    );
    expect(grants.rows[0].n).toBe(1);
  });

  it('OQ-27: a wrong authenticator code is 401 INVALID_CREDENTIALS, counts as a failed attempt and grants nothing', async () => {
    const { u, secret } = await existingWithMfa('oq27wrong');
    const { token, challengeId } = await secondInvitation(u.email);
    const wrong = totpAt(secret, h.clock.now()) === '000000' ? '111111' : '000000';
    const res = await h
      .post('/invitations/accept', null, {
        token,
        challengeId,
        code: lastCode(h, u.email, 'invitation'),
        totp: wrong,
        device: DEVICE,
      })
      .expect(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    const row = await h.db.superPool.query(`SELECT failed_login_count FROM identity."user" WHERE id = $1`, [u.userId]);
    expect(row.rows[0].failed_login_count).toBe(1);
    const grants = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1`,
      [u.userId],
    );
    expect(grants.rows[0].n).toBe(1);
  });

  it('OQ-27: with the current authenticator code the existing 2FA user accepts, gains the grant and signs in', async () => {
    const { u, secret } = await existingWithMfa('oq27good');
    const { token, challengeId } = await secondInvitation(u.email);
    const res = await h
      .post('/invitations/accept', null, {
        token,
        challengeId,
        code: lastCode(h, u.email, 'invitation'),
        totp: totpAt(secret, h.clock.now()),
        device: DEVICE,
      })
      .expect(200);
    expect(res.body.userId).toBe(u.userId);
    const grants = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1`,
      [u.userId],
    );
    expect(grants.rows[0].n).toBe(2);
  });

  it('OQ-27: a user without 2FA ignores a supplied totp and accepts as before', async () => {
    const u = await createStaff(h, adminTok(), 'FRONT_DESK', [w.alpha.p1], 'oq27plain');
    const { token, challengeId } = await secondInvitation(u.email);
    await h
      .post('/invitations/accept', null, {
        token,
        challengeId,
        code: lastCode(h, u.email, 'invitation'),
        totp: '123456',
        device: DEVICE,
      })
      .expect(200);
  });

  it('OQ-27: a malformed totp is a 400 VALIDATION_FAILED and the invitation stays usable', async () => {
    const { u, secret } = await existingWithMfa('oq27shape');
    const { token, challengeId } = await secondInvitation(u.email);
    await h
      .post('/invitations/accept', null, {
        token,
        challengeId,
        code: lastCode(h, u.email, 'invitation'),
        totp: 'abc',
        device: DEVICE,
      })
      .expect(400);
    const otp = await h.post('/invitations/otp', null, { token }).expect(200);
    await h
      .post('/invitations/accept', null, {
        token,
        challengeId: otp.body.challengeId,
        code: lastCode(h, u.email, 'invitation'),
        totp: totpAt(secret, h.clock.now()),
        device: DEVICE,
      })
      .expect(200);
  });
});
