import {
  appError,
  AppErrorCodes,
  SYSTEM_ACTOR_ID,
  systemRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { localDateInZone, type Actor, type DomainError, type LocalDate, type Result } from '@propsquare/shared-kernel';
import { billingPeriodContaining, ReceivablesErrorCodes } from '@propsquare/domain-receivables';
import type { IdempotentResponse } from '@propsquare/application-kernel';
import { InvoiceRunService, type IdemKey } from './invoice-runs';
import type { RunPreviewInput } from './invoice-runs';

/** I4 slice 6 (R-01): the nightly reconciliation is actor-less too, so it is reached through this subpath only. */
export { InvoiceReconciliation, type PropertyReconciliation, type ReconciliationAlertSink } from './reconciliation';
import type { InvoiceRunDto } from './dto';
import { OnlinePaymentEngine, type SweepSummary } from './online-engine';
import type { ReceiptTokenIssuer } from './payments';
import type { GatewayEventOutcome, GatewayMonitor, PaymentGateway, ReceivablesDeps } from './ports';
export type { SweepSummary } from './online-engine';

/**
 * I4 slice 5 (R3, CLAUDE.md section 5 and 9): the actor-less entry point of the scheduler's planning and posting (Slice 6).
 * It takes an explicit tenant and property, runs as the system actor (every audit row is of the `system` kind), and is
 * reached only from the worker's composition root. It is not exported from the package index: apps/api cannot import it
 * (the boundary test in apps/api/src/composition/system-boundary.test.ts). The permission checks of the use cases run
 * under the system grant, so the property, its module and its archive status are still checked on every call.
 */
export class InvoiceRunSystemEntry {
  private readonly runs: InvoiceRunService;

  constructor(private readonly d: ReceivablesDeps) {
    this.runs = new InvoiceRunService(d);
  }

  private meta(requestId: string): RequestMeta {
    return { requestId, ip: null, userAgent: null };
  }

  /**
   * Plans the recurring run of a period (the scheduler's preview). Idempotent per property and period: a second scheduled
   * preview of the same period answers the first run (BR-BIL-01, ADR-0007).
   */
  previewRecurring(
    tenantId: string,
    propertyId: string,
    period: LocalDate,
    requestId: string,
  ): Promise<Result<IdempotentResponse<InvoiceRunDto>, DomainError>> {
    const idem: IdemKey = { key: `system-preview:${propertyId}:${period}`, requestHash: `system-preview:${period}` };
    return this.runs.preview(
      systemActorOf(tenantId, propertyId),
      propertyId,
      { kind: 'recurring', period },
      idem,
      this.meta(requestId),
    );
  }

  /** Posts a previewed run (or resumes a failed one through the request path of the use case, BIL-05). */
  async postRun(
    tenantId: string,
    propertyId: string,
    runId: string,
    requestId: string,
  ): Promise<Result<IdempotentResponse<InvoiceRunDto>, DomainError>> {
    const run = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) => tx.runs.get(runId));
    if (!run) return { ok: false, error: appError(AppErrorCodes.NOT_FOUND, 'Not found') };
    return this.runs.post(
      systemActorOf(tenantId, propertyId),
      propertyId,
      runId,
      run.version,
      { key: `system-post:${runId}:${run.version}`, requestHash: `system-post:${runId}` },
      this.meta(requestId),
    );
  }
}

/**
 * m8 (BIL-06): the scheduler's planning of a recurring run, awaiting approval or previewed. The option lives here and not on
 * the public InvoiceRunService.preview, so no API or other caller can plan a run awaiting approval.
 */
class SchedulerRunPlanner extends InvoiceRunService {
  plan(
    actor: Actor,
    propertyId: string,
    input: RunPreviewInput,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
    awaitingApproval: boolean,
  ): ReturnType<InvoiceRunService['preview']> {
    return this.planRun(actor, propertyId, input, idem, meta, { awaitingApproval });
  }
}

/** What the scheduler did for one property of one slot (BIL-06). Stable words and codes; ids only. */
export type ScheduledOutcome =
  'not_due' | 'existing' | 'awaiting_approval' | 'posting' | 'archived' | 'refused' | 'failed';

export interface ScheduledRun {
  readonly propertyId: string;
  readonly outcome: ScheduledOutcome;
  readonly runId: string | null;
  /** The stable code of a refusal or a failure (OQ-89); null otherwise. */
  readonly code: string | null;
}

