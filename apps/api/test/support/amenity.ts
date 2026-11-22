import type { Response } from 'supertest';
import type { Harness } from './harness';

/**
 * m10: the amenity version that the schedule, price-rule and cancellation-policy writes must carry. `reader` is a
 * token allowed to read the amenity (a property manager in the tests).
 */
export async function amenityVersion(
  h: Harness,
  reader: string,
  propertyId: string,
  amenityId: string,
): Promise<number> {
  const res = await h.get(`/properties/${propertyId}/amenities/${amenityId}`, reader);
  if (res.status !== 200) throw new Error(`amenity read failed with ${res.status}`);
  return res.body.amenity.version as number;
}

/**
 * m10 fixtures: a PUT of hours, price rules or the cancellation policy that carries the amenity version the caller
 * reads with `token`. When the caller cannot read the amenity (403, 404 cases) the version is 1, which those
 * refusals never reach: the permission check runs before the version check.
 */
export async function putAmenityWrite(
  h: Harness,
  path: string,
  token: string | null,
  body: Record<string, unknown>,
): Promise<Response> {
  const base = path.replace(/\/(schedule|price-rules|cancellation-policy)$/, '');
  const read = await h.get(base, token);
  const version = read.status === 200 ? (read.body.amenity.version as number) : 1;
  return h.put(path, token, { ...body, version });
}
