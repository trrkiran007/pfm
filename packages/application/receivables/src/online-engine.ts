import {
  abort,
  AppErrorCodes,
  auditBy,
  isContention,
  must,
  SYSTEM_ACTOR_ID,
  systemRequest,
  UseCaseAbort,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  captureDisposition,
  captureMethodReview,
  DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES,
  gatewayCaptureTransition,
  gatewayEventKind,
  MIN_ONLINE_ORDER_VALIDITY_MINUTES,
  onlineOrderExpired,
  onlineOutcomeTransition,
  orderRefIsOurs,
  ReceivablesErrorCodes,
  sweepDecision,
} from '@propsquare/domain-receivables';
import { localDateInZone, type Actor } from '@propsquare/shared-kernel';
import { versionConflict } from './access';
import { PAYMENT_FAILED, type PaymentFailedPayload } from './events';
import { postPayment, type ReceiptTokenIssuer } from './payments';
import { enterPostingGateFor, type PostingContext } from './posting';
import { resolveIssuer } from './posting-plan';
import type {
  GatewayCredentialRow,
  GatewayEventOutcome,
  GatewayEventProjection,
  GatewayMonitor,
  GatewayPayment,
  PaymentGateway,
  PaymentRow,
  ReceivablesDeps,
  ReceivablesTx,
} from './ports';

/**
 * I5 slice 4 fix pass (PAY-03, BR-PAY-02, BR-PAY-03, OQ-141 to OQ-146; ADR-0011 addendum C, ADR-0015 addendum E, ADR-0016 as
 * reworked): the one application of gateway truth, shared by the webhook (inline and the worker's backstop), the server
 * verification and the sweep of orders past their window. It is not exported from the package index: the API reaches it through
 * OnlinePaymentService and the worker through the system entry.
 */

/** The inbox consumer of applied gateway events (ADR-0006); the inline application and the worker's backstop share it. */
export const GATEWAY_WEBHOOK_CONSUMER = 'receivables.gateway-webhook';

/** NFR-13 metric and alert names (ids and outcomes only). */
export const WEBHOOK_VERIFICATION_FAILED_METRIC = 'receivables_webhook_verification_failed';
export const WEBHOOK_VERIFICATION_FAILED_ALERT = 'receivables_webhook_signature_invalid';
export const WEBHOOK_UNKNOWN_CREDENTIAL_METRIC = 'receivables_webhook_unknown_credential';
/** The payment failure rate counts every failed attempt (OQ-141: an attempt, never the order). */
export const PAYMENT_FAILED_METRIC = 'receivables_online_payment_failed';
export const PAYMENT_SUCCEEDED_METRIC = 'receivables_online_payment_succeeded';
/** OQ-141: an order the sweep confirmed unpaid after its window. */
export const ONLINE_ORDER_FAILED_METRIC = 'receivables_online_order_failed';
export const GATEWAY_EVENT_APPLY_FAILED_METRIC = 'receivables_gateway_event_apply_failed';
export const GATEWAY_EVENT_REVIEW_ALERT = 'receivables_gateway_event_review';
export const GATEWAY_EVENT_UNPROCESSED_ALERT = 'receivables_gateway_event_unprocessed';
export const GATEWAY_UNAVAILABLE_ALERT = 'receivables_gateway_unavailable';
/** I6 slice 4 (OQ-240): a booking capture under the order's entity while another is in force (ids only). */
export const BOOKING_CAPTURE_ENTITY_CHANGED_ALERT = 'receivables_booking_capture_entity_changed';

/** NFR-13: a signed event still unprocessed this long after it was stored is alerted (the backstop has not caught up). */
export const UNPROCESSED_EVENT_ALERT_MINUTES = 15;
/** OQ-141: the orders one sweep of a tenant examines (the rest wait for the next slot). */
export const SWEEP_BATCH = 100;

/** The review outcomes: stored with `needs_review` and alerted (OQ-107, OQ-142); never applied to another entity. */
export const REVIEW_OUTCOMES: ReadonlySet<GatewayEventOutcome> = new Set([
  'unknown_order',
  'amount_mismatch',
  'second_capture',
  'currency_mismatch',
  'refused',
]);

