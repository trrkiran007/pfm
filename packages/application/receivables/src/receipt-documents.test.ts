import type { NotificationRequest } from '@propsquare/application-kernel';
import type { ReceiptDocument } from '@propsquare/domain-receivables';
import type { Actor, LocalDate, Uuid } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { ReceivablesNotifier } from './notifier';
import {
  DocumentTemplateService,
  ReceiptDocumentService,
  RECEIPT_RENDERED,
  ReceiptVerificationService,
  receiptPdfKey,
  templateImageKeyOf,
  type DocumentTemplateContent,
  type DocumentTemplateRow,
  type ReceiptDocumentRow,
  type TemplateImageRow,
  type VerifiableReceipt,
} from './receipt-documents';
import type {
  AccountRow,
  CollectingEntityRow,
  InvoiceRow,
  LedgerRecord,
  PaymentAllocationRow,
  PaymentRow,
  ReceiptRow,
  ReceivablesTx,
  ReceivablesUnitOfWork,
} from './ports';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 6, application (RCT-01, RCT-03 to RCT-06, RCT-08, BR-PAY-05, OQ-12, OQ-98, OQ-100, OQ-108, OQ-120, OQ-128; ADR-0006,
 * ADR-0008 A2): the receipt renderer works from the receipt's current state and facts stored once; the public verification
 * answers five fields; the payer is told through the enabled channels; the template is versioned. The SQL behind the ports is
 * proved over PostgreSQL (packages/infrastructure/receivables/test and apps/api/test).
 */
const RECEIPT = '0196f4d0-5555-7aaa-8bbb-0000000000a1';
const PAYMENT = '0196f4d0-5555-7aaa-8bbb-0000000000a2';
const ACCOUNT = '0196f4d0-5555-7aaa-8bbb-0000000000a3';
const ENTITY = '0196f4d0-5555-7aaa-8bbb-0000000000a4';
const INVOICE = '0196f4d0-5555-7aaa-8bbb-0000000000a5';
const UNIT = '0196f4d0-5555-7aaa-8bbb-0000000000a6';
const MEMBER = '0196f4d0-5555-7aaa-8bbb-0000000000a7';
const COLLECTOR = '0196f4d0-5555-7aaa-8bbb-0000000000a8';
const EVENT = '0196f4d0-5555-7aaa-8bbb-0000000000e1';
const EVENT_2 = '0196f4d0-5555-7aaa-8bbb-0000000000e2';
const LOGO = '0196f4d0-5555-7aaa-8bbb-0000000000f1';
const TOKEN = 'AbCdEfGhIjKlMnOpQrSt_-';
const ISSUED_AT = new Date('2026-11-23T05:00:00Z');
const PDF = Uint8Array.from([0x25, 0x50, 0x44, 0x46]);

const receiptRow = (over: Partial<ReceiptRow> = {}): ReceiptRow => ({
  id: RECEIPT,
  tenantId: TENANT,
  propertyId: PROPERTY,
  paymentId: PAYMENT,
  accountId: ACCOUNT,
  collectingEntityId: ENTITY,
  numberSeriesId: '0196f4d0-5555-7aaa-8bbb-0000000000b1',
  sequenceNo: 7,
  number: 'RC/2627/000007',
  financialYear: 2026,
  state: 'issued',
  amountMinor: 118_000n,
  issueDate: '2026-11-23' as LocalDate,
  issuedAt: ISSUED_AT,
  tokenHmac: Uint8Array.of(1, 2, 3),
  tokenHmacKeyVersion: 1,
  paymentDate: '2026-11-22' as LocalDate,
  paymentState: 'success',
  cancelledAt: null,
  createdAt: ISSUED_AT,
  version: 1,
  ...over,
});

