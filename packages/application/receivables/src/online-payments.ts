import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  isContention,
  must,
  SYSTEM_ACTOR_ID,
  UseCaseAbort,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  DEFAULT_PAYMENT_SETTINGS,
  gatewayOutcomeOf,
  onlineOutcomeTransition,
  orderAmount,
  type OrderInvoice,
} from '@propsquare/domain-receivables';
import { domainError, err, isUuid, localDateInZone, ok, type Actor, type DomainError } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict, type Entered } from './access';
import { canViewAccount, type ConsumerFacts } from './consumer-access';
import type { ConsumerFactsPort } from './consumer-documents';
import { toMinor } from './dto';
import { PAYMENT_FAILED, type PaymentFailedPayload } from './events';
import { liveAllocationRows } from './payment-money';
import { postPayment, type ReceiptRefDto, type ReceiptTokenIssuer } from './payments';
import { enterPostingGate, type PostingContext } from './posting';
import type {
  GatewayEventOutcome,
  GatewayMonitor,
  GatewayPayment,
  PaymentAllocationRow,
  PaymentGateway,
  PaymentRow,
  R,
  ReceiptRow,
  ReceivablesDeps,
  ReceivablesTx,
  WebhookCredentialResolver,
} from './ports';

/**
 * I5 slice 4 (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-PAY-09, BR-ACC-01, BR-ACC-02, OQ-08, OQ-101, OQ-102, OQ-107,
 * OQ-111, OQ-115; ADR-0006, ADR-0007, ADR-0011, ADR-0015, ADR-0016): online payments through hosted checkout.
 *
 * An order is created through the gateway with the live credential of the collecting entity in force and stored `initiated`.
 * Success comes only from a signature-verified webhook or a server-to-server fetch of the payment (PAY-03); both reach one
 * idempotent application on the gateway payment id (BR-PAY-02), which posts in one transaction in the ADR-0015 lock order. What
 * no longer fits the order's invoices then becomes advance and the payer is notified (BR-PAY-03). No gateway call happens inside
 * a transaction (ADR-0007).
 */

/** The inbox consumer of applied gateway events (ADR-0006). */
export const GATEWAY_WEBHOOK_CONSUMER = 'receivables.gateway-webhook';
/** API-02 / NFR-07: per-user order and verification limits, per-credential webhook limit. */
export const ONLINE_ORDERS_PER_HOUR = 60;
export const ONLINE_VERIFICATIONS_PER_HOUR = 120;
export const WEBHOOKS_PER_MINUTE = 600;

/** NFR-13 metric and alert names (ids and outcomes only). */
export const WEBHOOK_VERIFICATION_FAILED_METRIC = 'receivables_webhook_verification_failed';
export const PAYMENT_FAILED_METRIC = 'receivables_online_payment_failed';
export const PAYMENT_SUCCEEDED_METRIC = 'receivables_online_payment_succeeded';
export const GATEWAY_EVENT_REVIEW_ALERT = 'receivables_gateway_event_review';
export const GATEWAY_UNAVAILABLE_ALERT = 'receivables_gateway_unavailable';

/** The stable codes of the online routes (documented per operation in the contract). */
export const OnlinePaymentErrorCodes = {
  /** PAY-08: the collecting entity in force has no live gateway credential. */
  GATEWAY_NOT_CONFIGURED: 'GATEWAY_NOT_CONFIGURED',
  /** The gateway could not be reached, timed out or refused the call; nothing was stored. Retry later. */
  GATEWAY_UNAVAILABLE: 'GATEWAY_UNAVAILABLE',
  /** PAY-03 / NFR-13: the webhook signature does not verify with the credential's webhook secret. */
  WEBHOOK_SIGNATURE_INVALID: 'WEBHOOK_SIGNATURE_INVALID',
} as const;

const REVIEW: ReadonlySet<GatewayEventOutcome> = new Set([
  'unknown_order',
  'foreign_order',
  'amount_mismatch',
  'second_capture',
  'captured_after_failure',
  'refused',
]);

const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const unavailable = (): DomainError =>
  domainError(OnlinePaymentErrorCodes.GATEWAY_UNAVAILABLE, 'The payment gateway is not available; try again shortly');
