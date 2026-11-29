import type { LocalDate, Uuid } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { InvoiceDocumentService, type InvoiceDocumentSnapshot } from './invoice-documents';
import type { InvoiceRow, ReceivablesTx, ReceivablesUnitOfWork } from './ports';
import { templateImageKeyOf, type DocumentTemplateRow, type TemplateImageRow } from './receipt-documents';
import { PROPERTY, TENANT } from './testing';

/**
 * I5 slice 6, application (RCT-04, OQ-100, BIL-07): an invoice PDF prints the document template version in force when the
 * invoice was posted, and the version is recorded with its render; a later re-render (the O1 cancellation) prints the recorded
 * version, never a newer one, and an invoice posted before any template prints none.
 */
const INVOICE = '0196f4d0-5555-7aaa-8bbb-0000000000d1';
const SIGNATURE = '0196f4d0-5555-7aaa-8bbb-0000000000d2';
const POSTED_AT = new Date('2026-11-15T05:00:00Z');

function harness(invoice: Partial<InvoiceRow>, templates: DocumentTemplateRow[]) {
  const state = { invoice: { ...baseInvoice(), ...invoice } as InvoiceRow, recorded: [] as number[] };
  const objects = new Map<string, Uint8Array>();
  const images = new Map<string, TemplateImageRow>();
  const key = templateImageKeyOf(TENANT, PROPERTY, SIGNATURE);
  images.set(SIGNATURE, { id: SIGNATURE, key, purpose: 'signature', contentType: 'image/jpeg', expiresAt: POSTED_AT });
  objects.set(key, Uint8Array.of(0xff, 0xd8, 0xff));
  const tx = {
    invoices: {
      get: async () => state.invoice,
      linesOf: async () => new Map(),
      setPdfKey: async () => undefined,
      setDocumentTemplateVersion: async (_id: string, version: number) => {
        state.recorded.push(version);
        state.invoice = { ...state.invoice, documentTemplateVersion: version };
      },
    },
    billTo: { open: async () => null },
    documentTemplates: {
      versions: async () => templates.map((t) => ({ version: t.version, createdAt: t.createdAt })),
      get: async (v: number) => templates.find((t) => t.version === v) ?? null,
      image: async (id: string) => images.get(id) ?? null,
    },
    inbox: { seen: async () => false, record: async () => undefined, lock: async () => undefined },
    renderClaims: { take: async () => true, release: async () => undefined },
  } as unknown as ReceivablesTx;
  const uow = {
    run: async (_s: unknown, fn: (t: ReceivablesTx) => Promise<unknown>) => fn(tx),
    snapshot: async (_s: unknown, fn: (t: ReceivablesTx) => Promise<unknown>) => fn(tx),
  } as unknown as ReceivablesUnitOfWork;
  const snapshots: InvoiceDocumentSnapshot[] = [];
  let n = 0;
  const service = new InvoiceDocumentService({
    uow,
    objects: {
      putObject: async () => undefined,
      presignGet: async () => ({ url: 'x', expiresAt: 'y' }),
      getObject: async (k) => objects.get(k) ?? null,
    },
    renderer: {
      renderInvoice: async (s) => {
        snapshots.push(s);
        return Uint8Array.of(1);
      },
    },
    clock: { now: () => new Date('2026-11-25T05:00:00Z') },
    ids: { next: () => `0196f4d0-5555-7aaa-8bbb-${String(++n).padStart(12, '0')}` as Uuid },
  });
  return { state, service, snapshots };
}

function baseInvoice(): Partial<InvoiceRow> {
  return {
    id: INVOICE,
    tenantId: TENANT,
    propertyId: PROPERTY,
    number: 'GM/2627/000003',
    issueDate: '2026-11-15' as LocalDate,
    dueDate: '2026-11-30' as LocalDate,
    entityLegalName: 'Synthetic Maintenance Trust',
    entityTaxRegistration: null,
    billToMemberId: null,
    billToSealed: null,
    subtotalMinor: 100n,
    taxMinor: 0n,
    roundOffMinor: 0n,
    totalMinor: 100n,
    previousBalanceMinor: 0n,
    cancelledAt: null,
    createdAt: POSTED_AT,
    documentTemplateVersion: null,
  };
}

const t = (version: number, at: string, footerText: string | null, signatureImageId: string | null = null) => ({
  version,
  footerText,
  logoImageId: null,
  signatureImageId,
  createdAt: new Date(at),
});
const input = {
  tenantId: TENANT,
  propertyId: PROPERTY,
  invoiceId: INVOICE,
  eventId: '0196f4d0-5555-7aaa-8bbb-0000000000e9',
};

describe('RCT-04 / OQ-100 invoice PDFs print the template in force at posting', () => {
  it('RCT-04: the version in force when the invoice was posted is printed (with its images) and recorded once', async () => {
    const h = harness({}, [t(1, '2026-11-01T00:00:00Z', 'First', SIGNATURE), t(2, '2026-11-20T00:00:00Z', 'Later')]);
    expect(await h.service.renderPosted(input)).toBe('rendered');
    expect(h.snapshots[0]!.template).toMatchObject({
      version: 1,
      footerText: 'First',
      logo: null,
      signature: { contentType: 'image/jpeg', bytes: Uint8Array.of(0xff, 0xd8, 0xff) },
    });
    expect(h.state.recorded).toEqual([1]);
  });

  it('OQ-100: a re-render (the O1 cancellation) prints the recorded version, not the newer one', async () => {
    const h = harness({ documentTemplateVersion: 1, cancelledAt: new Date('2026-11-24T00:00:00Z') }, [
      t(1, '2026-11-01T00:00:00Z', 'First'),
      t(2, '2026-11-20T00:00:00Z', 'Later'),
    ]);
    expect(await h.service.renderCancelled(input)).toBe('rendered');
    expect(h.snapshots[0]!.template?.version).toBe(1);
    expect(h.state.recorded).toEqual([]);
  });

  it('OQ-100: an invoice posted before any template prints none (and nothing is recorded)', async () => {
    const h = harness({}, [t(1, '2026-11-20T00:00:00Z', 'Later')]);
    expect(await h.service.renderPosted(input)).toBe('rendered');
    expect(h.snapshots[0]!.template ?? null).toBeNull();
    expect(h.state.recorded).toEqual([]);
  });
});
