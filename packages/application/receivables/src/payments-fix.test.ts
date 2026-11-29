import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { PaymentService, referenceKeyOf, type ReceiptTokenIssuer } from './payments';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 2 fix pass, application (OQ-125 / F11, architect M4 / F4): the duplicate-reference key a record compares, and the
 * confirmation's allocation override checked before any transaction opens. The in-transaction parts are proved over
 * PostgreSQL (packages/infrastructure/receivables/test/payments-fix.int.test.ts and apps/api/test).
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const actor = (grants: Pick<Grant, 'role' | 'propertyId'>[]): Actor => ({
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: grants.map((g) => ({ ...g, tenantId: TENANT })),
});
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000e1';
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };

describe('OQ-125 / PAY-04 the duplicate bank reference key', () => {
  it('OQ-125: a non-cash reference is compared trimmed and case-insensitively', () => {
    expect(referenceKeyOf('upi', '  UTR-Synth-0001 ')).toBe('utr-synth-0001');
    expect(referenceKeyOf('bank_transfer', 'utr-synth-0001')).toBe('utr-synth-0001');
    expect(referenceKeyOf('demand_draft', 'DD 42')).toBe('dd 42');
  });

  it('OQ-125: cash is exempt, and no reference has no key', () => {
    expect(referenceKeyOf('cash', 'CASH-001')).toBeNull();
    expect(referenceKeyOf('upi', null)).toBeNull();
    expect(referenceKeyOf('upi', '   ')).toBeNull();
  });
});

describe('architect M4 / PAY-06 the confirmation allocation override, before any transaction', () => {
  it('M4: an override listing an invoice twice or a non-positive amount is VALIDATION_FAILED with no transaction', async () => {
    for (const allocation of [
      [
        { invoiceId: INVOICE, amountMinor: 100n },
        { invoiceId: INVOICE, amountMinor: 1n },
      ],
      [{ invoiceId: INVOICE, amountMinor: 0n }],
      [],
    ]) {
      const fake = new FakeReceivables();
      const svc = new PaymentService(fake.deps(), tokens, facts);
      const r = await svc.confirm(
        actor([{ role: 'ACCOUNTANT', propertyId: PROPERTY }]),
        PROPERTY,
        PAYMENT,
        { version: 1, allocation },
        { key: 'k-confirm-0001', requestHash: 'h' },
        META,
      );
      expect(
        r.ok,
        JSON.stringify(allocation, (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
      ).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });
});
