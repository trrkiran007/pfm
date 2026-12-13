import { describe, expect, it } from 'vitest';
import { RECEIPT_ATTACHMENT_PDF_NAME, ReceiptAttachmentQuery } from './receipt-attachments';
import type { ReceivablesUnitOfWork } from './ports';

const T = '01936f00-0000-7000-8000-000000000001';
const P = '01936f00-0000-7000-8000-000000000002';
const R = '01936f00-0000-7000-8000-000000000003';
const COPY = '01936f00-0000-7000-8000-000000000004';
const OTHER = '01936f00-0000-7000-8000-000000000005';
const PDF = new Uint8Array([37, 80, 68, 70]);
const COPY_PDF = new Uint8Array([37, 80, 68, 70, 2]);

function setup(
  state: {
    version?: number;
    rendered?: number | null;
    key?: string | null;
    copyOf?: string;
    copyKey?: string | null;
  } = {},
) {
  const scopes: unknown[] = [];
  const reads: string[] = [];
  const receipt = { id: R, version: state.version ?? 1 };
  const doc = {
    receiptId: R,
    pdfKey: state.key === undefined ? `tenants/${T}/receipts/${R}.pdf` : state.key,
    renderedReceiptVersion: state.rendered === undefined ? 1 : state.rendered,
  };
  const copy = {
    id: COPY,
    receiptId: state.copyOf ?? R,
    pdfKey: state.copyKey === undefined ? `tenants/${T}/receipts/${COPY}.pdf` : state.copyKey,
  };
  const tx = {
    receipts: { get: async (id: string) => (id === R ? receipt : null) },
    receiptDocuments: { get: async (id: string) => (id === R ? doc : null) },
    receiptReprints: { get: async (id: string) => (id === COPY ? copy : null) },
  };
  const uow = {
    run: async (scope: unknown, fn: (t: unknown) => Promise<unknown>) => {
      scopes.push(scope);
      return fn(tx);
    },
  } as unknown as ReceivablesUnitOfWork;
  const objects = {
    getObject: async (key: string) => {
      reads.push(key);
      return key.includes(COPY) ? COPY_PDF : PDF;
    },
  };
  return { q: new ReceiptAttachmentQuery({ uow, objects }), scopes, reads };
}

describe('OQ-322 receipt attachment query (I7 slice 5)', () => {
  it('OQ-322: the rendered PDF of the current receipt version is read by its UUID key in the property scope, named receipt.pdf', async () => {
    const { q, scopes, reads } = setup();
    await expect(q.receiptPdf(T, P, { receiptId: R, reprintId: null })).resolves.toEqual({
      fileName: RECEIPT_ATTACHMENT_PDF_NAME,
      content: PDF,
    });
    expect(RECEIPT_ATTACHMENT_PDF_NAME).toBe('receipt.pdf');
    expect(scopes).toEqual([{ tenantId: T, propertyId: P, userId: null }]);
    expect(reads).toEqual([`tenants/${T}/receipts/${R}.pdf`]);
  });

  it('OQ-322: not rendered yet, or rendered for an older version (a cancellation not re-rendered): null (the dispatch retries)', async () => {
    await expect(
      setup({ key: null, rendered: null }).q.receiptPdf(T, P, { receiptId: R, reprintId: null }),
    ).resolves.toBeNull();
    await expect(
      setup({ version: 2, rendered: 1 }).q.receiptPdf(T, P, { receiptId: R, reprintId: null }),
    ).resolves.toBeNull();
  });

  it('OQ-322 / NFR-08: an unknown receipt (another tenant’s under RLS) answers null and reads no object', async () => {
    const { q, reads } = setup();
    await expect(q.receiptPdf(T, P, { receiptId: OTHER, reprintId: null })).resolves.toBeNull();
    expect(reads).toEqual([]);
  });

  it('OQ-322: a duplicate attaches its copy’s PDF, only when the copy belongs to the receipt and is rendered', async () => {
    await expect(setup().q.receiptPdf(T, P, { receiptId: R, reprintId: COPY })).resolves.toEqual({
      fileName: 'receipt.pdf',
      content: COPY_PDF,
    });
    await expect(setup({ copyOf: OTHER }).q.receiptPdf(T, P, { receiptId: R, reprintId: COPY })).resolves.toBeNull();
    await expect(setup({ copyKey: null }).q.receiptPdf(T, P, { receiptId: R, reprintId: COPY })).resolves.toBeNull();
  });

  it('OQ-322: a store that cannot read answers null', async () => {
    const { q } = setup();
    const noRead = new ReceiptAttachmentQuery({
      uow: (q as unknown as { d: { uow: ReceivablesUnitOfWork } }).d.uow,
      objects: { getObject: async () => null },
    });
    await expect(noRead.receiptPdf(T, P, { receiptId: R, reprintId: null })).resolves.toBeNull();
  });
});

describe('OQ-394 (R35) the PDF of the receipt version the notice names', () => {
  it('OQ-394: the named version when it is current and rendered; not_current when the receipt moved on (link-only)', async () => {
    await expect(
      setup({ version: 1, rendered: 1 }).q.receiptPdf(T, P, { receiptId: R, reprintId: null }, { receiptVersion: 1 }),
    ).resolves.toEqual({ fileName: RECEIPT_ATTACHMENT_PDF_NAME, content: PDF });
    const moved = setup({ version: 2, rendered: 2 });
    await expect(moved.q.receiptPdf(T, P, { receiptId: R, reprintId: null }, { receiptVersion: 1 })).resolves.toBe(
      'not_current',
    );
    expect(moved.reads).toEqual([]);
  });
  it('OQ-394: the named version not rendered yet answers null (retried; link-only on the last attempt)', async () => {
    await expect(
      setup({ version: 2, rendered: 1 }).q.receiptPdf(T, P, { receiptId: R, reprintId: null }, { receiptVersion: 2 }),
    ).resolves.toBeNull();
  });
});
