/** System roles (BRD section 4). Custom roles are R2 (IAM-11). */
export const Roles = [
  'PLATFORM_ADMIN',
  'TENANT_ADMIN',
  'PROPERTY_MANAGER',
  'ACCOUNTANT',
  'FRONT_DESK',
  'AUDITOR',
  'CONSUMER',
] as const;
export type Role = (typeof Roles)[number];

/** Roles that exist inside a tenant (everything except PLATFORM_ADMIN). */
export const TenantRoles = Roles.filter((r) => r !== 'PLATFORM_ADMIN') as Exclude<Role, 'PLATFORM_ADMIN'>[];
export type TenantRole = Exclude<Role, 'PLATFORM_ADMIN'>;

export const StaffRoles: readonly TenantRole[] = [
  'TENANT_ADMIN',
  'PROPERTY_MANAGER',
  'ACCOUNTANT',
  'FRONT_DESK',
  'AUDITOR',
];

/** TENANT_ADMIN grants cover every property of the tenant; all other tenant roles are per property. */
export const isTenantWideRole = (role: TenantRole): boolean => role === 'TENANT_ADMIN';

export const isRole = (v: unknown): v is Role => typeof v === 'string' && (Roles as readonly string[]).includes(v);
export const isTenantRole = (v: unknown): v is TenantRole => isRole(v) && v !== 'PLATFORM_ADMIN';

/**
 * Seniority for "below own level" (section 4: a property manager creates staff below their level).
 * Higher number = more senior. CONSUMER is not staff.
 */
export const RoleRank: Readonly<Record<TenantRole, number>> = {
  TENANT_ADMIN: 50,
  PROPERTY_MANAGER: 40,
  ACCOUNTANT: 30,
  FRONT_DESK: 20,
  AUDITOR: 20,
  CONSUMER: 0,
};
