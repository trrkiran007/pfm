import type { TenantRole } from './roles';

/**
 * Permission matrix (BRD section 4, MVP). C = create, R = read, U = update, D = delete/cancel.
 * Qualifiers narrow a grant and are enforced by the owning use case:
 *  - own:                only records linked to the user's units or memberships
 *  - below_own_level:    only staff roles ranked below the actor's (RoleRank)
 *  - cash_within_limit:  front-desk cash entries within the property limit (BR-PAY-07)
 *  - finance_events_only / bookings_only: read subset
 *  - own_profile:        the consumer's own member profile
 *  - own_collections:    the actor's own collector bucket of the daily collection summary (front desk, OQ-168)
 */
export const Resources = [
  'tenant.settings',
  'property',
  'staff',
  'structure',
  'member',
  'amenity',
  'booking',
  'fee_plan',
  'invoice',
  'payment',
  'payment.reversal',
  'receipt',
  'announcement',
  'report',
  'audit',
  'billing_setup',
  'payment_settings',
  'collections',
  // I5 slice 9 fix (RCT-07, owner ruling R3 2026-11-29): a duplicate copy of a receipt (re-print or re-send). Appended.
  'receipt.copy',
  // I6 slice 8 fix (BKG-12, OQ-299, owner ruling R34 2026-12-04): deducting from or forfeiting a booking deposit. Appended.
  'booking.deposit_deduction',
  // I7 slice 1 fix (COM-05, OQ-351, owner ruling R9 2026-12-10): notification templates, no longer borrowing announcement. Appended.
  'notification_template',
  // I7 slice 3 fix (COM-07, OQ-368, owner ruling R24 2026-12-12): the delivery log (messages and their events). Appended.
  'notification_message',
  // I7 slice 6 fix (COM-03, OQ-408, owner ruling R43 2026-12-14): the dues reminder schedule, no longer borrowing invoice:update.
  'notification_rule',
] as const;
export type Resource = (typeof Resources)[number];

export type Action = 'create' | 'read' | 'update' | 'delete' | 'approve' | 'request';
export type Permission = `${Resource}:${Action}`;
export type Qualifier =
  | 'own'
  | 'below_own_level'
  | 'cash_within_limit'
  | 'finance_events_only'
  | 'bookings_only'
  | 'own_profile'
  | 'own_collections';

/** Platform-level permissions held only by PLATFORM_ADMIN (no tenant data, ADR-0012). */
export const PlatformPermissions = [
  'platform.tenant:create',
  'platform.tenant:read',
  'platform.tenant:update',
  'platform.plan:read',
  'platform.template:read',
  'platform.feature_flag:read',
  'platform.feature_flag:update',
  'platform.health:read',
  // I7 slice 1 (COM-15, OQ-334): the WhatsApp template mappings, managed centrally. Appended.
  'platform.messaging:read',
  'platform.messaging:update',
] as const;
export type PlatformPermission = (typeof PlatformPermissions)[number];

type Cell = string; // e.g. 'CRUD', 'RU', 'R own', 'C cash_within_limit', '' (none)
type Row = Readonly<Record<TenantRole, Cell>>;

const LETTER: Record<string, Action> = { C: 'create', R: 'read', U: 'update', D: 'delete' };

