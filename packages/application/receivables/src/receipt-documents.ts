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
  parseVerificationToken,
  publicVerificationOf,
  composeVerificationToken,
  receiptCancelCause,
  TEMPLATE_IMAGE_MAX_BYTES,
  templateImageAcceptable,
  templateVersionInForce,
  verificationCodeOf,
  verificationLinkOf,
  VERIFICATION_TOKEN_LENGTH,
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
import {
  RECEIPT_RENDERED,
  RECEIPT_REPRINT_RENDERED,
  type ReceiptRenderedPayload,
  type ReceiptReprintRenderedPayload,
} from './events';
import { templateImageOf } from './template-images';
export { templateImageOf } from './template-images';
import type {
  DocumentTemplateContent,
  DocumentTemplateRow,
  ImageFingerprint,
  ReceiptDocumentRow,
  StoredReceiptFacts,
  TemplateImageRow,
} from './document-ports';
export * from './document-ports';
export { RECEIPT_RENDERED, type ReceiptRenderedPayload } from './events';
import type {
  MemberRef,
  NumberLookupCounter,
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

/**
 * receivables/{tenantId}/{propertyId}/receipts/{receiptId}/{renderId}.pdf: the PDF of one render of a receipt (RCT-01; F2 of the
 * slice 6 fix). Every render writes its own key, so a stalled older render can never overwrite the object a newer one recorded.
 */
export function receiptPdfRenderKey(tenantId: string, propertyId: string, receiptId: string, renderId: string): string {
  return `receivables/${uuid('tenantId', tenantId)}/${uuid('propertyId', propertyId)}/receipts/${uuid('receiptId', receiptId)}/${uuid('renderId', renderId)}.pdf`;
}

/** receivables/{tenantId}/{propertyId}/templates/{imageId}: one uploaded template image (RCT-04). */
export function templateImageKeyOf(tenantId: string, propertyId: string, imageId: string): string {
  return `receivables/${uuid('tenantId', tenantId)}/${uuid('propertyId', propertyId)}/templates/${uuid('imageId', imageId)}`;
}

// ---------- Ports (document-ports.ts; bound in infrastructure, proved over PostgreSQL) ----------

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
/** I5 slice 9 (RCT-07): the inbox name of the duplicate-copy renderer. */
export const RECEIPT_REPRINT_RENDER_CONSUMER = 'receivables.receipt-reprint-renderer';
/**
 * I5 slice 9 fix (owner ruling R5, C8): the lease holder of copy renders. Its subject is the property, so at most one copy of a
 * property renders at a time across every worker (a second copy waits, `in_progress`); first renders hold their own lease
 * (`receivables.receipt-pdf-renderer`) and are never held back by a copy.
 */
export const RECEIPT_COPY_RENDERER = 'receivables.receipt-copy-renderer';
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
  /** m4 / NFR-13: the alert sink; a first render later than RCT-01's 60 seconds after issue raises `receipt_render_slow`. */
  readonly alerts?: { alert(name: string, context: Readonly<Record<string, unknown>>): void };
}

/**
 * Architect m5 (OQ-160): the longest verification link a receipt can print on this web origin (every token has the same
 * length), so the worker can check at boot that it fits the QR.
 */
export function longestVerificationLinkOf(webBaseUrl: string): string {
  return verificationLinkOf(webBaseUrl, 'A'.repeat(VERIFICATION_TOKEN_LENGTH));
}

/** RCT-01: a receipt's PDF is available within 60 seconds of its issue. */
export const RECEIPT_RENDER_TARGET_MS = 60_000;
/** OQ-161: what a copy prints for a name whose subject was erased (the ADR-0014 key is shredded). */
const ERASED_NAME = '—';

export interface ReceiptRenderInput {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly receiptId: string;
  readonly eventId: string;
}

