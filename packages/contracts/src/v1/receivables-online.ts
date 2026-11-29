import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';

/**
 * Receivables contract, I5 slice 4 (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-PAY-09, OQ-08, OQ-102, OQ-107, OQ-111):
 * online payments through Razorpay hosted checkout. The order answer carries only what hosted checkout needs (the provider, the
 * public key id and the gateway order id) and never a secret. Success comes only from the signed webhook or the server-to-server
 * verification (PAY-03). Amounts are integer paise up to 2^53-1 (BR-MNY-01).
 */
const Paise = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
/** A Razorpay id: a prefix, an underscore and letters and digits (`order_…`, `pay_…`). */
const GatewayIdSchema = z
  .string()
  .regex(/^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$/, 'must be a gateway id')
  .openapi({ example: 'pay_SYNTH00000001' });

/**
 * I5 slice 9 (PAY-09, OQ-08, additive): the online method the payer chose. While `pay.convenience_fee` is on and some method passes
 * its fee to the payer, an order must name it (400 VALIDATION_FAILED otherwise) and the fee of that method is added to the order;
 * with the flag off it is accepted and changes nothing.
 */
const PaymentMethodSchema = z.enum(['upi', 'card', 'netbanking', 'wallet']).openapi({
  description:
    'PAY-09 (flag pay.convenience_fee): the method the payer chose; it decides the convenience fee. Ignored with the flag off.',
});

/** PAY-01 / OQ-102: invoices of one billable account (1 to 50); the amount defaults to their open total. */
export const CreateOnlineOrderBody = z
  .object({
    invoiceIds: z.array(UuidV7Schema).min(1).max(50),
    amountMinor: Paise.optional().openapi({
      description:
        'BR-PAY-01 / PAY-02 / OQ-08: omitted pays the open total of the invoices; a part only when partial payment is on, from the configured minimum (1 paise when none, OQ-111) to the open total.',
    }),
    method: PaymentMethodSchema.optional(),
  })
  .strict()
  .openapi('CreateOnlineOrderBody');

/** PAY-01 / BR-ACC-02: a consumer pays one of their invoices (its open amount, or a part when partial payment is on). */
export const PayMyInvoiceBody = z
  .object({ amountMinor: Paise.optional(), method: PaymentMethodSchema.optional() })
  .strict()
  .openapi('PayMyInvoiceBody');

export const MyInvoicePayParams = z.object({ invoiceId: UuidV7Schema });
export const MyPaymentParams = z.object({ paymentId: UuidV7Schema });
export const OnlinePaymentItemParams = ReceivablesParams.extend({ paymentId: UuidV7Schema });

/** PAY-03: the gateway payment id hosted checkout returned, and optionally its checkout signature; both checked server side. */
export const VerifyOnlinePaymentBody = z
  .object({
    gatewayPaymentId: GatewayIdSchema,
    signature: z
      .string()
      .regex(/^[0-9a-f]{64}$/, 'must be the 64 hexadecimal characters of the checkout signature')
      .optional(),
  })
  .strict()
  .openapi('VerifyOnlinePaymentBody');

const OnlineStateSchema = z.enum(['initiated', 'success', 'failed', 'reversed']);

/** PAY-01 / PAY-03: an online payment as the client sees it; never a secret, never an instrument detail (BR-PAY-09). */
export const OnlinePaymentView = z
  .object({
    paymentId: UuidV7Schema,
    propertyId: UuidV7Schema,
    accountId: UuidV7Schema,
    state: OnlineStateSchema,
    amountMinor: z.number().int(),
    currency: z.literal('INR'),
    invoiceIds: z.array(UuidV7Schema),
    checkout: z
      .object({
        provider: z.literal('razorpay'),
        keyId: z.string().openapi({ description: 'The public key id hosted checkout opens with (not a secret).' }),
        orderId: GatewayIdSchema,
      })
      .openapi({ description: 'Exactly what hosted checkout needs; never a secret (BR-PAY-09).' }),
    allocatedMinor: z.number().int(),
    advanceMinor: z.number().int().openapi({
      description:
        'BR-PAY-03: what no longer fitted the invoices at application time (paid meanwhile) and became advance credit.',
    }),
    receipt: z
      .object({
        id: UuidV7Schema,
        number: z.string().openapi({ description: 'Display only (ADR-0008).' }),
        state: z.enum(['provisional', 'issued', 'cancelled']),
      })
      .nullable(),
    createdAt: z.string().datetime(),
    version: z.number().int(),
    // I5 slice 9 fix (PAY-09, OQ-08, owner ruling R4, coordinator default C1; additive): present only with a payer-borne fee.
    convenienceFee: z
      .object({ method: PaymentMethodSchema.nullable(), amountMinor: z.number().int().min(1) })
      .optional()
      .openapi({ description: 'OQ-08: the convenience fee the payer bore, its own line; absent without one.' }),
    orderAmountMinor: z.number().int().optional().openapi({
      description: 'OQ-08: the order amount at the gateway (the amount plus the fee); absent without a fee.',
    }),
    checkoutRestriction: z.object({ method: PaymentMethodSchema }).optional().openapi({
      description:
        'C1: hosted checkout is to be opened for this method only (the fee was computed for it); a method, never an amount. A capture by another method still posts and is flagged method_mismatch.',
    }),
  })
  .openapi('OnlinePayment');

/** PAY-03 / OQ-143: the webhook route is keyed by the tenant id and the credential id (CLAUDE.md section 8). */
export const RazorpayWebhookParams = z.object({ tenantId: UuidV7Schema, credentialId: UuidV7Schema });
/** The raw Razorpay event (application/json); the signature covers its exact bytes. */
export const RazorpayWebhookBody = z
  .object({ event: z.string().optional() })
  .passthrough()
  .openapi('RazorpayWebhookBody', {
    description: 'The Razorpay event as sent; verified against X-Razorpay-Signature.',
  });
export const WebhookReceipt = z
  .object({ received: z.literal(true) })
  .strict()
  .openapi('WebhookReceipt');

/** The headers Razorpay sends with a webhook. */
export const RAZORPAY_SIGNATURE_HEADER = 'x-razorpay-signature';
export const RAZORPAY_EVENT_ID_HEADER = 'x-razorpay-event-id';

/** F10: the webhook's documented request headers (the signature is checked by the server; the event id dedupes). */
export const RazorpayWebhookHeaders = {
  [RAZORPAY_SIGNATURE_HEADER]: z.string().optional().openapi({
    description:
      'HMAC-SHA256 (hex) of the exact request body under the credential’s webhook secret. Missing or wrong: 400 WEBHOOK_SIGNATURE_INVALID.',
  }),
  [RAZORPAY_EVENT_ID_HEADER]: z.string().optional().openapi({
    description:
      'Razorpay’s event id; an event is stored once per credential and event id (and once per payload). A delivery without one is kept under an id derived from the payload hash.',
  }),
};
