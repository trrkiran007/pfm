import { Body, Controller, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ConsumerPropertyQuery,
  CreateOnlineOrderBody,
  MyInvoicePayParams,
  MyPaymentParams,
  OnlinePaymentItemParams,
  PayMyInvoiceBody,
  RAZORPAY_EVENT_ID_HEADER,
  RAZORPAY_SIGNATURE_HEADER,
  RazorpayWebhookParams,
  ReceivablesParams,
  VerifyOnlinePaymentBody,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import type { Request } from 'express';
import { ApiError } from '../http/api-error';
import { CurrentActor, Meta, Public } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { SERVICES, type AppServices } from '../composition/tokens';

/**
 * I5 slice 4 (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-ACC-02): online payments through hosted checkout. Controllers
 * parse, call the use case and map; the amount rules, the gateway, the permission and the posting live in the application layer
 * (CLAUDE.md section 4). Paise arrive as JSON integers already checked by the contract and become bigint here (BR-MNY-01).
 */
@Controller({ path: 'properties', version: '1' })
export class ReceivablesOnlinePaymentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** PAY-01 / BR-PAY-01 / OQ-102: an online order for invoices of one account. Idempotency-Key required. */
  @Post(':propertyId/payments/online/orders')
  @HttpCode(201)
  @Idempotent({ hashedByController: true })
  async createOrder(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(CreateOnlineOrderBody, body);
    const r = unwrap(
      await this.s.receivables.online.createOrder(
        actor,
        p.propertyId,
        {
          invoiceIds: b.invoiceIds,
          amountMinor: b.amountMinor === undefined ? null : BigInt(b.amountMinor),
          method: b.method ?? null,
        },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** PAY-03: the payment fetched from the gateway server to server; the client's claim is never trusted. */
  @Post(':propertyId/payments/:paymentId/verify')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async verify(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(OnlinePaymentItemParams, params);
    const b = parse(VerifyOnlinePaymentBody, body);
    const r = unwrap(
      await this.s.receivables.online.verify(
        actor,
        p.propertyId,
        p.paymentId,
        { gatewayPaymentId: b.gatewayPaymentId, signature: b.signature },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }
}

/** BR-ACC-02: the consumer pays and verifies their own invoices under /me; the property is the query or the active one. */
@Controller({ path: 'me', version: '1' })
export class ConsumerOnlinePaymentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  private propertyOf(actor: Actor, query: unknown): string {
    const q = parse(ConsumerPropertyQuery, query);
    const propertyId = q.propertyId ?? actor.activePropertyId;
    if (!propertyId)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
        { field: 'propertyId', message: 'choose a property, or sign in to one' },
      ]);
    return propertyId;
  }

  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** PAY-01 / BR-ACC-02: pay one of the consumer's own open invoices. Idempotency-Key required. */
  @Post('invoices/:invoiceId/pay')
  @HttpCode(201)
  @Idempotent({ hashedByController: true })
  async pay(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(MyInvoicePayParams, params);
    const b = parse(PayMyInvoiceBody, body);
    const r = unwrap(
      await this.s.receivables.online.payMyInvoice(
        actor,
        this.propertyOf(actor, query),
        p.invoiceId,
        { amountMinor: b.amountMinor === undefined ? null : BigInt(b.amountMinor), method: b.method ?? null },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** PAY-03 / BR-ACC-02: the consumer's own online payment verified with the gateway after checkout. */
  @Post('payments/:paymentId/verify')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async verify(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(MyPaymentParams, params);
    const b = parse(VerifyOnlinePaymentBody, body);
    const r = unwrap(
      await this.s.receivables.online.verifyMine(
        actor,
        this.propertyOf(actor, query),
        p.paymentId,
        { gatewayPaymentId: b.gatewayPaymentId, signature: b.signature },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }
}

/**
 * PAY-03 / OQ-143 / ADR-0016: the Razorpay webhook of one credential of one tenant. Unauthenticated: the signature over the exact
 * bytes is the only proof, so the body arrives raw (create-app registers the raw parser for this route) and is never parsed before
 * the use case has checked it. Exempt from the client-version check. Nothing of the body or the headers is logged.
 */
@Controller({ path: 'webhooks/payments/razorpay', version: '1' })
export class RazorpayWebhookController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Public()
  @Post(':tenantId/:credentialId')
  @HttpCode(200)
  async receive(@Param() params: unknown, @Meta() meta: RequestMeta, @Req() req: Request) {
    const p = parse(RazorpayWebhookParams, params);
    const raw: unknown = req.body;
    const rawBody = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array();
    unwrap(
      await this.s.receivables.online.handleWebhook(
        {
          tenantId: p.tenantId,
          credentialId: p.credentialId,
          rawBody,
          signature: req.header(RAZORPAY_SIGNATURE_HEADER) ?? null,
          eventId: req.header(RAZORPAY_EVENT_ID_HEADER) ?? null,
        },
        meta,
      ),
    );
    return { received: true as const };
  }
}
