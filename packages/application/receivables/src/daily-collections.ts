import { appError, AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import {
  summariseDailyCollections,
  type CollectionAmount,
  type CollectionFigures,
  type CollectionMode,
  type CollectorRef,
  type ReceiptCancelCause,
} from '@propsquare/domain-receivables';
import { err, localDateInZone, ok, type Actor, type LocalDate } from '@propsquare/shared-kernel';
import { enter } from './access';
import { toMinor } from './dto';
import type { R, ReceivablesDeps } from './ports';

/**
 * I5 slice 7 (PAY-10, OQ-99, NFR-07): at most this many summaries per user and tenant a minute (a payment endpoint, NFR-07; the
 * shared receivables limiter). Not a BRD setting; recorded for the owner with the slice.
 */
export const DAILY_COLLECTIONS_PER_MINUTE = 60;

/**
 * RCT-03 / PAY-10 (ADR-0005): staff display names by user id, bound in the composition root to identity's published
 * `StaffNameQueries` (one batched read of the tenant's own staff; display name only, never a contact detail).
 */
export interface CollectorNames {
  collectorNames(tenantId: string, userIds: readonly string[]): Promise<Map<string, string>>;
}

export interface CollectionAmountDto {
  readonly count: number;
  readonly amountMinor: number;
}

/** A collector: the staff member who recorded the payment (with their display name), the gateway, or nobody on record. */
export interface CollectorDto {
  readonly kind: CollectorRef['kind'];
  readonly userId: string | null;
  readonly displayName: string | null;
}

export interface CollectionFiguresDto {
  readonly collected: CollectionAmountDto;
  readonly reversed: CollectionAmountDto;
  readonly netMinor: number;
  readonly pending: CollectionAmountDto;
}

export interface DailyCollectionsDto {
  readonly propertyId: string;
  readonly date: string;
  readonly timezone: string;
  readonly currency: 'INR';
  readonly totals: CollectionFiguresDto;
  readonly byMode: readonly (CollectionFiguresDto & { readonly mode: CollectionMode })[];
  readonly byCollector: readonly (CollectionFiguresDto & { readonly collector: CollectorDto })[];
  readonly cells: readonly (CollectionFiguresDto & {
    readonly mode: CollectionMode;
    readonly collector: CollectorDto;
  })[];
  readonly reversals: readonly {
    readonly paymentId: string;
    readonly mode: CollectionMode;
    readonly collector: CollectorDto;
    readonly cause: ReceiptCancelCause;
    readonly amountMinor: number;
  }[];
  readonly pending: readonly {
    readonly paymentId: string;
    readonly mode: CollectionMode;
    readonly collector: CollectorDto;
    readonly amountMinor: number;
  }[];
}

export interface DailyCollectionsQuery {
  /** The property-local day; today in the property's time zone when omitted (BR-MNY-06). */
  readonly date?: LocalDate | undefined;
}

const amount = (a: CollectionAmount): CollectionAmountDto => ({ count: a.count, amountMinor: toMinor(a.amountMinor) });
const figuresDto = (f: CollectionFigures): CollectionFiguresDto => ({
  collected: amount(f.collected),
  reversed: amount(f.reversed),
  netMinor: toMinor(f.netMinor),
  pending: amount(f.pending),
});

/**
 * PAY-10 (OQ-99): the daily collection summary of a property, for cash handover. Permission: the BRD matrix row "Payments,
 * offline entry" read (tenant admin, property manager, accountant, auditor); front desk holds create only there and the
 * consumer their own online payments, so neither reads it. The facts are read in one statement inside one transaction
 * under the property's RLS scope; the rule is the domain's (`summariseDailyCollections`); the names are read after the
 * transaction has closed, in one batched call.
 */
export class DailyCollectionsService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly names: CollectorNames,
  ) {}

  async summary(
    actor: Actor,
    propertyId: string,
    query: DailyCollectionsQuery,
    meta: RequestMeta,
  ): R<DailyCollectionsDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, { type: 'collections' });
    if (!e.ok) return e;
    const hit = await this.d.numberLookups.hit(
      `collections-daily:${e.value.tenantId}:${actor.userId}`,
      DAILY_COLLECTIONS_PER_MINUTE,
      60,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many collection summaries; try again later', [
          { window: '1m', limit: DAILY_COLLECTIONS_PER_MINUTE },
        ]),
      );
    const timeZone = e.value.timezone;
    const date = query.date ?? localDateInZone(this.d.clock.now(), timeZone);
    const facts = await this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, (tx) =>
      tx.collections.dayFacts(date, timeZone),
    );
    const summary = summariseDailyCollections({ date, timeZone, payments: facts });
    // A stored fact the rule cannot place (a cancelled receipt of a payment neither bounced nor reversed) is a broken
    // invariant of the books, never an answer.
    if (!summary.ok) throw new Error(`daily collections: ${summary.error.code}: ${summary.error.message}`);
    const s = summary.value;
    const staffIds = s.byCollector.flatMap((c) => (c.collector.kind === 'staff' ? [c.collector.userId] : []));
    const names =
      staffIds.length > 0 ? await this.names.collectorNames(e.value.tenantId, staffIds) : new Map<string, string>();
    const collector = (c: CollectorRef): CollectorDto =>
      c.kind === 'staff'
        ? { kind: 'staff', userId: c.userId, displayName: names.get(c.userId) ?? null }
        : { kind: c.kind, userId: null, displayName: null };
    return ok({
      propertyId,
      date: s.date,
      timezone: timeZone,
      currency: 'INR',
      totals: figuresDto(s.totals),
      byMode: s.byMode.map((m) => ({ mode: m.mode, ...figuresDto(m) })),
      byCollector: s.byCollector.map((c) => ({ collector: collector(c.collector), ...figuresDto(c) })),
      cells: s.cells.map((c) => ({ mode: c.mode, collector: collector(c.collector), ...figuresDto(c) })),
      reversals: s.reversals.map((l) => ({
        paymentId: l.paymentId,
        mode: l.mode,
        collector: collector(l.collector),
        cause: l.cause,
        amountMinor: toMinor(l.amountMinor),
      })),
      pending: s.pendingLines.map((l) => ({
        paymentId: l.paymentId,
        mode: l.mode,
        collector: collector(l.collector),
        amountMinor: toMinor(l.amountMinor),
      })),
    });
  }
}
