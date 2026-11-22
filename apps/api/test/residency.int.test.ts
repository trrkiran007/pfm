import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  acceptInviteRaw,
  auditRows,
  buildWorld,
  createProperty,
  provisionTenant,
  switchTo,
  type World,
} from './support/world';
import { drainMemberInvitations } from './support/consumers';

/** I2 residency (MEM-01..09, BR-ACC-02, BR-ACC-04, PRP-06, PRP-07) through the API. */
type Body = ReturnType<typeof JSON.parse>;

let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const tok = () => w.alpha.admin.accessToken;
const p1 = () => w.alpha.p1;
const p2 = () => w.alpha.p2; // CLUBHOUSE_GYM: no units, so member numbers are required (MEM-04)

async function expectStatus(res: { status: number; body: unknown }, status: number): Promise<Body> {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body as Body;
}

let counter = 0;
/** Unique synthetic E.164 mobile in the reserved +9197 test range. */
const newMobile = () => `+919711${String(++counter + 100000).padStart(6, '0')}`;

async function member(propertyId: string, token: string, body: object = {}): Promise<Body> {
  const mobile = newMobile();
  return expectStatus(
    await h.post(`/properties/${propertyId}/members`, token, { name: `Resident ${counter}`, mobile, ...body }),
    201,
  );
}

async function flat(propertyId: string, token: string, code: string): Promise<string> {
  const types = await h.get(`/properties/${propertyId}/unit-types`, token);
  let typeId = (types.body.items as Array<{ id: string; kind: string }>).find((t) => t.kind === 'flat')?.id;
  if (!typeId) {
    typeId = (
      await expectStatus(
        await h.post(`/properties/${propertyId}/unit-types`, token, { name: 'Flat', kind: 'flat' }),
        201,
      )
    ).id as string;
  }
  const u = await expectStatus(
    await h.post(`/properties/${propertyId}/units`, token, { code, unitTypeId: typeId, structureNodeId: null }),
    201,
  );
  return u.id as string;
}

