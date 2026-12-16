import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { acceptInviteRaw, buildWorld, createProperty, lastCode, login, switchTo, type World } from './support/world';
import { drainMemberInvitations } from './support/consumers';

/**
 * E2E-01 (I2 residency), in full: a tenant admin creates a Residential property, imports 200 units and
 * 250 members by CSV with 3 deliberate errors (exactly 3 reported, the rest load and are invited), an
 * invited resident accepts the invitation by OTP and sees their flat under /me/units, then signs in by OTP.
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const pad = (n: number, width: number) => String(n).padStart(width, '0');
const csvPost = (path: string, token: string, csv: string) =>
  h.req('post', path, { token, headers: { 'content-type': 'text/csv' } }).send(csv);

/** Owners of flats A-001..A-200 (rows 1..200) and 50 family members (rows 201..250) on A-001..A-050. */
const OWNERS = 200;
const FAMILY = 50;
const DEFECTS = { duplicateMobileRow: 50, unknownUnitRow: 120, badEmailRow: 230 } as const;

function unitsCsv(): string {
  const rows = ['code,unitType,structurePath,area,areaUom,bedrooms,status'];
  for (let i = 1; i <= OWNERS; i++) rows.push(`A-${pad(i, 3)},Flat,Tower A,,,,occupied`);
  return rows.join('\r\n') + '\r\n';
}

const ownerMobile = (i: number) => `+919800${pad(i, 6)}`;
const familyMobile = (i: number) => `+919700${pad(i, 6)}`;

function membersCsv(): string {
  const rows = ['name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary'];
  for (let i = 1; i <= OWNERS; i++) {
    const mobile = i === DEFECTS.duplicateMobileRow ? ownerMobile(1) : ownerMobile(i);
    const unit = i === DEFECTS.unknownUnitRow ? 'Z-999' : `A-${pad(i, 3)}`;
    rows.push(`Owner ${i},${mobile},owner${i}@example.test,en,,${unit},owner,2026-01-01,,yes`);
  }
  for (let j = 1; j <= FAMILY; j++) {
    const row = OWNERS + j;
    const email = row === DEFECTS.badEmailRow ? 'not-an-email' : `family${j}@example.test`;
    rows.push(`Family ${j},${familyMobile(j)},${email},en,,A-${pad(j, 3)},family,2026-01-01,,no`);
  }
  return rows.join('\r\n') + '\r\n';
}

