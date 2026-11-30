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

/**
 * I6 slice 1 (AMN-04, OQ-208, authorisation A2): a live charge head of the property for a paid price-rule fixture (a paid
 * rule names the receivables head its fee is taxed under). Synthetic values; created with a token allowed to manage
 * charge heads (the tenant admin in the tests).
 */
let headSerial = 0;
export async function bookingChargeHead(h: Harness, propertyId: string, token: string): Promise<string> {
  headSerial += 1;
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, {
    name: `Amenity booking ${headSerial} ${h.ids.next().slice(-6)}`,
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: 900 + headSerial,
  });
  if (res.status !== 201) throw new Error(`charge head fixture: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
