import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  freshToken,
  login,
  switchTo,
  type Persona,
  type World,
} from './support/world';
import { drainJoinApprovals, drainMemberInvitations } from './support/consumers';

/** CONSUMER grants of a user in one property (identity.role_assignment, active). */
async function countGrants(userId: string, propertyId: string): Promise<number> {
  const r = await h.db.superPool.query(
    `SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1 AND role = 'CONSUMER' AND property_id = $2 AND status = 'active'`,
    [userId, propertyId],
  );
  return r.rows[0].n as number;
}

/**
 * IAM-04 / OQ-23 self-registration (join codes, join requests), MEM-07 family invitations, and the residency
 * settings that govern them, through the full API pipeline.
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  h.clock.reset();
  await h?.close();
});

type Body = ReturnType<typeof JSON.parse>;
const codeOf = (res: { body: Body }) => res.body.error?.code as string | undefined;

let counter = 0;
/** Unique synthetic E.164 mobile in the reserved +9733 test range. */
const newMobile = () => `+919733${String(++counter + 200000).padStart(6, '0')}`;
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{12}$/;

/** A fresh residential property of the Alpha tenant with a tower, a flat type and the given flats. */
async function residentialProperty(
  name: string,
  flats: string[],
): Promise<{ propertyId: string; units: Record<string, string> }> {
  const admin = w.alpha.admin.accessToken;
  const propertyId = await createProperty(h, admin, name);
  const type = await h.post(`/properties/${propertyId}/unit-types`, admin, { name: 'Flat', kind: 'flat' });
  const units: Record<string, string> = {};
  for (const code of flats) {
    const u = await h.post(`/properties/${propertyId}/units`, admin, {
      code,
      unitTypeId: type.body.id,
      structureNodeId: null,
    });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    units[code] = u.body.id as string;
  }
  return { propertyId, units };
}

interface Staff {
  readonly admin: string;
  readonly frontDesk: string;
  readonly pm: string;
  readonly accountant: string;
  readonly auditor: string;
  readonly consumer: string;
}
const staffCache = new Map<string, Staff>();

/** Staff of one fresh property: personas scoped to that property only (the world's staff are scoped to its first). */
async function staffOn(propertyId: string): Promise<Staff> {
  const hit = staffCache.get(propertyId);
  if (hit) return hit;
  const admin = w.alpha.admin.accessToken;
  const pick = async (
    role: 'FRONT_DESK' | 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'AUDITOR' | 'CONSUMER',
    prefix: string,
  ) => (await createStaff(h, admin, role, [propertyId], `${prefix}${++counter}`)).accessToken;
  const staff: Staff = {
    admin,
    frontDesk: await pick('FRONT_DESK', 'fd'),
    pm: await pick('PROPERTY_MANAGER', 'pm'),
    accountant: await pick('ACCOUNTANT', 'acct'),
    auditor: await pick('AUDITOR', 'aud'),
    consumer: await pick('CONSUMER', 'cons'),
  };
  staffCache.set(propertyId, staff);
  return staff;
}

/** A signed-in user of another tenant (Beta) who has no Alpha grant yet: a self-registering resident. */
async function signedInResident(prefix: string): Promise<Persona> {
  return createStaff(h, w.beta.admin.accessToken, 'CONSUMER', [w.beta.p1], prefix);
}

/** Enable the feature flag for the Alpha tenant (flags default to on; tests may switch them off). */
async function setFlag(key: string, enabled: boolean) {
  await h.put('/platform/feature-flags', w.platformToken, { key, enabled, tenantId: w.alpha.tenantId }).expect(200);
}