const paymentRow = (over: Partial<PaymentRow> = {}): PaymentRow =>
  ({
    id: PAYMENT,
    tenantId: TENANT,
    propertyId: PROPERTY,
    accountId: ACCOUNT,
    collectingEntityId: ENTITY,
    channel: 'offline',
    mode: 'upi',
    state: 'success',
    amountMinor: 118_000n,
    paymentDate: '2026-11-22',
    reference: 'name@bank-99887766',
    bankName: null,
    instrumentUploadKey: null,
    recordedBy: COLLECTOR,
    cashLimitMinor: null,
    backdateLimitDays: null,
    manualAllocation: null,
    postedAt: ISSUED_AT,
    createdAt: ISSUED_AT,
    version: 1,
    ...over,
  }) as PaymentRow;

interface World {
  receipt: ReceiptRow;
  payment: PaymentRow;
  doc: ReceiptDocumentRow | null;
  templates: DocumentTemplateRow[];
  images: Map<string, TemplateImageRow>;
  objects: Map<string, Uint8Array>;
  inbox: Set<string>;
  outbox: { type: string; payload: Record<string, unknown> }[];
  token: string | null;
  unitCode: string;
  rendered: { document: ReceiptDocument; template: DocumentTemplateContent | null }[];
  logs: Record<string, unknown>[];
  delivered: { version: number; outcome: string }[];
}

function world(): World {
  return {
    receipt: receiptRow(),
    payment: paymentRow(),
    doc: null,
    templates: [],
    images: new Map(),
    objects: new Map(),
    inbox: new Set(),
    outbox: [],
    token: TOKEN,
    unitCode: 'A-101',
    rendered: [],
    logs: [],
    delivered: [],
  };
}

function txOf(w: World): ReceivablesTx {
  const account: AccountRow = {
    id: ACCOUNT,
    tenantId: TENANT,
    propertyId: PROPERTY,
    unitId: UNIT,
    memberId: null,
    balanceMinor: 0n,
    advanceBalanceMinor: 0n,
    ledgerSeq: 2,
    version: 2,
  };
  const allocation: PaymentAllocationRow = {
    id: '0196f4d0-5555-7aaa-8bbb-0000000000c1',
    paymentId: PAYMENT,
    accountId: ACCOUNT,
    invoiceId: INVOICE,
    amountMinor: 118_000n,
    lines: [],
    provisional: false,
    reversesId: null,
    createdAt: ISSUED_AT,
  };
  const ledger: LedgerRecord[] = [
    {
      accountId: ACCOUNT,
      seq: 1,
      businessDate: '2026-11-01' as LocalDate,
      entryType: 'invoice_posted',
      refType: 'invoice',
      balanceDelta: 118_000n,
      advanceDelta: 0n,
      balanceAfter: 118_000n,
      advanceAfter: 0n,
      refId: INVOICE,
    },
    {
      accountId: ACCOUNT,
      seq: 2,
      businessDate: '2026-11-23' as LocalDate,
      entryType: 'payment_received',
      refType: 'payment',
      balanceDelta: -118_000n,
      advanceDelta: 0n,
      balanceAfter: 0n,
      advanceAfter: 0n,
      refId: PAYMENT,
    },
  ];
  const tx = {
    receipts: { get: async (id: string) => (id === w.receipt.id ? w.receipt : null) },
    payments: {
      get: async (id: string) => (id === w.payment.id ? w.payment : null),
      allocationsOf: async () => new Map([[PAYMENT, [allocation]]]),
    },
    accounts: { get: async (id: string) => (id === ACCOUNT ? account : null) },
    invoices: {
      get: async (id: string) => (id === INVOICE ? ({ id, number: 'GM/2627/000003' } as InvoiceRow) : null),
    },
    ledger: { list: async () => ledger },
    entities: {
      get: async () =>
        ({
          id: ENTITY,
          legalName: 'Synthetic Maintenance Trust',
          taxRegistration: '36SYNTH0002Q1Z5',
        }) as CollectingEntityRow,
    },
    documentTemplates: {
      versions: async () => w.templates.map((t) => ({ version: t.version, createdAt: t.createdAt })),
      get: async (version: number) => w.templates.find((t) => t.version === version) ?? null,
      latest: async () => [...w.templates].sort((a, b) => b.version - a.version)[0] ?? null,
      image: async (id: string) => w.images.get(id) ?? null,
      insert: async () => true,
      insertImage: async () => undefined,
    },
    receiptDocuments: {
      get: async () => w.doc,
      insert: async (row: ReceiptDocumentRow) => {
        if (!w.doc) w.doc = row;
      },
      markRendered: async (_id: string, r: { pdfKey: string; receiptVersion: number; renderedAt: Date }) => {
        if (!w.doc) return false;
        if (w.doc.renderedReceiptVersion !== null && w.doc.renderedReceiptVersion >= r.receiptVersion) return false;
        w.doc = { ...w.doc, pdfKey: r.pdfKey, renderedReceiptVersion: r.receiptVersion, renderedAt: r.renderedAt };
        return true;
      },
      markDelivered: async (_id: string, version: number, outcome: string) => {
        w.delivered.push({ version, outcome });
        if (w.doc) w.doc = { ...w.doc, deliveredReceiptVersion: version, deliveryOutcome: outcome as never };
        return true;
      },
    },
    inbox: {
      seen: async (c: string, e: string) => w.inbox.has(`${c}|${e}`),
      record: async (c: string, e: string) => {
        w.inbox.add(`${c}|${e}`);
      },
      lock: async () => undefined,
    },
    renderClaims: { take: async () => true, release: async () => undefined },
    outbox: {
      append: async (e: { type: string; payload: Record<string, unknown> }) => {
        w.outbox.push({ type: e.type, payload: e.payload });
      },
    },
  };
  return tx as unknown as ReceivablesTx;
}

