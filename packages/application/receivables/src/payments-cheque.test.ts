import type { Actor, Grant, LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  allocationInvoiceOf,
  INSTRUMENT_UPLOAD_MAX_BYTES,
  instrumentUploadKeyOf,
  parseInstrumentUploadKey,
  PaymentService,
  paymentView,
  receiptView,
  type InstrumentUploadSigner,
  type ReceiptTokenIssuer,
  type RecordOfflinePaymentInput,
} from './payments';
import type { ChequeStatusChangeRow, InvoiceRow, PaymentAllocationRow, PaymentRow, ReceiptRow } from './ports';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 3 application (PAY-04, PAY-05, BR-PAY-05, RCT-06, OQ-05, OQ-119, BR-ACC-01, ADR-0008, ADR-0011): the refusals the
 * cheque use cases decide before any transaction opens, the instrument upload key, and the pure views of a cheque and its
 * receipt. The postings themselves are proved over PostgreSQL (packages/infrastructure/receivables/test and apps/api/test).
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const actor = (grants: Pick<Grant, 'role' | 'propertyId'>[], userId = USER): Actor => ({
  userId,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: grants.map((g) => ({ ...g, tenantId: TENANT })),
});
const on = (role: Grant['role']) => actor([{ role, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY }]);

const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000c1';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000e1';
const UPLOAD = '0195f3a0-0000-7000-8000-0000000000b9';
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1, 2, 3), hmacKeyVersion: 1, sealed: Uint8Array.of(4), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const signed: { calls: number } = { calls: 0 };
const uploads: InstrumentUploadSigner = {
  presignUpload: async (i) => {
    signed.calls += 1;
    return { url: `https://uploads.invalid/${i.key}`, fields: { key: i.key }, expiresAt: '2026-11-26T10:10:00.000Z' };
  },
};

const chequeInput = (over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: ACCOUNT,
  mode: 'cheque',
  amountMinor: 150_000n,
  paymentDate: '2026-11-20' as LocalDate,
  reference: null,
  bankName: 'Synthetic Test Bank',
  allocations: null,
  chequeNumber: '000123',
  chequeDate: '2026-11-19' as LocalDate,
  ...over,
});
const idem = { key: 'k-cheque-0001', requestHash: 'h1' };

function service() {
  const fake = new FakeReceivables();
  return { fake, svc: new PaymentService(fake.deps(), tokens, facts, uploads) };
}

describe('PAY-04 / OQ-105 recording a cheque: the refusals before any transaction', () => {
  it('OQ-105: front desk may not record a cheque (FORBIDDEN, no transaction)', async () => {
    const { fake, svc } = service();
    const r = await svc.recordOffline(on('FRONT_DESK'), PROPERTY, chequeInput(), idem, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(fake.txRuns).toBe(0);
  });

  it('PAY-04: a cheque needs its number, its date and its bank (VALIDATION_FAILED on each field, no transaction)', async () => {
    for (const [over, field] of [
      [{ chequeNumber: null }, 'chequeNumber'],
      [{ chequeNumber: '12 34' }, 'chequeNumber'],
      [{ chequeNumber: 'x'.repeat(21) }, 'chequeNumber'],
      [{ chequeDate: null }, 'chequeDate'],
      [{ chequeDate: '2026-02-30' as LocalDate }, 'chequeDate'],
      [{ bankName: null }, 'bankName'],
    ] as const) {
      const { fake, svc } = service();
      const r = await svc.recordOffline(on('ACCOUNTANT'), PROPERTY, chequeInput(over), idem, META);
      expect(r.ok, field).toBe(false);
      if (!r.ok) {
        expect(r.error.code, field).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details), field).toContain(field);
      }
      expect(fake.txRuns, field).toBe(0);
    }
  });

  it('PAY-04: a payment that is not a cheque carries no cheque number or cheque date (VALIDATION_FAILED, no transaction)', async () => {
    for (const over of [{ chequeNumber: '000123' }, { chequeDate: '2026-11-19' as LocalDate }]) {
      const { fake, svc } = service();
      const r = await svc.recordOffline(
        on('ACCOUNTANT'),
        PROPERTY,
        chequeInput({ mode: 'upi', chequeNumber: null, chequeDate: null, ...over }),
        idem,
        META,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(fake.txRuns).toBe(0);
    }
  });

  it('OQ-119: an instrument key that is not this tenant and property’s upload key is VALIDATION_FAILED before any transaction', async () => {
    for (const key of [
      'not-a-key',
      instrumentUploadKeyOf(TENANT, OTHER_PROPERTY, UPLOAD),
      instrumentUploadKeyOf('0195f3a0-0000-7000-8000-00000000ffff', PROPERTY, UPLOAD),
      `${instrumentUploadKeyOf(TENANT, PROPERTY, UPLOAD)}/x`,
      instrumentUploadKeyOf(TENANT, PROPERTY, 'not-a-uuid'),
    ]) {
      const { fake, svc } = service();
      const r = await svc.recordOffline(
        on('ACCOUNTANT'),
        PROPERTY,
        chequeInput({ instrumentUploadKey: key }),
        idem,
        META,
      );
      expect(r.ok, key).toBe(false);
      if (!r.ok) {
        expect(r.error.code, key).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details), key).toContain('instrumentUploadKey');
      }
      expect(fake.txRuns, key).toBe(0);
    }
  });
});

