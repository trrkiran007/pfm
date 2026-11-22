import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import {
  allItems,
  csvPost,
  expectStatus,
  generateSpaces,
  node,
  parkingFixture,
  setLevels,
  unitType,
  type Body,
  type ParkingFixture,
} from './support/registry';
import { auditRows, buildWorld, createProperty, type World } from './support/world';

/**
 * I2 parking rules through the API (PRK-01..08, PRK-10, BR-PRK-01..07, BR-PRK-09): the observable behaviour of the
 * draw, the allotment history and the import, which the domain and E2E-10 tests only prove in part.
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

const tok = () => w.alpha.admin.accessToken;
let n = 0;
const newProperty = (name: string) => createProperty(h, tok(), `${name} ${++n}`);

/** PATCH a space at its current version (read first: generation leaves new spaces at version 2). */
const patchSpace = async (pid: string, spaceId: string, body: object) => {
  const current = (await allItems(h, `/properties/${pid}/parking/spaces`, tok())).find((x) => x.unitId === spaceId);
  return expectStatus(
    await h.patch(`/properties/${pid}/parking/spaces/${spaceId}`, tok(), { ...body, version: current.version }),
    200,
  );
};
const entitle = (pid: string, rows: object[]) =>
  h.put(`/properties/${pid}/parking/entitlements`, tok(), { entitlements: rows }).then((r) => expectStatus(r, 200));
const preview = async (pid: string, body: object) =>
  expectStatus(await h.post(`/properties/${pid}/parking/draws`, tok(), body), 201);
const allot = (pid: string, spaceUnitId: string, unitId: string, reason?: string) =>
  h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId, unitId, ...(reason ? { reason } : {}) });
const codeOf = (map: Record<string, string>, id: string) => Object.entries(map).find(([, v]) => v === id)?.[0];

describe('BR-PRK-04 matching order is observable in a draw: accessible, EV, two-space (tandem first), others', () => {
  it('BR-PRK-04: Given one accessible+EV space, one EV space, a tandem pair and a plain space, When drawn with any seed, Then the order decides who gets what', async () => {
    const pid = await newProperty('Order');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'T', floors: 'B1..1', positions: 2, spaces: 5 }]);
    // Spaces on B1: 01 accessible+EV, 02 EV, 03+04 tandem pair, 05 plain. Flats: G01 needs accessible, G02 needs EV,
    // 101 needs two spaces, 102 needs one plain space. Five spaces for five entitlements: any order mistake shows.
    await patchSpace(pid, fx.spaces['PT-B101']!, { attributes: { accessible: true, ev: true } });
    await patchSpace(pid, fx.spaces['PT-B102']!, { attributes: { ev: true } });
    // M1: a pair is two spaces that share an explicit pair key (not two tandem spaces at one location).
    await patchSpace(pid, fx.spaces['PT-B103']!, { attributes: { tandem: true, tandemPairKey: 'PAIR-1' } });
    await patchSpace(pid, fx.spaces['PT-B104']!, { attributes: { tandem: true, tandemPairKey: 'PAIR-1' } });
    await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: fx.flats['T-G01']!, spaces: 1, requiresAccessible: true, requiresEv: false },
      { scope: 'unit', scopeId: fx.flats['T-G02']!, spaces: 1, requiresAccessible: false, requiresEv: true },
      { scope: 'unit', scopeId: fx.flats['T-101']!, spaces: 2, requiresAccessible: false, requiresEv: false },
    ]);
    for (let seed = 1; seed <= 12; seed++) {
      const run = await preview(pid, { towerIds: [fx.towers.T], seed });
      const byFlat: Record<string, string[]> = {};
      for (const a of run.result.allotments as Array<{ unitId: string; spaceUnitId: string }>)
        (byFlat[codeOf(fx.flats, a.unitId)!] ??= []).push(codeOf(fx.spaces, a.spaceUnitId)!);
      const msg = `seed ${seed}: ${JSON.stringify(byFlat)}`;
      expect(byFlat['T-G01'], msg).toEqual(['PT-B101']); // accessible group first: the only accessible space
      expect(byFlat['T-G02'], msg).toEqual(['PT-B102']); // EV group second: the EV space left over
      expect((byFlat['T-101'] ?? []).sort(), msg).toEqual(['PT-B103', 'PT-B104']); // two-space flat gets the tandem pair
      expect(byFlat['T-102'], msg).toEqual(['PT-B105']); // everyone else last, with the plain space
      expect(run.result.canConfirm, msg).toBe(true);
      expect(run.result.unmatchedFlats).toEqual([]);
    }
  });
});