async function issueCode(propertyId: string, token = w.alpha.admin.accessToken): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/join-code`, token, {});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.code as string;
}

async function submit(token: string, body: object) {
  return h.post('/join-requests', token, body);
}

/** Self-register a resident with a code, returning the created request. */
async function requestJoin(code: string, persona: Persona, extra: Record<string, unknown> = {}): Promise<Body> {
  const res = await submit(persona.accessToken, { code, name: `Resident ${counter}`, mobile: newMobile(), ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

describe('m4 / IAM-04: join misses are limited per user', () => {
  it('m4 / IAM-04: the 11th miss in an hour by one user is 429 RATE_LIMITED; earlier misses are the same 404; another user is unaffected', async () => {
    await residentialProperty('Miss Limit Green', []);
    const missing = 'AAAAAAAAAAAA';
    const persona = await signedInResident('misslimit');
    for (let i = 0; i < 10; i++) {
      const res = await submit(persona.accessToken, { code: missing, name: 'Miss', mobile: newMobile() });
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(codeOf(res)).toBe('NOT_FOUND');
    }
    const blocked = await submit(persona.accessToken, { code: missing, name: 'Miss', mobile: newMobile() });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(429);
    expect(codeOf(blocked)).toBe('RATE_LIMITED');
    const other = await signedInResident('misslimitother');
    const fine = await submit(other.accessToken, { code: missing, name: 'Miss', mobile: newMobile() });
    expect(fine.status).toBe(404);
  });
});

describe('IAM-04 / OQ-23 join code: issue, read, rotate, disable', () => {
  it('IAM-04: a property without a join code answers 404 on read', async () => {
    const { propertyId } = await residentialProperty('Join Read Green', []);
    const res = await h.get(`/properties/${propertyId}/join-code`, w.alpha.admin.accessToken);
    expect(res.status).toBe(404);
    expect(codeOf(res)).toBe('NOT_FOUND');
  });

  it('IAM-04: staff issue a 12-character code from the unambiguous alphabet (200) and can read it back', async () => {
    const { propertyId } = await residentialProperty('Join Issue Green', []);
    const st = await staffOn(propertyId);
    const created = await h.post(`/properties/${propertyId}/join-code`, st.frontDesk, {});
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body).toMatchObject({ status: 'active', version: 1 });
    expect(created.body.code).toMatch(CODE_RE);
    const read = await h.get(`/properties/${propertyId}/join-code`, w.alpha.admin.accessToken);
    expect(read.status).toBe(200);
    expect(read.body.code).toBe(created.body.code);
    const audit = await auditRows(h, `action = 'residency.join-code.issued' AND property_id = $1`, [propertyId]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0])).not.toContain(created.body.code);
  });

  it('IAM-04: POST again rotates: the new code works, the previous code is refused as unknown (404)', async () => {
    const { propertyId } = await residentialProperty('Join Rotate Green', []);
    const first = await issueCode(propertyId);
    const rotated = await h.post(`/properties/${propertyId}/join-code`, w.alpha.admin.accessToken, {});
    expect(rotated.status).toBe(200);
    expect(rotated.body.code).not.toBe(first);
    expect(rotated.body.version).toBe(2);
    const resident = await signedInResident('rotate');
    const old = await submit(resident.accessToken, { code: first, name: 'Old Code', mobile: newMobile() });
    expect(old.status).toBe(404);
    expect(codeOf(old)).toBe('NOT_FOUND');
    await requestJoin(rotated.body.code, resident);
  });

  it('IAM-04: disabling the code stops self-registration (uniform 404) and the code reads as disabled', async () => {
    const { propertyId } = await residentialProperty('Join Disable Green', []);
    const code = await issueCode(propertyId);
    const disabled = await h.post(`/properties/${propertyId}/join-code/disable`, w.alpha.admin.accessToken, {
      version: 1,
    });
    expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);
    expect(disabled.body.status).toBe('disabled');
    const read = await h.get(`/properties/${propertyId}/join-code`, w.alpha.admin.accessToken);
    expect(read.body.status).toBe('disabled');
    const resident = await signedInResident('disabled');
    const unknown = await submit(resident.accessToken, { code: 'ZZZZZZZZZZZZ', name: 'X', mobile: newMobile() });
    const refused = await submit(resident.accessToken, { code, name: 'X', mobile: newMobile() });
    expect(refused.status).toBe(404);
    expect(refused.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    expect(codeOf(refused)).toBe(codeOf(unknown));
    // Re-issuing re-enables the join (rotation sets the code active again).
    const again = await h.post(`/properties/${propertyId}/join-code`, w.alpha.admin.accessToken, {});
    expect(again.body.status).toBe('active');
  });

  it('IAM-04: disabling with a stale version is 409 VERSION_CONFLICT; disabling with no code is 404', async () => {
    const { propertyId } = await residentialProperty('Join Stale Green', []);
    const none = await h.post(`/properties/${propertyId}/join-code/disable`, w.alpha.admin.accessToken, { version: 1 });
    expect(none.status).toBe(404);
    await issueCode(propertyId);
    const stale = await h.post(`/properties/${propertyId}/join-code/disable`, w.alpha.admin.accessToken, {
      version: 9,
    });
    expect(stale.status).toBe(409);
    expect(codeOf(stale)).toBe('VERSION_CONFLICT');
  });

  it('IAM-04: disable validation: a missing version is 400 VALIDATION_FAILED', async () => {
    const { propertyId } = await residentialProperty('Join Validation Green', []);
    await issueCode(propertyId);
    const res = await h.post(`/properties/${propertyId}/join-code/disable`, w.alpha.admin.accessToken, {});
    expect(res.status).toBe(400);
    expect(codeOf(res)).toBe('VALIDATION_FAILED');
  });

  it('BR-ACC-01: a property manager of another property gets 404 and an access.denied row; a tenant of Beta sees nothing of Alpha', async () => {
    const { propertyId } = await residentialProperty('Join Isolation Green', []);
    await issueCode(propertyId);
    const other = await h.get(`/properties/${propertyId}/join-code`, w.alpha.pm2.accessToken);
    expect(other.status).toBe(404);
    const denied = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.alpha.pm2.userId]);
    expect(denied.length).toBeGreaterThan(0);
    const beta = await h.get(`/properties/${propertyId}/join-code`, w.beta.admin.accessToken);
    expect(beta.status).toBe(404);
    const issueByBeta = await h.post(`/properties/${propertyId}/join-code`, w.beta.admin.accessToken, {});
    expect(issueByBeta.status).toBe(404);
  });

  it('IAM-04: auditor (read-only) is 403 on issue, and an unauthenticated call is 401', async () => {
    const { propertyId } = await residentialProperty('Join Auditor Green', []);
    const st = await staffOn(propertyId);
    const issue = await h.post(`/properties/${propertyId}/join-code`, st.auditor, {});
    expect(issue.status).toBe(403);
    expect(codeOf(issue)).toBe('FORBIDDEN');
    const anon = await h.get(`/properties/${propertyId}/join-code`, null);
    expect(anon.status).toBe(401);
  });

  it('ORG-04: a property without the members module answers 403 MODULE_DISABLED for join routes', async () => {
    const { propertyId } = await residentialProperty('Join Module Off Green', []);
    await h.db.superPool.query(
      `UPDATE tenancy.property_module SET enabled = false WHERE property_id = $1 AND module_code = 'members'`,
      [propertyId],
    );
    const res = await h.get(`/properties/${propertyId}/join-code`, w.alpha.admin.accessToken);
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe('MODULE_DISABLED');
  });
});

describe('IAM-04 / OQ-23 self-registration: a signed-in user submits a join request', () => {
  it('IAM-04: a signed-in user with a valid code submits a request (201, pending) without any tenant context', async () => {
    const { propertyId } = await residentialProperty('Join Submit Green', []);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('submit');
    const res = await submit(resident.accessToken, {
      code,
      unitCode: 'A-101',
      name: 'Asha Rao',
      mobile: newMobile(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      propertyId,
      unitCode: 'A-101',
      name: 'Asha Rao',
      status: 'pending',
      rejectionReason: null,
    });
    const row = await h.db.superPool.query(
      `SELECT tenant_id, user_id, status FROM residency.join_request WHERE id = $1`,
      [res.body.id],
    );
    expect(row.rows[0]).toMatchObject({ tenant_id: w.alpha.tenantId, user_id: resident.userId, status: 'pending' });
  });

  it('IAM-04: the unit may be omitted; the code is matched case-insensitively', async () => {
    const { propertyId } = await residentialProperty('Join Lower Green', []);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('lowercase');
    const res = await submit(resident.accessToken, {
      code: code.toLowerCase(),
      name: 'No Unit',
      email: 'no.unit@example.test',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.unitCode).toBeNull();
  });

  it('IAM-04: validation: a missing name, a blank unit, or no contact channel is 400 VALIDATION_FAILED', async () => {
    const { propertyId } = await residentialProperty('Join Validate Green', []);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('validate');
    const noName = await submit(resident.accessToken, { code, mobile: newMobile() });
    expect(noName.status).toBe(400);
    expect(codeOf(noName)).toBe('VALIDATION_FAILED');
    const blankUnit = await submit(resident.accessToken, { code, name: 'Blank', unitCode: '  ', mobile: newMobile() });
    expect(blankUnit.status).toBe(400);
    const noContact = await submit(resident.accessToken, { code, name: 'Nobody' });
    expect(noContact.status).toBe(400);
    const malformed = await submit(resident.accessToken, { code: 'short', name: 'X', mobile: newMobile() });
    expect(malformed.status).toBe(400);
    expect(codeOf(malformed)).toBe('VALIDATION_FAILED');
  });

  it('IAM-04: unauthenticated submission is 401', async () => {
    const res = await submit(null as unknown as string, { code: 'ABCDEFGH23JK', name: 'Anon', mobile: newMobile() });
    expect(res.status).toBe(401);
  });

  it('IAM-04: an unknown code is a uniform 404 that does not reveal whether a code exists', async () => {
    const resident = await signedInResident('unknown');
    const res = await submit(resident.accessToken, { code: 'ABCDEFGH23JK', name: 'Nobody', mobile: newMobile() });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
  });

  it('IAM-04: one pending request per user per property (409 CONFLICT), a second property is a new request', async () => {
    const a = await residentialProperty('Join Dup A Green', []);
    const b = await residentialProperty('Join Dup B Green', []);
    const codeA = await issueCode(a.propertyId);
    const codeB = await issueCode(b.propertyId);
    const resident = await signedInResident('dup');
    await requestJoin(codeA, resident);
    const dup = await submit(resident.accessToken, { code: codeA, name: 'Again', mobile: newMobile() });
    expect(dup.status).toBe(409);
    expect(codeOf(dup)).toBe('CONFLICT');
    const other = await requestJoin(codeB, resident);
    expect(other.propertyId).toBe(b.propertyId);
  });

  it('NFR-07 / IAM-04: at most five requests per user per hour (429 RATE_LIMITED); the window reopens after an hour', async () => {
    const { propertyId } = await residentialProperty('Join Rate Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('rate');
    const staff = st.frontDesk;
    for (let i = 0; i < 5; i++) {
      const r = await requestJoin(code, resident);
      const rejected = await h.post(`/properties/${propertyId}/join-requests/${r.id}/reject`, staff, {
        version: 1,
        reason: 'Not this time',
      });
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    }
    const blocked = await submit(resident.accessToken, { code, name: 'Sixth', mobile: newMobile() });
    expect(blocked.status).toBe(429);
    expect(codeOf(blocked)).toBe('RATE_LIMITED');
    try {
      h.clock.advanceMs(60 * 60 * 1000 + 1000);
      const fresh = await freshToken(h, resident);
      const again = await submit(fresh, { code, name: 'Later', mobile: newMobile() });
      expect(again.status, JSON.stringify(again.body)).toBe(201);
    } finally {
      h.clock.reset();
    }
  });
});

describe('IAM-04 / OQ-23 staff review: list, approve, reject', () => {
  it('IAM-04: front desk lists pending requests; the status filter and pagination work; a consumer is 403', async () => {
    const { propertyId } = await residentialProperty('Join List Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const r1 = await requestJoin(code, await signedInResident('list1'));
    await requestJoin(code, await signedInResident('list2'));
    const list = await h.get(`/properties/${propertyId}/join-requests`, st.frontDesk, { status: 'pending' });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items.map((i: Body) => i.id)).toContain(r1.id);
    const page = await h.get(`/properties/${propertyId}/join-requests`, st.frontDesk, { limit: 1 });
    expect(page.body.items).toHaveLength(1);
    expect(page.body.pageInfo.hasNextPage).toBe(true);
    const bad = await h.get(`/properties/${propertyId}/join-requests`, st.frontDesk, { status: 'open' });
    expect(bad.status).toBe(400);
    const consumer = await h.get(`/properties/${propertyId}/join-requests`, st.consumer);
    expect(consumer.status).toBe(403);
  });

  it('IAM-04: a request for a unit of the property is rejected with a reason (200, rejected); the reason is required', async () => {
    const { propertyId } = await residentialProperty('Join Reject Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const r = await requestJoin(code, await signedInResident('reject'));
    const noReason = await h.post(`/properties/${propertyId}/join-requests/${r.id}/reject`, st.pm, {
      version: 1,
    });
    expect(noReason.status).toBe(400);
    const pmOther = await h.post(`/properties/${propertyId}/join-requests/${r.id}/reject`, w.alpha.pm2.accessToken, {
      version: 1,
      reason: 'Wrong property',
    });
    expect(pmOther.status).toBe(404);
    const rejected = await h.post(`/properties/${propertyId}/join-requests/${r.id}/reject`, st.pm, {
      version: 1,
      reason: 'Unit not found',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body).toMatchObject({ status: 'rejected', rejectionReason: 'Unit not found', version: 2 });
    const again = await h.post(`/properties/${propertyId}/join-requests/${r.id}/reject`, st.pm, {
      version: 2,
      reason: 'Twice',
    });
    expect(again.status).toBe(409);
    expect(codeOf(again)).toBe('INVALID_STATE');
  });

  it('IAM-04: an accountant cannot approve or reject (403); an unknown request is 404', async () => {
    const { propertyId } = await residentialProperty('Join Acct Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const r = await requestJoin(code, await signedInResident('acct'));
    const approve = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.accountant, {
      version: 1,
    });
    expect(approve.status).toBe(403);
    const unknown = await h.post(
      `/properties/${propertyId}/join-requests/0193a1c2-7b4e-7000-8000-000000000999/approve`,
      st.frontDesk,
      { version: 1 },
    );
    expect(unknown.status).toBe(404);
  });

  it('IAM-04: approval with a unit creates the member linked to the user and the owner occupancy; the CONSUMER grant follows from the event (B1)', async () => {
    const { propertyId, units } = await residentialProperty('Join Approve Green', ['J-101']);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('approve');
    const r = await requestJoin(code, resident, { unitCode: 'J-101' });
    const res = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.frontDesk, {
      version: 1,
      occupancyType: 'owner',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.joinRequest).toMatchObject({ id: r.id, status: 'approved', version: 2 });
    expect(res.body.memberId).toEqual(expect.any(String));
    expect(res.body.occupancyId).toEqual(expect.any(String));
    const member = await h.db.superPool.query(`SELECT user_id, status, name FROM residency.member WHERE id = $1`, [
      res.body.memberId,
    ]);
    expect(member.rows[0]).toMatchObject({ user_id: resident.userId, status: 'active' });
    const occ = await h.db.superPool.query(`SELECT unit_id, is_primary, type FROM residency.occupancy WHERE id = $1`, [
      res.body.occupancyId,
    ]);
    expect(occ.rows[0]).toMatchObject({ unit_id: units['J-101'], is_primary: true, type: 'owner' });
    // B1: the grant is written by the identity consumer of the approval event, not by the approval itself.
    expect(await countGrants(resident.userId, propertyId)).toBe(0);
    await drainJoinApprovals(h);
    const grant = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM identity.role_assignment WHERE user_id = $1 AND role = 'CONSUMER' AND property_id = $2`,
      [resident.userId, propertyId],
    );
    expect(grant.rows[0].n).toBe(1);
    const audit = await auditRows(h, `action = 'residency.join-request.approved' AND entity_id = $1`, [r.id]);
    expect(audit).toHaveLength(1);
    const twice = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.frontDesk, {
      version: 2,
    });
    expect(twice.status).toBe(409);
    expect(codeOf(twice)).toBe('INVALID_STATE');
  });

  it('IAM-04: the approved resident signs in and sees the unit under /me/units and the profile (journey)', async () => {
    const { propertyId } = await residentialProperty('Join Journey Green', ['J-202']);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('journey');
    const r = await requestJoin(code, resident, { unitCode: 'J-202' });
    const approved = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.pm, {
      version: 1,
      occupancyType: 'tenant_occupant',
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await drainJoinApprovals(h);
    const signed = await login(h, resident.email);
    const token = await switchTo(h, signed.accessToken, { tenantId: w.alpha.tenantId, propertyId });
    const units = await h.get('/me/units', token);
    expect(units.status, JSON.stringify(units.body)).toBe(200);
    expect(units.body.items).toEqual([
      expect.objectContaining({ propertyId, unitCode: 'J-202', type: 'tenant_occupant', isPrimary: true }),
    ]);
    const profile = await h.get('/me/profile', token);
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    expect(profile.body).toMatchObject({ name: expect.any(String), status: 'active' });
  });

  it('IAM-04: approval without a unit creates the member only (no occupancy, nothing under /me/units)', async () => {
    const { propertyId } = await residentialProperty('Join No Unit Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const resident = await signedInResident('nounit');
    const r = await requestJoin(code, resident);
    const res = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.frontDesk, {
      version: 1,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.occupancyId).toBeNull();
    await drainJoinApprovals(h);
    const signed = await login(h, resident.email);
    const token = await switchTo(h, signed.accessToken, { tenantId: w.alpha.tenantId, propertyId });
    const units = await h.get('/me/units', token);
    expect(units.body.items).toEqual([]);
  });

  it('IAM-04: an unknown unit code on approval is 400 (field unitCode) and the request stays pending', async () => {
    const { propertyId } = await residentialProperty('Join Bad Unit Green', ['J-301']);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const r = await requestJoin(code, await signedInResident('badunit'), { unitCode: 'Z-999' });
    const res = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.frontDesk, {
      version: 1,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ field: 'unitCode' });
    const list = await h.get(`/properties/${propertyId}/join-requests`, st.frontDesk, { status: 'pending' });
    expect(list.body.items.map((i: Body) => i.id)).toContain(r.id);
  });

  it('IAM-04: a stale version on approval is 409 VERSION_CONFLICT', async () => {
    const { propertyId } = await residentialProperty('Join Stale Approve Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const r = await requestJoin(code, await signedInResident('stale'));
    const res = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.frontDesk, {
      version: 7,
    });
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe('VERSION_CONFLICT');
  });

  it('MEM-03: a second resident joining a unit that already has a primary becomes a non-primary occupant', async () => {
    const { propertyId, units } = await residentialProperty('Join Second Green', ['J-401']);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const first = await requestJoin(code, await signedInResident('first'), { unitCode: 'J-401' });
    await h.post(`/properties/${propertyId}/join-requests/${first.id}/approve`, st.frontDesk, {
      version: 1,
    });
    const second = await requestJoin(code, await signedInResident('second'), { unitCode: 'J-401' });
    const res = await h.post(`/properties/${propertyId}/join-requests/${second.id}/approve`, st.frontDesk, {
      version: 1,
      occupancyType: 'tenant_occupant',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const occ = await h.db.superPool.query(`SELECT is_primary FROM residency.occupancy WHERE id = $1`, [
      res.body.occupancyId,
    ]);
    expect(occ.rows[0].is_primary).toBe(false);
    const flat = await h.get(`/properties/${propertyId}/units/${units['J-401']}/occupancies`, st.frontDesk);
    expect(flat.body.items.filter((o: Body) => o.isPrimary)).toHaveLength(1);
  });

  it('IAM-04: a contact already held by a member of the property blocks approval (400 field mobile)', async () => {
    const { propertyId } = await residentialProperty('Join Dup Contact Green', []);
    const st = await staffOn(propertyId);
    const code = await issueCode(propertyId);
    const mobile = newMobile();
    const existing = await h.post(`/properties/${propertyId}/members`, st.frontDesk, {
      name: 'Existing',
      mobile,
    });
    expect(existing.status).toBe(201);
    const r = await requestJoin(code, await signedInResident('contact'), { mobile });
    const res = await h.post(`/properties/${propertyId}/join-requests/${r.id}/approve`, st.frontDesk, {
      version: 1,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0]).toMatchObject({ field: 'mobile' });
  });
});

describe('MEM-07 family invitations (flag mem.family_invites)', () => {
  /** A resident who is the approved primary owner of a flat (joined through the code, then approved). */
  async function primaryOwner(propertyId: string, code: string, unitCode: string) {
    const resident = await signedInResident(`owner${unitCode.toLowerCase()}`);
    const r = await requestJoin(code, resident, { unitCode });
    const approved = await h.post(
      `/properties/${propertyId}/join-requests/${r.id}/approve`,
      (await staffOn(propertyId)).frontDesk,
      {
        version: 1,
        occupancyType: 'owner',
      },
    );
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await drainJoinApprovals(h);
    const signed = await login(h, resident.email);
    const token = await switchTo(h, signed.accessToken, { tenantId: w.alpha.tenantId, propertyId });
    return { resident, token, memberId: approved.body.memberId as string };
  }

  async function fixtures(name: string, flat: string) {
    const { propertyId, units } = await residentialProperty(name, [flat]);
    const code = await issueCode(propertyId);
    const owner = await primaryOwner(propertyId, code, flat);
    return { propertyId, unitId: units[flat], owner };
  }

  it('MEM-07: the primary occupant invites a family member; by default it waits for staff approval (201 pending, no member yet)', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Pending Green', 'F-101');
    const mobile = newMobile();
    const res = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, {
      name: 'Meera Rao',
      mobile,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      propertyId,
      unitId,
      inviteeName: 'Meera Rao',
      inviteeMobile: mobile,
      status: 'pending',
    });
    const members = await h.db.superPool.query(`SELECT count(*)::int AS n FROM residency.member WHERE mobile = $1`, [
      mobile,
    ]);
    expect(members.rows[0].n).toBe(0);
    const sent = h.invites.sent.filter((x) => x.to.value === mobile);
    expect(sent).toHaveLength(0);
  });

  it('MEM-07: staff approve: the family member and a non-primary family occupancy are created and the invitation is sent', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Approve Green', 'F-102');
    const st = await staffOn(propertyId);
    const mobile = newMobile();
    const created = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'Kabir Rao', mobile });
    expect(created.status).toBe(201);
    const list = await h.get(`/properties/${propertyId}/family-invitations`, st.pm, { status: 'pending' });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items.map((i: Body) => i.id)).toContain(created.body.id);
    const approved = await h.post(`/properties/${propertyId}/family-invitations/${created.body.id}/approve`, st.pm, {
      version: 1,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.invitation).toMatchObject({ id: created.body.id, status: 'approved' });
    const occ = await h.db.superPool.query(
      `SELECT o.type, o.is_primary, o.unit_id FROM residency.occupancy o JOIN residency.member m ON m.id = o.member_id
        WHERE m.mobile = $1`,
      [mobile],
    );
    expect(occ.rows).toEqual([{ type: 'family', is_primary: false, unit_id: unitId }]);
    // M6: the approval only requests the invitation; the worker sends it from the outbox.
    expect(h.invites.sent.filter((x) => x.to.value === mobile)).toHaveLength(0);
    await drainMemberInvitations(h);
    const sent = h.invites.sent.filter((x) => x.to.value === mobile);
    expect(sent).toHaveLength(1);
    const again = await h.post(`/properties/${propertyId}/family-invitations/${created.body.id}/approve`, st.pm, {
      version: 2,
    });
    expect(again.status).toBe(409);
  });

  it('MEM-07: the invitee accepts, is linked to the new member and sees the flat as family under /me/units', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Accept Green', 'F-103');
    const st = await staffOn(propertyId);
    const mobile = newMobile();
    const created = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'Ira Rao', mobile });
    await h.post(`/properties/${propertyId}/family-invitations/${created.body.id}/approve`, st.pm, {
      version: 1,
    });
    await drainMemberInvitations(h);
    const accepted = await acceptInviteRaw(h, mobile, { displayName: 'Ira Rao', password: null });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const token = await switchTo(h, accepted.body.accessToken as string, { tenantId: w.alpha.tenantId, propertyId });
    const units = await h.get('/me/units', token);
    expect(units.body.items).toEqual([
      expect.objectContaining({ propertyId, unitId, type: 'family', isPrimary: false }),
    ]);
  });

  it('MEM-07: with approval switched off in the property settings, the invitation is approved at once and sent', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Auto Green', 'F-104');
    const st = await staffOn(propertyId);
    const settings = await h.patch(`/properties/${propertyId}/residency-settings`, st.pm, {
      familyInvitesRequireApproval: false,
    });
    expect(settings.status, JSON.stringify(settings.body)).toBe(200);
    const mobile = newMobile();
    const res = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'Auto Rao', mobile });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('approved');
    await drainMemberInvitations(h);
    const member = await h.db.superPool.query(`SELECT id, invitation_id FROM residency.member WHERE mobile = $1`, [
      mobile,
    ]);
    expect(member.rows).toHaveLength(1);
    expect(member.rows[0].invitation_id).toEqual(expect.any(String));
    expect(h.invites.sent.filter((x) => x.to.value === mobile)).toHaveLength(1);
  });

  it('MEM-07: staff reject: no member is created and the invitation cannot be decided again', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Reject Green', 'F-105');
    const st = await staffOn(propertyId);
    const mobile = newMobile();
    const created = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'No Rao', mobile });
    const rejected = await h.post(`/properties/${propertyId}/family-invitations/${created.body.id}/reject`, st.pm, {
      version: 1,
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.status).toBe('rejected');
    const members = await h.db.superPool.query(`SELECT count(*)::int AS n FROM residency.member WHERE mobile = $1`, [
      mobile,
    ]);
    expect(members.rows[0].n).toBe(0);
    const approve = await h.post(`/properties/${propertyId}/family-invitations/${created.body.id}/approve`, st.pm, {
      version: 2,
    });
    expect(approve.status).toBe(409);
  });

  it('MEM-07: only the current primary occupant may invite: a family occupant is 403, a stranger is 404 and audited', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Scope Green', 'F-106');
    const st = await staffOn(propertyId);
    await setApproval(propertyId, false);
    const mobile = newMobile();
    const family = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'Family One', mobile });
    expect(family.status).toBe(201);
    await drainMemberInvitations(h);
    const accepted = await acceptInviteRaw(h, mobile, { displayName: 'Family One', password: null });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const familyToken = await switchTo(h, accepted.body.accessToken as string, {
      tenantId: w.alpha.tenantId,
      propertyId,
    });
    const byFamily = await h.post(`/me/units/${unitId}/family-invitations`, familyToken, {
      name: 'Not Allowed',
      mobile: newMobile(),
    });
    expect(byFamily.status).toBe(403);
    expect(codeOf(byFamily)).toBe('FORBIDDEN');
    const stranger = await h.post(`/me/units/${unitId}/family-invitations`, st.consumer, {
      name: 'Stranger',
      mobile: newMobile(),
    });
    expect(stranger.status).toBe(404);
    const denied = await auditRows(h, `action = 'access.denied' AND entity_id = $1`, [unitId]);
    expect(denied.length).toBeGreaterThan(0);
  });

  it('MEM-07: validation: a name is required and a contact channel is required (400)', async () => {
    const { unitId, owner } = await fixtures('Family Validate Green', 'F-107');
    const noName = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { mobile: newMobile() });
    expect(noName.status).toBe(400);
    const noContact = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'No Contact' });
    expect(noContact.status).toBe(400);
    expect(codeOf(noContact)).toBe('VALIDATION_FAILED');
  });

  it('MEM-07: the flag off answers 404 FEATURE_DISABLED on every family invitation and settings route', async () => {
    const { propertyId, unitId, owner } = await fixtures('Family Flag Green', 'F-108');
    const st = await staffOn(propertyId);
    const created = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, {
      name: 'Before Flag',
      mobile: newMobile(),
    });
    expect(created.status).toBe(201);
    await setFlag('mem.family_invites', false);
    try {
      const consumer = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, {
        name: 'Off',
        mobile: newMobile(),
      });
      expect(consumer.status).toBe(404);
      expect(codeOf(consumer)).toBe('FEATURE_DISABLED');
      const list = await h.get(`/properties/${propertyId}/family-invitations`, st.pm);
      expect(list.status).toBe(404);
      expect(codeOf(list)).toBe('FEATURE_DISABLED');
      const approve = await h.post(`/properties/${propertyId}/family-invitations/${created.body.id}/approve`, st.pm, {
        version: 1,
      });
      expect(approve.status).toBe(404);
      const settings = await h.get(`/properties/${propertyId}/residency-settings`, st.pm);
      expect(settings.status).toBe(404);
      expect(codeOf(settings)).toBe('FEATURE_DISABLED');
    } finally {
      await setFlag('mem.family_invites', true);
    }
  });

  it('m5 / MEM-07: a second pending family invitation to the same unit and contact is 409 (one pending per unit and target)', async () => {
    const { unitId, owner } = await fixtures('Pending Target Green', 'P-301');
    const mobile = newMobile();
    const first = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'Pending One', mobile });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, { name: 'Pending Two', mobile });
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(codeOf(again)).toBe('CONFLICT');
  });

  it('m5 / MEM-07: the 11th family invitation on one unit within 24 hours is 429 RATE_LIMITED', async () => {
    const { unitId, owner } = await fixtures('Invite Rate Green', 'R-401');
    for (let i = 0; i < 10; i++) {
      const res = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, {
        name: `Rate ${i}`,
        mobile: newMobile(),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const blocked = await h.post(`/me/units/${unitId}/family-invitations`, owner.token, {
      name: 'Rate Eleven',
      mobile: newMobile(),
    });
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(429);
    expect(codeOf(blocked)).toBe('RATE_LIMITED');
  });

  it('MEM-07: the residency settings default to approval required; the PATCH is validated and audited; another property is 404', async () => {
    const { propertyId } = await residentialProperty('Family Settings Green', []);
    const st = await staffOn(propertyId);
    const read = await h.get(`/properties/${propertyId}/residency-settings`, st.pm);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toEqual({ familyInvitesRequireApproval: true });
    const bad = await h.patch(`/properties/${propertyId}/residency-settings`, st.pm, {
      familyInvitesRequireApproval: 'no',
    });
    expect(bad.status).toBe(400);
    const off = await h.patch(`/properties/${propertyId}/residency-settings`, st.pm, {
      familyInvitesRequireApproval: false,
    });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ familyInvitesRequireApproval: false });
    const audit = await auditRows(h, `action = 'residency.settings.updated' AND property_id = $1`, [propertyId]);
    expect(audit).toHaveLength(1);
    const otherProperty = await h.get(`/properties/${propertyId}/residency-settings`, w.alpha.pm2.accessToken);
    expect(otherProperty.status).toBe(404);
    const accountant = await h.patch(`/properties/${propertyId}/residency-settings`, st.auditor, {
      familyInvitesRequireApproval: true,
    });
    expect(accountant.status).toBe(403);
  });
});

/** Switches the property's approval setting (helper for tests that need auto-approval). */
async function setApproval(propertyId: string, requireApproval: boolean) {
  await h.patch(`/properties/${propertyId}/residency-settings`, (await staffOn(propertyId)).pm, {
    familyInvitesRequireApproval: requireApproval,
  });
}
