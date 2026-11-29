import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type {
  GatewayCredentialRow,
  GatewayEventProjection,
  GatewayOrder,
  GatewayPayment,
  GatewaySecretVault,
  GatewayWebhookEvent,
  GatewayWebhookReading,
  PaymentGateway,
} from '@propsquare/application-receivables';

/**
 * I5 slice 4 (PAY-01 to PAY-03, PAY-08, BR-PAY-09, OQ-101): Razorpay through Node's built-in `fetch` only (no SDK). The
 * credential's secrets are opened from their envelope inside each call and never returned, logged or kept. Every request has a
 * timeout; a timeout, a network error or a refusal throws without the response body (it may carry the key id). Razorpay's two
 * signatures: a webhook is HMAC-SHA256 (hex) of the raw body under the webhook secret, in `X-Razorpay-Signature`; the checkout
 * result is HMAC-SHA256 (hex) of `order_id|payment_id` under the key secret.
 */

/** Razorpay's webhook signature of a raw body. */
export function razorpayWebhookSignature(rawBody: Uint8Array, webhookSecret: string): string {
  return createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
}

/** Razorpay's checkout signature of an order and a payment. */
export function razorpayCheckoutSignature(orderId: string, paymentId: string, keySecret: string): string {
  return createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** A constant-time comparison of two hex signatures (a malformed or missing one never matches). */
export function signatureMatches(expected: string, given: string | null): boolean {
  if (given === null || !/^[0-9a-f]{64}$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given, 'hex'));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 100 ? v : null);
const paise = (v: unknown): bigint | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** A short code-like text (method, error code, error reason): letters, digits and `_ . -`, never free text. */
const code = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : null);

/**
 * OQ-146: our own order reference from Razorpay `notes` (the payment id and property we wrote at order creation). Only those two
 * keys are read and only as UUIDs; nothing else of the notes is ever kept. Null when neither is there.
 */
export function readOrderRef(
  notes: unknown,
): { readonly paymentId: string | null; readonly propertyId: string | null } | null {
  if (!isRecord(notes)) return null;
  const paymentId = uuid(notes.paymentId);
  const propertyId = uuid(notes.propertyId);
  return paymentId || propertyId ? { paymentId, propertyId } : null;
}

/** A Razorpay `payment` entity read for ids, amount, currency, status and our order reference (no instrument, contact or email). */
export function readRazorpayPayment(entity: unknown): GatewayPayment | null {
  if (!isRecord(entity)) return null;
  const id = str(entity.id);
  const amount = paise(entity.amount);
  const currency = str(entity.currency);
  const status = str(entity.status);
  if (!id || amount === null || !currency || !status) return null;
  const orderRef = readOrderRef(entity.notes);
  // I5 slice 9 fix (C1): the method code only (card, upi, ...), never instrument data; absent when Razorpay names none.
  const method = code(entity.method);
  return {
    paymentId: id,
    orderId: str(entity.order_id),
    amountMinor: amount,
    currency,
    status,
    ...(orderRef ? { orderRef } : {}),
    ...(method ? { method } : {}),
  };
}

/** A Razorpay `order` entity read for its id, amount, currency and status. */
export function readRazorpayOrder(entity: unknown): GatewayOrder | null {
  if (!isRecord(entity)) return null;
  const id = str(entity.id);
  const amount = paise(entity.amount);
  const currency = str(entity.currency);
  const status = str(entity.status);
  if (!id || amount === null || !currency || !status) return null;
  return { orderId: id, amountMinor: amount, currency, status };
}

/**
 * BR-PAY-09 / OQ-144 / ADR-0016: what is kept of a verified Razorpay event: its type, account and creation time; the payment's
 * and order's ids, amounts, currencies and statuses; the payment's method, error code and reason, fee and tax, captured flag and
 * our own order reference. Everything else (a payer's contact, email, VPA, card, bank account, names, free text and the rest of
 * the notes) is dropped before anything is stored; the payload hash covers the whole raw body.
 */
export function readRazorpayEvent(raw: Uint8Array): GatewayWebhookEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const eventType = str(parsed.event);
  if (!eventType) return null;
  const payload = isRecord(parsed.payload) ? parsed.payload : {};
  const paymentEntity = isRecord(payload.payment) ? payload.payment.entity : undefined;
  const orderEntity = isRecord(payload.order) ? payload.order.entity : undefined;
  const read = readRazorpayPayment(paymentEntity);
  const order = readRazorpayOrder(orderEntity);
  // OQ-146: the order's notes carry our reference too (order.paid); the payment's own notes win when both are there.
  const orderRef = read?.orderRef ?? (isRecord(orderEntity) ? readOrderRef(orderEntity.notes) : null);
  const payment = read ? { ...read, ...(orderRef ? { orderRef } : {}) } : null;
  const p = isRecord(paymentEntity) ? paymentEntity : {};
  const body: GatewayEventProjection = {
    event: eventType,
    accountId: str(parsed.account_id),
    createdAt: typeof parsed.created_at === 'number' ? parsed.created_at : null,
    payment: payment
      ? {
          id: payment.paymentId,
          orderId: payment.orderId,
          amount: Number(payment.amountMinor),
          currency: payment.currency,
          status: payment.status,
          method: code(p.method),
          errorCode: code(p.error_code),
          errorReason: code(p.error_reason),
          fee: whole(p.fee),
          tax: whole(p.tax),
          captured: typeof p.captured === 'boolean' ? p.captured : null,
          orderRef: orderRef ?? null,
        }
      : null,
    order: order
      ? { id: order.orderId, amount: Number(order.amountMinor), currency: order.currency, status: order.status }
      : null,
  };
  return { eventType, payment, body };
}

