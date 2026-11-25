import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { csvPost, expectStatus, type Body } from './support/registry';
import { drainJoinApprovals } from './support/consumers';
import {
  auditRows,
  buildWorld,
  createProperty,
  createStaff,
  login,
  switchTo,
  type Persona,
  type World,
} from './support/world';

/**
 * I2 residency rules through the API: concurrency, history, the member state machine, consumer scope and the
 * never-delete rule (MEM-02..06, MEM-09, BR-ACC-02, BR-ACC-04), plus the member import against existing data.
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

const tok = () => w.alpha.admin.accessToken;
let counter = 0;
const newMobile = () => `+919744${String(++counter + 100000).padStart(6, '0')}`;
let propertyCount = 0;

async function residential(name: string): Promise<string> {
  const pid = await createProperty(h, tok(), `${name} ${++propertyCount}`);
  await expectStatus(await h.post(`/properties/${pid}/unit-types`, tok(), { name: 'Flat', kind: 'flat' }), 201);
  return pid;
}
async function flat(pid: string, code: string): Promise<string> {
  const types = await h.get(`/properties/${pid}/unit-types`, tok());
  const typeId = (types.body.items as Array<{ id: string; kind: string }>).find((t) => t.kind === 'flat')!.id;
  return (
    await expectStatus(
      await h.post(`/properties/${pid}/units`, tok(), { code, unitTypeId: typeId, structureNodeId: null }),
      201,
    )
  ).id as string;
}
const member = async (pid: string, body: object = {}): Promise<Body> =>
  expectStatus(
    await h.post(`/properties/${pid}/members`, tok(), { name: `Resident ${counter}`, mobile: newMobile(), ...body }),
    201,
  );
const occupy = async (pid: string, unitId: string, memberId: string, body: object): Promise<Body> =>
  expectStatus(
    await h.post(`/properties/${pid}/units/${unitId}/occupancies`, tok(), {
      memberId,
      type: 'owner',
      startDate: '2026-01-01',
      ...body,
    }),
    201,
  );
const occupancies = async (pid: string, unitId: string) =>
  (await expectStatus(await h.get(`/properties/${pid}/units/${unitId}/occupancies`, tok()), 200)).items as Array<{
    id: string;
    memberId: string;
    type: string;
    startDate: string;
    endDate: string | null;
    isPrimary: boolean;
    version: number;
  }>;
/** Number of primary occupancies of a unit covering a date (half-open periods). */
const primariesOn = async (unitId: string, date: string) =>
  (
    await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.occupancy
        WHERE unit_id = $1 AND is_primary AND start_date <= $2::date AND (end_date IS NULL OR $2::date < end_date)`,
      [unitId, date],
    )
  ).rows[0].n as number;
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

describe('@concurrency MEM-03 exactly one primary billing contact per unit at any time (concurrency, API level)', () => {
  it('MEM-03: Given a current primary, When five members become primary at the same moment on the same date, Then exactly one change wins and no date has two primaries or none', async () => {
    const pid = await residential('Race');
    const unit = await flat(pid, 'RC-1');
    const old = await member(pid);
    await occupy(pid, unit, old.id, { isPrimary: true });
    const rivals = await Promise.all(Array.from({ length: 5 }, () => member(pid)));
    const results = await Promise.all(
      rivals.map((m) =>
        h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
          memberId: m.id,
          effectiveDate: '2026-05-01',
          occupancyType: 'owner',
        }),
      ),
    );
    const statuses = results.map((r) => r.status);
    expect(
      statuses.filter((s) => s === 200),
      JSON.stringify(results.map((r) => r.body.error)),
    ).toHaveLength(1);
    for (const r of results.filter((x) => x.status !== 200)) expect([400, 409]).toContain(r.status);
    const winner = rivals[statuses.indexOf(200)]!;
    for (const date of ['2026-01-01', '2026-04-30', '2026-05-01', '2026-12-31', '2030-01-01'])
      expect(await primariesOn(unit, date), date).toBe(1);
    const rows = await occupancies(pid, unit);
    const open = rows.filter((o) => o.isPrimary && o.endDate === null);
    expect(open.map((o) => o.memberId)).toEqual([winner.id]);
    expect(rows.find((o) => o.memberId === old.id)).toMatchObject({ endDate: '2026-05-01' });
    expect(await auditRows(h, `action = 'residency.primary-contact.changed' AND entity_id = $1`, [unit])).toHaveLength(
      1,
    );
  });

  it('MEM-03: Given a primary, When two changes with different effective dates run together, Then the timeline stays gap-free and overlap-free', async () => {
    const pid = await residential('Race2');
    const unit = await flat(pid, 'RC-2');
    const first = await member(pid);
    await occupy(pid, unit, first.id, { isPrimary: true });
    const [a, b] = await Promise.all([member(pid), member(pid)]);
    const results = await Promise.all([
      h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
        memberId: a.id,
        effectiveDate: '2026-03-01',
      }),
      h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
        memberId: b.id,
        effectiveDate: '2026-06-01',
      }),
    ]);
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    for (const r of results) expect([200, 400, 409]).toContain(r.status);
    for (let m = 1; m <= 12; m++)
      expect(await primariesOn(unit, `2026-${String(m).padStart(2, '0')}-15`), `month ${m}`).toBe(1);
    expect(await primariesOn(unit, '2026-01-01')).toBe(1);
    // The exclusion constraint is the backstop: no pair of primaries of this unit overlaps.
    const overlap = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM residency.occupancy x JOIN residency.occupancy y
         ON x.unit_id = y.unit_id AND x.id < y.id AND x.is_primary AND y.is_primary
        AND daterange(x.start_date, x.end_date, '[)') && daterange(y.start_date, y.end_date, '[)')
       WHERE x.unit_id = $1`,
      [unit],
    );
    expect(overlap.rows[0].n).toBe(0);
  });

  it('MEM-03: Given two simultaneous first primaries on a unit with none, When added, Then exactly one is created (409 for the other)', async () => {
    const pid = await residential('Race3');
    const unit = await flat(pid, 'RC-3');
    const [a, b] = await Promise.all([member(pid), member(pid)]);
    const add = (m: Body) =>
      h.post(`/properties/${pid}/units/${unit}/occupancies`, tok(), {
        memberId: m.id,
        type: 'owner',
        startDate: '2026-01-01',
        isPrimary: true,
      });
    const res = await Promise.all([add(a), add(b)]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await primariesOn(unit, '2026-06-01')).toBe(1);
  });
});

