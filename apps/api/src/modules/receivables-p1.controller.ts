import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ConsumerPropertyQuery,
  ConvenienceFeeReadQuery,
  DailyConvenienceFeesQuery,
  MyInvoicePayParams,
  PatchConvenienceFeesBody,
  PatchSettlementLagBody,
  PayQuoteQuery,
  ReceiptItemParams,
  ReceiptReprintParams,
  ReceiptReprintReadQuery,
  ReceivablesParams,
  SettlementImportBody,
  SettlementImportListQuery,
  SettlementImportParams,
  SettlementImportReadQuery,
  SettlementLagReadQuery,
  SettlementLineListQuery,
} from '@propsquare/contracts';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import type { Request, Response } from 'express';
import { ApiError } from '../http/api-error';
import { requiredIdempotencyKey } from '../http/idempotency';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { SERVICES, type AppServices } from '../composition/tokens';

/**
 * I5 slice 9 (Q-12: P1 behind feature flags; PAY-09, PAY-10, PAY-11, RCT-07): controllers parse, call the use case and map. The
 * flags, permissions, money rules, matching and the copies live in the application layer (CLAUDE.md section 4); each use case
 * answers 404 FEATURE_DISABLED while its flag is off.
 */
const project = <T extends Record<string, unknown>>(value: T, fields: string | undefined) =>
  shape(value, parseList(fields));

@Controller({ path: 'properties', version: '1' })
export class ReceivablesP1Controller {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  // ---------- PAY-09 ----------

  @Get(':propertyId/payment-settings/convenience-fees')
  async getConvenienceFees(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(ConvenienceFeeReadQuery, query);
    return project({ ...unwrap(await this.s.receivables.convenienceFees.get(actor, p.propertyId, meta)) }, q.fields);
  }

  @Patch(':propertyId/payment-settings/convenience-fees')
  async updateConvenienceFees(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(PatchConvenienceFeesBody, body);
    return unwrap(await this.s.receivables.convenienceFees.update(actor, p.propertyId, b.rules, b.version, meta));
  }

  @Get(':propertyId/collections/daily/convenience-fees')
  async dailyConvenienceFees(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(DailyConvenienceFeesQuery, query);
    const day = unwrap(
      await this.s.receivables.convenienceFees.dayFees(
        actor,
        p.propertyId,
        { date: q.date as LocalDate | undefined },
        meta,
      ),
    );
    return project({ ...day }, q.fields);
  }

  // ---------- PAY-11 ----------

  /** I5 slice 9 fix (R6): the stored settlement lag at the shared settings version. */
  @Get(':propertyId/payment-settings/settlement-lag')
  async getSettlementLag(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(SettlementLagReadQuery, query);
    return project({ ...unwrap(await this.s.receivables.settlementLag.get(actor, p.propertyId, meta)) }, q.fields);
  }

  @Patch(':propertyId/payment-settings/settlement-lag')
  async updateSettlementLag(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(PatchSettlementLagBody, body);
    return unwrap(
      await this.s.receivables.settlementLag.update(actor, p.propertyId, b.settlementLagDays, b.version, meta),
    );
  }