describe('PAY-05 / BR-ACC-01 the cheque status route: the refusals before any transaction', () => {
  const status = (over: Record<string, unknown> = {}) => ({
    version: 1,
    status: 'deposited',
    date: '2026-11-21' as LocalDate,
    ...over,
  });

  it('BR-ACC-01: front desk, an auditor and a consumer may not change a cheque status (FORBIDDEN, no transaction)', async () => {
    for (const role of ['FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const) {
      const { fake, svc } = service();
      const r = await svc.chequeStatus(on(role), PROPERTY, PAYMENT, status(), idem, META);
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
      expect(fake.txRuns, role).toBe(0);
    }
  });

  it('PAY-05: a status other than deposited, cleared or bounced is VALIDATION_FAILED (no transaction)', async () => {
    for (const s of ['received', 'reversed', 'rejected', 'success', 'constructor', 7]) {
      const { fake, svc } = service();
      const r = await svc.chequeStatus(on('ACCOUNTANT'), PROPERTY, PAYMENT, status({ status: s }), idem, META);
      expect(r.ok, String(s)).toBe(false);
      if (!r.ok) expect(r.error.code, String(s)).toBe('VALIDATION_FAILED');
      expect(fake.txRuns, String(s)).toBe(0);
    }
  });

  it('PAY-05: a bounce needs a reason of 1 to 500 characters; another status takes none (VALIDATION_FAILED, no transaction)', async () => {
    for (const over of [
      { status: 'bounced' },
      { status: 'bounced', reason: '   ' },
      { status: 'bounced', reason: 'x'.repeat(501) },
      { status: 'deposited', reason: 'Paid in at the branch' },
      { status: 'cleared', reason: 'Cleared' },
    ]) {
      const { fake, svc } = service();
      const r = await svc.chequeStatus(on('ACCOUNTANT'), PROPERTY, PAYMENT, status(over), idem, META);
      expect(r.ok, JSON.stringify(over)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(r.error.details)).toContain('reason');
      }
      expect(fake.txRuns).toBe(0);
    }
  });

  it('PAY-05: an impossible status date is VALIDATION_FAILED on date (no transaction)', async () => {
    const { fake, svc } = service();
    const r = await svc.chequeStatus(on('ACCOUNTANT'), PROPERTY, PAYMENT, status({ date: '2026-02-30' }), idem, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r.error.details)).toContain('date');
    expect(fake.txRuns).toBe(0);
  });
});

