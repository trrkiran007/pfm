import {
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  buildReceiptDocument,
  DEFAULT_SIGNED_LINK_SECONDS,
  footerTextOf,
  isVerificationToken,
  publicVerificationOf,
  receiptCancelCause,
  TEMPLATE_IMAGE_MAX_BYTES,
  templateImageAcceptable,
  templateVersionInForce,
  verificationCodeOf,
  verificationLinkOf,
  type PublicReceiptVerification,
  type ReceiptDocument,
  type ReceiptDocumentFacts,
  type ReceiptState,
  type TemplateImagePurpose,
  type TemplateImageType,
} from '@propsquare/domain-receivables';
import {
  domainError,
  err,
  localDateInZone,
  ok,
  type Actor,
  type Clock,
  type DomainError,
  type IdGenerator,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import { canViewAccount } from './consumer-access';
import type { ConsumerFactsPort } from './consumer-documents';
import { presignDocumentLink, type SignedDocumentLink } from './document-links';
import { releaseRenderClaim, takeRenderClaim } from './render-claim';
import { liveAllocationRows } from './payment-money';
import type { InstrumentUploadSigner, ReceiptTokenRenderReader } from './payments';
import type {
  MemberRef,
  NumberLookupCounter,
  PropertyDirectory,
  R,
  ReceiptRow,
  ReceivablesDeps,
  ReceivablesObjectStore,
  ReceivablesTx,
  ReceivablesUnitOfWork,
} from './ports';

/**
 * I5 slice 6 (RCT-01, RCT-03 to RCT-06, RCT-08, BR-PAY-05, OQ-98, OQ-100, OQ-104, OQ-108, OQ-120, OQ-128; ADR-0006, ADR-0008 A2):
 * receipt documents. The owning context is receivables: the receipt, its payment, allocations, ledger row and number live here,
 * and the per-property template is a billing document setting printed on receipts and invoices alike, so the render reads one
 * schema and the template is versioned beside the documents that print it (CLAUDE.md section 3; tenancy keeps the tenant logo of
 * ORG-02, which is a branding setting, not a document template).
 */

// ---------- Storage keys (ADR-0008: UUIDs only) ----------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function uuid(name: string, value: string): string {
  if (!UUID.test(value)) throw new Error(`${name} is not a UUID; storage keys name ids only (ADR-0008)`);
  return value;
}

/** receivables/{tenantId}/{propertyId}/receipts/{receiptId}.pdf: the rendered PDF of one receipt (RCT-01). */
export function receiptPdfKey(tenantId: string, propertyId: string, receiptId: string): string {
  return `receivables/${uuid('tenantId', tenantId)}/${uuid('propertyId', propertyId)}/receipts/${uuid('receiptId', receiptId)}.pdf`;
}

/** receivables/{tenantId}/{propertyId}/templates/{imageId}: one uploaded template image (RCT-04). */
export function templateImageKeyOf(tenantId: string, propertyId: string, imageId: string): string {
  return `receivables/${uuid('tenantId', tenantId)}/${uuid('propertyId', propertyId)}/templates/${uuid('imageId', imageId)}`;
}

// ---------- Ports (bound in infrastructure; proved over PostgreSQL) ----------

/** RCT-04 / OQ-100: one version of the property's template (append-only; the highest version is in force). */
export interface DocumentTemplateRow {
  readonly version: number;
  readonly footerText: string | null;
  readonly logoImageId: string | null;
  readonly signatureImageId: string | null;
  readonly createdAt: Date;
}

/** RCT-04 / API-07: an image key the upload route issued for one purpose. */
export interface TemplateImageRow {
  readonly id: string;
  readonly key: string;
  readonly purpose: TemplateImagePurpose;
  readonly contentType: TemplateImageType;
  readonly expiresAt: Date;
}

export interface DocumentTemplateRepository {
  versions(): Promise<{ readonly version: number; readonly createdAt: Date }[]>;
  get(version: number): Promise<DocumentTemplateRow | null>;
  latest(): Promise<DocumentTemplateRow | null>;
  /** Inserts `row` as the next version when the highest stored version is `expectedVersion` (0 for none); false when stale. */
  insert(row: DocumentTemplateRow, expectedVersion: number): Promise<boolean>;
  insertImage(row: TemplateImageRow): Promise<void>;
  image(id: string): Promise<TemplateImageRow | null>;
}

/**
 * RCT-03: the facts of a receipt gathered once, at its first render, and stored with its document row. No name is stored: the
 * payer and the collector are kept as ids and their names are read through the published queries at each render.
 */
