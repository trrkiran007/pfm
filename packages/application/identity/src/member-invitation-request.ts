import type { RequestMeta } from '@propsquare/application-kernel';
import { newInvitation, parseIdentifier, type Identifier, type Invitation } from '@propsquare/domain-identity';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { IdentityEvents } from './events';
import { personSubjectOf } from './access-service';
import type { IdentityUnitOfWork, InvitationSender, SecretHasher, TenancyLookup } from './ports';

/** Inbox consumer name (ADR-0006): part of the dedupe key, stable. */
export const MEMBER_INVITATION_REQUEST_CONSUMER = 'identity.member-invitation-request';

/** The contact a member can be invited on, read through residency's published query. */
export interface MemberInvitationTarget {
  readonly mobile: string | null;
  readonly email: string | null;
}

export interface MemberInvitationTargets {
  /** Null when the member is not visible under the tenant, archived, or has no usable contact. */
  invitationTargetOfMember(input: {
    tenantId: string;
    propertyId: string;
    memberId: string;
  }): Promise<MemberInvitationTarget | null>;
}

export interface MemberInvitationRequestInput {
  /** Id of the relayed `residency.member.invitation-requested.v1` event: the inbox key with the consumer name. */
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly memberId: string;
  readonly invitedByUserId: string | null;
  readonly requestId: string;
}

/**
 * `sent`: delivered now. `already-sent`: an earlier attempt delivered it. `duplicate`: the event was processed. `skipped`: no
 * invitation can be made. R34: `awaiting_in_person`: nothing could be sent (mobile only); staff share it in person.
 */
export type MemberInvitationOutcome = 'sent' | 'already-sent' | 'duplicate' | 'skipped' | 'awaiting_in_person';

/**
 * R34 (M5): the identifier a member is invited on: the email when the member has one (sent by email; the acceptance code goes to
 * it too), else the mobile (awaiting in person). Null without a usable contact.
 */
export function memberInvitationIdentifier(target: MemberInvitationTarget | null): Identifier | null {
  if (!target) return null;
  const byEmail = target.email ? parseIdentifier({ mobile: null, email: target.email }) : null;
  if (byEmail?.ok) return byEmail.value;
  const byMobile = target.mobile ? parseIdentifier({ mobile: target.mobile, email: null }) : null;
  return byMobile?.ok ? byMobile.value : null;
}

/**
 * OQ-398 (R36): the member mobile an email invitation keeps, so acceptance can attach it as a login identifier (the member
 * then signs in by mobile OTP too). Null when the invitation is not sent by email or the mobile is missing or malformed.
 */
export function memberInvitationMobile(target: MemberInvitationTarget | null): string | null {
  if (memberInvitationIdentifier(target)?.kind !== 'email' || !target?.mobile) return null;
  const m = parseIdentifier({ mobile: target.mobile, email: null });
  return m.ok ? m.value.value : null;
}

export interface MemberInvitationRequestDeps {
  readonly uow: IdentityUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly hasher: SecretHasher;
  readonly sender: InvitationSender;
  readonly tenancy: TenancyLookup;
  readonly targets: MemberInvitationTargets;
}

/**
 * M6 / IAM-04 / MEM-05 / MEM-07 (ADR-0006): creates the CONSUMER invitation for a residency member, as an inbox
 * consumer of the residency outbox.
 *
 * - One invitation per request event: the invitation carries the event id (unique), so a redelivered event finds
 *   it and creates nothing new.
 * - The invitation is written in one transaction with the audit row and the `identity.invitation.created.v1` event,
 *   which carries the member id back to residency (correlation). The send happens after that commit.
 * - The invitation's token is derived from the event id under the server pepper, so a retry after a failed send
 *   delivers the same token whose hash is already stored. Nothing is created twice and no token row is rewritten.
 * - `sent_at` is set in the same transaction as the inbox row, after the send. A failed send throws, so the job is
 *   retried; a crash between the send and that commit can deliver one extra copy (at-least-once delivery).
 */
export class MemberInvitationRequest {
  constructor(private readonly d: MemberInvitationRequestDeps) {}