describe('MEM-06 move-out keeps history: who was primary when', () => {
  it('MEM-06: Given a primary who moves out and a successor, When read as of dates before and after, Then each date names its own primary and nothing is deleted', async () => {
    const pid = await residential('History');
    const unit = await flat(pid, 'HS-1');
    const first = await member(pid, { name: 'First Owner' });
    const second = await member(pid, { name: 'Second Owner' });
    const occ = await occupy(pid, unit, first.id, { isPrimary: true, startDate: '2026-01-01' });
    const ended = await expectStatus(
      await h.post(`/properties/${pid}/occupancies/${occ.id}/end`, tok(), {
        endDate: '2026-06-30',
        version: occ.version,
      }),
      200,
    );
    expect(ended.endDate).toBe('2026-06-30');
    await expectStatus(
      await h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
        memberId: second.id,
        effectiveDate: '2026-06-30',
        occupancyType: 'tenant_occupant',
      }),
      200,
    );
    const q = h.built.services.residencyQueries;
    const primaryAt = async (day: string) =>
      (await q.getPrimaryOccupants(w.alpha.tenantId, pid, [unit], new Date(`${day}T12:00:00Z`))).map((p) => p.memberId);
    expect(await primaryAt('2026-03-01')).toEqual([first.id]); // before the move-out: the first owner
    expect(await primaryAt('2026-06-29')).toEqual([first.id]);
    expect(await primaryAt('2026-06-30')).toEqual([second.id]); // the move-out date is the first day of the successor
    expect(await primaryAt('2026-12-01')).toEqual([second.id]);
    expect(await primaryAt('2025-12-31')).toEqual([]); // before anyone lived there
    // The ended occupancy is still listed on the unit, with its dates, and the member is untouched.
    const rows = await occupancies(pid, unit);
    expect(rows.find((o) => o.id === occ.id)).toMatchObject({
      memberId: first.id,
      startDate: '2026-01-01',
      endDate: '2026-06-30',
    });
    const detail = await expectStatus(await h.get(`/properties/${pid}/units/${unit}`, tok()), 200);
    expect(detail.occupants.map((o: { memberName: string }) => o.memberName).sort()).toEqual([
      'First Owner',
      'Second Owner',
    ]);
    expect((await expectStatus(await h.get(`/properties/${pid}/members/${first.id}`, tok()), 200)).status).toBe(
      'invited',
    );
    const facts = await q.occupantsOfUnit(w.alpha.tenantId, pid, unit);
    expect(facts).toHaveLength(2);
    // Dues stay on the unit: the unit itself is unchanged by the move-out.
    expect((await expectStatus(await h.get(`/properties/${pid}/units/${unit}`, tok()), 200)).code).toBe('HS-1');
  });

  it('MEM-06: Given a primary replaced by a change of contact, When read as of the old period, Then the replaced primary is still reported for it', async () => {
    const pid = await residential('History2');
    const unit = await flat(pid, 'HS-2');
    const old = await member(pid);
    const next = await member(pid);
    await occupy(pid, unit, old.id, { isPrimary: true, startDate: '2026-01-01' });
    await expectStatus(
      await h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
        memberId: next.id,
        effectiveDate: '2026-04-01',
      }),
      200,
    );
    const q = h.built.services.residencyQueries;
    const at = async (d: string) =>
      (await q.getPrimaryOccupants(w.alpha.tenantId, pid, [unit], new Date(`${d}T00:00:00Z`))).map((p) => p.memberId);
    expect(await at('2026-02-01')).toEqual([old.id]);
    expect(await at('2026-04-01')).toEqual([next.id]);
    // Promoting a co-resident from a past date splits the row so the earlier part is not primary.
    const co = await member(pid);
    const coOcc = await occupy(pid, unit, co.id, {
      type: 'tenant_occupant',
      isPrimary: false,
      startDate: '2026-02-01',
    });
    await expectStatus(
      await h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
        memberId: co.id,
        occupancyId: coOcc.id,
        effectiveDate: '2026-08-01',
      }),
      200,
    );
    expect(await at('2026-07-31')).toEqual([next.id]);
    expect(await at('2026-08-01')).toEqual([co.id]);
    for (const d of ['2026-02-01', '2026-07-31', '2026-08-01', '2027-01-01'])
      expect(await primariesOn(unit, d), d).toBe(1);
  });
});

