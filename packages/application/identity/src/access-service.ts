import {
  abortable,
  activeTenant,
  AppErrorCodes,
  auditBy,
  guard,
  must,
  notFoundLogged,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  acceptInvitation,
  attachInvitedMobile,
  canDeactivate,
  canGrant,
  decideInvitationIssuance,
  effectiveStatus,
  invitationIssuanceWindowStart,
  INVITATION_INVALID,
  identifierKey,
  invitationMatches,
  isLocked,
  isStaffRole,
  recordFailedLogin,
  newInvitation,
  newUser,
  parseIdentifier,
  revokeInvitation,
  USER_PII_FIELDS,
  validatePassword,
  validateRoleTarget,
  type Identifier,
  type Invitation,
  type InvitationStatus,
  type RoleAssignment,
  type User,
} from '@propsquare/domain-identity';
import {
  canSeeProperty,
  domainError,
  err,
  propertyIdsWith,
  type Permission,
  ok,
  type Actor,
  type DomainError,
  type Result,
  type TenantRole,
} from '@propsquare/shared-kernel';
import type { AuthService, AuthTokens, DeviceInput } from './auth-service';
import { IdentityEvents } from './events';
import type { IdentityDeps, IdentityTx, SecretHasher, StaffListItem, TenantSettingsView } from './ports';

type R<T> = Promise<Result<T, DomainError>>;

/**
 * R68 (I7 exit, S-M1; NFR-13): invitation links issued (kind created or shared; outcome issued, or refused with its scope). Ids and
 * codes only: never an address, a token or a tenant name.
 */
export const INVITATION_ISSUANCE_METRIC = 'identity_invitation_issuance';
/** R68 (NFR-13): an issuance was refused over the hourly limit; raised once per tenant per window (the first refusal). */
export const INVITATION_ISSUANCE_LIMIT_ALERT = 'identity_invitation_issuance_limited';

export interface InviteInput {
  readonly email?: string | null;
  readonly mobile?: string | null;
  readonly role: string;
  readonly propertyIds: readonly string[];
}

export interface InvitationView {
  readonly id: string;
  readonly targetKind: 'email' | 'mobile';
  readonly target: string;
  readonly role: TenantRole;
  readonly propertyIds: readonly string[];
  readonly status: InvitationStatus;
  readonly expiresAt: string;
  /**
   * R34 / R61 (additive): `awaiting_in_person` when nothing could be sent and staff have not shared it yet; `shared_in_person`
   * once staff shared a fresh link. Absent: sent. Only while the invitation is effectively pending (R61, defect D1).
   */
  readonly delivery?: 'awaiting_in_person' | 'shared_in_person';
  /** R34 (additive): the version a share request sends. */
  readonly version?: number;
}

/** R34: the fresh token of an invitation shared in person, returned once (never stored in clear, never logged). */
export interface SharedInvitationView {
  readonly invitationId: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly version: number;
  /** R61 (additive): the share is recorded; the list answers shared_in_person while the invitation stays pending. */
  readonly delivery: 'shared_in_person';
}

const PLAN_LIMIT_REACHED = 'PLAN_LIMIT_REACHED';
const invalidInvitation = () => domainError(INVITATION_INVALID, 'This invitation is no longer valid');

/**
 * Staff and consumer access (IAM-03, IAM-04 partial, IAM-05, IAM-09, ORG-06 staff limit).
 * Granting follows section 4: tenant admins grant any tenant role; property managers grant roles
 * below their own level in properties they manage.
 */
export class AccessService {
  constructor(
    private readonly d: IdentityDeps,
    private readonly auth: AuthService,
  ) {}

  private now() {
    return this.d.clock.now();
  }

  /**
   * R68 (S-M1): admits one invitation issuance inside the issuing transaction, under the tenant's RLS and a per-tenant transaction
   * lock (so parallel requests are counted one after another). Over a limit a `refused` row is kept (it never counts against the
   * limit), the refusal is counted, the first refusal of the window alerts, and the answer is 429 RATE_LIMITED.
   */
  private async admitIssuance(
    tx: IdentityTx,
    tenantId: string,
    userId: string,
    kind: 'created' | 'shared',
    settings: TenantSettingsView,
    now: Date,
  ): Promise<DomainError | null> {
    await tx.issuances.lockTenant();
    const used = await tx.issuances.countSince(userId, invitationIssuanceWindowStart(now));
    const refusal = decideInvitationIssuance(used, {
      perUser: settings.invitationIssuesPerUserPerHour,
      perTenant: settings.invitationIssuesPerTenantPerHour,
    });
    if (!refusal) return null;
    await tx.issuances.record({
      id: this.d.ids.next(),
      invitationId: null,
      issuedBy: userId,
      kind: 'refused',
      at: now,
    });
    this.d.monitor?.count(INVITATION_ISSUANCE_METRIC, { kind, outcome: 'refused', scope: refusal.scope });
    if (used.refused === 0)
      this.d.monitor?.alert(INVITATION_ISSUANCE_LIMIT_ALERT, {
        tenantId,
        scope: refusal.scope,
        limit: String(refusal.limit),
      });
    return domainError(AppErrorCodes.RATE_LIMITED, 'Too many invitations issued; try again later', [
      { window: '1h', limit: refusal.limit, scope: refusal.scope },
    ]);
  }

