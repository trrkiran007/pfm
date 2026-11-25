import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from './openapi-registry';
import { codesOf, V1_ROUTES } from './v1/routes';

/** OQ-53 verification of the affected-bookings contract: route, schemas, examples and the generated document. */
const PATH = '/properties/{propertyId}/amenities/{amenityId}/blackouts/{blackoutId}/affected-bookings';
const route = V1_ROUTES.find((r) => r.operationId === 'listBlackoutAffectedBookings')!;
const UUID = '0195f3a0-0000-7000-8000-000000000001';

describe('OQ-53 affected-bookings contract', () => {
  it('OQ-53: the route is a read-only GET under the amenity blackout, tagged with AMN-03 and BKG-09, and needs a token', () => {
    expect(route).toBeDefined();
    expect([route.method, route.path, route.auth]).toEqual(['get', PATH, true]);
    expect(route.requirements).toEqual(expect.arrayContaining(['AMN-03', 'BKG-09']));
    expect(route.body).toBeUndefined();
    expect(route.idempotent).toBeFalsy();
    expect(route.errors).toEqual(expect.arrayContaining([400, 403, 404]));
  });

  it('OQ-53: path ids are UUIDs and nothing else; a booking number or free text is refused', () => {
    const ok = route.params!.safeParse({ propertyId: UUID, amenityId: UUID, blackoutId: UUID });
    expect(ok.success).toBe(true);
    expect(route.params!.safeParse({ propertyId: UUID, amenityId: UUID, blackoutId: 'B-0001' }).success).toBe(false);
    expect(route.params!.safeParse({ propertyId: UUID, amenityId: UUID }).success).toBe(false);
  });

  it('OQ-53: the query is limit (1 to 200, default 50) and cursor (at most 500 characters)', () => {
    const q = route.query!;
    expect(q.parse({})).toEqual({ limit: 50 });
    expect(q.parse({ limit: '200', cursor: 'abc' })).toEqual({ limit: 200, cursor: 'abc' });
    for (const bad of [
      { limit: '0' },
      { limit: '201' },
      { limit: '1.5' },
      { limit: 'x' },
      { cursor: 'x'.repeat(501) },
    ]) {
      expect(q.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('OQ-53: the documented example conforms to the response schema and lists a slot-blocking booking', () => {
    const example = route.examples?.response as { items: { status: string }[]; pageInfo: unknown };
    expect(example).toBeDefined();
    const parsed = route.response.safeParse(example);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
    expect(example.items.length).toBeGreaterThan(0);
    for (const item of example.items) {
      expect(['held', 'pending_approval', 'confirmed', 'checked_in']).toContain(item.status);
    }
    expect(example.pageInfo).toBeDefined();
  });

  it('OQ-53: the response is the same BookingPage connection shape as the booking list', () => {
    const list = V1_ROUTES.find((r) => r.operationId === 'listBookings')!;
    expect(route.response).toBe(list.response);
  });

  it('OQ-53: documented error codes cover 400, 403 and 404 and only those business codes', () => {
    const codes = codesOf(route);
    expect(codes[400]).toEqual(['VALIDATION_FAILED']);
    expect(codes[403]).toEqual(expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']));
    expect(codes[404]).toEqual(['NOT_FOUND']);
    expect(Object.keys(codes).map(Number).sort()).toEqual([400, 403, 404]);
  });

  it('OQ-53: the generated document has the operation with three path parameters, limit, cursor, fields, include (API-08) and the example', () => {
    const doc = generateOpenApiDocument('0.0.0-test');
    const item = (doc.paths as Record<string, Record<string, unknown>>)[`/api/v1${PATH}`];
    expect(item).toBeDefined();
    expect(Object.keys(item!)).toEqual(['get']);
    const op = item!.get as {
      operationId: string;
      parameters: { name: string; in: string; required?: boolean }[];
      requestBody?: unknown;
      responses: Record<string, { content?: { 'application/json': { example?: unknown } } }>;
    };
    expect(op.operationId).toBe('listBlackoutAffectedBookings');
    expect(op.requestBody).toBeUndefined();
    const named = (where: string) =>
      op.parameters
        .filter((p) => p.in === where)
        .map((p) => p.name)
        .filter((n) => !n.startsWith('x-'));
    expect(named('path')).toEqual(['propertyId', 'amenityId', 'blackoutId']);
    expect(named('query')).toEqual(['limit', 'cursor', 'fields', 'include']);
    expect(op.parameters.filter((p) => p.in === 'path').every((p) => p.required)).toBe(true);
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '401', '403', '404']));
    expect(op.responses['200']!.content!['application/json'].example).toEqual(route.examples!.response);
  });
});