describe('OQ-119 / API-07 the instrument upload', () => {
  it('OQ-119: the key names the tenant, the property and a server-made id, and only such a key parses back', () => {
    const key = instrumentUploadKeyOf(TENANT, PROPERTY, UPLOAD);
    expect(key).toBe(`receivables/${TENANT}/${PROPERTY}/instruments/${UPLOAD}`);
    expect(key).toMatch(/^[a-z0-9][a-z0-9/._-]{0,299}$/);
    expect(parseInstrumentUploadKey(key, TENANT, PROPERTY)).toBe(UPLOAD);
    expect(parseInstrumentUploadKey(key, TENANT, OTHER_PROPERTY)).toBeNull();
    expect(parseInstrumentUploadKey(key.toUpperCase(), TENANT, PROPERTY)).toBeNull();
    expect(parseInstrumentUploadKey(`${key}.png`, TENANT, PROPERTY)).toBeNull();
  });

  it('BR-ACC-01: a consumer and an auditor may not ask for an instrument upload (FORBIDDEN, nothing signed)', async () => {
    for (const role of ['CONSUMER', 'AUDITOR'] as const) {
      const { fake, svc } = service();
      const before = signed.calls;
      const r = await svc.requestInstrumentUpload(on(role), PROPERTY, 'image/jpeg', META);
      expect(r.ok, role).toBe(false);
      if (!r.ok) expect(r.error.code, role).toBe('FORBIDDEN');
      expect(fake.txRuns, role).toBe(0);
      expect(signed.calls, role).toBe(before);
    }
  });

  it('OQ-119: only a PNG, JPEG or PDF photo of the instrument is signed (VALIDATION_FAILED on contentType otherwise)', async () => {
    for (const type of ['image/gif', 'text/html', 'application/octet-stream', '']) {
      const { fake, svc } = service();
      const r = await svc.requestInstrumentUpload(on('ACCOUNTANT'), PROPERTY, type, META);
      expect(r.ok, type).toBe(false);
      if (!r.ok) expect(JSON.stringify(r.error.details), type).toContain('contentType');
      expect(fake.txRuns, type).toBe(0);
    }
  });

  it('OQ-119: the upload is at most 5 MiB', () => {
    expect(INSTRUMENT_UPLOAD_MAX_BYTES).toBe(5 * 1024 * 1024);
  });
});

const chequeRow = (over: Partial<PaymentRow> = {}): PaymentRow =>
  ({
    id: PAYMENT,
    tenantId: TENANT,
    propertyId: PROPERTY,
    accountId: ACCOUNT,
    collectingEntityId: '0195f3a0-0000-7000-8000-0000000000f1',
    channel: 'offline',
    mode: 'cheque',
    state: 'received',
    amountMinor: 150_000n,
    paymentDate: '2026-11-20',
    reference: null,
    bankName: 'Synthetic Test Bank',
    instrumentUploadKey: null,
    recordedBy: USER,
    cashLimitMinor: 2_000_000n,
    backdateLimitDays: 30,
    manualAllocation: null,
    chequeNumber: '000123',
    chequeDate: '2026-11-19',
    creditOnReceipt: false,
    postedAt: new Date('2026-11-20T10:00:00Z'),
    createdAt: new Date('2026-11-20T10:00:00Z'),
    version: 1,
    ...over,
  }) as PaymentRow;

const allocRow = (over: Partial<PaymentAllocationRow> & { id: string }): PaymentAllocationRow => ({
  paymentId: PAYMENT,
  accountId: ACCOUNT,
  invoiceId: INVOICE,
  amountMinor: 118_000n,
  lines: [{ lineId: 'l1', amountMinor: 118_000n }],
  provisional: true,
  reversesId: null,
  createdAt: new Date('2026-11-20T10:00:00Z'),
  ...over,
});

const history: ChequeStatusChangeRow[] = [
  {
    id: 'h1',
    paymentId: PAYMENT,
    fromState: null,
    toState: 'received',
    statusDate: '2026-11-20' as LocalDate,
    reason: null,
    bounceChargeOutcome: null,
    bounceChargeInvoiceId: null,
    createdBy: USER,
    createdAt: new Date('2026-11-20T10:00:00Z'),
  },
];

