import type { Actor } from './authorize';
import { roleHasPermission, type Permission, type Qualifier } from './permissions';
import { isTenantWideRole } from './roles';

/** Where (and how restricted) a permission applies for an actor in one tenant. */
export interface PermissionScope {
  /** Tenant-wide grant carrying the permission (TENANT_ADMIN), or null. */
  readonly tenantWide: { readonly qualifiers: ReadonlySet<Qualifier>; readonly unrestricted: boolean } | null;
  /** Per property: only properties where a grant actually carries the permission (M1). */
  readonly properties: ReadonlyArray<{
    readonly propertyId: string;
    readonly qualifiers: ReadonlySet<Qualifier>;
    readonly unrestricted: boolean;
  }>;
}

/**
 * Property scope derived ONLY from grants that hold `permission` — never from unrelated grants the
 * actor has elsewhere — and qualifiers resolved per property (BR-ACC-01, IAM-05).
 */
export function permissionScope(actor: Actor, tenantId: string, permission: Permission): PermissionScope {
  if (actor.activeTenantId !== tenantId) return { tenantWide: null, properties: [] };
  const holding = actor.grants
    .filter((g) => g.tenantId === tenantId)
    .map((g) => ({ g, p: roleHasPermission(g.role, permission) }))
    .filter((x): x is { g: (typeof actor.grants)[number]; p: NonNullable<typeof x.p> } => x.p !== undefined);
  const merge = (list: typeof holding) => {
    const unrestricted = list.some((x) => x.p.qualifier === null);
    return {
      unrestricted,
      qualifiers: unrestricted ? new Set<Qualifier>() : new Set(list.map((x) => x.p.qualifier as Qualifier)),
    };
  };
  const wide = holding.filter((x) => isTenantWideRole(x.g.role) && x.g.propertyId === null);
  const byProperty = new Map<string, typeof holding>();
  for (const x of holding)
    if (x.g.propertyId) byProperty.set(x.g.propertyId, [...(byProperty.get(x.g.propertyId) ?? []), x]);
  return {
    tenantWide: wide.length ? merge(wide) : null,
    properties: [...byProperty.entries()].map(([propertyId, list]) => ({ propertyId, ...merge(list) })),
  };
}

/** Property ids where the permission applies; null = all properties (tenant-wide). */
export function propertyIdsWith(
  actor: Actor,
  tenantId: string,
  permission: Permission,
  opts: { unrestrictedOnly?: boolean; excludeQualifiers?: readonly Qualifier[] } = {},
): string[] | null {
  const s = permissionScope(actor, tenantId, permission);
  const usable = (x: { unrestricted: boolean; qualifiers: ReadonlySet<Qualifier> }) =>
    x.unrestricted || (!opts.unrestrictedOnly && !(opts.excludeQualifiers ?? []).some((q) => x.qualifiers.has(q)));
  if (s.tenantWide && usable(s.tenantWide)) return null;
  return s.properties.filter(usable).map((p) => p.propertyId);
}