describe('MEM-09 member status machine: every legal and illegal transition through the API', () => {
  const STATES = ['invited', 'active', 'suspended', 'archived'] as const;
  type St = (typeof STATES)[number];
  const LEGAL: Record<St, readonly St[]> = {
    invited: ['active', 'archived'],
    active: ['suspended', 'archived'],
    suspended: ['active', 'archived'],
    archived: [],
  };
  let pid = '';
  beforeAll(async () => {
    pid = await residential('States');
  });

  async function memberIn(state: St): Promise<Body> {
    let m = await member(pid);
    const path: Record<St, St[]> = {
      invited: [],
      active: ['active'],
      suspended: ['active', 'suspended'],
      archived: ['archived'],
    };
    for (const step of path[state])
      m = await expectStatus(
        await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), { status: step, version: m.version }),
        200,
      );
    expect(m.status).toBe(state);
    return m;
  }

  for (const from of STATES) {
    for (const to of STATES) {
      const legal = LEGAL[from].includes(to);
      it(`MEM-09: ${from} → ${to} is ${legal ? 'legal (200)' : 'illegal (409 INVALID_STATE, nothing changes)'}`, async () => {
        const m = await memberIn(from);
        const before = (await auditRows(h, `action = 'residency.member.status-changed' AND entity_id = $1`, [m.id]))
          .length;
        const res = await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), {
          status: to,
          version: m.version,
        });
        const after = await expectStatus(await h.get(`/properties/${pid}/members/${m.id}`, tok()), 200);
        const rows = await auditRows(h, `action = 'residency.member.status-changed' AND entity_id = $1`, [m.id]);
        if (legal) {
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(after).toMatchObject({ status: to, version: m.version + 1 });
          expect(rows).toHaveLength(before + 1);
          expect(rows[rows.length - 1]).toMatchObject({ before: { status: from }, after: { status: to } });
        } else {
          expect(res.status, JSON.stringify(res.body)).toBe(409);
          expect(res.body.error.code).toBe('INVALID_STATE');
          expect(after).toMatchObject({ status: from, version: m.version });
          expect(rows).toHaveLength(before);
        }
      });
    }
  }

  it('MEM-09: Given an unknown status, a missing version or a stale version, When changing status, Then 400, 400 and 409 VERSION_CONFLICT', async () => {
    const m = await member(pid);
    expect(
      (await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), { status: 'deleted', version: 1 })).status,
    ).toBe(400);
    expect((await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), { status: 'active' })).status).toBe(400);
    await expectStatus(
      await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), { status: 'active', version: 1 }),
      200,
    );
    const stale = await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), { status: 'suspended', version: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('MEM-09: Given an archived member, When linked to a unit or made primary, Then it is refused', async () => {
    const unit = await flat(pid, 'ST-1');
    const m = await memberIn('archived');
    const link = await h.post(`/properties/${pid}/units/${unit}/occupancies`, tok(), {
      memberId: m.id,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: false,
    });
    expect(link.status).toBe(400);
    const primary = await h.post(`/properties/${pid}/units/${unit}/primary-contact`, tok(), {
      memberId: m.id,
      effectiveDate: '2026-01-01',
    });
    expect(primary.status).toBe(400);
  });
});

