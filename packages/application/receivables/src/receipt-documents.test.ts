import type { NotificationRequest } from '@propsquare/application-kernel';
import { composeVerificationToken, verificationCodeOf, type ReceiptDocument } from '@propsquare/domain-receivables';
import type { Actor, LocalDate, Uuid } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { ReceivablesNotifier } from './notifier';
import {
  DocumentTemplateService,
  ReceiptDocumentService,
  RECEIPT_RENDERED,
  ReceiptVerificationService,
  receiptPdfRenderKey,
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
/** OQ-159: a synthetic 44-character token (key version 1, a stand-in tenant block, fixed random bytes). */
const TOKEN = composeVerificationToken(1, new Uint8Array(16).fill(7), new Uint8Array(16).fill(9));
const KEY_RE = new RegExp(
  `^receivables/${TENANT}/${PROPERTY}/receipts/${RECEIPT}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$`,
);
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
  /** F5 / OQ-161: the names the published queries answer now, and the subjects whose ADR-0014 key was shredded. */
  memberName: string;
  collectorName: string;
  shredded: Set<string>;
  sealed: Map<string, { subject: string; label: string; name: string }>;
  calls: { members: number; collectors: number; invoiceNumbers: string[][]; ledgerList: number; effects: number };
  /** F2: the render claim's holder (null when free); a render whose owner no longer holds it records nothing. */
  claim: string | null;
  allocations: PaymentAllocationRow[];
  /** F2: a document row another render persisted first (the facts every render then prints). */
  concurrentDoc: ReceiptDocumentRow | null;
  reads: { key: string; expected: unknown }[];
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
    memberName: 'Asha Synthetic',
    collectorName: 'Front Desk One',
    shredded: new Set(),
    sealed: new Map(),
    calls: { members: 0, collectors: 0, invoiceNumbers: [], ledgerList: 0, effects: 0 },
    claim: null,
    allocations: [allocationRow()],
    concurrentDoc: null,
    reads: [],
  };
}