/** The webhook reading both adapters share: the signature over the raw bytes, then the minimal event. */
export function readWebhookWith(
  webhookSecret: string,
  rawBody: Uint8Array,
  signature: string | null,
): GatewayWebhookReading {
  const payloadHash = sha256Hex(rawBody);
  if (!signatureMatches(razorpayWebhookSignature(rawBody, webhookSecret), signature))
    return { valid: false, payloadHash };
  return { valid: true, payloadHash, event: readRazorpayEvent(rawBody) };
}

export interface RazorpayGatewayOptions {
  /** Razorpay's API base; only tests point it elsewhere. */
  readonly baseUrl?: string;
  /** Milliseconds per request before it is abandoned (default 10 s). */
  readonly timeoutMs?: number;
  /** The injected fetch (Node's global fetch by default). */
  readonly fetch?: typeof fetch;
}

export class RazorpayGatewayError extends Error {
  constructor(readonly status: number | null) {
    super(`razorpay request failed${status === null ? '' : ` (${status})`}`);
    this.name = 'RazorpayGatewayError';
  }
}

export class RazorpayPaymentGateway implements PaymentGateway {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly vault: GatewaySecretVault,
    opts: RazorpayGatewayOptions = {},
  ) {
    this.baseUrl = (opts.baseUrl ?? 'https://api.razorpay.com/v1').replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetcher = opts.fetch ?? fetch;
  }

  private async secrets(credential: GatewayCredentialRow) {
    return this.vault.open(
      {
        kekVersion: credential.kekVersion,
        wrappedDek: credential.wrappedDek,
        keySecretSealed: credential.keySecretSealed,
        webhookSecretSealed: credential.webhookSecretSealed,
      },
      credential.id,
    );
  }

  /** One request with basic auth from the opened key secret; null on 404; throws on anything else that is not 2xx. */
  private async call(
    credential: GatewayCredentialRow,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const { keySecret } = await this.secrets(credential);
    const auth = Buffer.from(`${credential.keyId}:${keySecret}`, 'utf8').toString('base64');
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${auth}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new RazorpayGatewayError(null);
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new RazorpayGatewayError(response.status);
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new RazorpayGatewayError(response.status);
    }
  }

  async createOrder(
    credential: GatewayCredentialRow,
    input: {
      readonly amountMinor: bigint;
      readonly currency: 'INR';
      readonly receipt: string;
      readonly notes: Readonly<Record<string, string>>;
    },
  ): Promise<GatewayOrder> {
    const json = await this.call(credential, 'POST', '/orders', {
      amount: Number(input.amountMinor),
      currency: input.currency,
      receipt: input.receipt,
      notes: input.notes,
    });
    const order = readRazorpayOrder(json);
    if (!order) throw new RazorpayGatewayError(null);
    return order;
  }

  async fetchPayment(credential: GatewayCredentialRow, gatewayPaymentId: string): Promise<GatewayPayment | null> {
    const json = await this.call(credential, 'GET', `/payments/${encodeURIComponent(gatewayPaymentId)}`);
    return json === null ? null : readRazorpayPayment(json);
  }

  async fetchOrder(credential: GatewayCredentialRow, gatewayOrderId: string): Promise<GatewayOrder | null> {
    const json = await this.call(credential, 'GET', `/orders/${encodeURIComponent(gatewayOrderId)}`);
    return json === null ? null : readRazorpayOrder(json);
  }

  /** OQ-141: the order's payments (attempts included), `GET /orders/{id}/payments`; null for an unknown order. */
  async fetchOrderPayments(
    credential: GatewayCredentialRow,
    gatewayOrderId: string,
  ): Promise<readonly GatewayPayment[] | null> {
    const json = await this.call(credential, 'GET', `/orders/${encodeURIComponent(gatewayOrderId)}/payments`);
    if (json === null) return null;
    const items = isRecord(json) && Array.isArray(json.items) ? json.items : [];
    return items.map(readRazorpayPayment).filter((x): x is GatewayPayment => x !== null);
  }

  async readWebhook(
    credential: GatewayCredentialRow,
    rawBody: Uint8Array,
    signature: string | null,
  ): Promise<GatewayWebhookReading> {
    const { webhookSecret } = await this.secrets(credential);
    return readWebhookWith(webhookSecret, rawBody, signature);
  }

  async checkoutSignatureValid(
    credential: GatewayCredentialRow,
    gatewayOrderId: string,
    gatewayPaymentId: string,
    signature: string,
  ): Promise<boolean> {
    const { keySecret } = await this.secrets(credential);
    return signatureMatches(razorpayCheckoutSignature(gatewayOrderId, gatewayPaymentId, keySecret), signature);
  }
}
