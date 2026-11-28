import { abort, abortable, appError, AppErrorCodes, auditBy, type RequestMeta } from '@propsquare/application-kernel';
import { DEFAULT_SIGNED_LINK_SECONDS } from '@propsquare/domain-receivables';
import { domainError, err, isUuid, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter } from './access';
import { presignDocumentLink, type SignedDocumentLink } from './document-links';
import type { ReceiptDeliveryOutcome } from './document-ports';
import { RECEIPT_REPRINT_REQUESTED, type ReceiptReprintRequestedPayload } from './events';
import { RECEIPT_REPRINT_KINDS, type ReceiptReprintKind, type ReceiptReprintRow } from './p1-ports';
import type { R, ReceivablesDeps, ReceivablesObjectStore } from './ports';

/** NFR-07: duplicate copies (re-prints and re-sends together) one user may ask for per hour (the shared limiter). */
export const RECEIPT_REPRINTS_PER_HOUR = 30;
/** The copies of one receipt a list shows (newest first). */
export const RECEIPT_REPRINT_LIST_LIMIT = 50;

/** RCT-07: one duplicate copy as the API shows it (no key, no number: the receipt id names it). */
export interface ReceiptReprintDto {
  readonly id: string;
  readonly receiptId: string;
  readonly kind: ReceiptReprintKind;
  /** `requested` until the worker has rendered the copy. */
  readonly state: 'requested' | 'rendered';
  /** A re-send's delivery once the notifier has run (`sent`, `skipped_no_channel`, `no_recipient`); null otherwise. */
  readonly deliveryOutcome: ReceiptDeliveryOutcome | null;
  readonly requestedAt: string;
  readonly renderedAt: string | null;
}

const disabled = () =>
  err(appError(AppErrorCodes.FEATURE_DISABLED, 'This feature is not enabled', [{ field: 'reprint' }]));
const invalid = (field: string, message: string) =>
  err(domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]));
const notRendered = () =>
  appError(AppErrorCodes.INVALID_STATE, 'The receipt PDF is not rendered yet (RCT-01)', [
    { reason: 'pdf_not_rendered' },
  ]);

const dtoOf = (row: ReceiptReprintRow): ReceiptReprintDto => ({
  id: row.id,
  receiptId: row.receiptId,
  kind: row.kind,
  state: row.pdfKey === null ? 'requested' : 'rendered',
  deliveryOutcome: row.deliveryOutcome,
  requestedAt: row.createdAt.toISOString(),
  renderedAt: row.renderedAt ? row.renderedAt.toISOString() : null,
});

/**
 * I5 slice 9 (RCT-07, OQ-161, Q-12; ADR-0006, ADR-0008): staff re-print or re-send a receipt behind `rct.duplicate_reprint` (404
 * FEATURE_DISABLED when off). Every copy is marked "Duplicate", is rendered by the worker from the facts and names persisted at
 * the first render (never a new number), under a key of its own; a re-send goes to the payer through the notification port on the
 * enabled channels. Permission: the BRD matrix's receipts row (R for every staff role, R own for the consumer) read as
 * `receipt:read` unrestricted, so every staff role may ask and the consumer's own grant may not (no resource is added: IAM-05 pins
 * the matrix; whether the auditor should be excluded is an owner question, slice 9 report). The request is audited, rate limited per user and refused while the receipt's first render is not done (409
 * `pdf_not_rendered`) or, for a re-send, when the receipt has no payer to reach (409 `no_recipient`). The consumer's own
 * re-download under /me is unchanged (it never makes a copy).
 */
