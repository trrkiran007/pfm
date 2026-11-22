import { expect } from 'vitest';
import type { Harness } from './harness';

/** I2 fixtures shared by the registry and residency API suites. Bodies are untyped JSON; tests read what they assert. */
export type Body = ReturnType<typeof JSON.parse>;

/** Assert the status and return the parsed body (the failure message carries the response body). */
export async function expectStatus(res: { status: number; body: unknown }, status: number): Promise<Body> {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body as Body;
}

/** Raw text/csv request (the CSV import contract); the JSON helpers would send `{}` as the body. */
export const csvPost = (h: Harness, path: string, token: string, csv: string) =>
  h.req('post', path, { token, headers: { 'content-type': 'text/csv' } }).send(csv);

export async function setLevels(h: Harness, propertyId: string, token: string, names = ['Tower', 'Floor']) {
  await expectStatus(
    await h.put(`/properties/${propertyId}/structure-levels`, token, {
      levels: names.map((name, i) => ({ level: i + 1, name })),
    }),
    200,
  );
}

export async function node(h: Harness, propertyId: string, token: string, body: object): Promise<Body> {
  return expectStatus(await h.post(`/properties/${propertyId}/structure-nodes`, token, body), 201);
}

export async function unitType(
  h: Harness,
  propertyId: string,
  token: string,
  name: string,
  kind: 'flat' | 'parking' | 'other',
): Promise<Body> {
  return expectStatus(await h.post(`/properties/${propertyId}/unit-types`, token, { name, kind }), 201);
}

/** PRP-12 apply: floors plus a flat per position on each non-basement floor of the range. */
export async function generateFlats(
  h: Harness,
  propertyId: string,
  token: string,
  towerId: string,
  typeId: string,
  floors: string,
  positions: number,
): Promise<Body> {
  return expectStatus(
    await h.post(`/properties/${propertyId}/structure-nodes/generate`, token, {
      mode: 'apply',
      towerNodeId: towerId,
      floors,
      units: { unitTypeId: typeId, pattern: '{tower}-{floor}{nn}', positionsPerFloor: positions },
    }),
    200,
  );
}

export async function generateSpaces(h: Harness, propertyId: string, token: string, body: object): Promise<Body> {
  return expectStatus(
    await h.post(`/properties/${propertyId}/parking/spaces/generate`, token, { mode: 'apply', ...body }),
    200,
  );
}

/** Every page of a list endpoint. */
export async function allItems(
  h: Harness,
  path: string,
  token: string,
  query: Record<string, string | number | undefined> = {},
): Promise<Body[]> {
  const out: Body[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await expectStatus(await h.get(path, token, { ...query, limit: 200, cursor }), 200);
    out.push(...page.items);
    cursor = page.pageInfo?.nextCursor ?? undefined;
    if (!cursor) return out;
  }
}

/** A residential property with one tower: B1 plus floors, flat codes `<tower>-G01 …`, and parking spaces on B1. */
export interface ParkingFixture {
  readonly propertyId: string;
  readonly towers: Record<string, string>;
  readonly flatTypeId: string;
  readonly parkTypeId: string;
  /** Flat id by code. */
  readonly flats: Record<string, string>;
  /** Parking space unit id by code. */
  readonly spaces: Record<string, string>;
}

export async function parkingFixture(
  h: Harness,
  token: string,
  propertyId: string,
  towerSpecs: Array<{ name: string; floors: string; positions: number; spaces: number }>,
): Promise<ParkingFixture> {
  await setLevels(h, propertyId, token);
  const flatType = await unitType(h, propertyId, token, 'Flat', 'flat');
  const parkType = await unitType(h, propertyId, token, 'Parking', 'parking');
  const towers: Record<string, string> = {};
  for (const spec of towerSpecs) {
    const tower = await node(h, propertyId, token, { name: spec.name });
    towers[spec.name] = tower.id;
    await generateFlats(h, propertyId, token, tower.id, flatType.id, spec.floors, spec.positions);
    await generateSpaces(h, propertyId, token, {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: spec.spaces,
    });
  }
  const flats: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${propertyId}/units`, token)) flats[u.code] = u.id;
  const spaces: Record<string, string> = {};
  for (const s of await allItems(h, `/properties/${propertyId}/parking/spaces`, token)) spaces[s.code] = s.unitId;
  for (const code of Object.keys(spaces)) delete flats[code];
  return { propertyId, towers, flatTypeId: flatType.id, parkTypeId: parkType.id, flats, spaces };
}
