import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  CONVENIENCE_FEE_METHODS,
  DEFAULT_CONVENIENCE_FEES,
  DEFAULT_PAYMENT_SETTINGS,
  isConvenienceFeeMethod,
  orderAmount,
  orderWithConvenienceFee,
  payerBearsAnyFee,
  type ConvenienceFeeBearer,
  type ConvenienceFeeMethod,
  type ConvenienceFees,
  type OrderInvoice,
  type OrderWithConvenienceFee,
  reserveCreditFor,
} from '@propsquare/domain-receivables';
import { domainError, err, isUuid, ok, type Actor, type DomainError } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, type Entered } from './access';
import { canViewAccount, type ConsumerFacts } from './consumer-access';
import type { ConsumerFactsPort } from './consumer-documents';
import { toMinor } from './dto';
import { GATEWAY_EVENT_RECEIVED, type GatewayEventReceivedPayload } from './events';
import {
  GATEWAY_EVENT_APPLY_FAILED_METRIC,
  GATEWAY_UNAVAILABLE_ALERT,
  OnlinePaymentEngine,
  WEBHOOK_UNKNOWN_CREDENTIAL_METRIC,
  WEBHOOK_VERIFICATION_FAILED_ALERT,
  WEBHOOK_VERIFICATION_FAILED_METRIC,
} from './online-engine';
import { releaseBooking } from './booking-reservations';
import { liveAllocationRows, reserveLots } from './payment-money';
import type { ReceiptRefDto, ReceiptTokenIssuer } from './payments';
import { enterPostingGate, type PostingContext } from './posting';
import type {
  AccountParty,
  GatewayCredentialRow,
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
} from './ports';

export {
  GATEWAY_EVENT_APPLY_FAILED_METRIC,
  GATEWAY_EVENT_REVIEW_ALERT,
  GATEWAY_EVENT_UNPROCESSED_ALERT,
  GATEWAY_UNAVAILABLE_ALERT,
  GATEWAY_WEBHOOK_CONSUMER,
  ONLINE_ORDER_FAILED_METRIC,
  PAYMENT_FAILED_METRIC,
  PAYMENT_SUCCEEDED_METRIC,
  UNPROCESSED_EVENT_ALERT_MINUTES,
  WEBHOOK_UNKNOWN_CREDENTIAL_METRIC,
  WEBHOOK_VERIFICATION_FAILED_ALERT,
  WEBHOOK_VERIFICATION_FAILED_METRIC,
} from './online-engine';

/**
 * I5 slice 4 (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-PAY-09, BR-ACC-01, BR-ACC-02, OQ-08, OQ-101, OQ-102, OQ-107,
 * OQ-111, OQ-115; ADR-0006, ADR-0007, ADR-0011, ADR-0015, ADR-0016): online payments through hosted checkout.
 *
 * An order is created through the gateway with the live credential of the collecting entity in force and stored `initiated`.
 * Success comes only from gateway truth: a signature-verified webhook, a server-to-server fetch of the payment, or the sweep's
 * fetch of the order (PAY-03, OQ-141); all reach one idempotent application on the gateway payment id (BR-PAY-02), which posts in
 * one transaction in the ADR-0015 lock order. What no longer fits the order's invoices then becomes advance and the billing
 * contact and the staff opener are notified (BR-PAY-03, OQ-145). No gateway call happens inside
 * a transaction (ADR-0007). The fix pass (OQ-141 to OQ-147, ADR-0016 as reworked) moved the one application of gateway truth
 * into the engine (online-engine.ts), shared with the worker's backstop and the sweep.
 */

/** API-02 / NFR-07: per-user order and verification limits; per-credential limit of correctly signed webhooks (OQ-143). */
export const ONLINE_ORDERS_PER_HOUR = 60;
export const ONLINE_VERIFICATIONS_PER_HOUR = 120;
export const WEBHOOKS_PER_MINUTE = 600;
/** OQ-143 / NFR-07: unknown tenants or credentials and bad signatures, per source address. */
export const WEBHOOK_SOURCE_FAILURES_PER_MINUTE = 60;

/** The stable codes of the online routes (documented per operation in the contract). */
export const OnlinePaymentErrorCodes = {
  /** PAY-08: the collecting entity in force has no live gateway credential. */
  GATEWAY_NOT_CONFIGURED: 'GATEWAY_NOT_CONFIGURED',
  /** The gateway could not be reached, timed out or refused the call; nothing was stored. Retry later. */
  GATEWAY_UNAVAILABLE: 'GATEWAY_UNAVAILABLE',
  /** PAY-03 / NFR-13: the webhook signature does not verify with the credential's webhook secret. */
  WEBHOOK_SIGNATURE_INVALID: 'WEBHOOK_SIGNATURE_INVALID',
} as const;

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

/** OQ-239: a booking order never asks more than a booking quote can state (10-digit paise). */
export const MAX_BOOKING_ORDER_MINOR = 9_999_999_999n;

/**
 * I6 slice 3 (BKG-04, PAY-01, OQ-147, OQ-235): Bookings' request for the order of a held paid booking. Plain values; bigint paise.
 * The party is the booking's account holder (its unit, or its member in a property without units, OQ-20); the collecting
 * entity and the amount are the booking's charge snapshot.
 */
export interface BookingOrderRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  /** The property's timezone (the payment date and the entity in force are its local day, BR-MNY-06). */
  readonly timezone: string;
  readonly bookingId: string;
  readonly party: AccountParty;
  readonly amountMinor: bigint;
  readonly collectingEntityId: string;
  /**
   * Fix F4 (owner ruling R15): who opens the order, taken from the request. Only `consumer` in slice 3 (the booker); staff
   * booking orders arrive with slice 6. Receivables checks on its own that the consumer may view the party's account now.
   */
  readonly openedBy: PaymentRow['openedBy'];
  /** Fix F6 (PAY-09, R17): the online method chosen; needed only while a fee applies (ignored with the flag off). */
  readonly method: string | null;
  /** Fix F6 (R17): the fee the booking quote showed for that method; a different fee now is 409 CONVENIENCE_FEE_CHANGED. */
  readonly expectedConvenienceFeeMinor: bigint | null;
  /**
   * I6 slice 4 (AMN-04, OQ-229): the booking's charge snapshot; Receivables keeps it with the order so the booking invoice posts
   * from it at confirmation (never repriced). Optional for callers before slice 4.
   */
  readonly charge?: BookingChargeSnapshotInput;
  readonly actor: Actor;
  readonly meta: RequestMeta;
}