describe('BR-PRK-06 a draw is reproducible through the API', () => {
  let pid = '';
  let fx: ParkingFixture;
  const mapping = (run: Body) =>
    (run.result.allotments as Array<{ unitId: string; spaceUnitId: string }>)
      .map((a) => `${codeOf(fx.flats, a.unitId)}>${codeOf(fx.spaces, a.spaceUnitId)}`)
      .sort();

  beforeAll(async () => {
    pid = await newProperty('Repro');
    // 16 flats, 24 spaces: eight spare spaces so the seed changes who gets which space.
    fx = await parkingFixture(h, tok(), pid, [{ name: 'R', floors: 'B1..3', positions: 4, spaces: 24 }]);
    await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
    ]);
  });

  it('BR-PRK-06: Given the same seed twice, When previewed, Then the allotments are identical and the seed is echoed and stored', async () => {
    const one = await preview(pid, { towerIds: [fx.towers.R], seed: 4242 });
    const two = await preview(pid, { towerIds: [fx.towers.R], seed: 4242 });
    expect(one.id).not.toBe(two.id);
    expect(one.seed).toBe(4242);
    expect(one.result.allotments).toHaveLength(16);
    expect(two.result.allotments).toEqual(one.result.allotments);
    expect(two.result.leftoverSpaces).toEqual(one.result.leftoverSpaces);
    const stored = await expectStatus(await h.get(`/properties/${pid}/parking/draws/${one.id}`, tok()), 200);
    expect(stored).toMatchObject({ seed: 4242, status: 'previewed' });
    expect(stored.result).toEqual(one.result);
  });

  it('BR-PRK-06: Given a different seed, When previewed, Then the result may differ (some seed gives another allotment)', async () => {
    const base = mapping(await preview(pid, { towerIds: [fx.towers.R], seed: 1 }));
    let differing = 0;
    for (let seed = 2; seed <= 9; seed++) {
      const run = await preview(pid, { towerIds: [fx.towers.R], seed });
      expect(run.seed).toBe(seed);
      expect(run.result.allotments).toHaveLength(16); // the draw is complete either way
      if (mapping(run).join() !== base.join()) differing++;
    }
    expect(differing).toBeGreaterThan(0);
  });

  it('BR-PRK-06: Given no seed, When previewed, Then a seed is generated and stored, and replaying it reproduces the draw', async () => {
    const auto = await preview(pid, { towerIds: [fx.towers.R] });
    expect(Number.isInteger(auto.seed)).toBe(true);
    expect(auto.seed).toBeGreaterThanOrEqual(0);
    expect(auto.seed).toBeLessThanOrEqual(4294967295);
    const replay = await preview(pid, { towerIds: [fx.towers.R], seed: auto.seed });
    expect(replay.result.allotments).toEqual(auto.result.allotments);
  });

  it('BR-PRK-06: Given an out-of-range seed, When previewed, Then it is a 400', async () => {
    const res = await h.post(`/properties/${pid}/parking/draws`, tok(), { towerIds: [fx.towers.R], seed: 4294967296 });
    expect(res.status).toBe(400);
  });

  it('BR-PRK-06 / PRK-07: Given a preview, When confirmed, Then exactly the previewed allotments are written (and nothing before)', async () => {
    const run = await preview(pid, { towerIds: [fx.towers.R], seed: 99 });
    const before = await expectStatus(await h.get(`/properties/${pid}/parking/allotments`, tok()), 200);
    expect(before.items).toHaveLength(0); // a preview allots nothing
    const confirmed = await expectStatus(
      await h.post(`/properties/${pid}/parking/draws/${run.id}/confirm`, tok(), {}),
      200,
    );
    expect(confirmed.result.allotments).toEqual(run.result.allotments);
    const live = await allItems(h, `/properties/${pid}/parking/allotments`, tok());
    expect(live.map((a) => `${a.unitId}>${a.spaceUnitId}`).sort()).toEqual(
      (run.result.allotments as Array<{ unitId: string; spaceUnitId: string }>)
        .map((a) => `${a.unitId}>${a.spaceUnitId}`)
        .sort(),
    );
    expect(live.every((a) => a.source === 'draw' && a.drawRunId === run.id)).toBe(true);
  });
});