export interface StoredReceiptFacts {
  readonly propertyName: string;
  readonly propertyAddress: readonly string[];
  readonly issuerName: string;
  readonly taxRegistration: string | null;
  readonly unitLabel: string | null;
  readonly payerMemberId: string | null;
  readonly collectorUserId: string | null;
}

export type ReceiptDeliveryOutcome = 'sent' | 'skipped_no_channel' | 'no_recipient';

/** RCT-01 / RCT-05: the document row of a receipt: its stored facts, the template it prints, its render and its delivery. */
export interface ReceiptDocumentRow {
  readonly receiptId: string;
  readonly facts: StoredReceiptFacts;
  readonly templateVersion: number | null;
  readonly pdfKey: string | null;
  readonly renderedReceiptVersion: number | null;
  readonly renderedAt: Date | null;
  readonly deliveredReceiptVersion: number | null;
  readonly deliveryOutcome: ReceiptDeliveryOutcome | null;
}

export interface ReceiptDocumentRepository {
  get(receiptId: string): Promise<ReceiptDocumentRow | null>;
  /** Writes the row once (facts and template version are fixed from then on); a second insert changes nothing. */
  insert(row: ReceiptDocumentRow): Promise<void>;
  /** Records a render of `receiptVersion` when it is newer than the one recorded; false otherwise. */
  markRendered(
    receiptId: string,
    render: { readonly pdfKey: string; readonly receiptVersion: number; readonly renderedAt: Date },
  ): Promise<boolean>;
  /** Records the delivery of `receiptVersion` when it is newer than the one recorded; false otherwise. */
  markDelivered(receiptId: string, receiptVersion: number, outcome: ReceiptDeliveryOutcome): Promise<boolean>;
}

/** A template image as the renderer embeds it (bytes, never a link: the renderer fetches nothing). */
export interface TemplateImage {
  readonly contentType: TemplateImageType;
  readonly bytes: Uint8Array;
}

/** RCT-04: the template content a document prints. */
export interface DocumentTemplateContent {
  readonly version: number;
  readonly footerText: string | null;
  readonly logo: TemplateImage | null;
  readonly signature: TemplateImage | null;
}

/** The port the worker binds to the HTML template and the headless renderer (ADR-0003, OQ-79). */
export interface ReceiptPdfRenderer {
  renderReceipt(document: ReceiptDocument, template: DocumentTemplateContent | null): Promise<Uint8Array>;
}

/** The published facts a receipt needs (tenancy, property-registry, residency, identity), each read outside a transaction. */
export interface ReceiptFactSources {
  property(
    tenantId: string,
    propertyId: string,
  ): Promise<{ readonly name: string; readonly timezone: string; readonly addressLines: readonly string[] } | null>;
  units(
    tenantId: string,
    propertyId: string,
    unitIds: readonly string[],
  ): Promise<{ readonly id: string; readonly code: string }[]>;
  members(tenantId: string, propertyId: string, memberIds: readonly string[]): Promise<MemberRef[]>;
  primaryOccupants(
    tenantId: string,
    propertyId: string,
    unitIds: readonly string[],
    asOf: Date,
  ): Promise<{ readonly unitId: string; readonly memberId: string }[]>;
  /** The display names of staff users (identity), for the collector of an offline payment. */
  collectorNames(tenantId: string, userIds: readonly string[]): Promise<Map<string, string>>;
}

// ---------- Rendering (RCT-01, RCT-03, RCT-06, OQ-128) ----------

/** The render lease holder of receipts, shared by both receipt consumers (one render of a receipt at a time). */
export const RECEIPT_PDF_RENDERER = 'receivables.receipt-pdf-renderer';
/** The inbox names of the two consumers (ADR-0006). */
export const RECEIPT_ISSUED_RENDER_CONSUMER = 'receivables.receipt-issued-renderer';
export const RECEIPT_CANCELLED_RENDER_CONSUMER = 'receivables.receipt-cancelled-renderer';
/** RCT-05: written when a receipt version is rendered; the notifier delivers it to the payer (ADR-0006, no dual write). */
export const RECEIPT_RENDERED = 'receivables.receipt.rendered.v1';

export interface ReceiptRenderedPayload extends Record<string, unknown> {
  readonly receiptId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly state: ReceiptState;
  readonly receiptVersion: number;
  readonly templateVersion: number | null;
}