describe('MEM-01 / MEM-04 members: create, read, list', () => {
  it('MEM-01: a front desk user creates a resident with a mobile and gets a 201 with status invited', async () => {
    const m = await member(p1(), w.alpha.frontDesk.accessToken, { name: 'Asha Rao', email: 'asha.rao@example.test' });
    expect(m).toMatchObject({ name: 'Asha Rao', status: 'invited', propertyId: p1(), version: 1 });
    expect(m.notificationPrefs).toEqual({ email: true, sms: false, push: true });
    const got = await expectStatus(await h.get(`/properties/${p1()}/members/${m.id}`, tok()), 200);
    expect(got.id).toBe(m.id);
  });

  it('MEM-01: a member needs a mobile or an email (400 VALIDATION_FAILED)', async () => {
    const res = await expectStatus(await h.post(`/properties/${p1()}/members`, tok(), { name: 'No Contact' }), 400);
    expect(res.error.code).toBe('VALIDATION_FAILED');
    expect(res.error.details.some((d: { field: string }) => d.field === 'mobile')).toBe(true);
  });

  it('MEM-01: a mobile held by another member of the property is rejected (400)', async () => {
    const first = await member(p1(), tok());
    const res = await expectStatus(
      await h.post(`/properties/${p1()}/members`, tok(), { name: 'Duplicate', mobile: first.mobile }),
      400,
    );
    expect(res.error.details[0]).toMatchObject({ field: 'mobile' });
  });

  it('MEM-04: a property without units requires a member number; a generated one is M + six digits', async () => {
    const missing = await expectStatus(
      await h.post(`/properties/${p2()}/members`, tok(), { name: 'Gym Member', mobile: newMobile() }),
      201,
    );
    expect(missing.memberNo).toMatch(/^M\d{6}$/);
    const next = await member(p2(), tok());
    expect(next.memberNo).toMatch(/^M\d{6}$/);
    expect(next.memberNo).not.toBe(missing.memberNo);
  });

  it('MEM-04: a given member number is kept and must be unique per property (400)', async () => {
    const m = await expectStatus(
      await h.post(`/properties/${p2()}/members`, tok(), {
        name: 'Club One',
        mobile: newMobile(),
        memberNo: 'CL-7001',
      }),
      201,
    );
    expect(m.memberNo).toBe('CL-7001');
    const dup = await expectStatus(
      await h.post(`/properties/${p2()}/members`, tok(), {
        name: 'Club Two',
        mobile: newMobile(),
        memberNo: 'CL-7001',
      }),
      400,
    );
    expect(dup.error.details[0]).toMatchObject({ field: 'memberNo' });
  });

  it('MEM-01: the list searches by name, mobile, email and member number and filters by status', async () => {
    const m = await member(p1(), tok(), { name: 'Searchable Person', email: 'searchable.person@example.test' });
    const byName = await expectStatus(await h.get(`/properties/${p1()}/members`, tok(), { q: 'searchable' }), 200);
    expect(byName.items.map((x: { id: string }) => x.id)).toContain(m.id);
    const byEmail = await expectStatus(await h.get(`/properties/${p1()}/members`, tok(), { q: 'person@example' }), 200);
    expect(byEmail.items.map((x: { id: string }) => x.id)).toContain(m.id);
    const byMobile = await expectStatus(await h.get(`/properties/${p1()}/members`, tok(), { q: m.mobile }), 200);
    expect(byMobile.items.map((x: { id: string }) => x.id)).toEqual([m.id]);
    const invited = await expectStatus(await h.get(`/properties/${p1()}/members`, tok(), { status: 'invited' }), 200);
    expect(invited.items.every((x: { status: string }) => x.status === 'invited')).toBe(true);
  });

  it('PRP-06 / BR-ACC-01: the auditor can read members but a front desk user cannot create for accountant (403)', async () => {
    await expectStatus(await h.get(`/properties/${p1()}/members`, w.alpha.auditor.accessToken), 200);
    const denied = await expectStatus(
      await h.post(`/properties/${p1()}/members`, w.alpha.accountant.accessToken, { name: 'X', mobile: newMobile() }),
      403,
    );
    expect(denied.error.code).toBe('FORBIDDEN');
  });

  it('BR-ACC-01: a consumer cannot read the staff member list (403)', async () => {
    const res = await expectStatus(await h.get(`/properties/${p1()}/members`, w.alpha.consumer.accessToken), 403);
    expect(res.error.code).toBe('FORBIDDEN');
  });

  it('BR-ACC-01: another property of the same tenant returns 404 and the attempt is audited', async () => {
    const m = await member(p1(), tok());
    const res = await expectStatus(await h.get(`/properties/${p1()}/members/${m.id}`, w.alpha.pm2.accessToken), 404);
    expect(res.error.code).toBe('NOT_FOUND');
    const denied = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.alpha.pm2.userId]);
    expect(denied.length).toBeGreaterThan(0);
  });

  it('NFR-08: another tenant’s property returns 404 and the attempt is audited', async () => {
    const m = await member(p1(), tok());
    const res = await expectStatus(await h.get(`/properties/${p1()}/members/${m.id}`, w.beta.admin.accessToken), 404);
    expect(res.error.code).toBe('NOT_FOUND');
    const denied = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.beta.admin.userId]);
    expect(denied.length).toBeGreaterThan(0);
  });

  it('H-2: a malformed member id answers 404 like a missing record', async () => {
    const res = await h.get(`/properties/${p1()}/members/not-a-uuid`, tok());
    expect(res.status).toBe(404);
  });

  it('MODULE_DISABLED: a property without the members module refuses member routes (403)', async () => {
    const pid = await createProperty(h, tok(), 'Module Off Estate');
    await h.db.superPool.query(
      `UPDATE tenancy.property_module SET enabled = false WHERE property_id = $1 AND module_code = 'members'`,
      [pid],
    );
    const res = await expectStatus(await h.get(`/properties/${pid}/members`, tok()), 403);
    expect(res.error.code).toBe('MODULE_DISABLED');
  });
});