/** The refusals a later slot can resolve by itself (OQ-89, O1): the slot fails so the queue retries it. */
export const RETRYABLE_RUN_REFUSALS: ReadonlySet<string> = new Set([
  'PREVIEW_STALE',
  'VERSION_CONFLICT',
  ReceivablesErrorCodes.RUN_NOT_DUE,
  ReceivablesErrorCodes.ENTITY_CHANGE_PENDING,
]);

/** The alert name of a refused or failed property of the slot (NFR-13, ids and codes only). */
export const RUN_REFUSED_ALERT = 'receivables_invoice_run_refused';

/**
 * O1 / M3 (OQ-89): the slot of one tenant failed for some properties. Carries the property ids and the stable codes only,
 * never a message of the failure. Thrown after every property was processed, so one property never stops the others.
 */
export class InvoiceRunSlotError extends Error {
  constructor(
    readonly tenantId: string,
    readonly failures: readonly { readonly propertyId: string; readonly code: string }[],
  ) {
    super(
      `invoice-run slot of tenant ${tenantId} did not complete for ${failures.length} propert${failures.length === 1 ? 'y' : 'ies'}: ` +
        failures.map((f) => `${f.propertyId}:${f.code}`).join(', '),
    );
    this.name = 'InvoiceRunSlotError';
  }
}

/** The alert sink of the scheduler (NFR-13): the name and the ids and codes only. */
export interface SchedulerAlertSink {
  alert(name: string, attrs: Record<string, string | number>): void;
}

/**
 * I4 slice 6 (BIL-06, CLAUDE.md section 5, OQ-90): the scheduler of recurring runs. The tenant slot enumerates the tenant's
 * properties with billing set up and runs each one in isolation: a property whose invoice day is today in its own timezone
 * gets one recurring run of the period (idempotent: a fire, a redelivery or a second replica creates nothing more). It awaits approval (wait_for_approval) or posts (auto_post),
 * and auto-post posts only a run the scheduler created itself (O2). Every refusal is an outcome with its stable code, an
 * alert per property, and a retryable one fails the slot after all properties were processed. Every call names its tenant
 * and property and runs under the system grant.
 */
export class InvoiceRunScheduler {
  private readonly runs: InvoiceRunService;
  private readonly planner: SchedulerRunPlanner;

  constructor(
    private readonly d: ReceivablesDeps,
    private readonly alerts?: SchedulerAlertSink,
  ) {
    this.runs = new InvoiceRunService(d);
    this.planner = new SchedulerRunPlanner(d);
  }

  /**
   * The tenant slot: every property runs; a property that throws is recorded and the others still run. Refusals raise an alert
   * per property; the slot throws InvoiceRunSlotError at the end when a property failed or was refused for a retryable code.
   */
  async runTenant(tenantId: string, requestId: string): Promise<ScheduledRun[]> {
    const propertyIds = await this.d.uow.billingPropertyIds(tenantId);
    const out: ScheduledRun[] = [];
    for (const propertyId of propertyIds) {
      let run: ScheduledRun;
      try {
        run = await this.runProperty(tenantId, propertyId, requestId);
      } catch {
        run = { propertyId, outcome: 'failed', runId: null, code: 'UNEXPECTED' };
      }
      out.push(run);
      if (run.outcome === 'refused' || run.outcome === 'failed')
        this.alerts?.alert(RUN_REFUSED_ALERT, { tenantId, propertyId, code: run.code ?? 'UNEXPECTED' });
    }
    const retry = out.filter(
      (r) => r.outcome === 'failed' || (r.outcome === 'refused' && RETRYABLE_RUN_REFUSALS.has(r.code ?? '')),
    );
    if (retry.length > 0)
      throw new InvoiceRunSlotError(
        tenantId,
        retry.map((r) => ({ propertyId: r.propertyId, code: r.code ?? 'UNEXPECTED' })),
      );
    return out;
  }