/** `current`: the receipt's current version is already rendered (a late or second job renders nothing). */
export type ReceiptRenderOutcome = 'rendered' | 'current' | 'duplicate' | 'not_found' | 'in_progress';

export interface ReceiptDocumentDeps {
  readonly uow: ReceivablesUnitOfWork;
  readonly objects: ReceivablesObjectStore;
  readonly renderer: ReceiptPdfRenderer;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** OQ-120: the renderer-only token read; nothing else reads the token. */
  readonly tokens: ReceiptTokenRenderReader;
  readonly sources: ReceiptFactSources;
  /** The web app's origin (WEB_BASE_URL): the public verification page is on it. */
  readonly webBaseUrl: string;
  /** Ids and outcomes only (CLAUDE.md section 10). */
  readonly log?: (line: Record<string, unknown>) => void;
}

export interface ReceiptRenderInput {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly receiptId: string;
  readonly eventId: string;
}

interface ReceiptReads {
  readonly receipt: ReceiptRow;
  readonly payment: NonNullable<Awaited<ReturnType<ReceivablesTx['payments']['get']>>>;
  readonly account: NonNullable<Awaited<ReturnType<ReceivablesTx['accounts']['get']>>>;
  readonly doc: ReceiptDocumentRow | null;
  readonly settled: { readonly invoiceNumber: string; readonly amountMinor: bigint }[];
  readonly ledger: { readonly balanceAfter: bigint; readonly advanceAfter: bigint } | null;
  readonly entity: { readonly legalName: string; readonly taxRegistration: string | null } | null;
  readonly templateVersions: readonly { readonly version: number; readonly createdAt: Date }[];
}

/**
 * RCT-01 / RCT-03 / RCT-06 / OQ-128: renders a receipt's PDF from its CURRENT state, whatever version the event named. Like the
 * invoice renderer (F5 rework), a short claim, the render with no transaction open, and a short record. The facts that do not
 * live on the receipt (names of places, the unit, the payer and the collector) are gathered at the first render and stored with
 * the document row, so a later render prints the same ones. The PDF is written under the receipt's UUID key; each newer version
 * rendered writes `receipt.rendered.v1` in the recording transaction, and a version already rendered renders nothing.
 */
export class ReceiptDocumentService {
  constructor(private readonly d: ReceiptDocumentDeps) {}

  /** receipt.issued.v1 (provisional or issued) consumer. */
  renderIssued(input: ReceiptRenderInput): Promise<ReceiptRenderOutcome> {
    return this.render(RECEIPT_ISSUED_RENDER_CONSUMER, input);
  }

  /** receipt.cancelled.v1 consumer. */
  renderCancelled(input: ReceiptRenderInput): Promise<ReceiptRenderOutcome> {
    return this.render(RECEIPT_CANCELLED_RENDER_CONSUMER, input);
  }

