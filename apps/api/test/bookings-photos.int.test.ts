import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I3 slice 6: amenity photos (AMN-01, API-07). Signed upload, confirm against the stored object, order and removal,
 * and short-lived download links. Every endpoint has happy, validation, permission and isolation cases.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const MAX_BYTES = 5 * 1024 * 1024;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const createAmenity = async (token: string, propertyId: string, name: string) => {
  const res = await h.post(`/properties/${propertyId}/amenities`, token, {
    name,
    category: 'Sports court',
    mode: 'exclusive',
    slotMinutes: 60,
    bufferMinutes: 0,
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; version: number };
};

const uploadUrl = (token: string, propertyId: string, amenityId: string, contentType = 'image/jpeg') =>
  h.post(`/properties/${propertyId}/amenities/${amenityId}/photos/upload-url`, token, { contentType });

/** Simulates the browser's POST to the signed link: the object exists in the store with these properties. */
const storeObject = (key: string, contentType = 'image/jpeg', sizeBytes = 120_000) =>
  h.uploads.stored(key, { contentType, sizeBytes });

const uploadAndConfirm = async (token: string, propertyId: string, amenityId: string, version: number) => {
  const up = await uploadUrl(token, propertyId, amenityId).expect(200);
  storeObject(up.body.key);
  const res = await h.post(
    `/properties/${propertyId}/amenities/${amenityId}/photos/${up.body.photoId}/confirm`,
    token,
    { version, contentType: 'image/jpeg' },
  );
  return { up: up.body as { photoId: string; key: string }, res };
};

describe('AMN-01 amenity photos: signed upload link', () => {
  it('AMN-01: a property manager receives a signed upload whose key is built from UUIDs under this amenity', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court A');
    const res = await uploadUrl(a.pm.accessToken, a.p1, am.id);
    expect(res.status).toBe(200);
    expect(res.body.photoId).toMatch(UUID_V7);
    expect(res.body.key).toBe(`bookings/${a.tenantId}/${a.p1}/amenities/${am.id}/${res.body.photoId}`);
    expect(res.body).toMatchObject({ maxBytes: MAX_BYTES });
    expect(typeof res.body.url).toBe('string');
    expect(typeof res.body.expiresAt).toBe('string');
  });

  it('AMN-01: a tenant admin may request an upload link too', async () => {
    const am = await createAmenity(a.admin.accessToken, a.p1, 'Photo Court B');
    const res = await uploadUrl(a.admin.accessToken, a.p1, am.id, 'image/png');
    expect(res.status).toBe(200);
    expect(res.body.key.endsWith(res.body.photoId)).toBe(true);
  });

  it('AMN-01: only PNG, JPEG and WebP are accepted (400 VALIDATION_FAILED names contentType)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court C');
    const res = await uploadUrl(a.pm.accessToken, a.p1, am.id, 'image/gif');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'contentType' })]);
    const missing = await h.post(`/properties/${a.p1}/amenities/${am.id}/photos/upload-url`, a.pm.accessToken, {});
    expect(missing.status).toBe(400);
  });

  it('AMN-01: front desk, accountant and consumer cannot request upload links (403 FORBIDDEN)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court D');
    for (const p of [a.frontDesk, a.accountant, a.consumer]) {
      const res = await uploadUrl(p.accessToken, a.p1, am.id);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });
});