const uowOf = (w: World): ReceivablesUnitOfWork =>
  ({
    run: async (_s: unknown, fn: (tx: ReceivablesTx) => Promise<unknown>) => fn(txOf(w)),
    snapshot: async (_s: unknown, fn: (tx: ReceivablesTx) => Promise<unknown>) => fn(txOf(w)),
  }) as unknown as ReceivablesUnitOfWork;

function service(w: World) {
  let n = 0;
  return new ReceiptDocumentService({
    uow: uowOf(w),
    objects: {
      putObject: async (key, body) => {
        w.objects.set(key, body);
      },
      presignGet: async (key) => ({ url: `https://objects.invalid/${key}`, expiresAt: '2026-11-23T05:05:00.000Z' }),
      getObject: async (key) => w.objects.get(key) ?? null,
    },
    renderer: {
      renderReceipt: async (document, template) => {
        w.rendered.push({ document, template });
        return PDF;
      },
    },
    clock: { now: () => new Date('2026-11-23T05:00:30Z') },
    ids: { next: () => `0196f4d0-5555-7aaa-8bbb-${String(++n).padStart(12, '0')}` as Uuid },
    tokens: { tokenForRender: async () => w.token },
    sources: {
      property: async () => ({
        name: 'Green Meadows',
        timezone: 'Asia/Kolkata',
        addressLines: ['1 Synthetic Road', 'Hyderabad 500001'],
      }),
      units: async () => [{ id: UNIT, code: w.unitCode }],
      members: async () => [{ id: MEMBER, name: 'Asha Synthetic', status: 'active' }],
      primaryOccupants: async () => [{ unitId: UNIT, memberId: MEMBER }],
      collectorNames: async () => new Map([[COLLECTOR, 'Front Desk One']]),
    },
    webBaseUrl: 'https://app.example.test',
    log: (line) => w.logs.push(line),
  });
}

const issued = (eventId = EVENT) => ({ tenantId: TENANT, propertyId: PROPERTY, receiptId: RECEIPT, eventId });

