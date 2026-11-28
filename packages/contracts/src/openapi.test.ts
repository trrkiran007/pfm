import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from './openapi-registry';

type Op = { operationId?: string; parameters?: Array<{ name: string; in: string }> };

describe('API-03 generated OpenAPI document', () => {
  const doc = generateOpenApiDocument('0.0.0-test');
  const ops = Object.entries(doc.paths ?? {}).flatMap(([path, item]) =>
    Object.entries(item as Record<string, Op>)
      .filter(([m]) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))
      .map(([method, op]) => ({ path, method, op })),
  );

  it('API-03: contains health operations with stable operationIds', () => {
    const ids = ops.map((o) => o.op.operationId);
    expect(ids).toContain('getHealth');
    expect(ids).toContain('getReadiness');
    expect(doc.paths?.['/api/v1/health']).toBeDefined();
    expect(doc.paths?.['/api/v1/health/ready']).toBeDefined();
  });

  it('API-03: operationIds are unique', () => {
    const ids = ops.map((o) => o.op.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('ADR-0008: no path or query parameter is named like a document number', () => {
    const forbidden = /(invoice|receipt|document|doc)[-_]?(no|number|num)\b|^(invoiceNo|receiptNo|docNo|number)$/i;
    for (const { path, op } of ops) {
      for (const seg of path.match(/\{([^}]+)\}/g) ?? []) expect(seg, path).not.toMatch(forbidden);
      for (const p of op.parameters ?? []) {
        // N1: the staff list of invoices takes the exact `number` query, and nothing else of that name; OQ-116: so does the
        // staff list of receipts (never /me/receipts).
        const exactNumber =
          p.in === 'query' &&
          p.name === 'number' &&
          (/\/invoices$/.test(path) || /\/properties\/\{propertyId\}\/receipts$/.test(path));
        if ((p.in === 'path' || p.in === 'query') && !exactNumber) expect(p.name, path).not.toMatch(forbidden);
      }
    }
  });
});
