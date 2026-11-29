import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { PatchPaymentSettingsBody, PaymentSettingsView } from './receivables';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 5 carry-ins, contracts. OQ-150: `onlineOrderValidityMinutes` is a payment setting (whole minutes, 15 to 10,080),
 * required in the view and optional in the patch (additive). OQ-151: the order routes no longer document 409
 * ENTITY_CHANGE_PENDING, which no order request can produce.
 */
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  components: { schemas: Record<string, { required?: string[]; properties: Record<string, Record<string, unknown>> }> };
};

const view = {
  partialPaymentsEnabled: false,
  partialMinimumMinor: null,
  creditOnReceipt: false,
  frontDeskCashLimitMinor: 2000000,
  backdateLimitDays: 30,
  bounceChargeHeadId: null,
  bounceChargeMinor: null,
  onlineOrderValidityMinutes: 1440,
  version: 1,
};

describe('OQ-150 the order validity window in the payment settings contract', () => {
  it('OQ-150: the view requires onlineOrderValidityMinutes, an integer from 15 to 10,080', () => {
    expect(PaymentSettingsView.safeParse(view).success).toBe(true);
    const { onlineOrderValidityMinutes: _omitted, ...without } = view;
    expect(PaymentSettingsView.safeParse(without).success).toBe(false);
    const schema = doc.components.schemas['PaymentSettings']!;
    expect(schema.required).toContain('onlineOrderValidityMinutes');
    expect(schema.properties['onlineOrderValidityMinutes']).toMatchObject({
      type: 'integer',
      minimum: 15,
      maximum: 10080,
    });
  });

  it('OQ-150: the patch takes it optionally; 14, 10,081, a fraction, null or a string are refused', () => {
    for (const ok of [15, 1440, 10_080])
      expect(PatchPaymentSettingsBody.safeParse({ version: 1, onlineOrderValidityMinutes: ok }).success).toBe(true);
    for (const bad of [14, 10_081, 1.5, null, '60'])
      expect(
        PatchPaymentSettingsBody.safeParse({ version: 1, onlineOrderValidityMinutes: bad }).success,
        String(bad),
      ).toBe(false);
    expect(doc.components.schemas['PatchPaymentSettings']!.required ?? []).not.toContain('onlineOrderValidityMinutes');
  });
});

describe('OQ-151 the order routes do not document ENTITY_CHANGE_PENDING', () => {
  it.each(['createOnlinePaymentOrder', 'payMyInvoice'])(
    'OQ-151: %s documents 409 INVALID_STATE, CONFLICT and the Idempotency-Key code only',
    (id) => {
      expect(codesOf(route(id))[409]).toEqual(['INVALID_STATE', 'CONFLICT', 'IDEMPOTENCY_IN_PROGRESS']);
      expect(route(id).path.startsWith('/')).toBe(true);
      expect(API_BASE_PATH).toBe('/api/v1');
    },
  );
});