/** The system actor of the webhook, the backstop and the sweep: its audit rows are of the `system` kind. */
export const SYSTEM_GATEWAY_ACTOR: Actor = {
  userId: SYSTEM_ACTOR_ID,
  sessionId: SYSTEM_ACTOR_ID,
  isPlatformAdmin: false,
  activeTenantId: null,
  activePropertyId: null,
  grants: [],
};

/** What one application of a gateway report did, and the payment it touched (for the metrics after the commit). */
export interface Applied {
  readonly outcome: GatewayEventOutcome;
  readonly paymentId: string | null;
  /**
   * I5 slice 9 fix (C1): an applied capture by another method than the one its convenience fee was computed for; posted as usual
   * (the fee is never rewritten), flagged for review and alerted.
   */
  readonly review?: 'method_mismatch';
  /**
   * I6 slice 4 (OQ-240, OQ-142): a booking capture posted under the entity its order was opened with while another entity is in
   * force now (or a change is pending): posted and reserved as usual, never refused or retried, and alerted.
   */
  readonly entityChanged?: boolean;
}

export interface PropertyScope {
  readonly tenantId: string;
  readonly propertyId: string;
}

export interface SweepSummary {
  readonly captured: number;
  readonly failed: number;
  readonly waiting: number;
  readonly unavailable: number;
  readonly unprocessedEvents: number;
}

/** A refusal that a retry may clear (a lock wait, a version race, a unique collision, an entity change pending). */
const transient = (e: unknown): boolean =>
  !(e instanceof UseCaseAbort) ||
  isContention(e.error) ||
  e.error.code === AppErrorCodes.VERSION_CONFLICT ||
  e.error.code === AppErrorCodes.CONFLICT ||
  e.error.code === ReceivablesErrorCodes.ENTITY_CHANGE_PENDING;

/**
 * OQ-240: whether `entityId` is the entity in force on the property-local day (a pending change or no entity in force counts as
 * not), read without refusing: the capture has already posted under the order's entity (OQ-142).
 */
async function entityInForceIs(
  tx: ReceivablesTx,
  ctx: { readonly timezone: string; readonly clock: { now(): Date } },
  entityId: string,
): Promise<boolean> {
  const today = localDateInZone(ctx.clock.now(), ctx.timezone);
  const entities = await tx.entities.listForProperty();
  const issuer = resolveIssuer(
    entities.map((e) => ({
      id: e.id,
      effectiveFrom: e.effectiveFrom,
      effectiveTo: e.effectiveTo,
      cancelled: e.cancelledAt !== null,
    })),
    today,
  );
  return issuer.ok && issuer.value.id === entityId;
}

/** The gateway payment a stored projection carries (amounts back to bigint paise), or null. */
export function paymentOfProjection(p: GatewayEventProjection | null): GatewayPayment | null {
  const x = p?.payment;
  if (!x || typeof x.id !== 'string' || !Number.isSafeInteger(x.amount) || x.amount < 0) return null;
  return {
    paymentId: x.id,
    orderId: x.orderId ?? null,
    amountMinor: BigInt(x.amount),
    currency: x.currency,
    status: x.status,
    orderRef: x.orderRef ?? null,
    // I5 slice 9 fix (C1): the method code the projection kept (OQ-144), when it names one.
    ...(x.method ? { method: x.method } : {}),
  };
}

