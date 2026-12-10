import type { AuditEntry, RequestMeta } from '@propsquare/application-kernel';
import type { Member, Occupancy } from '@propsquare/domain-residency';
import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { AppErrorCodes } from '@propsquare/application-kernel';
import { ResidencyEvents } from './events';
import type { PersonSubjects, ResidencyTx } from './ports';

/** Who acted, as recorded on an audit row (see `auditBy` in the kernel). */
export type AuditBy = Pick<AuditEntry, 'actorUserId' | 'actorKind' | 'meta'>;

/**
 * M5 / ADR-0014 addendum A: the audit subject of a member's personal data. The linked user when there is one;
 * otherwise the keyed contact subject that identity uses for the same person (erasure shreds both); the member id
 * only when the member has no contact at all.
 */
export function subjectOfMember(
  m: Pick<Member, 'id' | 'userId' | 'mobile' | 'email'>,
  subjects: PersonSubjects,
): string {
  return m.userId ?? subjects.forContact({ mobile: m.mobile, email: m.email }) ?? m.id;
}

/** Audit and outbox effects of a member being created (MEM-01, ADR-0006). Personal data is a PII side-car (ADR-0014). */
export async function memberCreatedEffects(
  tx: ResidencyTx,
  member: Member,
  by: AuditBy,
  subjectId: string,
): Promise<void> {
  await tx.audit.record({
    ...by,
    action: 'residency.member.created',
    entityType: 'member',
    entityId: member.id,
    tenantId: member.tenantId,
    propertyId: member.propertyId,
    after: {
      name: member.name,
      mobile: member.mobile,
      email: member.email,
      memberNo: member.memberNo,
      status: member.status,
    },
    pii: { subjectId, fields: ['name', 'mobile', 'email'] },
  });
  await tx.outbox.append({
    type: ResidencyEvents.MemberCreated,
    tenantId: member.tenantId,
    propertyId: member.propertyId,
    aggregateId: member.id,
    // I7 slice 2 (OQ-329, additive): the I2 flags, so Communications seeds the member's preferences from this event.
    payload: { memberNo: member.memberNo, status: member.status, notificationPrefs: { ...member.notificationPrefs } },
  });
}

/**
 * I7 slice 2 (OQ-329 expand step): when a profile edit changes the I2 notification flags, Communications is told in the same
 * transaction (ADR-0006). Nothing is written when the flags stay as they were.
 */
export async function memberNotificationPrefsChangedEffects(
  tx: ResidencyTx,
  before: Member,
  after: Member,
): Promise<void> {
  const a = after.notificationPrefs;
  const b = before.notificationPrefs;
  if (a.email === b.email && a.sms === b.sms && a.push === b.push) return;
  await tx.outbox.append({
    type: ResidencyEvents.MemberNotificationPrefsChanged,
    tenantId: after.tenantId,
    propertyId: after.propertyId,
    aggregateId: after.id,
    payload: {
      memberVersion: after.version,
      notificationPrefs: { email: a.email, sms: a.sms, push: a.push },
      previousNotificationPrefs: { email: b.email, sms: b.sms, push: b.push },
    },
  });
}

/** A member with a mobile or an email can receive an invitation (M6, MEM-05). */
export const hasContact = (m: Pick<Member, 'mobile' | 'email'>): boolean => m.mobile !== null || m.email !== null;

/**
 * M6: the intent to invite a member as a CONSUMER, written with the member (ADR-0006). Identity creates and sends the
 * invitation from this event; the event carries no contact, which identity reads through residency's query.
 */
export async function memberInvitationRequestedEffects(tx: ResidencyTx, member: Member, by: AuditBy): Promise<void> {
  await tx.outbox.append({
    type: ResidencyEvents.MemberInvitationRequested,
    tenantId: member.tenantId,
    propertyId: member.propertyId,
    aggregateId: member.id,
    payload: { memberId: member.id, invitedByUserId: by.actorUserId ?? null, requestId: by.meta.requestId },
  });
}