describe('BR-PRK-07 a confirmed draw is immutable (API; the database trigger is in the infrastructure suite)', () => {
  it('BR-PRK-07: Given a confirmed draw, When confirmed again, edited, or the spaces change later, Then the stored run never changes', async () => {
    const pid = await newProperty('Immutable');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'M', floors: 'B1..1', positions: 2, spaces: 6 }]);
    await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
    ]);
    const run = await preview(pid, { towerIds: [fx.towers.M], seed: 5 });
    const confirmed = await expectStatus(
      await h.post(`/properties/${pid}/parking/draws/${run.id}/confirm`, tok(), {}),
      200,
    );
    expect(confirmed.status).toBe('confirmed');
    const stored = await expectStatus(await h.get(`/properties/${pid}/parking/draws/${run.id}`, tok()), 200);

    // A second confirmation, even with new exclusions, is refused and changes nothing.
    const again = await h.post(`/properties/${pid}/parking/draws/${run.id}/confirm`, tok(), {
      excludedUnitIds: [fx.flats['M-G01']],
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_STATE');
    // There is no route to edit or delete a run.
    for (const method of ['patch', 'put', 'delete'] as const) {
      const res = await h.req(method, `/properties/${pid}/parking/draws/${run.id}`, { token: tok(), body: {} });
      expect(res.status, method).toBe(404);
    }
    // Later individual changes (release, transfer, swap) leave the run exactly as confirmed (PRK-08).
    const live = await allItems(h, `/properties/${pid}/parking/allotments`, tok());
    expect(live).toHaveLength(4);
    await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/${live[0]!.id}/release`, tok(), {
        reason: 'Sold separately',
      }),
      200,
    );
    await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
        firstAllotmentId: live[1]!.id,
        secondAllotmentId: live[2]!.id,
        reason: 'Agreed',
      }),
      200,
    );
    // A new preview over the same tower does not touch the confirmed run either.
    await preview(pid, { towerIds: [fx.towers.M], seed: 5 });
    const after = await expectStatus(await h.get(`/properties/${pid}/parking/draws/${run.id}`, tok()), 200);
    expect(after).toEqual(stored);
    const row = await h.db.superPool.query(
      `SELECT status, seed, result, confirmed_at FROM property_registry.parking_allotment_run WHERE id = $1`,
      [run.id],
    );
    expect(row.rows[0]).toMatchObject({ status: 'confirmed' });
    expect(Number(row.rows[0].seed)).toBe(5);
    expect(row.rows[0].result.allotments).toEqual(run.result.allotments);
  });

  it('BR-PRK-05: Given a tower short of spaces, When confirming, Then 422 DRAW_SHORTFALL, the run stays previewed and nothing is allotted', async () => {
    const pid = await newProperty('Shortfall');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'S', floors: 'B1..1', positions: 2, spaces: 2 }]);
    await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
    ]);
    const run = await preview(pid, { towerIds: [fx.towers.S], seed: 3 });
    expect(run.result.canConfirm).toBe(false);
    expect(run.result.towers[0].shortfall).toBe(2);
    expect(run.result.unmatchedFlats).toHaveLength(2);
    const res = await h.post(`/properties/${pid}/parking/draws/${run.id}/confirm`, tok(), {});
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DRAW_SHORTFALL');
    const stored = await expectStatus(await h.get(`/properties/${pid}/parking/draws/${run.id}`, tok()), 200);
    expect(stored.status).toBe('previewed');
    expect((await expectStatus(await h.get(`/properties/${pid}/parking/allotments`, tok()), 200)).items).toHaveLength(
      0,
    );
    // PRK-07: the preview names the leftover spaces.
    expect(run.result.leftoverSpaces).toEqual([]);
  });
});

describe('BR-PRK-09 an allotment import obeys BR-PRK-01, BR-PRK-02 and BR-PRK-03 row by row', () => {
  it('BR-PRK-09: Given mixed rows, When imported, Then each broken rule is reported on its own line and only valid rows load', async () => {
    const pid = await newProperty('ImportRules');
    const fx = await parkingFixture(h, tok(), pid, [
      { name: 'IA', floors: 'B1..1', positions: 2, spaces: 6 },
      { name: 'IZ', floors: 'B1..1', positions: 1, spaces: 1 },
    ]);
    // PA-B102 already allotted (manual), PA-B103 locked.
    expect((await allot(pid, fx.spaces['PIA-B102']!, fx.flats['IA-G02']!)).status).toBe(201);
    await patchSpace(pid, fx.spaces['PIA-B103']!, { lock: { reason: 'reserved' } });
    const csv = [
      'spaceCode,flatCode',
      'PIA-B101,IA-G01', // line 2 valid
      'PIA-B101,IA-101', // line 3 BR-PRK-01: the space is repeated in the file
      'PIA-B102,IA-101', // line 4 BR-PRK-01: the space is already allotted
      'PIA-B103,IA-101', // line 5 BR-PRK-02: the space is locked, not assignable
      'PIA-B104,IZ-G01', // line 6 BR-PRK-03: the space does not serve tower IZ
      'PIA-B999,IA-101', // line 7 unknown space
      'PIA-B105,IA-999', // line 8 unknown flat
      'PIA-B106,IA-101', // line 9 valid
    ].join('\r\n');
    const dry = await expectStatus(
      await csvPost(h, `/properties/${pid}/parking/allotments/import?dryRun=true`, tok(), csv),
      200,
    );
    expect(dry).toMatchObject({ dryRun: true, total: 8, valid: 2, created: 0 });
    const lines = dry.errors.map((e: { line: number }) => e.line);
    expect(lines).toEqual([3, 4, 5, 6, 7, 8]);
    const byLine = Object.fromEntries(dry.errors.map((e: { line: number; message: string }) => [e.line, e.message]));
    expect(byLine[3]).toMatch(/BR-PRK-01/);
    expect(byLine[4]).toMatch(/allotted/);
    expect(byLine[5]).toMatch(/locked/);
    expect(byLine[6]).toMatch(/BR-PRK-03/);
    // The dry run wrote nothing.
    expect(await allItems(h, `/properties/${pid}/parking/allotments`, tok())).toHaveLength(1);

    const loaded = await expectStatus(
      await csvPost(h, `/properties/${pid}/parking/allotments/import`, tok(), csv),
      200,
    );
    expect(loaded).toMatchObject({ dryRun: false, valid: 2, created: 2 });
    expect(loaded.errors.map((e: { line: number }) => e.line)).toEqual(lines);
    const active = await allItems(h, `/properties/${pid}/parking/allotments`, tok());
    const pairs = active
      .map((a) => `${codeOf(fx.spaces, a.spaceUnitId)}>${codeOf(fx.flats, a.unitId)}:${a.source}`)
      .sort();
    expect(pairs).toEqual(['PIA-B101>IA-G01:import', 'PIA-B102>IA-G02:manual', 'PIA-B106>IA-101:import']);
    // Rejected rows left their spaces exactly as they were.
    const spaces = await allItems(h, `/properties/${pid}/parking/spaces`, tok());
    const status = Object.fromEntries(spaces.map((s) => [s.code, s.status]));
    expect(status).toMatchObject({
      'PIA-B101': 'allotted',
      'PIA-B102': 'allotted',
      'PIA-B103': 'locked',
      'PIA-B104': 'assignable',
      'PIA-B105': 'assignable',
      'PIA-B106': 'allotted',
    });
  });

  it('BR-PRK-09: Given a file without the required columns, When imported, Then it is reported as a whole and nothing loads', async () => {
    const pid = await newProperty('ImportHeaders');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'IH', floors: 'B1..1', positions: 1, spaces: 1 }]);
    const res = await expectStatus(
      await csvPost(h, `/properties/${pid}/parking/allotments/import`, tok(), 'space,flat\r\nPIH-B101,IH-G01'),
      200,
    );
    expect(res.created).toBe(0);
    expect(res.errors).toEqual([expect.objectContaining({ line: 1 })]);
    expect(await allItems(h, `/properties/${pid}/parking/allotments`, tok())).toHaveLength(0);
    expect(fx.spaces['PIH-B101']).toBeDefined();
  });
});

describe('PRK-08 swap, transfer and release keep a logged history', () => {
  it('PRK-08: Given allotments, When transferred, swapped and released, Then every step is in the history and the audit log with its reason', async () => {
    const pid = await newProperty('History');
    const fx = await parkingFixture(h, tok(), pid, [
      { name: 'HA', floors: 'B1..1', positions: 2, spaces: 3 },
      { name: 'HZ', floors: 'B1..1', positions: 1, spaces: 1 },
    ]);
    const [a1, a2] = [fx.flats['HA-G01']!, fx.flats['HA-G02']!];
    const [s1, s2] = [fx.spaces['PHA-B101']!, fx.spaces['PHA-B102']!];
    const first = await expectStatus(await allot(pid, s1, a1, 'Initial'), 201);
    // Transfer on resale: the space moves to another flat in one step, with a reason.
    const transfer = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/${first.id}/release`, tok(), {
        reason: 'Resale',
        transferToUnitId: a2,
      }),
      200,
    );
    expect(transfer).toMatchObject({ source: 'transfer', unitId: a2, reason: 'Resale', spaceUnitId: s1 });
    // A transfer to a flat the space does not serve (other tower) fails as a whole: the holder keeps the space.
    const mismatch = await h.post(`/properties/${pid}/parking/allotments/${transfer.id}/release`, tok(), {
      reason: 'Wrong tower',
      transferToUnitId: fx.flats['HZ-G01'],
    });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe('SERVING_TAG_MISMATCH');
    const stillActive = await allItems(h, `/properties/${pid}/parking/allotments`, tok());
    expect(stillActive.map((a) => a.id)).toEqual([transfer.id]);
    // Swap two active allotments.
    const second = await expectStatus(await allot(pid, s2, a1), 201);
    const swapped = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
        firstAllotmentId: transfer.id,
        secondAllotmentId: second.id,
        reason: 'Owners agreed',
      }),
      200,
    );
    const nowBySpace = Object.fromEntries(
      swapped.items.map((x: { spaceUnitId: string; unitId: string }) => [x.spaceUnitId, x.unitId]),
    );
    expect(nowBySpace).toEqual({ [s1]: a1, [s2]: a2 });
    // A swap needs a reason, two different allotments, and flats the spaces serve.
    expect(
      (
        await h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
          firstAllotmentId: swapped.items[0].id,
          secondAllotmentId: swapped.items[1].id,
          reason: '',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
          firstAllotmentId: swapped.items[0].id,
          secondAllotmentId: swapped.items[0].id,
          reason: 'Same',
        })
      ).status,
    ).toBe(400);
    // Release (no transfer) frees the space; a second release is refused.
    const released = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/${swapped.items[0].id}/release`, tok(), {
        reason: 'Sold separately',
      }),
      200,
    );
    expect(released).toMatchObject({ releaseReason: 'Sold separately' });
    expect(released.releasedAt).toEqual(expect.any(String));
    const twice = await h.post(`/properties/${pid}/parking/allotments/${swapped.items[0].id}/release`, tok(), {
      reason: 'Again',
    });
    expect(twice.status).toBe(409);
    const freed = (await allItems(h, `/properties/${pid}/parking/spaces`, tok())).find((s) => s.unitId === s1);
    expect(freed.status).toBe('assignable');

    // History of space 1 (including released rows), in the order it happened.
    const history = (await allItems(h, `/properties/${pid}/parking/allotments`, tok(), { activeOnly: 'false' }))
      .filter((x) => x.spaceUnitId === s1)
      .sort((x, y) => (x.allottedAt < y.allottedAt ? -1 : x.allottedAt > y.allottedAt ? 1 : 0));
    expect(history.map((x) => `${x.source}:${codeOf(fx.flats, x.unitId)}:${x.releaseReason ?? '-'}`)).toEqual([
      'manual:HA-G01:Resale',
      'transfer:HA-G02:swap',
      'swap:HA-G01:Sold separately',
    ]);
    expect(history.every((x) => x.releasedAt !== null)).toBe(true);
    expect(history.find((x) => x.source === 'swap').reason).toBe('Owners agreed');
    // Per-flat history: HA-G01 held space 1, then space 2, then space 1 again.
    const ofFlat = await allItems(h, `/properties/${pid}/parking/allotments`, tok(), {
      activeOnly: 'false',
      unitId: a1,
    });
    expect(ofFlat.every((x) => x.unitId === a1)).toBe(true);
    expect(ofFlat).toHaveLength(3);

    // Every change is in the audit log with its reason.
    const logged = await auditRows(h, `action LIKE 'property-registry.parking-allotment.%' AND property_id = $1`, [
      pid,
    ]);
    const released_ = logged.filter((r) => r.action.endsWith('.released'));
    const allotted_ = logged.filter((r) => r.action.endsWith('.allotted'));
    expect(released_.map((r) => (r.after as { releaseReason: string }).releaseReason).sort()).toEqual(
      ['Resale', 'Sold separately', 'swap', 'swap'].sort(),
    );
    expect(allotted_).toHaveLength(5); // manual, transfer, second manual, two swap rows
    expect(allotted_.some((r) => (r.after as { reason: string }).reason === 'Owners agreed')).toBe(true);
    const events = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM property_registry.outbox_event WHERE type = 'property-registry.parking-allotment.changed.v1' AND property_id = $1`,
      [pid],
    );
    expect(events.rows[0].n).toBe(logged.length);
  });

  it('PRK-08: Given a swap across towers, When it would break BR-PRK-03, Then 422 and both allotments stay active', async () => {
    const pid = await newProperty('SwapTower');
    const fx = await parkingFixture(h, tok(), pid, [
      { name: 'WA', floors: 'B1..1', positions: 1, spaces: 1 },
      { name: 'WZ', floors: 'B1..1', positions: 1, spaces: 1 },
    ]);
    const a = await expectStatus(await allot(pid, fx.spaces['PWA-B101']!, fx.flats['WA-G01']!), 201);
    const z = await expectStatus(await allot(pid, fx.spaces['PWZ-B101']!, fx.flats['WZ-G01']!), 201);
    const res = await h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
      firstAllotmentId: a.id,
      secondAllotmentId: z.id,
      reason: 'Cross tower',
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('SERVING_TAG_MISMATCH');
    const active = await allItems(h, `/properties/${pid}/parking/allotments`, tok());
    expect(active.map((x) => x.id).sort()).toEqual([a.id, z.id].sort());
  });
});

