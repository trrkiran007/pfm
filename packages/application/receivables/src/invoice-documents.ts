import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { invoicePdfKey } from './storage-keys';
import { releaseRenderClaim, takeRenderClaim } from './render-claim';
import type { InvoiceLineRow, InvoiceRow, ReceivablesObjectStore, ReceivablesUnitOfWork } from './ports';

/** The inbox name of the invoice PDF consumer (ADR-0006): one name for this consumer, its own retry budget in the worker. */
export const INVOICE_PDF_CONSUMER = 'receivables.invoice-pdf-renderer';

/**
 * BIL-07: what a PDF of one posted invoice shows, read from the stored invoice only (BR-BIL-03). Names are opened from their
 * sealed form; no contact detail, bank identifier or live unit or member fact is in it (OQ-78).
 */
export interface InvoiceDocumentSnapshot {
  readonly invoiceId: string;
  readonly number: string;
  readonly status: string;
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
  /** OQ-77: the signed-in deep link by UUID, as a path. */
  readonly deepLink: string;
}

/** The port the worker binds to the HTML template and the headless renderer (ADR-0003, OQ-79). */
export interface InvoicePdfRenderer {
  renderInvoice(snapshot: InvoiceDocumentSnapshot): Promise<Uint8Array>;
}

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
    status: row.status,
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
    deepLink: `/invoices/${row.id}`,
  };
}

/**
 * BIL-07 / BR-BIL-03: renders the PDF of a posted invoice from its stored snapshot. A re-render writes the same key with the
 * same content. The transaction is the unit of the effect: see renderPosted.
 */
export class InvoiceDocumentService {
  constructor(private readonly d: InvoiceDocumentDeps) {}

  /**
   * F5 rework (CLAUDE.md 9): the claim, the render and the put run in three steps, and only the two short steps hold a
   * transaction. Simultaneous deliveries of one event: one takes the claim, the others report 'in_progress' (the worker waits)
   * and then find the inbox record, so the PDF is rendered once. A failed render releases the claim and rethrows: no inbox
   * row, no key, and the redelivery renders.
   */
  async renderPosted(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly invoiceId: string;
    readonly eventId: string;
  }): Promise<InvoicePdfOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const ownerId = this.d.ids.next();
    const step = await takeRenderClaim(
      this.d.uow,
      scope,
      {
        consumer: INVOICE_PDF_CONSUMER,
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
      const snapshot = await this.d.uow.snapshot(scope, async (tx) => {
        const row = await tx.invoices.get(input.invoiceId);
        if (!row) return null;
        const lines = (await tx.invoices.linesOf([row.id])).get(row.id) ?? [];
        const billToName =
          row.billToMemberId && row.billToSealed
            ? await tx.billTo.open(row.billToMemberId, row.billToSealed, row.id)
            : null;
        return snapshotOf(row, lines, billToName);
      });
      if (snapshot === null) {
        await releaseRenderClaim(this.d.uow, scope, INVOICE_PDF_CONSUMER, input.invoiceId, ownerId);
        return 'not_found';
      }
      // No transaction is open while the PDF is rendered and stored (F5 rework, M4 lesson).
      const pdf = await this.d.renderer.renderInvoice(snapshot);
      await this.d.objects.putObject(key, pdf, 'application/pdf');
      return await this.d.uow.run(scope, async (tx): Promise<InvoicePdfOutcome> => {
        await tx.inbox.lock(`${INVOICE_PDF_CONSUMER}:${input.invoiceId}`);
        await tx.renderClaims.release({ consumer: INVOICE_PDF_CONSUMER, subjectId: input.invoiceId, ownerId });
        if (await tx.inbox.seen(INVOICE_PDF_CONSUMER, input.eventId)) return 'duplicate';
        await tx.invoices.setPdfKey(input.invoiceId, key);
        await tx.inbox.record(INVOICE_PDF_CONSUMER, input.eventId, input.tenantId);
        return 'rendered';
      });
    } catch (e) {
      await releaseRenderClaim(this.d.uow, scope, INVOICE_PDF_CONSUMER, input.invoiceId, ownerId).catch(
        () => undefined,
      );
      throw e;
    }
  }
}