  /** The unit of the slot for one property: the due check on the property's local day, then preview and post or wait. */
  async runProperty(tenantId: string, propertyId: string, requestId: string): Promise<ScheduledRun> {
    const property = await this.d.properties.find(tenantId, propertyId);
    if (!property) return refused(propertyId, 'NOT_FOUND');
    if (property.archived) return { propertyId, outcome: 'archived', runId: null, code: null };
    const today = localDateInZone(this.d.clock.now(), property.timezone);
    const record = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) => tx.settings.get());
    if (!record) return { propertyId, outcome: 'not_due', runId: null, code: null };
    // O1 (OQ-89): a period is due from its invoice day to the end of the period, until a run of it exists, when its invoice day
    // passed after the billing was configured. Billing configured after the period's invoice day starts at the next period; its
    // current-period arrears come through the opening-dues import (BIL-11).
    const period = billingPeriodContaining(today, record.settings);
    if (today < period.issueDate) return { propertyId, outcome: 'not_due', runId: null, code: null };
    if (localDateInZone(record.configuredAt, property.timezone) > period.issueDate)
      return { propertyId, outcome: 'not_due', runId: null, code: null };
    const auto = record.settings.runMode === 'auto_post';
    const existing = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) =>
      tx.runs.nonDiscardedRecurringFor(period.start),
    );
    if (existing) return this.onExisting(tenantId, propertyId, existing, auto, requestId);
    // m2: the key of this plan carries the discards of the period, so a discarded run's stored answer is never replayed.
    const discards = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) =>
      tx.runs.discardedRecurringCountFor(period.start),
    );
    const previewed = await this.planner.plan(
      systemActorOf(tenantId, propertyId),
      propertyId,
      { kind: 'recurring', period: period.start },
      {
        key: `system-preview:${propertyId}:${period.start}:${discards}`,
        requestHash: `system-preview:${period.start}:${discards}`,
      },
      metaOf(requestId),
      !auto,
    );
    if (!previewed.ok) {
      // Another replica planned the period first: the slot answers that run (BR-BIL-01, RUN_EXISTS is success-equivalent).
      if (previewed.error.code === ReceivablesErrorCodes.RUN_EXISTS) {
        const won = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) =>
          tx.runs.nonDiscardedRecurringFor(period.start),
        );
        return won
          ? this.onExisting(tenantId, propertyId, won, auto, requestId)
          : { propertyId, outcome: 'existing', runId: null, code: null };
      }
      return refused(propertyId, previewed.error.code);
    }
    const run = previewed.value.body;
    if (!auto) return { propertyId, outcome: 'awaiting_approval', runId: run.id, code: null };
    return this.postOf(tenantId, propertyId, run.id, run.version, requestId);
  }

  /** BIL-05 (R-02): a run stuck in posting since before the interval gets its post request again (resume semantics). */
  async sweepStalePosting(tenantId: string, staleAfterMs: number, requestId: string): Promise<string[]> {
    const now = this.d.clock.now();
    const swept: string[] = [];
    const stale = await this.d.uow.stalePostingRuns(tenantId, new Date(now.getTime() - staleAfterMs));
    const failures: { propertyId: string; code: string }[] = [];
    for (const run of stale) {
      try {
        const res = await this.runs.resume(
          systemActorOf(tenantId, run.propertyId),
          run.propertyId,
          run.id,
          run.version,
          // A sweep is a new request each time: a duplicate post request is harmless (BIL-05), a missed one is not.
          { key: `system-sweep:${run.id}:${now.getTime()}`, requestHash: `system-sweep:${run.id}` },
          metaOf(requestId),
        );
        if (res.ok) swept.push(run.id);
        else failures.push({ propertyId: run.propertyId, code: res.error.code });
      } catch {
        failures.push({ propertyId: run.propertyId, code: 'UNEXPECTED' });
      }
    }
    for (const f of failures)
      this.alerts?.alert(RUN_REFUSED_ALERT, { tenantId, propertyId: f.propertyId, code: f.code });
    const retry = failures.filter((f) => f.code === 'UNEXPECTED' || RETRYABLE_RUN_REFUSALS.has(f.code));
    if (retry.length > 0) throw new InvoiceRunSlotError(tenantId, retry);
    return swept;
  }

  /**
   * An unfinished or posted run of the period answers the slot. Only a run the scheduler created (O2, OQ-90) is posted by
   * the auto mode; a run staff previewed or left awaiting is theirs and counts as handled.
   */
  private async onExisting(
    tenantId: string,
    propertyId: string,
    run: {
      readonly id: string;
      readonly state: string;
      readonly version: number;
      readonly createdBy: string | null;
      readonly periodStart: string | null;
    },
    auto: boolean,
    requestId: string,
  ): Promise<ScheduledRun> {
    const own = run.createdBy === SYSTEM_ACTOR_ID;
    if (auto && own && (run.state === 'previewed' || run.state === 'awaiting_approval')) {
      const posted = await this.postOf(tenantId, propertyId, run.id, run.version, requestId);
      // M2 (OQ-66): the planning changed since the scheduler's own preview: the scheduler discards its own stale run and
      // plans the period again (one attempt, with its own key), so the slot does not stop at a refusal of its own making.
      if (posted.outcome === 'refused' && posted.code === 'PREVIEW_STALE')
        return this.replanStale(tenantId, propertyId, run.id, run.version, run.periodStart, requestId);
      return posted;
    }
    if (run.state === 'awaiting_approval')
      return { propertyId, outcome: 'awaiting_approval', runId: run.id, code: null };
    return { propertyId, outcome: 'existing', runId: run.id, code: null };
  }

  /** M2: discards the scheduler's own stale run, previews its period again with an attempt key and posts that run. */
  private async replanStale(
    tenantId: string,
    propertyId: string,
    staleRunId: string,
    staleVersion: number,
    periodStart: string | null,
    requestId: string,
  ): Promise<ScheduledRun> {
    if (periodStart === null) return refused(propertyId, 'PREVIEW_STALE');
    const actor = systemActorOf(tenantId, propertyId);
    const discarded = await this.runs.discard(actor, propertyId, staleRunId, staleVersion, metaOf(requestId));
    if (!discarded.ok) return refused(propertyId, discarded.error.code);
    const again = await this.planner.plan(
      actor,
      propertyId,
      { kind: 'recurring', period: periodStart as LocalDate },
      {
        key: `system-preview:${propertyId}:${periodStart}:attempt-2`,
        requestHash: `system-preview:${periodStart}:attempt-2`,
      },
      metaOf(requestId),
      false,
    );
    if (!again.ok) return refused(propertyId, again.error.code);
    return this.postOf(tenantId, propertyId, again.value.body.id, again.value.body.version, requestId);
  }

  private async postOf(
    tenantId: string,
    propertyId: string,
    runId: string,
    version: number,
    requestId: string,
  ): Promise<ScheduledRun> {
    const posted = await this.runs.post(
      systemActorOf(tenantId, propertyId),
      propertyId,
      runId,
      version,
      { key: `system-post:${runId}:${version}`, requestHash: `system-post:${runId}` },
      metaOf(requestId),
    );
    return posted.ok
      ? { propertyId, outcome: 'posting', runId, code: null }
      : { propertyId, outcome: 'refused', runId, code: posted.error.code };
  }
}