  private async render(inboxConsumer: string, input: ReceiptRenderInput): Promise<ReceiptRenderOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const ownerId = this.d.ids.next();
    const step = await takeRenderClaim(
      this.d.uow,
      scope,
      {
        claimant: RECEIPT_PDF_RENDERER,
        inboxConsumer,
        subjectId: input.receiptId,
        eventId: input.eventId,
        ownerId,
        now: () => this.d.clock.now(),
      },
      async (tx) => ((await tx.receipts.get(input.receiptId)) ? null : 'not_found'),
    );
    if ('done' in step) return step.done;
    if ('busy' in step) return 'in_progress';
    const release = () => releaseRenderClaim(this.d.uow, scope, RECEIPT_PDF_RENDERER, input.receiptId, ownerId);
    try {
      const reads = await this.d.uow.snapshot(scope, (tx) => readReceipt(tx, input.receiptId));
      if (reads === null) {
        await release();
        return 'not_found';
      }
      const { receipt, doc } = reads;
      if (
        doc &&
        doc.pdfKey !== null &&
        doc.renderedReceiptVersion !== null &&
        doc.renderedReceiptVersion >= receipt.version
      )
        return await this.d.uow.run(scope, async (tx): Promise<ReceiptRenderOutcome> => {
          await tx.inbox.lock(`${RECEIPT_PDF_RENDERER}:${input.receiptId}`);
          await tx.renderClaims.release({ consumer: RECEIPT_PDF_RENDERER, subjectId: input.receiptId, ownerId });
          if (await tx.inbox.seen(inboxConsumer, input.eventId)) return 'duplicate';
          await tx.inbox.record(inboxConsumer, input.eventId, input.tenantId);
          return 'current';
        });
      // Published reads happen with no transaction open (each opens its own, CLAUDE.md section 5).
      const place = await this.d.sources.property(input.tenantId, input.propertyId);
      if (!place) {
        await release();
        return 'not_found';
      }
      const stored = doc ?? (await this.gather(input, reads, place));
      const names = await this.namesOf(input, stored.facts);
      const token = await this.d.tokens.tokenForRender(scope, input.receiptId);
      const template = stored.templateVersion === null ? null : await this.templateOf(scope, stored.templateVersion);
      const document = buildReceiptDocument(
        factsOf(receipt, reads.payment, stored.facts, names),
        {
          state: receipt.state,
          receiptVersion: receipt.version,
          cancelCause: receiptCancelCause(receipt.state, reads.payment.state),
          cancelledOn: receipt.cancelledAt ? localDateInZone(receipt.cancelledAt, place.timezone) : null,
          settled: reads.settled,
          balanceAfterMinor: reads.ledger?.balanceAfter ?? null,
          advanceAfterMinor: reads.ledger?.advanceAfter ?? null,
        },
        token ? { code: verificationCodeOf(token), link: verificationLinkOf(this.d.webBaseUrl, token) } : null,
      );
      if (!document.ok) throw new Error(`the receipt document could not be built (${document.error.code})`);
      // No transaction is open while the PDF is rendered and stored (F5 rework).
      const pdf = await this.d.renderer.renderReceipt(document.value, template);
      const key = receiptPdfKey(input.tenantId, input.propertyId, input.receiptId);
      await this.d.objects.putObject(key, pdf, 'application/pdf');
      const outcome = await this.d.uow.run(scope, async (tx): Promise<ReceiptRenderOutcome> => {
        await tx.inbox.lock(`${RECEIPT_PDF_RENDERER}:${input.receiptId}`);
        await tx.renderClaims.release({ consumer: RECEIPT_PDF_RENDERER, subjectId: input.receiptId, ownerId });
        if (await tx.inbox.seen(inboxConsumer, input.eventId)) return 'duplicate';
        if (!doc) await tx.receiptDocuments.insert(stored);
        const marked = await tx.receiptDocuments.markRendered(input.receiptId, {
          pdfKey: key,
          receiptVersion: receipt.version,
          renderedAt: this.d.clock.now(),
        });
        if (marked) {
          const payload: ReceiptRenderedPayload = {
            receiptId: receipt.id,
            paymentId: receipt.paymentId,
            accountId: receipt.accountId,
            state: receipt.state,
            receiptVersion: receipt.version,
            templateVersion: stored.templateVersion,
          };
          await tx.outbox.append({
            type: RECEIPT_RENDERED,
            tenantId: input.tenantId,
            propertyId: input.propertyId,
            aggregateId: receipt.id,
            payload,
          });
        }
        await tx.inbox.record(inboxConsumer, input.eventId, input.tenantId);
        return marked ? 'rendered' : 'current';
      });
      this.d.log?.({
        msg: 'receipt rendered',
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        receiptId: input.receiptId,
        receiptVersion: receipt.version,
        outcome,
      });
      return outcome;
    } catch (e) {
      await release().catch(() => undefined);
      throw e;
    }
  }

  /** RCT-03: the facts gathered at the first render (published queries; the entity and the template from this schema). */
  private async gather(
    input: ReceiptRenderInput,
    reads: ReceiptReads,
    place: { readonly name: string; readonly addressLines: readonly string[] },
  ): Promise<ReceiptDocumentRow> {
    const { account, receipt, payment } = reads;
    const unitLabel = account.unitId
      ? ((await this.d.sources.units(input.tenantId, input.propertyId, [account.unitId]))[0]?.code ?? null)
      : null;
    let payerMemberId = account.memberId;
    if (!payerMemberId && account.unitId)
      payerMemberId =
        (
          await this.d.sources.primaryOccupants(input.tenantId, input.propertyId, [account.unitId], receipt.issuedAt)
        ).find((o) => o.unitId === account.unitId)?.memberId ?? null;
    return {
      receiptId: receipt.id,
      facts: {
        propertyName: place.name,
        propertyAddress: [...place.addressLines],
        issuerName: reads.entity?.legalName ?? place.name,
        taxRegistration: reads.entity?.taxRegistration ?? null,
        unitLabel,
        payerMemberId,
        collectorUserId: payment.channel === 'offline' ? payment.recordedBy : null,
      },
      templateVersion: templateVersionInForce(reads.templateVersions, receipt.issuedAt),
      pdfKey: null,
      renderedReceiptVersion: null,
      renderedAt: null,
      deliveredReceiptVersion: null,
      deliveryOutcome: null,
    };
  }

  private async namesOf(
    input: ReceiptRenderInput,
    facts: StoredReceiptFacts,
  ): Promise<{ readonly payer: string | null; readonly collector: string | null }> {
    const payer = facts.payerMemberId
      ? ((await this.d.sources.members(input.tenantId, input.propertyId, [facts.payerMemberId]))[0]?.name ?? null)
      : null;
    const collector = facts.collectorUserId
      ? ((await this.d.sources.collectorNames(input.tenantId, [facts.collectorUserId])).get(facts.collectorUserId) ??
        null)
      : null;
    return { payer, collector };
  }

  private async templateOf(
    scope: { readonly tenantId: string; readonly propertyId: string; readonly userId: null },
    version: number,
  ): Promise<DocumentTemplateContent | null> {
    const found = await this.d.uow.run(scope, async (tx) => {
      const row = await tx.documentTemplates.get(version);
      if (!row) return null;
      const logo = row.logoImageId ? await tx.documentTemplates.image(row.logoImageId) : null;
      const signature = row.signatureImageId ? await tx.documentTemplates.image(row.signatureImageId) : null;
      return { row, logo, signature };
    });
    if (!found) return null;
    return {
      version: found.row.version,
      footerText: found.row.footerText,
      logo: await this.imageOf(found.logo),
      signature: await this.imageOf(found.signature),
    };
  }

  private async imageOf(row: TemplateImageRow | null): Promise<TemplateImage | null> {
    if (!row || !this.d.objects.getObject) return null;
    const bytes = await this.d.objects.getObject(row.key);
    if (!bytes || bytes.length === 0 || bytes.length > TEMPLATE_IMAGE_MAX_BYTES) return null;
    return { contentType: row.contentType, bytes };
  }
}