describe('RCT-01 / RCT-03 the receipt renderer', () => {
  it('RCT-01 / RCT-03: renders the current receipt with every field, stores the PDF under the UUID key and writes receipt.rendered.v1 with ids only', async () => {
    const w = world();
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered).toHaveLength(1);
    const d = w.rendered[0]!.document;
    expect(d).toMatchObject({
      number: 'RC/2627/000007',
      date: '2026-11-23',
      paymentDate: '2026-11-22',
      propertyName: 'Green Meadows',
      propertyAddress: ['1 Synthetic Road', 'Hyderabad 500001'],
      issuerName: 'Synthetic Maintenance Trust',
      taxRegistration: '36SYNTH0002Q1Z5',
      payerName: 'Asha Synthetic',
      unitLabel: 'A-101',
      collectorName: 'Front Desk One',
      modeLabel: 'UPI',
      reference: '••••7766',
      amountWords: 'Rupees One Thousand One Hundred Eighty only',
      settled: [{ invoiceNumber: 'GM/2627/000003', amount: '₹ 1,180.00' }],
      balanceAfter: '₹ 0.00',
      watermark: null,
      verification: {
        code: 'AbCd EfGh IjKl MnOp QrSt _-',
        link: `https://app.example.test/verify/receipts/${TOKEN}`,
      },
    });
    const key = receiptPdfKey(TENANT, PROPERTY, RECEIPT);
    expect(key).toBe(`receivables/${TENANT}/${PROPERTY}/receipts/${RECEIPT}.pdf`);
    expect(w.objects.get(key)).toEqual(PDF);
    expect(w.doc).toMatchObject({ pdfKey: key, renderedReceiptVersion: 1, templateVersion: null });
    expect(w.outbox).toEqual([
      {
        type: RECEIPT_RENDERED,
        payload: {
          receiptId: RECEIPT,
          paymentId: PAYMENT,
          accountId: ACCOUNT,
          state: 'issued',
          receiptVersion: 1,
          templateVersion: null,
        },
      },
    ]);
    // CLAUDE.md section 10 / OQ-120: the token, the number and the names are never in an event or a log line.
    const text = JSON.stringify([w.outbox, w.logs, w.doc]);
    for (const secret of [TOKEN, 'RC/2627/000007', 'Asha Synthetic', 'Front Desk One', '99887766'])
      expect(text, secret).not.toContain(secret);
  });

  it('OQ-128: a late job for an outdated version renders the receipt as it stands now (cancelled), never the old state', async () => {
    const w = world();
    w.receipt = receiptRow({ state: 'cancelled', version: 2, paymentState: 'reversed', cancelledAt: ISSUED_AT });
    w.payment = paymentRow({ state: 'reversed' });
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.document).toMatchObject({
      watermark: 'Cancelled',
      cancelNote: 'Cancelled on 2026-11-23: the payment was reversed',
    });
    expect(w.doc?.renderedReceiptVersion).toBe(2);
    // The cancellation's own job then finds the version already rendered: nothing is rendered twice.
    expect(await service(w).renderCancelled(issued(EVENT_2))).toBe('current');
    expect(w.rendered).toHaveLength(1);
    expect(w.outbox).toHaveLength(1);
  });

  it('ADR-0006: a second delivery of the same event renders nothing (duplicate)', async () => {
    const w = world();
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(await service(w).renderIssued(issued())).toBe('duplicate');
    expect(w.rendered).toHaveLength(1);
  });

  it('BR-PAY-05: a provisional receipt prints Subject to Realisation; its clearing renders the issued version with the same facts', async () => {
    const w = world();
    w.receipt = receiptRow({ state: 'provisional' });
    w.payment = paymentRow({ mode: 'cheque', state: 'received', chequeNumber: '00123456', bankName: 'Synthetic Bank' });
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.document).toMatchObject({ watermark: 'Subject to Realisation', reference: '••••3456' });
    // RCT-03: the unit is renamed meanwhile; the stored facts keep the label printed first.
    w.unitCode = 'A-101-RENAMED';
    w.receipt = receiptRow({ state: 'issued', version: 2 });
    w.payment = paymentRow({ mode: 'cheque', state: 'cleared', chequeNumber: '00123456', bankName: 'Synthetic Bank' });
    expect(await service(w).renderIssued(issued(EVENT_2))).toBe('rendered');
    expect(w.rendered[1]!.document).toMatchObject({ watermark: null, unitLabel: 'A-101' });
    expect(w.outbox.map((e) => e.payload.receiptVersion)).toEqual([1, 2]);
  });

  it('OQ-120: a receipt whose token cannot be read (issued before 0052) prints without a link or code; nothing fails', async () => {
    const w = world();
    w.token = null;
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.document.verification).toBeNull();
  });

  it('RCT-04 / OQ-100: the receipt prints the template version in force when it was issued, with its images', async () => {
    const w = world();
    w.templates = [
      {
        version: 1,
        footerText: 'Old footer',
        logoImageId: null,
        signatureImageId: null,
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
      {
        version: 2,
        footerText: 'Thank you',
        logoImageId: LOGO,
        signatureImageId: null,
        createdAt: new Date('2026-11-20T00:00:00Z'),
      },
      {
        version: 3,
        footerText: 'Later footer',
        logoImageId: null,
        signatureImageId: null,
        createdAt: new Date('2026-11-24T00:00:00Z'),
      },
    ];
    const logoKey = templateImageKeyOf(TENANT, PROPERTY, LOGO);
    w.images.set(LOGO, { id: LOGO, key: logoKey, purpose: 'logo', contentType: 'image/png', expiresAt: ISSUED_AT });
    w.objects.set(logoKey, Uint8Array.of(0x89, 0x50, 0x4e, 0x47));
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.template).toMatchObject({
      version: 2,
      footerText: 'Thank you',
      logo: { contentType: 'image/png', bytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47) },
      signature: null,
    });
    expect(w.doc?.templateVersion).toBe(2);
    expect(w.outbox[0]!.payload.templateVersion).toBe(2);
  });

  it('RCT-01: a receipt the tenant cannot see renders nothing (not_found)', async () => {
    const w = world();
    expect(await service(w).renderIssued({ ...issued(), receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000ff' })).toBe(
      'not_found',
    );
    expect(w.rendered).toHaveLength(0);
  });
});

