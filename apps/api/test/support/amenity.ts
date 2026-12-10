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

/**
 * I6 slice 2 (BKG-02, OQ-208, OQ-227): an I3 paid price-rule fixture that is quotable now that quotes are priced by
 * Receivables: a zero-rated charge head (GST at 0 per cent, so the I3 quote figures stay the figures the I3 tests state) and a
 * collecting entity in force in the property (created once per property, with a synthetic registration). Fixture data only;
 * the taxed quote is proved by the I6 slice 2 tests with 18 per cent heads. Created with a token allowed to manage charge
 * heads and collecting entities (the tenant admin in the tests).
 */
let entitySerial = 0;
export async function zeroRatedBookingHead(h: Harness, propertyId: string, token: string): Promise<string> {
  const entities = await h.get(`/properties/${propertyId}/collecting-entities`, token);
  if (entities.status !== 200) throw new Error(`collecting entity fixture: ${entities.status}`);
  if ((entities.body.items as unknown[]).length === 0) {
    entitySerial += 1;
    const created = await h.req('post', `/properties/${propertyId}/collecting-entities`, {
      token,
      body: {
        legalName: 'Synthetic Amenity Trust',
        taxRegistration: `29QABKG${String(entitySerial).padStart(4, '0')}Q1Z5`,
        bank: {
          accountHolderName: 'Synthetic Amenity Trust',
          accountNumber: '510020030041',
          ifsc: 'TEST0QABK02',
          bankName: 'Synthetic Test Bank',
        },
      },
      headers: { 'Idempotency-Key': `i6s2-entity-${h.ids.next()}` },
    });
    if (created.status !== 201)
      throw new Error(`collecting entity fixture: ${created.status} ${JSON.stringify(created.body)}`);
  }
  headSerial += 1;
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, {
    name: `Amenity booking zero rated ${headSerial} ${h.ids.next().slice(-6)}`,
    taxRateBp: 0,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: 900 + headSerial,
  });
  if (res.status !== 201) throw new Error(`charge head fixture: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