describe('PRK-01 / PRK-02 / PRK-03 / PRK-04 / BR-PRK-02 / BR-PRK-03 spaces, entitlements and serving tags', () => {
  it('PRK-01 / PRK-02: Given a space, When attributes and serving towers are patched, Then the list shows them and filters by tower', async () => {
    const pid = await newProperty('Attributes');
    const fx = await parkingFixture(h, tok(), pid, [
      { name: 'XA', floors: 'B1..1', positions: 1, spaces: 2 },
      { name: 'XZ', floors: 'B1..1', positions: 1, spaces: 1 },
    ]);
    const podium = fx.spaces['PXA-B101']!;
    const patched = await patchSpace(pid, podium, {
      attributes: {
        covered: false,
        vehicle: 'two_wheeler',
        sizeLabel: '2.5x5',
        ev: true,
        accessible: true,
        tandem: true,
      },
      servingTowerIds: [fx.towers.XA, fx.towers.XZ],
    });
    expect(patched).toMatchObject({
      covered: false,
      vehicle: 'two_wheeler',
      sizeLabel: '2.5x5',
      ev: true,
      accessible: true,
      tandem: true,
      version: 4, // two bumps: attributes, serving towers
    });
    expect([...patched.servingTowerIds].sort()).toEqual([fx.towers.XA, fx.towers.XZ].sort());
    const forZ = await allItems(h, `/properties/${pid}/parking/spaces`, tok(), { servingTowerId: fx.towers.XZ });
    expect(forZ.map((s) => s.code).sort()).toEqual(['PXA-B101', 'PXZ-B101']);
    const forA = await allItems(h, `/properties/${pid}/parking/spaces`, tok(), { servingTowerId: fx.towers.XA });
    expect(forA.map((s) => s.code).sort()).toEqual(['PXA-B101', 'PXA-B102']);
    // Serving towers must be nodes of this property, and at least one.
    expect(
      (
        await h.patch(`/properties/${pid}/parking/spaces/${podium}`, tok(), {
          servingTowerIds: [h.ids.next()],
          version: 4,
        })
      ).status,
    ).toBe(400);
    expect(
      (await h.patch(`/properties/${pid}/parking/spaces/${podium}`, tok(), { servingTowerIds: [], version: 4 })).status,
    ).toBe(400);
    // A parking space is a unit of type parking: it also reads as a unit, and a stale version is a 409.
    const unit = await expectStatus(await h.get(`/properties/${pid}/units/${podium}`, tok()), 200);
    expect(unit.code).toBe('PXA-B101');
    expect(
      (await h.patch(`/properties/${pid}/parking/spaces/${podium}`, tok(), { unlock: true, version: 1 })).status,
    ).toBe(409);
  });

  it('PRK-02 / BR-PRK-03: Given a shared podium space, When allotting by hand, Then either tower may take it but a one-tower space refuses the other tower', async () => {
    const pid = await newProperty('Shared');
    const fx = await parkingFixture(h, tok(), pid, [
      { name: 'KA', floors: 'B1..1', positions: 1, spaces: 2 },
      { name: 'KZ', floors: 'B1..1', positions: 1, spaces: 1 },
    ]);
    const shared = fx.spaces['PKA-B101']!;
    const own = fx.spaces['PKA-B102']!;
    await patchSpace(pid, shared, { servingTowerIds: [fx.towers.KA, fx.towers.KZ] });
    const refused = await h.post(`/properties/${pid}/parking/allotments`, tok(), {
      spaceUnitId: own,
      unitId: fx.flats['KZ-G01'],
    });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('SERVING_TAG_MISMATCH');
    const ok = await allot(pid, shared, fx.flats['KZ-G01']!);
    expect(ok.status).toBe(201);
    // The target must be a flat: a parking space is refused as a target.
    const notFlat = await h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId: own, unitId: shared });
    expect(notFlat.status).toBe(400);
  });

  it('PRK-03 / BR-PRK-02: Given locked and allotted spaces, When locking, allotting or drawing, Then only assignable spaces move', async () => {
    const pid = await newProperty('Assignable');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'LA', floors: 'B1..1', positions: 2, spaces: 4 }]);
    const [locked, taken, free1, free2] = ['PLA-B101', 'PLA-B102', 'PLA-B103', 'PLA-B104'].map(
      (c) => fx.spaces[c]!,
    ) as [string, string, string, string];
    for (const reason of ['reserved', 'sold_separately', 'visitor', 'management_held']) {
      const sp = (await allItems(h, `/properties/${pid}/parking/spaces`, tok())).find((s) => s.unitId === locked);
      const l = await expectStatus(
        await h.patch(`/properties/${pid}/parking/spaces/${locked}`, tok(), { lock: { reason }, version: sp.version }),
        200,
      );
      expect(l).toMatchObject({ status: 'locked', lockReason: reason });
      await expectStatus(
        await h.patch(`/properties/${pid}/parking/spaces/${locked}`, tok(), { unlock: true, version: l.version }),
        200,
      );
    }
    const badReason = await h.patch(`/properties/${pid}/parking/spaces/${locked}`, tok(), {
      lock: { reason: 'because' },
      version: 9,
    });
    expect(badReason.status).toBe(400);
    const lockedNow = await expectStatus(
      await h.patch(`/properties/${pid}/parking/spaces/${locked}`, tok(), {
        lock: { reason: 'reserved' },
        version: (await allItems(h, `/properties/${pid}/parking/spaces`, tok())).find((s) => s.unitId === locked)
          .version,
      }),
      200,
    );
    expect(lockedNow.status).toBe('locked');
    await expectStatus(await allot(pid, taken, fx.flats['LA-G01']!), 201);
    // A locked space cannot be allotted; an allotted space cannot be locked.
    const lockedAllot = await allot(pid, locked, fx.flats['LA-G02']!);
    expect(lockedAllot.status).toBe(409);
    expect(lockedAllot.body.error.code).toBe('SPACE_NOT_ASSIGNABLE');
    const takenSpace = (await allItems(h, `/properties/${pid}/parking/spaces`, tok())).find((s) => s.unitId === taken);
    expect(takenSpace.status).toBe('allotted');
    const lockTaken = await h.patch(`/properties/${pid}/parking/spaces/${taken}`, tok(), {
      lock: { reason: 'reserved' },
      version: takenSpace.version,
    });
    expect(lockTaken.status).toBe(409);
    expect(lockTaken.body.error.code).toBe('INVALID_STATE');
    // The draw uses the two free spaces only.
    await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
    ]);
    const run = await preview(pid, { towerIds: [fx.towers.LA], seed: 8 });
    const drawn = (run.result.allotments as Array<{ spaceUnitId: string }>).map((a) => a.spaceUnitId).sort();
    expect(drawn).toEqual([free1, free2].sort());
    expect(run.result.towers[0]).toMatchObject({ eligibleSpaces: 2 });
  });

  it('PRK-04: Given a unit type entitlement and a per-flat override, When drawn, Then the override wins (more, fewer, or none)', async () => {
    const pid = await newProperty('Entitle');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'EN', floors: 'B1..1', positions: 2, spaces: 8 }]);
    const set = await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: fx.flats['EN-G01']!, spaces: 3, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: fx.flats['EN-G02']!, spaces: 0, requiresAccessible: false, requiresEv: false },
    ]);
    expect(set.entitlements).toHaveLength(3);
    const run = await preview(pid, { towerIds: [fx.towers.EN], seed: 11 });
    const count: Record<string, number> = {};
    for (const a of run.result.allotments as Array<{ unitId: string }>) {
      const c = codeOf(fx.flats, a.unitId)!;
      count[c] = (count[c] ?? 0) + 1;
    }
    expect(count).toEqual({ 'EN-G01': 3, 'EN-101': 1, 'EN-102': 1 });
    // Entitlement validation: 0..10 spaces, and one row per scope id.
    const tooMany = await h.put(`/properties/${pid}/parking/entitlements`, tok(), {
      entitlements: [
        { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 11, requiresAccessible: false, requiresEv: false },
      ],
    });
    expect(tooMany.status).toBe(400);
    const twice = await h.put(`/properties/${pid}/parking/entitlements`, tok(), {
      entitlements: [
        { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
        { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 2, requiresAccessible: false, requiresEv: false },
      ],
    });
    expect(twice.status).toBe(400);
    const audit = await auditRows(h, `action = 'property-registry.parking-entitlements.set' AND property_id = $1`, [
      pid,
    ]);
    expect(audit).toHaveLength(1);
  });

  it('PRK-07: Given a draw, When previewed, Then unmatched flats and leftover spaces are named and the excluded flats are skipped', async () => {
    const pid = await newProperty('PreviewShape');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'PV', floors: 'B1..2', positions: 2, spaces: 5 }]);
    await entitle(pid, [
      { scope: 'unit_type', scopeId: fx.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
    ]);
    // 6 flats, 5 spaces: one flat is unmatched. Excluding it makes the draw confirmable.
    const run = await preview(pid, { towerIds: [fx.towers.PV], seed: 2 });
    expect(run.result.unmatchedFlats).toHaveLength(1);
    expect(run.result.unmatchedFlats[0]).toMatchObject({ required: 1, allotted: 0, shortfall: 1 });
    expect(run.result.towers[0]).toMatchObject({
      requiredSpaces: 6,
      allottedSpaces: 5,
      eligibleSpaces: 5,
      shortfall: 1,
      canConfirm: false,
    });
    const skipped = run.result.unmatchedFlats[0].unitId as string;
    const again = await preview(pid, { towerIds: [fx.towers.PV], seed: 2, excludedUnitIds: [skipped] });
    expect(again.result.canConfirm).toBe(true);
    expect(again.excludedUnitIds).toEqual([skipped]);
    expect((again.result.allotments as Array<{ unitId: string }>).some((a) => a.unitId === skipped)).toBe(false);
    // A tower that is not a node of this property is refused.
    expect((await h.post(`/properties/${pid}/parking/draws`, tok(), { towerIds: [h.ids.next()] })).status).toBe(400);
  });
});