/** I5 slice 9 (RCT-07): one duplicate copy to render. */
export interface ReceiptReprintRenderInput {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly reprintId: string;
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
      const { receipt } = reads;
      const prior = reads.doc;
      if (
        prior &&
        prior.pdfKey !== null &&
        prior.renderedReceiptVersion !== null &&
        prior.renderedReceiptVersion >= receipt.version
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
      // F2: the facts are persisted first (names sealed at issue, OQ-161), then every render prints the persisted row, so two
      // renders never print two gatherings.
      const doc = prior ?? (await this.persistFacts(scope, input, reads, place));
      if (!doc) {
        await release();
        return 'not_found';
      }
      const names = await this.d.uow.run(scope, (tx) => openNames(tx, input.receiptId, doc.facts));
      const token = await this.d.tokens.tokenForRender(scope, input.receiptId);
      const template = doc.templateVersion === null ? null : await this.templateOf(scope, doc.templateVersion);
      const document = buildReceiptDocument(
        factsOf(receipt, reads.payment, doc.facts, names),
        documentStateOf(reads, place.timezone),
        token ? { code: verificationCodeOf(token), link: verificationLinkOf(this.d.webBaseUrl, token) } : null,
      );
      if (!document.ok) throw new Error(`the receipt document could not be built (${document.error.code})`);
      // No transaction is open while the PDF is rendered and stored (F5 rework). F2: a key of its own for this render.
      const pdf = await this.d.renderer.renderReceipt(document.value, template);
      const key = receiptPdfRenderKey(input.tenantId, input.propertyId, input.receiptId, this.d.ids.next());
      await this.d.objects.putObject(key, pdf, 'application/pdf');
      const renderedAt = this.d.clock.now();
      const outcome = await this.d.uow.run(scope, async (tx): Promise<ReceiptRenderOutcome> => {
        await tx.inbox.lock(`${RECEIPT_PDF_RENDERER}:${input.receiptId}`);
        // F2: a render whose lease lapsed and was taken over records nothing; the delivery is retried and then finds the
        // receipt current (its object stays under its own key and replaces nothing).
        if (!(await tx.renderClaims.holds({ consumer: RECEIPT_PDF_RENDERER, subjectId: input.receiptId, ownerId })))
          return 'in_progress';
        await tx.renderClaims.release({ consumer: RECEIPT_PDF_RENDERER, subjectId: input.receiptId, ownerId });
        if (await tx.inbox.seen(inboxConsumer, input.eventId)) return 'duplicate';
        // The key and the version move together, and only forward (the monotonic guard, migration 0074).
        const marked = await tx.receiptDocuments.markRendered(input.receiptId, {
          pdfKey: key,
          receiptVersion: receipt.version,
          renderedAt,
        });
        if (marked) {
          const payload: ReceiptRenderedPayload = {
            receiptId: receipt.id,
            paymentId: receipt.paymentId,
            accountId: receipt.accountId,
            state: receipt.state,
            receiptVersion: receipt.version,
            templateVersion: doc.templateVersion,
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
      // m4 / RCT-01: the first render's latency from issue (ids and the number of milliseconds only).
      const firstRender = outcome === 'rendered' && doc.renderedReceiptVersion === null;
      const renderLatencyMs = firstRender ? renderedAt.getTime() - receipt.issuedAt.getTime() : undefined;
      this.d.log?.({
        msg: 'receipt rendered',
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        receiptId: input.receiptId,
        receiptVersion: receipt.version,
        outcome,
        ...(renderLatencyMs === undefined ? {} : { renderLatencyMs }),
      });
      if (renderLatencyMs !== undefined && renderLatencyMs > RECEIPT_RENDER_TARGET_MS)
        this.d.alerts?.alert('receipt_render_slow', {
          tenantId: input.tenantId,
          propertyId: input.propertyId,
          receiptId: input.receiptId,
          renderLatencyMs,
        });
      return outcome;
    } catch (e) {
      await release().catch(() => undefined);
      throw e;
    }
  }

  /**
   * I5 slice 9 (RCT-07, OQ-161): renders one duplicate copy of a receipt: the same document as the original, built from the facts
   * and the names persisted at the first render, in the receipt's state now, marked "Duplicate", under a key of its own (never a
   * new number, never the receipt's own PDF). The request was refused until the first render existed, so the facts are there; a
   * copy already recorded renders nothing. Recorded with `receipt.reprint-rendered.v1` in one transaction with the inbox row.
   *
   * Fix pass (R5, C8, C9): the render takes a claim like the original render (a short transaction, the render with none open, a
   * second short transaction that records it only while the claim is still held), with the property as its subject, so at most
   * one copy of a property is in flight; another copy finds it busy (`in_progress`, the worker delays it without spending an
   * attempt). The key is fixed by the copy's id, so a retried or taken-over render writes the same object again: no orphan
   * object. The copy records the receipt version it printed. The flag is not read here: copies already queued when
   * `rct.duplicate_reprint` is turned off are drained (rendered and delivered), and no new copy can be asked.
   */
  async renderReprint(input: ReceiptReprintRenderInput): Promise<ReceiptRenderOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const consumer = RECEIPT_REPRINT_RENDER_CONSUMER;
    const done = async (outcome: ReceiptRenderOutcome): Promise<ReceiptRenderOutcome> =>
      this.d.uow.run(scope, async (tx) => {
        if (await tx.inbox.seen(consumer, input.eventId)) return 'duplicate';
        await tx.inbox.record(consumer, input.eventId, input.tenantId);
        return outcome;
      });
    const reprint = await this.d.uow.run(scope, (tx) => tx.receiptReprints.get(input.reprintId));
    if (!reprint) return done('not_found');
    if (reprint.pdfKey !== null) return done('current');
    const ownerId = this.d.ids.next();
    const step = await takeRenderClaim(
      this.d.uow,
      scope,
      {
        claimant: RECEIPT_COPY_RENDERER,
        inboxConsumer: consumer,
        subjectId: input.propertyId,
        eventId: input.eventId,
        ownerId,
        now: () => this.d.clock.now(),
      },
      async () => null,
    );
    if ('done' in step) return step.done;
    if ('busy' in step) return 'in_progress';
    const release = () => releaseRenderClaim(this.d.uow, scope, RECEIPT_COPY_RENDERER, input.propertyId, ownerId);
    try {
      const reads = await this.d.uow.snapshot(scope, (tx) => readReceipt(tx, reprint.receiptId));
      const place = reads?.doc ? await this.d.sources.property(input.tenantId, input.propertyId) : null;
      if (!reads || !reads.doc || !place) {
        await release();
        return done('not_found');
      }
      const doc = reads.doc;
      const names = await this.d.uow.run(scope, (tx) => openNames(tx, reprint.receiptId, doc.facts));
      const token = await this.d.tokens.tokenForRender(scope, reprint.receiptId);
      const template = doc.templateVersion === null ? null : await this.templateOf(scope, doc.templateVersion);
      const document = buildReceiptDocument(
        factsOf(reads.receipt, reads.payment, doc.facts, names),
        documentStateOf(reads, place.timezone),
        token ? { code: verificationCodeOf(token), link: verificationLinkOf(this.d.webBaseUrl, token) } : null,
        { duplicate: true },
      );
      if (!document.ok) throw new Error(`the duplicate receipt document could not be built (${document.error.code})`);
      // No transaction is open while the PDF is rendered and stored; the copy's key is fixed by its own id (ADR-0008, UUIDs
      // only), so a second render of the same copy replaces its own object and leaves none behind (C8).
      const pdf = await this.d.renderer.renderReceipt(document.value, template);
      const key = receiptPdfRenderKey(input.tenantId, input.propertyId, reprint.receiptId, reprint.id);
      // Fix pass 2 (F4, C8): immediately before the put, under the lease, the claim must still be ours and the copy still have
      // no key. A render whose lease lapsed and was taken over stores nothing (in_progress, the delivery is retried); a copy a
      // second render has already recorded is never overwritten (current).
      const before = await this.d.uow.run(scope, async (tx): Promise<'put' | 'lost' | 'recorded'> => {
        await tx.inbox.lock(`${RECEIPT_COPY_RENDERER}:${input.propertyId}`);
        if (!(await tx.renderClaims.holds({ consumer: RECEIPT_COPY_RENDERER, subjectId: input.propertyId, ownerId })))
          return 'lost';
        const now = await tx.receiptReprints.get(reprint.id);
        return now && now.pdfKey === null ? 'put' : 'recorded';
      });
      if (before === 'lost') return 'in_progress';
      if (before === 'recorded') {
        await release();
        return done('current');
      }
      await this.d.objects.putObject(key, pdf, 'application/pdf');
      const renderedAt = this.d.clock.now();
      const printedVersion = reads.receipt.version;
      const outcome = await this.d.uow.run(scope, async (tx): Promise<ReceiptRenderOutcome> => {
        await tx.inbox.lock(`${RECEIPT_COPY_RENDERER}:${input.propertyId}`);
        // A render whose lease lapsed and was taken over records nothing; the delivery is retried.
        if (!(await tx.renderClaims.holds({ consumer: RECEIPT_COPY_RENDERER, subjectId: input.propertyId, ownerId })))
          return 'in_progress';
        await tx.renderClaims.release({ consumer: RECEIPT_COPY_RENDERER, subjectId: input.propertyId, ownerId });
        if (await tx.inbox.seen(consumer, input.eventId)) return 'duplicate';
        const marked = await tx.receiptReprints.markRendered(reprint.id, key, renderedAt, printedVersion);
        if (marked) {
          const payload: ReceiptReprintRenderedPayload = {
            reprintId: reprint.id,
            receiptId: reprint.receiptId,
            kind: reprint.kind,
          };
          await tx.outbox.append({
            type: RECEIPT_REPRINT_RENDERED,
            tenantId: input.tenantId,
            propertyId: input.propertyId,
            aggregateId: reprint.receiptId,
            payload,
          });
        }
        await tx.inbox.record(consumer, input.eventId, input.tenantId);
        return marked ? 'rendered' : 'current';
      });
      this.d.log?.({
        msg: 'receipt duplicate rendered',
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        receiptId: reprint.receiptId,
        reprintId: reprint.id,
        receiptVersion: printedVersion,
        outcome,
      });
      return outcome;
    } catch (e) {
      await release().catch(() => undefined);
      throw e;
    }
  }

  /**
   * RCT-03 / OQ-161 / F2: gathers the facts of the first render (published queries, with no transaction open), seals the payer's
   * and the collector's names under their ADR-0014 subject keys bound to the receipt id, writes the row once and answers the row
   * as persisted (another render's row, when it was first).
   */
  private async persistFacts(
    scope: { readonly tenantId: string; readonly propertyId: string; readonly userId: null },
    input: ReceiptRenderInput,
    reads: ReceiptReads,
    place: { readonly name: string; readonly addressLines: readonly string[] },
  ): Promise<ReceiptDocumentRow | null> {
    const gathered = await this.gather(input, reads, place);
    const names = await this.namesAtIssue(input, gathered.facts);
    return this.d.uow.run(scope, async (tx) => {
      const { payerMemberId, collectorUserId } = gathered.facts;
      const payerNameSealed =
        payerMemberId && names.payer ? await tx.billTo.seal(payerMemberId, names.payer, input.receiptId) : null;
      const collectorNameSealed =
        collectorUserId && names.collector
          ? await tx.billTo.seal(collectorUserId, names.collector, input.receiptId)
          : null;
      await tx.receiptDocuments.insert({
        ...gathered,
        facts: { ...gathered.facts, payerNameSealed, collectorNameSealed },
      });
      return tx.receiptDocuments.get(input.receiptId);
    });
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

  /** OQ-161: the names read through the published queries once, at the first render (they are sealed and stored then). */
  private async namesAtIssue(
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
      logo: await templateImageOf(this.d.objects, found.logo, found.row.logoFingerprint ?? null),
      signature: await templateImageOf(this.d.objects, found.signature, found.row.signatureFingerprint ?? null),
    };
  }
}

/** OQ-161: opens the names sealed at issue; an erased subject (its key shredded) prints a dash. */
async function openNames(
  tx: ReceivablesTx,
  receiptId: string,
  facts: StoredReceiptFacts,
): Promise<{ readonly payer: string | null; readonly collector: string | null }> {
  const open = async (subject: string | null, sealed: string | null | undefined) => {
    if (!subject || !sealed) return null;
    return (await tx.billTo.open(subject, sealed, receiptId)) ?? ERASED_NAME;
  };
  return {
    payer: await open(facts.payerMemberId, facts.payerNameSealed),
    collector: await open(facts.collectorUserId, facts.collectorNameSealed),
  };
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
  const all = (await tx.payments.allocationsOf([payment.id])).get(payment.id) ?? [];
  // F3: a cancelled receipt prints what it settled when it was issued (its original rows, never the reversals); any other
  // receipt prints its live allocations net of reversals.
  const rows = receipt.state === 'cancelled' ? all.filter((r) => r.reversesId === null) : liveAllocationRows(all);
  const byInvoice = new Map<string, bigint>();
  for (const r of rows) byInvoice.set(r.invoiceId, (byInvoice.get(r.invoiceId) ?? 0n) + r.amountMinor);
  const owed = [...byInvoice].filter(([, amountMinor]) => amountMinor > 0n);
  // m3: the numbers in one read, the payment's ledger row in one read.
  const numbers = owed.length === 0 ? new Map<string, string>() : await tx.invoices.numbersOf(owed.map(([id]) => id));
  const settled: { invoiceNumber: string; amountMinor: bigint }[] = [];
  for (const [invoiceId, amountMinor] of owed) {
    const invoiceNumber = numbers.get(invoiceId);
    if (invoiceNumber) settled.push({ invoiceNumber, amountMinor });
  }
  // The payment's first ledger row is the money it moved (a cheque before clearing has none yet; a reversal is a later row).
  const effect = await tx.ledger.paymentEffectOf(account.id, payment.id);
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

/** The receipt as it stands now (RCT-06), with the payer-borne convenience fee of its payment (PAY-09, OQ-08). */
function documentStateOf(reads: ReceiptReads, timezone: string) {
  const { receipt } = reads;
  return {
    state: receipt.state,
    receiptVersion: receipt.version,
    cancelCause: receiptCancelCause(receipt.state, reads.payment.state),
    cancelledOn: receipt.cancelledAt ? localDateInZone(receipt.cancelledAt, timezone) : null,
    settled: reads.settled,
    balanceAfterMinor: reads.ledger?.balanceAfter ?? null,
    advanceAfterMinor: reads.ledger?.advanceAfter ?? null,
    ...((reads.payment.convenienceFeeMinor ?? 0n) > 0n
      ? { convenienceFeeMinor: reads.payment.convenienceFeeMinor ?? 0n }
      : {}),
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

/**
 * OQ-159 / OQ-120: the infrastructure's token crypto. `open` decrypts the tenant from the token's prefix under the key of the
 * token's own version (a version not configured opens under the current key to a stand-in tenant, so every token costs the same)
 * and answers the HMAC of the whole token under that version; `verify` is the constant-time check under a stored version.
 */
export interface ReceiptTokenCodec {
  open(token: string): { readonly tenantId: string; readonly hmac: Uint8Array; readonly keyVersion: number };
  verify(token: string, hmac: Uint8Array, version: number): boolean;
}

/** The fields the public lookup reads of the one receipt whose HMAC matches (ADR-0008: nothing of the payer). */
export interface VerifiableReceipt {
  readonly number: string;
  readonly issueDate: string;
  readonly amountMinor: bigint;
  readonly state: ReceiptState;
  /** OQ-159: the property name from the receipt's stored facts (same transaction); null until the receipt is rendered. */
  readonly propertyName: string | null;
  readonly tokenHmac: Uint8Array;
  readonly tokenHmacKeyVersion: number;
}

/**
 * RCT-08 / NFR-08 / OQ-159: the lookup by HMAC in one ordinary tenant-scoped transaction (ADR-0004: no policy exception, no
 * ps_system); null when no receipt of that tenant matches.
 */
export interface ReceiptVerificationLookup {
  find(tenantId: string, hmac: Uint8Array): Promise<VerifiableReceipt | null>;
}

/** NFR-07: verifications per source address per minute. */
export const RECEIPT_VERIFICATIONS_PER_MINUTE = 30;

/** F4: a well-formed token that names nothing; a malformed input is looked up as this, so it costs what any token costs. */
const STAND_IN_TOKEN = composeVerificationToken(1, new Uint8Array(16), new Uint8Array(16));

const unknownToken = () => err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));

/**
 * RCT-08 / OQ-98 / OQ-159 / OQ-160 / ADR-0008 A2 and B: the public verification of a receipt's token. No actor: the token is the
 * only input and grants nothing else. Every request counts against its source address before its body is read (`readToken`
 * parses it then); a malformed body or token, a token of another tenant or key, or an unknown one is the same 404 with no
 * detail after the same work. The answer is exactly the five fields of the receipt the token names.
 */
export class ReceiptVerificationService {
  constructor(
    private readonly d: {
      readonly lookup: ReceiptVerificationLookup;
      readonly codec: ReceiptTokenCodec;
      readonly limiter: NumberLookupCounter;
    },
  ) {}

  async verify(readToken: () => unknown, meta: RequestMeta): R<PublicReceiptVerification> {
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
    const raw = readToken();
    const wellFormed = parseVerificationToken(raw) !== null;
    const token = wellFormed ? (raw as string) : STAND_IN_TOKEN;
    const opened = this.d.codec.open(token);
    const row = await this.d.lookup.find(opened.tenantId, opened.hmac);
    const matches = row !== null && this.d.codec.verify(token, row.tokenHmac, row.tokenHmacKeyVersion);
    if (!wellFormed || !matches || row.propertyName === null) return unknownToken();
    return ok(publicVerificationOf(row, row.propertyName));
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
    /** m2: the store that fingerprints a named image (without it an image cannot be frozen, so none is accepted). */
    private readonly objects?: Pick<ReceivablesObjectStore, 'fingerprintOf'>,
  ) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<DocumentTemplateDto> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, {
      type: 'document_template',
      id: propertyId,
    });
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
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, {
      type: 'document_template',
      id: propertyId,
    });
    if (!e.ok) return e;
    const footer = footerTextOf(input.footerText);
    if (!footer.ok) return footer;
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    // The images named are read in their own transaction, then checked in the store with no transaction open.
    const images = await this.d.uow.run(scope, async (tx) => ({
      logo: input.logoImageId ? await tx.documentTemplates.image(input.logoImageId) : null,
      signature: input.signatureImageId ? await tx.documentTemplates.image(input.signatureImageId) : null,
    }));
    const fingerprints: { logo: ImageFingerprint | null; signature: ImageFingerprint | null } = {
      logo: null,
      signature: null,
    };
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
      // m2: frozen once named: the bytes' SHA-256 and size are recorded with the version and checked at every render.
      const fingerprint = this.objects?.fingerprintOf ? await this.objects.fingerprintOf(row.key) : null;
      if (!fingerprint || fingerprint.sizeBytes <= 0 || fingerprint.sizeBytes > TEMPLATE_IMAGE_MAX_BYTES)
        return err(refused);
      fingerprints[purpose] = fingerprint;
    }
    const now = this.d.clock.now();
    const next: DocumentTemplateRow = {
      version: input.version + 1,
      footerText: footer.value,
      logoImageId: input.logoImageId,
      signatureImageId: input.signatureImageId,
      logoFingerprint: fingerprints.logo,
      signatureFingerprint: fingerprints.signature,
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
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, {
      type: 'document_template',
      id: propertyId,
    });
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