describe('MEM-01 / MEM-09 / BR-ACC-04 members: update, status, archive', () => {
  it('MEM-01: an update with the current version succeeds; a stale version is 409 VERSION_CONFLICT', async () => {
    const m = await member(p1(), tok(), { name: 'Old Name' });
    const ok = await expectStatus(
      await h.patch(`/properties/${p1()}/members/${m.id}`, tok(), { name: 'New Name', version: m.version }),
      200,
    );
    expect(ok).toMatchObject({ name: 'New Name', version: m.version + 1 });
    const stale = await expectStatus(
      await h.patch(`/properties/${p1()}/members/${m.id}`, tok(), { name: 'Stale', version: m.version }),
      409,
    );
    expect(stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('MEM-09: invited → active, then active → suspended, and an illegal move is 409 INVALID_STATE', async () => {
    const m = await member(p1(), tok());
    const active = await expectStatus(
      await h.post(`/properties/${p1()}/members/${m.id}/status`, tok(), { status: 'active', version: m.version }),
      200,
    );
    expect(active.status).toBe('active');
    const suspended = await expectStatus(
      await h.post(`/properties/${p1()}/members/${m.id}/status`, tok(), {
        status: 'suspended',
        version: active.version,
      }),
      200,
    );
    expect(suspended.status).toBe('suspended');
    const illegal = await expectStatus(
      await h.post(`/properties/${p1()}/members/${m.id}/status`, tok(), {
        status: 'invited',
        version: suspended.version,
      }),
      409,
    );
    expect(illegal.error.code).toBe('INVALID_STATE');
  });

  it('BR-ACC-04: archiving keeps the record readable; there is no delete route', async () => {
    const m = await member(p1(), tok());
    const archived = await expectStatus(
      await h.post(`/properties/${p1()}/members/${m.id}/status`, tok(), { status: 'archived', version: m.version }),
      200,
    );
    expect(archived.status).toBe('archived');
    await expectStatus(await h.get(`/properties/${p1()}/members/${m.id}`, tok()), 200);
    const edit = await expectStatus(
      await h.patch(`/properties/${p1()}/members/${m.id}`, tok(), { name: 'Too Late', version: archived.version }),
      409,
    );
    expect(edit.error.code).toBe('INVALID_STATE');
    const del = await h.req('delete', `/properties/${p1()}/members/${m.id}`, { token: tok() });
    expect(del.status).toBe(404);
  });

  it('member writes are audited with personal data in the PII side-car (ADR-0014)', async () => {
    const m = await member(p1(), tok(), { name: 'Audited Person' });
    const rows = await auditRows(h, `action = 'residency.member.created' AND entity_id = $1`, [m.id]);
    expect(rows).toHaveLength(1);
    // M5 (ADR-0014 addendum A): an unlinked member is keyed to the person subject, not the member id.
    expect(rows[0]?.pii_subject_id).toBeTruthy();
    expect(rows[0]?.pii_subject_id).not.toBe(m.id);
    expect(JSON.stringify(rows[0]?.after)).not.toContain('Audited Person');
  });
});

describe('MEM-02 / MEM-03 / MEM-06 occupancy and primary contact', () => {
  it('MEM-02: a member links to a unit as owner, the list shows it, and a family member is never primary (400)', async () => {
    const unit = await flat(p1(), tok(), 'OCC-101');
    const owner = await member(p1(), tok());
    const link = await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: owner.id,
        type: 'owner',
        startDate: '2026-01-01',
        isPrimary: true,
      }),
      201,
    );
    expect(link).toMatchObject({ unitId: unit, memberId: owner.id, isPrimary: true, endDate: null });
    const list = await expectStatus(await h.get(`/properties/${p1()}/units/${unit}/occupancies`, tok()), 200);
    expect(list.items).toHaveLength(1);
    const family = await member(p1(), tok());
    const bad = await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: family.id,
        type: 'family',
        startDate: '2026-01-01',
        isPrimary: true,
      }),
      400,
    );
    expect(bad.error.code).toBe('VALIDATION_FAILED');
  });

  it('MEM-03: a second primary for the same period on a unit is refused with 409 INVALID_STATE', async () => {
    const unit = await flat(p1(), tok(), 'OCC-102');
    const a = await member(p1(), tok());
    const b = await member(p1(), tok());
    await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: a.id,
        type: 'owner',
        startDate: '2026-01-01',
        isPrimary: true,
      }),
      201,
    );
    const clash = await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: b.id,
        type: 'tenant_occupant',
        startDate: '2026-02-01',
        isPrimary: true,
      }),
      409,
    );
    expect(clash.error.code).toBe('INVALID_STATE');
  });

  it('MEM-06: move-out ends the occupancy on a date; ending it again is 409; dues history stays on the unit', async () => {
    const unit = await flat(p1(), tok(), 'OCC-103');
    const m = await member(p1(), tok());
    const occ = await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: m.id,
        type: 'tenant_occupant',
        startDate: '2026-01-01',
        isPrimary: false,
      }),
      201,
    );
    const ended = await expectStatus(
      await h.post(`/properties/${p1()}/occupancies/${occ.id}/end`, tok(), {
        endDate: '2026-06-30',
        version: occ.version,
      }),
      200,
    );
    expect(ended).toMatchObject({ endDate: '2026-06-30', isPrimary: false, version: occ.version + 1 });
    const again = await expectStatus(
      await h.post(`/properties/${p1()}/occupancies/${occ.id}/end`, tok(), {
        endDate: '2026-07-01',
        version: ended.version,
      }),
      409,
    );
    expect(again.error.code).toBe('INVALID_STATE');
    const history = await expectStatus(await h.get(`/properties/${p1()}/units/${unit}/occupancies`, tok()), 200);
    expect(history.items.map((o: { id: string }) => o.id)).toContain(occ.id);
  });

  it('MEM-03: changing the primary contact closes the old primary and keeps history; the change is audited', async () => {
    const unit = await flat(p1(), tok(), 'OCC-104');
    const old = await member(p1(), tok());
    const next = await member(p1(), tok());
    await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: old.id,
        type: 'owner',
        startDate: '2026-01-01',
        isPrimary: true,
      }),
      201,
    );
    const changed = await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/primary-contact`, tok(), {
        memberId: next.id,
        effectiveDate: '2026-04-01',
        occupancyType: 'owner',
      }),
      200,
    );
    const primaries = (changed.items as Array<{ memberId: string; isPrimary: boolean; endDate: string | null }>).filter(
      (o) => o.isPrimary && o.endDate === null,
    );
    expect(primaries.map((o) => o.memberId)).toEqual([next.id]);
    const all = await expectStatus(await h.get(`/properties/${p1()}/units/${unit}/occupancies`, tok()), 200);
    const oldRow = (all.items as Array<{ memberId: string; endDate: string | null; isPrimary: boolean }>).find(
      (o) => o.memberId === old.id,
    );
    expect(oldRow).toMatchObject({ endDate: '2026-04-01', isPrimary: true }); // closed period = history of who was primary
    const audit = await auditRows(h, `action = 'residency.primary-contact.changed' AND entity_id = $1`, [unit]);
    expect(audit.length).toBeGreaterThan(0);
  });

  it('@concurrency MEM-03 concurrency: two simultaneous primary changes on one unit leave exactly one primary', async () => {
    const unit = await flat(p1(), tok(), 'OCC-105');
    const a = await member(p1(), tok());
    const b = await member(p1(), tok());
    const body = (id: string) => ({ memberId: id, effectiveDate: '2026-05-01', occupancyType: 'owner' });
    const results = await Promise.all([
      h.post(`/properties/${p1()}/units/${unit}/primary-contact`, tok(), body(a.id)),
      h.post(`/properties/${p1()}/units/${unit}/primary-contact`, tok(), body(b.id)),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    const rows = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.occupancy WHERE unit_id = $1 AND is_primary AND end_date IS NULL`,
      [unit],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('PRP-07: the unit detail lists its occupants and the list filters by occupant name', async () => {
    const unit = await flat(p1(), tok(), 'OCC-106');
    const named = await member(p1(), tok(), { name: 'Distinctive Occupant Name' });
    await expectStatus(
      await h.post(`/properties/${p1()}/units/${unit}/occupancies`, tok(), {
        memberId: named.id,
        type: 'owner',
        startDate: '2026-01-01',
        isPrimary: true,
      }),
      201,
    );
    const detail = await expectStatus(await h.get(`/properties/${p1()}/units/${unit}`, tok()), 200);
    expect(detail.occupants).toEqual([
      expect.objectContaining({ memberId: named.id, memberName: 'Distinctive Occupant Name', isPrimary: true }),
    ]);
    const list = await expectStatus(
      await h.get(`/properties/${p1()}/units`, tok(), { occupantName: 'distinctive occupant' }),
      200,
    );
    expect(list.items.map((u: { id: string }) => u.id)).toEqual([unit]);
  });

  it('a unit of another property is a 404 on the occupancy routes', async () => {
    const unit = await flat(p1(), tok(), 'OCC-107');
    const m = await member(p2(), tok());
    const res = await expectStatus(
      await h.post(`/properties/${p2()}/units/${unit}/occupancies`, tok(), {
        memberId: m.id,
        type: 'owner',
        startDate: '2026-01-01',
        isPrimary: true,
      }),
      404,
    );
    expect(res.error.code).toBe('NOT_FOUND');
  });
});

