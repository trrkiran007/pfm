import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { succeededPayload } from './payment-money';
import {
  instrumentUploadKeyOf,
  PaymentService,
  type InstrumentUploadSigner,
  type ReceiptTokenIssuer,
  type RecordOfflinePaymentInput,
} from './payments';
import type { AccountRow, PaymentRow } from './ports';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 3 fix pass, application (OQ-128, OQ-131, PAY-04, PAY-05, API-07, OQ-119, architect M3, m6, m7): the refusals the fix
 * adds before any transaction opens (the bounce waiver, the stored instrument photo, the upload limiter) and the
 * `payment.succeeded.v1` payload with its realisation marker and posting date. The postings are proved over PostgreSQL.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const actor = (role: Grant['role']): Actor => ({
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY }],
});
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000c1';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const UPLOAD = '0195f3a0-0000-7000-8000-0000000000b9';
const KEY = instrumentUploadKeyOf(TENANT, PROPERTY, UPLOAD);
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const idem = { key: 'k-fix-0001', requestHash: 'h1' };

function service(
  stored: { contentType: string; sizeBytes: number } | null,
  opts: { allowed?: boolean; inspect?: boolean } = {},
) {
  const fake = new FakeReceivables();
  const seen: { inspected: string[]; signed: number } = { inspected: [], signed: 0 };
  const uploads: InstrumentUploadSigner = {
    presignUpload: async (i) => {
      seen.signed += 1;
      return { url: `https://uploads.invalid/${i.key}`, fields: {}, expiresAt: '2026-11-26T10:10:00.000Z' };
    },
    ...(opts.inspect === false
      ? {}
      : {
          inspectObject: async (key: string) => {
            seen.inspected.push(key);
            return stored;
          },
        }),
  };
  const deps = { ...fake.deps(), numberLookups: { hit: async () => ({ allowed: opts.allowed ?? true }) } };
  return { fake, seen, svc: new PaymentService(deps, tokens, facts, uploads) };
}

const cheque = (over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: ACCOUNT,
  mode: 'cheque',
  amountMinor: 150_000n,
  paymentDate: '2026-11-20' as LocalDate,
  reference: null,
  bankName: 'Synthetic Test Bank',
  allocations: null,
  chequeNumber: '000123',
  chequeDate: '2026-11-19' as LocalDate,
  instrumentUploadKey: KEY,
  ...over,
});

describe('OQ-131 the bounce waiver: the refusals before any transaction', () => {
  it('OQ-131: waiveCharge is a boolean, and only a bounce takes it (VALIDATION_FAILED on waiveCharge, no transaction)', async () => {
    for (const over of [
      { status: 'bounced', reason: 'Funds insufficient', waiveCharge: 'yes' },
      { status: 'bounced', reason: 'Funds insufficient', waiveCharge: 1 },
      { status: 'deposited', waiveCharge: true },
      { status: 'cleared', waiveCharge: false },
    ]) {
      const { fake, svc } = service(null);
      const r = await svc.chequeStatus(
        actor('ACCOUNTANT'),
        PROPERTY,
        PAYMENT,
        { version: 1, date: '2026-11-21', ...over },
        idem,
        META,
      );
      expect(r.ok, JSON.stringify(over)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details)).toContain('waiveCharge');
      }
      expect(fake.txRuns).toBe(0);
    }
  });
});

describe('OQ-119 / API-07 (architect m6) the instrument photo is checked in the store before a cheque is recorded', () => {
  it('API-07: a key with no stored object, a stored object of another type, an empty one or one over 5 MiB is VALIDATION_FAILED', async () => {
    for (const stored of [
      null,
      { contentType: 'image/gif', sizeBytes: 1_000 },
      { contentType: 'image/jpeg', sizeBytes: 0 },
      { contentType: 'image/jpeg', sizeBytes: 5 * 1024 * 1024 + 1 },
    ]) {
      const { fake, seen, svc } = service(stored);
      const r = await svc.recordOffline(actor('ACCOUNTANT'), PROPERTY, cheque(), idem, META);
      expect(r.ok, JSON.stringify(stored)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details)).toContain('instrumentUploadKey');
      }
      expect(seen.inspected).toEqual([KEY]);
      expect(fake.txRuns).toBe(0);
    }
  });

  it('API-07: without a store to inspect, a key is refused (fail closed)', async () => {
    const { fake, svc } = service(null, { inspect: false });
    const r = await svc.recordOffline(actor('ACCOUNTANT'), PROPERTY, cheque(), idem, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.txRuns).toBe(0);
  });
});

describe('OQ-119 / API-07 (contract-tester gap 4) the instrument upload is limited', () => {
  it('API-07: past the per-user limit the upload is RATE_LIMITED; nothing is recorded or signed', async () => {
    const { fake, seen, svc } = service(null, { allowed: false });
    const r = await svc.requestInstrumentUpload(actor('ACCOUNTANT'), PROPERTY, 'image/jpeg', META, idem);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('RATE_LIMITED');
    expect(fake.txRuns).toBe(0);
    expect(seen.signed).toBe(0);
  });
});

describe('OQ-128 / ADR-0015 addendum F the payment.succeeded.v1 payload', () => {
  const payment = {
    id: PAYMENT,
    channel: 'offline',
    mode: 'cheque',
    state: 'received',
    paymentDate: '2026-11-20',
    amountMinor: 150_000n,
  } as unknown as PaymentRow;
  const account = { id: ACCOUNT } as AccountRow;
  const effects = { allocatedMinor: 118_000n, advanceMinor: 32_000n, invoices: [], ledger: null } as never;

  it('OQ-128: a cheque whose money took effect at received is subject to realisation and carries its posting date', () => {
    expect(succeededPayload(payment, account, 'e1', effects, 'r1', '2026-11-23' as LocalDate)).toMatchObject({
      realisation: 'subject_to_realisation',
      postedOn: '2026-11-23',
      paymentDate: '2026-11-20',
    });
  });

  it('OQ-128: a cleared cheque and a cash payment are final', () => {
    for (const p of [
      { ...payment, state: 'cleared' },
      { ...payment, mode: 'cash', state: 'success' },
    ] as PaymentRow[])
      expect(succeededPayload(p, account, 'e1', effects, 'r1', '2026-11-23' as LocalDate).realisation).toBe('final');
  });
});
