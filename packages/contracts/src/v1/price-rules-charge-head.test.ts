import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { PriceRulesBody } from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 1 fix (AMN-04, OQ-208, F1, F2, F12): the price-rule write documents 422 CHARGE_HEAD_REQUIRED and says how an
 * absent and a null `chargeHeadId` differ (absent keeps the stored head, null clears it). The body accepts only a
 * lower-case UUID v7 head: uppercase, v4 and nil ids are 400 at the contract.
 */
const route = I3_OPERATIONS.find((r) => r.operationId === 'setAmenityPriceRules')!;
const doc = generateOpenApiDocument('0.0.0-test');
const op = (doc.paths?.[`${API_BASE_PATH}${route.path}`] as Record<string, { responses?: Record<string, unknown> }>)[
  route.method
]!;
const HEAD = '0196f3c0-5555-7aaa-8bbb-000000000005';
const body = (chargeHeadId: unknown) => ({ version: 1, basis: 'per_slot', standard: '100', chargeHeadId });

describe('AMN-04 / OQ-208 PUT price-rules documents the charge-head rules', () => {
  it('AMN-04 / OQ-208 / F1: 422 CHARGE_HEAD_REQUIRED is a documented code of the price-rule write', () => {
    expect(route.codes?.[422]).toEqual(['CHARGE_HEAD_REQUIRED']);
    const r422 = op.responses?.['422'] as { description?: string } | undefined;
    expect(r422?.description).toContain('CHARGE_HEAD_REQUIRED');
  });

  it('AMN-04 / OQ-208 / F2: the contract says absent keeps the stored head and null clears it', () => {
    const schema = doc.components?.schemas?.['AmenityPriceRules'] as
      { properties?: Record<string, { description?: string }> } | undefined;
    const description = schema?.properties?.['chargeHeadId']?.description ?? '';
    expect(description).toMatch(/absent keeps/i);
    expect(description).toMatch(/null clears/i);
    expect(description).toContain('CHARGE_HEAD_REQUIRED');
  });

  it.each([
    ['upper case', HEAD.toUpperCase()],
    ['a UUID v4', '3b241101-e2bb-4255-8caf-4136c566a962'],
    ['the nil UUID', '00000000-0000-0000-0000-000000000000'],
    ['not a UUID', 'head-1'],
  ])('AMN-04 / F12: a chargeHeadId that is %s is refused by the body schema', (_label, id) => {
    expect(PriceRulesBody.safeParse(body(id)).success).toBe(false);
  });

  it('AMN-04 / F2: the body keeps absent and null apart', () => {
    const absent = PriceRulesBody.parse({ version: 1, basis: 'per_slot', standard: '100' });
    expect('chargeHeadId' in absent).toBe(false);
    expect(PriceRulesBody.parse(body(null)).chargeHeadId).toBeNull();
    expect(PriceRulesBody.parse(body(HEAD)).chargeHeadId).toBe(HEAD);
  });
});