/** Audit of a member profile change; the changed contact fields are protected PII. */
export async function memberUpdatedAudit(
  tx: ResidencyTx,
  before: Member,
  after: Member,
  by: AuditBy,
  action: string,
  subjectId: string,
): Promise<void> {
  const pick = (m: Member) => ({
    name: m.name,
    mobile: m.mobile,
    email: m.email,
    preferredLanguage: m.preferredLanguage,
    notificationPrefs: m.notificationPrefs,
  });
  await tx.audit.record({
    ...by,
    action,
    entityType: 'member',
    entityId: after.id,
    tenantId: after.tenantId,
    propertyId: after.propertyId,
    before: pick(before),
    after: pick(after),
    pii: { subjectId, fields: ['name', 'mobile', 'email'] },
  });
}

/** Audit and outbox effects of an occupancy change (MEM-02, MEM-03, MEM-06). */
export async function occupancyEffects(
  tx: ResidencyTx,
  o: Occupancy,
  action: 'created' | 'ended' | 'changed',
  by: AuditBy,
): Promise<void> {
  await tx.audit.record({
    ...by,
    action: `residency.occupancy.${action}`,
    entityType: 'occupancy',
    entityId: o.id,
    tenantId: o.tenantId,
    propertyId: o.propertyId,
    after: {
      unitId: o.unitId,
      memberId: o.memberId,
      type: o.type,
      startDate: o.startDate,
      endDate: o.endDate,
      isPrimary: o.isPrimary,
    },
  });
  await tx.outbox.append({
    type: ResidencyEvents.OccupancyChanged,
    tenantId: o.tenantId,
    propertyId: o.propertyId,
    aggregateId: o.id,
    payload: {
      action,
      unitId: o.unitId,
      memberId: o.memberId,
      isPrimary: o.isPrimary,
      startDate: o.startDate,
      endDate: o.endDate,
    },
  });
}

/** Email or mobile already held by another member of the property (MEM-01 uniqueness). */
export async function duplicateContact(tx: ResidencyTx, before: Member, after: Member): Promise<DomainError | null> {
  const invalidContact = (field: string, message: string) =>
    domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
  if (after.mobile === null && after.email === null)
    return invalidContact('mobile', 'a mobile number or an email is required');
  const index = await tx.members.contactIndex();
  if (after.mobile !== null && after.mobile !== before.mobile && index.mobiles.includes(after.mobile))
    return invalidContact('mobile', 'is already held by a member of this property');
  if (after.email !== null && after.email !== before.email && index.emails.includes(after.email))
    return invalidContact('email', 'is already held by a member of this property');
  return null;
}

export interface LinkInvitedMemberInput {
  readonly tenantId: string;
  readonly invitationId: string;
  readonly userId: string;
  readonly requestId: string;
}

/**
 * IAM-04 link, run inside the caller's transaction (ADR-0006): the member created from the invitation is
 * linked to the user and activated. Idempotent: a member already linked to the same user is unchanged.
 * An invitation without a member (a staff invitation) yields null.
 */
export async function linkInvitedMemberTx(
  tx: ResidencyTx,
  input: LinkInvitedMemberInput,
): Promise<Result<{ memberId: string } | null, DomainError>> {
  const m = await tx.members.byInvitation(input.invitationId);
  if (!m) return ok(null);
  if (m.userId === input.userId) return ok({ memberId: m.id });
  if (m.userId !== null)
    return err(domainError(AppErrorCodes.CONFLICT, 'The member is already linked to another user'));
  const next: Member = {
    ...m,
    userId: input.userId,
    status: m.status === 'invited' ? 'active' : m.status,
    version: m.version + 1,
  };
  if (!(await tx.members.update(next, m.version)))
    return err(domainError(AppErrorCodes.VERSION_CONFLICT, 'The record was changed by someone else; reload and retry'));
  // M5: from here on the member's personal data is also keyed to the linked user (ADR-0014 addendum A), so
  // erasing the user shreds it; the earlier rows keep their contact-keyed subject.
  await tx.audit.record({
    actorUserId: input.userId,
    actorKind: 'user',
    meta: { requestId: input.requestId, ip: null, userAgent: null } satisfies RequestMeta,
    action: 'residency.member.linked',
    entityType: 'member',
    entityId: m.id,
    tenantId: input.tenantId,
    propertyId: m.propertyId,
    before: { userId: null, status: m.status },
    after: { userId: input.userId, status: next.status, name: m.name, mobile: m.mobile, email: m.email },
    pii: { subjectId: input.userId, fields: ['name', 'mobile', 'email'] },
  });
  return ok({ memberId: m.id });
}