describe('MEM-02 occupancy types and dates', () => {
  it('MEM-02: Given each occupancy type and an optional end date, When created, Then they are stored; bad dates and ranges are 400', async () => {
    const pid = await residential('Occ');
    const unit = await flat(pid, 'OC-1');
    for (const type of ['owner', 'tenant_occupant', 'lessee', 'family']) {
      const o = await occupy(pid, unit, (await member(pid)).id, {
        type,
        isPrimary: false,
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });
      expect(o).toMatchObject({ type, startDate: '2026-01-01', endDate: '2026-12-31', isPrimary: false });
    }
    const m = await member(pid);
    const bad = (body: object) =>
      h.post(`/properties/${pid}/units/${unit}/occupancies`, tok(), {
        memberId: m.id,
        type: 'owner',
        isPrimary: false,
        ...body,
      });
    expect((await bad({ startDate: '2026-02-30' })).status).toBe(400);
    expect((await bad({ startDate: '01/02/2026' })).status).toBe(400);
    expect((await bad({ startDate: '2026-05-01', endDate: '2026-05-01' })).status).toBe(400);
    expect((await bad({ startDate: '2026-05-01', endDate: '2026-04-01' })).status).toBe(400);
    expect((await bad({ startDate: '2026-05-01', type: 'guest' })).status).toBe(400);
    // A move-out must be after the start date and a real date.
    const o = await occupy(pid, unit, m.id, { isPrimary: false, startDate: '2026-05-01' });
    expect(
      (await h.post(`/properties/${pid}/occupancies/${o.id}/end`, tok(), { endDate: '2026-05-01', version: o.version }))
        .status,
    ).toBe(400);
    expect(
      (await h.post(`/properties/${pid}/occupancies/${o.id}/end`, tok(), { endDate: 'tomorrow', version: o.version }))
        .status,
    ).toBe(400);
    expect(
      (await h.post(`/properties/${pid}/occupancies/${o.id}/end`, tok(), { endDate: '2026-06-01', version: 99 }))
        .status,
    ).toBe(409);
    // A member of another property cannot be linked.
    const other = await residential('OccOther');
    const foreign = await member(other);
    expect((await bad({ startDate: '2026-05-01', memberId: foreign.id })).status).toBe(400);
  });
});

