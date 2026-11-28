import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { AllocationPreviewQuery, AllocationPreviewView, PaymentView } from './receivables-payments';
import { examples } from './receivables-payments-docs';
import { codesOf, V1_ROUTES } from './routes';

/**
 * I5 slice 8 contracts (PAY-04, PAY-06, BR-PAY-04, API-04; I5.md Web; slice 4 record "staff payment detail showing gateway ids"):
 * the two additive changes the web needs. The record screen shows the server's allocation of an amount before it is recorded
 * (`GET .../payments/offline/allocation-preview`, read only, nothing written); the staff payment detail names the gateway order
 * and payment ids of an online payment (never on a list, never under /me).
 */
const route = (operationId: string) => {
  const r = V1_ROUTES.find((x) => x.operationId === operationId);
  if (!r) throw new Error(`no route ${operationId}`);
  return r;
};
const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
  paths: Record<string, Record<string, { parameters?: { name: string; in: string; required?: boolean }[] }>>;
  components: { schemas: Record<string, { properties?: Record<string, unknown>; required?: string[] }> };
};
const ACCOUNT = '0196f4e0-7777-7fff-8aaa-000000000020';

describe('PAY-06 the allocation preview route', () => {
  it('PAY-06 / API-04: a staff GET under the property (never /me or public), documented with 400, 403, 404 and 422', () => {
    const r = route('previewOfflineAllocation');
    expect(r).toMatchObject({
      method: 'get',
      path: '/properties/{propertyId}/payments/offline/allocation-preview',
      auth: true,
    });
    expect(r.idempotent ?? false).toBe(false);
    const codes = codesOf(r);
    expect(codes[400]).toContain('VALIDATION_FAILED');
    expect(codes[403]).toEqual(expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']));
    expect(codes[404]).toContain('NOT_FOUND');
    expect(codes[422]).toContain('PROPERTY_ARCHIVED');
    const params = doc.paths['/api/v1/properties/{propertyId}/payments/offline/allocation-preview']!.get!.parameters!;
    const query = params.filter((p) => p.in === 'query');
    expect(query.find((p) => p.name === 'accountId')?.required).toBe(true);
    expect(query.find((p) => p.name === 'amountMinor')?.required).toBe(true);
    expect(V1_ROUTES.some((x) => x.path.startsWith('/me/') && /allocation/.test(x.path))).toBe(false);
  });

  it('PAY-06: the query takes an account id and a positive whole amount of paise; anything else is refused', () => {
    expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '150000' }).success).toBe(true);
    for (const amountMinor of ['0', '-1', '1.5', 'abc', '', String(Number.MAX_SAFE_INTEGER + 2)]) {
      expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor }).success, amountMinor).toBe(false);
    }
    expect(AllocationPreviewQuery.safeParse({ amountMinor: '100' }).success).toBe(false);
    expect(AllocationPreviewQuery.safeParse({ accountId: 'not-a-uuid', amountMinor: '100' }).success).toBe(false);
    expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '100', other: 'x' }).success).toBe(
      false,
    );
  });

  it('PAY-06 / BR-MNY-01: the answer is integer paise per open invoice, the allocated total and the advance; the example parses', () => {
    const parsed = AllocationPreviewView.safeParse(examples.previewOfflineAllocation.response);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    const schema = doc.components.schemas.OfflineAllocationPreview!;
    expect(schema.required).toEqual(
      expect.arrayContaining(['accountId', 'amountMinor', 'currency', 'invoices', 'allocatedMinor', 'advanceMinor']),
    );
    expect(
      AllocationPreviewView.safeParse({ ...examples.previewOfflineAllocation.response, allocatedMinor: 1.5 }).success,
    ).toBe(false);
  });
});

describe('PAY-01 / PAY-03 the gateway ids on the staff payment detail', () => {
  it('PAY-03: the payment view may carry the gateway order and payment ids (null offline); the field is optional, so a list may leave it out', () => {
    const base = examples.getPayment.response;
    expect(PaymentView.safeParse(base).success).toBe(true);
    expect(PaymentView.safeParse({ ...base, gateway: null }).success).toBe(true);
    const online = {
      ...base,
      channel: 'online',
      mode: 'online',
      gateway: { orderId: 'order_SYNTH0000001', paymentId: 'pay_SYNTH0000001', captureReview: null },
    };
    const parsed = PaymentView.safeParse(online);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(PaymentView.safeParse({ ...online, gateway: { ...online.gateway, paymentId: null } }).success).toBe(true);
    const schema = doc.components.schemas.Payment!;
    expect(Object.keys(schema.properties ?? {})).toContain('gateway');
    expect(schema.required ?? []).not.toContain('gateway');
    expect(Object.keys(doc.components.schemas.ConsumerPayment!.properties ?? {})).not.toContain('gateway');
  });
});