// Columns: TENANT_ADMIN, PROPERTY_MANAGER, ACCOUNTANT, FRONT_DESK, AUDITOR, CONSUMER.
const MATRIX: Readonly<Record<Resource, Row>> = {
  'tenant.settings': {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'R',
    FRONT_DESK: '',
    AUDITOR: '',
    CONSUMER: '',
  },
  property: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'RU',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: 'R own',
  },
  staff: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRU below_own_level',
    ACCOUNTANT: 'R',
    FRONT_DESK: '',
    AUDITOR: 'R',
    CONSUMER: '',
  },
  structure: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRUD',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: 'R own',
  },
  member: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRUD',
    ACCOUNTANT: 'RU',
    FRONT_DESK: 'CRU',
    AUDITOR: 'R',
    CONSUMER: 'RU own_profile',
  },
  amenity: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRUD',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: 'R',
  },
  booking: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRUD',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'CRUD',
    AUDITOR: 'R',
    CONSUMER: 'CRD own',
  },
  fee_plan: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRUD',
    ACCOUNTANT: 'CRUD',
    FRONT_DESK: '',
    AUDITOR: 'R',
    CONSUMER: '',
  },
  invoice: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRU',
    ACCOUNTANT: 'CRUD',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: 'R own',
  },
  payment: {
    TENANT_ADMIN: 'CRU',
    PROPERTY_MANAGER: 'CRU',
    ACCOUNTANT: 'CRU',
    FRONT_DESK: 'C cash_within_limit',
    AUDITOR: 'R',
    CONSUMER: 'C own',
  },
  'payment.reversal': {
    TENANT_ADMIN: 'CRU',
    PROPERTY_MANAGER: 'approve',
    ACCOUNTANT: 'request',
    FRONT_DESK: '',
    AUDITOR: 'R',
    CONSUMER: '',
  },
  receipt: {
    TENANT_ADMIN: 'R',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: 'R own',
  },
  announcement: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'CRUD',
    ACCOUNTANT: 'CR',
    FRONT_DESK: 'CR',
    AUDITOR: 'R',
    CONSUMER: 'R',
  },
  report: {
    TENANT_ADMIN: 'R',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R bookings_only',
    AUDITOR: 'R',
    CONSUMER: '',
  },
  audit: {
    TENANT_ADMIN: 'R',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'R finance_events_only',
    FRONT_DESK: '',
    AUDITOR: 'R',
    CONSUMER: '',
  }, // OQ-73 (I4): collecting entity writes are tenant admin only (the receivables use case checks the role);
  // series and billing settings: tenant admin and accountant; property manager and auditor read.
  billing_setup: {
    TENANT_ADMIN: 'CRUD',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'RU',
    FRONT_DESK: '',
    AUDITOR: 'R',
    CONSUMER: '',
  }, // I5 slice 1 (OQ-110, proposed): payment settings (PAY-02, BR-PAY-06/07) are changed by tenant admin and property manager;
  // the accountant reads them. Not a BRD matrix row; owner to ratify.
  payment_settings: {
    TENANT_ADMIN: 'RU',
    PROPERTY_MANAGER: 'RU',
    ACCOUNTANT: 'R',
    FRONT_DESK: '',
    AUDITOR: 'R',
    CONSUMER: '',
  }, // I5 slice 7 fix (PAY-10, OQ-168, owner ruling 2026-11-28): the daily collection summary for cash handover. The payment
  // readers read it whole; front desk reads its own collector bucket only (the use case keeps that bucket). payment:read is
  // not widened.
  collections: {
    TENANT_ADMIN: 'R',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R own_collections',
    AUDITOR: 'R',
    CONSUMER: '',
  }, // I5 slice 9 fix (RCT-07, owner ruling R3 2026-11-29): the staff roles that act on receipts make a duplicate copy (re-print or
  // re-send); the auditor reads receipts and their copies (receipt:read) and makes none; the consumer re-downloads their own
  // receipt (unchanged) and makes no copy.
  'receipt.copy': {
    TENANT_ADMIN: 'C',
    PROPERTY_MANAGER: 'C',
    ACCOUNTANT: 'C',
    FRONT_DESK: 'C',
    AUDITOR: '',
    CONSUMER: '',
  }, // I6 slice 8 fix (BKG-12, OQ-299, owner ruling R34 2026-12-04): only the tenant admin and the property manager deduct from or
  // forfeit a booking deposit (released below held); front desk, with booking:update, releases in full only. Checked by the
  // bookings use case after the decision, so a release in full needs booking:update alone.
  'booking.deposit_deduction': {
    TENANT_ADMIN: 'U',
    PROPERTY_MANAGER: 'U',
    ACCOUNTANT: '',
    FRONT_DESK: '',
    AUDITOR: '',
    CONSUMER: '',
  }, // I7 slice 1 fix (COM-05, OQ-351, owner ruling R9 2026-12-10): the tenant admin and the property manager read and edit the
  // notification templates (edit, reset, preview, test send); the other staff roles read them; the consumer has none.
  notification_template: {
    TENANT_ADMIN: 'RU',
    PROPERTY_MANAGER: 'RU',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: '',
  }, // I7 slice 3 fix (COM-07, OQ-368, owner ruling R24 2026-12-12): every staff role reads the delivery log; the consumer has
  // none; nobody writes it (only the system records messages).
  notification_message: {
    TENANT_ADMIN: 'R',
    PROPERTY_MANAGER: 'R',
    ACCOUNTANT: 'R',
    FRONT_DESK: 'R',
    AUDITOR: 'R',
    CONSUMER: '',
  },
  // I7 slice 6 fix (COM-03, OQ-408, owner ruling R43): exactly the roles that held invoice:update unrestricted. Appended.
  notification_rule: {
    TENANT_ADMIN: 'RU',
    PROPERTY_MANAGER: 'RU',
    ACCOUNTANT: 'RU',
    FRONT_DESK: '',
    AUDITOR: '',
    CONSUMER: '',
  },
};

export interface PermissionGrant {
  readonly permission: Permission;
  readonly qualifier: Qualifier | null;
}

function parseCell(resource: Resource, cell: Cell): PermissionGrant[] {
  const [letters = '', qualifier] = cell.trim().split(/\s+/, 2);
  if (!letters) return [];
  const q = (qualifier ?? null) as Qualifier | null;
  if (letters === 'approve' || letters === 'request') return [{ permission: `${resource}:${letters}`, qualifier: q }];
  return [...letters].map((ch) => {
    const action = LETTER[ch];
    if (!action) throw new Error(`bad matrix cell ${resource}: ${cell}`);
    return { permission: `${resource}:${action}` as Permission, qualifier: q };
  });
}

const BY_ROLE: ReadonlyMap<TenantRole, readonly PermissionGrant[]> = new Map(
  (['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const).map((role) => [
    role,
    Object.freeze((Object.keys(MATRIX) as Resource[]).flatMap((res) => parseCell(res, MATRIX[res][role]))),
  ]),
);

/** Every permission (with qualifier) a tenant role carries. */
export function permissionsOf(role: TenantRole): readonly PermissionGrant[] {
  return BY_ROLE.get(role) ?? [];
}

export function roleHasPermission(role: TenantRole, permission: Permission): PermissionGrant | undefined {
  return permissionsOf(role).find((g) => g.permission === permission);
}