describe('PRK-10 bulk generation of spaces with default serving tags', () => {
  it('PRK-10: Given a pattern per basement level, When previewed then applied, Then preview writes nothing and spaces carry the defaults and every default serving tower', async () => {
    const pid = await newProperty('Generate');
    await setLevels(h, pid, tok());
    const a = await node(h, pid, tok(), { name: 'GA' });
    const z = await node(h, pid, tok(), { name: 'GZ' });
    const parkType = await unitType(h, pid, tok(), 'Parking', 'parking');
    for (const t of [a, z]) {
      await node(h, pid, tok(), { name: 'B2', parentId: t.id, floorLabel: 'B2' });
      await node(h, pid, tok(), { name: 'B1', parentId: t.id, floorLabel: 'B1' });
    }
    const body = {
      towerNodeIds: [a.id, z.id],
      levels: 'B2..B1',
      unitTypeId: parkType.id,
      pattern: 'P-{floor}{nn}',
      positionsPerLevel: 3,
      skipPositions: [2],
      defaults: { covered: false, ev: true, vehicle: 'two_wheeler' },
    };
    const prev = await expectStatus(
      await h.post(`/properties/${pid}/parking/spaces/generate`, tok(), { mode: 'preview', ...body }),
      200,
    );
    expect(prev.codes.map((c: { code: string }) => c.code)).toEqual(['P-B201', 'P-B203', 'P-B101', 'P-B103']);
    expect(prev.collisions).toEqual([]);
    expect(await allItems(h, `/properties/${pid}/parking/spaces`, tok())).toHaveLength(0);
    const applied = await generateSpaces(h, pid, tok(), body);
    expect(applied.created).toBe(4);
    const spaces = await allItems(h, `/properties/${pid}/parking/spaces`, tok());
    expect(spaces).toHaveLength(4);
    for (const s of spaces) {
      expect(s).toMatchObject({ covered: false, ev: true, vehicle: 'two_wheeler', accessible: false, tandem: false });
      expect([...s.servingTowerIds].sort()).toEqual([a.id, z.id].sort());
    }
    // Generating the same codes again collides: preview reports them, apply is a 409 and writes nothing.
    const clash = await expectStatus(
      await h.post(`/properties/${pid}/parking/spaces/generate`, tok(), { mode: 'preview', ...body }),
      200,
    );
    expect(clash.collisions).toHaveLength(4);
    const again = await h.post(`/properties/${pid}/parking/spaces/generate`, tok(), { mode: 'apply', ...body });
    expect(again.status).toBe(409);
    expect(await allItems(h, `/properties/${pid}/parking/spaces`, tok())).toHaveLength(4);
    // A non-parking unit type is refused.
    const flatType = await unitType(h, pid, tok(), 'Flat', 'flat');
    expect(
      (
        await h.post(`/properties/${pid}/parking/spaces/generate`, tok(), {
          mode: 'preview',
          ...body,
          unitTypeId: flatType.id,
        })
      ).status,
    ).toBe(400);
  });
});