describe('RCT-08 / ADR-0008 A2 the public verification', () => {
  const stored: VerifiableReceipt = {
    tenantId: TENANT,
    propertyId: PROPERTY,
    number: 'RC/2627/000007',
    issueDate: '2026-11-23',
    amountMinor: 118_000n,
    state: 'issued',
    tokenHmac: Uint8Array.of(9, 9, 9),
    tokenHmacKeyVersion: 1,
  };
  function verifier(row: VerifiableReceipt | null, allowed = true) {
    const calls: { candidates: number; hits: string[] } = { candidates: 0, hits: [] };
    const svc = new ReceiptVerificationService({
      lookup: {
        find: async (hmacs) => {
          calls.candidates = hmacs.length;
          return row;
        },
      },
      hasher: {
        candidates: () => [
          { hmac: Uint8Array.of(9, 9, 9), version: 1 },
          { hmac: Uint8Array.of(8), version: 2 },
        ],
        verify: (token, hmac, version) => token === TOKEN && version === 1 && hmac[0] === 9,
      },
      limiter: {
        hit: async (key) => {
          calls.hits.push(key);
          return { allowed };
        },
      },
      properties: {
        find: async (t, p) =>
          t === TENANT && p === PROPERTY ? { timezone: 'Asia/Kolkata', archived: false, name: 'Green Meadows' } : null,
      },
    });
    return { svc, calls };
  }

  it.each([
    ['issued', 'VALID'],
    ['provisional', 'SUBJECT_TO_REALISATION'],
    ['cancelled', 'CANCELLED'],
  ] as const)('RCT-08: a %s receipt answers status %s and exactly the five fields', async (state, status) => {
    const { svc, calls } = verifier({ ...stored, state });
    const r = await svc.verify(TOKEN, { ...META, ip: '203.0.113.7' });
    expect(r.ok && r.value).toEqual({
      number: 'RC/2627/000007',
      date: '2026-11-23',
      amount: { minor: 118_000n, currency: 'INR' },
      propertyName: 'Green Meadows',
      status,
    });
    // Every configured key version is tried (OQ-120), and the request counts against its source.
    expect(calls.candidates).toBe(2);
    expect(calls.hits).toEqual(['receipt-verify:203.0.113.7']);
  });

  it('RCT-08: an unknown, malformed or mismatched token is NOT_FOUND with no detail', async () => {
    for (const [row, token] of [
      [null, TOKEN],
      [stored, 'RC/2627/000007'],
      [stored, 'x'],
      [{ ...stored, tokenHmacKeyVersion: 2 }, TOKEN],
    ] as const) {
      const r = await verifier(row).svc.verify(token, META);
      expect(r.ok, token).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('NOT_FOUND');
        expect(r.error.details ?? []).toEqual([]);
      }
    }
  });

  it('RCT-08 / NFR-07: over the limit of its source the answer is RATE_LIMITED, before any lookup', async () => {
    const { svc, calls } = verifier(stored, false);
    const r = await svc.verify(TOKEN, META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(calls.candidates).toBe(0);
  });

  it('NFR-08: a token of another tenant answers that receipt’s five fields only (its property name, nothing of the tenant)', async () => {
    const other = '0195f3a0-0000-7000-8000-000000000009';
    const { svc } = verifier({ ...stored, tenantId: other });
    const r = await svc.verify(TOKEN, META);
    // The directory knows the other tenant's property only under that tenant: here it answers nothing, so NOT_FOUND.
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });
});

