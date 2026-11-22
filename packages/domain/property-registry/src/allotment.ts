import { domainError, err, ErrorCodes, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { invalid, Issues } from './issues';

/** PRK-05/PRK-08: how an allotment came to exist. */
export const AllotmentSources = ['manual', 'draw', 'import', 'swap', 'transfer'] as const;
export type AllotmentSource = (typeof AllotmentSources)[number];

/** One space ↔ flat link over time. At most one row per space has `releasedAt` null (BR-PRK-01). */
export interface Allotment {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly spaceUnitId: string;
  readonly unitId: string;
  readonly drawRunId: string | null;
  readonly source: AllotmentSource;
  readonly reason: string | null;
  readonly allottedAt: Date;
  readonly releasedAt: Date | null;
  readonly releaseReason: string | null;
  readonly version: number;
}

export interface AllotmentScope {
  readonly tenantId: string;
  readonly propertyId: string;
  /** Id source (injected); domain code never generates ids itself. */
  readonly newId: () => string;
}

export interface AllotmentInput {
  readonly spaceUnitId: string;
  readonly unitId: string;
  readonly source: AllotmentSource;
  readonly reason: string | null;
  readonly drawRunId?: string | null;
}

const REASON_MAX = 300;

function reasonIssue(reason: string | null | undefined): DomainError | null {
  if (typeof reason !== 'string' || reason.trim() === '') return invalid('reason', 'is required');
  if (reason.trim().length > REASON_MAX) return invalid('reason', `is at most ${REASON_MAX} characters`);
  return null;
}

/** PRK-05: a new active allotment. The caller has already validated the space (validateManualAllotment). */
export function createAllotment(
  scope: AllotmentScope,
  input: AllotmentInput,
  at: Date,
): Result<Allotment, DomainError> {
  const issues = new Issues();
  if (!input.spaceUnitId) issues.add('spaceUnitId', 'is required');
  if (!input.unitId) issues.add('unitId', 'is required');
  if (!(AllotmentSources as readonly string[]).includes(input.source)) issues.add('source', 'is not a known source');
  if (input.source === 'swap' || input.source === 'transfer') {
    const r = reasonIssue(input.reason);
    if (r) issues.add('reason', 'is required for swaps and transfers');
  } else if (input.reason !== null && input.reason !== undefined && input.reason.trim().length > REASON_MAX) {
    issues.add('reason', `is at most ${REASON_MAX} characters`);
  }
  return issues.result({
    id: scope.newId(),
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    spaceUnitId: input.spaceUnitId,
    unitId: input.unitId,
    drawRunId: input.drawRunId ?? null,
    source: input.source,
    reason: input.reason?.trim() ?? null,
    allottedAt: at,
    releasedAt: null,
    releaseReason: null,
    version: 1,
  });
}

/** PRK-08: release an active allotment with a reason. */
export function releaseAllotment(a: Allotment, reason: string, at: Date): Result<Allotment, DomainError> {
  if (a.releasedAt !== null) return err(domainError(ErrorCodes.INVALID_STATE, 'The allotment is already released'));
  const r = reasonIssue(reason);
  if (r) return err(r);
  return ok({ ...a, releasedAt: at, releaseReason: reason.trim(), version: a.version + 1 });
}

/**
 * PRK-08: swap the flats of two active allotments. Both old rows are closed and two new rows are
 * opened, so the history keeps who held which space when. Returns [closedA, closedB, newA, newB].
 */
export function swapAllotments(
  scope: AllotmentScope,
  a: Allotment,
  b: Allotment,
  reason: string,
  at: Date,
): Result<[Allotment, Allotment, Allotment, Allotment], DomainError> {
  if (a.id === b.id) return err(invalid('allotmentIds', 'must name two different allotments'));
  if (a.releasedAt !== null || b.releasedAt !== null)
    return err(domainError(ErrorCodes.INVALID_STATE, 'Only active allotments can be swapped'));
  const r = reasonIssue(reason);
  if (r) return err(r);
  const closedA = { ...a, releasedAt: at, releaseReason: 'swap', version: a.version + 1 };
  const closedB = { ...b, releasedAt: at, releaseReason: 'swap', version: b.version + 1 };
  const newA = createAllotment(scope, { spaceUnitId: a.spaceUnitId, unitId: b.unitId, source: 'swap', reason }, at);
  const newB = createAllotment(scope, { spaceUnitId: b.spaceUnitId, unitId: a.unitId, source: 'swap', reason }, at);
  if (!newA.ok) return newA;
  if (!newB.ok) return newB;
  return ok([closedA, closedB, newA.value, newB.value]);
}