describe('PAY-05 / OQ-05 / ADR-0008 the view of a cheque', () => {
  it('OQ-05: a received cheque (credit on receipt off) shows its provisional allocation, no advance, its cheque fields and history', () => {
    const view = paymentView(chequeRow(), {
      allocations: [allocRow({ id: 'p1' })],
      approvals: [],
      receipt: null,
      history,
    });
    expect(view).toMatchObject({
      mode: 'cheque',
      state: 'received',
      allocatedMinor: 118_000,
      advanceMinor: 0,
      allocations: [{ invoiceId: INVOICE, amountMinor: 118_000, provisional: true }],
      cheque: {
        number: '000123',
        date: '2026-11-19',
        creditOnReceipt: false,
        history: [{ fromState: null, toState: 'received', statusDate: '2026-11-20', reason: null }],
      },
      instrumentUploadKey: null,
    });
    expect(JSON.stringify(view)).not.toMatch(/token|hmac/i);
  });

  it('OQ-05: a cleared cheque shows only its live effective allocation and the remainder as advance', () => {
    const view = paymentView(chequeRow({ state: 'cleared' }), {
      allocations: [
        allocRow({ id: 'p1' }),
        allocRow({
          id: 'r1',
          amountMinor: -118_000n,
          reversesId: 'p1',
          lines: [{ lineId: 'l1', amountMinor: -118_000n }],
        }),
        allocRow({ id: 'e1', provisional: false }),
      ],
      approvals: [],
      receipt: null,
    });
    expect(view.allocations).toEqual([
      // The slice 2 allocation shape is unchanged for an effective allocation: the flag appears only when provisional.
      { invoiceId: INVOICE, amountMinor: 118_000, lines: [{ lineId: 'l1', amountMinor: 118_000 }] },
    ]);
    expect(view.allocatedMinor).toBe(118_000);
    expect(view.advanceMinor).toBe(32_000);
  });

  it('PAY-05: a bounced cheque shows no live allocation and no advance', () => {
    const view = paymentView(chequeRow({ state: 'bounced', creditOnReceipt: true }), {
      allocations: [
        allocRow({ id: 'e1', provisional: false }),
        allocRow({ id: 'r1', provisional: false, amountMinor: -118_000n, reversesId: 'e1' }),
      ],
      approvals: [],
      receipt: null,
    });
    expect(view.allocations).toEqual([]);
    expect([view.allocatedMinor, view.advanceMinor]).toEqual([0, 0]);
  });

  it('PAY-04: a payment that is not a cheque has no cheque block', () => {
    const view = paymentView(
      chequeRow({ mode: 'upi', state: 'success', chequeNumber: null, chequeDate: null, creditOnReceipt: null }),
      {
        allocations: [],
        approvals: [],
        receipt: null,
      },
    );
    expect(view.cheque).toBeNull();
  });
});

describe('BR-PAY-05 / RCT-06 the receipt view carries its watermark', () => {
  const receipt = (state: ReceiptRow['state']): ReceiptRow =>
    ({
      id: 'r',
      tenantId: TENANT,
      propertyId: PROPERTY,
      paymentId: PAYMENT,
      accountId: ACCOUNT,
      collectingEntityId: 'e',
      numberSeriesId: 's',
      sequenceNo: 1,
      number: 'RCT/2627/000001',
      financialYear: 2026,
      state,
      amountMinor: 150_000n,
      issueDate: '2026-11-20',
      issuedAt: new Date('2026-11-20T10:00:00Z'),
      tokenHmac: Uint8Array.of(1),
      tokenHmacKeyVersion: 1,
      paymentDate: '2026-11-20',
      createdAt: new Date('2026-11-20T10:00:00Z'),
      version: 1,
    }) as ReceiptRow;

  it('BR-PAY-05: provisional is Subject to Realisation; RCT-06: cancelled keeps its number and is watermarked Cancelled', () => {
    expect(receiptView(receipt('provisional')).watermark).toBe('subject_to_realisation');
    expect(receiptView(receipt('cancelled'))).toMatchObject({ watermark: 'cancelled', number: 'RCT/2627/000001' });
    expect(receiptView(receipt('issued')).watermark).toBeNull();
  });
});

describe('OQ-05 / OQ-114 an open invoice counts the cheques provisionally allocated to it', () => {
  it('OQ-114: the settled amount for a new allocation is the paid amount plus the live provisional allocations', () => {
    const invoice = {
      id: INVOICE,
      financialYear: 2026,
      sequenceNo: 1,
      dueDate: '2026-12-15',
      totalMinor: 118_000n,
      amountPaidMinor: 10_000n,
    } as unknown as InvoiceRow;
    expect(allocationInvoiceOf(invoice, [], 50_000n).settledMinor).toBe(60_000n);
    expect(allocationInvoiceOf(invoice, []).settledMinor).toBe(10_000n);
  });
});