describe('RCT-05 / OQ-108 the payer is told when the receipt is rendered', () => {
  const docRow = (over: Partial<ReceiptDocumentRow> = {}): ReceiptDocumentRow => ({
    receiptId: RECEIPT,
    facts: {
      propertyName: 'Green Meadows',
      propertyAddress: [],
      issuerName: 'Synthetic Maintenance Trust',
      taxRegistration: null,
      unitLabel: 'A-101',
      payerMemberId: MEMBER,
      collectorUserId: COLLECTOR,
    },
    templateVersion: null,
    pdfKey: receiptPdfKey(TENANT, PROPERTY, RECEIPT),
    renderedReceiptVersion: 1,
    renderedAt: ISSUED_AT,
    deliveredReceiptVersion: null,
    deliveryOutcome: null,
    ...over,
  });
  const input = (receiptVersion = 1, eventId = EVENT) => ({
    eventId,
    tenantId: TENANT,
    propertyId: PROPERTY,
    payload: { receiptId: RECEIPT, paymentId: PAYMENT, accountId: ACCOUNT, state: 'issued' as const, receiptVersion },
  });
  function notifier(w: World, channels: readonly string[]) {
    const sent: NotificationRequest[] = [];
    const n = new ReceivablesNotifier({
      uow: uowOf(w),
      notifications: {
        send: async (r) => {
          sent.push(r);
          return { status: 'sent', deliveryId: String(sent.length) };
        },
      },
      channels: { enabled: async () => channels },
    });
    return { n, sent };
  }

  it('RCT-05: one notice per enabled channel the port supports goes to the payer, ids only; the outcome is recorded', async () => {
    const w = world();
    w.doc = docRow();
    const { n, sent } = notifier(w, ['in_app', 'email', 'whatsapp']);
    expect(await n.handleReceiptRendered(input())).toBe('sent');
    expect(sent.map((s) => s.channel)).toEqual(['in_app', 'email']);
    expect(sent[0]).toMatchObject({
      recipient: { memberId: MEMBER },
      templateKey: 'receivables.receipt.issued',
      data: { receiptId: RECEIPT, state: 'issued', receiptVersion: 1 },
      idempotencyKey: EVENT,
    });
    expect(w.delivered).toEqual([{ version: 1, outcome: 'sent' }]);
    expect(JSON.stringify(sent)).not.toContain('RC/2627');
  });

  it('OQ-108: with no enabled channel nothing is sent and skipped_no_channel is recorded; the receipt stays under /me', async () => {
    const w = world();
    w.doc = docRow();
    const { n, sent } = notifier(w, ['whatsapp']);
    expect(await n.handleReceiptRendered(input())).toBe('skipped_no_channel');
    expect(sent).toEqual([]);
    expect(w.delivered).toEqual([{ version: 1, outcome: 'skipped_no_channel' }]);
  });

  it('RCT-05: no payer (a vacant unit) is no_recipient; a version older than the one delivered sends nothing', async () => {
    const w = world();
    w.doc = docRow({ facts: { ...docRow().facts, payerMemberId: null } });
    expect(await notifier(w, ['in_app']).n.handleReceiptRendered(input())).toBe('no_recipient');
    const w2 = world();
    w2.doc = docRow({ deliveredReceiptVersion: 2, deliveryOutcome: 'sent' });
    const { n, sent } = notifier(w2, ['in_app']);
    expect(await n.handleReceiptRendered(input(1, EVENT_2))).toBe('stale');
    expect(sent).toEqual([]);
  });
});

