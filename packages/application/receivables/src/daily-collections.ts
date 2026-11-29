import { appError, AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import {
  MAX_COLLECTION_LINES,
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
import { RECONCILIATION_MISMATCH_ALERT } from './reconciliation';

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

/** NFR-13 (architect m5): where a broken invariant of the books is raised (bound to the LoggingAlertSink). */
export interface CollectionsAlertSink {
  alert(name: string, attrs: Readonly<Record<string, unknown>>): void;
}

export interface CollectionFiguresDto {
  readonly collected: CollectionAmountDto;
  /** OQ-167: the cheques inside collected. */
  readonly subjectToRealisation: CollectionAmountDto;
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
  /**
   * I5 slice 9 fix (PAY-09, PAY-10, OQ-08, owner ruling R4): the convenience fees payers bore on the day's online captures, their own
   * line outside collected (never allocated, never advance). Present only while `pay.convenience_fee` is on and for the
   * unrestricted readers (front desk's own bucket holds no online payment); absent otherwise, so the answer is as before.
   */
  readonly convenienceFees?: { readonly count: number; readonly amountMinor: number };
}

export interface DailyCollectionsQuery {
  /** The property-local day; today in the property's time zone when omitted (BR-MNY-06). */
  readonly date?: LocalDate | undefined;
}

const amount = (a: CollectionAmount): CollectionAmountDto => ({ count: a.count, amountMinor: toMinor(a.amountMinor) });
const figuresDto = (f: CollectionFigures): CollectionFiguresDto => ({
  collected: amount(f.collected),
  subjectToRealisation: amount(f.subjectToRealisation),
  reversed: amount(f.reversed),
  netMinor: toMinor(f.netMinor),
  pending: amount(f.pending),
});

/**
 * PAY-10 (OQ-99): the daily collection summary of a property, for cash handover. Permission (OQ-168, owner ruling 2026-11-28):
 * `collections:read`, held unrestricted by the payment readers (tenant admin, property manager, accountant, auditor) and as
 * `own_collections` by front desk, who sees its own collector bucket only (the totals from its own rows; no other collector,
 * no gateway, no other's pending or reversal line); the consumer holds none. The facts are read in one statement inside one
 * transaction under the property's RLS scope; the rule is the domain's (`summariseDailyCollections`); the names are read
 * after the transaction has closed, in one batched call, and a failing name read leaves the names null (m6).
 */
export class DailyCollectionsService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly names: CollectorNames,
    private readonly alerts: CollectionsAlertSink,
  ) {}

  async summary(
    actor: Actor,
    propertyId: string,
    query: DailyCollectionsQuery,
    meta: RequestMeta,
  ): R<DailyCollectionsDto> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'collections:read',
      meta,
      { type: 'collections' },
      'own_collections',
    );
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
    // R4: the fee line is read in the same transaction as the facts, only while the fee flag is on (read before it opens).
    const withFees = e.value.unrestricted && (await this.d.flags.isEnabled(e.value.tenantId, 'pay.convenience_fee'));
    const { facts, fees } = await this.d.uow.run(
      { tenantId: e.value.tenantId, propertyId, userId: actor.userId },
      async (tx) => ({
        facts: await tx.collections.dayFacts(date, timeZone),
        fees:
          withFees && tx.collections.dayConvenienceFees
            ? await tx.collections.dayConvenienceFees(date, timeZone)
            : withFees
              ? { count: 0, amountMinor: 0n }
              : null,
      }),
    );
    const summary = summariseDailyCollections({
      date,
      timeZone,
      payments: facts,
      // OQ-168: a self-scoped grant (front desk) summarises the actor's own collections only.
      collector: e.value.unrestricted ? undefined : actor.userId,
    });
    if (!summary.ok) {
      // m7: a day with more lines than one summary lists is refused with its documented code (422).
      if (summary.error.code === 'COLLECTION_LINES_LIMIT')
        return err(
          appError(
            AppErrorCodes.COLLECTION_LINES_LIMIT,
            'The day has more reversal or pending lines than one summary lists',
            [{ limit: MAX_COLLECTION_LINES }],
          ),
        );
      // m5 / NFR-13: a stored fact the rule cannot place (a cancelled receipt of a payment neither bounced nor reversed, an
      // unknown mode, a broken wait history) is a broken invariant of the books: alerted, never answered (fails closed).
      this.alerts.alert(RECONCILIATION_MISMATCH_ALERT, {
        source: 'daily_collections',
        tenantId: e.value.tenantId,
        propertyId,
        date,
        code: summary.error.code,
      });
      throw new Error(`daily collections: ${summary.error.code}: ${summary.error.message}`);
    }
    const s = summary.value;
    const staffIds = s.byCollector.flatMap((c) => (c.collector.kind === 'staff' ? [c.collector.userId] : []));
    // m6: the names are display only; a failing read degrades to null names rather than failing the figures.
    const names =
      staffIds.length > 0
        ? await this.names.collectorNames(e.value.tenantId, staffIds).catch(() => new Map<string, string>())
        : new Map<string, string>();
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
      ...(fees ? { convenienceFees: { count: fees.count, amountMinor: toMinor(fees.amountMinor) } } : {}),
    });
  }
}
