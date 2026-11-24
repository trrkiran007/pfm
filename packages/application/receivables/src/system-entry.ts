import { appError, AppErrorCodes, SYSTEM_ACTOR_ID, type RequestMeta } from '@propsquare/application-kernel';
import { localDateInZone, type Actor, type DomainError, type LocalDate, type Result } from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes, scheduledRecurringPeriod } from '@propsquare/domain-receivables';
import type { IdempotentResponse } from '@propsquare/application-kernel';
import { InvoiceRunService, type IdemKey } from './invoice-runs';

/** I4 slice 6 (R-01): the nightly reconciliation is actor-less too, so it is reached through this subpath only. */
export { InvoiceReconciliation, type PropertyReconciliation, type ReconciliationAlertSink } from './reconciliation';
import type { InvoiceRunDto } from './dto';
import type { ReceivablesDeps } from './ports';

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

  private systemActor(tenantId: string, propertyId: string): Actor {
    return {
      userId: SYSTEM_ACTOR_ID,
      sessionId: SYSTEM_ACTOR_ID,
      isPlatformAdmin: false,
      activeTenantId: tenantId,
      activePropertyId: propertyId,
      grants: [{ role: 'TENANT_ADMIN', tenantId, propertyId: null }],
    };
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
      this.systemActor(tenantId, propertyId),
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
      this.systemActor(tenantId, propertyId),
      propertyId,
      runId,
      run.version,
      { key: `system-post:${runId}:${run.version}`, requestHash: `system-post:${runId}` },
      this.meta(requestId),
    );
  }
}

/** What the scheduler did for one property of one slot (BIL-06). Stable words; ids only. */
export type ScheduledOutcome = 'not_due' | 'existing' | 'awaiting_approval' | 'posting' | 'archived' | 'refused';

export interface ScheduledRun {
  readonly propertyId: string;
  readonly outcome: ScheduledOutcome;
  readonly runId: string | null;
}

/**
 * I4 slice 6 (BIL-06, CLAUDE.md section 5): the scheduler of recurring runs. The tenant slot enumerates the tenant's
 * properties with billing set up and runs each one: a property whose invoice day is today in its own timezone gets one
 * recurring run of the period (idempotent: a fire, a redelivery or a second replica creates nothing more), which awaits
 * approval (wait_for_approval) or posts through the poster (auto_post). Every call names its tenant and property and runs
 * under the system grant; a property of another tenant is refused (404 in the use case) and writes nothing.
 */
export class InvoiceRunScheduler {
  private readonly runs: InvoiceRunService;

  constructor(private readonly d: ReceivablesDeps) {
    this.runs = new InvoiceRunService(d);
  }

  /** The tenant slot: one run per property due today; the tenant's other properties are untouched. */
  async runTenant(tenantId: string, requestId: string): Promise<ScheduledRun[]> {
    const propertyIds = await this.d.uow.billingPropertyIds(tenantId);
    const out: ScheduledRun[] = [];
    for (const propertyId of propertyIds) out.push(await this.runProperty(tenantId, propertyId, requestId));
    return out;
  }

  /** The unit of the slot for one property: the due check on the property's local day, then preview and post or wait. */
  async runProperty(tenantId: string, propertyId: string, requestId: string): Promise<ScheduledRun> {
    const property = await this.d.properties.find(tenantId, propertyId);
    if (!property) return { propertyId, outcome: 'refused', runId: null };
    if (property.archived) return { propertyId, outcome: 'archived', runId: null };
    const today = localDateInZone(this.d.clock.now(), property.timezone);
    const record = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) => tx.settings.get());
    if (!record) return { propertyId, outcome: 'not_due', runId: null };
    const period = scheduledRecurringPeriod(today, record.settings);
    if (!period) return { propertyId, outcome: 'not_due', runId: null };
    const auto = record.settings.runMode === 'auto_post';
    const existing = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) =>
      tx.runs.nonDiscardedRecurringFor(period.start),
    );
    if (existing) return this.onExisting(tenantId, propertyId, existing, auto, requestId);
    const previewed = await this.runs.preview(
      systemActorOf(tenantId, propertyId),
      propertyId,
      { kind: 'recurring', period: period.start },
      { key: `system-preview:${propertyId}:${period.start}`, requestHash: `system-preview:${period.start}` },
      metaOf(requestId),
      { awaitingApproval: !auto },
    );
    if (!previewed.ok) {
      // Another replica planned the period first: the slot answers that run (BR-BIL-01, RUN_EXISTS is success-equivalent).
      if (previewed.error.code === ReceivablesErrorCodes.RUN_EXISTS) {
        const won = await this.d.uow.snapshot({ tenantId, propertyId }, (tx) =>
          tx.runs.nonDiscardedRecurringFor(period.start),
        );
        return won
          ? this.onExisting(tenantId, propertyId, won, auto, requestId)
          : { propertyId, outcome: 'existing', runId: null };
      }
      return { propertyId, outcome: 'refused', runId: null };
    }
    const run = previewed.value.body;
    if (!auto) return { propertyId, outcome: 'awaiting_approval', runId: run.id };
    return this.postOf(tenantId, propertyId, run.id, run.version, requestId);
  }

  /** BIL-05 (R-02): a run stuck in posting since before the interval gets its post request again (resume semantics). */
  async sweepStalePosting(tenantId: string, staleAfterMs: number, requestId: string): Promise<string[]> {
    const now = this.d.clock.now();
    const swept: string[] = [];
    const stale = await this.d.uow.stalePostingRuns(tenantId, new Date(now.getTime() - staleAfterMs));
    for (const run of stale) {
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
    }
    return swept;
  }

  /** An unfinished or posted run of the period answers the slot; only an un-posted auto run is posted now (a resume). */
  private async onExisting(
    tenantId: string,
    propertyId: string,
    run: { readonly id: string; readonly state: string; readonly version: number; readonly createdBy: string | null },
    auto: boolean,
    requestId: string,
  ): Promise<ScheduledRun> {
    // O2 (OQ-90): the scheduler posts only the runs it created itself; a staff preview is left for staff and counts as handled.
    const own = run.createdBy === SYSTEM_ACTOR_ID;
    if (auto && own && (run.state === 'previewed' || run.state === 'awaiting_approval'))
      return this.postOf(tenantId, propertyId, run.id, run.version, requestId);
    if (run.state === 'awaiting_approval') return { propertyId, outcome: 'awaiting_approval', runId: run.id };
    return { propertyId, outcome: 'existing', runId: run.id };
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
    return posted.ok ? { propertyId, outcome: 'posting', runId } : { propertyId, outcome: 'refused', runId };
  }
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