describe('RCT-04 / OQ-100 the document template service', () => {
  const ACCOUNTANT: Actor = {
    userId: '0195f3a0-0000-7000-8000-0000000000a3',
    sessionId: '0195f3a0-0000-7000-8000-0000000000a4',
    isPlatformAdmin: false,
    activeTenantId: TENANT,
    activePropertyId: PROPERTY,
    grants: [{ role: 'ACCOUNTANT', tenantId: TENANT, propertyId: PROPERTY }],
  };
  const FRONT_DESK: Actor = { ...ACCOUNTANT, grants: [{ role: 'FRONT_DESK', tenantId: TENANT, propertyId: PROPERTY }] };
  const PM: Actor = { ...ACCOUNTANT, grants: [{ role: 'PROPERTY_MANAGER', tenantId: TENANT, propertyId: PROPERTY }] };

  function templates() {
    const fake = new FakeReceivables();
    const rows: DocumentTemplateRow[] = [];
    const images = new Map<string, TemplateImageRow>();
    const audits: string[] = [];
    const base = fake.deps();
    const uow: ReceivablesUnitOfWork = {
      ...base.uow,
      run: (scope, fn) =>
        base.uow.run(scope, (tx) =>
          fn({
            ...tx,
            audit: {
              record: async (a: { action: string }) => {
                audits.push(a.action);
              },
            } as unknown as ReceivablesTx['audit'],
            documentTemplates: {
              versions: async () => rows.map((r) => ({ version: r.version, createdAt: r.createdAt })),
              get: async (v) => rows.find((r) => r.version === v) ?? null,
              latest: async () => [...rows].sort((a, b) => b.version - a.version)[0] ?? null,
              image: async (id) => images.get(id) ?? null,
              insert: async (row, expected) => {
                const latest = rows.reduce((m, r) => Math.max(m, r.version), 0);
                if (latest !== expected) return false;
                rows.push(row);
                return true;
              },
              insertImage: async (row) => {
                images.set(row.id, row);
              },
            },
          }),
        ),
    };
    const stored = new Map<string, { contentType: string; sizeBytes: number }>();
    const svc = new DocumentTemplateService(
      { ...base, uow },
      {
        presignUpload: async (i) => ({
          url: 'https://uploads.invalid/x',
          fields: { key: i.key },
          expiresAt: '2026-11-22T10:10:00.000Z',
        }),
        inspectObject: async (key) => stored.get(key) ?? null,
      },
    );
    return { svc, rows, images, stored, audits };
  }

  it('RCT-04: version 0 with nothing set until the first change; the accountant changes it and every change is a new version', async () => {
    const t = templates();
    const empty = await t.svc.get(ACCOUNTANT, PROPERTY, META);
    expect(empty.ok && empty.value).toMatchObject({
      version: 0,
      footerText: null,
      logoImageId: null,
      signatureImageId: null,
    });
    const first = await t.svc.put(
      ACCOUNTANT,
      PROPERTY,
      { version: 0, footerText: '  Thank you  ', logoImageId: null, signatureImageId: null },
      META,
    );
    expect(first.ok && first.value).toMatchObject({ version: 1, footerText: 'Thank you' });
    const second = await t.svc.put(
      ACCOUNTANT,
      PROPERTY,
      { version: 1, footerText: null, logoImageId: null, signatureImageId: null },
      META,
    );
    expect(second.ok && second.value.version).toBe(2);
    expect(t.rows.map((r) => r.version)).toEqual([1, 2]);
    expect(t.audits).toEqual(['receivables.document_template.updated', 'receivables.document_template.updated']);
  });

  it('RCT-04: a stale version is VERSION_CONFLICT; a footer over 500 characters is VALIDATION_FAILED', async () => {
    const t = templates();
    const stale = await t.svc.put(
      ACCOUNTANT,
      PROPERTY,
      { version: 3, footerText: null, logoImageId: null, signatureImageId: null },
      META,
    );
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const long = await t.svc.put(
      ACCOUNTANT,
      PROPERTY,
      { version: 0, footerText: 'x'.repeat(501), logoImageId: null, signatureImageId: null },
      META,
    );
    expect(!long.ok && long.error.code).toBe('VALIDATION_FAILED');
  });

  it('RCT-04 / API-07: an image must be an upload of this property for that purpose whose stored object is a PNG or JPEG of at most 512 KiB', async () => {
    const t = templates();
    const up = await t.svc.requestImageUpload(
      ACCOUNTANT,
      PROPERTY,
      { purpose: 'logo', contentType: 'image/png' },
      META,
      { key: 'template-upload-key-0001', requestHash: 'h1' },
    );
    expect(up.ok).toBe(true);
    if (!up.ok) return;
    expect(up.value.fields.key).toBe(templateImageKeyOf(TENANT, PROPERTY, up.value.imageId));
    const body = (over: Record<string, unknown>) => ({
      version: 0,
      footerText: null,
      logoImageId: null,
      signatureImageId: null,
      ...over,
    });
    // Nothing stored yet under the key: refused.
    const missing = await t.svc.put(ACCOUNTANT, PROPERTY, body({ logoImageId: up.value.imageId }), META);
    expect(!missing.ok && missing.error.code).toBe('VALIDATION_FAILED');
    t.stored.set(templateImageKeyOf(TENANT, PROPERTY, up.value.imageId), { contentType: 'image/png', sizeBytes: 2048 });
    // A logo named as the signature is refused.
    const wrongPurpose = await t.svc.put(ACCOUNTANT, PROPERTY, body({ signatureImageId: up.value.imageId }), META);
    expect(!wrongPurpose.ok && wrongPurpose.error.code).toBe('VALIDATION_FAILED');
    const done = await t.svc.put(ACCOUNTANT, PROPERTY, body({ logoImageId: up.value.imageId }), META);
    expect(done.ok && done.value.logoImageId).toBe(up.value.imageId);
  });

  it('RCT-04: the BRD matrix row billing_setup: the property manager reads but may not change it; front desk may not read it', async () => {
    const t = templates();
    expect((await t.svc.get(PM, PROPERTY, META)).ok).toBe(true);
    const pm = await t.svc.put(
      PM,
      PROPERTY,
      { version: 0, footerText: null, logoImageId: null, signatureImageId: null },
      META,
    );
    expect(!pm.ok && pm.error.code).toBe('FORBIDDEN');
    const fd = await t.svc.get(FRONT_DESK, PROPERTY, META);
    expect(!fd.ok && fd.error.code).toBe('FORBIDDEN');
  });
});