describe('E2E-01 residency journey (tenant admin → CSV → invitation → OTP → /me/units)', () => {
  let propertyId: string;
  let flatTypeId: string;
  let adminToken: string;

  it('a tenant admin creates a Residential property, a tower and a flat type', async () => {
    adminToken = w.alpha.admin.accessToken;
    propertyId = await createProperty(h, adminToken, 'E2E Residency Heights');
    await h.put(`/properties/${propertyId}/structure-levels`, adminToken, { levels: [{ level: 1, name: 'Tower' }] });
    const tower = await h.post(`/properties/${propertyId}/structure-nodes`, adminToken, { name: 'Tower A' });
    expect(tower.status, JSON.stringify(tower.body)).toBe(201);
    const type = await h.post(`/properties/${propertyId}/unit-types`, adminToken, { name: 'Flat', kind: 'flat' });
    expect(type.status, JSON.stringify(type.body)).toBe(201);
    flatTypeId = type.body.id as string;
    expect(flatTypeId).toBeTruthy();
  });

  it('imports 200 units from CSV', async () => {
    const res = await csvPost(`/properties/${propertyId}/units/import`, adminToken, unitsCsv());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ dryRun: false, total: OWNERS, created: OWNERS, errors: [] });
  });

  it('dry run of 250 member rows reports exactly the 3 deliberate errors and writes nothing', async () => {
    const res = await csvPost(`/properties/${propertyId}/members/import?dryRun=true`, adminToken, membersCsv());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.total).toBe(OWNERS + FAMILY);
    expect(res.body.created).toBe(0);
    expect(res.body.errors).toHaveLength(3);
    expect(res.body.valid).toBe(OWNERS + FAMILY - 3);
    // Line 1 is the header; data row n (0-based index n) sits on physical line n + 2 for owners, same for family.
    expect(res.body.errors.map((e: { line: number }) => e.line).sort((a: number, b: number) => a - b)).toEqual([
      DEFECTS.duplicateMobileRow + 1,
      DEFECTS.unknownUnitRow + 1,
      DEFECTS.badEmailRow + 1,
    ]);
    const count = await h.db.superPool.query(`SELECT count(*)::int AS n FROM residency.member WHERE property_id = $1`, [
      propertyId,
    ]);
    expect(count.rows[0].n).toBe(0);
  });

  it('M6 / MEM-05: loads the valid rows and requests an invitation for each created resident; the worker sends them and links the members', async () => {
    const sentBefore = h.invites.sent.length;
    const res = await csvPost(`/properties/${propertyId}/members/import?invite=true`, adminToken, membersCsv());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ dryRun: false, total: 250, created: 247, invitesQueued: 247 });
    expect(res.body.errors).toHaveLength(3);
    // The import commits the requests only: identity sends them from the outbox (M6).
    expect(h.invites.sent.length).toBe(sentBefore);
    expect(await drainMemberInvitations(h)).toBe(247);
    expect(h.invites.sent.length).toBe(sentBefore + 247);
    const count = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.member WHERE property_id = $1 AND invitation_id IS NOT NULL`,
      [propertyId],
    );
    expect(count.rows[0].n).toBe(247);
  });

  it('M6 / E2E-01: an invited resident, invited through the outbox, accepts by OTP and sees their flat under /me/units', async () => {
    const mobile = ownerMobile(10);
    // A15 (R38, OQ-398): the owner has an email, so R34 invites on the email; R36 attaches the mobile for the later sign-in.
    const accepted = await acceptInviteRaw(h, 'owner10@example.test', { displayName: 'Owner 10' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    let token = accepted.body.accessToken as string;
    const ctx = await h.get('/me/contexts', token);
    expect(ctx.status).toBe(200);
    token = await switchTo(h, token, { tenantId: w.alpha.tenantId, propertyId });
    const units = await h.get('/me/units', token);
    expect(units.status, JSON.stringify(units.body)).toBe(200);
    expect(units.body.items).toEqual([
      expect.objectContaining({ propertyId, unitCode: 'A-010', type: 'owner', isPrimary: true }),
    ]);
    const profile = await h.get('/me/profile', token);
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    expect(profile.body).toMatchObject({ name: 'Owner 10', status: 'active', mobile });
  });

  it('the same resident signs in by OTP and still sees the flat', async () => {
    const mobile = ownerMobile(10);
    const req = await h.post('/auth/otp/request', null, { mobile });
    expect(req.status).toBe(200);
    const verified = await h.post('/auth/otp/verify', null, {
      challengeId: req.body.challengeId,
      mobile,
      code: lastCode(h, mobile, 'login'),
      device: { platform: 'script', name: 'vitest' },
    });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    const token = await switchTo(h, verified.body.accessToken as string, { tenantId: w.alpha.tenantId, propertyId });
    const units = await h.get('/me/units', token);
    expect(units.status).toBe(200);
    expect(units.body.items.map((i: { unitCode: string }) => i.unitCode)).toEqual(['A-010']);
  });

  it('BR-ACC-02: a consumer without an occupancy sees no units', async () => {
    const other = await login(h, w.alpha.consumer.email);
    const token = await switchTo(h, other.accessToken, { tenantId: w.alpha.tenantId, propertyId: w.alpha.p1 });
    const units = await h.get('/me/units', token);
    expect(units.status).toBe(200);
    expect(units.body.items).toEqual([]);
  });

  it('the imported residents are listed for staff with the property total', async () => {
    const page = await h.get(`/properties/${propertyId}/members`, adminToken, { limit: 200 });
    expect(page.status).toBe(200);
    expect(page.body.items.length).toBe(200);
    expect(page.body.pageInfo.hasNextPage).toBe(true);
    const second = await h.get(`/properties/${propertyId}/members`, adminToken, {
      limit: 200,
      cursor: page.body.pageInfo.nextCursor,
    });
    expect(second.body.items.length).toBe(OWNERS + FAMILY - 3 - 200);
    const search = await h.get(`/properties/${propertyId}/members`, adminToken, { q: 'Owner 10' });
    expect(search.body.items.map((m: { name: string }) => m.name)).toContain('Owner 10');
  });
});