describe('MEM-05 members CSV import', () => {
  const csv = (rows: string[]) =>
    [
      'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
      ...rows,
    ].join('\r\n') + '\r\n';
  const csvPost = (path: string, token: string, text: string) =>
    h.req('post', path, { token, headers: { 'content-type': 'text/csv' } }).send(text);

  it('MEM-05: an empty body is a 400 (CSV required)', async () => {
    const res = await expectStatus(
      await h.req('post', `/properties/${p2()}/members/import`, { token: tok(), body: {} }),
      400,
    );
    expect(res.error.code).toBe('VALIDATION_FAILED');
  });

  it('MEM-05: a dry run reports row errors with line numbers and writes nothing', async () => {
    const before = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.member WHERE property_id = $1`,
      [p2()],
    );
    const res = await expectStatus(
      await csvPost(
        `/properties/${p2()}/members/import?dryRun=true`,
        tok(),
        csv([`Ok One,${newMobile()},,en,IMP-1,,,,,`, `Bad,,,en,IMP-2,,,,,`]),
      ),
      200,
    );
    expect(res).toMatchObject({ dryRun: true, total: 2, valid: 1, created: 0 });
    expect(res.errors).toEqual([expect.objectContaining({ line: 3, field: 'mobile' })]);
    const after = await h.db.superPool.query(`SELECT count(*)::int AS n FROM residency.member WHERE property_id = $1`, [
      p2(),
    ]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('MEM-05: duplicates inside the file are reported; the first occurrence loads', async () => {
    const mobile = newMobile();
    const res = await expectStatus(
      await csvPost(
        `/properties/${p2()}/members/import`,
        tok(),
        csv([`First,${mobile},,en,IMP-10,,,,,`, `Second,${mobile},,en,IMP-11,,,,,`]),
      ),
      200,
    );
    expect(res).toMatchObject({ created: 1, errors: [expect.objectContaining({ line: 3, field: 'mobile' })] });
  });

  it('ORG-06: a file that would exceed the plan limit is refused as a whole (422 PLAN_LIMIT_REACHED)', async () => {
    await h.db.superPool.query(
      `INSERT INTO tenancy.plan (id, code, name, limits, enabled_channels)
       VALUES ($1, 'TEST_TINY', 'Tiny test plan', $2::jsonb, '{in_app}')`,
      [
        h.ids.next(),
        JSON.stringify({ properties: 10, units: null, members: 2, staffUsers: 10, monthlyNotifications: 100 }),
      ],
    );
    const tiny = await provisionTenant(h, w.platformToken, { name: 'Tiny Estates', plan: 'TEST_TINY' });
    const pid = await createProperty(h, tiny.admin.accessToken, 'Tiny Club', 'CLUBHOUSE_GYM');
    await expectStatus(
      await h.post(`/properties/${pid}/members`, tiny.admin.accessToken, { name: 'One', mobile: newMobile() }),
      201,
    );
    const res = await expectStatus(
      await csvPost(
        `/properties/${pid}/members/import`,
        tiny.admin.accessToken,
        csv([`Two,${newMobile()},,en,T-2,,,,,`, `Three,${newMobile()},,en,T-3,,,,,`]),
      ),
      422,
    );
    expect(res.error.code).toBe('PLAN_LIMIT_REACHED');
    const count = await h.db.superPool.query(`SELECT count(*)::int AS n FROM residency.member WHERE property_id = $1`, [
      pid,
    ]);
    expect(count.rows[0].n).toBe(1);
    // The limit counts tenant-wide: one more member fills the plan (2 of 2); the next one is refused.
    await expectStatus(
      await h.post(`/properties/${pid}/members`, tiny.admin.accessToken, { name: 'Two', mobile: newMobile() }),
      201,
    );
    const over = await expectStatus(
      await h.post(`/properties/${pid}/members`, tiny.admin.accessToken, { name: 'Three', mobile: newMobile() }),
      422,
    );
    expect(over.error.code).toBe('PLAN_LIMIT_REACHED');
  });
});

describe('BR-ACC-02 / MEM-08 consumer self-service', () => {
  it('BR-ACC-02: a consumer with no occupancy sees no units', async () => {
    const res = await expectStatus(await h.get('/me/units', w.alpha.consumer.accessToken), 200);
    expect(res.items).toEqual([]);
  });

  it('MEM-08: a user without a member profile gets 404 on /me/profile', async () => {
    const res = await h.get('/me/profile', w.alpha.consumer.accessToken);
    expect(res.status).toBe(404);
  });

  it('MEM-08: an invited resident edits their own profile; a stale version is 409 VERSION_CONFLICT', async () => {
    const mobile = newMobile();
    const csv =
      [
        'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
        `Profile Person,${mobile},,en,,,,,,`,
      ].join('\r\n') + '\r\n';
    await expectStatus(
      await h
        .req('post', `/properties/${p1()}/members/import?invite=true`, {
          token: tok(),
          headers: { 'content-type': 'text/csv' },
        })
        .send(csv),
      200,
    );
    // M6: the import requests the invitation; the worker sends it from the outbox.
    await drainMemberInvitations(h);
    const accepted = await acceptInviteRaw(h, mobile, { displayName: 'Profile Person' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const token = await switchTo(h, accepted.body.accessToken as string, {
      tenantId: w.alpha.tenantId,
      propertyId: p1(),
    });
    const profile = await expectStatus(await h.get('/me/profile', token), 200);
    expect(profile).toMatchObject({ name: 'Profile Person', status: 'active', mobile });
    const edited = await expectStatus(
      await h.patch('/me/profile', token, {
        preferredLanguage: 'hi-IN',
        notificationPrefs: { email: false, sms: true, push: true },
        version: profile.version,
      }),
      200,
    );
    expect(edited).toMatchObject({
      preferredLanguage: 'hi-IN',
      notificationPrefs: { email: false, sms: true, push: true },
    });
    const stale = await expectStatus(
      await h.patch('/me/profile', token, { name: 'Stale', version: profile.version }),
      409,
    );
    expect(stale.error.code).toBe('VERSION_CONFLICT');
  });
});
