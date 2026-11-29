import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import {
  AllocationPreviewQuery,
  AllocationPreviewView,
  PaymentDetailView,
  PaymentList,
  PaymentListQuery,
  PaymentView,
} from './receivables-payments';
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
  it('PAY-03: the staff payment detail may carry the gateway order and payment ids (null offline); only the detail schema has the field', () => {
    const base = examples.getPayment.response;
    expect(PaymentDetailView.safeParse(base).success).toBe(true);
    expect(PaymentDetailView.safeParse({ ...base, gateway: null }).success).toBe(true);
    const online = {
      ...base,
      channel: 'online',
      mode: 'online',
      gateway: { orderId: 'order_SYNTH0000001', paymentId: 'pay_SYNTH0000001', captureReview: null },
    };
    const parsed = PaymentDetailView.safeParse(online);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(PaymentDetailView.safeParse({ ...online, gateway: { ...online.gateway, paymentId: null } }).success).toBe(
      true,
    );
    const schema = doc.components.schemas.PaymentDetail!;
    expect(Object.keys(schema.properties ?? {})).toContain('gateway');
    expect(schema.required ?? []).not.toContain('gateway');
    expect(Object.keys(doc.components.schemas.ConsumerPayment!.properties ?? {})).not.toContain('gateway');
  });
});

/**
 * I5 slice 8 fix pass (architect m2 to m5, contract-tester D3, coordinator default Q5): the gateway block only on the staff
 * detail schema; the payment list filters waiting reversal requests on the server; the preview query parses the amount as digits
 * only, accepts the API-08 read parameters and, given the mode and date, says whether the payment would wait for approval.
 */
describe('PAY-03 / architect m2 the gateway block is on the detail schema only', () => {
  it('PAY-03 / BR-PAY-09: a list item and the Payment schema have no gateway field; GET payment answers PaymentDetail', () => {
    expect(Object.keys(doc.components.schemas.Payment!.properties ?? {})).not.toContain('gateway');
    expect(Object.keys(PaymentView.shape)).not.toContain('gateway');
    expect(Object.keys(PaymentList.shape.items.element.shape)).not.toContain('gateway');
    expect(route('getPayment').response).toBe(PaymentDetailView);
    const keys = Object.keys(PaymentDetailView.shape);
    expect(keys).toEqual(expect.arrayContaining([...Object.keys(PaymentView.shape), 'gateway']));
  });
});

describe('PAY-07 / OQ-07 the reversal queue filter on GET .../payments (coordinator default Q5)', () => {
  it('PAY-07: reversalRequest=pending is accepted, any other value refused; the parameter is documented and optional', () => {
    expect(PaymentListQuery.safeParse({ reversalRequest: 'pending' }).success).toBe(true);
    expect(PaymentListQuery.safeParse({}).success).toBe(true);
    for (const v of ['approved', 'PENDING', '', 'true'])
      expect(PaymentListQuery.safeParse({ reversalRequest: v }).success, v).toBe(false);
    const params = doc.paths['/api/v1/properties/{propertyId}/payments']!.get!.parameters!;
    const p = params.find((x) => x.in === 'query' && x.name === 'reversalRequest');
    expect(p).toBeDefined();
    expect(p?.required ?? false).toBe(false);
  });
});

describe('PAY-06 / architect m4 / contract-tester D3 the preview query', () => {
  it('PAY-06 / BR-MNY-01: the amount is digits only before conversion: exponent, hex, padded, signed or fractional values are refused', () => {
    for (const amountMinor of ['1e3', '0x10', ' 100 ', '100 ', '0100', '+100', '1_000', '1,000', '１００'])
      expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor }).success, amountMinor).toBe(false);
    const ok = AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '9007199254740991' });
    expect(ok.success).toBe(true);
    expect(ok.data?.amountMinor).toBe(9007199254740991);
    expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '9007199254740992' }).success).toBe(
      false,
    );
  });

  it('API-08: fields and include are accepted; an unknown parameter is still refused', () => {
    expect(
      AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '100', fields: 'invoices', include: 'x' })
        .success,
    ).toBe(true);
    expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '100', other: 'x' }).success).toBe(
      false,
    );
    const names = doc.paths[
      '/api/v1/properties/{propertyId}/payments/offline/allocation-preview'
    ]!.get!.parameters!.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['fields', 'include', 'mode', 'paymentDate']));
  });

  it('BR-PAY-06 / BR-PAY-07 (architect m5): the mode and payment date are optional; the answer says which approvals the payment would wait for, or null when it cannot tell', () => {
    expect(
      AllocationPreviewQuery.safeParse({
        accountId: ACCOUNT,
        amountMinor: '100',
        mode: 'cash',
        paymentDate: '2026-04-01',
      }).success,
    ).toBe(true);
    expect(AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '100', mode: 'online' }).success).toBe(
      false,
    );
    expect(
      AllocationPreviewQuery.safeParse({ accountId: ACCOUNT, amountMinor: '100', paymentDate: '2026-02-30' }).success,
    ).toBe(false);
    const base = examples.previewOfflineAllocation.response;
    expect(AllocationPreviewView.safeParse({ ...base, approvalsRequired: ['cash_limit', 'backdate'] }).success).toBe(
      true,
    );
    expect(AllocationPreviewView.safeParse({ ...base, approvalsRequired: null }).success).toBe(true);
    expect(AllocationPreviewView.safeParse({ ...base, approvalsRequired: ['reversal'] }).success).toBe(false);
    expect(doc.components.schemas.OfflineAllocationPreview!.required).toContain('approvalsRequired');
  });
});
