import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { CollectingEntityView } from './receivables';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 3 fix pass 2, contracts (owner rulings OQ-135 and OQ-136 of 2026-11-27): the instrument upload requires an
 * Idempotency-Key; the cheque-status route no longer documents the codes it cannot produce; an entity edit that removes the
 * tax registration under a taxed bounce charge head answers a `bounceChargeNotPostable` warning (additive).
 */
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const ID = '0195f3a0-0000-7000-8000-000000000001';
type Op = { parameters?: { name: string; in: string; required?: boolean }[] };
const paths = generateOpenApiDocument('0.0.0-test').paths as unknown as Record<string, Record<string, Op>>;

describe('OQ-135 the instrument upload requires an Idempotency-Key', () => {
  it('OQ-135: the route documents the required header and the idempotency codes (400 required/invalid, 409, 422 reused)', () => {
    const r = route('requestPaymentInstrumentUpload');
    expect(r.idempotent).toBe(true);
    const codes = codesOf(r);
    expect(codes[400]).toEqual(expect.arrayContaining(['IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_KEY_INVALID']));
    expect(codes[409]).toEqual(['IDEMPOTENCY_IN_PROGRESS']);
    expect(codes[422]).toEqual(expect.arrayContaining(['IDEMPOTENCY_KEY_REUSED']));
    expect(r.errors).toEqual(expect.arrayContaining([400, 403, 404, 409, 422, 429]));
    expect(r.description ?? '').not.toMatch(/optional Idempotency-Key/i);
    expect(r.description ?? '').toMatch(/OQ-135/);
    const op = paths[`${API_BASE_PATH}/properties/{propertyId}/payments/instrument-uploads`]!.post!;
    const header = op.parameters!.find((p) => p.name === 'idempotency-key');
    expect(header).toMatchObject({ in: 'header', required: true });
  });
});

describe('OQ-136 (a) the cheque-status codes it can produce', () => {
  it('OQ-136: NO_COLLECTING_ENTITY and ENTITY_CHANGE_PENDING are no longer documented on cheque-status', () => {
    const codes = Object.values(codesOf(route('changeChequeStatus'))).flat();
    expect(codes).not.toContain('NO_COLLECTING_ENTITY');
    expect(codes).not.toContain('ENTITY_CHANGE_PENDING');
    // the codes the route does answer stay documented
    expect(codes).toEqual(
      expect.arrayContaining(['INVALID_STATE', 'VERSION_CONFLICT', 'PROPERTY_ARCHIVED', 'MODULE_DISABLED']),
    );
  });
});

describe('OQ-136 (b) the bounceChargeNotPostable warning on an entity edit', () => {
  const entity = {
    id: ID,
    propertyId: ID,
    legalName: 'Synthetic Maintenance Trust',
    taxRegistration: null,
    effectiveFrom: '2026-11-01',
    effectiveTo: null,
    status: 'in_force',
    used: false,
    bank: {
      accountHolderName: 'Synthetic',
      accountNumberMasked: 'XXXXXXXX0001',
      ifsc: 'SYNT0000001',
      bankName: 'Synthetic Bank',
    },
    version: 2,
  };

  it('OQ-136: the entity view takes an optional warning naming the taxed bounce charge head; absent is the plain view', () => {
    const shape = CollectingEntityView.shape as Record<string, unknown>;
    expect(Object.keys(shape)).toContain('bounceChargeNotPostable');
    const warned = { ...entity, bounceChargeNotPostable: { chargeHeadId: ID } };
    expect(CollectingEntityView.safeParse(warned).success).toBe(true);
    expect(CollectingEntityView.safeParse({ ...entity, bounceChargeNotPostable: { chargeHeadId: 'x' } }).success).toBe(
      false,
    );
  });

  it('OQ-136: the entity edit route documents the warning (OQ-136) and keeps its statuses', () => {
    const r = route('updateCollectingEntity');
    expect(r.description ?? '').toMatch(/bounceChargeNotPostable/);
    expect(r.description ?? '').toMatch(/OQ-136/);
    expect(r.errors).toEqual([400, 403, 404, 409]);
  });
});
