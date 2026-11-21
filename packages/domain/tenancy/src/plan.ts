import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** Plan limits (section 5, ORG-06). null = unlimited. Placeholder tiers until Q-02 is answered (OQ-24). */
export interface PlanLimits {
  readonly properties: number | null;
  readonly units: number | null;
  readonly members: number | null;
  readonly staffUsers: number | null;
  readonly monthlyNotifications: number | null;
}
export type LimitKind = keyof PlanLimits;

export interface Plan {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly limits: PlanLimits;
  readonly enabledChannels: readonly string[];
}

export type Usage = Readonly<Record<LimitKind, number>>;

export const PLAN_LIMIT_REACHED = 'PLAN_LIMIT_REACHED';

/**
 * ORG-06: creating one more `kind` beyond the limit fails with PLAN_LIMIT_REACHED (422).
 * `current` is the count before the create. Monthly notifications are metered, never blocking
 * transactional messages (BR-COM-06) — callers handle that kind separately.
 */
export function checkPlanLimit(
  limits: PlanLimits,
  kind: LimitKind,
  current: number,
  adding = 1,
): Result<true, DomainError> {
  const limit = limits[kind];
  if (limit === null || current + adding <= limit) return ok(true);
  return err(
    domainError(PLAN_LIMIT_REACHED, `Your plan allows ${limit} ${describe(kind)}; upgrade the plan to add more`, [
      { limit: kind, max: limit, current },
    ]),
  );
}

const describe = (k: LimitKind) =>
  ({
    properties: 'properties',
    units: 'units',
    members: 'members',
    staffUsers: 'staff users',
    monthlyNotifications: 'notifications a month',
  })[k];

export function validatePlanLimits(v: unknown): v is PlanLimits {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (['properties', 'units', 'members', 'staffUsers', 'monthlyNotifications'] as const).every(
    (k) => o[k] === null || (typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) >= 0),
  );
}