export class ReceiptReprintService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly objects: ReceivablesObjectStore,
  ) {}

  async request(
    actor: Actor,
    propertyId: string,
    receiptId: string,
    kind: ReceiptReprintKind,
    meta: RequestMeta,
  ): R<ReceiptReprintDto> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, {
      type: 'receipt',
      id: receiptId,
    });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'rct.duplicate_reprint'))) return disabled();
    if (!RECEIPT_REPRINT_KINDS.includes(kind)) return invalid('kind', 'must be print or resend');
    if (!isUuid(receiptId)) return invalid('receiptId', 'must be a receipt id');
    const hit = await this.d.numberLookups.hit(
      `receipt-reprint:${e.value.tenantId}:${actor.userId}`,
      RECEIPT_REPRINTS_PER_HOUR,
      3600,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many receipt copies; try again later', [
          { window: '1h', limit: RECEIPT_REPRINTS_PER_HOUR },
        ]),
      );
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const receipt = await tx.receipts.get(receiptId);
          if (!receipt) return deny({ type: 'receipt', id: receiptId });
          const doc = await tx.receiptDocuments.get(receiptId);
          // OQ-161: a copy prints the facts and names fixed at the first render, so it waits for that render.
          if (!doc || doc.renderedReceiptVersion === null) abort(notRendered());
          if (kind === 'resend' && !doc.facts.payerMemberId)
            abort(
              appError(AppErrorCodes.INVALID_STATE, 'The receipt has no payer to send it to (RCT-05)', [
                { reason: 'no_recipient' },
              ]),
            );
          const row: ReceiptReprintRow = {
            id: this.d.ids.next(),
            receiptId,
            kind,
            requestedBy: actor.userId,
            receiptVersion: receipt.version,
            pdfKey: null,
            renderedAt: null,
            deliveryOutcome: null,
            createdAt: this.d.clock.now(),
          };
          await tx.receiptReprints.insert(row);
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: kind === 'print' ? 'receivables.receipt.reprinted' : 'receivables.receipt.resent',
            entityType: 'receipt',
            entityId: receiptId,
            tenantId: e.value.tenantId,
            propertyId,
            after: { reprintId: row.id, kind, receiptVersion: receipt.version },
          });
          const payload: ReceiptReprintRequestedPayload = { reprintId: row.id, receiptId, kind };
          await tx.outbox.append({
            type: RECEIPT_REPRINT_REQUESTED,
            tenantId: e.value.tenantId,
            propertyId,
            aggregateId: receiptId,
            payload,
          });
          return ok(dtoOf(row));
        }),
      ),
    );
  }

  /** RCT-07: the copies of one receipt, newest first; another tenant's or property's receipt is an audited 404. */
  async list(
    actor: Actor,
    propertyId: string,
    receiptId: string,
    meta: RequestMeta,
  ): R<{ readonly items: readonly ReceiptReprintDto[] }> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt', id: receiptId });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'rct.duplicate_reprint'))) return disabled();
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          if (!isUuid(receiptId) || !(await tx.receipts.get(receiptId)))
            return deny({ type: 'receipt', id: receiptId });
          const rows = await tx.receiptReprints.ofReceipt(receiptId, RECEIPT_REPRINT_LIST_LIMIT);
          return ok({ items: rows.map(dtoOf) });
        }),
      ),
    );
  }

  /** RCT-07 / API-07: the signed link of one rendered copy; 409 `pdf_not_rendered` while the worker renders it. */
  async pdf(
    actor: Actor,
    propertyId: string,
    receiptId: string,
    reprintId: string,
    meta: RequestMeta,
  ): R<SignedDocumentLink> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt', id: receiptId });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'rct.duplicate_reprint'))) return disabled();
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    const found = await auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const row = isUuid(reprintId) ? await tx.receiptReprints.get(reprintId) : null;
          if (!row || row.receiptId !== receiptId) return deny({ type: 'receipt_reprint', id: reprintId });
          const stored = await tx.settings.get();
          return ok({ key: row.pdfKey, lifetime: stored?.signedLinkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS });
        }),
      ),
    );
    if (!found.ok) return found;
    if (found.value.key === null) return err(notRendered());
    return presignDocumentLink(this.objects, found.value.key, found.value.lifetime);
  }
}