export class OnlinePaymentEngine {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly tokens: ReceiptTokenIssuer,
    private readonly gateway: PaymentGateway,
    private readonly monitor: GatewayMonitor,
  ) {}

  private ctx(scope: PropertyScope, timezone: string, actor: Actor, meta: RequestMeta): PostingContext {
    return { ...scope, timezone, actor, meta, ids: this.d.ids, clock: this.d.clock };
  }

  /** Fix m5: the property timezone, resolved before any apply transaction opens. */
  async timezoneOf(scope: PropertyScope): Promise<string> {
    const property = await this.d.properties.find(scope.tenantId, scope.propertyId);
    if (!property) throw new Error('the property of a gateway event is missing');
    return property.timezone;
  }

  /**
   * ADR-0016: applies a stored event once. The event row is locked FOR UPDATE and its processed time re-read under the lock
   * (fix m12); the outcome, the review flag and the inbox row `(receivables.gateway-webhook, event row id)` are written in the
   * same transaction as the effect. A transient refusal throws (nothing is written; the inline caller answers 200 anyway and the
   * worker's backstop retries); `processed` false means another delivery applied it first.
   */
  async applyStored(
    scope: PropertyScope,
    timezone: string,
    eventRowId: string,
    meta: RequestMeta,
  ): Promise<Applied & { readonly processed: boolean; readonly credentialId: string | null }> {
    const ctx = this.ctx(scope, timezone, SYSTEM_GATEWAY_ACTOR, meta);
    return this.d.uow.run({ ...scope, userId: null }, async (tx) => {
      const row = await tx.gatewayEvents.lockForApply(eventRowId);
      if (!row) throw new Error('a stored gateway event is missing');
      if (row.processedAt !== null || (await tx.inbox.seen(GATEWAY_WEBHOOK_CONSUMER, row.id)))
        return { outcome: 'duplicate', paymentId: null, processed: false, credentialId: row.credentialId };
      const report = paymentOfProjection(row.payload as GatewayEventProjection | null);
      const kind = gatewayEventKind(row.eventType ?? '', report !== null);
      let applied: Applied;
      if (kind === 'capture' && report)
        applied = await this.captureIn(tx, ctx, row.credentialId, report, 'webhook', row.id);
      else if (kind === 'attempt_failed' && report) applied = await this.attemptIn(tx, row.credentialId, report);
      else applied = { outcome: 'ignored', paymentId: null };
      await tx.gatewayEvents.markProcessed(row.id, {
        outcome: applied.outcome,
        needsReview: REVIEW_OUTCOMES.has(applied.outcome) || applied.review !== undefined,
        processedAt: this.d.clock.now(),
      });
      await tx.inbox.record(GATEWAY_WEBHOOK_CONSUMER, row.id, scope.tenantId);
      return { ...applied, processed: true, credentialId: row.credentialId };
    });
  }

  /** PAY-03: a capture the gateway reported to the verification or the sweep, applied in its own transaction. */
  async applyCapture(
    scope: PropertyScope,
    timezone: string,
    credentialId: string,
    report: GatewayPayment,
    actor: Actor,
    meta: RequestMeta,
    source: 'verify' | 'sweep',
  ): Promise<Applied> {
    const ctx = this.ctx(scope, timezone, actor, meta);
    return this.d.uow.run({ ...scope, userId: actor.userId === SYSTEM_ACTOR_ID ? null : actor.userId }, (tx) =>
      this.captureIn(tx, ctx, credentialId, report, source, null),
    );
  }

  /**
   * BR-PAY-02 / OQ-142 / ADR-0015 addendum E: one verified capture, in the caller's transaction. A gateway payment already recorded
   * is a duplicate. The order is looked up by its credential and order id (fix m11); an order that is not ours is ignored (OQ-146)
   * and one whose notes are ours but has no payment is flagged. Then the gate FOR SHARE under the entity the order was opened
   * with, the account FOR UPDATE, the payment FOR UPDATE: the order amount posts the order's payment (from `initiated`, or from
   * `failed` under addendum C); another amount or a second capture is posted as its own payment straight to advance credit and
   * flagged. A deterministic refusal is `refused` (its savepoint rolled back); a transient one is rethrown.
   */
  private async captureIn(
    tx: ReceivablesTx,
    ctx: PostingContext,
    credentialId: string,
    report: GatewayPayment,
    source: 'webhook' | 'verify' | 'sweep',
    eventRowId: string | null,
  ): Promise<Applied> {
    const recorded = await tx.payments.byGatewayPayment(credentialId, report.paymentId);
    if (recorded) return { outcome: 'duplicate', paymentId: recorded.id };
    const ours = orderRefIsOurs(report.orderRef ?? null, ctx.propertyId);
    const found = report.orderId ? await tx.payments.byGatewayOrder(credentialId, report.orderId) : null;
    if (!found) {
      if (!ours) return { outcome: 'ignored', paymentId: null };
      // OQ-115 / OQ-146: an order of this property opened through another credential is that credential's to apply (Razorpay
      // sends every event to every URL of the merchant account); only our notes with no payment of ours are flagged.
      const named = report.orderRef?.paymentId ? await tx.payments.get(report.orderRef.paymentId) : null;
      const elsewhere = named !== null && named.gatewayCredentialId !== credentialId;
      return { outcome: elsewhere ? 'ignored' : 'unknown_order', paymentId: null };
    }
    // BR-MNY-01: the ledger is INR paise; money captured in another currency is flagged, never posted as paise.
    if (report.currency !== 'INR') return { outcome: 'currency_mismatch', paymentId: found.id };
    try {
      return await tx.savepoint(async () => {
        const gate = await enterPostingGateFor(tx, ctx, found.collectingEntityId);
        const account = await tx.accounts.get(found.accountId, { forUpdate: true });
        if (!account) throw new Error('the account of an online payment is missing');
        const payment = await tx.payments.get(found.id, { forUpdate: true });
        if (!payment) throw new Error('the online payment disappeared');
        const disposition = captureDisposition({
          state: payment.state,
          recordedGatewayPaymentId: payment.gatewayPaymentId ?? null,
          // I5 slice 9 (PAY-09, OQ-08): the gateway was asked for the amount plus the payer-borne fee.
          orderAmountMinor: payment.amountMinor + (payment.convenienceFeeMinor ?? 0n),
          captured: report,
        });
        if (disposition === 'duplicate') return { outcome: 'duplicate', paymentId: payment.id } as Applied;
        const now = ctx.clock.now();
        if (disposition === 'post_order') {
          const to = must(gatewayCaptureTransition(payment));
          // C1: the method the gateway reports is recorded with the capture; another method than the fee's is reviewed.
          const capturedMethod = report.method && /^[a-z_]{1,32}$/.test(report.method) ? report.method : null;
          const review = captureMethodReview(payment.convenienceFeeMethod ?? null, capturedMethod);
          const moved: PaymentRow = {
            ...payment,
            state: to,
            postedAt: now,
            gatewayPaymentId: report.paymentId,
            capturedMethod,
            version: payment.version + 1,
          };
          if (!(await tx.payments.update(moved, payment.version))) abort(versionConflict());
          await tx.audit.record({
            action: 'receivables.payment.captured',
            entityType: 'payment',
            entityId: payment.id,
            tenantId: ctx.tenantId,
            propertyId: ctx.propertyId,
            ...auditBy(ctx.actor, ctx.meta),
            before: { state: payment.state },
            after: { source, gatewayEventId: eventRowId, amountMinor: payment.amountMinor.toString() },
          });
          // BR-PAY-03: the order's invoices as they stand now; what no longer fits becomes the payment's advance lot.
          await postPayment(
            tx,
            ctx,
            gate,
            this.tokens,
            moved,
            account,
            'validation',
            undefined,
            payment.orderInvoiceIds ?? [],
          );
          const entityChanged =
            payment.purpose === 'booking' && !(await entityInForceIs(tx, ctx, payment.collectingEntityId));
          return {
            outcome: 'applied',
            paymentId: payment.id,
            ...(review ? { review } : {}),
            ...(entityChanged ? { entityChanged } : {}),
          } as Applied;
        }
        // OQ-142: captured money always reaches the ledger: its own payment, straight to advance, flagged for review.
        const extra: PaymentRow = {
          id: ctx.ids.next(),
          tenantId: ctx.tenantId,
          propertyId: ctx.propertyId,
          accountId: payment.accountId,
          collectingEntityId: payment.collectingEntityId,
          channel: 'online',
          mode: 'online',
          state: 'success',
          amountMinor: report.amountMinor,
          paymentDate: gate.today,
          reference: null,
          bankName: null,
          instrumentUploadKey: null,
          recordedBy: null,
          cashLimitMinor: null,
          backdateLimitDays: null,
          manualAllocation: null,
          gatewayCredentialId: credentialId,
          gatewayOrderId: payment.gatewayOrderId ?? null,
          gatewayPaymentId: report.paymentId,
          orderInvoiceIds: null,
          purpose: payment.purpose ?? 'invoices',
          bookingReference: payment.bookingReference ?? null,
          openedBy: null,
          captureReview: disposition,
          postedAt: now,
          createdAt: now,
          version: 1,
        };
        await tx.payments.insert(extra);
        await tx.audit.record({
          action: 'receivables.payment.capture_to_advance',
          entityType: 'payment',
          entityId: extra.id,
          tenantId: ctx.tenantId,
          propertyId: ctx.propertyId,
          ...auditBy(ctx.actor, ctx.meta),
          after: {
            orderPaymentId: payment.id,
            reason: disposition,
            source,
            gatewayEventId: eventRowId,
            amountMinor: extra.amountMinor.toString(),
          },
        });
        await postPayment(tx, ctx, gate, this.tokens, extra, account, 'validation', undefined, []);
        return { outcome: disposition, paymentId: extra.id } as Applied;
      });
    } catch (e) {
      if (!transient(e)) return { outcome: 'refused', paymentId: found.id };
      throw e;
    }
  }

  /** OQ-141: a failed attempt is recorded (the event row) and counted; the order stays open for the payer's retry. */
  private async attemptIn(tx: ReceivablesTx, credentialId: string, report: GatewayPayment): Promise<Applied> {
    const found = report.orderId ? await tx.payments.byGatewayOrder(credentialId, report.orderId) : null;
    return found ? { outcome: 'attempt_failed', paymentId: found.id } : { outcome: 'ignored', paymentId: null };
  }

  /** NFR-13 after the commit: the success and failure counts (the failure rate) and the review alert (OQ-107, OQ-142). */
  afterApply(scope: PropertyScope, credentialId: string, applied: Applied, eventRowId: string | null): void {
    const attrs = { ...scope, credentialId };
    if (applied.outcome === 'applied') this.monitor.count(PAYMENT_SUCCEEDED_METRIC, attrs);
    if (applied.outcome === 'attempt_failed') this.monitor.count(PAYMENT_FAILED_METRIC, attrs);
    if (applied.entityChanged)
      this.monitor.alert(BOOKING_CAPTURE_ENTITY_CHANGED_ALERT, {
        ...attrs,
        ...(applied.paymentId ? { paymentId: applied.paymentId } : {}),
      });
    if (REVIEW_OUTCOMES.has(applied.outcome) || applied.review !== undefined)
      this.monitor.alert(GATEWAY_EVENT_REVIEW_ALERT, {
        ...attrs,
        outcome: applied.review ?? applied.outcome,
        ...(eventRowId ? { gatewayEventRowId: eventRowId } : {}),
        ...(applied.paymentId ? { paymentId: applied.paymentId } : {}),
      });
  }

  // ---------- The sweep of orders past their window (OQ-141) ----------

  /**
   * OQ-141 / NFR-13: one tenant's sweep (the scheduler fans out per tenant; every query runs in that tenant's RLS transactions).
   * Each `initiated` order past its property's window is asked of the gateway, outside any transaction: a capture not yet
   * posted is applied as any capture; an authorized payment waits; otherwise the order moves to `failed` with
   * `payment.failed.v1`. Idempotent: the state is re-read under the payment's lock. Then signed events left unprocessed longer
   * than the alert age are alerted per property.
   */
  async sweepTenant(tenantId: string, requestId: string): Promise<SweepSummary> {
    const meta = systemRequest(requestId);
    const now = this.d.clock.now();
    let captured = 0;
    let failed = 0;
    let waiting = 0;
    let unavailable = 0;
    const { initiatedOnlineOrders, unprocessedGatewayEvents } = this.d.uow;
    if (!initiatedOnlineOrders || !unprocessedGatewayEvents)
      throw new Error('the unit of work does not read online orders by tenant');
    const candidates = await initiatedOnlineOrders.call(
      this.d.uow,
      tenantId,
      new Date(now.getTime() - MIN_ONLINE_ORDER_VALIDITY_MINUTES * 60_000),
      SWEEP_BATCH,
    );
    const byProperty = new Map<string, string[]>();
    for (const c of candidates) byProperty.set(c.propertyId, [...(byProperty.get(c.propertyId) ?? []), c.id]);
    for (const [propertyId, paymentIds] of byProperty) {
      const scope = { tenantId, propertyId };
      const property = await this.d.properties.find(tenantId, propertyId);
      if (!property) continue;
      const due = await this.d.uow.run({ ...scope, userId: null }, async (tx) => {
        const minutes =
          (await tx.paymentSettings.onlineOrderValidityMinutes()) ?? DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES;
        const out: { payment: PaymentRow; credential: GatewayCredentialRow }[] = [];
        for (const id of paymentIds) {
          const payment = await tx.payments.get(id);
          if (!payment || payment.state !== 'initiated' || !payment.gatewayCredentialId || !payment.gatewayOrderId)
            continue;
          if (!onlineOrderExpired(payment.createdAt, now, minutes)) continue;
          const credential = await tx.gatewayCredentials.get(payment.gatewayCredentialId);
          if (credential) out.push({ payment, credential });
        }
        return out;
      });
      for (const { payment, credential } of due) {
        const orderId = payment.gatewayOrderId as string;
        let order;
        let payments;
        try {
          order = await this.gateway.fetchOrder(credential, orderId);
          payments = await this.gateway.fetchOrderPayments(credential, orderId);
        } catch {
          this.monitor.alert(GATEWAY_UNAVAILABLE_ALERT, { tenantId, propertyId, call: 'sweep' });
          unavailable += 1;
          continue;
        }
        try {
          const posted = await this.d.uow.run({ ...scope, userId: null }, (tx) =>
            tx.payments.gatewayPaymentIdsOfOrder(credential.id, orderId),
          );
          const decision = sweepDecision({
            orderStatus: order?.status ?? null,
            payments: payments ?? [],
            postedGatewayPaymentIds: posted,
          });
          if (decision.kind === 'capture') {
            const report = (payments ?? []).find((p) => p.paymentId === decision.paymentId)!;
            const applied = await this.applyCapture(
              scope,
              property.timezone,
              credential.id,
              { ...report, orderId: report.orderId ?? orderId },
              SYSTEM_GATEWAY_ACTOR,
              meta,
              'sweep',
            );
            this.afterApply(scope, credential.id, applied, null);
            captured += 1;
          } else if (decision.kind === 'fail') {
            const ctx = this.ctx(scope, property.timezone, SYSTEM_GATEWAY_ACTOR, meta);
            const moved = await this.d.uow.run({ ...scope, userId: null }, (tx) => this.expireIn(tx, ctx, payment.id));
            if (moved) {
              this.monitor.count(ONLINE_ORDER_FAILED_METRIC, { ...scope, credentialId: credential.id });
              failed += 1;
            }
          } else waiting += 1;
        } catch {
          // A transient refusal: the next slot asks again.
          this.monitor.count(GATEWAY_EVENT_APPLY_FAILED_METRIC, {
            ...scope,
            credentialId: credential.id,
            call: 'sweep',
          });
        }
      }
    }
    const stale = await unprocessedGatewayEvents.call(
      this.d.uow,
      tenantId,
      new Date(now.getTime() - UNPROCESSED_EVENT_ALERT_MINUTES * 60_000),
    );
    for (const s of stale)
      this.monitor.alert(GATEWAY_EVENT_UNPROCESSED_ALERT, {
        tenantId,
        propertyId: s.propertyId,
        count: String(s.count),
        oldestAgeSeconds: String(Math.floor((now.getTime() - s.oldestReceivedAt.getTime()) / 1000)),
      });
    return { captured, failed, waiting, unavailable, unprocessedEvents: stale.reduce((n, s) => n + s.count, 0) };
  }

  /** OQ-141: an order confirmed unpaid moves `initiated` -> `failed` with payment.failed.v1; false when it moved meanwhile. */
  private async expireIn(tx: ReceivablesTx, ctx: PostingContext, paymentId: string): Promise<boolean> {
    const payment = await tx.payments.get(paymentId, { forUpdate: true });
    if (!payment || payment.state !== 'initiated') return false;
    const to = must(onlineOutcomeTransition(payment, 'failed'));
    const moved: PaymentRow = { ...payment, state: to, version: payment.version + 1 };
    if (!(await tx.payments.update(moved, payment.version))) abort(versionConflict());
    const today = localDateInZone(ctx.clock.now(), ctx.timezone);
    await tx.audit.record({
      action: 'receivables.payment.failed',
      entityType: 'payment',
      entityId: paymentId,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      ...auditBy(ctx.actor, ctx.meta),
      after: { state: 'failed', reason: 'order_expired' },
    });
    const payload: PaymentFailedPayload = {
      paymentId,
      accountId: payment.accountId,
      collectingEntityId: payment.collectingEntityId,
      channel: 'online',
      amountMinor: payment.amountMinor.toString(),
      failedOn: today,
    };
    await tx.outbox.append({
      type: PAYMENT_FAILED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: paymentId,
      payload,
    });
    return true;
  }
}
