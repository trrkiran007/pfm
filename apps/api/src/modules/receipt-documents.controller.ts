import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ConsumerPropertyQuery,
  DocumentTemplateParams,
  MyReceiptParams,
  PaymentItemParams,
  PutDocumentTemplateBody,
  ReceiptItemParams,
  ReceiptVerificationBody,
  TemplateImageUploadBody,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import type { Request } from 'express';
import { ApiError } from '../http/api-error';
import { CurrentActor, Meta, Public } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { SERVICES, type AppServices } from '../composition/tokens';

/**
 * I5 slice 6 (RCT-01, RCT-04, RCT-05, RCT-08, OQ-98, OQ-100, API-07): the document template, the receipt PDF links, the staff
 * instrument link and the public verification. Controllers parse, call the use case and map; permissions, the template rules,
 * the token check and the rate limit live in the application layer (CLAUDE.md section 4). No object key or token is returned.
 */
@Controller({ path: 'properties', version: '1' })
export class ReceiptDocumentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** RCT-04: the template of the property (version 0 with nothing set until the first change). */
  @Get(':propertyId/document-template')
  async getTemplate(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(DocumentTemplateParams, params);
    return unwrap(await this.s.receivables.templates.get(actor, p.propertyId, meta));
  }

  /** RCT-04 / OQ-100: the whole template at the version last read; a new version. */
  @Put(':propertyId/document-template')
  async putTemplate(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(DocumentTemplateParams, params);
    const b = parse(PutDocumentTemplateBody, body);
    return unwrap(await this.s.receivables.templates.put(actor, p.propertyId, b, meta));
  }

  /** RCT-04 / API-07: a signed upload of a logo or signature image. Idempotency-Key required (the OQ-135 precedent). */
  @Post(':propertyId/document-template/image-uploads')
  @HttpCode(201)
  @Idempotent({ hashedByController: true })
  async requestImageUpload(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(DocumentTemplateParams, params);
    const b = parse(TemplateImageUploadBody, body);
    return unwrap(
      await this.s.receivables.templates.requestImageUpload(actor, p.propertyId, b, meta, {
        key: idem.key,
        requestHash: this.s.receivables.requestHash({ method: req.method, route: req.path, body }),
      }),
    );
  }

  /** RCT-01 / API-07: a short-lived signed link to the receipt's PDF; 409 pdf_not_rendered until the worker renders it. */
  @Get(':propertyId/receipts/:receiptId/pdf')
  async receiptPdf(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceiptItemParams, params);
    return unwrap(await this.s.receivables.receiptDocuments.receiptPdf(actor, p.propertyId, p.receiptId, meta));
  }

  /** PAY-04 / OQ-119: the instrument photo of a payment; the key is the payment's own, never client input. */
  @Get(':propertyId/payments/:paymentId/instrument')
  async instrument(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(PaymentItemParams, params);
    return unwrap(await this.s.receivables.receiptDocuments.instrumentLink(actor, p.propertyId, p.paymentId, meta));
  }
}

/** RCT-05 / BR-ACC-02: the consumer's own receipt PDF under /me; the property is the query or the active one. */
@Controller({ path: 'me', version: '1' })
export class ConsumerReceiptDocumentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('receipts/:receiptId/pdf')
  async myReceiptPdf(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(MyReceiptParams, params);
    const q = parse(ConsumerPropertyQuery, query);
    const propertyId = q.propertyId ?? actor.activePropertyId;
    if (!propertyId)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
        { field: 'propertyId', message: 'choose a property, or sign in to one' },
      ]);
    return unwrap(await this.s.receivables.receiptDocuments.myReceiptPdf(actor, propertyId, p.receiptId, meta));
  }
}

/**
 * RCT-08 / OQ-98 / OQ-159 / OQ-160 / ADR-0008 A2 and B: the public verification of a receipt. Unauthenticated: the token, in the
 * POST body, is the only input. The body arrives as bounded text (http/public-body.ts) and is parsed only when the use case asks,
 * after it has counted the source; anything that is not `{ "token": "<string>" }` as JSON is the same 404 as an unknown token.
 * Exactly five fields. Nothing of the token is logged.
 */
@Controller({ path: 'public/receipts', version: '1' })
export class PublicReceiptVerificationController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Public()
  @Post('verifications')
  @HttpCode(200)
  async verify(@Req() req: Request, @Meta() meta: RequestMeta) {
    const raw: unknown = req.body;
    const json = /^application\/json\b/i.test(req.headers['content-type'] ?? '');
    const readToken = (): string | null => {
      if (!json || typeof raw !== 'string') return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      const body = ReceiptVerificationBody.safeParse(parsed);
      return body.success ? body.data.token : null;
    };
    const v = unwrap(await this.s.receivables.verification.verify(readToken, meta));
    return {
      number: v.number,
      date: v.date,
      amount: { minor: Number(v.amount.minor), currency: v.amount.currency },
      propertyName: v.propertyName,
      status: v.status,
    };
  }
}
