import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { invoicePdfKey } from './storage-keys';
import { releaseRenderClaim, takeRenderClaim } from './render-claim';
import { TEMPLATE_IMAGE_MAX_BYTES, templateVersionInForce } from '@propsquare/domain-receivables';
import type { InvoiceLineRow, InvoiceRow, ReceivablesObjectStore, ReceivablesUnitOfWork } from './ports';
import type { DocumentTemplateContent, TemplateImage, TemplateImageRow } from './receipt-documents';

/** The inbox name of the invoice PDF consumer (ADR-0006): one name for this consumer, its own retry budget in the worker. */
export const INVOICE_PDF_CONSUMER = 'receivables.invoice-pdf-renderer';
/**
 * O1 (OQ-93): the inbox name of the consumer of invoice.cancelled.v1, which re-renders the invoice PDF with its CANCELLED
 * watermark. It shares the render lease of INVOICE_PDF_CONSUMER, so a render of an invoice never overlaps another one.
 */
export const INVOICE_CANCEL_RENDERER_CONSUMER = 'receivables.invoice-cancel-renderer';

/**
 * BIL-07: what a PDF of one invoice shows, read from the stored invoice only (BR-BIL-03). Names are opened from their sealed
 * form; no contact detail, bank identifier or live unit or member fact is in it (OQ-78). O1: the settlement status is not part
 * of it; a cancelled invoice carries its cancellation date (property-local) and the template shows the CANCELLED watermark.
 */
export interface InvoiceDocumentSnapshot {
  readonly invoiceId: string;
  readonly number: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly entityLegalName: string;
  readonly entityTaxRegistration: string | null;
  readonly billToName: string | null;
  readonly unitLabel: string | null;
  readonly lines: readonly {
    readonly kind: 'charge' | 'round_off';
    readonly description: string;
    readonly hsnSac: string | null;
    readonly taxRateBp: bigint;
    readonly amountMinor: bigint;
    readonly taxMinor: bigint;
    readonly cgstMinor: bigint;
    readonly sgstMinor: bigint;
  }[];
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
  readonly previousBalanceMinor: bigint;
  /** C1 (fix 3): true once the invoice is cancelled (cancelled_at set); the CANCELLED mark follows it. */
  readonly cancelled: boolean;
  /** O1 (OQ-93): the property-local date the invoice was cancelled, or null while it is not cancelled or the date is unknown. */
  readonly cancelledOn: string | null;
  /** OQ-77: the signed-in deep link by UUID, as a path. */
  readonly deepLink: string;
  /** I5 slice 6 (RCT-04, OQ-100): the template version in force when the invoice was posted, or none. */
  readonly template?: DocumentTemplateContent | null;
}

/** The port the worker binds to the HTML template and the headless renderer (ADR-0003, OQ-79). */
export interface InvoicePdfRenderer {
  renderInvoice(snapshot: InvoiceDocumentSnapshot): Promise<Uint8Array>;
}

/** `in_progress`: another delivery holds the render lease of the invoice; the worker waits and asks again. */
export type InvoicePdfOutcome = 'rendered' | 'duplicate' | 'not_found' | 'in_progress';

export interface InvoiceDocumentDeps {
  readonly uow: ReceivablesUnitOfWork;
  readonly objects: ReceivablesObjectStore;
  readonly renderer: InvoicePdfRenderer;
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

function snapshotOf(
  row: InvoiceRow,
  lines: readonly InvoiceLineRow[],
  billToName: string | null,
): InvoiceDocumentSnapshot {
  if (row.number === null) throw new Error('a posted invoice has a number (BR-MNY-05)');
  return {
    invoiceId: row.id,
    number: row.number,
    issueDate: row.issueDate,
    dueDate: row.dueDate,
    entityLegalName: row.entityLegalName,
    entityTaxRegistration: row.entityTaxRegistration,
    billToName,
    unitLabel: row.unitLabel ?? null,
    lines: lines.map((l) => ({
      kind: l.kind,
      description: l.description,
      hsnSac: l.hsnSac,
      taxRateBp: l.taxRateBp,
      amountMinor: l.amountMinor,
      taxMinor: l.taxMinor,
      cgstMinor: l.cgstMinor,
      sgstMinor: l.sgstMinor,
    })),
    subtotalMinor: row.subtotalMinor,
    taxMinor: row.taxMinor,
    roundOffMinor: row.roundOffMinor,
    totalMinor: row.totalMinor,
    previousBalanceMinor: row.previousBalanceMinor,
    cancelled: row.cancelledAt !== null,
    cancelledOn: row.cancelledOn ?? null,
    deepLink: `/invoices/${row.id}`,
  };
}

/**
 * BIL-07 / BR-BIL-03 / O1: renders the PDF of an invoice from its stored state at render time. A re-render writes the same key.
 * The claim, the render and the record are three steps (F5 rework, CLAUDE.md 9): see renderInvoiceDocument.
 */
export class InvoiceDocumentService {
  constructor(private readonly d: InvoiceDocumentDeps) {}