  @Post(':propertyId/settlements/uploads')
  @HttpCode(201)
  async requestSettlementUpload(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceivablesParams, params);
    return unwrap(await this.s.receivables.settlements.requestUpload(actor, p.propertyId, meta));
  }

  /** 201 for a new import, 200 for a file imported before (the first import is the answer). */
  @Post(':propertyId/settlements/import')
  async importSettlementReport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    const p = parse(ReceivablesParams, params);
    const b = parse(SettlementImportBody, body);
    const r = unwrap(await this.s.receivables.settlements.importReport(actor, p.propertyId, b, meta));
    res.status(r.status);
    return r.body;
  }

  @Get(':propertyId/settlements/imports')
  async listSettlementImports(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(SettlementImportListQuery, query);
    const page = unwrap(
      await this.s.receivables.settlements.list(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor ?? null },
        meta,
      ),
    );
    return { items: page.items.map((x) => project({ ...x }, q.fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Get(':propertyId/settlements/imports/:importId')
  async getSettlementImport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(SettlementImportParams, params);
    const q = parse(SettlementImportReadQuery, query);
    return project(
      { ...unwrap(await this.s.receivables.settlements.get(actor, p.propertyId, p.importId, meta)) },
      q.fields,
    );
  }

  @Get(':propertyId/settlements/imports/:importId/lines')
  async listSettlementLines(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(SettlementImportParams, params);
    const q = parse(SettlementLineListQuery, query);
    const page = unwrap(
      await this.s.receivables.settlements.lines(
        actor,
        p.propertyId,
        p.importId,
        { limit: q.limit, cursor: q.cursor ?? null, outcome: q.outcome ?? null },
        meta,
      ),
    );
    return { items: page.items.map((x) => project({ ...x }, q.fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  // ---------- RCT-07 ----------

  /**
   * I5 slice 9 fix (C7, ADR-0007): an optional Idempotency-Key, validated like a required one when present (400
   * IDEMPOTENCY_KEY_INVALID), with the keyed request hash of the receivables writes (OQ-85); none when absent.
   */
  private optionalKey(req: Request): { readonly key: string; readonly requestHash: string } | null {
    const raw = req.header('idempotency-key');
    if (raw === undefined) return null;
    const key = requiredIdempotencyKey(raw);
    return {
      key,
      requestHash: this.s.receivables.requestHash({ method: req.method, route: req.path, body: req.body ?? {} }),
    };
  }

  @Post(':propertyId/receipts/:receiptId/reprints')
  @HttpCode(202)
  async requestReceiptReprint(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Meta() meta: RequestMeta,
    @Req() req: Request,
  ) {
    const p = parse(ReceiptItemParams, params);
    const idem = this.optionalKey(req);
    return unwrap(await this.s.receivables.reprints.request(actor, p.propertyId, p.receiptId, 'print', meta, idem));
  }

  @Post(':propertyId/receipts/:receiptId/resend')
  @HttpCode(202)
  async resendReceipt(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Meta() meta: RequestMeta,
    @Req() req: Request,
  ) {
    const p = parse(ReceiptItemParams, params);
    const idem = this.optionalKey(req);
    return unwrap(await this.s.receivables.reprints.request(actor, p.propertyId, p.receiptId, 'resend', meta, idem));
  }

  @Get(':propertyId/receipts/:receiptId/reprints')
  async listReceiptReprints(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceiptItemParams, params);
    const q = parse(ReceiptReprintReadQuery, query);
    const list = unwrap(await this.s.receivables.reprints.list(actor, p.propertyId, p.receiptId, meta));
    return { items: list.items.map((x) => project({ ...x }, q.fields)) };
  }

  @Get(':propertyId/receipts/:receiptId/reprints/:reprintId/pdf')
  async getReceiptReprintPdfLink(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceiptReprintParams, params);
    return unwrap(await this.s.receivables.reprints.pdf(actor, p.propertyId, p.receiptId, p.reprintId, meta));
  }
}

/** PAY-09 / API-04: the consumer's quote under /me; the property is the query or the active one. */
@Controller({ path: 'me', version: '1' })
export class ConsumerP1Controller {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('invoices/:invoiceId/pay-quote')
  async payQuote(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(MyInvoicePayParams, params);
    const q = parse(PayQuoteQuery, query);
    parse(ConsumerPropertyQuery, { propertyId: q.propertyId });
    const propertyId = q.propertyId ?? actor.activePropertyId;
    if (!propertyId)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
        { field: 'propertyId', message: 'choose a property, or sign in to one' },
      ]);
    const quote = unwrap(
      await this.s.receivables.online.quoteMyInvoice(
        actor,
        propertyId,
        p.invoiceId,
        { amountMinor: q.amountMinor === undefined ? null : BigInt(q.amountMinor), method: q.method ?? null },
        meta,
      ),
    );
    return project({ ...quote }, q.fields);
  }
}