/** Everything a render reads from this schema, in one snapshot transaction; null when the receipt is not the scope's. */
async function readReceipt(tx: ReceivablesTx, receiptId: string): Promise<ReceiptReads | null> {
  const receipt = await tx.receipts.get(receiptId);
  if (!receipt) return null;
  const [payment, account, doc] = await Promise.all([
    tx.payments.get(receipt.paymentId),
    tx.accounts.get(receipt.accountId),
    tx.receiptDocuments.get(receiptId),
  ]);
  if (!payment || !account) return null;
  const rows = liveAllocationRows((await tx.payments.allocationsOf([payment.id])).get(payment.id) ?? []);
  const byInvoice = new Map<string, bigint>();
  for (const r of rows) byInvoice.set(r.invoiceId, (byInvoice.get(r.invoiceId) ?? 0n) + r.amountMinor);
  const settled: { invoiceNumber: string; amountMinor: bigint }[] = [];
  for (const [invoiceId, amountMinor] of byInvoice) {
    if (amountMinor <= 0n) continue;
    const invoice = await tx.invoices.get(invoiceId);
    if (invoice?.number) settled.push({ invoiceNumber: invoice.number, amountMinor });
  }
  // The payment's first ledger row is the money it moved (a cheque before clearing has none yet; a reversal is a later row).
  const effect = (await tx.ledger.list(account.id)).find((l) => l.refType === 'payment' && l.refId === payment.id);
  const entity = doc ? null : await tx.entities.get(receipt.collectingEntityId);
  const templateVersions = doc ? [] : await tx.documentTemplates.versions();
  return {
    receipt,
    payment,
    account,
    doc,
    settled,
    ledger: effect ? { balanceAfter: effect.balanceAfter, advanceAfter: effect.advanceAfter } : null,
    entity: entity ? { legalName: entity.legalName, taxRegistration: entity.taxRegistration } : null,
    templateVersions,
  };
}

function factsOf(
  receipt: ReceiptRow,
  payment: ReceiptReads['payment'],
  facts: StoredReceiptFacts,
  names: { readonly payer: string | null; readonly collector: string | null },
): ReceiptDocumentFacts {
  return {
    receiptId: receipt.id,
    number: receipt.number,
    issueDate: receipt.issueDate,
    paymentDate: receipt.paymentDate,
    amountMinor: receipt.amountMinor,
    propertyName: facts.propertyName,
    propertyAddress: facts.propertyAddress,
    issuerName: facts.issuerName,
    taxRegistration: facts.taxRegistration,
    payerName: names.payer,
    unitLabel: facts.unitLabel,
    collectorName: names.collector,
    mode: payment.mode,
    reference: payment.mode === 'online' ? (payment.gatewayPaymentId ?? null) : payment.reference,
    bankName: payment.bankName,
    chequeNumber: payment.chequeNumber ?? null,
  };
}