/** I6 slice 4 (OQ-229): the charge snapshot of a booking as Bookings stored it at hold time. Plain values; bigint paise. */
export interface BookingChargeSnapshotInput {
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly lineDescription: string | null;
  readonly roundOffEnabled: boolean;
  readonly collectingEntityId: string;
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
}

/** I6 slice 4 (OQ-213, OQ-236): Bookings' request to pay a held booking from the account's usable credit. */
export interface BookingCreditRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly timezone: string;
  readonly bookingId: string;
  readonly party: AccountParty;
  readonly amountMinor: bigint;
  readonly charge: BookingChargeSnapshotInput;
  readonly actor: Actor;
  readonly meta: RequestMeta;
}

/** I6 slice 4 (OQ-213): the credit reserved for a booking (the decision's id, the account and the amount). */
export interface BookingCreditReservation {
  readonly reservationId: string;
  readonly accountId: string;
  readonly reservedMinor: bigint;
}

/** OQ-247: the counter of concurrent first orders of one booking that met the one-live-order index and were replayed. */
export const BOOKING_ORDER_RACE_METRIC = 'receivables_booking_order_race';

/** Fix F6 (PAY-09, OQ-246, R17): the convenience fee per online method on a booking total (null when none applies). */
export interface BookingFeeQuoteDto {
  readonly methodRequired: boolean;
  readonly methods: readonly {
    readonly method: ConvenienceFeeMethod;
    readonly bearer: ConvenienceFeeBearer;
    readonly convenienceFeeMinor: bigint;
    readonly orderAmountMinor: bigint;
  }[];
}

/** I6 slice 4 (OQ-229): the snapshot row Receivables keeps for a booking's invoice. */
export const chargeRowOf = (bookingId: string, accountId: string, c: BookingChargeSnapshotInput) => ({
  bookingId,
  accountId,
  collectingEntityId: c.collectingEntityId,
  chargeHeadId: c.chargeHeadId,
  taxRateBp: c.taxRateBp,
  hsnSac: c.hsnSac,
  lineDescription: c.lineDescription,
  roundOffEnabled: c.roundOffEnabled,
  feeMinor: c.feeMinor,
  taxMinor: c.taxMinor,
  depositMinor: c.depositMinor,
  roundOffMinor: c.roundOffMinor,
  totalMinor: c.totalMinor,
});

/** OQ-247: the refusal of the one-live-order index (the infrastructure maps it to CONFLICT naming the constraint). */
const isLiveOrderRace = (e: DomainError): boolean =>
  e.code === AppErrorCodes.CONFLICT &&
  (e.details ?? []).some((d) => (d as { constraint?: unknown }).constraint === 'payment_one_live_booking_order');

/** The parts of a booking order's request hash, in order: the booking, its party, amount and entity, then the method. */
const BOOKING_ORDER_FIXED_PARTS = 5;

/**
 * Idempotent per booking (I6 plan, BookingCheckout): the order is kept under a key derived from the booking id, with a hash of
 * what was asked (booking, party, amount, entity and, while a fee applies, the method), so a second request for the same
 * booking answers the kept payment.
 */
function bookingOrderKey(input: BookingOrderRequest, method: ConvenienceFeeMethod | null): IdempotencyKeyInput {
  return {
    key: `booking-order:${input.bookingId}`,
    requestHash: [
      'booking-order',
      input.bookingId,
      `${input.party.kind}:${input.party.id}`,
      input.amountMinor.toString(),
      input.collectingEntityId,
      method ?? '-',
    ].join('|'),
  };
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
  /**
   * I5 slice 9 fix (PAY-09, OQ-08, owner ruling R4): present only when the payer bore a convenience fee: the fee as its own line,
   * the order amount at the gateway (the amount plus the fee) and (C1) the checkout restriction to the method the fee was
   * computed for (a method, never an amount). Absent otherwise, so every answer without a fee is as before.
   */
  readonly convenienceFee?: { readonly method: ConvenienceFeeMethod | null; readonly amountMinor: number };
  readonly orderAmountMinor?: number;
  readonly checkoutRestriction?: { readonly method: ConvenienceFeeMethod };
}

export interface CreateOnlineOrderInput {
  readonly invoiceIds: readonly string[];
  /** Null pays the open total (BR-PAY-01); a part only when partial payment is on (PAY-02). */
  readonly amountMinor: bigint | null;
  /**
   * I5 slice 9 (PAY-09): the online method the payer chose; it decides the convenience fee. Needed only while
   * `pay.convenience_fee` is on and some method passes its fee to the payer; ignored with the flag off.
   */
  readonly method?: ConvenienceFeeMethod | null;
}

/** I5 slice 9 (PAY-09, API-04): what each method would add for the payer, computed on the server, before any order. */
export interface ConvenienceFeeQuoteDto {
  readonly invoiceId: string;
  readonly amountMinor: number;
  readonly currency: 'INR';
  /** True when some method passes a fee to the payer, so an order must name its method. */
  readonly methodRequired: boolean;
  readonly methods: readonly {
    readonly method: ConvenienceFeeMethod;
    readonly bearer: ConvenienceFeeBearer;
    readonly convenienceFeeMinor: number;
    readonly orderAmountMinor: number;
  }[];
}

export interface VerifyOnlinePaymentInput {
  /** The gateway payment id hosted checkout returned; it is fetched from the gateway, never trusted (PAY-03). */
  readonly gatewayPaymentId: unknown;
  /** Razorpay's checkout signature, checked when given; the fetched payment decides either way. */
  readonly signature?: unknown;
}

/** The path and headers of one webhook delivery that the use case reads (OQ-143: the path names the tenant). */
export interface WebhookDelivery {
  readonly tenantId: string;
  readonly credentialId: string;
  readonly rawBody: Uint8Array;
  readonly signature: string | null;
  readonly eventId: string | null;
}

