import { randomBytes } from 'node:crypto';
import type {
  GatewayCredentialRow,
  GatewayOrder,
  GatewayPayment,
  GatewaySecretVault,
  GatewayWebhookReading,
  PaymentGateway,
} from '@propsquare/application-receivables';
import {
  razorpayCheckoutSignature,
  razorpayWebhookSignature,
  readWebhookWith,
  signatureMatches,
} from './razorpay-gateway';

/**
 * OQ-101 / E2E-03: a deterministic stand-in for Razorpay that signs exactly as Razorpay does (the webhook: HMAC-SHA256 of the raw
 * body under the credential's webhook secret; the checkout: HMAC-SHA256 of `order_id|payment_id` under its key secret), with the
 * secrets opened from the stored credential through the same vault. It keeps its orders and payments in memory. `checkout` plays
 * hosted checkout; `webhook` builds a delivery as Razorpay sends it. Used by CI, local runs and the tests; never real keys.
 */
export interface FakeCheckout {
  readonly payment: GatewayPayment;
  /** The checkout signature hosted checkout hands the client. */
  readonly signature: string;
}

export interface FakeDelivery {
  readonly rawBody: Uint8Array;
  readonly signature: string;
  readonly eventId: string;
}

const fakeId = (prefix: string): string => `${prefix}_${randomBytes(8).toString('hex').toUpperCase().slice(0, 14)}`;

export class FakePaymentGateway implements PaymentGateway {
  readonly orders = new Map<
    string,
    GatewayOrder & {
      readonly credentialId: string;
      /** I5 slice 8 fix (OQ-101, D2): the tenant of the credential the order was created under, as the repository read it. */
      readonly tenantId: string | null;
      readonly notes: Readonly<Record<string, string>>;
      /** I5 slice 9 fix (C1): the method hosted checkout is restricted to for this order, when the order named one. */
      readonly method?: string;
    }
  >();
  readonly payments = new Map<string, GatewayPayment>();
  private readonly credentials = new Map<string, GatewayCredentialRow>();
  /** Calls the use cases made, by name (the tests bound them). */
  readonly calls: string[] = [];
  /** When set, the next call throws as a timeout would. */
  unavailable = false;

  constructor(private readonly vault: GatewaySecretVault) {}