  /** BIL-07: the invoice.posted.v1 consumer. */
  async renderPosted(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly invoiceId: string;
    readonly eventId: string;
  }): Promise<InvoicePdfOutcome> {
    return this.renderInvoiceDocument(INVOICE_PDF_CONSUMER, input);
  }

  /** O1 (OQ-93): the invoice.cancelled.v1 consumer: the same key, rendered again with the CANCELLED watermark. */
  async renderCancelled(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly invoiceId: string;
    readonly eventId: string;
  }): Promise<InvoicePdfOutcome> {
    return this.renderInvoiceDocument(INVOICE_CANCEL_RENDERER_CONSUMER, input);
  }

  /**
   * F5 rework (CLAUDE.md 9): the claim, the render and the put run in three steps, and only the two short steps hold a
   * transaction. The claim is shared by both consumers of the invoice, so a render never overlaps another one and the last
   * object written is the one for the state read last. Simultaneous deliveries of one event: one takes the claim, the others
   * report 'in_progress' (the worker waits) and then find the inbox record. A failed render releases the claim and rethrows.
   */
  private async renderInvoiceDocument(
    inboxConsumer: string,
    input: {
      readonly tenantId: string;
      readonly propertyId: string;
      readonly invoiceId: string;
      readonly eventId: string;
    },
  ): Promise<InvoicePdfOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const ownerId = this.d.ids.next();
    const step = await takeRenderClaim(
      this.d.uow,
      scope,
      {
        claimant: INVOICE_PDF_CONSUMER,
        inboxConsumer,
        subjectId: input.invoiceId,
        eventId: input.eventId,
        ownerId,
        now: () => this.d.clock.now(),
      },
      async (tx) => ((await tx.invoices.get(input.invoiceId)) ? null : 'not_found'),
    );
    if ('done' in step) return step.done;
    if ('busy' in step) return 'in_progress';
    const key = invoicePdfKey(input.tenantId, input.propertyId, input.invoiceId);
    try {
      const read = await this.d.uow.snapshot(scope, async (tx) => {
        const row = await tx.invoices.get(input.invoiceId);
        if (!row) return null;
        const lines = (await tx.invoices.linesOf([row.id])).get(row.id) ?? [];
        const billToName =
          row.billToMemberId && row.billToSealed
            ? await tx.billTo.open(row.billToMemberId, row.billToSealed, row.id)
            : null;
        // RCT-04 / OQ-100: the version recorded at the first render, else the one in force when the invoice was posted.
        const recorded = row.documentTemplateVersion ?? null;
        const version = recorded ?? templateVersionInForce(await tx.documentTemplates.versions(), row.createdAt);
        const template = version === null ? null : await tx.documentTemplates.get(version);
        const logo = template?.logoImageId ? await tx.documentTemplates.image(template.logoImageId) : null;
        const signature = template?.signatureImageId
          ? await tx.documentTemplates.image(template.signatureImageId)
          : null;
        return {
          snapshot: snapshotOf(row, lines, billToName),
          template,
          logo,
          signature,
          record: recorded === null ? version : null,
        };
      });
      const snapshot =
        read === null
          ? null
          : {
              ...read.snapshot,
              template: read.template
                ? {
                    version: read.template.version,
                    footerText: read.template.footerText,
                    logo: await this.imageOf(read.logo),
                    signature: await this.imageOf(read.signature),
                  }
                : null,
            };
      if (snapshot === null || read === null) {
        await releaseRenderClaim(this.d.uow, scope, INVOICE_PDF_CONSUMER, input.invoiceId, ownerId);
        return 'not_found';
      }
      // No transaction is open while the PDF is rendered and stored (F5 rework, M4 lesson).
      const pdf = await this.d.renderer.renderInvoice(snapshot);
      await this.d.objects.putObject(key, pdf, 'application/pdf');
      return await this.d.uow.run(scope, async (tx): Promise<InvoicePdfOutcome> => {
        await tx.inbox.lock(`${INVOICE_PDF_CONSUMER}:${input.invoiceId}`);
        await tx.renderClaims.release({ consumer: INVOICE_PDF_CONSUMER, subjectId: input.invoiceId, ownerId });
        if (await tx.inbox.seen(inboxConsumer, input.eventId)) return 'duplicate';
        await tx.invoices.setPdfKey(input.invoiceId, key);
        if (read.record !== null) await tx.invoices.setDocumentTemplateVersion?.(input.invoiceId, read.record);
        await tx.inbox.record(inboxConsumer, input.eventId, input.tenantId);
        return 'rendered';
      });
    } catch (e) {
      await releaseRenderClaim(this.d.uow, scope, INVOICE_PDF_CONSUMER, input.invoiceId, ownerId).catch(
        () => undefined,
      );
      throw e;
    }
  }

  /** RCT-04: one template image's bytes for the renderer (bounded), or null when the store has none or cannot read. */
  private async imageOf(row: TemplateImageRow | null): Promise<TemplateImage | null> {
    if (!row || !this.d.objects.getObject) return null;
    const bytes = await this.d.objects.getObject(row.key);
    if (!bytes || bytes.length === 0 || bytes.length > TEMPLATE_IMAGE_MAX_BYTES) return null;
    return { contentType: row.contentType, bytes };
  }
}
