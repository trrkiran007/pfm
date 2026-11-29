import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AllocationPreviewQuery,
  ApproveReversalBody,
  ChequeStatusBody,
  ConfirmPaymentBody,
  ConsumerListQuery,
  ConsumerReadQuery,
  DailyCollectionsQuery,
  InstrumentUploadBody,
  MyPaymentParams,
  PaymentItemParams,
  PaymentListQuery,
  PaymentReadQuery,
  ReceiptItemParams,
  ReceiptListQuery,
  ReceivablesParams,
  RecordOfflinePaymentBody,
  RejectPaymentBody,
  RejectReversalBody,
  RequestReversalBody,
  ReversalRequestParams,
} from '@propsquare/contracts';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { ApiError } from '../http/api-error';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { SERVICES, type AppServices } from '../composition/tokens';

function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/**
 * I5 slice 2 (PAY-04, PAY-06, BR-PAY-06, BR-PAY-07, RCT-01, RCT-02, OQ-07): offline payments, their confirmation or rejection,
 * and the staff reads of payments and receipts. Controllers parse, call the use case and map the result; the posting order, the
 * approvals and the permissions live in the application layer (CLAUDE.md section 4). No receipt number is a lookup key
 * (ADR-0008). BR-MNY-01: paise arrive as JSON integers already checked by the contract and are converted to bigint here.
 */