// ---------- Downloads (API-07, BR-ACC-01, BR-ACC-02) ----------

const notRendered = () =>
  err(
    appError(AppErrorCodes.INVALID_STATE, 'The receipt PDF is not rendered yet (RCT-01)', [
      { reason: 'pdf_not_rendered' },
    ]),
  );

/**
 * RCT-01 / RCT-05 / API-07 / ADR-0008: signed links to a receipt's PDF (staff and the consumer's own) and to a payment's
 * instrument photo (staff). Records are found by UUID under the caller's permission; another tenant's or property's record is
 * an audited 404. A receipt not rendered yet is 409 INVALID_STATE `pdf_not_rendered`, as the invoice PDF.
 */
export class ReceiptDocumentLinks {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly objects: ReceivablesObjectStore,
    private readonly facts: ConsumerFactsPort,
  ) {}

  async receiptPdf(actor: Actor, propertyId: string, receiptId: string, meta: RequestMeta): R<SignedDocumentLink> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt', id: receiptId });
    if (!e.ok) return e;
    const found = await auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.receipts.get(receiptId);
          if (!row) return deny({ type: 'receipt', id: receiptId });
          return ok(await keyAndLifetime(tx, receiptId));
        }),
      ),
    );
    if (!found.ok) return found;
    if (found.value.key === null) return notRendered();
    return presignDocumentLink(this.objects, found.value.key, found.value.lifetime);
  }

  async myReceiptPdf(actor: Actor, propertyId: string, receiptId: string, meta: RequestMeta): R<SignedDocumentLink> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt', id: receiptId }, 'own');
    if (!e.ok) return e;
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    const found = await auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.receipts.get(receiptId);
          if (!row) return deny({ type: 'receipt', id: receiptId });
          const account = await tx.accounts.get(row.accountId);
          if (!account || !canViewAccount(account, facts)) return deny({ type: 'receipt', id: receiptId });
          return ok(await keyAndLifetime(tx, receiptId));
        }),
      ),
    );
    if (!found.ok) return found;
    if (found.value.key === null) return notRendered();
    return presignDocumentLink(this.objects, found.value.key, found.value.lifetime);
  }

  /** The slice 3 recorded item: the key is the one stored on the payment (issued by the upload route), never client input. */
  async instrumentLink(actor: Actor, propertyId: string, paymentId: string, meta: RequestMeta): R<SignedDocumentLink> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    const found = await auditDenialAfter(this.d, actor, 'payment:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.payments.get(paymentId);
          if (!row) return deny({ type: 'payment', id: paymentId });
          const stored = await tx.settings.get();
          return ok({
            key: row.instrumentUploadKey,
            lifetime: stored?.signedLinkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS,
          });
        }),
      ),
    );
    if (!found.ok) return found;
    if (found.value.key === null)
      return err(
        appError(AppErrorCodes.INVALID_STATE, 'The payment has no instrument photo (PAY-04)', [
          { reason: 'no_instrument' },
        ]),
      );
    return presignDocumentLink(this.objects, found.value.key, found.value.lifetime);
  }
}

async function keyAndLifetime(tx: ReceivablesTx, receiptId: string) {
  const doc = await tx.receiptDocuments.get(receiptId);
  // R1 / API-07: the lifetime is the property's stored setting, read in this transaction.
  const stored = await tx.settings.get();
  return {
    key: doc?.renderedReceiptVersion ? doc.pdfKey : null,
    lifetime: stored?.signedLinkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS,
  };
}

// ---------- Public verification (RCT-08, OQ-98, ADR-0008 A2) ----------

/** OQ-120: the HMACs of a token under every configured key version, and the constant-time check under one version. */
export interface ReceiptTokenHasher {
  candidates(token: string): readonly { readonly hmac: Uint8Array; readonly version: number }[];
  verify(token: string, hmac: Uint8Array, version: number): boolean;
}

/** The fields the public lookup reads of the one receipt whose HMAC matches (ADR-0008: nothing of the payer). */
export interface VerifiableReceipt {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly number: string;
  readonly issueDate: string;
  readonly amountMinor: bigint;
  readonly state: ReceiptState;
  readonly tokenHmac: Uint8Array;
  readonly tokenHmacKeyVersion: number;
}