function allocationRow(over: Partial<PaymentAllocationRow> = {}): PaymentAllocationRow {
  return {
    id: '0196f4d0-5555-7aaa-8bbb-0000000000c1',
    paymentId: PAYMENT,
    accountId: ACCOUNT,
    invoiceId: INVOICE,
    amountMinor: 118_000n,
    lines: [],
    provisional: false,
    reversesId: null,
    createdAt: ISSUED_AT,
    ...over,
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
      allocationsOf: async () => new Map([[PAYMENT, w.allocations]]),
    },
    accounts: { get: async (id: string) => (id === ACCOUNT ? account : null) },
    invoices: {
      get: async (id: string) => (id === INVOICE ? ({ id, number: 'GM/2627/000003' } as InvoiceRow) : null),
      // m3: the settled invoices' numbers in one read.
      numbersOf: async (ids: readonly string[]) => {
        w.calls.invoiceNumbers.push([...ids]);
        return new Map(ids.filter((id) => id === INVOICE).map((id) => [id, 'GM/2627/000003']));
      },
    },
    ledger: {
      list: async () => {
        w.calls.ledgerList += 1;
        return ledger;
      },
      // m3: the payment's own ledger row in one read.
      paymentEffectOf: async (_account: string, paymentId: string) => {
        w.calls.effects += 1;
        return ledger.find((l) => l.refType === 'payment' && l.refId === paymentId) ?? null;
      },
    },
    // OQ-161: the ADR-0014 subject-key seal of names (the fake keeps the plain name aside; a shredded subject seals and opens nothing).
    billTo: {
      seal: async (subject: string, name: string, label: string) => {
        if (w.shredded.has(subject)) return null;
        const sealed = `sealed-${w.sealed.size + 1}`;
        w.sealed.set(sealed, { subject, label, name });
        return sealed;
      },
      open: async (subject: string, sealed: string, label: string) => {
        const s = w.sealed.get(sealed);
        if (!s || w.shredded.has(subject) || s.subject !== subject || s.label !== label) return null;
        return s.name;
      },
      openMany: async () => new Map(),
    },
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
        if (w.concurrentDoc && !w.doc) w.doc = w.concurrentDoc;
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
    renderClaims: {
      take: async ({ ownerId }: { ownerId: string }) => {
        if (w.claim !== null) return false;
        w.claim = ownerId;
        return true;
      },
      holds: async ({ ownerId }: { ownerId: string }) => w.claim === ownerId,
      release: async ({ ownerId }: { ownerId: string }) => {
        if (w.claim === ownerId) w.claim = null;
      },
    },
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

/** One id sequence for every service of a test file, so two renderers never mint the same key. */
let idSeq = 0;

function service(
  w: World,
  over: {
    render?: () => Promise<void>;
    now?: Date;
    alerts?: { name: string; context: Record<string, unknown> }[];
  } = {},
) {
  return new ReceiptDocumentService({
    uow: uowOf(w),
    objects: {
      putObject: async (key, body) => {
        w.objects.set(key, body);
      },
      presignGet: async (key) => ({ url: `https://objects.invalid/${key}`, expiresAt: '2026-11-23T05:05:00.000Z' }),
      getObject: async (key, expected) => {
        w.reads.push({ key, expected: expected ?? null });
        return w.objects.get(key) ?? null;
      },
    },
    renderer: {
      renderReceipt: async (document, template) => {
        await over.render?.();
        w.rendered.push({ document, template });
        return Uint8Array.from([...PDF, w.rendered.length]);
      },
    },
    clock: { now: () => over.now ?? new Date('2026-11-23T05:00:30Z') },
    ids: { next: () => `0196f4d0-5555-7aaa-8ccc-${String(++idSeq).padStart(12, '0')}` as Uuid },
    tokens: { tokenForRender: async () => w.token },
    sources: {
      property: async () => ({
        name: 'Green Meadows',
        timezone: 'Asia/Kolkata',
        addressLines: ['1 Synthetic Road', 'Hyderabad 500001'],
      }),
      units: async () => [{ id: UNIT, code: w.unitCode }],
      members: async () => {
        w.calls.members += 1;
        return [{ id: MEMBER, name: w.memberName, status: 'active' }];
      },
      primaryOccupants: async () => [{ unitId: UNIT, memberId: MEMBER }],
      collectorNames: async () => {
        w.calls.collectors += 1;
        return new Map([[COLLECTOR, w.collectorName]]);
      },
    },
    webBaseUrl: 'https://app.example.test',
    log: (line) => w.logs.push(line),
    alerts: { alert: (name, context) => over.alerts?.push({ name, context: { ...context } }) },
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
        code: verificationCodeOf(TOKEN),
        link: `https://app.example.test/verify/receipts#${TOKEN}`,
      },
    });
    // F2: a key per render, UUIDs only, under the receipt's own prefix; the recorded key is the one written.
    const key = w.doc!.pdfKey!;
    expect(key).toMatch(KEY_RE);
    expect(w.objects.get(key)).toEqual(Uint8Array.from([...PDF, 1]));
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
    w.templates[1] = { ...w.templates[1]!, logoFingerprint: { sha256: 'b'.repeat(64), sizeBytes: 4 } };
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.template).toMatchObject({
      version: 2,
      footerText: 'Thank you',
      logo: { contentType: 'image/png', bytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47) },
      signature: null,
    });
    expect(w.doc?.templateVersion).toBe(2);
    expect(w.outbox[0]!.payload.templateVersion).toBe(2);
    // m2: the image is read only as the bytes recorded when the version was written.
    expect(w.reads).toEqual([{ key: logoKey, expected: { sha256: 'b'.repeat(64), sizeBytes: 4 } }]);
  });

  it('RCT-01: a receipt the tenant cannot see renders nothing (not_found)', async () => {
    const w = world();
    expect(await service(w).renderIssued({ ...issued(), receiptId: '0196f4d0-5555-7aaa-8bbb-0000000000ff' })).toBe(
      'not_found',
    );
    expect(w.rendered).toHaveLength(0);
  });
});