describe('ORG-04 the parking module guards the parking endpoints', () => {
  it('ORG-04: Given the parking module switched off, When a parking route is called, Then 403 MODULE_DISABLED while units still work', async () => {
    const pid = await newProperty('NoParking');
    const off = await h.patch(`/properties/${pid}/modules`, tok(), { version: 1, modules: { parking: false } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const probes: Array<['get' | 'post' | 'put', string, object?]> = [
      ['get', `/properties/${pid}/parking/spaces`],
      ['get', `/properties/${pid}/parking/allotments`],
      ['put', `/properties/${pid}/parking/entitlements`, { entitlements: [] }],
      ['post', `/properties/${pid}/parking/draws`, { towerIds: [h.ids.next()] }],
      [
        'post',
        `/properties/${pid}/parking/spaces/generate`,
        {
          mode: 'preview',
          towerNodeIds: [h.ids.next()],
          levels: 'B1..B1',
          unitTypeId: h.ids.next(),
          pattern: 'P-{floor}{nn}',
          positionsPerLevel: 1,
        },
      ],
    ];
    for (const [method, path, body] of probes) {
      const res = await h.req(method, path, { token: tok(), body: body ?? {} });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.code, `${method} ${path}`).toBe('MODULE_DISABLED');
    }
    const csv = await csvPost(h, `/properties/${pid}/parking/allotments/import`, tok(), 'spaceCode,flatCode\r\n');
    expect(csv.status).toBe(403);
    expect(csv.body.error.code).toBe('MODULE_DISABLED');
    expect((await h.get(`/properties/${pid}/units`, tok())).status).toBe(200);
  });
});
