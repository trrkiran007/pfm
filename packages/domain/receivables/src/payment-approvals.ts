import {
  daysBetween,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
  RoleRank,
  type TenantRole,
} from '@propsquare/shared-kernel';

/**
 * Offline payment rules (PAY-04, BR-PAY-06, BR-PAY-07, OQ-05, OQ-07, OQ-105, OQ-106). Pure: the date, today and the settings
 * are passed in. The application decides who may record a payment (permission matrix); the domain decides which approvals a
 * payment needs and who may give them.
 */

/** PAY-04: the offline modes. `cheque` follows the cheque machine; the others the offline machine. */
export const OFFLINE_MODES = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft'] as const;
export type OfflineMode = (typeof OFFLINE_MODES)[number];

/** The approvals an offline payment or a reversal can need (OQ-07). */
export const APPROVAL_KINDS = ['cash_limit', 'backdate', 'reversal'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export interface OfflinePaymentInput {
  readonly mode: OfflineMode;
  /**
   * The recorder's role on the property, or every role they hold there. The plan uses the highest-ranked one (RoleRank;
   * review m1), so a user holding FRONT_DESK and ACCOUNTANT is planned as ACCOUNTANT.
   */
  readonly recorderRole: TenantRole | readonly TenantRole[];
  readonly amountMinor: bigint;
  readonly paymentDate: LocalDate;
  /** The property-local today (BR-MNY-06). */
  readonly today: LocalDate;
  /** BR-PAY-07 per-property limit, paise. Applies to front-desk cash only (OQ-105). */
  readonly frontDeskCashLimitMinor: bigint;
  /** BR-PAY-06 per-property limit, days. A payment dated further back needs approval. */
  readonly backdateLimitDays: number;
}

export interface OfflinePaymentPlan {
  readonly approvals: readonly ApprovalKind[];
  /** Where the payment starts: `success` (no approval), `received` (cheque, no approval) or `pending_confirmation`. */
  readonly initialState: 'success' | 'received' | 'pending_confirmation';
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/** The largest amount accepted anywhere in receivables (BR-MNY-01): 2^53-1 paise. Money is bigint (review m2). */
const MAX_MINOR = 9_007_199_254_740_991n;
const isPaise = (v: unknown, min: bigint): v is bigint => typeof v === 'bigint' && v >= min && v <= MAX_MINOR;

/**
 * Review m1 (OQ-105): the role a recorder is planned as: the highest-ranked of the roles they hold on the property (RoleRank).
 * On a rank tie the more restricted role is used, so FRONT_DESK held with AUDITOR stays FRONT_DESK. Null when none is held.
 */
export function plannedRecorderRole(roles: TenantRole | readonly TenantRole[]): TenantRole | null {
  const list: readonly TenantRole[] = typeof roles === 'string' ? [roles] : roles;
  let best: TenantRole | null = null;
  for (const role of list) {
    if (best === null || RoleRank[role] > RoleRank[best]) best = role;
    else if (RoleRank[role] === RoleRank[best] && role === 'FRONT_DESK') best = role;
  }
  return best;
}

/**
 * BR-PAY-06 / BR-PAY-07: which approvals an offline payment needs, and where it starts, for the recorder's planned role
 * (plannedRecorderRole). A future date is refused; front
 * desk records cash only (FORBIDDEN otherwise); front-desk cash above the limit needs the accountant (`cash_limit`); a date
 * more than the limit back needs a property manager or tenant admin (`backdate`). Both may apply (OQ-07).
 */
export function planOfflinePayment(input: OfflinePaymentInput): Result<OfflinePaymentPlan, DomainError> {
  if (!isPaise(input.amountMinor, 1n)) return err(invalid('amount', 'must be a positive whole number of paise'));
  if (!isPaise(input.frontDeskCashLimitMinor, 0n))
    return err(invalid('frontDeskCashLimitMinor', 'must be a whole number of paise, zero or more'));
  const ageDays = daysBetween(input.paymentDate, input.today);
  if (ageDays < 0) return err(invalid('paymentDate', 'cannot be in the future'));
  const role = plannedRecorderRole(input.recorderRole);
  if (role === null) return err(invalid('recorderRole', 'the recorder holds no role on the property'));
  if (role === 'FRONT_DESK' && input.mode !== 'cash')
    return err(domainError('FORBIDDEN', 'Front desk may record cash payments only', [{ mode: input.mode }]));

  const approvals: ApprovalKind[] = [];
  if (role === 'FRONT_DESK' && input.mode === 'cash' && input.amountMinor > input.frontDeskCashLimitMinor)
    approvals.push('cash_limit');
  if (ageDays > input.backdateLimitDays) approvals.push('backdate');

  const initialState = approvals.length > 0 ? 'pending_confirmation' : input.mode === 'cheque' ? 'received' : 'success';
  return ok({ approvals, initialState });
}

const APPROVER_ROLES: Readonly<Record<ApprovalKind, readonly TenantRole[]>> = {
  cash_limit: ['ACCOUNTANT'],
  backdate: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
  reversal: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
};

/**
 * OQ-393 (R35): the roles that may approve any of `kinds`, in table order without repeats: the staff a payment awaiting those
 * approvals is told about (the recorder is excluded by the caller, as canDecideApproval refuses them).
 */
export function approverRolesFor(kinds: readonly ApprovalKind[]): TenantRole[] {
  const out: TenantRole[] = [];
  for (const kind of APPROVAL_KINDS)
    if (kinds.includes(kind)) for (const role of APPROVER_ROLES[kind]) if (!out.includes(role)) out.push(role);
  return out;
}

/** OQ-122: who may reject. A tenant admin may reject a cash-limit approval (so a property without an accountant is not stuck). */
const REJECTER_ROLES: Readonly<Record<ApprovalKind, readonly TenantRole[]>> = {
  cash_limit: ['ACCOUNTANT', 'TENANT_ADMIN'],
  backdate: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
  reversal: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
};

/** OQ-07 / OQ-122: a decision approves or rejects; the roles allowed differ for the cash limit only. */
export type ApprovalDecision = 'approve' | 'reject';

/**
 * OQ-105 / OQ-106 / OQ-122 / PAY-07: may this person give this decision? The person who recorded the payment (or requested the
 * reversal) never decides it. Approving a cash limit is the accountant's; rejecting it the accountant's or a tenant admin's.
 */
export function canDecideApproval(
  kind: ApprovalKind,
  decider: { readonly role: TenantRole; readonly userId: string },
  subject: { readonly recordedBy: string },
  decision: ApprovalDecision = 'approve',
): Result<true, DomainError> {
  if (decider.userId === subject.recordedBy)
    return err(domainError('FORBIDDEN', 'The person who recorded or requested this cannot approve it', [{ kind }]));
  if (!(decision === 'reject' ? REJECTER_ROLES : APPROVER_ROLES)[kind].includes(decider.role))
    return err(domainError('FORBIDDEN', 'Your role cannot give this approval', [{ kind }]));
  return ok(true);
}

/** OQ-07: a payment needing approvals is released only once every one of them is granted. */
export function approvalsSatisfied(required: readonly ApprovalKind[], granted: readonly ApprovalKind[]): boolean {
  return required.every((kind) => granted.includes(kind));
}

/** OQ-07: a rejection (or any reason a user gives) is trimmed and must be 1 to 500 characters. */
export function requireReason(value: unknown): Result<string, DomainError> {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < 1 || text.length > 500) return err(invalid('reason', 'must be 1 to 500 characters'));
  return ok(text);
}