@Controller({ path: 'properties', version: '1' })
export class ReceivablesOfflinePaymentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** OQ-85 / ADR-0007: the request hash of a receivables write is keyed; the presentation layer never holds the key. */
  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** PAY-04 / BR-PAY-04 / BR-PAY-06 / BR-PAY-07: record an offline payment of one account. Idempotency-Key required. */
  @Post(':propertyId/payments/offline')
  @Idempotent({ hashedByController: true })
  async recordOffline(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(RecordOfflinePaymentBody, body);
    const r = unwrap(
      await this.s.receivables.offlinePayments.recordOffline(
        actor,
        p.propertyId,
        {
          accountId: b.accountId,
          mode: b.mode,
          amountMinor: BigInt(b.amountMinor),
          paymentDate: b.paymentDate as LocalDate,
          reference: b.reference ?? null,
          bankName: b.bankName ?? null,
          allocations: b.allocations
            ? b.allocations.map((x) => ({ invoiceId: x.invoiceId, amountMinor: BigInt(x.amountMinor) }))
            : null,
          // I5 slice 3 (PAY-04, OQ-119): a cheque's fields and the instrument key; the rules live in the use case.
          chequeNumber: b.chequeNumber ?? null,
          chequeDate: (b.chequeDate ?? null) as LocalDate | null,
          instrumentUploadKey: b.instrumentUploadKey ?? null,
        },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /**
   * OQ-119 / API-07: a short-lived signed upload for the photo of a payment instrument (the server makes the key). OQ-135: the
   * Idempotency-Key is required (ADR-0007), so a retried request returns the same key instead of issuing a second one.
   */
  @Post(':propertyId/payments/instrument-uploads')
  @HttpCode(201)
  @Idempotent({ hashedByController: true })
  async requestInstrumentUpload(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(InstrumentUploadBody, body);
    return unwrap(
      await this.s.receivables.offlinePayments.requestInstrumentUpload(actor, p.propertyId, b.contentType, meta, {
        key: idem.key,
        requestHash: this.keyedHash(req, body),
      }),
    );
  }

  /** PAY-05 / BR-PAY-05 / RCT-06: a cheque deposited, cleared or bounced, at the version as last read. Idempotent. */
  @Post(':propertyId/payments/:paymentId/cheque-status')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async chequeStatus(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(PaymentItemParams, params);
    const b = parse(ChequeStatusBody, body);
    const r = unwrap(
      await this.s.receivables.offlinePayments.chequeStatus(
        actor,
        p.propertyId,
        p.paymentId,
        { version: b.version, status: b.status, date: b.date, reason: b.reason, waiveCharge: b.waiveCharge },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BR-PAY-06 / BR-PAY-07 / OQ-07: confirm the waiting approvals the caller may give; the last one posts the payment. */
  @Post(':propertyId/payments/:paymentId/confirm')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async confirm(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(PaymentItemParams, params);
    const b = parse(ConfirmPaymentBody, body);
    const r = unwrap(
      await this.s.receivables.offlinePayments.confirm(
        actor,
        p.propertyId,
        p.paymentId,
        {
          version: b.version,
          kind: b.kind,
          // Architect M4: the approver's explicit allocation, paise converted to bigint here (BR-MNY-01).
          allocation:
            b.allocation === undefined || b.allocation === 'oldest_due'
              ? b.allocation
              : b.allocation.map((x) => ({ invoiceId: x.invoiceId, amountMinor: BigInt(x.amountMinor) })),
        },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** OQ-07: reject a waiting payment with a reason, at the version as last read. */
  @Post(':propertyId/payments/:paymentId/reject')
  @HttpCode(200)
  async reject(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(PaymentItemParams, params);
    const b = parse(RejectPaymentBody, body);
    return unwrap(
      await this.s.receivables.offlinePayments.reject(
        actor,
        p.propertyId,
        p.paymentId,
        { version: b.version, kind: b.kind, reason: b.reason },
        meta,
      ),
    );
  }

  /** I5 slice 5 (PAY-07, OQ-07): request the reversal of a payment with a reason. Idempotency-Key required. */
  @Post(':propertyId/payments/:paymentId/reversal-requests')
  @Idempotent({ hashedByController: true })
  async requestReversal(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(PaymentItemParams, params);
    const b = parse(RequestReversalBody, body);
    const r = unwrap(
      await this.s.receivables.offlinePayments.requestReversal(
        actor,
        p.propertyId,
        p.paymentId,
        { reason: b.reason },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /**
   * I5 slice 5 (PAY-07, OQ-07, RCT-06): approve a waiting reversal request at its version; the payment is reversed and its receipt
   * cancelled (no gateway refund, PAY-13 is R1). Idempotency-Key required.
   */
  @Post(':propertyId/payments/:paymentId/reversal-requests/:requestId/approve')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async approveReversal(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(ReversalRequestParams, params);
    const b = parse(ApproveReversalBody, body);
    const r = unwrap(
      await this.s.receivables.offlinePayments.approveReversal(
        actor,
        p.propertyId,
        p.paymentId,
        p.requestId,
        { version: b.version },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** I5 slice 5 (PAY-07, OQ-07): reject a waiting reversal request at its version, with a reason. */
  @Post(':propertyId/payments/:paymentId/reversal-requests/:requestId/reject')
  @HttpCode(200)
  async rejectReversal(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReversalRequestParams, params);
    const b = parse(RejectReversalBody, body);
    return unwrap(
      await this.s.receivables.offlinePayments.rejectReversal(
        actor,
        p.propertyId,
        p.paymentId,
        p.requestId,
        { version: b.version, reason: b.reason },
        meta,
      ),
    );
  }

  /** API-08: the payments of the property, newest first, filtered by account, state and mode (the cheque register). */
  @Get(':propertyId/payments')
  async list(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(PaymentListQuery, query);
    const page = unwrap(
      await this.s.receivables.offlinePayments.list(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor },
        { accountId: q.accountId, state: q.state, mode: q.mode, reversalRequest: q.reversalRequest },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /**
   * I5 slice 8 (PAY-06, BR-PAY-04, API-04): the server's allocation of an amount over the account's open invoices before it is
   * recorded. Read only. Declared before the payment route so the path is never read as a payment id.
   */
  @Get(':propertyId/payments/offline/allocation-preview')
  async previewAllocation(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(AllocationPreviewQuery, query);
    const preview = unwrap(
      await this.s.receivables.offlinePayments.previewAllocation(
        actor,
        p.propertyId,
        {
          accountId: q.accountId,
          amountMinor: BigInt(q.amountMinor),
          mode: q.mode,
          paymentDate: q.paymentDate as LocalDate | undefined,
        },
        meta,
      ),
    );
    // API-08 (I5 slice 8 fix, architect m4): fields projects the answer as on every read.
    return project(preview, parseList(q.fields));
  }

  /** BR-ACC-01 / API-08: one payment with its allocations, approvals and receipt. */
  @Get(':propertyId/payments/:paymentId')
  async get(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(PaymentItemParams, params);
    const q = parse(PaymentReadQuery, query);
    const payment = unwrap(await this.s.receivables.offlinePayments.get(actor, p.propertyId, p.paymentId, meta));
    return project(payment, parseList(q.fields));
  }

  /**
   * RCT-01 / API-08: the receipts of the property, newest first. ADR-0008 A1 (OQ-116): `number` is an exact-match filter of this
   * staff list, never a lookup key.
   */
  @Get(':propertyId/receipts')
  async listReceipts(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(ReceiptListQuery, query);
    const page = unwrap(
      await this.s.receivables.offlinePayments.listReceipts(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor },
        { accountId: q.accountId, state: q.state, number: q.number },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** PAY-10 (OQ-99): the daily collection summary by mode and collector; the rule and the permission live in the use case. */
  @Get(':propertyId/collections/daily')
  async dailyCollections(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(DailyCollectionsQuery, query);
    const summary = unwrap(
      await this.s.receivables.collections.summary(
        actor,
        p.propertyId,
        { date: q.date as LocalDate | undefined },
        meta,
      ),
    );
    return project(summary, parseList(q.fields));
  }

  /** BR-ACC-01: one receipt of the property. */
  @Get(':propertyId/receipts/:receiptId')
  async getReceipt(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceiptItemParams, params);
    const q = parse(PaymentReadQuery, query);
    const receipt = unwrap(await this.s.receivables.offlinePayments.getReceipt(actor, p.propertyId, p.receiptId, meta));
    return project(receipt, parseList(q.fields));
  }
}

/**
 * BR-ACC-02 (I5 slice 2): the consumer's payments and receipts over /me. The property is named by the `propertyId` query, or it
 * is the active one. Which accounts are the consumer's is decided in the application layer from residency's facts.
 */
@Controller({ path: 'me', version: '1' })
export class ConsumerPaymentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  private propertyOf(actor: Actor, query: { propertyId?: string | undefined }): string {
    const propertyId = query.propertyId ?? actor.activePropertyId;
    if (!propertyId)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
        { field: 'propertyId', message: 'choose a property, or sign in to one' },
      ]);
    return propertyId;
  }

  /** BR-ACC-02: the posted payments of the consumer's accounts. */
  @Get('payments')
  async payments(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(ConsumerListQuery, query);
    const page = unwrap(
      await this.s.receivables.offlinePayments.myPayments(
        actor,
        this.propertyOf(actor, q),
        { limit: q.limit, cursor: q.cursor },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /**
   * I6 slice 0 (OQ-183, BR-ACC-02, API-08): one payment of the consumer's accounts, for the checkout return page; any other is
   * 404 (the use case logs it once). The allocations and the receipt are always embedded, so `include` names nothing more.
   */
  @Get('payments/:paymentId')
  async payment(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(MyPaymentParams, params);
    const q = parse(ConsumerReadQuery, query);
    const payment = unwrap(
      await this.s.receivables.offlinePayments.myPayment(actor, this.propertyOf(actor, q), p.paymentId, meta),
    );
    return project(payment, parseList(q.fields));
  }

  /** BR-ACC-02 / RCT-05: the receipts of the consumer's accounts. */
  @Get('receipts')
  async receipts(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(ConsumerListQuery, query);
    const page = unwrap(
      await this.s.receivables.offlinePayments.myReceipts(
        actor,
        this.propertyOf(actor, q),
        { limit: q.limit, cursor: q.cursor },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }
}
