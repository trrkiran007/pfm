import {
  defineStateMachine,
  err,
  domainError,
  ErrorCodes,
  ok,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import { Issues } from './issues';

/** MEM-09: invited → active ↔ suspended; any non-archived state → archived (BR-ACC-04: never deleted). */
export const MEMBER_STATUS = ['invited', 'active', 'suspended', 'archived'] as const;
export type MemberStatus = (typeof MEMBER_STATUS)[number];

export const memberStatusMachine = defineStateMachine<MemberStatus>('Member', {
  invited: ['active', 'archived'],
  active: ['suspended', 'archived'],
  suspended: ['active', 'archived'],
  archived: [],
});

export interface NotificationPrefs {
  readonly email: boolean;
  readonly sms: boolean;
  readonly push: boolean;
}

export interface MemberScope {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
}

export interface Member {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly name: string;
  readonly mobile: string | null;
  readonly email: string | null;
  readonly preferredLanguage: string;
  readonly notificationPrefs: NotificationPrefs;
  /** MEM-04: required for properties without units; unique per property (enforced in the DB). */
  readonly memberNo: string | null;
  readonly status: MemberStatus;
  readonly userId: string | null;
  readonly version: number;
}

export interface MemberInput {
  readonly name: string;
  readonly mobile?: string | null;
  readonly email?: string | null;
  readonly preferredLanguage?: string;
  readonly notificationPrefs?: NotificationPrefs;
  readonly memberNo?: string | null;
}

export interface MemberProfilePatch {
  readonly name?: string;
  readonly mobile?: string | null;
  readonly email?: string | null;
  readonly preferredLanguage?: string;
  readonly notificationPrefs?: NotificationPrefs;
}

export interface MemberContext {
  readonly propertyHasUnits: boolean;
}

export const MAX_NAME = 120;
export const MAX_MEMBER_NO = 20;
const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MEMBER_NO = /^[A-Za-z0-9][A-Za-z0-9/-]*$/;
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
export const DEFAULT_PREFS: NotificationPrefs = { email: true, sms: false, push: true };

export const normaliseMobile = (raw: string | null | undefined): string | null => {
  const v = raw?.replace(/[\s-]/g, '') ?? '';
  return v === '' ? null : v;
};
export const normaliseEmail = (raw: string | null | undefined): string | null => {
  const v = raw?.trim().toLowerCase() ?? '';
  return v === '' ? null : v;
};

/** Shared validation for the editable member fields; returns the issues collected. */
function checkContact(issues: Issues, mobile: string | null, email: string | null): void {
  if (mobile === null && email === null) issues.add('mobile', 'a mobile number or an email is required');
  if (mobile !== null && !E164.test(mobile)) issues.add('mobile', 'must be an E.164 number, for example +919812345678');
  if (email !== null && (email.length > 254 || !EMAIL.test(email)))
    issues.add('email', 'must be a valid email address');
}

function checkName(issues: Issues, name: string): void {
  if (name === '' || name.length > MAX_NAME) issues.add('name', `is required and at most ${MAX_NAME} characters`);
}

function checkLanguage(issues: Issues, lang: string): void {
  if (!LANGUAGE.test(lang)) issues.add('preferredLanguage', 'must be a language tag such as en or hi-IN');
}

export function createMember(scope: MemberScope, input: MemberInput, ctx: MemberContext): Result<Member, DomainError> {
  const issues = new Issues();
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const mobile = normaliseMobile(input.mobile);
  const email = normaliseEmail(input.email);
  const lang = input.preferredLanguage ?? 'en';
  checkName(issues, name);
  checkContact(issues, mobile, email);
  checkLanguage(issues, lang);
  const memberNo = input.memberNo ?? null;
  if (!ctx.propertyHasUnits && memberNo === null) issues.add('memberNo', 'is required when the property has no units');
  if (memberNo !== null && (memberNo.length > MAX_MEMBER_NO || !MEMBER_NO.test(memberNo)))
    issues.add('memberNo', `must be at most ${MAX_MEMBER_NO} characters: letters, digits, dash or slash`);
  return issues.result({
    id: scope.id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    name,
    mobile,
    email,
    preferredLanguage: lang,
    notificationPrefs: input.notificationPrefs ?? DEFAULT_PREFS,
    memberNo,
    status: 'invited' as MemberStatus,
    userId: null,
    version: 1,
  });
}

export function transitionMemberStatus(m: Member, to: MemberStatus): Result<Member, DomainError> {
  const r = memberStatusMachine.transition(m.status, to);
  if (!r.ok) return r;
  return ok({ ...m, status: to, version: m.version + 1 });
}

/** MEM-08 / BR-ACC-04: archived members are read-only; a profile edit must keep one contact channel. */
export function updateMemberProfile(m: Member, patch: MemberProfilePatch): Result<Member, DomainError> {
  if (m.status === 'archived') return err(domainError(ErrorCodes.INVALID_STATE, 'An archived member cannot be edited'));
  const issues = new Issues();
  const name = patch.name !== undefined ? patch.name.trim() : m.name;
  const mobile = patch.mobile !== undefined ? normaliseMobile(patch.mobile) : m.mobile;
  const email = patch.email !== undefined ? normaliseEmail(patch.email) : m.email;
  const lang = patch.preferredLanguage ?? m.preferredLanguage;
  checkName(issues, name);
  checkContact(issues, mobile, email);
  checkLanguage(issues, lang);
  return issues.result({
    ...m,
    name,
    mobile,
    email,
    preferredLanguage: lang,
    notificationPrefs: patch.notificationPrefs ?? m.notificationPrefs,
    version: m.version + 1,
  });
}
