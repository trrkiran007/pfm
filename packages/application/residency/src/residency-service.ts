import {
  abortable,
  activeTenant,
  appError,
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
  assertSinglePrimaryPerUnit,
  changePrimaryContact,
  createMember,
  createOccupancy,
  endOccupancy,
  isIsoDate,
  transitionMemberStatus,
  updateMemberProfile,
  validateMemberImport,
  type Member,
  type MemberInput,
  type MemberProfilePatch,
  type MemberStatus,
  type Occupancy,
  type OccupancyType,
  type RowIssue,
} from '@propsquare/domain-residency';
import {
  domainError,
  err,
  ok,
  parseCsv,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { ResidencyEvents } from './events';
import type { MemberFilter, OccupancyWithMember, ResidencyDeps, ResidencyTx, R } from './ports';
import { residencyToday } from './dates';

const versionConflict = () =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The record was changed by someone else; reload and retry');
const invalid = (field: string, message: string) =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const notFound = () => domainError(AppErrorCodes.NOT_FOUND, 'Not found');
const PLAN_LIMIT = (limit: number) =>
  appError(AppErrorCodes.PLAN_LIMIT_REACHED, `The plan allows at most ${limit} members`, [{ limit }]);

export interface MemberImportOptions {
  readonly dryRun: boolean;
  /** Send a CONSUMER invitation to each created member with a contact (MEM-05, IAM-04). */
  readonly invite: boolean;
}

export interface MemberImportOutcome {
  readonly dryRun: boolean;
  readonly total: number;
  readonly valid: number;
  readonly created: number;
  readonly invitesSent: number;
  readonly inviteFailures: number;
  readonly errors: readonly RowIssue[];
}

export interface OccupancyInputDto {
  readonly memberId: string;
  readonly type: OccupancyType;
  readonly startDate: string;
  readonly endDate?: string | null;
  readonly isPrimary: boolean;
}

export interface PrimaryChangeInput {
  readonly memberId: string;
  readonly effectiveDate: string;
  /** Existing occupancy of the new primary to promote; null/absent adds a new occupancy. */
  readonly occupancyId?: string | null;
  readonly occupancyType?: OccupancyType;
}

export interface MyUnit {
  readonly propertyId: string;
  readonly unitId: string;
  readonly unitCode: string | null;
  readonly memberId: string;
  readonly type: OccupancyType;
  readonly isPrimary: boolean;
  readonly startDate: string;
  readonly endDate: string | null;
}

export interface LinkInvitedMemberInput {
  readonly tenantId: string;
  readonly invitationId: string;
  readonly userId: string;
  readonly requestId: string;
}

/**
 * Residency use cases (MEM-01..09, BR-ACC-02, BR-ACC-04, IAM-04 links). Every method authorises
 * before touching data (BR-ACC-01). Out-of-scope records are audited 404s. Writes record audit and
 * outbox entries in the same transaction; personal data goes through the PII side-car (ADR-0014).
 */
export class ResidencyService {
  constructor(private readonly d: ResidencyDeps) {}

  // ---------------- Members (MEM-01, MEM-04, MEM-09) ----------------

  async listMembers(
    actor: Actor,
    propertyId: string,
    filter: MemberFilter,
    page: PageRequest,
    meta: RequestMeta,
  ): R<Page<Member>> {
    const t = await this.access(actor, propertyId, 'member:read', meta, 'member');
    if (!t.ok) return t;
    return ok(await this.read(t.value, propertyId, actor, (tx) => tx.members.list(filter, page)));
  }

  async getMember(actor: Actor, propertyId: string, memberId: string, meta: RequestMeta): R<Member> {
    const t = await this.access(actor, propertyId, 'member:read', meta, 'member', memberId);
    if (!t.ok) return t;
    const m = await this.read(t.value, propertyId, actor, (tx) => tx.members.get(memberId));
    return m ? ok(m) : this.notFoundFor(actor, 'member:read', t.value, propertyId, 'member', memberId, meta);
  }

  async createMember(actor: Actor, propertyId: string, input: MemberInput, meta: RequestMeta): R<Member> {
    const t = await this.access(actor, propertyId, 'member:create', meta, 'member');
    if (!t.ok) return t;
    const prop = await this.d.properties.find(t.value, propertyId);
    if (!prop) return this.notFoundFor(actor, 'member:create', t.value, propertyId, 'member', '', meta);
    const limit = await this.d.limits.memberLimit(t.value);
    return abortable(() =>
      this.write(
        t.value,
        propertyId,
        actor,
        async (tx) => {
          await tx.members.lockPropertyForNumbers();
          if (limit !== null) {
            await tx.members.lockTenantForLimits();
            if ((await tx.members.countForTenant()) + 1 > limit) return err(PLAN_LIMIT(limit));
          }
          const index = await tx.members.contactIndex();
          const mobile = input.mobile ? input.mobile.replace(/[\s-]/g, '') : null;
          const email = input.email ? input.email.trim().toLowerCase() : null;
          if (mobile && index.mobiles.includes(mobile))
            return err(invalid('mobile', 'is already held by a member of this property'));
          if (email && index.emails.includes(email))
            return err(invalid('email', 'is already held by a member of this property'));
          if (input.memberNo && index.memberNos.includes(input.memberNo))
            return err(invalid('memberNo', 'is already used in this property'));
          const memberNo = input.memberNo ?? (prop.hasUnits ? null : await tx.members.nextMemberNo());
          const member = must(
            createMember(
              { id: this.d.ids.next(), tenantId: t.value, propertyId },
              { ...input, memberNo },
              { propertyHasUnits: prop.hasUnits },
            ),
          );
          await tx.members.insert(member);
          await this.memberCreatedEffects(tx, member, actor, meta);
          return ok(member);
        },
        limit !== null,
      ),
    );
  }

  async updateMember(
    actor: Actor,
    propertyId: string,
    memberId: string,
    patch: MemberProfilePatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Member> {
    const t = await this.access(actor, propertyId, 'member:update', meta, 'member', memberId);
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, async (tx) => {
        const before = await tx.members.get(memberId);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        const after = must(updateMemberProfile(before, patch));
        const dup = await this.duplicateContact(tx, before, after);
        if (dup) return err(dup);
        if (!(await tx.members.update(after, expectedVersion))) return err(versionConflict());
        await this.memberUpdatedAudit(tx, before, after, actor, meta, 'residency.member.updated');
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'member:update', t.value, propertyId, 'member', memberId, meta);
    return result;
  }

  /** MEM-09: invited → active ↔ suspended; any → archived. Archiving never deletes (BR-ACC-04). */
  async changeMemberStatus(
    actor: Actor,
    propertyId: string,
    memberId: string,
    to: MemberStatus,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Member> {
    const t = await this.access(actor, propertyId, 'member:update', meta, 'member', memberId);
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, async (tx) => {
        const before = await tx.members.get(memberId);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        const after = must(transitionMemberStatus(before, to));
        if (!(await tx.members.update(after, expectedVersion))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.member.status-changed',
          entityType: 'member',
          entityId: memberId,
          tenantId: t.value,
          propertyId,
          before: { status: before.status },
          after: { status: after.status },
        });
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'member:update', t.value, propertyId, 'member', memberId, meta);
    return result;
  }

  /**
   * MEM-05: CSV import of members and their occupancies. Dry run validates and writes nothing. Otherwise
   * valid rows load and invalid rows are reported by line; a plan limit breach rejects the whole file.
   * Invitations are sent after the import commits (identity is another context) and linked back.
   */
  async importMembers(
    actor: Actor,
    propertyId: string,
    csvText: string,
    opts: MemberImportOptions,
    meta: RequestMeta,
  ): R<MemberImportOutcome> {
    const t = await this.access(actor, propertyId, 'member:create', meta, 'member');
    if (!t.ok) return t;
    const tenantId = t.value;
    const parsed = parseCsv(csvText);
    if (!parsed.ok) return parsed;
    const prop = await this.d.properties.find(tenantId, propertyId);
    if (!prop) return this.notFoundFor(actor, 'member:create', tenantId, propertyId, 'member', '', meta);

    const codes = [
      ...new Set(parsed.value.rows.map((r) => (r.cells.unit_code ?? '').trim().toLowerCase()).filter((c) => c !== '')),
    ];
    const unitIds = codes.length ? await this.d.units.unitIdsByCodes(tenantId, propertyId, codes) : {};
    const limit = await this.d.limits.memberLimit(tenantId);

    const plan = await this.read(tenantId, propertyId, actor, async (tx) => {
      const index = await tx.members.contactIndex();
      const existingCount = limit !== null ? await this.tenantCount(tx) : 0;
      return { index, existingCount };
    });

    const pure = validateMemberImport(parsed.value.rows, {
      existingMobiles: new Set(plan.index.mobiles),
      existingEmails: new Set(plan.index.emails),
      propertyHasUnits: prop.hasUnits,
    });
    const errors: RowIssue[] = [...pure.errors];
    const existingNos = new Set(plan.index.memberNos);
    const rowsOk = pure.valid.filter((r) => {
      if (r.memberNo !== null && existingNos.has(r.memberNo)) {
        errors.push({ line: r.line, field: 'member_no', message: 'is already used in this property' });
        return false;
      }
      if (r.unitCode !== null && !unitIds[r.unitCode.toLowerCase()]) {
        errors.push({ line: r.line, field: 'unit_code', message: 'is not a unit of this property' });
        return false;
      }
      return true;
    });

    // Primary clashes against current data (MEM-03): the same rule as the database constraint, checked first.
    const primaryUnitIds = [
      ...new Set(
        rowsOk.flatMap((r) =>
          r.occupancy?.isPrimary && r.unitCode !== null ? [unitIds[r.unitCode.toLowerCase()] ?? ''] : [],
        ),
      ),
    ].filter((id) => id !== '');
    if (primaryUnitIds.length) {
      const existing = await this.read(tenantId, propertyId, actor, (tx) => tx.occupancies.forUnits(primaryUnitIds));
      for (const r of rowsOk) {
        const occ = r.occupancy;
        if (!occ?.isPrimary || r.unitCode === null) continue;
        const unitId = unitIds[r.unitCode.toLowerCase()];
        const clash = existing.some(
          (o) => o.unitId === unitId && o.isPrimary && overlapsRow(o, occ.startDate, occ.endDate),
        );
        if (clash)
          errors.push({
            line: r.line,
            field: 'primary',
            message: 'a primary billing contact for this unit already overlaps this period',
          });
      }
    }
    const finalRows = rowsOk.filter((r) => !errors.some((e) => e.line === r.line));
    const total = parsed.value.rows.length;
    const base = { dryRun: opts.dryRun, total, valid: finalRows.length, invitesSent: 0, inviteFailures: 0 };
    const sortedErrors = [...errors].sort((a, b) => a.line - b.line);

    if (limit !== null && plan.existingCount + finalRows.length > limit) return err(PLAN_LIMIT(limit));
    if (opts.dryRun) return ok({ ...base, created: 0, errors: sortedErrors });

    const created = await abortable(() =>
      this.write(tenantId, propertyId, actor, async (tx) => {
        await tx.members.lockPropertyForNumbers();
        if (limit !== null) await tx.members.lockTenantForLimits();
        const createdMembers: Member[] = [];
        for (const r of finalRows) {
          const unitId = r.unitCode !== null ? (unitIds[r.unitCode.toLowerCase()] ?? null) : null;
          const memberNo = r.memberNo ?? (prop.hasUnits ? null : await tx.members.nextMemberNo());
          const member = must(
            createMember(
              { id: this.d.ids.next(), tenantId, propertyId },
              {
                name: r.name,
                mobile: r.mobile,
                email: r.email,
                preferredLanguage: r.preferredLanguage,
                memberNo,
              },
              { propertyHasUnits: prop.hasUnits },
            ),
          );
          await tx.members.insert(member);
          await this.memberCreatedEffects(tx, member, actor, meta);
          if (unitId && r.occupancy) {
            await tx.occupancies.lockUnit(unitId);
            const occ = must(
              createOccupancy(
                { id: this.d.ids.next(), tenantId, propertyId, unitId },
                {
                  memberId: member.id,
                  type: r.occupancy.type,
                  startDate: r.occupancy.startDate,
                  endDate: r.occupancy.endDate,
                  isPrimary: r.occupancy.isPrimary,
                },
              ),
            );
            const current = await tx.occupancies.forUnit(unitId);
            must(assertSinglePrimaryPerUnit([...current, occ]));
            await tx.occupancies.insert(occ);
            await this.occupancyEffects(tx, occ, 'created', actor, meta);
          }
          createdMembers.push(member);
        }
        return ok(createdMembers);
      }),
    );
    if (!created.ok) return created;

    let invitesSent = 0;
    let inviteFailures = 0;
    if (opts.invite) {
      for (const m of created.value) {
        const target = m.mobile !== null ? { mobile: m.mobile, email: null } : { mobile: null, email: m.email };
        const sent = await this.d.consumers.inviteConsumer({
          tenantId,
          propertyId,
          ...target,
          invitedByUserId: actor.userId,
          requestId: meta.requestId,
        });
        if (sent.ok) {
          invitesSent++;
          await this.write(tenantId, propertyId, actor, (tx) =>
            tx.members.setInvitation(m.id, sent.value.invitationId).then(() => ok(true)),
          );
        } else {
          inviteFailures++;
        }
      }
    }
    return ok({ ...base, created: created.value.length, invitesSent, inviteFailures, errors: sortedErrors });
  }

  // ---------------- Occupancy (MEM-02, MEM-03, MEM-06) ----------------

  async listOccupancies(actor: Actor, propertyId: string, unitId: string, meta: RequestMeta): R<Occupancy[]> {
    const t = await this.access(actor, propertyId, 'member:read', meta, 'occupancy', unitId);
    if (!t.ok) return t;
    const exists = await this.d.units.existingUnitIds(t.value, propertyId, [unitId]);
    if (exists.length === 0)
      return this.notFoundFor(actor, 'member:read', t.value, propertyId, 'occupancy', unitId, meta);
    return ok(await this.read(t.value, propertyId, actor, (tx) => tx.occupancies.forUnit(unitId)));
  }

  async addOccupancy(
    actor: Actor,
    propertyId: string,
    unitId: string,
    input: OccupancyInputDto,
    meta: RequestMeta,
  ): R<Occupancy> {
    const t = await this.access(actor, propertyId, 'member:create', meta, 'occupancy', unitId);
    if (!t.ok) return t;
    const exists = await this.d.units.existingUnitIds(t.value, propertyId, [unitId]);
    if (exists.length === 0)
      return this.notFoundFor(actor, 'member:create', t.value, propertyId, 'occupancy', unitId, meta);
    return abortable(() =>
      this.write(t.value, propertyId, actor, async (tx) => {
        const member = await tx.members.get(input.memberId);
        if (!member) return err(invalid('memberId', 'is not a member of this property'));
        if (member.status === 'archived')
          return err(invalid('memberId', 'an archived member cannot be linked to a unit'));
        await tx.occupancies.lockUnit(unitId);
        const occ = must(createOccupancy({ id: this.d.ids.next(), tenantId: t.value, propertyId, unitId }, input));
        const current = await tx.occupancies.forUnit(unitId);
        const check = assertSinglePrimaryPerUnit([...current, occ]);
        if (!check.ok) return check;
        await tx.occupancies.insert(occ);
        await this.occupancyEffects(tx, occ, 'created', actor, meta);
        return ok(occ);
      }),
    );
  }

  /** MEM-06: move-out ends the occupancy on a date; dues stay on the unit (billing reads history). */
  async endOccupancy(
    actor: Actor,
    propertyId: string,
    occupancyId: string,
    endDate: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Occupancy> {
    const t = await this.access(actor, propertyId, 'member:update', meta, 'occupancy', occupancyId);
    if (!t.ok) return t;
    const result = await abortable(() =>
      this.write(t.value, propertyId, actor, async (tx) => {
        const before = await tx.occupancies.get(occupancyId);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        await tx.occupancies.lockUnit(before.unitId);
        const after = must(endOccupancy(before, endDate));
        if (!(await tx.occupancies.update(after, expectedVersion))) return err(versionConflict());
        await this.occupancyEffects(tx, after, 'ended', actor, meta);
        return ok(after);
      }),
    );
    if (!result.ok && result.error.code === AppErrorCodes.NOT_FOUND)
      return this.notFoundFor(actor, 'member:update', t.value, propertyId, 'occupancy', occupancyId, meta);
    return result;
  }

  /**
   * MEM-03: exactly one primary billing contact per unit. The change closes the current primary at the
   * effective date and promotes the new one; history keeps who was primary when. Audited.
   */
  async changePrimaryContact(
    actor: Actor,
    propertyId: string,
    unitId: string,
    input: PrimaryChangeInput,
    meta: RequestMeta,
  ): R<Occupancy[]> {
    const t = await this.access(actor, propertyId, 'member:update', meta, 'occupancy', unitId);
    if (!t.ok) return t;
    const exists = await this.d.units.existingUnitIds(t.value, propertyId, [unitId]);
    if (exists.length === 0)
      return this.notFoundFor(actor, 'member:update', t.value, propertyId, 'occupancy', unitId, meta);
    if (!isIsoDate(input.effectiveDate))
      return err(invalid('effectiveDate', 'must be a calendar date in YYYY-MM-DD form'));
    return abortable(() =>
      this.write(t.value, propertyId, actor, async (tx) => {
        const member = await tx.members.get(input.memberId);
        if (!member) return err(invalid('memberId', 'is not a member of this property'));
        if (member.status === 'archived')
          return err(invalid('memberId', 'an archived member cannot be the primary contact'));
        await tx.occupancies.lockUnit(unitId);
        const before = await tx.occupancies.forUnit(unitId);
        const next = must(
          changePrimaryContact(before, {
            scope: { tenantId: t.value, propertyId, unitId },
            targetOccupancyId: input.occupancyId ?? null,
            newPrimaryMemberId: input.memberId,
            effectiveDate: input.effectiveDate,
            newId: this.d.ids.next(),
            ...(input.occupancyType ? { newType: input.occupancyType } : {}),
          }),
        );
        must(assertSinglePrimaryPerUnit(next));
        const previous = new Map(before.map((o) => [o.id, o]));
        const changed: Occupancy[] = [];
        for (const o of next) {
          const prev = previous.get(o.id);
          if (!prev) {
            await tx.occupancies.insert(o);
            changed.push(o);
          } else if (prev.version !== o.version) {
            if (!(await tx.occupancies.update(o, prev.version))) return err(versionConflict());
            changed.push(o);
          }
        }
        const previousPrimary = before.find(
          (o) =>
            o.isPrimary &&
            o.startDate <= input.effectiveDate &&
            (o.endDate === null || input.effectiveDate < o.endDate),
        );
        const previousMemberId = previousPrimary?.memberId ?? null;
        for (const o of changed) await this.occupancyEffects(tx, o, 'changed', actor, meta);
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.primary-contact.changed',
          entityType: 'unit',
          entityId: unitId,
          tenantId: t.value,
          propertyId,
          before: { memberId: previousMemberId },
          after: { memberId: input.memberId, effectiveDate: input.effectiveDate },
        });
        await tx.outbox.append({
          type: ResidencyEvents.PrimaryContactChanged,
          tenantId: t.value,
          propertyId,
          aggregateId: unitId,
          payload: { unitId, memberId: input.memberId, previousMemberId, effectiveDate: input.effectiveDate },
        });
        return ok(next.filter((o) => o.isPrimary || changed.some((c) => c.id === o.id)));
      }),
    );
  }

  // ---------------- Consumer (BR-ACC-02, MEM-08) ----------------

  /** BR-ACC-02: the units where the signed-in user's member holds an active occupancy today. */
  async myUnits(actor: Actor, meta: RequestMeta): R<MyUnit[]> {
    const t = await this.meAccess(actor, 'member:read', meta);
    if (!t.ok) return t;
    const today = residencyToday(this.d.clock.now());
    const rows = await this.d.uow.run(
      { tenantId: t.value, propertyId: null, userId: actor.userId, tenantWide: true },
      async (tx) => {
        const members = (await tx.members.byUserInTenant(actor.userId)).filter((m) => m.status !== 'archived');
        if (members.length === 0) return [] as OccupancyWithMember[];
        return tx.occupancies.activeForMembers(
          members.map((m) => m.id),
          today,
        );
      },
    );
    const byProperty = new Map<string, string[]>();
    for (const r of rows)
      byProperty.set(r.occupancy.propertyId, [...(byProperty.get(r.occupancy.propertyId) ?? []), r.occupancy.unitId]);
    const codes = new Map<string, string>();
    for (const [propertyId, unitIds] of byProperty) {
      for (const u of await this.d.units.unitRefs(t.value, propertyId, unitIds)) codes.set(u.id, u.code);
    }
    return ok(
      rows.map((r) => ({
        propertyId: r.occupancy.propertyId,
        unitId: r.occupancy.unitId,
        unitCode: codes.get(r.occupancy.unitId) ?? null,
        memberId: r.occupancy.memberId,
        type: r.occupancy.type,
        isPrimary: r.occupancy.isPrimary,
        startDate: r.occupancy.startDate,
        endDate: r.occupancy.endDate,
      })),
    );
  }

  async myProfile(actor: Actor, meta: RequestMeta): R<Member> {
    const t = await this.meAccess(actor, 'member:read', meta);
    if (!t.ok) return t;
    const m = await this.ownMember(t.value, actor);
    return m ? ok(m) : err(notFound());
  }

  async updateMyProfile(
    actor: Actor,
    patch: MemberProfilePatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Member> {
    const t = await this.meAccess(actor, 'member:update', meta);
    if (!t.ok) return t;
    const current = await this.ownMember(t.value, actor);
    if (!current) return err(notFound());
    return abortable(() =>
      this.write(t.value, current.propertyId, actor, async (tx) => {
        const before = await tx.members.get(current.id);
        if (!before) return err(notFound());
        if (before.version !== expectedVersion) return err(versionConflict());
        const after = must(updateMemberProfile(before, patch));
        const dup = await this.duplicateContact(tx, before, after);
        if (dup) return err(dup);
        if (!(await tx.members.update(after, expectedVersion))) return err(versionConflict());
        await this.memberUpdatedAudit(tx, before, after, actor, meta, 'residency.member.profile-updated');
        return ok(after);
      }),
    );
  }

  // ---------------- Invitation link (IAM-04, E2E-01) ----------------

  /**
   * Published command, called after an invitation is accepted: links the invited member to the new user
   * and activates the member. Idempotent; a member already linked to the same user is left unchanged.
   * An invitation without a member (a staff invitation) is a no-op.
   */
  async linkInvitedMember(input: LinkInvitedMemberInput): R<{ memberId: string } | null> {
    const scope = { tenantId: input.tenantId, propertyId: null, userId: input.userId, tenantWide: true };
    const actor = { userId: input.userId } as Actor;
    const meta = { requestId: input.requestId, ip: null, userAgent: null };
    return abortable(() =>
      this.d.uow.run(scope, async (tx) => {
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
        if (!(await tx.members.update(next, m.version))) return err(versionConflict());
        await tx.audit.record({
          ...auditBy(actor, meta),
          action: 'residency.member.linked',
          entityType: 'member',
          entityId: m.id,
          tenantId: input.tenantId,
          propertyId: m.propertyId,
          before: { userId: null, status: m.status },
          after: { userId: input.userId, status: next.status },
        });
        return ok({ memberId: m.id });
      }),
    );
  }

  // ---------------- internals ----------------

  private async memberCreatedEffects(tx: ResidencyTx, member: Member, actor: Actor, meta: RequestMeta): Promise<void> {
    await tx.audit.record({
      ...auditBy(actor, meta),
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
      pii: { subjectId: member.id, fields: ['name', 'mobile', 'email'] },
    });
    await tx.outbox.append({
      type: ResidencyEvents.MemberCreated,
      tenantId: member.tenantId,
      propertyId: member.propertyId,
      aggregateId: member.id,
      payload: { memberNo: member.memberNo, status: member.status },
    });
  }

  private async memberUpdatedAudit(
    tx: ResidencyTx,
    before: Member,
    after: Member,
    actor: Actor,
    meta: RequestMeta,
    action: string,
  ): Promise<void> {
    const pick = (m: Member) => ({
      name: m.name,
      mobile: m.mobile,
      email: m.email,
      preferredLanguage: m.preferredLanguage,
      notificationPrefs: m.notificationPrefs,
    });
    await tx.audit.record({
      ...auditBy(actor, meta),
      action,
      entityType: 'member',
      entityId: after.id,
      tenantId: after.tenantId,
      propertyId: after.propertyId,
      before: pick(before),
      after: pick(after),
      pii: { subjectId: after.id, fields: ['name', 'mobile', 'email'] },
    });
  }

  private async occupancyEffects(
    tx: ResidencyTx,
    o: Occupancy,
    action: 'created' | 'ended' | 'changed',
    actor: Actor,
    meta: RequestMeta,
  ): Promise<void> {
    await tx.audit.record({
      ...auditBy(actor, meta),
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
  private async duplicateContact(tx: ResidencyTx, before: Member, after: Member): Promise<DomainError | null> {
    if (after.mobile === null && after.email === null)
      return invalid('mobile', 'a mobile number or an email is required');
    const index = await tx.members.contactIndex();
    if (after.mobile !== null && after.mobile !== before.mobile && index.mobiles.includes(after.mobile))
      return invalid('mobile', 'is already held by a member of this property');
    if (after.email !== null && after.email !== before.email && index.emails.includes(after.email))
      return invalid('email', 'is already held by a member of this property');
    return null;
  }

  private async tenantCount(tx: ResidencyTx): Promise<number> {
    return tx.members.countForTenant();
  }

  private async ownMember(tenantId: string, actor: Actor): Promise<Member | null> {
    const members = await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId, tenantWide: true }, (tx) =>
      tx.members.byUserInTenant(actor.userId),
    );
    const live = members.filter((m) => m.status !== 'archived');
    return live.find((m) => m.propertyId === actor.activePropertyId) ?? live[0] ?? null;
  }

  /** Staff authorisation: property-scoped grant, property exists, ORG-04 module enabled. */
  private async access(
    actor: Actor,
    propertyId: string,
    permission: Permission,
    meta: RequestMeta,
    entityType: string,
    entityId: string | null = null,
  ): R<string> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType, entityId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    // Qualified grants (CONSUMER `RU own_profile`) never reach staff member records.
    if (!g.value.unrestricted)
      return err(domainError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [{ permission }]));
    if (!(await this.d.properties.find(tid.value, propertyId)))
      return notFoundLogged(this.d.denials, actor, permission, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId, 'members')))
      return err(
        domainError(AppErrorCodes.MODULE_DISABLED, 'The members module is not enabled for this property', [
          { module: 'members' },
        ]),
      );
    return ok(tid.value);
  }

  /** Consumer authorisation: the user's own profile or own units in the active tenant (IAM-05, BR-ACC-02). */
  private async meAccess(actor: Actor, permission: Permission, meta: RequestMeta): R<string> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(this.d.denials, actor, permission, { tenantId: tid.value, entityType: 'member' }, meta);
    if (!g.ok) return g;
    return ok(tid.value);
  }

  private read<T>(tenantId: string, propertyId: string, actor: Actor, fn: (tx: ResidencyTx) => Promise<T>): Promise<T> {
    return this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, fn);
  }

  private write<T>(
    tenantId: string,
    propertyId: string,
    actor: Actor,
    fn: (tx: ResidencyTx) => Promise<Result<T, DomainError>>,
    tenantWide = false,
  ) {
    return this.d.uow.run({ tenantId, propertyId, userId: actor.userId, tenantWide }, fn);
  }

  private async notFoundFor(
    actor: Actor,
    permission: Permission,
    tenantId: string,
    propertyId: string,
    entityType: string,
    entityId: string,
    meta: RequestMeta,
  ): R<never> {
    return notFoundLogged(
      this.d.denials,
      actor,
      permission,
      { tenantId, propertyId, entityType, entityId: entityId || null },
      meta,
    );
  }
}

/** Half-open overlap of an existing primary (end may be null) with an import row's period. */
function overlapsRow(o: Pick<Occupancy, 'startDate' | 'endDate'>, start: string, end: string | null): boolean {
  const aBeforeBEnd = end === null || o.startDate < end;
  const bBeforeAEnd = o.endDate === null || start < o.endDate;
  return aBeforeBEnd && bBeforeAEnd;
}