/** RCT-08 / NFR-08: the narrow lookup by HMAC (the RLS path of migration 0073); null when no receipt matches. */
export interface ReceiptVerificationLookup {
  find(hmacs: readonly Uint8Array[]): Promise<VerifiableReceipt | null>;
}

/** NFR-07: verifications per source address per minute. */
export const RECEIPT_VERIFICATIONS_PER_MINUTE = 30;

const unknownToken = () => err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));

/**
 * RCT-08 / OQ-98 / ADR-0008 A2: the public verification of a receipt's token. No actor: the token is the only input and grants
 * nothing else. Every request counts against its source address; an unknown, malformed or mismatched token is the same 404 with
 * no detail. The answer is exactly the five fields of the receipt the token names.
 */
export class ReceiptVerificationService {
  constructor(
    private readonly d: {
      readonly lookup: ReceiptVerificationLookup;
      readonly hasher: ReceiptTokenHasher;
      readonly limiter: NumberLookupCounter;
      readonly properties: PropertyDirectory;
    },
  ) {}

  async verify(token: string, meta: RequestMeta): R<PublicReceiptVerification> {
    const hit = await this.d.limiter.hit(
      `receipt-verify:${meta.ip ?? 'unknown'}`,
      RECEIPT_VERIFICATIONS_PER_MINUTE,
      60,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many verifications; try again later', [
          { window: '1m', limit: RECEIPT_VERIFICATIONS_PER_MINUTE },
        ]),
      );
    if (!isVerificationToken(token)) return unknownToken();
    const candidates = this.d.hasher.candidates(token);
    const row = await this.d.lookup.find(candidates.map((c) => c.hmac));
    if (!row || !this.d.hasher.verify(token, row.tokenHmac, row.tokenHmacKeyVersion)) return unknownToken();
    const property = await this.d.properties.find(row.tenantId, row.propertyId);
    if (!property) return unknownToken();
    return ok(publicVerificationOf(row, property.name));
  }
}

// ---------- The document template (RCT-04, OQ-100) ----------

export interface DocumentTemplateDto {
  readonly propertyId: string;
  readonly version: number;
  readonly footerText: string | null;
  readonly logoImageId: string | null;
  readonly signatureImageId: string | null;
  readonly updatedAt: string | null;
}

export interface PutDocumentTemplateInput {
  readonly version: number;
  readonly footerText: string | null;
  readonly logoImageId: string | null;
  readonly signatureImageId: string | null;
}

export interface TemplateImageUploadDto {
  readonly imageId: string;
  readonly url: string;
  readonly fields: Record<string, string>;
  readonly expiresAt: string;
  readonly maxBytes: number;
}

/** API-07: the signed upload link lasts 10 minutes; uploads are limited per user per hour. */
const TEMPLATE_UPLOAD_TTL_SECONDS = 600;
export const TEMPLATE_UPLOADS_PER_HOUR = 30;

const invalidField = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

const templateView = (propertyId: string, row: DocumentTemplateRow | null): DocumentTemplateDto => ({
  propertyId,
  version: row?.version ?? 0,
  footerText: row?.footerText ?? null,
  logoImageId: row?.logoImageId ?? null,
  signatureImageId: row?.signatureImageId ?? null,
  updatedAt: row ? row.createdAt.toISOString() : null,
});

/**
 * RCT-04 / OQ-100: the per-property template. The BRD matrix row is `billing_setup` (the receivables settings row): the tenant
 * administrator and the accountant change it, the property manager and the auditor read it. Every change is a new version
 * (append-only); documents print the version in force when they were issued.
 */