describe('I5 slice 6 fix: names at issue, a key per render, the claim, the settled list and the batched reads', () => {
  it('OQ-161: the payer and collector names are sealed at the first render (ADR-0014 subject keys, bound to the receipt id) and every later copy prints them', async () => {
    const w = world();
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect([...w.sealed.values()]).toEqual([
      { subject: MEMBER, label: RECEIPT, name: 'Asha Synthetic' },
      { subject: COLLECTOR, label: RECEIPT, name: 'Front Desk One' },
    ]);
    expect(w.doc!.facts).toMatchObject({ payerNameSealed: 'sealed-1', collectorNameSealed: 'sealed-2' });
    expect(JSON.stringify(w.doc)).not.toContain('Asha Synthetic');
    // The member and the collector are renamed; the reversal's copy still prints the names of the original.
    w.memberName = 'Renamed Member';
    w.collectorName = 'Renamed Collector';
    w.receipt = receiptRow({ state: 'cancelled', version: 2, paymentState: 'reversed', cancelledAt: ISSUED_AT });
    w.payment = paymentRow({ state: 'reversed' });
    expect(await service(w).renderCancelled(issued(EVENT_2))).toBe('rendered');
    expect(w.rendered[1]!.document).toMatchObject({ payerName: 'Asha Synthetic', collectorName: 'Front Desk One' });
    // The published names are read once, at the first render only.
    expect(w.calls).toMatchObject({ members: 1, collectors: 1 });
  });

  it('OQ-161 / ADM-08: after the payer and the collector are erased (keys shredded) a later copy prints a dash for each', async () => {
    const w = world();
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    w.shredded.add(MEMBER);
    w.shredded.add(COLLECTOR);
    w.receipt = receiptRow({ state: 'cancelled', version: 2, paymentState: 'reversed', cancelledAt: ISSUED_AT });
    w.payment = paymentRow({ state: 'reversed' });
    expect(await service(w).renderCancelled(issued(EVENT_2))).toBe('rendered');
    expect(w.rendered[1]!.document).toMatchObject({ payerName: '—', collectorName: '—' });
  });

  it('F2: every render prints the persisted facts row; a row another render persisted first wins and is what prints', async () => {
    const w = world();
    w.concurrentDoc = {
      receiptId: RECEIPT,
      facts: {
        propertyName: 'Green Meadows',
        propertyAddress: [],
        issuerName: 'Synthetic Maintenance Trust',
        taxRegistration: null,
        unitLabel: 'A-101-FIRST',
        payerMemberId: MEMBER,
        collectorUserId: null,
        payerNameSealed: null,
        collectorNameSealed: null,
      },
      templateVersion: null,
      pdfKey: null,
      renderedReceiptVersion: null,
      renderedAt: null,
      deliveredReceiptVersion: null,
      deliveryOutcome: null,
    };
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.document.unitLabel).toBe('A-101-FIRST');
  });

  it('F2: a stalled older render finishing after a newer one never replaces the recorded PDF (its claim was taken over)', async () => {
    const w = world();
    let resume!: () => void;
    const stalled = new Promise<void>((r) => (resume = r));
    let entered!: () => void;
    const inRender = new Promise<void>((r) => (entered = r));
    const old = service(w, {
      render: async () => {
        entered();
        await stalled;
      },
    }).renderIssued(issued());
    await inRender;
    // The lease lapses: the claim is taken over by a newer render of the cancelled receipt.
    w.claim = null;
    w.receipt = receiptRow({ state: 'cancelled', version: 2, paymentState: 'reversed', cancelledAt: ISSUED_AT });
    w.payment = paymentRow({ state: 'reversed' });
    expect(await service(w).renderCancelled(issued(EVENT_2))).toBe('rendered');
    const recorded = w.doc!.pdfKey!;
    const newer = w.objects.get(recorded);
    resume();
    // The older render still holds a rendered PDF, but no claim: it records nothing and is retried (then finds it current).
    expect(await old).toBe('in_progress');
    expect(w.doc!.pdfKey).toBe(recorded);
    expect(w.doc!.renderedReceiptVersion).toBe(2);
    expect(w.objects.get(recorded)).toEqual(newer);
    // Its own object went under its own key and replaced nothing.
    const keys = [...w.objects.keys()].filter((k) => KEY_RE.test(k));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(w.outbox.map((e) => e.payload.receiptVersion)).toEqual([2]);
    expect(await service(w).renderIssued(issued())).toBe('current');
  });

  it('F3 / RCT-06: a cancelled receipt prints the invoices it settled when issued (the original rows, not the reversals) beside the cancel note', async () => {
    const w = world();
    w.allocations = [
      allocationRow(),
      allocationRow({
        id: '0196f4d0-5555-7aaa-8bbb-0000000000c2',
        amountMinor: -118_000n,
        reversesId: '0196f4d0-5555-7aaa-8bbb-0000000000c1',
      }),
    ];
    w.receipt = receiptRow({ state: 'cancelled', version: 2, paymentState: 'reversed', cancelledAt: ISSUED_AT });
    w.payment = paymentRow({ state: 'reversed' });
    expect(await service(w).renderCancelled(issued())).toBe('rendered');
    expect(w.rendered[0]!.document).toMatchObject({
      settled: [{ invoiceNumber: 'GM/2627/000003', amount: '₹ 1,180.00' }],
      settledTitle: 'Invoices settled when issued',
      cancelNote: 'Cancelled on 2026-11-23: the payment was reversed',
    });
  });

  it('F3 / BR-PAY-05: a provisional receipt with nothing allocated yet prints "On realisation", never advance credit', async () => {
    const w = world();
    w.allocations = [];
    w.receipt = receiptRow({ state: 'provisional' });
    w.payment = paymentRow({ mode: 'cheque', state: 'received', chequeNumber: '00123456', bankName: 'Synthetic Bank' });
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.rendered[0]!.document).toMatchObject({
      settled: [],
      settledEmptyText: 'On realisation',
      advanceAfter: null,
    });
  });

  it('m3: the settled invoices are read in one batch and the ledger effect in one read (never the whole ledger)', async () => {
    const w = world();
    w.allocations = [
      allocationRow(),
      allocationRow({
        id: '0196f4d0-5555-7aaa-8bbb-0000000000c3',
        invoiceId: '0196f4d0-5555-7aaa-8bbb-0000000000a9',
        amountMinor: 1n,
      }),
    ];
    expect(await service(w).renderIssued(issued())).toBe('rendered');
    expect(w.calls.invoiceNumbers).toEqual([[INVOICE, '0196f4d0-5555-7aaa-8bbb-0000000000a9']]);
    expect(w.calls).toMatchObject({ ledgerList: 0, effects: 1 });
  });

  it('m4 / RCT-01 / NFR-13: the first render logs its latency from issue (ids only) and alerts when over 60 seconds', async () => {
    const w = world();
    const alerts: { name: string; context: Record<string, unknown> }[] = [];
    expect(await service(w, { alerts }).renderIssued(issued())).toBe('rendered');
    expect(w.logs.at(-1)).toMatchObject({ msg: 'receipt rendered', receiptId: RECEIPT, renderLatencyMs: 30_000 });
    expect(alerts).toEqual([]);
    const late = world();
    expect(await service(late, { alerts, now: new Date('2026-11-23T05:01:01Z') }).renderIssued(issued())).toBe(
      'rendered',
    );
    expect(alerts).toEqual([
      {
        name: 'receipt_render_slow',
        context: { tenantId: TENANT, propertyId: PROPERTY, receiptId: RECEIPT, renderLatencyMs: 61_000 },
      },
    ]);
  });
});