function refused(propertyId: string, code: string): ScheduledRun {
  return { propertyId, outcome: 'refused', runId: null, code };
}

/** The system actor of the scheduler, scoped to one tenant and property (the use cases still check the property). */
function systemActorOf(tenantId: string, propertyId: string): Actor {
  return {
    userId: SYSTEM_ACTOR_ID,
    sessionId: SYSTEM_ACTOR_ID,
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
  };
}

function metaOf(requestId: string): RequestMeta {
  return { requestId, ip: null, userAgent: null };
}

/**
 * I5 slice 4 fix pass (OQ-141, OQ-143, NFR-13; ADR-0016 as reworked): the actor-less entry of online payments for the worker.
 * The backstop consumer of `receivables.gateway-event.received.v1` applies a stored event exactly as the webhook's inline fast
 * path does (one inbox row per event; a transient refusal throws, so the queue retries and dead-letters it with an alert), and
 * the sweep of orders past their window runs per tenant. Reached only from the worker's composition root.
 */
export class OnlinePaymentSystemEntry {
  private readonly engine: OnlinePaymentEngine;

  constructor(d: ReceivablesDeps, tokens: ReceiptTokenIssuer, gateway: PaymentGateway, monitor: GatewayMonitor) {
    this.engine = new OnlinePaymentEngine(d, tokens, gateway, monitor);
  }

  async applyStoredEvent(
    tenantId: string,
    propertyId: string,
    gatewayEventRowId: string,
    requestId: string,
  ): Promise<GatewayEventOutcome> {
    const scope = { tenantId, propertyId };
    const timezone = await this.engine.timezoneOf(scope);
    const applied = await this.engine.applyStored(scope, timezone, gatewayEventRowId, systemRequest(requestId));
    if (applied.processed && applied.credentialId)
      this.engine.afterApply(scope, applied.credentialId, applied, gatewayEventRowId);
    return applied.outcome;
  }

  sweepTenant(tenantId: string, requestId: string): Promise<SweepSummary> {
    return this.engine.sweepTenant(tenantId, requestId);
  }
}