describe('BR-ACC-02 a consumer sees a unit only while holding an active occupancy on it', () => {
  let counterId = 0;
  async function resident(pid: string, unitCode: string, startDate: string) {
    const code = (await expectStatus(await h.post(`/properties/${pid}/join-code`, tok(), {}), 200)).code as string;
    const persona: Persona = await createStaff(
      h,
      w.beta.admin.accessToken,
      'CONSUMER',
      [w.beta.p1],
      `acc02-${++counterId}`,
    );
    const req = await expectStatus(
      await h.post('/join-requests', persona.accessToken, { code, name: 'Resident', mobile: newMobile(), unitCode }),
      201,
    );
    const approved = await expectStatus(
      await h.post(`/properties/${pid}/join-requests/${req.id}/approve`, tok(), {
        version: 1,
        occupancyType: 'owner',
        startDate,
      }),
      200,
    );
    await drainJoinApprovals(h);
    return { persona, occupancyId: approved.occupancyId as string, memberId: approved.memberId as string, pid };
  }
  const myUnits = async (r: { persona: Persona; pid: string }) => {
    const signed = await login(h, r.persona.email);
    const token = await switchTo(h, signed.accessToken, { tenantId: w.alpha.tenantId, propertyId: r.pid });
    return (await expectStatus(await h.get('/me/units', token), 200)).items as Array<{ unitCode: string }>;
  };

  it('BR-ACC-02: Given a move-out dated tomorrow, When the clock passes it, Then the consumer sees the flat today and no longer the day after', async () => {
    const pid = await residential('Acc02');
    await flat(pid, 'AC-1');
    // The property-local day (Asia/Kolkata), as the server judges occupancy (BR-MNY-06); the UTC day differs from
    // 00:00 to 05:30 IST.
    const today = todayIst(h);
    const r = await resident(pid, 'AC-1', addDays(today, -30));
    expect((await myUnits(r)).map((u) => u.unitCode)).toEqual(['AC-1']);
    const tomorrow = addDays(today, 1);
    const occ = (await h.db.superPool.query(`SELECT version FROM residency.occupancy WHERE id = $1`, [r.occupancyId]))
      .rows[0];
    await expectStatus(
      await h.post(`/properties/${pid}/occupancies/${r.occupancyId}/end`, tok(), {
        endDate: tomorrow,
        version: occ.version,
      }),
      200,
    );
    expect(
      (await myUnits(r)).map((u) => u.unitCode),
      'still living there today',
    ).toEqual(['AC-1']);
    h.clock.advanceMs(26 * 3600 * 1000); // the move-out date has begun in the property's time zone
    try {
      expect(todayIst(h) >= tomorrow).toBe(true);
      expect(await myUnits(r), 'the day after move-out').toEqual([]);
    } finally {
      h.clock.reset();
    }
  });

  it('BR-ACC-02: Given a move-out dated in the past, When the consumer asks, Then the flat is gone at once; a second flat stays', async () => {
    const pid = await residential('Acc02b');
    await flat(pid, 'AB-1');
    const second = await flat(pid, 'AB-2');
    const today = h.clock.now().toISOString().slice(0, 10);
    const r = await resident(pid, 'AB-1', addDays(today, -60));
    await occupy(pid, second, r.memberId, {
      type: 'tenant_occupant',
      isPrimary: false,
      startDate: addDays(today, -60),
    });
    expect((await myUnits(r)).map((u) => u.unitCode).sort()).toEqual(['AB-1', 'AB-2']);
    const version = (
      await h.db.superPool.query(`SELECT version FROM residency.occupancy WHERE id = $1`, [r.occupancyId])
    ).rows[0].version;
    await expectStatus(
      await h.post(`/properties/${pid}/occupancies/${r.occupancyId}/end`, tok(), {
        endDate: addDays(today, -1),
        version,
      }),
      200,
    );
    expect((await myUnits(r)).map((u) => u.unitCode)).toEqual(['AB-2']);
  });

  it('BR-ACC-02: Given an occupancy that starts in the future, When the consumer asks today, Then the flat is not yet visible', async () => {
    const pid = await residential('Acc02c');
    await flat(pid, 'AF-1');
    const today = h.clock.now().toISOString().slice(0, 10);
    const r = await resident(pid, 'AF-1', addDays(today, 10));
    expect(await myUnits(r)).toEqual([]);
  });

  it('BR-ACC-02: Given an archived member, When the consumer asks, Then no unit is returned even with an open occupancy', async () => {
    const pid = await residential('Acc02d');
    await flat(pid, 'AD-1');
    const today = h.clock.now().toISOString().slice(0, 10);
    const r = await resident(pid, 'AD-1', addDays(today, -5));
    expect((await myUnits(r)).map((u) => u.unitCode)).toEqual(['AD-1']);
    const m = await expectStatus(await h.get(`/properties/${pid}/members/${r.memberId}`, tok()), 200);
    await expectStatus(
      await h.post(`/properties/${pid}/members/${r.memberId}/status`, tok(), {
        status: 'archived',
        version: m.version,
      }),
      200,
    );
    expect(await myUnits(r)).toEqual([]);
    const q = h.built.services.residencyQueries;
    expect(await q.activeUnitIdsForUser(w.alpha.tenantId, r.persona.userId, new Date(), [w.alpha.p1])).toEqual([]);
  });
});