describe('RCT-08 / ADR-0008 A2 and B the public verification (OQ-159, OQ-160)', () => {
  const stored: VerifiableReceipt = {
    number: 'RC/2627/000007',
    issueDate: '2026-11-23',
    amountMinor: 118_000n,
    state: 'issued',
    propertyName: 'Green Meadows',
    tokenHmac: Uint8Array.of(9, 9, 9),
    tokenHmacKeyVersion: 1,
  };
  function verifier(row: VerifiableReceipt | null, allowed = true) {
    const calls: { lookups: { tenantId: string; hmac: number[] }[]; hits: string[]; opened: string[]; reads: number } =
      {
        lookups: [],
        hits: [],
        opened: [],
        reads: 0,
      };
    const svc = new ReceiptVerificationService({
      lookup: {
        find: async (tenantId, hmac) => {
          calls.lookups.push({ tenantId, hmac: [...hmac] });
          return row;
        },
      },
      codec: {
        // OQ-159: the tenant decrypted from the token's prefix and the HMAC of the whole token under its own key version.
        open: (token) => {
          calls.opened.push(token);
          return { tenantId: token === TOKEN ? TENANT : OTHER_TENANT, hmac: Uint8Array.of(9, 9, 9), keyVersion: 1 };
        },
        verify: (token, hmac, version) => token === TOKEN && version === 1 && hmac[0] === 9,
      },
      limiter: {
        hit: async (key) => {
          calls.hits.push(key);
          return { allowed };
        },
      },
    });
    const read = (value: unknown) => () => {
      calls.reads += 1;
      return value;
    };
    return { svc, calls, read };
  }
  const OTHER_TENANT = '0195f3a0-0000-7000-8000-000000000009';

  it.each([
    ['issued', 'VALID'],
    ['provisional', 'SUBJECT_TO_REALISATION'],
    ['cancelled', 'CANCELLED'],
  ] as const)('RCT-08: a %s receipt answers status %s and exactly the five fields', async (state, status) => {
    const { svc, calls, read } = verifier({ ...stored, state });
    const r = await svc.verify(read(TOKEN), { ...META, ip: '203.0.113.7' });
    expect(r.ok && r.value).toEqual({
      number: 'RC/2627/000007',
      date: '2026-11-23',
      amount: { minor: 118_000n, currency: 'INR' },
      propertyName: 'Green Meadows',
      status,
    });
    // OQ-159: one lookup, under the tenant the token carries, by the HMAC of the whole token; the request counts first.
    expect(calls.lookups).toEqual([{ tenantId: TENANT, hmac: [9, 9, 9] }]);
    expect(calls.hits).toEqual(['receipt-verify:203.0.113.7']);
  });

  it('RCT-08 / F4: an unknown, malformed or mismatched token, or no token at all, is NOT_FOUND with no detail after one lookup each', async () => {
    for (const [row, token] of [
      [null, TOKEN],
      [stored, 'RC/2627/000007'],
      [stored, 'x'],
      [stored, undefined],
      [stored, 42],
      [stored, 'AbCdEfGhIjKlMnOpQrSt_-'],
      [{ ...stored, tokenHmacKeyVersion: 2 }, TOKEN],
      [{ ...stored, propertyName: null }, TOKEN],
    ] as const) {
      const { svc, calls, read } = verifier(row);
      const r = await svc.verify(read(token), META);
      expect(r.ok, String(token)).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('NOT_FOUND');
        expect(r.error.details ?? []).toEqual([]);
      }
      // Comparable cost: a malformed token still makes one lookup (with a stand-in token), never zero.
      expect(calls.lookups, String(token)).toHaveLength(1);
    }
  });

  it('RCT-08 / NFR-07: over the limit of its source the answer is RATE_LIMITED, before the body is read and before any lookup', async () => {
    const { svc, calls, read } = verifier(stored, false);
    const r = await svc.verify(read(TOKEN), META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(calls.reads).toBe(0);
    expect(calls.opened).toEqual([]);
    expect(calls.lookups).toEqual([]);
  });

  it('NFR-08 / OQ-159: a token whose prefix names another tenant is looked up only under that tenant; finding nothing there it is NOT_FOUND', async () => {
    const forged = composeVerificationToken(1, new Uint8Array(16).fill(1), new Uint8Array(16).fill(9));
    const { svc, calls, read } = verifier(null);
    const r = await svc.verify(read(forged), META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(calls.lookups.map((l) => l.tenantId)).toEqual([OTHER_TENANT]);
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
      payerNameSealed: 'sealed-1',
      collectorNameSealed: 'sealed-2',
    },
    templateVersion: null,
    pdfKey: receiptPdfRenderKey(TENANT, PROPERTY, RECEIPT, '0196f4d0-5555-7aaa-8bbb-0000000000d1'),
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
  // I7 slice 3 (OQ-342, ADR-0018 architect M4): the notifier requests the notice through its unit of work and no longer filters
  // channels by the plan; the plan's channels are decided in Communications (BR-COM-01), so `channels` is gone.
  function notifier(w: World, _channels: readonly string[]) {
    const sent: NotificationRequest[] = [];
    const uow = {
      run: async (_s: unknown, fn: (tx: ReceivablesTx) => Promise<unknown>) =>
        fn({ ...txOf(w), notifications: { request: async (r: NotificationRequest) => void sent.push(r) } }),
    } as unknown as ReceivablesUnitOfWork;
    const n = new ReceivablesNotifier({ uow });
    return { n, sent };
  }

  it('RCT-05 / OQ-342: one notice request (no channel: every channel the policy allows) goes to the payer, ids only; the outcome is recorded', async () => {
    const w = world();
    w.doc = docRow();
    const { n, sent } = notifier(w, ['in_app', 'email', 'whatsapp']);
    expect(await n.handleReceiptRendered(input())).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      recipient: { memberId: MEMBER },
      templateKey: 'receivables.receipt.issued',
      data: { receiptId: RECEIPT, state: 'issued', receiptVersion: 1 },
      idempotencyKey: EVENT,
    });
    expect(sent[0]?.channel ?? null).toBeNull();
    expect(w.delivered).toEqual([{ version: 1, outcome: 'sent' }]);
    expect(JSON.stringify(sent)).not.toContain('RC/2627');
  });

  it('OQ-108 / ADR-0018 (architect M4): with no plan channel the request is still written; Communications records channel_not_in_plan per channel and the in-app item (the receipt stays under /me)', async () => {
    const w = world();
    w.doc = docRow();
    const { n, sent } = notifier(w, ['whatsapp']);
    expect(await n.handleReceiptRendered(input())).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(w.delivered).toEqual([{ version: 1, outcome: 'sent' }]);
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
    const unfingerprintable = new Set<string>();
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
      {
        fingerprintOf: async (key) => {
          const o = stored.get(key);
          return o && !unfingerprintable.has(key) ? { sha256: 'a'.repeat(64), sizeBytes: o.sizeBytes } : null;
        },
      },
    );
    return { svc, rows, images, stored, audits, unfingerprintable };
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
    // m2: the image is frozen once named: its SHA-256 and size are recorded with the version, the signature has none.
    expect(t.rows.at(-1)).toMatchObject({
      logoImageId: up.value.imageId,
      logoFingerprint: { sha256: 'a'.repeat(64), sizeBytes: 2048 },
      signatureFingerprint: null,
    });
  });

  it('m2: an image whose bytes cannot be fingerprinted is refused (the version would not be frozen)', async () => {
    const t = templates();
    const up = await t.svc.requestImageUpload(
      ACCOUNTANT,
      PROPERTY,
      { purpose: 'logo', contentType: 'image/png' },
      META,
      { key: 'template-upload-key-0002', requestHash: 'h2' },
    );
    if (!up.ok) throw new Error('upload refused');
    const key = templateImageKeyOf(TENANT, PROPERTY, up.value.imageId);
    t.stored.set(key, { contentType: 'image/png', sizeBytes: 2048 });
    t.unfingerprintable.add(key);
    const r = await t.svc.put(
      ACCOUNTANT,
      PROPERTY,
      { version: 0, footerText: null, logoImageId: up.value.imageId, signatureImageId: null },
      META,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(t.rows).toEqual([]);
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
