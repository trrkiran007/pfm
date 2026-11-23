import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  InvoiceRunItemParams,
  InvoiceRunItemsQuery,
  InvoiceRunReadQuery,
  ListInvoiceRunsQuery,
  PreviewInvoiceRunBody,
  ReceivablesParams,
  RunVersionBody,
} from '@propsquare/contracts';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';

/** API-08 projection of a view: the shape helper takes plain records. */
function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/**
 * I4 slice 5 (BIL-05, BIL-08): invoice runs over HTTP. Controllers parse, call the use case and map the result; the
 * permissions, the planning, the snapshot hash, the posting order and every audit row live in the application layer
 * (CLAUDE.md section 4). Runs are addressed by their UUID v7 id only (ADR-0008). The writes that create money are
 * Idempotency-Key writes (ADR-0007): their request fingerprint is keyed in the controller, never a bare SHA-256.
 */
@Controller({ path: 'properties', version: '1' })
export class ReceivablesRunsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** BIL-05 / BIL-08: a preview. Writes the run and its items only (201). */
  @Post(':propertyId/invoice-runs')
  @Idempotent({ hashedByController: true })
  async preview(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const b = parse(PreviewInvoiceRunBody, body);
    const input =
      b.kind === 'recurring'
        ? { kind: 'recurring' as const, period: (b.period ?? null) as LocalDate | null }
        : {
            kind: 'ad_hoc' as const,
            targets: b.targets,
            lines: b.lines.map((l) => ({
              chargeHeadId: l.chargeHeadId,
              amountMinor: BigInt(l.amountMinor),
              description: l.description ?? null,
            })),
          };
    const r = unwrap(
      await this.s.receivables.runs.preview(
        actor,
        id,
        input,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BIL-08 / API-08: the runs of the property, a keyset page filtered by state and kind. */
  @Get(':propertyId/invoice-runs')
  async list(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(ListInvoiceRunsQuery, query);
    const page = unwrap(
      await this.s.receivables.runs.list(
        actor,
        p.propertyId,
        { limit: q.limit, cursor: q.cursor },
        { state: q.state, kind: q.kind },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BIL-05: one run; `include=items` embeds its first page of items. */
  @Get(':propertyId/invoice-runs/:runId')
  async get(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(InvoiceRunItemParams, params);
    const q = parse(InvoiceRunReadQuery, query);
    const run = unwrap(
      await this.s.receivables.runs.get(actor, p.propertyId, p.runId, parseList(q.include).has('items'), meta),
    );
    return project(run, parseList(q.fields));
  }

  /** BIL-05 / API-08: the items of a run, a keyset page filtered by state and exception code. */
  @Get(':propertyId/invoice-runs/:runId/items')
  async items(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(InvoiceRunItemParams, params);
    const q = parse(InvoiceRunItemsQuery, query);
    const page = unwrap(
      await this.s.receivables.runs.items(
        actor,
        p.propertyId,
        p.runId,
        { limit: q.limit, cursor: q.cursor },
        { state: q.state, code: q.code },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BIL-05 / OQ-66: post a previewed run (202). A changed preview is PREVIEW_STALE (409). Idempotency-Key required. */
  @Post(':propertyId/invoice-runs/:runId/post')
  @HttpCode(202)
  @Idempotent({ hashedByController: true })
  async post(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(InvoiceRunItemParams, params);
    const b = parse(RunVersionBody, body);
    const r = unwrap(
      await this.s.receivables.runs.post(
        actor,
        p.propertyId,
        p.runId,
        b.version,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BIL-05: resume a failed run (202) from its unposted items. Idempotency-Key required. */
  @Post(':propertyId/invoice-runs/:runId/resume')
  @HttpCode(202)
  @Idempotent({ hashedByController: true })
  async resume(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(InvoiceRunItemParams, params);
    const b = parse(RunVersionBody, body);
    const r = unwrap(
      await this.s.receivables.runs.resume(
        actor,
        p.propertyId,
        p.runId,
        b.version,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BIL-05: discard a run that is not posting; version-checked (200). */
  @Post(':propertyId/invoice-runs/:runId/discard')
  @HttpCode(200)
  async discard(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(InvoiceRunItemParams, params);
    const b = parse(RunVersionBody, body);
    return unwrap(await this.s.receivables.runs.discard(actor, p.propertyId, p.runId, b.version, meta));
  }
}
