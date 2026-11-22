import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { I3_OPERATIONS } from './routes';

/**
 * C1 and C2 (I3 review): every bookings and amenity operation documents its stable error codes per status, and carries
 * request and response media-type examples that the generator writes into the OpenAPI document. The examples are
 * checked against the operation's own Zod schemas, so a drifting example fails here.
 */
const doc = generateOpenApiDocument('0.0.0-test');
type Media = { example?: unknown; schema?: unknown };
type OpenApiOp = {
  responses?: Record<string, { description?: string; content?: Record<string, Media> }>;
  requestBody?: { content?: Record<string, Media> };
};
const opOf = (path: string, method: string): OpenApiOp =>
  (doc.paths?.[`${API_BASE_PATH}${path}`] as Record<string, OpenApiOp>)[method]!;

describe('C1 bookings error codes are documented per operation', () => {
  it.each(I3_OPERATIONS.map((r) => [r.operationId, r] as const))(
    '%s documents its codes on the status they answer',
    (_id, route) => {
      const codes = route.codes ?? {};
      expect(Object.keys(codes).length, `${route.operationId} has no codes`).toBeGreaterThan(0);
      const op = opOf(route.path, route.method);
      for (const [status, list] of Object.entries(codes)) {
        const response = op.responses?.[status];
        expect(response, `${route.operationId} ${status}`).toBeDefined();
        for (const code of list) {
          expect(code).toMatch(/^[A-Z][A-Z0-9_]+$/);
          expect(response!.description, `${route.operationId} ${status} ${code}`).toContain(code);
        }
      }
    },
  );

  it('C1: idempotent writes document the Idempotency-Key codes (400, 409, 422)', () => {
    for (const route of I3_OPERATIONS.filter((r) => r.idempotent)) {
      const op = opOf(route.path, route.method);
      expect(op.responses?.['400']?.description, route.operationId).toContain('IDEMPOTENCY_KEY_REQUIRED');
      expect(op.responses?.['409']?.description, route.operationId).toContain('IDEMPOTENCY_IN_PROGRESS');
      expect(op.responses?.['422']?.description, route.operationId).toContain('IDEMPOTENCY_KEY_REUSED');
    }
  });

  it('C1: the bookings operations list the stable business codes they can return', () => {
    const create = I3_OPERATIONS.find((r) => r.operationId === 'createBooking')!;
    expect(create.codes?.[409]).toEqual(expect.arrayContaining(['BOOKING_SLOT_TAKEN', 'TERMS_CHANGED']));
    expect(create.codes?.[422]).toEqual(
      expect.arrayContaining(['CAPACITY_EXCEEDED', 'BOOKING_LIMIT_REACHED', 'PAID_BOOKING_NOT_AVAILABLE']),
    );
    expect(create.codes?.[400]).toEqual(expect.arrayContaining(['TERMS_NOT_ACCEPTED']));
    const schedule = I3_OPERATIONS.find((r) => r.operationId === 'setAmenitySchedule')!;
    expect(schedule.codes?.[409]).toEqual(['VERSION_CONFLICT']);
  });
});

describe('C2 media-type examples for every I3 operation', () => {
  it.each(I3_OPERATIONS.map((r) => [r.operationId, r] as const))(
    '%s has request and response examples that match the schemas',
    (_id, route) => {
      expect(route.examples?.response, `${route.operationId} response example`).toBeDefined();
      const op = opOf(route.path, route.method);
      const success = op.responses?.[String(route.status ?? 200)];
      expect(success?.content?.['application/json']?.example).toEqual(route.examples!.response);
      expect(route.response.safeParse(route.examples!.response).success, `${route.operationId} response`).toBe(true);

      if (route.body) {
        expect(route.examples?.request, `${route.operationId} request example`).toBeDefined();
        expect(op.requestBody?.content?.['application/json']?.example).toEqual(route.examples!.request);
        expect(route.body.safeParse(route.examples!.request).success, `${route.operationId} request`).toBe(true);
      }
    },
  );

  it('C2: every documented error status carries an error envelope example whose code is one of the documented codes', () => {
    for (const route of I3_OPERATIONS) {
      const op = opOf(route.path, route.method);
      for (const [status, list] of Object.entries(route.codes ?? {})) {
        const media = op.responses?.[status]?.content?.['application/json'];
        const example = media?.example as { error?: { code?: string; requestId?: string } } | undefined;
        expect(example?.error?.code, `${route.operationId} ${status}`).toBeDefined();
        expect(list).toContain(example!.error!.code);
        expect(example!.error!.requestId).toBeTruthy();
      }
    }
  });
});