describe('AMN-01 amenity photos: confirm against the stored object', () => {
  it('AMN-01: a confirm before the object is stored is refused (404 NOT_FOUND)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court E');
    const up = await uploadUrl(a.pm.accessToken, a.p1, am.id).expect(200);
    const res = await h.post(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.body.photoId}/confirm`,
      a.pm.accessToken,
      {
        version: am.version,
        contentType: 'image/jpeg',
      },
    );
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('AMN-01: an object of another type or over the size limit is refused and not attached (400)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court F');
    const up = await uploadUrl(a.pm.accessToken, a.p1, am.id).expect(200);
    storeObject(up.body.key, 'image/png', 1000);
    const wrongType = await h.post(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.body.photoId}/confirm`,
      a.pm.accessToken,
      {
        version: am.version,
        contentType: 'image/jpeg',
      },
    );
    expect(wrongType.status).toBe(400);

    const big = await uploadUrl(a.pm.accessToken, a.p1, am.id).expect(200);
    storeObject(big.body.key, 'image/jpeg', MAX_BYTES + 1);
    const tooBig = await h.post(
      `/properties/${a.p1}/amenities/${am.id}/photos/${big.body.photoId}/confirm`,
      a.pm.accessToken,
      {
        version: am.version,
        contentType: 'image/jpeg',
      },
    );
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error.details).toEqual([expect.objectContaining({ field: 'file' })]);

    const current = await h.get(`/properties/${a.p1}/amenities/${am.id}`, a.pm.accessToken);
    expect(current.body.amenity.photos).toEqual([]);
  });

  it('AMN-01: a confirmed photo is attached, the version moves on and the change is audited', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court G');
    const { up, res } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: am.id, photos: [up.photoId], version: am.version + 1 });
    const rows = await auditRows(h, `action = 'bookings.amenity.photos_changed' AND entity_id = $1`, [am.id]);
    expect(rows).toHaveLength(1);
  });

  it('AMN-01: confirming an already attached photo again changes nothing (idempotent)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court H');
    const { up, res } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    const again = await h.post(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.photoId}/confirm`,
      a.pm.accessToken,
      {
        version: res.body.version,
        contentType: 'image/jpeg',
      },
    );
    expect(again.status).toBe(200);
    expect(again.body.photos).toEqual([up.photoId]);
    expect(again.body.version).toBe(res.body.version);
  });

  it('AMN-01: an eleventh photo is refused (400 VALIDATION_FAILED names photos)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court I');
    let version = am.version;
    for (let i = 0; i < 10; i += 1) {
      const { res } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, version);
      expect(res.status).toBe(200);
      version = res.body.version;
    }
    const { res } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, version);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'photos' })]);
  });

  it('AMN-01: a stale version is refused (409 VERSION_CONFLICT)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court J');
    await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    const { res } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('AMN-01 amenity photos: order, removal and download links', () => {
  it('AMN-01: reordering or removing takes a subset of the attached photos (PUT 200); an unknown id is refused (400)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court K');
    const first = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    const second = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, first.res.body.version);
    const v = second.res.body.version;
    const ids = [first.up.photoId, second.up.photoId];

    const reordered = await h.put(`/properties/${a.p1}/amenities/${am.id}/photos`, a.pm.accessToken, {
      photos: [ids[1], ids[0]],
      version: v,
    });
    expect(reordered.status).toBe(200);
    expect(reordered.body.photos).toEqual([ids[1], ids[0]]);

    const removed = await h.put(`/properties/${a.p1}/amenities/${am.id}/photos`, a.pm.accessToken, {
      photos: [ids[0]],
      version: reordered.body.version,
    });
    expect(removed.status).toBe(200);
    expect(removed.body.photos).toEqual([ids[0]]);

    const foreign = await h.put(`/properties/${a.p1}/amenities/${am.id}/photos`, a.pm.accessToken, {
      photos: [ids[0], '0196f000-0000-7000-8000-000000000001'],
      version: removed.body.version,
    });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.details).toEqual([expect.objectContaining({ field: 'photos' })]);
  });

  it('API-07: a download link is a signed URL for an attached photo; an unattached photo id is 404', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court L');
    const { up, res } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    expect(res.status).toBe(200);
    const link = await h.get(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.photoId}/download-url`,
      a.consumer.accessToken,
    );
    expect(link.status).toBe(200);
    expect(link.body.url).toContain(up.key);
    expect(typeof link.body.expiresAt).toBe('string');

    const missing = await h.get(
      `/properties/${a.p1}/amenities/${am.id}/photos/0196f000-0000-7000-8000-000000000002/download-url`,
      a.pm.accessToken,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: a consumer may read the link of a photo of a bookable amenity; a hidden amenity is 404 for the consumer', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Photo Court M');
    const { up } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    const hidden = await h.patch(`/properties/${a.p1}/amenities/${am.id}`, a.pm.accessToken, {
      status: 'hidden',
      version: am.version + 1,
    });
    expect(hidden.status).toBe(200);
    const denied = await h.get(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.photoId}/download-url`,
      a.consumer.accessToken,
    );
    expect(denied.status).toBe(404);
  });
});

describe('@isolation NFR-08 amenity photos: other tenants and other properties get 404', () => {
  it('NFR-08: another tenant admin gets 404 on upload, confirm, order and download (attempts logged)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Isolation Court');
    const other = await uploadUrl(b.admin.accessToken, a.p1, am.id);
    expect(other.status).toBe(404);
    expect(other.body.error.code).toBe('NOT_FOUND');

    const { up } = await uploadAndConfirm(a.pm.accessToken, a.p1, am.id, am.version);
    const confirm = await h.post(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.photoId}/confirm`,
      b.admin.accessToken,
      {
        version: am.version + 1,
        contentType: 'image/jpeg',
      },
    );
    expect(confirm.status).toBe(404);
    const order = await h.put(`/properties/${a.p1}/amenities/${am.id}/photos`, b.admin.accessToken, {
      photos: [],
      version: am.version + 2,
    });
    expect(order.status).toBe(404);
    const link = await h.get(
      `/properties/${a.p1}/amenities/${am.id}/photos/${up.photoId}/download-url`,
      b.admin.accessToken,
    );
    expect(link.status).toBe(404);

    const logged = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [b.admin.userId]);
    expect(logged.length).toBeGreaterThan(0);
  });

  it('NFR-08: a manager of the club property cannot upload to an amenity of the green meadows property (404)', async () => {
    const am = await createAmenity(a.pm.accessToken, a.p1, 'Isolation Court Two');
    const res = await uploadUrl(a.pm2.accessToken, a.p1, am.id);
    expect(res.status).toBe(404);
  });
});