  /** IAM-03 / IAM-04: invite by email or mobile with a role and property list. */
  async invite(actor: Actor, input: InviteInput, meta: RequestMeta): R<InvitationView> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = parseIdentifier(input);
    if (!target.ok) return target;
    const role = validateRoleTarget(input.role, input.propertyIds);
    if (!role.ok) return role;
    const permission = role.value === 'CONSUMER' ? 'member:create' : 'staff:create';
    for (const propertyId of input.propertyIds.length ? input.propertyIds : [null]) {
      const g = await guard(
        this.d.denials,
        actor,
        permission,
        { tenantId: tid.value, propertyId, entityType: 'invitation' },
        meta,
      );
      if (!g.ok) return g;
    }
    const grantable = canGrant(actor.grants, tid.value, role.value, input.propertyIds);
    if (!grantable.ok) return grantable;
    const existing = await this.d.tenancy.existingPropertyIds(tid.value, input.propertyIds);
    if (existing.length !== input.propertyIds.length) {
      // BR-ACC-01: a property that is not in this tenant (or not active) is "not found", and the attempt is audited.
      const missing = input.propertyIds.find((p) => !existing.includes(p)) ?? null;
      return notFoundLogged(
        this.d.denials,
        actor,
        permission,
        { tenantId: tid.value, propertyId: missing, entityType: 'invitation' },
        meta,
      );
    }
    return this.createInvitation(
      tid.value,
      actor.userId,
      target.value,
      role.value,
      input.propertyIds,
      meta,
      auditBy(actor, meta),
    );
  }

  /** ORG-01: the provisioning flow invites the first tenant admin (system call from tenancy). */
  async inviteFirstTenantAdmin(input: {
    tenantId: string;
    email: string | null;
    mobile: string | null;
    invitedByUserId: string;
    requestId: string;
  }): R<{ invitationId: string }> {
    const target = parseIdentifier(input);
    if (!target.ok) return target;
    const meta = { requestId: input.requestId, ip: null, userAgent: null };
    // Idempotent (ADR-0005 published commands): a retry returns the pending invitation.
    const existing = await this.d.uow.run({ tenantId: input.tenantId }, (tx) =>
      tx.invitations.findPending(target.value, 'TENANT_ADMIN', this.now()),
    );
    if (existing) return ok({ invitationId: existing.id });
    const r = await this.createInvitation(
      input.tenantId,
      input.invitedByUserId,
      target.value,
      'TENANT_ADMIN',
      [],
      meta,
      {
        actorUserId: input.invitedByUserId,
        actorKind: 'platform_admin',
        meta,
      },
    );
    return r.ok ? ok({ invitationId: r.value.id }) : r;
  }

  private async createInvitation(
    tenantId: string,
    invitedBy: string,
    target: Identifier,
    role: TenantRole,
    propertyIds: readonly string[],
    meta: RequestMeta,
    by: {
      actorUserId: string | null;
      actorKind: 'user' | 'platform_admin' | 'system' | 'anonymous';
      meta: RequestMeta;
    },
  ): R<InvitationView> {
    const now = this.now();
    const settings = await this.d.tenancy.tenantSettings(tenantId);
    if (!settings) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    const limit = isStaffRole(role) ? await this.d.tenancy.staffUserLimit(tenantId) : null;
    const token = this.d.random.token(32);
    const created = await abortable(() =>
      this.d.uow.run({ tenantId, userId: invitedBy }, async (tx) => {
        if (limit !== null) {
          await tx.assignments.lockTenantStaff(tenantId);
          const used = (await tx.assignments.countActiveStaffUsers()) + (await tx.invitations.countPendingStaff(now));
          if (used + 1 > limit) {
            return err(
              domainError(PLAN_LIMIT_REACHED, `Your plan allows ${limit} staff users; upgrade the plan to add more`, [
                { limit: 'staffUsers', max: limit, current: used },
              ]),
            );
          }
        }
        // R68: the refusal commits its refused row (the transaction is not aborted), and nothing else is written.
        const refused = await this.admitIssuance(tx, tenantId, invitedBy, 'created', settings, now);
        if (refused) return err(refused);
        const inv = newInvitation(
          this.d.ids.next(),
          tenantId,
          target,
          role,
          propertyIds,
          invitedBy,
          now,
          settings.invitationExpiryDays,
        );
        await tx.invitations.insert(inv, this.d.hasher.sha256(token));
        await tx.issuances.record({
          id: this.d.ids.next(),
          invitationId: inv.id,
          issuedBy: invitedBy,
          kind: 'created',
          at: now,
        });
        await tx.audit.record({
          ...by,
          action: 'identity.invitation.created',
          entityType: 'invitation',
          entityId: inv.id,
          tenantId,
          propertyId: propertyIds.length === 1 ? (propertyIds[0] ?? null) : null,
          after: {
            target: target.value,
            targetKind: target.kind,
            role,
            propertyIds,
            expiresAt: inv.expiresAt.toISOString(),
          },
          pii: { subjectId: this.subjectFor(target), fields: ['target'] },
        });
        await tx.outbox.append({
          type: IdentityEvents.InvitationCreated,
          tenantId,
          propertyId: null,
          aggregateId: inv.id,
          payload: { role, propertyIds },
        });
        return ok(inv);
      }),
    );
    if (!created.ok) return created;
    this.d.monitor?.count(INVITATION_ISSUANCE_METRIC, { kind: 'created', outcome: 'issued' });
    const delivery = await this.d.invitationSender.send({
      to: target,
      token,
      tenantName: (await this.d.tenancy.tenantName(tenantId)) ?? '',
      role,
      expiresAt: created.value.expiresAt,
      // I7 slice 5 (OQ-343): the issuance, after the commit.
      invitationId: created.value.id,
      tenantId,
      propertyId: propertyIds.length === 1 ? (propertyIds[0] ?? null) : null,
    });
    // R34 (M5): nothing could be sent (a mobile invitee); it waits for staff to share it in person.
    if (delivery?.delivery === 'awaiting_in_person') {
      await this.d.uow.run({ tenantId, userId: invitedBy }, (tx) =>
        tx.invitations.markAwaitingInPerson(created.value.id, this.now()),
      );
      // R34: only an invitation awaiting an in-person share carries its delivery and version (the share request sends it).
      return ok({ ...view(created.value, now), delivery: 'awaiting_in_person', version: created.value.version });
    }
    return ok(view(created.value, now));
  }

  /**
   * R34 (M5): staff share a pending mobile invitation in person. A fresh token replaces the stored one (the previous link stops
   * working) and is returned once; the audit row records the share, never the token. Same permission as revoking (staff:update),
   * same scope rules; `version` guards a repeated request (a stale one is 409 VERSION_CONFLICT and issues nothing).
   */
  async shareInvitation(
    actor: Actor,
    invitationId: string,
    input: { readonly version: number },
    meta: RequestMeta,
  ): R<SharedInvitationView> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const at = { tenantId: tid.value, entityType: 'invitation', entityId: invitationId };
    const g = await guard(this.d.denials, actor, 'staff:update', at, meta);
    if (!g.ok) return g;
    if (!Number.isSafeInteger(input.version) || input.version < 1)
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'version', message: 'must be a positive whole number' },
        ]),
      );
    const now = this.now();
    const settings = await this.d.tenancy.tenantSettings(tid.value);
    if (!settings) return notFoundLogged(this.d.denials, actor, 'staff:update', at, meta);
    const token = this.d.random.token(32);
    const result = await abortable(() =>
      this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
        const inv = await tx.invitations.get(invitationId);
        if (!inv || !this.inScope(actor, tid.value, inv.propertyIds))
          return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        must(canGrant(actor.grants, tid.value, inv.role, inv.propertyIds));
        if (inv.version !== input.version)
          return err(domainError(AppErrorCodes.VERSION_CONFLICT, 'The invitation changed; reload and retry'));
        const delivery = await tx.invitations.deliveryOf(inv.id);
        if (effectiveStatus(inv, now) !== 'pending' || inv.target.kind !== 'mobile' || delivery === null)
          return err(
            domainError(
              AppErrorCodes.INVALID_STATE,
              'Only a pending invitation awaiting an in-person share can be shared',
            ),
          );
        // R68: a fresh link is an issuance; over the limit nothing is replaced (the link already handed over keeps working).
        const refused = await this.admitIssuance(tx, tid.value, actor.userId, 'shared', settings, now);
        if (refused) return err(refused);
        const next = { ...inv, version: inv.version + 1 };
        if (!(await tx.invitations.update(next, inv.version)))
          return err(domainError(AppErrorCodes.VERSION_CONFLICT, 'The invitation changed; reload and retry'));
        if (!(await tx.invitations.replaceToken(inv.id, this.d.hasher.sha256(token), now)))
          return err(domainError(AppErrorCodes.VERSION_CONFLICT, 'The invitation changed; reload and retry'));
        await tx.issuances.record({
          id: this.d.ids.next(),
          invitationId: inv.id,
          issuedBy: actor.userId,
          kind: 'shared',
          at: now,
        });
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'identity.invitation.shared',
          entityType: 'invitation',
          entityId: inv.id,
          tenantId: tid.value,
          propertyId: inv.propertyIds.length === 1 ? (inv.propertyIds[0] ?? null) : null,
          after: { delivery: 'shared_in_person', version: next.version },
        });
        return ok({
          invitationId: inv.id,
          token,
          expiresAt: inv.expiresAt.toISOString(),
          version: next.version,
          delivery: 'shared_in_person' as const,
        });
      }),
    );
    if (!result.ok && result.error.code === 'NOT_FOUND')
      return notFoundLogged(this.d.denials, actor, 'staff:update', at, meta);
    if (result.ok) this.d.monitor?.count(INVITATION_ISSUANCE_METRIC, { kind: 'shared', outcome: 'issued' });
    return result;
  }

  async listInvitations(
    actor: Actor,
    page: PageRequest,
    status: InvitationStatus | undefined,
    meta: RequestMeta,
  ): R<Page<InvitationView>> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(this.d.denials, actor, 'staff:read', { tenantId: tid.value, entityType: 'invitation' }, meta);
    if (!g.ok) return g;
    const now = this.now();
    // OQ-396 (I7 slice 9) / R61: each item carries its version (what a share request sends) and, while it is effectively pending
    // and only an in-person share can deliver it, its recorded delivery (awaiting_in_person, or shared_in_person once staff
    // shared a link). A revoked, accepted or expired invitation carries none (defect D1). One batched read per page.
    const p = await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
      const listed = await tx.invitations.list(status ? { status } : {}, page);
      const deliveries = await tx.invitations.deliveriesOf(listed.items.map((i) => i.id));
      return { ...listed, deliveries };
    });
    const visible = this.visiblePropertyIds(actor, tid.value, 'staff:read');
    return ok({
      items: p.items
        .filter((i) => visible === null || i.propertyIds.some((x) => visible.includes(x)))
        .map((i) => ({
          ...withDelivery(view(i, now), p.deliveries.get(i.id)),
          version: i.version,
        })),
      nextCursor: p.nextCursor,
    });
  }

  /**
   * R64 m4 (I7 slice 9 fix pass, additive): one invitation as the list shows it (version, and while pending its recorded
   * delivery), for the share screen. staff:read; an invitation the list would not show the caller (missing, another tenant's,
   * or outside the caller's properties) is 404 NOT_FOUND and logged (BR-ACC-01).
   */
  async getInvitation(actor: Actor, invitationId: string, meta: RequestMeta): R<InvitationView> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const at = { tenantId: tid.value, entityType: 'invitation', entityId: invitationId };
    const g = await guard(this.d.denials, actor, 'staff:read', at, meta);
    if (!g.ok) return g;
    const now = this.now();
    const found = await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
      const inv = await tx.invitations.get(invitationId);
      return inv ? { inv, delivery: await tx.invitations.deliveryOf(inv.id) } : null;
    });
    const visible = this.visiblePropertyIds(actor, tid.value, 'staff:read');
    if (!found || (visible !== null && !found.inv.propertyIds.some((x) => visible.includes(x))))
      return notFoundLogged(this.d.denials, actor, 'staff:read', at, meta);
    return ok({ ...withDelivery(view(found.inv, now), found.delivery ?? undefined), version: found.inv.version });
  }

  async revoke(actor: Actor, invitationId: string, meta: RequestMeta): R<InvitationView> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    // Revoking is a staff update (same people who may invite): no right at all is 403 whatever the id.
    const g = await guard(
      this.d.denials,
      actor,
      'staff:update',
      { tenantId: tid.value, entityType: 'invitation', entityId: invitationId },
      meta,
    );
    if (!g.ok) return g;
    const now = this.now();
    const result = await abortable(() =>
      this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
        const inv = await tx.invitations.get(invitationId);
        // Missing, other-tenant, or for properties outside the actor's scope: all "not found" (BR-ACC-01).
        if (!inv || !this.inScope(actor, tid.value, inv.propertyIds))
          return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        must(canGrant(actor.grants, tid.value, inv.role, inv.propertyIds));
        const next = must(revokeInvitation(inv, now));
        // M7: optimistic version check — a concurrent accept or revoke wins exactly once.
        if (!(await tx.invitations.update(next, inv.version)))
          return err(domainError(AppErrorCodes.VERSION_CONFLICT, 'The invitation changed; reload and retry'));
        // R39 (data minimisation): a revoked invitation keeps no member mobile.
        await tx.invitations.clearMemberMobile(inv.id);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'identity.invitation.revoked',
          entityType: 'invitation',
          entityId: inv.id,
          tenantId: tid.value,
          propertyId: null,
          after: { status: 'revoked' },
        });
        await tx.outbox.append({
          type: IdentityEvents.InvitationRevoked,
          tenantId: tid.value,
          propertyId: null,
          aggregateId: inv.id,
          payload: {},
        });
        return ok(view(next, now));
      }),
    );
    if (!result.ok && result.error.code === 'NOT_FOUND')
      return notFoundLogged(
        this.d.denials,
        actor,
        'staff:update',
        { tenantId: tid.value, entityType: 'invitation', entityId: invitationId },
        meta,
      );
    return result;
  }

  /** The invitee asks for a code to the invited identifier (no identifier is taken from the client). */
  async requestInvitationOtp(
    token: string,
    meta: RequestMeta,
  ): R<{ challengeId: string; expiresAt: string; targetKind: 'email' | 'mobile'; maskedTarget: string }> {
    const inv = await this.findByToken(token);
    if (!inv) return err(invalidInvitation());
    const issued = await this.auth.issueChallenge(inv.target, 'invitation', meta, async () => true);
    if (!issued.ok) return issued;
    return ok({ ...issued.value, targetKind: inv.target.kind, maskedTarget: mask(inv.target.value) });
  }

  /**
   * Accept: the invitee proves possession of the invited identifier with an OTP (IAM-01 verified
   * before first use), optionally sets a password and name, and is signed in with the new grants.
   */
  async accept(
    input: {
      token: string;
      challengeId: string;
      code: string;
      /** OQ-27: authenticator code, required when the accepting existing user has 2FA on. */
      totp?: string | null;
      displayName?: string | null;
      password?: string | null;
      device: DeviceInput;
    },
    meta: RequestMeta,
  ): R<AuthTokens> {
    const inv = await this.findByToken(input.token);
    if (!inv) return err(invalidInvitation());
    const verified = await this.auth.verifyChallenge(input.challengeId, inv.target, 'invitation', input.code);
    if (!verified.ok) return verified;
    const now = this.now();
    if (input.password) {
      const pw = validatePassword(input.password, [inv.target.value]);
      if (!pw.ok) return pw;
    }
    const passwordHash = input.password ? await this.d.passwords.hash(input.password) : null;
    const user = await abortable(() =>
      this.d.uow.run({ tenantId: null }, async (tx) => {
        const existing = await tx.users.findByIdentifier(inv.target);
        if (existing) {
          if (existing.status !== 'active') return err(invalidInvitation());
          // OQ-27 (IAM-08): the OTP already proves the identifier; 2FA on the account still needs its code.
          const mfa = this.checkAcceptMfa(existing, input.totp, now);
          if (!mfa.ok) {
            if (input.totp && mfa.error.code !== AppErrorCodes.ACCOUNT_LOCKED) {
              await tx.users.update(recordFailedLogin(existing, now), existing.version);
              await tx.audit.record({
                action: 'identity.login.failed',
                entityType: 'user',
                entityId: existing.id,
                tenantId: null,
                propertyId: null,
                actorUserId: existing.id,
                actorKind: 'user',
                meta,
                after: { method: 'bad_totp', via: 'invitation' },
              });
            }
            return mfa;
          }
          const verifiedUser: User = {
            ...existing,
            emailVerifiedAt: inv.target.kind === 'email' ? (existing.emailVerifiedAt ?? now) : existing.emailVerifiedAt,
            mobileVerifiedAt:
              inv.target.kind === 'mobile' ? (existing.mobileVerifiedAt ?? now) : existing.mobileVerifiedAt,
            displayName: existing.displayName ?? input.displayName?.trim() ?? null,
            passwordHash: existing.passwordHash ?? passwordHash,
            version: existing.version + 1,
          };
          await tx.users.update(verifiedUser, existing.version);
          return ok(verifiedUser);
        }
        const u: User = { ...newUser(this.d.ids.next(), inv.target, input.displayName ?? null, now), passwordHash };
        await tx.users.insert(u);
        await tx.audit.record({
          action: 'identity.user.created',
          entityType: 'user',
          entityId: u.id,
          tenantId: null,
          propertyId: null,
          actorUserId: u.id,
          actorKind: 'user',
          meta,
          after: { email: u.email, mobile: u.mobile, displayName: u.displayName, via: 'invitation' },
          pii: { subjectId: u.id, fields: [...USER_PII_FIELDS] },
        });
        return ok(u);
      }),
    );
    if (!user.ok) return user;
    let memberMobile: string | null = null;
    const accepted = await abortable(() =>
      this.d.uow.run({ tenantId: inv.tenantId, userId: user.value.id }, async (tx) => {
        const fresh = await tx.invitations.get(inv.id);
        if (!fresh || !invitationMatches(fresh, inv.target)) return err(invalidInvitation());
        const next = must(acceptInvitation(fresh, user.value.id, now));
        if (!(await tx.invitations.update(next, fresh.version))) return err(invalidInvitation());
        const have = await tx.assignments.listActiveForUserInTenant(user.value.id, inv.tenantId);
        for (const propertyId of fresh.propertyIds.length ? fresh.propertyIds : [null]) {
          if (have.some((a) => a.role === fresh.role && a.propertyId === propertyId)) continue;
          const a: RoleAssignment = {
            id: this.d.ids.next(),
            tenantId: inv.tenantId,
            userId: user.value.id,
            role: fresh.role,
            propertyId,
            status: 'active',
            grantedBy: fresh.invitedBy,
          };
          await tx.assignments.insert(a);
        }
        await tx.audit.record({
          action: 'identity.invitation.accepted',
          entityType: 'invitation',
          entityId: inv.id,
          tenantId: inv.tenantId,
          propertyId: null,
          actorUserId: user.value.id,
          actorKind: 'user',
          meta,
          after: { role: fresh.role, propertyIds: fresh.propertyIds, userId: user.value.id },
        });
        await tx.outbox.append({
          type: IdentityEvents.InvitationAccepted,
          tenantId: inv.tenantId,
          propertyId: null,
          aggregateId: inv.id,
          payload: { userId: user.value.id, role: fresh.role },
        });
        if (inv.target.kind === 'email') memberMobile = await tx.invitations.memberMobileOf(inv.id);
        return ok(true);
      }),
    );
    if (!accepted.ok) return accepted;
    if (inv.role === 'CONSUMER' && this.d.consumerLinker) {
      // Tolerated failure (ADR-0005): the acceptance stands; the link is retried by the residency side.
      await this.d.consumerLinker
        .linkInvitedMember({
          tenantId: inv.tenantId,
          invitationId: inv.id,
          userId: user.value.id,
          requestId: meta.requestId,
        })
        .catch(() => undefined);
    }
    const signedIn = memberMobile ? await this.attachMemberMobile(user.value, memberMobile, inv, meta) : user.value;
    // R39 (data minimisation): after the attach attempt, whatever its outcome, the invitation forgets the mobile. The
    // acceptance has committed, so a failure here does not undo it.
    if (memberMobile)
      await this.d.uow
        .run({ tenantId: inv.tenantId, userId: user.value.id }, (tx) => tx.invitations.clearMemberMobile(inv.id))
        .catch(() => undefined);
    return ok(
      await this.d.uow.run({ tenantId: null }, (tx) =>
        this.auth.startSession(tx, signedIn, input.device, 'invitation', meta),
      ),
    );
  }

  /**
   * OQ-398 (R36): after an email invitation is accepted, the member's recorded mobile becomes a login identifier of the user
   * (unverified: a mobile OTP proves it at each sign-in). Nothing is attached when the user has a mobile or another user holds
   * it, and a failure here never fails the acceptance (its own transaction). Audited without the number (no PII).
   */
  private async attachMemberMobile(user: User, mobile: string, inv: Invitation, meta: RequestMeta): Promise<User> {
    try {
      // Under the invitation's tenant: the audit row is the tenant's; identity.user is global (no RLS).
      return await this.d.uow.run({ tenantId: inv.tenantId, userId: user.id }, async (tx) => {
        const current = await tx.users.get(user.id);
        if (!current) return user;
        const holder = await tx.users.findByIdentifier({ kind: 'mobile', value: mobile });
        const next = attachInvitedMobile(current, mobile, !!holder && holder.id !== current.id);
        if (!next) return current;
        if (!(await tx.users.update(next, current.version))) return current;
        await tx.audit.record({
          action: 'identity.user.mobile_attached',
          entityType: 'user',
          entityId: current.id,
          tenantId: inv.tenantId,
          propertyId: null,
          actorUserId: current.id,
          actorKind: 'user',
          meta,
          after: { via: 'invitation', invitationId: inv.id },
        });
        return next;
      });
    } catch {
      return user;
    }
  }

  /** OQ-27: a 2FA user accepting an invitation must give a current code; lockout applies as at password sign-in. */
  private checkAcceptMfa(user: User, totp: string | null | undefined, now: Date): Result<true, DomainError> {
    if (!user.mfaEnabled) return ok(true);
    if (isLocked(user, now))
      return err(domainError(AppErrorCodes.ACCOUNT_LOCKED, 'Too many failed attempts; try again later'));
    if (!totp) return err(domainError(AppErrorCodes.MFA_REQUIRED, 'Enter the code from your authenticator app'));
    if (!user.mfaSecretEnc || !this.d.totp.verify(this.d.totp.open(user.mfaSecretEnc), totp, now))
      return err(domainError(AppErrorCodes.INVALID_CREDENTIALS, 'Invalid credentials'));
    return ok(true);
  }

  /** Staff (and optionally consumers) in the tenant, limited to the properties the actor can see. */
  async listUsers(
    actor: Actor,
    page: PageRequest,
    opts: { staffOnly: boolean },
    meta: RequestMeta,
  ): R<Page<StaffListItem>> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    // B1: listing users always needs an unrestricted staff:read; including consumers also needs an
    // unrestricted member:read (qualified grants such as CONSUMER `own_profile` never list others).
    const g = await guard(this.d.denials, actor, 'staff:read', { tenantId: tid.value, entityType: 'user' }, meta);
    if (!g.ok) return g;
    if (selfScoped(g.value))
      return err(domainError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action'));
    let visible = this.visiblePropertyIds(actor, tid.value, 'staff:read');
    if (!opts.staffOnly) {
      const m = await guard(this.d.denials, actor, 'member:read', { tenantId: tid.value, entityType: 'user' }, meta);
      if (!m.ok) return m;
      if (selfScoped(m.value))
        return err(domainError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action'));
      const members = this.visiblePropertyIds(actor, tid.value, 'member:read');
      visible = visible === null ? members : members === null ? visible : visible.filter((x) => members.includes(x));
    }
    const p = await this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, (tx) =>
      tx.assignments.listUsersInTenant({ staffOnly: opts.staffOnly, propertyIds: visible }, page),
    );
    const users = await this.d.uow.run({ tenantId: null }, (tx) => tx.users.getMany(p.items.map((i) => i.userId)));
    return ok({
      items: p.items.map((i) => {
        const u = users.find((x) => x.id === i.userId);
        return {
          userId: i.userId,
          displayName: u?.displayName ?? null,
          email: u?.email ?? null,
          mobile: u?.mobile ?? null,
          // OQ-21: never reveal a user's roles in properties the caller cannot see.
          assignments:
            visible === null
              ? i.assignments
              : i.assignments.filter((a) => a.propertyId !== null && visible.includes(a.propertyId)),
        };
      }),
      nextCursor: p.nextCursor,
    });
  }

  /** IAM-09: deactivate a staff user in this tenant — revokes grants and sessions at once, keeps history. */
  async deactivate(
    actor: Actor,
    userId: string,
    meta: RequestMeta,
  ): R<{ revokedAssignments: number; revokedSessions: number }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    // Deactivation is a staff update: tenant admins, and property managers for staff below their level.
    const g = await guard(
      this.d.denials,
      actor,
      'staff:update',
      { tenantId: tid.value, entityType: 'user', entityId: userId },
      meta,
    );
    if (!g.ok) return g;
    if (userId === actor.userId) return err(domainError(AppErrorCodes.INVALID_STATE, 'You cannot deactivate yourself'));
    const revoked = await abortable(() =>
      this.d.uow.run({ tenantId: tid.value, userId: actor.userId }, async (tx) => {
        const current = await tx.assignments.listActiveForUserInTenant(userId, tid.value);
        // No grants here, or none in the actor's scope: "not found" (BR-ACC-01), audited below.
        if (
          current.length === 0 ||
          !current.some((a) => this.inScope(actor, tid.value, a.propertyId ? [a.propertyId] : []))
        )
          return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        must(canDeactivate(actor.grants, tid.value, current));
        const list = await tx.assignments.revokeForUserInTenant(userId, tid.value, actor.userId);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'identity.user.deactivated',
          entityType: 'user',
          entityId: userId,
          tenantId: tid.value,
          propertyId: null,
          before: { assignments: current.map((a) => ({ role: a.role, propertyId: a.propertyId })) },
          after: { assignments: [] },
        });
        await tx.outbox.append({
          type: IdentityEvents.UserDeactivated,
          tenantId: tid.value,
          propertyId: null,
          aggregateId: userId,
          payload: { revoked: list.length },
        });
        return ok(list.length);
      }),
    );
    if (!revoked.ok && revoked.error.code === 'NOT_FOUND')
      return notFoundLogged(
        this.d.denials,
        actor,
        'staff:update',
        { tenantId: tid.value, entityType: 'user', entityId: userId },
        meta,
      );
    if (!revoked.ok) return revoked;
    const revokedSessions = await this.d.uow.run({ tenantId: null }, (tx) =>
      tx.sessions.revokeForUser(userId, 'deactivated', { tenantId: tid.value }),
    );
    return ok({ revokedAssignments: revoked.value, revokedSessions });
  }

  /** Is at least one of the (property) ids within the actor's grants? Tenant-level targets (no ids) are always in scope. */
  private inScope(actor: Actor, tenantId: string, propertyIds: readonly string[]): boolean {
    return propertyIds.length === 0 || propertyIds.some((p) => canSeeProperty(actor, tenantId, p));
  }

  /** M1: only properties where a grant actually carries `permission`; null = tenant-wide. */
  private visiblePropertyIds(actor: Actor, tenantId: string, permission: Permission): string[] | null {
    return propertyIdsWith(actor, tenantId, permission, { excludeQualifiers: SELF_SCOPED });
  }

  /**
   * M9: audit subject for a person known only by an identifier (invitee). Deterministic, so erasing
   * that person (ADM-08) can shred it by recomputing from their email or mobile.
   */
  private subjectFor(id: Identifier): string {
    return personSubjectOf(this.d.hasher, id);
  }

  private async findByToken(token: string): Promise<Invitation | null> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const ref = await this.d.uow.run({ tenantId: null }, (tx) =>
      tx.invitations.resolveToken(this.d.hasher.sha256(token)),
    );
    if (!ref) return null;
    const inv = await this.d.uow.run({ tenantId: ref.tenantId }, (tx) => tx.invitations.get(ref.invitationId));
    return inv && effectiveStatus(inv, this.now()) === 'pending' ? inv : null;
  }
}