  async request(input: MemberInvitationRequestInput): Promise<MemberInvitationOutcome> {
    const scope = { tenantId: input.tenantId, userId: input.invitedByUserId };
    const { eventId, tenantId, propertyId, memberId } = input;
    if (await this.d.uow.run(scope, (tx) => tx.inbox.seen(MEMBER_INVITATION_REQUEST_CONSUMER, eventId)))
      return 'duplicate';

    const target = await this.d.targets.invitationTargetOfMember({ tenantId, propertyId, memberId });
    const identifier = memberInvitationIdentifier(target);
    const settings = await this.d.tenancy.tenantSettings(tenantId);
    const active = await this.d.tenancy.existingPropertyIds(tenantId, [propertyId]);
    if (!identifier || !settings || active.length === 0) {
      await this.d.uow.run(scope, (tx) => tx.inbox.record(MEMBER_INVITATION_REQUEST_CONSUMER, eventId, tenantId));
      return 'skipped';
    }

    const now = this.d.clock.now();
    const token = this.d.hasher.hmac(`invitation-token:${eventId}`);
    const prepared = await this.d.uow.run(
      scope,
      async (tx): Promise<{ kind: 'already-sent' } | { kind: 'pending'; invitation: Invitation }> => {
        const existing = await tx.invitations.findBySourceEvent(eventId);
        if (existing?.sentAt) {
          await tx.inbox.record(MEMBER_INVITATION_REQUEST_CONSUMER, eventId, tenantId);
          return { kind: 'already-sent' };
        }
        if (existing) return { kind: 'pending', invitation: existing.invitation };
        const inv = newInvitation(
          this.d.ids.next(),
          tenantId,
          identifier,
          'CONSUMER',
          [propertyId],
          input.invitedByUserId,
          now,
          settings.invitationExpiryDays,
        );
        await tx.invitations.insert(inv, this.d.hasher.sha256(token), eventId, memberInvitationMobile(target));
        const meta: RequestMeta = { requestId: input.requestId, ip: null, userAgent: null };
        await tx.audit.record({
          actorUserId: input.invitedByUserId,
          actorKind: input.invitedByUserId ? 'user' : 'system',
          meta,
          action: 'identity.invitation.created',
          entityType: 'invitation',
          entityId: inv.id,
          tenantId,
          propertyId,
          after: {
            targetKind: inv.target.kind,
            role: inv.role,
            propertyIds: [propertyId],
            expiresAt: inv.expiresAt.toISOString(),
          },
          pii: { subjectId: personSubjectOf(this.d.hasher, inv.target), fields: ['target'] },
        });
        await tx.outbox.append({
          type: IdentityEvents.InvitationCreated,
          tenantId,
          propertyId: null,
          aggregateId: inv.id,
          payload: { role: 'CONSUMER', propertyIds: [propertyId], correlationId: memberId },
        });
        return { kind: 'pending', invitation: inv };
      },
    );
    if (prepared.kind === 'already-sent') return 'already-sent';

    const delivery = await this.d.sender.send({
      to: prepared.invitation.target,
      token,
      tenantName: (await this.d.tenancy.tenantName(tenantId)) ?? '',
      role: 'CONSUMER',
      expiresAt: prepared.invitation.expiresAt,
      // I7 slice 5 (OQ-343): the invitation is the issuance (a retry of this event sends the same one: idempotent).
      invitationId: prepared.invitation.id,
      tenantId,
      propertyId,
    });
    // R34 (M5): an invitation nobody could send waits for staff to share it in person (never marked sent).
    const awaiting = delivery?.delivery === 'awaiting_in_person';
    await this.d.uow.run(scope, async (tx) => {
      if (awaiting) await tx.invitations.markAwaitingInPerson(prepared.invitation.id, this.d.clock.now());
      else await tx.invitations.markSent(prepared.invitation.id, this.d.clock.now());
      await tx.inbox.record(MEMBER_INVITATION_REQUEST_CONSUMER, eventId, tenantId);
    });
    return awaiting ? 'awaiting_in_person' : 'sent';
  }
}