const reused = () =>
  err(appError(AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request'));
const limited = (window: string, limit: number) =>
  err(appError(AppErrorCodes.RATE_LIMITED, 'Too many requests; try again later', [{ window, limit }]));

/** Razorpay ids: a prefix, an underscore and 14 or more letters and digits (`order_…`, `pay_…`). */
const GATEWAY_ID = /^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

interface IdempotencyKeyInput {
  readonly key: string;
  readonly requestHash: string;
}

/** PAY-01: the order a client opens hosted checkout with, and later the state of its payment. Never a secret (BR-PAY-09). */
export interface OnlinePaymentDto {
  readonly paymentId: string;
  readonly propertyId: string;
  readonly accountId: string;
  readonly state: PaymentRow['state'];
  readonly amountMinor: number;
  readonly currency: 'INR';
  readonly invoiceIds: readonly string[];
  /** Hosted checkout needs exactly these: the provider, the public key id and the gateway order id. */
  readonly checkout: { readonly provider: 'razorpay'; readonly keyId: string; readonly orderId: string };
  readonly allocatedMinor: number;
  readonly advanceMinor: number;
  readonly receipt: ReceiptRefDto | null;
  readonly createdAt: string;
  readonly version: number;
}

export interface CreateOnlineOrderInput {
  readonly invoiceIds: readonly string[];
  /** Null pays the open total (BR-PAY-01); a part only when partial payment is on (PAY-02). */
  readonly amountMinor: bigint | null;
}

export interface VerifyOnlinePaymentInput {
  /** The gateway payment id hosted checkout returned; it is fetched from the gateway, never trusted (PAY-03). */
  readonly gatewayPaymentId: unknown;
  /** Razorpay's checkout signature, checked when given; the fetched payment decides either way. */
  readonly signature?: unknown;
}

/** The headers of one webhook delivery that the use case reads. */
export interface WebhookDelivery {
  readonly credentialId: string;
  readonly rawBody: Uint8Array;
  readonly signature: string | null;
  readonly eventId: string | null;
}

export interface WebhookAnswer {
  readonly status: 200;
  readonly outcome: GatewayEventOutcome | 'stored';
}

/** The system actor of the webhook: its audit rows are of the `system` kind (it has no grant and passes no permission check). */
const WEBHOOK_ACTOR: Actor = {
  userId: SYSTEM_ACTOR_ID,
  sessionId: SYSTEM_ACTOR_ID,
  isPlatformAdmin: false,
  activeTenantId: null,
  activePropertyId: null,
  grants: [],
};

function onlineView(
  row: PaymentRow,
  keyId: string,
  rel: {
    readonly allocations: readonly PaymentAllocationRow[];
    readonly receipt: ReceiptRow | null;
  },
): OnlinePaymentDto {
  const live = liveAllocationRows(rel.allocations);
  const allocated = live.reduce((sum, a) => sum + a.amountMinor, 0n);
  return {
    paymentId: row.id,
    propertyId: row.propertyId,
    accountId: row.accountId,
    state: row.state,
    amountMinor: toMinor(row.amountMinor),
    currency: 'INR',
    invoiceIds: row.orderInvoiceIds ?? [],
    checkout: { provider: 'razorpay', keyId, orderId: row.gatewayOrderId ?? '' },
    allocatedMinor: toMinor(allocated),
    advanceMinor: row.postedAt ? toMinor(row.amountMinor - allocated) : 0,
    receipt: rel.receipt ? { id: rel.receipt.id, number: rel.receipt.number, state: rel.receipt.state } : null,
    createdAt: row.createdAt.toISOString(),
    version: row.version,
  };
}

/** What one application of a gateway report did, and the payment it touched (for the metrics after the commit). */
interface Applied {
  readonly outcome: GatewayEventOutcome;
  readonly paymentId: string | null;
}

export class OnlinePaymentService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly tokens: ReceiptTokenIssuer,
    private readonly facts: ConsumerFactsPort,
    private readonly gateway: PaymentGateway,
    private readonly resolver: WebhookCredentialResolver,
    private readonly monitor: GatewayMonitor,
  ) {}

  // ---------- Orders (PAY-01, PAY-02, BR-PAY-01) ----------

  /**
   * PAY-01 / BR-PAY-01 / OQ-102 / OQ-110: staff open an online order for invoices of one billable account (tenant admin, property
   * manager, accountant; front desk records cash only, OQ-105). Idempotency-Key required (ADR-0007).
   */
  async createOrder(
    actor: Actor,
    propertyId: string,
    input: CreateOnlineOrderInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<OnlinePaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:create', meta, { type: 'payment' });
    if (!e.ok) return e;
    return this.openOrder(e.value, actor, propertyId, input, idem, meta, null);
  }

  /**
   * PAY-01 / BR-ACC-02: a consumer pays one of their own open invoices (their member account, or a unit they occupy now). Another
   * consumer's invoice, or one of another property or tenant, is an audited 404. Idempotency-Key required.
   */
  async payMyInvoice(
    actor: Actor,
    propertyId: string,
    invoiceId: string,
    input: { readonly amountMinor: bigint | null },
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<OnlinePaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:create', meta, { type: 'invoice', id: invoiceId }, 'own');
    if (!e.ok) return e;
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    return this.openOrder(
      e.value,
      actor,
      propertyId,
      { invoiceIds: [invoiceId], amountMinor: input.amountMinor },
      idem,
      meta,
      facts,
    );
  }

  private async openOrder(
    e: Entered,
    actor: Actor,
    propertyId: string,
    input: CreateOnlineOrderInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
    facts: ConsumerFacts | null,
  ): R<IdempotentResponse<OnlinePaymentDto>> {
    const ids = input.invoiceIds;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !isUuid(id)))
      return err(invalid('invoiceIds', 'must be a list of invoice ids'));
    const permission = 'payment:create' as const;
    const scope = { tenantId: e.tenantId, propertyId, userId: actor.userId };
    // ADR-0007: a replay answers the stored payment, rebuilt from its rows (it may have succeeded since).
    const stored = await this.d.uow.storedIdempotency(scope, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash) return reused();
      const { paymentId } = stored.response as { paymentId: string };
      const body = await this.d.uow.run(scope, (tx) => this.viewOf(tx, paymentId));
      if (!body) throw new Error('the stored payment of a replay was not found');
      return ok({ status: stored.statusCode, body, replayed: true });
    }
    const hit = await this.d.numberLookups.hit(
      `online-order:${e.tenantId}:${actor.userId}`,
      ONLINE_ORDERS_PER_HOUR,
      3600,
    );
    if (!hit.allowed) return limited('1h', ONLINE_ORDERS_PER_HOUR);
    const ctx = this.ctxOf(e, propertyId, actor, meta);

    // 1. Read and decide (no gateway call inside a transaction): the invoices, the payer's visibility, the open amounts, the
    //    settings, the entity in force and its live credential.
    const planned = await auditDenialAfter(this.d, actor, permission, e, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const invoices: OrderInvoice[] = [];
          const seen = new Set<string>();
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            const invoice = await tx.invoices.get(id);
            if (!invoice) return deny({ type: 'invoice', id });
            if (facts) {
              const account = await tx.accounts.get(invoice.accountId);
              if (!account || !canViewAccount(account, facts)) return deny({ type: 'invoice', id });
            }
            invoices.push({
              invoiceId: invoice.id,
              accountId: invoice.accountId,
              state: invoice.status,
              totalMinor: invoice.totalMinor,
              paidMinor: invoice.amountPaidMinor,
              heldMinor: 0n,
            });
          }
          if (seen.size !== ids.length) return err(invalid('invoiceIds', 'an invoice is named more than once'));
          const held = await tx.payments.provisionalOutstanding(invoices.map((i) => i.invoiceId));
          const settings = (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS;
          const amount = orderAmount({
            invoices: invoices.map((i) => ({ ...i, heldMinor: held.get(i.invoiceId) ?? 0n })),
            requestedMinor: input.amountMinor,
            partialPaymentsEnabled: settings.partialPaymentsEnabled,
            partialMinimumMinor: settings.partialMinimumMinor,
          });
          if (!amount.ok) return amount;
          const gate = await enterPostingGate(tx, ctx);
          const credential = await tx.gatewayCredentials.liveFor(gate.entity.id);
          if (!credential)
            return err(
              domainError(
                OnlinePaymentErrorCodes.GATEWAY_NOT_CONFIGURED,
                'The collecting entity has no payment gateway credential (PAY-08)',
              ),
            );
          return ok({ amount: amount.value, entityId: gate.entity.id, credential, today: gate.today });
        }),
      ),
    );
    if (!planned.ok) return planned;
    const { amount, entityId, credential, today } = planned.value;

    // 2. The gateway order, outside any transaction; our payment id is its receipt (ids only in the notes).
    const paymentId = this.d.ids.next();
    let order;
    try {
      order = await this.gateway.createOrder(credential, {
        amountMinor: amount.amountMinor,
        currency: 'INR',
        receipt: paymentId,
        notes: { paymentId, propertyId },
      });
    } catch {
      this.monitor.alert(GATEWAY_UNAVAILABLE_ALERT, { tenantId: e.tenantId, propertyId, call: 'create_order' });
      return err(unavailable());
    }
    if (order.amountMinor !== amount.amountMinor || order.currency !== 'INR' || !GATEWAY_ID.test(order.orderId)) {
      this.monitor.alert(GATEWAY_UNAVAILABLE_ALERT, {
        tenantId: e.tenantId,
        propertyId,
        call: 'create_order_mismatch',
      });
      return err(unavailable());
    }

    // 3. The payment `initiated`, keyed (ADR-0007), under the gate and the payer's account (ADR-0015 addendum E).
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const written = await idempotentWrite(
          tx.idempotency,
          {
            key: idem.key,
            tenantId: e.tenantId,
            actorId: actor.userId,
            requestHash: idem.requestHash,
            now: this.d.clock.now(),
          },
          async () => {
            const gate = await enterPostingGate(tx, ctx);
            // OQ-67: the entity of the credential must still be the one in force (a change is blocked while this waits).
            if (gate.entity.id !== entityId)
              abort(
                appError(AppErrorCodes.CONFLICT, 'The collecting entity changed; try again', [
                  { reason: 'entity_changed' },
                ]),
              );
            const account = await tx.accounts.get(amount.accountId, { forUpdate: true });
            if (!account) abort(domainError('NOT_FOUND', 'Not found'));
            const now = this.d.clock.now();
            const row: PaymentRow = {
              id: paymentId,
              tenantId: e.tenantId,
              propertyId,
              accountId: amount.accountId,
              collectingEntityId: entityId,
              channel: 'online',
              mode: 'online',
              state: 'initiated',
              amountMinor: amount.amountMinor,
              paymentDate: today,
              reference: null,
              bankName: null,
              instrumentUploadKey: null,
              recordedBy: actor.userId,
              cashLimitMinor: null,
              backdateLimitDays: null,
              manualAllocation: null,
              gatewayCredentialId: credential.id,
              gatewayOrderId: order.orderId,
              gatewayPaymentId: null,
              orderInvoiceIds: amount.invoiceIds,
              postedAt: null,
              createdAt: now,
              version: 1,
            };
            await tx.payments.insert(row);
            await tx.audit.record({
              action: 'receivables.payment.order_created',
              entityType: 'payment',
              entityId: row.id,
              tenantId: e.tenantId,
              propertyId,
              ...auditBy(actor, meta),
              after: {
                accountId: row.accountId,
                amountMinor: row.amountMinor.toString(),
                invoices: [...amount.invoiceIds],
                credentialId: credential.id,
                consumer: facts !== null,
              },
            });
            return { status: 201, body: { paymentId: row.id } };
          },
        );
        const id = (written.body as { paymentId: string }).paymentId;
        const body = await this.viewOf(tx, id);
        if (!body) throw new Error('the online payment response was not built');
        return ok({ status: written.status, body, replayed: written.replayed });
      }),
    );
  }

  // ---------- Server verification (PAY-03) ----------

  /** PAY-03: staff ask the gateway, server to server, about an online payment; the client's claim is never trusted. */
  async verify(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: VerifyOnlinePaymentInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<OnlinePaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:update', meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    return this.verifyAs(e.value, actor, propertyId, paymentId, input, idem, meta, 'payment:update', null);
  }

  /** PAY-03 / BR-ACC-02: the consumer's own online payment verified after checkout; another's is an audited 404. */
  async verifyMine(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: VerifyOnlinePaymentInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<OnlinePaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:create', meta, { type: 'payment', id: paymentId }, 'own');
    if (!e.ok) return e;
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    return this.verifyAs(e.value, actor, propertyId, paymentId, input, idem, meta, 'payment:create', facts);
  }

  private async verifyAs(
    e: Entered,
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: VerifyOnlinePaymentInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
    permission: 'payment:update' | 'payment:create',
    facts: ConsumerFacts | null,
  ): R<IdempotentResponse<OnlinePaymentDto>> {
    const gatewayPaymentId = input.gatewayPaymentId;
    if (typeof gatewayPaymentId !== 'string' || !GATEWAY_ID.test(gatewayPaymentId))
      return err(invalid('gatewayPaymentId', 'must be the gateway payment id hosted checkout returned'));
    const signature = input.signature ?? null;
    if (signature !== null && (typeof signature !== 'string' || !SIGNATURE.test(signature)))
      return err(invalid('signature', 'must be the 64 hexadecimal characters of the checkout signature'));
    const scope = { tenantId: e.tenantId, propertyId, userId: actor.userId };
    const stored = await this.d.uow.storedIdempotency(scope, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash) return reused();
      const body = await this.d.uow.run(scope, (tx) => this.viewOf(tx, paymentId));
      if (!body) throw new Error('the stored payment of a replay was not found');
      return ok({ status: stored.statusCode, body, replayed: true });
    }
    const hit = await this.d.numberLookups.hit(
      `online-verify:${e.tenantId}:${actor.userId}`,
      ONLINE_VERIFICATIONS_PER_HOUR,
      3600,
    );
    if (!hit.allowed) return limited('1h', ONLINE_VERIFICATIONS_PER_HOUR);

    const read = await auditDenialAfter(this.d, actor, permission, e, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const payment = await tx.payments.get(paymentId);
          if (!payment) return deny({ type: 'payment', id: paymentId });
          if (facts) {
            const account = await tx.accounts.get(payment.accountId);
            if (!account || !canViewAccount(account, facts)) return deny({ type: 'payment', id: paymentId });
          }
          if (payment.channel !== 'online' || !payment.gatewayCredentialId || !payment.gatewayOrderId)
            return err(domainError('INVALID_STATE', 'Only an online payment is verified with the gateway'));
          const credential = await tx.gatewayCredentials.get(payment.gatewayCredentialId);
          if (!credential) throw new Error('the credential of an online payment is missing');
          return ok({ payment, credential });
        }),
      ),
    );
    if (!read.ok) return read;
    const { payment, credential } = read.value;
    if (payment.state === 'initiated') {
      if (
        signature !== null &&
        !(await this.gateway.checkoutSignatureValid(
          credential,
          payment.gatewayOrderId as string,
          gatewayPaymentId,
          signature as string,
        ))
      )
        return err(invalid('signature', 'does not match this order and payment'));
      let fetched: GatewayPayment | null;
      try {
        fetched = await this.gateway.fetchPayment(credential, gatewayPaymentId);
      } catch {
        this.monitor.alert(GATEWAY_UNAVAILABLE_ALERT, { tenantId: e.tenantId, propertyId, call: 'fetch_payment' });
        return err(unavailable());
      }
      // PAY-03: only the gateway's own answer counts, and only for this order.
      if (!fetched || fetched.orderId !== payment.gatewayOrderId)
        return err(invalid('gatewayPaymentId', 'is not a payment of this order at the gateway'));
      const outcome = gatewayOutcomeOf(fetched.status);
      if (outcome !== null) {
        const report = await abortable(async () =>
          ok(
            await this.applyReport(
              { tenantId: e.tenantId, propertyId },
              credential.id,
              fetched,
              outcome,
              actor,
              meta,
              null,
            ),
          ),
        );
        if (!report.ok) return report;
        this.afterApply({ tenantId: e.tenantId, propertyId }, credential.id, report.value, null);
      }
    }
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const written = await idempotentWrite(
          tx.idempotency,
          {
            key: idem.key,
            tenantId: e.tenantId,
            actorId: actor.userId,
            requestHash: idem.requestHash,
            now: this.d.clock.now(),
          },
          async () => ({ status: 200, body: { paymentId } }),
        );
        const body = await this.viewOf(tx, paymentId);
        if (!body) throw new Error('the verified payment was not found');
        return ok({ status: written.status, body, replayed: written.replayed });
      }),
    );
  }

  // ---------- Webhook (PAY-03, BR-PAY-02, OQ-107, OQ-115, NFR-08, NFR-13) ----------

  /**
   * PAY-03 / BR-PAY-02 / ADR-0016: one webhook delivery. The credential id names the tenant and property through the narrow
   * `ps_system` lookup; everything else runs in that tenant's RLS transactions. The signature is checked with that credential's
   * webhook secret (a replaced credential keeps verifying its own orders, OQ-115). A bad signature is 400: only its hash is
   * stored and the failure is counted. A verified event is stored raw and committed first (unique per credential and gateway
   * event id), then applied in its own transaction with its inbox row; a duplicate delivery changes nothing.
   */
  async handleWebhook(delivery: WebhookDelivery, meta: RequestMeta): R<WebhookAnswer> {
    const { credentialId } = delivery;
    if (!isUuid(credentialId)) return err(domainError('NOT_FOUND', 'Not found'));
    const hit = await this.d.numberLookups.hit(`webhook:${credentialId}`, WEBHOOKS_PER_MINUTE, 60);
    if (!hit.allowed) return limited('1m', WEBHOOKS_PER_MINUTE);
    const resolved = await this.resolver.resolve(credentialId);
    if (!resolved) return err(domainError('NOT_FOUND', 'Not found'));
    const scope = { tenantId: resolved.tenantId, propertyId: resolved.propertyId };

    const stored = await this.d.uow.run({ ...scope, userId: null }, async (tx) => {
      const credential = await tx.gatewayCredentials.get(credentialId);
      if (!credential) return null;
      const reading = await this.gateway.readWebhook(credential, delivery.rawBody, delivery.signature);
      const now = this.d.clock.now();
      if (!reading.valid) {
        // NFR-13: a forged or corrupted delivery changes nothing; its hash is kept, never its body.
        await tx.gatewayEvents.record({
          id: this.d.ids.next(),
          credentialId,
          gatewayEventId: null,
          eventType: null,
          signatureValid: false,
          payloadHash: reading.payloadHash,
          payload: null,
          receivedAt: now,
        });
        return { valid: false as const };
      }
      const eventId = delivery.eventId;
      if (eventId === null || !/^[A-Za-z0-9_-]{1,64}$/.test(eventId)) return { valid: true as const, eventId: null };
      const recorded = await tx.gatewayEvents.record({
        id: this.d.ids.next(),
        credentialId,
        gatewayEventId: eventId,
        eventType: reading.event?.eventType ?? null,
        signatureValid: true,
        payloadHash: reading.payloadHash,
        payload: reading.event?.body ?? null,
        receivedAt: now,
      });
      return { valid: true as const, eventId, row: recorded.row, event: reading.event };
    });
    if (!stored) return err(domainError('NOT_FOUND', 'Not found'));
    if (!stored.valid) {
      this.monitor.count(WEBHOOK_VERIFICATION_FAILED_METRIC, { ...scope, credentialId });
      return err(
        domainError(OnlinePaymentErrorCodes.WEBHOOK_SIGNATURE_INVALID, 'The webhook signature does not verify'),
      );
    }
    if (stored.eventId === null || !('row' in stored)) return err(invalid('x-razorpay-event-id', 'is required'));
    if (stored.row.processedAt !== null) return ok({ status: 200, outcome: 'duplicate' });

    // The raw event is committed; now it is applied once, with its inbox row (ADR-0006).
    const row = stored.row;
    const event = stored.event;
    // A lock wait or a collision rolls the application back and answers 409, so the gateway delivers again (ADR-0016).
    const done = await abortable(async () =>
      ok(
        await this.d.uow.run({ ...scope, userId: null }, async (tx) => {
          if (await tx.inbox.seen(GATEWAY_WEBHOOK_CONSUMER, row.id))
            return { outcome: 'duplicate', paymentId: null } as Applied;
          let applied: Applied;
          const payment = event?.payment ?? null;
          const outcome =
            payment && (event!.eventType === 'payment.captured' || event!.eventType === 'order.paid')
              ? 'success'
              : payment && event!.eventType === 'payment.failed'
                ? 'failed'
                : null;
          if (!payment || outcome === null) applied = { outcome: 'ignored', paymentId: null };
          else applied = await this.applyIn(tx, scope, credentialId, payment, outcome, WEBHOOK_ACTOR, meta, row.id);
          await tx.gatewayEvents.markProcessed(row.id, {
            outcome: applied.outcome,
            needsReview: REVIEW.has(applied.outcome),
            processedAt: this.d.clock.now(),
          });
          await tx.inbox.record(GATEWAY_WEBHOOK_CONSUMER, row.id, scope.tenantId);
          return applied;
        }),
      ),
    );
    if (!done.ok) return done;
    const result = done.value;
    this.afterApply(scope, credentialId, result, row.id);
    return ok({ status: 200, outcome: result.outcome });
  }

  // ---------- The one idempotent application (BR-PAY-02) ----------

  private async applyReport(
    scope: { readonly tenantId: string; readonly propertyId: string },
    credentialId: string,
    report: GatewayPayment,
    outcome: 'success' | 'failed',
    actor: Actor,
    meta: RequestMeta,
    eventRowId: string | null,
  ): Promise<Applied> {
    return this.d.uow.run({ ...scope, userId: actor.userId === SYSTEM_ACTOR_ID ? null : actor.userId }, (tx) =>
      this.applyIn(tx, scope, credentialId, report, outcome, actor, meta, eventRowId),
    );
  }

  /**
   * BR-PAY-02 / ADR-0015 addendum E: in the caller's transaction, a gateway report applied to the payment of its order. The
   * payment is found by the order without a lock, then the gate FOR SHARE, the account FOR UPDATE, the payment FOR UPDATE (its
   * state re-read), the invoices, the receipt series last. A report for an unknown order, an order of another credential or a
   * different amount is never applied (flagged for review, OQ-107). A deterministic refusal of the posting is recorded as
   * `refused` (its savepoint rolled back); contention is rethrown so the gateway redelivers.
   */
  private async applyIn(
    tx: ReceivablesTx,
    scope: { readonly tenantId: string; readonly propertyId: string },
    credentialId: string,
    report: GatewayPayment,
    outcome: 'success' | 'failed',
    actor: Actor,
    meta: RequestMeta,
    eventRowId: string | null,
  ): Promise<Applied> {
    if (!report.orderId) return { outcome: 'unknown_order', paymentId: null };
    const found = await tx.payments.byGatewayOrder(report.orderId);
    if (!found) return { outcome: 'unknown_order', paymentId: null };
    // OQ-107 / OQ-115: an order is applied only through the credential that created it, never to another entity.
    if (found.gatewayCredentialId !== credentialId) return { outcome: 'foreign_order', paymentId: found.id };
    if (outcome === 'success' && (report.currency !== 'INR' || report.amountMinor !== found.amountMinor))
      return { outcome: 'amount_mismatch', paymentId: found.id };
    const property = await this.d.properties.find(scope.tenantId, scope.propertyId);
    if (!property) throw new Error('the property of a gateway event is missing');
    const ctx: PostingContext = {
      tenantId: scope.tenantId,
      propertyId: scope.propertyId,
      timezone: property.timezone,
      actor,
      meta,
      ids: this.d.ids,
      clock: this.d.clock,
    };
    try {
      return await tx.savepoint(async () => {
        if (outcome === 'failed') return this.applyFailure(tx, ctx, found.id, report);
        return this.applyCapture(tx, ctx, found, report, eventRowId);
      });
    } catch (e) {
      if (e instanceof UseCaseAbort && !isContention(e.error) && e.error.code !== 'VERSION_CONFLICT')
        return { outcome: 'refused', paymentId: found.id };
      throw e;
    }
  }

  private async applyCapture(
    tx: ReceivablesTx,
    ctx: PostingContext,
    found: PaymentRow,
    report: GatewayPayment,
    eventRowId: string | null,
  ): Promise<Applied> {
    const gate = await enterPostingGate(tx, ctx);
    const account = await tx.accounts.get(found.accountId, { forUpdate: true });
    if (!account) throw new Error('the account of an online payment is missing');
    const payment = await tx.payments.get(found.id, { forUpdate: true });
    if (!payment) throw new Error('the online payment disappeared');
    if (payment.state === 'success')
      return {
        outcome: payment.gatewayPaymentId === report.paymentId ? 'duplicate' : 'second_capture',
        paymentId: payment.id,
      };
    if (payment.state !== 'initiated') return { outcome: 'captured_after_failure', paymentId: payment.id };
    const to = must(onlineOutcomeTransition(payment, 'success'));
    const now = ctx.clock.now();
    const moved: PaymentRow = {
      ...payment,
      state: to,
      postedAt: now,
      gatewayPaymentId: report.paymentId,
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
      after: {
        source: eventRowId ? 'webhook' : 'verify',
        gatewayEventId: eventRowId,
        amountMinor: payment.amountMinor.toString(),
      },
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
    return { outcome: 'applied', paymentId: payment.id };
  }

  private async applyFailure(
    tx: ReceivablesTx,
    ctx: PostingContext,
    paymentId: string,
    report: GatewayPayment,
  ): Promise<Applied> {
    void report;
    const payment = await tx.payments.get(paymentId, { forUpdate: true });
    if (!payment) throw new Error('the online payment disappeared');
    // A failed attempt after success (the payer retried and paid) or a second failure changes nothing.
    if (payment.state === 'failed') return { outcome: 'duplicate', paymentId };
    if (payment.state !== 'initiated') return { outcome: 'ignored', paymentId };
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
      after: { state: 'failed' },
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
    return { outcome: 'failed', paymentId };
  }

  /** NFR-13 after the commit: the success and failure counts (the failure rate) and the review alert (OQ-107). */
  private afterApply(
    scope: { readonly tenantId: string; readonly propertyId: string },
    credentialId: string,
    applied: Applied,
    eventRowId: string | null,
  ): void {
    const attrs = { ...scope, credentialId };
    if (applied.outcome === 'applied') this.monitor.count(PAYMENT_SUCCEEDED_METRIC, attrs);
    if (applied.outcome === 'failed') this.monitor.count(PAYMENT_FAILED_METRIC, attrs);
    if (REVIEW.has(applied.outcome))
      this.monitor.alert(GATEWAY_EVENT_REVIEW_ALERT, {
        ...attrs,
        outcome: applied.outcome,
        ...(eventRowId ? { gatewayEventRowId: eventRowId } : {}),
        ...(applied.paymentId ? { paymentId: applied.paymentId } : {}),
      });
  }

  // ---------- Reads ----------

  private async viewOf(tx: ReceivablesTx, paymentId: string): Promise<OnlinePaymentDto | null> {
    const row = await tx.payments.get(paymentId);
    if (!row || row.channel !== 'online' || !row.gatewayCredentialId) return null;
    const [credential, allocations, receipts] = await Promise.all([
      tx.gatewayCredentials.get(row.gatewayCredentialId),
      tx.payments.allocationsOf([row.id]),
      tx.receipts.ofPayments([row.id]),
    ]);
    return onlineView(row, credential?.keyId ?? '', {
      allocations: allocations.get(row.id) ?? [],
      receipt: receipts.get(row.id) ?? null,
    });
  }

  private ctxOf(e: Entered, propertyId: string, actor: Actor, meta: RequestMeta): PostingContext {
    return {
      tenantId: e.tenantId,
      propertyId,
      timezone: e.timezone,
      actor,
      meta,
      ids: this.d.ids,
      clock: this.d.clock,
    };
  }
}