// Only self-scoped qualifiers (own, own_profile) forbid listing others; `below_own_level` limits what a
// property manager may grant, not what they may see.
const SELF_SCOPED = ['own', 'own_profile'] as const;
const selfScoped = (d: { unrestricted: boolean; qualifiers: ReadonlySet<string> }) =>
  !d.unrestricted && SELF_SCOPED.some((q) => d.qualifiers.has(q));

/**
 * M9 / ADR-0014 addendum A: the audit subject of a person known only by an identifier (invitee, unlinked member).
 * Deterministic from the keyed identifier, so erasing that person (ADM-08) can shred it by recomputing it.
 */
export function personSubjectOf(hasher: SecretHasher, id: Identifier): string {
  const h = hasher.hmac(`subject:${identifierKey(id)}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** R61 (defect D1): the recorded delivery is carried only while the invitation is effectively pending. */
function withDelivery(
  v: InvitationView,
  delivery: 'awaiting_in_person' | 'shared_in_person' | undefined,
): InvitationView {
  return delivery && v.status === 'pending' ? { ...v, delivery } : v;
}

function view(i: Invitation, now: Date): InvitationView {
  return {
    id: i.id,
    targetKind: i.target.kind,
    target: i.target.value,
    role: i.role,
    propertyIds: i.propertyIds,
    status: effectiveStatus(i, now),
    expiresAt: i.expiresAt.toISOString(),
  };
}

/** "+91******3210", "j***@example.com" — enough for the invitee to recognise, nothing more. */
export function mask(value: string): string {
  if (value.includes('@')) {
    const [local = '', domain = ''] = value.split('@');
    return `${local.slice(0, 1)}***@${domain}`;
  }
  return `${value.slice(0, 3)}${'*'.repeat(Math.max(0, value.length - 7))}${value.slice(-4)}`;
}