export interface WebhookAnswer {
  readonly status: 200;
  readonly outcome: GatewayEventOutcome | 'stored';
}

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
    ...feeFieldsOf(row),
  };
}

/** R4 / C1: the optional fee fields of an online payment with a payer-borne fee; none otherwise. */
function feeFieldsOf(
  row: PaymentRow,
): Pick<OnlinePaymentDto, 'convenienceFee' | 'orderAmountMinor' | 'checkoutRestriction'> {
  const fee = row.convenienceFeeMinor ?? 0n;
  if (fee <= 0n) return {};
  const method = row.convenienceFeeMethod ?? null;
  return {
    convenienceFee: { method, amountMinor: toMinor(fee) },
    orderAmountMinor: toMinor(row.amountMinor + fee),
    ...(method ? { checkoutRestriction: { method } } : {}),
  };
}

const invalidMethod = () => err(invalid('method', `must be one of ${CONVENIENCE_FEE_METHODS.join(', ')}`));

/** A synthetic event id for a signed delivery that carries none (fix m3): `sha256-` and the first 57 hex of the payload hash. */
const syntheticEventId = (payloadHash: string): string => `sha256-${payloadHash.slice(0, 57)}`;
const EVENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class OnlinePaymentService {
  private readonly engine: OnlinePaymentEngine;

  constructor(
    private readonly d: ReceivablesDeps,
    tokens: ReceiptTokenIssuer,
    private readonly facts: ConsumerFactsPort,
    private readonly gateway: PaymentGateway,
    private readonly monitor: GatewayMonitor,
  ) {
    this.engine = new OnlinePaymentEngine(d, tokens, gateway, monitor);
  }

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
    input: { readonly amountMinor: bigint | null; readonly method?: ConvenienceFeeMethod | null },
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
      { invoiceIds: [invoiceId], amountMinor: input.amountMinor, method: input.method ?? null },
      idem,
      meta,
      facts,
    );
  }

  /**
   * I5 slice 9 (PAY-09, OQ-08, API-04): the convenience fee each online method adds to paying one of the consumer's own invoices,
   * computed on the server, before any order (the pay screen shows it). Behind `pay.convenience_fee` (404 FEATURE_DISABLED when
   * off: the pay screen then shows no fee, as before). The amount follows the order rules (BR-PAY-01, PAY-02). Another consumer's
   * invoice is an audited 404. Nothing is written.
   */
  async quoteMyInvoice(
    actor: Actor,
    propertyId: string,
    invoiceId: string,
    input: { readonly amountMinor: bigint | null; readonly method?: ConvenienceFeeMethod | null },
    meta: RequestMeta,
  ): R<ConvenienceFeeQuoteDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:create', meta, { type: 'invoice', id: invoiceId }, 'own');
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'pay.convenience_fee')))
      return err(
        appError(AppErrorCodes.FEATURE_DISABLED, 'This setting is not enabled', [{ field: 'convenienceFee' }]),
      );
    if (input.method != null && !isConvenienceFeeMethod(input.method)) return invalidMethod();
    if (!isUuid(invoiceId)) return err(invalid('invoiceId', 'must be an invoice id'));
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'payment:create', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const invoice = await tx.invoices.get(invoiceId);
          if (!invoice) return deny({ type: 'invoice', id: invoiceId });
          const account = await tx.accounts.get(invoice.accountId);
          if (!account || !canViewAccount(account, facts)) return deny({ type: 'invoice', id: invoiceId });
          const held = await tx.payments.provisionalOutstanding([invoice.id]);
          const settings = (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS;
          const amount = orderAmount({
            invoices: [
              {
                invoiceId: invoice.id,
                accountId: invoice.accountId,
                state: invoice.status,
                totalMinor: invoice.totalMinor,
                paidMinor: invoice.amountPaidMinor,
                heldMinor: held.get(invoice.id) ?? 0n,
              },
            ],
            requestedMinor: input.amountMinor,
            partialPaymentsEnabled: settings.partialPaymentsEnabled,
            partialMinimumMinor: settings.partialMinimumMinor,
          });
          if (!amount.ok) return amount;
          const fees = (await tx.paymentSettings.convenienceFees())?.fees ?? DEFAULT_CONVENIENCE_FEES;
          const methods: ConvenienceFeeQuoteDto['methods'][number][] = [];
          for (const method of CONVENIENCE_FEE_METHODS) {
            if (input.method != null && input.method !== method) continue;
            const quoted = orderWithConvenienceFee(amount.value.amountMinor, fees, method);
            if (!quoted.ok) return quoted;
            methods.push({
              method,
              bearer: fees[method].bearer,
              convenienceFeeMinor: toMinor(quoted.value.convenienceFeeMinor),
              orderAmountMinor: toMinor(quoted.value.orderAmountMinor),
            });
          }
          return ok({
            invoiceId: invoice.id,
            amountMinor: toMinor(amount.value.amountMinor),
            currency: 'INR' as const,
            methodRequired: payerBearsAnyFee(fees),
            methods,
          });
        }),
      ),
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
    // I5 slice 9 (PAY-09): a method, when named, is one of the online methods (checked before anything else is read).
    if (input.method != null && !isConvenienceFeeMethod(input.method)) return invalidMethod();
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
    // I5 slice 9 (PAY-09, Q-12): the fee rules apply only while the flag is on (read before any transaction opens); off, the
    // order is exactly as before.
    const feesOn = await this.d.flags.isEnabled(e.tenantId, 'pay.convenience_fee');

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
          // OQ-08: the order amount is the chosen amount plus any payer-borne fee, recorded as its own line.
          const fees: ConvenienceFees | null = feesOn
            ? ((await tx.paymentSettings.convenienceFees())?.fees ?? DEFAULT_CONVENIENCE_FEES)
            : null;
          const withFee: OrderWithConvenienceFee | null = fees
            ? must(orderWithConvenienceFee(amount.value.amountMinor, fees, input.method ?? null))
            : null;
          const gate = await enterPostingGate(tx, ctx);
          const credential = await tx.gatewayCredentials.liveFor(gate.entity.id);
          if (!credential)
            return err(
              domainError(
                OnlinePaymentErrorCodes.GATEWAY_NOT_CONFIGURED,
                'The collecting entity has no payment gateway credential (PAY-08)',
              ),
            );
          return ok({ amount: amount.value, entityId: gate.entity.id, credential, today: gate.today, withFee });
        }),
      ),
    );
    if (!planned.ok) return planned;
    const { amount, entityId, credential, today, withFee } = planned.value;
    const feeMinor = withFee?.convenienceFeeMinor ?? 0n;
    const orderMinor = amount.amountMinor + feeMinor;

    // 2. The gateway order, outside any transaction; our payment id is its receipt (ids only in the notes).
    const paymentId = this.d.ids.next();
    const opened = await this.gatewayOrder(e.tenantId, propertyId, credential, paymentId, orderMinor, {
      // C1: only when the payer bears a fee for the method (so every other order is asked exactly as before).
      ...(feeMinor > 0n && withFee?.method ? { method: withFee.method } : {}),
    });
    if (!opened.ok) return opened;
    const order = opened.value;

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
              // OQ-147 / OQ-145: an I5 order pays invoices; who opened it decides who hears of a paid-meanwhile advance.
              purpose: 'invoices',
              bookingReference: null,
              openedBy: facts ? 'consumer' : 'staff',
              captureReview: null,
              // I5 slice 9 (PAY-09): zero and no method unless the flag is on and the payer bears a fee.
              convenienceFeeMinor: feeMinor,
              convenienceFeeMethod: feeMinor > 0n ? (withFee?.method ?? null) : null,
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
                ...(feeMinor > 0n
                  ? { convenienceFeeMinor: feeMinor.toString(), convenienceFeeMethod: withFee?.method ?? null }
                  : {}),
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

  /**
   * PAY-01 / BR-PAY-01: the gateway order of one payment, outside any transaction (ADR-0007); our payment id is its receipt and
   * the notes carry ids only. An unreachable gateway, or an answer that is not the order asked for, alerts and is
   * GATEWAY_UNAVAILABLE with nothing stored. Shared by the invoice orders (I5) and the booking orders (I6 slice 3).
   */
  private async gatewayOrder(
    tenantId: string,
    propertyId: string,
    credential: GatewayCredentialRow,
    paymentId: string,
    orderMinor: bigint,
    extra: { readonly method?: ConvenienceFeeMethod },
  ): R<{ readonly orderId: string; readonly amountMinor: bigint }> {
    let order;
    try {
      order = await this.gateway.createOrder(credential, {
        amountMinor: orderMinor,
        currency: 'INR',
        receipt: paymentId,
        ...extra,
        notes: { paymentId, propertyId },
      });
    } catch {
      this.monitor.alert(GATEWAY_UNAVAILABLE_ALERT, { tenantId, propertyId, call: 'create_order' });
      return err(unavailable());
    }
    if (order.amountMinor !== orderMinor || order.currency !== 'INR' || !GATEWAY_ID.test(order.orderId)) {
      this.monitor.alert(GATEWAY_UNAVAILABLE_ALERT, { tenantId, propertyId, call: 'create_order_mismatch' });
      return err(unavailable());
    }
    return ok({ orderId: order.orderId, amountMinor: order.amountMinor });
  }

  // ---------- Booking orders (I6 slice 3: BKG-04, PAY-01, OQ-147, OQ-218, OQ-235) ----------

  /**
   * ADR-0006 step 2 (I6 slice 3): the online order of a held paid booking, for Bookings' published command `BookingCheckout`.
   * The I5 order with `purpose = booking`, the booking as its reference, no invoices, the snapshot total (no convenience fee)
   * and the order validity unchanged (OQ-141, OQ-218). Bookings decided who may pay (the consumer of the booking) and that the
   * hold is live; Receivables decides the money: billing enabled (R12), the shared per-user order limit (NFR-07), the entity
   * in force must still be the snapshot's (OQ-235, owner ruling R10: else 409 COLLECTING_ENTITY_CHANGED and the client
   * re-quotes), its live credential (PAY-08), and the booking's account (created at its first use, OQ-64). Idempotent per
   * booking: the order is kept under a key derived from the booking, so asking again answers the same payment without a
   * second gateway order.
   */
  async openBookingOrder(input: BookingOrderRequest): R<OnlinePaymentDto> {
    const { tenantId, propertyId, actor, meta } = input;
    if (!isUuid(input.bookingId)) return err(invalid('bookingId', 'must be a booking id'));
    if ((input.party.kind !== 'unit' && input.party.kind !== 'member') || !isUuid(input.party.id))
      return err(invalid('party', 'must name a unit or a member by id'));
    if (!isUuid(input.collectingEntityId)) return err(invalid('collectingEntityId', 'must be a collecting entity id'));
    if (input.amountMinor < 1n || input.amountMinor > MAX_BOOKING_ORDER_MINOR)
      return err(invalid('amountMinor', `must be 1 to ${MAX_BOOKING_ORDER_MINOR} paise`));
    // Fix F4 (R15): the booker opens it; staff booking orders arrive with slice 6.
    if (input.openedBy !== 'consumer') return err(invalid('openedBy', 'only the consumer of the booking opens it'));
    // I5 slice 9 (PAY-09): a method, when named, is one of the online methods (checked before anything else is read).
    if (input.method != null && !isConvenienceFeeMethod(input.method)) return invalidMethod();
    const expectedFee = input.expectedConvenienceFeeMinor;
    if (expectedFee !== null && (typeof expectedFee !== 'bigint' || expectedFee < 0n))
      return err(invalid('convenienceFee', 'must be a whole number of paise'));
    if (!(await this.d.modules.isEnabled(tenantId, propertyId, 'billing')))
      return err(
        domainError('MODULE_DISABLED', 'The billing module is not enabled for this property', [{ module: 'billing' }]),
      );
    // Fix F4 (owner ruling R15, BR-ACC-02): Receivables authorises on its own: the party must be an account the consumer may
    // view now (their member account, or a unit they occupy today). A booking made for a slot after a future move-in is
    // refused today.
    const facts = await this.facts.consumerFacts({
      tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    const party = {
      id: input.party.id,
      unitId: input.party.kind === 'unit' ? input.party.id : null,
      memberId: input.party.kind === 'member' ? input.party.id : null,
    };
    if (!canViewAccount(party, facts))
      return err(
        domainError(
          AppErrorCodes.BOOKING_ACCOUNT_NOT_VISIBLE,
          'The account this booking is paid into is not one you can pay now',
          [{ reason: 'account_not_visible' }],
        ),
      );
    // I5 slice 9 (PAY-09, Q-12): the fee rules apply only while the flag is on (read before any transaction opens).
    const feesOn = await this.d.flags.isEnabled(tenantId, 'pay.convenience_fee');
    const method = feesOn ? ((input.method ?? null) as ConvenienceFeeMethod | null) : null;
    const scope = { tenantId, propertyId, userId: actor.userId };
    const idem = bookingOrderKey(input, method);
    // Idempotent per booking: an order already kept for this booking is answered as it is now.
    // OQ-247 (actor-independent key): a booking's order is kept under the booking id as its idempotency actor, whoever opens it.
    const stored = await this.d.uow.storedIdempotency(scope, input.bookingId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash) {
        const kept = stored.requestHash.split('|');
        const asked = idem.requestHash.split('|');
        // R17: the order of this booking is open for another method; it stays as it is until the hold lapses.
        if (kept.slice(0, BOOKING_ORDER_FIXED_PARTS).join('|') === asked.slice(0, BOOKING_ORDER_FIXED_PARTS).join('|'))
          return err(
            domainError(AppErrorCodes.INVALID_STATE, 'The payment of this booking is already open for another method', [
              {
                reason: 'order_method_differs',
                method: kept[BOOKING_ORDER_FIXED_PARTS] === '-' ? null : kept[BOOKING_ORDER_FIXED_PARTS],
              },
            ]),
          );
        // Fix F1 (architect m8): the booking, party, amount and entity of a booking are fixed at hold, so another request
        // under its key is an internal invariant broken: fail before any gateway call (ids only; 500 on the API).
        throw new Error(`the booking order key of booking ${input.bookingId} holds another request`);
      }
      const { paymentId } = stored.response as { paymentId: string };
      const body = await this.d.uow.run(scope, (tx) => this.viewOf(tx, paymentId));
      if (!body) throw new Error('the stored booking payment was not found');
      return ok(body);
    }
    const hit = await this.d.numberLookups.hit(
      `online-order:${tenantId}:${actor.userId}`,
      ONLINE_ORDERS_PER_HOUR,
      3600,
    );
    if (!hit.allowed) return limited('1h', ONLINE_ORDERS_PER_HOUR);
    const ctx = { timezone: input.timezone, clock: this.d.clock };
    const entityChanged = () =>
      domainError(
        AppErrorCodes.COLLECTING_ENTITY_CHANGED,
        'The collecting entity changed since the quote; quote again',
        [{ reason: 'entity_changed' }],
      );

    // 1. Read and decide: the entity in force now must be the snapshot's, with a live credential; the fee of the method.
    const planned = await abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const gate = await enterPostingGate(tx, ctx);
        if (gate.entity.id !== input.collectingEntityId) return err(entityChanged());
        const credential = await tx.gatewayCredentials.liveFor(gate.entity.id);
        if (!credential)
          return err(
            domainError(
              OnlinePaymentErrorCodes.GATEWAY_NOT_CONFIGURED,
              'The collecting entity has no payment gateway credential (PAY-08)',
            ),
          );
        const fee = feesOn ? await this.bookingFee(tx, input.amountMinor, method, expectedFee) : ok(null);
        if (!fee.ok) return fee;
        return ok({ credential, today: gate.today, withFee: fee.value });
      }),
    );
    if (!planned.ok) return planned;
    const { credential, today, withFee } = planned.value;
    const feeMinor = withFee?.convenienceFeeMinor ?? 0n;

    // 2. The gateway order, outside any transaction: the booking total plus any payer-borne fee (OQ-08).
    const paymentId = this.d.ids.next();
    const opened = await this.gatewayOrder(tenantId, propertyId, credential, paymentId, input.amountMinor + feeMinor, {
      // C1: only when the payer bears a fee for the method (so every other order is asked exactly as before).
      ...(feeMinor > 0n && withFee?.method ? { method: withFee.method } : {}),
    });
    if (!opened.ok) return opened;

    // 3. The payment `initiated`, kept under the booking's key, under the gate and the booking's account (ADR-0015).
    const kept = await abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        const written = await idempotentWrite(
          tx.idempotency,
          { ...idem, tenantId, actorId: input.bookingId, now: this.d.clock.now() },
          async () => {
            const gate = await enterPostingGate(tx, ctx);
            if (gate.entity.id !== input.collectingEntityId) abort(entityChanged());
            const [account] = await tx.accounts.lockParties([{ kind: input.party.kind, id: input.party.id }]);
            if (!account) abort(domainError('NOT_FOUND', 'Not found'));
            const row: PaymentRow = {
              id: paymentId,
              tenantId,
              propertyId,
              accountId: account.id,
              collectingEntityId: input.collectingEntityId,
              channel: 'online',
              mode: 'online',
              state: 'initiated',
              amountMinor: input.amountMinor,
              paymentDate: today,
              reference: null,
              bankName: null,
              instrumentUploadKey: null,
              recordedBy: actor.userId,
              cashLimitMinor: null,
              backdateLimitDays: null,
              manualAllocation: null,
              gatewayCredentialId: credential.id,
              gatewayOrderId: opened.value.orderId,
              gatewayPaymentId: null,
              // OQ-147: a booking order pays no invoice; the booking invoice is posted at confirmation (slice 4).
              orderInvoiceIds: null,
              purpose: 'booking',
              bookingReference: input.bookingId,
              // Fix F4 (R15): from the request.
              openedBy: input.openedBy,
              captureReview: null,
              // Fix F6 (PAY-09, OQ-08): the payer-borne fee as its own line; never allocated, never advance.
              convenienceFeeMinor: feeMinor,
              convenienceFeeMethod: feeMinor > 0n ? (withFee?.method ?? null) : null,
              postedAt: null,
              createdAt: this.d.clock.now(),
              version: 1,
            };
            await tx.payments.insert(row);
            // I6 slice 4 (OQ-229): the booking's charge snapshot, kept once per booking for its invoice at confirmation.
            if (input.charge && tx.bookingCharges)
              await tx.bookingCharges.insertIfAbsent(chargeRowOf(input.bookingId, account.id, input.charge));
            await tx.audit.record({
              action: 'receivables.payment.order_created',
              entityType: 'payment',
              entityId: row.id,
              tenantId,
              propertyId,
              ...auditBy(actor, meta),
              after: {
                accountId: row.accountId,
                amountMinor: row.amountMinor.toString(),
                invoices: [],
                credentialId: credential.id,
                consumer: input.openedBy === 'consumer',
                purpose: 'booking',
                bookingId: input.bookingId,
                ...(feeMinor > 0n
                  ? { convenienceFeeMinor: feeMinor.toString(), convenienceFeeMethod: withFee?.method ?? null }
                  : {}),
              },
            });
            return { status: 201, body: { paymentId: row.id } };
          },
        );
        const id = (written.body as { paymentId: string }).paymentId;
        const body = await this.viewOf(tx, id);
        if (!body) throw new Error('the booking payment response was not built');
        return ok(body);
      }),
    );
    if (kept.ok || !isLiveOrderRace(kept.error)) return kept;
    // OQ-247: another first order of this booking committed meanwhile (the one-live-order index refused this one): answer the
    // kept payment, as a replay does; the extra gateway order is never used and expires at the gateway.
    this.monitor.count(BOOKING_ORDER_RACE_METRIC, { tenantId, propertyId, bookingId: input.bookingId });
    const live = this.d.uow.run(scope, async (tx) => {
      const found = tx.payments.liveBookingOrder ? await tx.payments.liveBookingOrder(input.bookingId) : null;
      return found ? this.viewOf(tx, found.id) : null;
    });
    const body = await live;
    if (!body) return kept;
    return ok(body);
  }

  /**
   * I6 slice 4 (OQ-213, OQ-236, R11, R12; ADR-0005, ADR-0015): pay a held booking from the account's usable credit. Refused before
   * any transaction when malformed, with billing disabled (403 MODULE_DISABLED) or when the consumer may not see the account now
   * (422 BOOKING_ACCOUNT_NOT_VISIBLE). Then one transaction: the posting gate FOR SHARE and the entity in force (409
   * COLLECTING_ENTITY_CHANGED unless it is the snapshot's, R10), the account FOR UPDATE, its usable lots (reservations of every
   * booking subtracted), coverage of the whole total re-checked under the lock (422 INSUFFICIENT_CREDIT, no mixed payment), the
   * lots reserved oldest first for the booking with `booking-credit.reserved.v1`, and the snapshot kept for the invoice.
   * Idempotent per booking: a live credit reservation of the booking is answered as it is.
   */
  async reserveBookingCredit(input: BookingCreditRequest): R<BookingCreditReservation> {
    const { tenantId, propertyId, actor, meta } = input;
    if (!isUuid(input.bookingId)) return err(invalid('bookingId', 'must be a booking id'));
    if ((input.party.kind !== 'unit' && input.party.kind !== 'member') || !isUuid(input.party.id))
      return err(invalid('party', 'must name a unit or a member by id'));
    if (input.amountMinor < 1n || input.amountMinor > MAX_BOOKING_ORDER_MINOR)
      return err(invalid('amountMinor', `must be 1 to ${MAX_BOOKING_ORDER_MINOR} paise`));
    if (input.charge.totalMinor !== input.amountMinor || !isUuid(input.charge.collectingEntityId))
      return err(invalid('charge', 'must be the booking snapshot of this total'));
    if (!(await this.d.modules.isEnabled(tenantId, propertyId, 'billing')))
      return err(
        domainError('MODULE_DISABLED', 'The billing module is not enabled for this property', [{ module: 'billing' }]),
      );
    const facts = await this.facts.consumerFacts({
      tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    const party = {
      id: input.party.id,
      unitId: input.party.kind === 'unit' ? input.party.id : null,
      memberId: input.party.kind === 'member' ? input.party.id : null,
    };
    if (!canViewAccount(party, facts))
      return err(
        domainError(
          AppErrorCodes.BOOKING_ACCOUNT_NOT_VISIBLE,
          'The account this booking is paid into is not one you can pay now',
          [{ reason: 'account_not_visible' }],
        ),
      );
    const scope = { tenantId, propertyId, userId: actor.userId };
    const ctx = { timezone: input.timezone, clock: this.d.clock };
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
        // Fix F3 (OQ-262): the booking lock first, so a closed marker written meanwhile is seen (or waits for this one).
        if (tx.bookingCharges) await tx.bookingCharges.lockBooking(input.bookingId);
        const gate = await enterPostingGate(tx, ctx);
        if (gate.entity.id !== input.charge.collectingEntityId)
          return err(
            domainError(
              AppErrorCodes.COLLECTING_ENTITY_CHANGED,
              'The collecting entity changed since the quote; quote again',
              [{ reason: 'entity_changed' }],
            ),
          );
        const [account] = await tx.accounts.lockParties([{ kind: input.party.kind, id: input.party.id }]);
        if (!account) abort(domainError('NOT_FOUND', 'Not found'));
        // Fix F3 (OQ-262): a booking closed before confirmation (expired, cancelled, rejected) reserves nothing; a booking whose
        // charge was already invoiced is paid.
        if (tx.bookingCharges && (await tx.bookingCharges.isClosed(input.bookingId)))
          return err(
            domainError(AppErrorCodes.HOLD_EXPIRED, 'The hold on this slot has expired; quote again', [
              { reason: 'booking_closed' },
            ]),
          );
        const kept = tx.bookingCharges ? await tx.bookingCharges.get(input.bookingId) : null;
        if (kept?.settlement === 'invoiced')
          return err(
            domainError(AppErrorCodes.INVALID_STATE, 'This booking is already paid', [{ reason: 'already_paid' }]),
          );
        const live = tx.credit.liveReservationsOf ? await tx.credit.liveReservationsOf(input.bookingId) : [];
        const credit = live.filter((r) => r.paymentId === null);
        if (credit.length > 0)
          return ok({
            reservationId: credit[0]!.id,
            accountId: account.id,
            reservedMinor: credit.reduce((sum, r) => sum + r.amountMinor, 0n),
          });
        const lots = (await tx.credit.lotsOfMany([account.id])).get(account.id) ?? [];
        const uses = reserveCreditFor(lots, input.amountMinor);
        if (!uses.ok) return uses;
        const ctxOf: PostingContext = {
          tenantId,
          propertyId,
          timezone: input.timezone,
          actor,
          meta,
          ids: this.d.ids,
          clock: this.d.clock,
        };
        const reservationId = await reserveLots(
          tx,
          ctxOf,
          gate.today,
          account.id,
          input.bookingId,
          uses.value.map((u) => ({ lotId: u.lotId, amountMinor: u.amountMinor, paymentId: null })),
        );
        if (tx.bookingCharges)
          await tx.bookingCharges.insertIfAbsent(chargeRowOf(input.bookingId, account.id, input.charge));
        await tx.audit.record({
          action: 'receivables.booking_credit.reserved',
          entityType: 'account',
          entityId: account.id,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          after: { bookingId: input.bookingId, reservationId, amountMinor: input.amountMinor.toString() },
        });
        return ok({ reservationId, accountId: account.id, reservedMinor: input.amountMinor });
      }),
    );
  }

  /**
   * I6 slice 4 (OQ-213): Bookings could not confirm a booking it reserved credit for (the hold lapsed and its slot was taken):
   * the booking's account-credit reservations are released (the credit is ordinary again). Idempotent; a payment's lot is not
   * touched.
   */
  async releaseBookingCredit(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
    /** Fix F3 (OQ-262): the reservation this request made; released only while it is live (never another). */
    readonly reservationId: string;
  }): Promise<number> {
    if (!isUuid(input.bookingId) || !isUuid(input.reservationId)) return 0;
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    return this.d.uow.run(scope, async (tx) => {
      const live = tx.credit.liveReservationsOf ? await tx.credit.liveReservationsOf(input.bookingId) : [];
      if (!live.some((r) => r.id === input.reservationId && r.paymentId === null)) return 0;
      // One live account-credit reservation group per booking (reserveCredit answers a live one as it is): its rows go together.
      return releaseBooking(tx, input.bookingId, 'unplaced', (r) => r.paymentId === null, input.reservationId);
    });
  }

  /**
   * Fix F13 (owner ruling R14, OQ-253): Bookings' guard of the payment option switch: whether the booking has an online order
   * (any state) or a credit reservation (live or released). Read-only.
   */
  async bookingPaymentActivity(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
  }): Promise<{ readonly order: boolean; readonly reservation: boolean }> {
    if (!isUuid(input.bookingId)) return { order: false, reservation: false };
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    return this.d.uow.run(scope, async (tx) => ({
      order: tx.payments.anyBookingOrder ? await tx.payments.anyBookingOrder(input.bookingId) : false,
      reservation: tx.credit.anyReservationOf ? await tx.credit.anyReservationOf(input.bookingId) : false,
    }));
  }

  /**
   * Fix F6 (PAY-09, OQ-08, owner ruling R17): the convenience fee of a booking order with the I5 rules, unchanged: the method
   * is required while some method passes its fee to the payer, and then so is the fee the quote showed for it; a fee that
   * is not the fee now is 409 CONVENIENCE_FEE_CHANGED (the client re-quotes, as R10).
   */
  private async bookingFee(
    tx: ReceivablesTx,
    amountMinor: bigint,
    method: ConvenienceFeeMethod | null,
    expectedFee: bigint | null,
  ): R<OrderWithConvenienceFee> {
    const fees = (await tx.paymentSettings.convenienceFees())?.fees ?? DEFAULT_CONVENIENCE_FEES;
    // OQ-249 (fix F14): a client that quoted before a payer-borne fee applied sends no method or fee: 409, so it re-quotes.
    if (expectedFee === null && payerBearsAnyFee(fees))
      return err(
        domainError(
          AppErrorCodes.CONVENIENCE_FEE_CHANGED,
          'A convenience fee applies to this booking since the quote; quote again',
          [{ reason: 'fee_missing', method }],
        ),
      );
    const withFee = orderWithConvenienceFee(amountMinor, fees, method);
    if (!withFee.ok) return withFee;
    if (expectedFee !== null && expectedFee !== withFee.value.convenienceFeeMinor)
      return err(
        domainError(
          AppErrorCodes.CONVENIENCE_FEE_CHANGED,
          'The convenience fee of this method changed since the quote; quote again',
          [{ reason: 'fee_changed', method }],
        ),
      );
    return withFee;
  }

  /**
   * Fix F6 (PAY-09, OQ-246, owner ruling R17): what each online method adds to paying a booking total, before any order (the
   * booking quote shows it). Null while `pay.convenience_fee` is off (the launch default, OQ-187) or every method is absorbed:
   * the quote then shows nothing new. Nothing is written.
   */
  async bookingFeeQuote(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly amountMinor: bigint;
  }): Promise<BookingFeeQuoteDto | null> {
    if (!(await this.d.flags.isEnabled(input.tenantId, 'pay.convenience_fee'))) return null;
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const fees = await this.d.uow.run(
      scope,
      async (tx) => (await tx.paymentSettings.convenienceFees())?.fees ?? DEFAULT_CONVENIENCE_FEES,
    );
    if (!payerBearsAnyFee(fees)) return null;
    const methods: BookingFeeQuoteDto['methods'][number][] = [];
    for (const method of CONVENIENCE_FEE_METHODS) {
      const quoted = orderWithConvenienceFee(input.amountMinor, fees, method);
      if (!quoted.ok) return null;
      methods.push({
        method,
        bearer: fees[method].bearer,
        convenienceFeeMinor: quoted.value.convenienceFeeMinor,
        orderAmountMinor: quoted.value.orderAmountMinor,
      });
    }
    return { methodRequired: true, methods };
  }

  /** Fix F3 (OQ-218): the state of a booking order's payment now (an idempotent replay reads it live); null if none. */
  async bookingOrderState(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly paymentId: string;
    readonly userId: string;
  }): Promise<PaymentRow['state'] | null> {
    if (!isUuid(input.paymentId)) return null;
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: input.userId };
    const row = await this.d.uow.run(scope, (tx) => tx.payments.get(input.paymentId));
    return row && row.purpose === 'booking' ? row.state : null;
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
    // OQ-142: a capture goes through the same application and flagging as the webhook, whatever the payment's state; a failed
    // attempt never fails the order (OQ-141) and any other status waits.
    if (fetched.status === 'captured') {
      const scopeOf = { tenantId: e.tenantId, propertyId };
      const report = fetched;
      const applied = await abortable(async () =>
        ok(await this.engine.applyCapture(scopeOf, e.timezone, credential.id, report, actor, meta, 'verify')),
      );
      if (!applied.ok) return applied;
      this.engine.afterApply(scopeOf, credential.id, applied.value, null);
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

  // ---------- Webhook (PAY-03, BR-PAY-02, OQ-107, OQ-115, OQ-143, OQ-144, NFR-08, NFR-13) ----------

  /**
   * PAY-03 / BR-PAY-02 / OQ-143 / ADR-0016 (reworked): one webhook delivery at `/webhooks/payments/razorpay/{tenantId}/{credentialId}`.
   * The credential is one lookup under the named tenant's RLS (no cross-tenant read, whatever the tenant's status). An unknown
   * tenant or credential is 404 under a per-source limit. The signature is checked with that credential's webhook secret (a
   * replaced credential keeps verifying its own orders, OQ-115); a bad one writes nothing, is counted and alerted (fix m4) and is
   * 400 under the same per-source limit. Only a correctly signed delivery counts against the credential's limit. The event's
   * projection (OQ-144) and the outbox event `receivables.gateway-event.received.v1` are committed together and the answer is
   * 200 from then on: the inline application is a best-effort fast path, the worker's consumer the backstop.
   */
  async handleWebhook(delivery: WebhookDelivery, meta: RequestMeta): R<WebhookAnswer> {
    const { tenantId, credentialId } = delivery;
    const lookup = this.d.uow.gatewayCredentialInTenant;
    if (!lookup) throw new Error('the unit of work does not read gateway credentials by tenant');
    const found =
      isUuid(tenantId) && isUuid(credentialId) ? await lookup.call(this.d.uow, tenantId, credentialId) : null;
    if (!found) {
      if (isUuid(tenantId) && isUuid(credentialId))
        this.monitor.count(WEBHOOK_UNKNOWN_CREDENTIAL_METRIC, { tenantId, credentialId });
      return this.sourceFailure(meta, domainError('NOT_FOUND', 'Not found'));
    }
    const scope = { tenantId, propertyId: found.propertyId };
    const reading = await this.gateway.readWebhook(found.credential, delivery.rawBody, delivery.signature);
    if (!reading.valid) {
      // NFR-13: a forged or corrupted delivery changes nothing and writes no row; it is counted and alerted.
      const attrs = { ...scope, credentialId };
      this.monitor.count(WEBHOOK_VERIFICATION_FAILED_METRIC, attrs);
      this.monitor.alert(WEBHOOK_VERIFICATION_FAILED_ALERT, attrs);
      return this.sourceFailure(
        meta,
        domainError(OnlinePaymentErrorCodes.WEBHOOK_SIGNATURE_INVALID, 'The webhook signature does not verify'),
      );
    }
    const hit = await this.d.numberLookups.hit(`webhook:${credentialId}`, WEBHOOKS_PER_MINUTE, 60);
    if (!hit.allowed) return limited('1m', WEBHOOKS_PER_MINUTE);
    // Fix m5: the property timezone before any transaction of the application.
    const timezone = await this.engine.timezoneOf(scope);
    const eventId =
      delivery.eventId !== null && EVENT_ID.test(delivery.eventId)
        ? delivery.eventId
        : syntheticEventId(reading.payloadHash);

    // Transaction 1: the projection and its outbox event, committed before the answer (ADR-0006, OQ-143).
    const stored = await this.d.uow.run({ ...scope, userId: null }, async (tx) => {
      const recorded = await tx.gatewayEvents.record({
        id: this.d.ids.next(),
        credentialId,
        gatewayEventId: eventId,
        eventType: reading.event?.eventType ?? null,
        signatureValid: true,
        payloadHash: reading.payloadHash,
        payload: reading.event?.body ?? null,
        receivedAt: this.d.clock.now(),
      });
      if (recorded.inserted) {
        const payload: GatewayEventReceivedPayload = { gatewayEventRowId: recorded.row.id, credentialId };
        await tx.outbox.append({
          type: GATEWAY_EVENT_RECEIVED,
          tenantId,
          propertyId: scope.propertyId,
          aggregateId: recorded.row.id,
          payload,
        });
      }
      return recorded.row;
    });
    if (stored.processedAt !== null) return ok({ status: 200, outcome: 'duplicate' });

    // The fast path: applied now when it can be; any failure leaves the event to the worker's backstop.
    try {
      const applied = await this.engine.applyStored(scope, timezone, stored.id, meta);
      if (applied.processed) this.engine.afterApply(scope, credentialId, applied, stored.id);
      return ok({ status: 200, outcome: applied.outcome });
    } catch {
      this.monitor.count(GATEWAY_EVENT_APPLY_FAILED_METRIC, { ...scope, credentialId, call: 'inline' });
      return ok({ status: 200, outcome: 'stored' });
    }
  }

  /** OQ-143 / NFR-07: an unknown or forged delivery counts against its source address; over the limit it is RATE_LIMITED. */
  private async sourceFailure(meta: RequestMeta, error: DomainError): R<WebhookAnswer> {
    const hit = await this.d.numberLookups.hit(
      `webhook-source:${meta.ip ?? 'unknown'}`,
      WEBHOOK_SOURCE_FAILURES_PER_MINUTE,
      60,
    );
    if (!hit.allowed) return limited('1m', WEBHOOK_SOURCE_FAILURES_PER_MINUTE);
    return err(error);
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
