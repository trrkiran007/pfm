import {
  abortable,
  auditBy,
  AppErrorCodes,
  notFoundLogged,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  approveFamilyInvitation,
  approveJoinRequest,
  assertSinglePrimaryPerUnit,
  createFamilyInvitation,
  createJoinCode,
  createJoinRequest,
  createMember,
  createOccupancy,
  disableJoinCode,
  generateJoinCode,
  isActiveOn,
  isIsoDate,
  isValidJoinCode,
  normaliseEmail,
  normaliseMobile,
  rejectFamilyInvitation,
  rejectJoinRequest,
  resolveApprovalRequired,
  rotateJoinCode,
  type FamilyInvitation,
  type JoinCode,
  type JoinRequest,
  type Member,
  type Occupancy,
  type OccupancyType,
} from '@propsquare/domain-residency';
import {
  domainError,
  err,
  ok,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { consumerAccess, readIn, staffAccess, writeIn } from './context';
import { residencyToday } from './dates';
import { memberCreatedEffects, occupancyEffects, subjectOfMember, type AuditBy } from './effects';
import { conflict, featureDisabled, invalid, notFound, planLimit, rateLimited, versionConflict } from './errors';
import { ResidencyEvents } from './events';
import type { FamilyInvitationFilter, JoinRequestFilter, ResidencyDeps, ResidencyTx, R } from './ports';

/** IAM-04: at most five join requests per user per property per hour (NFR-07 style fixed window). */
export const JOIN_REQUESTS_PER_HOUR = 5;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const HOUR_SECONDS = 3_600;
/** MEM-07 setting key (`residency.property_setting.key`). */
const APPROVAL_KEY = 'family_invites_require_approval' as const;

export interface JoinRequestInput {
  readonly code: string;
  readonly unitCode?: string | null;
  readonly name: string;
  readonly mobile?: string | null;
  readonly email?: string | null;
}

export interface JoinApprovalInput {
  readonly version: number;
  readonly occupancyType: Exclude<OccupancyType, 'family'>;
  readonly startDate?: string;
}

export interface JoinApprovalResult {
  readonly joinRequest: JoinRequest;
  readonly memberId: string;
  readonly occupancyId: string | null;
}

export interface FamilyApprovalResult {
  readonly invitation: FamilyInvitation;
  readonly memberId: string | null;
  readonly occupancyId: string | null;
}

export interface FamilyInviteeInput {
  readonly name: string;
  readonly mobile?: string | null;
  readonly email?: string | null;
}

export interface ResidencySettings {
  readonly familyInvitesRequireApproval: boolean;
}

/**
 * Self-registration and family invitations (IAM-04 / OQ-23, MEM-07). Staff decisions and consumer requests
 * authorise before touching data (BR-ACC-01). A decision that creates a member, an occupancy and a grant
 * runs in audited steps; the identity callee is idempotent and its failure is reported to the caller (ADR-0005).
 */
export class RegistrationService {
  constructor(private readonly d: ResidencyDeps) {}

  // ---------------- Join codes (IAM-04) ----------------

  /** Staff: the property's join code. */
  async getJoinCode(actor: Actor, propertyId: string, meta: RequestMeta): R<JoinCode> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'join_code');
    if (!t.ok) return t;
    const code = await readIn(this.d, t.value, propertyId, actor, (tx) => tx.joinCodes.forProperty());
    return code ? ok(code) : err(notFound());
  }

  /** Staff: issue the join code, or rotate it when one exists (which also re-enables a disabled code). */
  async issueJoinCode(actor: Actor, propertyId: string, meta: RequestMeta): R<JoinCode> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'join_code');
    if (!t.ok) return t;
    const value = this.newCode();
    if (!value.ok) return value;
    return abortable(() =>
      writeIn(this.d, t.value, propertyId, actor, async (tx) => {
        const existing = await tx.joinCodes.forProperty();
        if (!existing) {
          const created = createJoinCode({ tenantId: t.value, propertyId }, value.value, this.d.ids.next());
          if (!created.ok) return created;
          await tx.joinCodes.insert(created.value);
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'residency.join-code.issued',
            entityType: 'join_code',
            entityId: created.value.id,
            tenantId: t.value,
            propertyId,
            after: { status: 'active' },
          });
          return ok(created.value);
        }
        const rotated = rotateJoinCode(existing, value.value);
        if (!rotated.ok) return rotated;
        if (!(await tx.joinCodes.update(rotated.value, existing.version))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.join-code.rotated',
          entityType: 'join_code',
          entityId: existing.id,
          tenantId: t.value,
          propertyId,
          before: { status: existing.status },
          after: { status: 'active' },
        });
        return ok(rotated.value);
      }),
    );
  }

  /** Staff: disable the join code; self-registration with it is refused (uniform 404) from then on. */
  async disableJoinCode(actor: Actor, propertyId: string, expectedVersion: number, meta: RequestMeta): R<JoinCode> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'join_code');
    if (!t.ok) return t;
    return abortable(() =>
      writeIn(this.d, t.value, propertyId, actor, async (tx) => {
        const current = await tx.joinCodes.forProperty();
        if (!current) return err(notFound());
        if (current.version !== expectedVersion) return err(versionConflict());
        const next = disableJoinCode(current);
        if (!next.ok) return next;
        if (!(await tx.joinCodes.update(next.value, current.version))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.join-code.disabled',
          entityType: 'join_code',
          entityId: current.id,
          tenantId: t.value,
          propertyId,
          before: { status: current.status },
          after: { status: 'disabled' },
        });
        return ok(next.value);
      }),
    );
  }

  // ---------------- Self-registration (IAM-04) ----------------

  /**
   * A signed-in user asks to join a property with its code. No tenant context is needed: the code resolves
   * through the narrow lookup. Unknown, disabled, foreign or module-disabled codes all answer 404 NOT_FOUND.
   */
  async submitJoinRequest(actor: Actor, input: JoinRequestInput, meta: RequestMeta): R<JoinRequest> {
    const normal = input.code.trim().toUpperCase();
    if (!isValidJoinCode(normal)) return this.joinMiss(actor.userId);
    const target = await this.d.uow.resolveJoinCode(normal, actor.userId);
    if (!target) return this.joinMiss(actor.userId);
    if (!(await this.d.modules.isEnabled(target.tenantId, target.propertyId, 'members')))
      return this.joinMiss(actor.userId);
    return abortable(() =>
      this.d.uow.run({ tenantId: target.tenantId, propertyId: target.propertyId, userId: actor.userId }, async (tx) => {
        const code = await tx.joinCodes.forProperty();
        if (!code || code.status !== 'active' || code.id !== target.joinCodeId) return this.joinMiss(actor.userId);
        const since = new Date(this.d.clock.now().getTime() - HOUR_MS);
        if ((await tx.joinRequests.countSince(actor.userId, since)) >= JOIN_REQUESTS_PER_HOUR)
          return err(rateLimited());
        if (await tx.joinRequests.pendingForUser(actor.userId))
          return err(conflict('You already have a pending request for this property'));
        const built = createJoinRequest(
          { id: this.d.ids.next(), tenantId: target.tenantId, propertyId: target.propertyId },
          {
            userId: actor.userId,
            joinCodeId: target.joinCodeId,
            unitCode: input.unitCode ?? null,
            name: input.name,
            mobile: normaliseMobile(input.mobile),
            email: normaliseEmail(input.email),
          },
        );
        if (!built.ok) return built;
        await tx.joinRequests.insert(built.value);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.join-request.submitted',
          entityType: 'join_request',
          entityId: built.value.id,
          tenantId: target.tenantId,
          propertyId: target.propertyId,
          // M5: the requester is the subject (known user); the contact fields are in `after` so they are protected.
          after: {
            unitCode: built.value.unitCode,
            status: 'pending',
            name: built.value.name,
            mobile: built.value.mobile,
            email: built.value.email,
          },
          pii: { subjectId: actor.userId, fields: ['name', 'mobile', 'email'] },
        });
        return ok(built.value);
      }),
    );
  }

  // ---------------- Staff review of join requests (IAM-04) ----------------

  async listJoinRequests(
    actor: Actor,
    propertyId: string,
    filter: JoinRequestFilter,
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<JoinRequest>> {
    const t = await this.staff(actor, propertyId, 'member:read', meta, 'join_request');
    if (!t.ok) return t;
    return ok(await readIn(this.d, t.value, propertyId, actor, (tx) => tx.joinRequests.list(filter, page)));
  }

  /**
   * Approve: the member is created and linked to the requester, and the occupancy is created when the request named
   * a unit that exists in the property. All checks run inside this transaction; the CONSUMER grant follows from the
   * `residency.join-request.approved.v1` event (B1, identity inbox consumer). The occupancy is primary
   * unless the unit already has a primary contact on the start date.
   */
  async approveJoinRequest(
    actor: Actor,
    propertyId: string,
    requestId: string,
    input: JoinApprovalInput,
    meta: RequestMeta,
  ): R<JoinApprovalResult> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'join_request', requestId);
    if (!t.ok) return t;
    const tenantId = t.value;
    const limit = await this.d.limits.memberLimit(tenantId);
    const prop = await this.d.properties.find(tenantId, propertyId);
    if (!prop)
      return this.notFoundAudited(actor, 'member:create', tenantId, propertyId, 'join_request', requestId, meta);
    const startDate = input.startDate ?? residencyToday(this.d.clock.now());
    if (!isIsoDate(startDate)) return err(invalid('startDate', 'must be a calendar date in YYYY-MM-DD form'));

    const request = await readIn(this.d, tenantId, propertyId, actor, (tx) => tx.joinRequests.get(requestId));
    if (!request)
      return this.notFoundAudited(actor, 'member:create', tenantId, propertyId, 'join_request', requestId, meta);
    const pending = approveJoinRequest(request);
    if (!pending.ok) return pending;

    let unitId: string | null = null;
    if (request.unitCode !== null) {
      const key = request.unitCode.toLowerCase();
      unitId = (await this.d.units.unitIdsByCodes(tenantId, propertyId, [key]))[key] ?? null;
      if (unitId === null) return err(invalid('unitCode', 'is not a unit of this property'));
    }

    return abortable(() =>
      writeIn(this.d, tenantId, propertyId, actor, async (tx) => {
        const current = await tx.joinRequests.getForUpdate(requestId);
        if (!current) return err(notFound());
        const decision = approveJoinRequest(current);
        if (!decision.ok) return decision;
        if (current.version !== input.version) return err(versionConflict());
        const by = auditBy(actor, meta);
        const member = await this.addMember(
          tx,
          {
            tenantId,
            propertyId,
            hasUnits: prop.hasUnits,
            limit,
            name: current.name,
            mobile: current.mobile,
            email: current.email,
          },
          by,
          { userId: current.userId },
        );
        if (!member.ok) return member;
        let occupancyId: string | null = null;
        if (unitId !== null) {
          const occupancy = await this.addOccupancy(
            tx,
            { tenantId, propertyId, unitId },
            { memberId: member.value.id, type: input.occupancyType, startDate, isPrimary: null },
            by,
          );
          if (!occupancy.ok) return occupancy;
          occupancyId = occupancy.value.id;
        }
        const saved = decision.value;
        if (!(await tx.joinRequests.update(saved, current.version))) return err(versionConflict());
        await tx.audit.record({
          ...by,
          action: 'residency.join-request.approved',
          entityType: 'join_request',
          entityId: requestId,
          tenantId,
          propertyId,
          before: { status: 'pending' },
          after: { status: 'approved', memberId: member.value.id, unitId },
        });
        // B1: the CONSUMER grant is an identity inbox consumer of this event (ADR-0006), not a synchronous call.
        await tx.outbox.append({
          type: ResidencyEvents.JoinRequestApproved,
          tenantId,
          propertyId,
          aggregateId: requestId,
          payload: { memberId: member.value.id, unitId, userId: current.userId, approvedByUserId: actor.userId },
        });
        return ok({ joinRequest: saved, memberId: member.value.id, occupancyId });
      }, limit !== null),
    );
  }

  async rejectJoinRequest(
    actor: Actor,
    propertyId: string,
    requestId: string,
    input: { readonly version: number; readonly reason: string },
    meta: RequestMeta,
  ): R<JoinRequest> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'join_request', requestId);
    if (!t.ok) return t;
    const exists = await readIn(this.d, t.value, propertyId, actor, (tx) => tx.joinRequests.get(requestId));
    if (!exists)
      return this.notFoundAudited(actor, 'member:create', t.value, propertyId, 'join_request', requestId, meta);
    return abortable(() =>
      writeIn(this.d, t.value, propertyId, actor, async (tx) => {
        const current = await tx.joinRequests.getForUpdate(requestId);
        if (!current) return err(notFound());
        const decision = rejectJoinRequest(current, input.reason);
        if (!decision.ok) return decision;
        if (current.version !== input.version) return err(versionConflict());
        if (!(await tx.joinRequests.update(decision.value, current.version))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.join-request.rejected',
          entityType: 'join_request',
          entityId: requestId,
          tenantId: t.value,
          propertyId,
          before: { status: 'pending' },
          after: { status: 'rejected' },
        });
        return ok(decision.value);
      }),
    );
  }

  // ---------------- Family invitations (MEM-07) ----------------

  /**
   * The unit's current primary occupant invites a family member. Only the primary may invite: a family
   * occupant is 403, a user with no occupancy on the unit is an audited 404. With approval required the
   * invitation waits for staff; otherwise the member is created and the invitation is sent at once.
   */
  async createFamilyInvitation(
    actor: Actor,
    unitId: string,
    input: FamilyInviteeInput,
    meta: RequestMeta,
  ): R<FamilyApprovalResult> {
    const t = await consumerAccess(this.d, actor, 'member:read', meta);
    if (!t.ok) return t;
    const tenantId = t.value;
    if (await this.flagOff(tenantId)) return err(featureDisabled());

    const scope = await this.d.uow.run(
      { tenantId, propertyId: null, userId: actor.userId, tenantWide: true },
      async (tx) => {
        const members = (await tx.members.byUserInTenant(actor.userId)).filter((m) => m.status !== 'archived');
        if (members.length === 0) return null;
        const rows = await tx.occupancies.activeForMembers(
          members.map((m) => m.id),
          residencyToday(this.d.clock.now()),
        );
        const onUnit = rows.filter((r) => r.occupancy.unitId === unitId);
        const primary = onUnit.find((r) => r.occupancy.isPrimary);
        const own = primary ?? onUnit[0];
        if (!own) return null;
        const member = members.find((m) => m.id === own.occupancy.memberId);
        return member
          ? { memberId: member.id, propertyId: own.occupancy.propertyId, isPrimary: primary !== undefined }
          : null;
      },
    );
    if (!scope) {
      return notFoundLogged(
        this.d.denials,
        actor,
        'member:read',
        { tenantId, propertyId: null, entityType: 'occupancy', entityId: unitId },
        meta,
      );
    }
    if (!scope.isPrimary)
      return err(domainError(AppErrorCodes.FORBIDDEN, 'Only the primary occupant can invite family members'));

    const { propertyId } = scope;
    const limit = await this.d.limits.memberLimit(tenantId);
    const approvalRequired = resolveApprovalRequired(await this.approvalSetting(tenantId, propertyId, actor));
    const built = createFamilyInvitation(
      { id: this.d.ids.next(), tenantId, propertyId, unitId },
      {
        invitedByMemberId: scope.memberId,
        inviterIsPrimary: true,
        inviteeName: input.name,
        inviteeMobile: normaliseMobile(input.mobile),
        inviteeEmail: normaliseEmail(input.email),
        flagEnabled: true,
        approvalRequired,
      },
    );
    if (!built.ok) return built;

    const created = await abortable<FamilyApprovalResult>(() =>
      writeIn<FamilyApprovalResult>(this.d, tenantId, propertyId, actor, async (tx) => {
        // m5: serialised per unit; at most `familyInvitesPerUnitPerDay` invitations on the unit in 24 hours.
        await tx.occupancies.lockUnit(unitId);
        const since = new Date(this.d.clock.now().getTime() - DAY_MS);
        if ((await tx.familyInvitations.countSinceForUnit(unitId, since)) >= this.d.policy.familyInvitesPerUnitPerDay)
          return err(rateLimited());
        await tx.familyInvitations.insert(built.value);
        const by = auditBy(actor, meta);
        await this.familyAudit(tx, built.value, 'residency.family-invitation.created', by);
        if (built.value.status !== 'approved')
          return ok<FamilyApprovalResult>({ invitation: built.value, memberId: null, occupancyId: null });
        const made = await this.materialiseFamily(tx, built.value, by);
        if (!made.ok) return made;
        return ok<FamilyApprovalResult>({
          invitation: built.value,
          memberId: made.value.memberId,
          occupancyId: made.value.occupancyId,
        });
      }, limit !== null),
    );
    if (!created.ok) return created;
    if (created.value.invitation.status === 'approved')
      await this.sendFamilyInvitation(created.value.invitation, actor, meta, created.value.memberId);
    return created;
  }

  async listFamilyInvitations(
    actor: Actor,
    propertyId: string,
    filter: FamilyInvitationFilter,
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<FamilyInvitation>> {
    const t = await this.staff(actor, propertyId, 'member:read', meta, 'family_invitation');
    if (!t.ok) return t;
    if (await this.flagOff(t.value)) return err(featureDisabled());
    return ok(await readIn(this.d, t.value, propertyId, actor, (tx) => tx.familyInvitations.list(filter, page)));
  }

  /** Staff approval: creates the family member and occupancy, then sends the CONSUMER invitation (ADR-0005). */
  async approveFamilyInvitation(
    actor: Actor,
    propertyId: string,
    invitationId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<FamilyApprovalResult> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'family_invitation', invitationId);
    if (!t.ok) return t;
    if (await this.flagOff(t.value)) return err(featureDisabled());
    const exists = await readIn(this.d, t.value, propertyId, actor, (tx) => tx.familyInvitations.get(invitationId));
    if (!exists)
      return this.notFoundAudited(actor, 'member:create', t.value, propertyId, 'family_invitation', invitationId, meta);
    const limit = await this.d.limits.memberLimit(t.value);
    const result = await abortable(() =>
      writeIn(this.d, t.value, propertyId, actor, async (tx) => {
        const current = await tx.familyInvitations.getForUpdate(invitationId);
        if (!current) return err(notFound());
        const decision = approveFamilyInvitation(current);
        if (!decision.ok) return decision;
        if (current.version !== expectedVersion) return err(versionConflict());
        const by = auditBy(actor, meta);
        const made = await this.materialiseFamily(tx, decision.value, by);
        if (!made.ok) return made;
        if (!(await tx.familyInvitations.update(decision.value, current.version))) return err(versionConflict());
        await this.familyAudit(tx, decision.value, 'residency.family-invitation.approved', by);
        return ok({ invitation: decision.value, memberId: made.value.memberId, occupancyId: made.value.occupancyId });
      }, limit !== null),
    );
    if (!result.ok) return result;
    await this.sendFamilyInvitation(result.value.invitation, actor, meta, result.value.memberId);
    return result;
  }

  async rejectFamilyInvitation(
    actor: Actor,
    propertyId: string,
    invitationId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<FamilyInvitation> {
    const t = await this.staff(actor, propertyId, 'member:create', meta, 'family_invitation', invitationId);
    if (!t.ok) return t;
    if (await this.flagOff(t.value)) return err(featureDisabled());
    const exists = await readIn(this.d, t.value, propertyId, actor, (tx) => tx.familyInvitations.get(invitationId));
    if (!exists)
      return this.notFoundAudited(actor, 'member:create', t.value, propertyId, 'family_invitation', invitationId, meta);
    return abortable(() =>
      writeIn(this.d, t.value, propertyId, actor, async (tx) => {
        const current = await tx.familyInvitations.getForUpdate(invitationId);
        if (!current) return err(notFound());
        const decision = rejectFamilyInvitation(current);
        if (!decision.ok) return decision;
        if (current.version !== expectedVersion) return err(versionConflict());
        if (!(await tx.familyInvitations.update(decision.value, current.version))) return err(versionConflict());
        await this.familyAudit(tx, decision.value, 'residency.family-invitation.rejected', auditBy(actor, meta));
        return ok(decision.value);
      }),
    );
  }

  // ---------------- Residency settings (MEM-07) ----------------

  async getResidencySettings(actor: Actor, propertyId: string, meta: RequestMeta): R<ResidencySettings> {
    const t = await this.staff(actor, propertyId, 'member:read', meta, 'residency_settings');
    if (!t.ok) return t;
    if (await this.flagOff(t.value)) return err(featureDisabled());
    const value = await this.approvalSetting(t.value, propertyId, actor);
    return ok({ familyInvitesRequireApproval: resolveApprovalRequired(value) });
  }

  async updateResidencySettings(
    actor: Actor,
    propertyId: string,
    input: ResidencySettings,
    meta: RequestMeta,
  ): R<ResidencySettings> {
    const t = await this.staff(actor, propertyId, 'member:update', meta, 'residency_settings');
    if (!t.ok) return t;
    if (await this.flagOff(t.value)) return err(featureDisabled());
    return abortable(() =>
      writeIn(this.d, t.value, propertyId, actor, async (tx) => {
        const before = resolveApprovalRequired(await tx.settings.getBoolean(APPROVAL_KEY));
        await tx.settings.setBoolean(APPROVAL_KEY, input.familyInvitesRequireApproval, actor.userId);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.settings.updated',
          entityType: 'property',
          entityId: propertyId,
          tenantId: t.value,
          propertyId,
          before: { familyInvitesRequireApproval: before },
          after: { familyInvitesRequireApproval: input.familyInvitesRequireApproval },
        });
        return ok({ familyInvitesRequireApproval: input.familyInvitesRequireApproval });
      }),
    );
  }

  // ---------------- internals ----------------

  private staff(
    actor: Actor,
    propertyId: string,
    permission: Permission,
    meta: RequestMeta,
    entityType: string,
    entityId: string | null = null,
  ): R<string> {
    return staffAccess(this.d, actor, propertyId, permission, meta, entityType, entityId);
  }

  /**
   * m4: a join code that answers nothing (malformed, unknown, disabled, foreign or module-disabled) is a miss. Misses
   * are counted per user per hour; past the configured limit the answer is 429 instead of 404.
   */
  private async joinMiss(userId: string): R<never> {
    const hit = await this.d.joinMisses.hit(`join-miss:${userId}`, this.d.policy.joinMissesPerHour, HOUR_SECONDS);
    return hit.allowed ? err(notFound()) : err(rateLimited());
  }

  /** MEM-07: `mem.family_invites` off answers 404 FEATURE_DISABLED on family and settings routes. */
  private async flagOff(tenantId: string): Promise<boolean> {
    return !(await this.d.flags.isEnabled(tenantId, 'mem.family_invites'));
  }

  private notFoundAudited(
    actor: Actor,
    permission: Permission,
    tenantId: string,
    propertyId: string,
    entityType: string,
    entityId: string,
    meta: RequestMeta,
  ): Promise<Result<never, DomainError>> {
    return notFoundLogged(this.d.denials, actor, permission, { tenantId, propertyId, entityType, entityId }, meta);
  }

  private newCode(): Result<string, DomainError> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = generateJoinCode(this.d.random.bytes(24), 12);
      if (code.ok) return code;
    }
    return err(domainError(AppErrorCodes.INVALID_STATE, 'Could not generate a join code; retry'));
  }

  private approvalSetting(tenantId: string, propertyId: string, actor: Actor): Promise<boolean | null> {
    return readIn(this.d, tenantId, propertyId, actor, (tx) => tx.settings.getBoolean(APPROVAL_KEY));
  }

  /**
   * Creates a member in the property (MEM-01, MEM-04): contact uniqueness and member numbers as for staff
   * creation. With `link`, the member is bound to the user and active at once (approved join request).
   */
  private async addMember(
    tx: ResidencyTx,
    input: {
      readonly tenantId: string;
      readonly propertyId: string;
      readonly hasUnits: boolean;
      /** ORG-06 member limit of the tenant (null = unlimited); checked under the tenant lock (M3). */
      readonly limit: number | null;
      readonly name: string;
      readonly mobile: string | null;
      readonly email: string | null;
    },
    by: AuditBy,
    link: { readonly userId: string } | null,
  ): Promise<Result<Member, DomainError>> {
    await tx.members.lockPropertyForNumbers();
    if (input.limit !== null) {
      await tx.members.lockTenantForLimits();
      if ((await tx.members.countForTenant()) + 1 > input.limit) return err(planLimit(input.limit));
    }
    const mobile = normaliseMobile(input.mobile);
    const email = normaliseEmail(input.email);
    const index = await tx.members.contactIndex();
    if (mobile && index.mobiles.includes(mobile))
      return err(invalid('mobile', 'is already held by a member of this property'));
    if (email && index.emails.includes(email))
      return err(invalid('email', 'is already held by a member of this property'));
    if (link && (await tx.members.byUserInTenant(link.userId)).some((m) => m.propertyId === input.propertyId))
      return err(conflict('This user is already a member of the property'));
    const memberNo = input.hasUnits ? null : await tx.members.nextMemberNo();
    const built = createMember(
      { id: this.d.ids.next(), tenantId: input.tenantId, propertyId: input.propertyId },
      { name: input.name, mobile, email, memberNo },
      { propertyHasUnits: input.hasUnits },
    );
    if (!built.ok) return built;
    const member: Member = link ? { ...built.value, userId: link.userId, status: 'active' } : built.value;
    await tx.members.insert(member);
    await memberCreatedEffects(tx, member, by, subjectOfMember(member, this.d.subjects));
    return ok(member);
  }

  /**
   * Creates an occupancy of a member on a unit (MEM-02, MEM-03). `isPrimary` null means primary exactly when the
   * unit has no primary contact on the start date.
   */
  private async addOccupancy(
    tx: ResidencyTx,
    scope: { readonly tenantId: string; readonly propertyId: string; readonly unitId: string },
    input: {
      readonly memberId: string;
      readonly type: OccupancyType;
      readonly startDate: string;
      readonly isPrimary: boolean | null;
    },
    by: AuditBy,
  ): Promise<Result<Occupancy, DomainError>> {
    await tx.occupancies.lockUnit(scope.unitId);
    const existing = await tx.occupancies.forUnit(scope.unitId);
    const hasPrimary = existing.some((o) => o.isPrimary && isActiveOn(o, input.startDate));
    const built = createOccupancy(
      { id: this.d.ids.next(), ...scope },
      {
        memberId: input.memberId,
        type: input.type,
        startDate: input.startDate,
        endDate: null,
        isPrimary: input.isPrimary ?? !hasPrimary,
      },
    );
    if (!built.ok) return built;
    const check = assertSinglePrimaryPerUnit([...existing, built.value]);
    if (!check.ok) return check;
    await tx.occupancies.insert(built.value);
    await occupancyEffects(tx, built.value, 'created', by);
    return ok(built.value);
  }

  /** Creates the family member and its non-primary family occupancy on the unit (MEM-07). */
  private async materialiseFamily(
    tx: ResidencyTx,
    f: FamilyInvitation,
    by: AuditBy,
  ): Promise<Result<{ memberId: string; occupancyId: string }, DomainError>> {
    const prop = await this.d.properties.find(f.tenantId, f.propertyId);
    if (!prop) return err(notFound());
    const limit = await this.d.limits.memberLimit(f.tenantId);
    const member = await this.addMember(
      tx,
      {
        tenantId: f.tenantId,
        propertyId: f.propertyId,
        hasUnits: prop.hasUnits,
        limit,
        name: f.inviteeName,
        mobile: f.inviteeMobile,
        email: f.inviteeEmail,
      },
      by,
      null,
    );
    if (!member.ok) return member;
    const occupancy = await this.addOccupancy(
      tx,
      { tenantId: f.tenantId, propertyId: f.propertyId, unitId: f.unitId },
      { memberId: member.value.id, type: 'family', startDate: residencyToday(this.d.clock.now()), isPrimary: false },
      by,
    );
    if (!occupancy.ok) return occupancy;
    return ok({ memberId: member.value.id, occupancyId: occupancy.value.id });
  }

  private async familyAudit(tx: ResidencyTx, f: FamilyInvitation, action: string, by: AuditBy): Promise<void> {
    await tx.audit.record({
      ...by,
      action,
      entityType: 'family_invitation',
      entityId: f.id,
      tenantId: f.tenantId,
      propertyId: f.propertyId,
      // M5: the invitee is keyed by the contact subject (linked later under the user); the PII fields are in `after`.
      after: {
        unitId: f.unitId,
        status: f.status,
        inviteeName: f.inviteeName,
        inviteeMobile: f.inviteeMobile,
        inviteeEmail: f.inviteeEmail,
      },
      pii: {
        subjectId: this.d.subjects.forContact({ mobile: f.inviteeMobile, email: f.inviteeEmail }) ?? f.id,
        fields: ['inviteeName', 'inviteeMobile', 'inviteeEmail'],
      },
    });
  }

  /**
   * Sends the CONSUMER invitation once the family member exists, after the commit (identity is another context;
   * a failure is tolerated, ADR-0005). The member is linked to the invitation so that acceptance links it.
   */
  private async sendFamilyInvitation(
    f: FamilyInvitation,
    actor: Actor,
    meta: RequestMeta,
    memberId: string | null,
  ): Promise<void> {
    const target =
      f.inviteeMobile !== null ? { mobile: f.inviteeMobile, email: null } : { mobile: null, email: f.inviteeEmail };
    const sent = await this.d.consumers.inviteConsumer({
      tenantId: f.tenantId,
      propertyId: f.propertyId,
      ...target,
      invitedByUserId: actor.userId,
      requestId: meta.requestId,
    });
    if (!sent.ok || memberId === null) return;
    await writeIn(this.d, f.tenantId, f.propertyId, actor, (tx) =>
      tx.members.setInvitation(memberId, sent.value.invitationId).then(() => ok(true)),
    );
  }
}
