import { appError, AppErrorCodes, SYSTEM_ACTOR_ID, type RequestMeta } from '@propsquare/application-kernel';
import type { Actor, DomainError, LocalDate, Result } from '@propsquare/shared-kernel';
import type { IdempotentResponse } from '@propsquare/application-kernel';
import { InvoiceRunService, type IdemKey } from './invoice-runs';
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

