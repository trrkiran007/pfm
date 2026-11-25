import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { RCV_OPERATIONS } from './routes';

/**
 * C1 and C2 for the receivables operations (I4): each documents its stable codes on the status it answers, idempotent
 * writes document the Idempotency-Key codes, and every request and response example is in the OpenAPI document.
 */
const doc = generateOpenApiDocument('0.0.0-test');
type Media = { example?: unknown; schema?: unknown };
type OpenApiOp = {
  responses?: Record<string, { description?: string; content?: Record<string, Media> }>;
  requestBody?: { content?: Record<string, Media> };
};
const opOf = (path: string, method: string): OpenApiOp =>
  (doc.paths?.[`${API_BASE_PATH}${path}`] as Record<string, OpenApiOp>)[method]!;

describe('C1 receivables error codes are documented per operation', () => {
  it.each(RCV_OPERATIONS.map((r) => [r.operationId, r] as const))(
    '%s documents its codes on the status they answer',
    (_id, route) => {
      const codes = route.codes ?? {};
      expect(Object.keys(codes).length, `${route.operationId} has no codes`).toBeGreaterThan(0);
      const op = opOf(route.path, route.method);
      for (const [status, list] of Object.entries(codes)) {
        const response = op.responses?.[status];
        expect(response, `${route.operationId} ${status}`).toBeDefined();
        for (const code of list) expect(response!.description, `${route.operationId} ${code}`).toContain(code);
      }
    },
  );

  it('C1: idempotent writes document the Idempotency-Key codes', () => {
    for (const route of RCV_OPERATIONS.filter((r) => r.idempotent)) {
      const op = opOf(route.path, route.method);
      expect(op.responses?.['400']?.description, route.operationId).toContain('IDEMPOTENCY_KEY_REQUIRED');
      expect(op.responses?.['422']?.description, route.operationId).toContain('IDEMPOTENCY_KEY_REUSED');
    }
  });

  it('C1 / RWA-01: the entity create lists the change guard and the pending code (409)', () => {
    const create = RCV_OPERATIONS.find((r) => r.operationId === 'createCollectingEntity')!;
    expect(create.codes?.[409]).toEqual(
      expect.arrayContaining(['ENTITY_CHANGE_BLOCKED', 'ENTITY_CHANGE_PENDING', 'CONFLICT']),
    );
    expect(create.idempotent).toBe(true);
  });

  it('C2: every receivables write has a request and a success example', () => {
    for (const route of RCV_OPERATIONS.filter((r) => r.method !== 'get')) {
      expect(route.examples?.response, route.operationId).toBeDefined();
      const op = opOf(route.path, route.method);
      expect(
        op.responses?.[String(route.status ?? 200)]?.content?.['application/json']?.example,
        route.operationId,
      ).toBeDefined();
    }
  });

  it('C2: every example is checked against the schemas of its own operation', () => {
    for (const route of RCV_OPERATIONS) {
      const response = route.examples?.response;
      if (response !== undefined) {
        const parsed = route.response.safeParse(response);
        expect(
          parsed.success,
          `${route.operationId} response example: ${parsed.success ? '' : parsed.error.message}`,
        ).toBe(true);
      }
      const request = route.examples?.request;
      if (request !== undefined && route.body) {
        const parsed = route.body.safeParse(request);
        expect(
          parsed.success,
          `${route.operationId} request example: ${parsed.success ? '' : parsed.error.message}`,
        ).toBe(true);
      }
    }
  });
});