describe('BR-ACC-04 members with history are archived, never deleted', () => {
  it('BR-ACC-04: Given a member with an ended occupancy, When a DELETE is attempted on the API or the database, Then nothing is deleted', async () => {
    const pid = await residential('NoDelete');
    const unit = await flat(pid, 'ND-1');
    const m = await member(pid);
    const occ = await occupy(pid, unit, m.id, { isPrimary: true, startDate: '2026-01-01' });
    await expectStatus(
      await h.post(`/properties/${pid}/occupancies/${occ.id}/end`, tok(), {
        endDate: '2026-02-01',
        version: occ.version,
      }),
      200,
    );
    for (const path of [
      `/properties/${pid}/members/${m.id}`,
      `/properties/${pid}/occupancies/${occ.id}`,
      `/properties/${pid}/units/${unit}/occupancies`,
    ]) {
      for (const token of [tok(), w.alpha.pm.accessToken]) {
        const res = await h.del(path, token);
        expect([404, 405], `${path} ${res.status}`).toContain(res.status);
      }
    }
    // The database refuses too: the runtime role has no DELETE grant on the residency tables ...
    for (const table of ['residency.member', 'residency.occupancy']) {
      await expect(
        withRequestTransaction(h.db.appPool, { tenantId: w.alpha.tenantId }, ({ client }) =>
          client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [w.alpha.tenantId]),
        ),
        table,
      ).rejects.toMatchObject({ code: '42501' });
    }
    // ... and even a privileged delete of a member with history is blocked by the foreign key.
    await expect(h.db.superPool.query(`DELETE FROM residency.member WHERE id = $1`, [m.id])).rejects.toMatchObject({
      code: '23503',
    });
    // Archiving is the way out: the member and its history stay readable.
    await expectStatus(
      await h.post(`/properties/${pid}/members/${m.id}/status`, tok(), { status: 'archived', version: m.version }),
      200,
    );
    expect((await expectStatus(await h.get(`/properties/${pid}/members/${m.id}`, tok()), 200)).status).toBe('archived');
    expect((await occupancies(pid, unit)).map((o) => o.id)).toEqual([occ.id]);
    const listed = await expectStatus(await h.get(`/properties/${pid}/members`, tok(), { status: 'archived' }), 200);
    expect(listed.items.map((x: { id: string }) => x.id)).toContain(m.id);
  });
});