export class DocumentTemplateService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly uploads?: InstrumentUploadSigner,
  ) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<DocumentTemplateDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, { type: 'document_template' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) =>
      ok(templateView(propertyId, await tx.documentTemplates.latest())),
    );
  }

  async put(
    actor: Actor,
    propertyId: string,
    input: PutDocumentTemplateInput,
    meta: RequestMeta,
  ): R<DocumentTemplateDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'document_template' });
    if (!e.ok) return e;
    const footer = footerTextOf(input.footerText);
    if (!footer.ok) return footer;
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    // The images named are read in their own transaction, then checked in the store with no transaction open.
    const images = await this.d.uow.run(scope, async (tx) => ({
      logo: input.logoImageId ? await tx.documentTemplates.image(input.logoImageId) : null,
      signature: input.signatureImageId ? await tx.documentTemplates.image(input.signatureImageId) : null,
    }));
    for (const [field, purpose, id, row] of [
      ['logoImageId', 'logo', input.logoImageId, images.logo],
      ['signatureImageId', 'signature', input.signatureImageId, images.signature],
    ] as const) {
      if (id === null) continue;
      const refused = invalidField(
        field,
        `must name a ${purpose} image (PNG or JPEG, at most 512 KiB) uploaded for this property`,
      );
      if (!row || row.purpose !== purpose) return err(refused);
      const object = this.uploads?.inspectObject ? await this.uploads.inspectObject(row.key) : null;
      if (!templateImageAcceptable(object, row.contentType)) return err(refused);
    }
    const now = this.d.clock.now();
    const next: DocumentTemplateRow = {
      version: input.version + 1,
      footerText: footer.value,
      logoImageId: input.logoImageId,
      signatureImageId: input.signatureImageId,
      createdAt: now,
    };
    return this.d.uow.run(scope, async (tx) => {
      if (!(await tx.documentTemplates.insert(next, input.version))) return err(versionConflict());
      await tx.audit.record({
        action: 'receivables.document_template.updated',
        entityType: 'document_template',
        entityId: propertyId,
        tenantId: e.value.tenantId,
        propertyId,
        ...auditBy(actor, meta),
        after: {
          version: next.version,
          footerTextLength: next.footerText?.length ?? 0,
          logoImageId: next.logoImageId,
          signatureImageId: next.signatureImageId,
        },
      });
      return ok(templateView(propertyId, next));
    });
  }

  /** RCT-04 / API-07: a signed upload of a logo or signature image; the key is made here and recorded (UUIDs only). */
  async requestImageUpload(
    actor: Actor,
    propertyId: string,
    input: { readonly purpose: TemplateImagePurpose; readonly contentType: TemplateImageType },
    meta: RequestMeta,
    idem: { readonly key: string; readonly requestHash: string },
  ): R<TemplateImageUploadDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, { type: 'document_template' });
    if (!e.ok) return e;
    const signer = this.uploads;
    if (!signer) throw new Error('the template upload signer is not bound');
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    const sign = async (imageId: string): Promise<TemplateImageUploadDto> => {
      const signed = await signer.presignUpload({
        key: templateImageKeyOf(e.value.tenantId, propertyId, imageId),
        contentType: input.contentType,
        maxBytes: TEMPLATE_IMAGE_MAX_BYTES,
        expiresInSeconds: TEMPLATE_UPLOAD_TTL_SECONDS,
      });
      return {
        imageId,
        url: signed.url,
        fields: signed.fields,
        expiresAt: signed.expiresAt,
        maxBytes: TEMPLATE_IMAGE_MAX_BYTES,
      };
    };
    // ADR-0007 (the OQ-135/OQ-139 precedent): a repeat returns the same image id, freshly signed; another request is 422.
    const stored = await this.d.uow.storedIdempotency(scope, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok(await sign((stored.response as { imageId: string }).imageId));
    }
    const hit = await this.d.numberLookups.hit(
      `template-upload:${e.value.tenantId}:${actor.userId}`,
      TEMPLATE_UPLOADS_PER_HOUR,
      3600,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many template uploads; try again later', [
          { window: '1h', limit: TEMPLATE_UPLOADS_PER_HOUR },
        ]),
      );
    const id = this.d.ids.next();
    const now = this.d.clock.now();
    const row: TemplateImageRow = {
      id,
      key: templateImageKeyOf(e.value.tenantId, propertyId, id),
      purpose: input.purpose,
      contentType: input.contentType,
      expiresAt: new Date(now.getTime() + TEMPLATE_UPLOAD_TTL_SECONDS * 1000),
    };
    const written = await this.d.uow.run(scope, (tx) =>
      idempotentWrite(
        tx.idempotency,
        { key: idem.key, tenantId: e.value.tenantId, actorId: actor.userId, requestHash: idem.requestHash, now },
        async () => {
          await tx.documentTemplates.insertImage(row);
          await tx.audit.record({
            action: 'receivables.document_template.image_upload.issued',
            entityType: 'document_template_image',
            entityId: id,
            tenantId: e.value.tenantId,
            propertyId,
            ...auditBy(actor, meta),
            after: { purpose: row.purpose, contentType: row.contentType, expiresAt: row.expiresAt.toISOString() },
          });
          return { status: 201, body: { imageId: id } };
        },
      ),
    );
    return ok(await sign((written.body as { imageId: string }).imageId));
  }
}