  private secrets(credential: GatewayCredentialRow) {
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

  private enter(name: string): void {
    this.calls.push(name);
    if (this.unavailable) {
      this.unavailable = false;
      throw new Error('fake gateway: timed out');
    }
  }

  async createOrder(
    credential: GatewayCredentialRow,
    input: {
      readonly amountMinor: bigint;
      readonly currency: 'INR';
      readonly receipt: string;
      readonly notes?: Readonly<Record<string, string>>;
      readonly method?: string;
    },
  ): Promise<GatewayOrder> {
    this.enter('createOrder');
    // The adapter authenticates with the key secret: the fake opens it the same way (a wrong vault key throws).
    await this.secrets(credential);
    this.credentials.set(credential.id, credential);
    const order = {
      orderId: fakeId('order'),
      amountMinor: input.amountMinor,
      currency: input.currency,
      status: 'created',
    };
    this.orders.set(order.orderId, {
      ...order,
      credentialId: credential.id,
      tenantId: credential.tenantId ?? null,
      notes: { ...(input.notes ?? {}) },
      ...(input.method ? { method: input.method } : {}),
    });
    return order;
  }

  async fetchPayment(credential: GatewayCredentialRow, gatewayPaymentId: string): Promise<GatewayPayment | null> {
    this.enter('fetchPayment');
    await this.secrets(credential);
    const payment = this.payments.get(gatewayPaymentId);
    if (!payment) return null;
    const order = payment.orderId ? this.orders.get(payment.orderId) : undefined;
    // A merchant account sees only its own payments.
    return order && order.credentialId === credential.id ? payment : null;
  }

  async fetchOrder(credential: GatewayCredentialRow, gatewayOrderId: string): Promise<GatewayOrder | null> {
    this.enter('fetchOrder');
    await this.secrets(credential);
    const order = this.orders.get(gatewayOrderId);
    if (!order || order.credentialId !== credential.id) return null;
    const { credentialId: _c, tenantId: _t, notes: _n, ...rest } = order;
    void _c;
    void _t;
    void _n;
    return rest;
  }

  /** OQ-141: the order's payments in the order they were made (Razorpay lists attempts too); null for an unknown order. */
  async fetchOrderPayments(
    credential: GatewayCredentialRow,
    gatewayOrderId: string,
  ): Promise<readonly GatewayPayment[] | null> {
    this.enter('fetchOrderPayments');
    await this.secrets(credential);
    const order = this.orders.get(gatewayOrderId);
    if (!order || order.credentialId !== credential.id) return null;
    return [...this.payments.values()].filter((p) => p.orderId === gatewayOrderId);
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

  // ---------- Hosted checkout and webhooks, simulated ----------

  /** Hosted checkout: the payer pays (or fails) an order; the amount defaults to the order's. */
  async checkout(
    orderId: string,
    opts: {
      readonly status?: 'captured' | 'failed' | 'authorized';
      readonly amountMinor?: bigint;
      /** C1: the method the payer paid by; by default the order's restricted method, when it has one. */
      readonly method?: string;
    } = {},
  ): Promise<FakeCheckout> {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`fake gateway: no order ${orderId}`);
    const credential = this.credentials.get(order.credentialId);
    if (!credential) throw new Error('fake gateway: the order has no credential');
    // OQ-146: Razorpay copies the order's notes onto its payments; ours name the payment id and the property.
    const orderRef =
      order.notes.paymentId || order.notes.propertyId
        ? { paymentId: order.notes.paymentId ?? null, propertyId: order.notes.propertyId ?? null }
        : null;
    const payment: GatewayPayment = {
      paymentId: fakeId('pay'),
      orderId,
      amountMinor: opts.amountMinor ?? order.amountMinor,
      currency: 'INR',
      status: opts.status ?? 'captured',
      ...(orderRef ? { orderRef } : {}),
      ...((opts.method ?? order.method) ? { method: opts.method ?? order.method } : {}),
    };
    this.payments.set(payment.paymentId, payment);
    if (payment.status === 'captured') this.orders.set(orderId, { ...order, status: 'paid' });
    const { keySecret } = await this.secrets(credential);
    return { payment, signature: razorpayCheckoutSignature(orderId, payment.paymentId, keySecret) };
  }

  /**
   * I5 slice 8 (OQ-101): an order as the local checkout step shows it: the amount, the credential it was created under and that
   * credential's tenant (fix D2: the webhook's tenant never comes from the browser), and whether a capture already paid it (fix
   * D1: hosted checkout refuses a paid order).
   */
  orderOf(orderId: string): {
    readonly amountMinor: bigint;
    readonly currency: string;
    readonly credentialId: string;
    readonly tenantId: string | null;
    readonly paid: boolean;
  } | null {
    const order = this.orders.get(orderId);
    if (!order) return null;
    const paid = [...this.payments.values()].some((p) => p.orderId === orderId && p.status === 'captured');
    return {
      amountMinor: order.amountMinor,
      currency: order.currency,
      credentialId: order.credentialId,
      tenantId: order.tenantId,
      paid,
    };
  }

  /**
   * I5 slice 8 (OQ-101, E2E-03): the webhook Razorpay would send for a payment of a known order, signed with the webhook secret of
   * the credential the order was created under (opened through the vault here, so the caller never holds a secret).
   */
  async signedDelivery(
    eventType: 'payment.captured' | 'payment.failed',
    payment: GatewayPayment,
  ): Promise<FakeDelivery & { readonly credentialId: string }> {
    const order = payment.orderId ? this.orders.get(payment.orderId) : undefined;
    const credential = order ? this.credentials.get(order.credentialId) : undefined;
    if (!order || !credential) throw new Error('fake gateway: the payment has no known order');
    const { webhookSecret } = await this.secrets(credential);
    return { ...this.webhook(eventType, payment, webhookSecret), credentialId: credential.id };
  }

  /**
   * A webhook delivery as Razorpay sends it for a payment, signed with `webhookSecret` (the secret the merchant configured). The
   * body carries the fields Razorpay sends, synthetic contact and instrument values included, so a test can prove they are not
   * stored.
   */
  webhook(
    eventType: 'payment.captured' | 'payment.failed' | 'order.paid' | 'payment.authorized' | 'refund.created',
    payment: GatewayPayment,
    webhookSecret: string,
    opts: { readonly eventId?: string } = {},
  ): FakeDelivery {
    const body = {
      entity: 'event',
      account_id: 'acc_SYNTHETIC0001',
      event: eventType,
      contains: eventType === 'order.paid' ? ['payment', 'order'] : ['payment'],
      payload: {
        payment: {
          entity: {
            id: payment.paymentId,
            entity: 'payment',
            amount: Number(payment.amountMinor),
            currency: payment.currency,
            status: payment.status,
            order_id: payment.orderId,
            method: payment.method ?? 'upi',
            captured: payment.status === 'captured',
            fee: 0,
            tax: 0,
            vpa: 'synthetic.payer@upi',
            email: 'payer@example.invalid',
            contact: '+910000000000',
            notes: {
              ...(payment.orderRef?.paymentId ? { paymentId: payment.orderRef.paymentId } : {}),
              ...(payment.orderRef?.propertyId ? { propertyId: payment.orderRef.propertyId } : {}),
              comment: 'Synthetic payer note',
            },
          },
        },
        ...(eventType === 'order.paid' && payment.orderId
          ? {
              order: {
                entity: {
                  id: payment.orderId,
                  entity: 'order',
                  amount: Number(payment.amountMinor),
                  currency: payment.currency,
                  status: 'paid',
                },
              },
            }
          : {}),
      },
      created_at: 1_764_000_000,
    };
    const rawBody = new TextEncoder().encode(JSON.stringify(body));
    return {
      rawBody,
      signature: razorpayWebhookSignature(rawBody, webhookSecret),
      eventId: opts.eventId ?? fakeId('evt'),
    };
  }
}