describe('MEM-04 / MEM-05 member import against existing data and properties without units', () => {
  const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = (rows: string[]) => [HEADER, ...rows].join('\r\n') + '\r\n';

  it('MEM-05: Given members that already hold a mobile or email, When a file repeats them, Then each is reported on its line and the rest load', async () => {
    const pid = await residential('ImportDup');
    await flat(pid, 'MI-1');
    const held = await member(pid, { email: 'held@example.test' });
    const fresh = newMobile();
    const text = csv([
      `Dup Mobile,${held.mobile},,en,,,,,,`, // line 2
      `Dup Email,${newMobile()},HELD@example.test,en,,,,,,`, // line 3
      `Fresh,${fresh},fresh@example.test,en,,MI-1,owner,2026-01-01,,yes`, // line 4
      `Unknown Unit,${newMobile()},,en,,NOPE,owner,2026-01-01,,no`, // line 5
    ]);
    const dry = await expectStatus(await csvPost(h, `/properties/${pid}/members/import?dryRun=true`, tok(), text), 200);
    expect(dry).toMatchObject({ dryRun: true, total: 4, valid: 1, created: 0 });
    expect(dry.errors.map((e: { line: number }) => e.line)).toEqual([2, 3, 5]);
    const loaded = await expectStatus(await csvPost(h, `/properties/${pid}/members/import`, tok(), text), 200);
    expect(loaded.created).toBe(1);
    const list = await expectStatus(await h.get(`/properties/${pid}/members`, tok(), { q: fresh }), 200);
    expect(list.items).toHaveLength(1);
    // Loading it again: the member now exists, so the same row is a duplicate (idempotent, nothing doubles).
    const again = await expectStatus(await csvPost(h, `/properties/${pid}/members/import`, tok(), text), 200);
    expect(again.created).toBe(0);
    expect([...new Set(again.errors.map((e: { line: number }) => e.line))]).toEqual([2, 3, 4, 5]);
  });

  it('MEM-05 / MEM-03: Given a unit that already has a primary, When a file adds another overlapping primary, Then that row is rejected on field primary', async () => {
    const pid = await residential('ImportPrimary');
    const unit = await flat(pid, 'MP-1');
    const owner = await member(pid);
    await occupy(pid, unit, owner.id, { isPrimary: true, startDate: '2026-01-01' });
    const text = csv([
      `Rival,${newMobile()},,en,,MP-1,owner,2026-03-01,,yes`,
      `Co Resident,${newMobile()},,en,,MP-1,tenant_occupant,2026-03-01,,no`,
    ]);
    const res = await expectStatus(await csvPost(h, `/properties/${pid}/members/import`, tok(), text), 200);
    expect(res.created).toBe(1);
    expect(res.errors).toEqual([expect.objectContaining({ line: 2, field: 'primary' })]);
    expect(await primariesOn(unit, '2026-06-01')).toBe(1);
  });

  it('MEM-04: Given a property without units, When members are imported, Then a member number is required, kept and unique', async () => {
    const club = await createProperty(h, tok(), `Club ${++propertyCount}`, 'CLUBHOUSE_GYM');
    await expectStatus(
      await h.post(`/properties/${club}/members`, tok(), { name: 'Existing', mobile: newMobile(), memberNo: 'C-100' }),
      201,
    );
    const text = csv([
      `No Number,${newMobile()},,en,,,,,,`, // line 2: member number required
      `Taken,${newMobile()},,en,C-100,,,,,`, // line 3: already used in this property
      `Good,${newMobile()},,en,C-101,,,,,`, // line 4
      `Good Too,${newMobile()},,en,C-102,,,,,`, // line 5
      `Repeated,${newMobile()},,en,C-102,,,,,`, // line 6: repeated inside the file
    ]);
    const res = await expectStatus(await csvPost(h, `/properties/${club}/members/import`, tok(), text), 200);
    expect(res.created).toBe(2);
    expect(res.errors.map((e: { line: number }) => e.line)).toEqual([2, 3, 6]);
    const listed = await expectStatus(await h.get(`/properties/${club}/members`, tok(), { limit: 50 }), 200);
    expect(listed.items.map((x: { memberNo: string }) => x.memberNo).sort()).toEqual(['C-100', 'C-101', 'C-102']);
    // Members of a property without units are linked to the property only: occupancy routes find no unit.
    const unit = h.ids.next();
    expect((await h.get(`/properties/${club}/units/${unit}/occupancies`, tok())).status).toBeGreaterThanOrEqual(403);
  });
});

describe('MEM-01 / MEM-08 contact rules and notification preferences', () => {
  it('MEM-01: Given notification preferences and a language, When a member is created and edited, Then they are kept; a mobile that is not E.164 is a 400', async () => {
    const pid = await residential('Prefs');
    const m = await member(pid, {
      preferredLanguage: 'te',
      notificationPrefs: { email: false, sms: true, push: false },
    });
    expect(m).toMatchObject({ preferredLanguage: 'te', notificationPrefs: { email: false, sms: true, push: false } });
    const edited = await expectStatus(
      await h.patch(`/properties/${pid}/members/${m.id}`, tok(), {
        notificationPrefs: { email: true, sms: true, push: true },
        email: 'Prefs@Example.test',
        version: m.version,
      }),
      200,
    );
    expect(edited).toMatchObject({
      email: 'prefs@example.test',
      notificationPrefs: { email: true, sms: true, push: true },
      preferredLanguage: 'te',
    });
    expect((await h.post(`/properties/${pid}/members`, tok(), { name: 'Bad', mobile: '98765' })).status).toBe(400);
    const clear = await h.patch(`/properties/${pid}/members/${edited.id}`, tok(), {
      mobile: null,
      email: null,
      version: edited.version,
    });
    expect(clear.status, JSON.stringify(clear.body)).toBe(400);
  });
});
