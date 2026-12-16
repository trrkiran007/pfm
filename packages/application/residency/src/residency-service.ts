import { abortable, auditBy, type Page, type PageRequest, type RequestMeta } from '@propsquare/application-kernel';
import {
  assertSinglePrimaryPerUnit,
  changePrimaryContact,
  createMember,
  createOccupancy,
  endOccupancy,
  isActiveOn,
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
import { AppErrorCodes, must } from '@propsquare/application-kernel';
import {
  err,
  ok,
  parseCsv,
  propertyIdsWith,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { ResidencyEvents } from './events';
import type { MemberFilter, OccupancyWithMember, ResidencyDeps, ResidencyTx, R } from './ports';
import { memberIdsByLocalDay } from './dates';
import { consumerAccess, inProperties, notFoundFor, readIn, staffAccess, writeIn } from './context';
import {
  duplicateContact,
  linkInvitedMemberTx,
  memberCreatedEffects,
  memberNotificationPrefsChangedEffects,
  hasContact,
  memberInvitationRequestedEffects,
  memberUpdatedAudit,
  occupancyEffects,
  subjectOfMember,
  type LinkInvitedMemberInput,
} from './effects';
import { invalid, notFound, planLimit, versionConflict } from './errors';

export interface MemberImportOptions {
  readonly dryRun: boolean;
  /** Request a CONSUMER invitation for each created member with a contact (MEM-05, IAM-04, M6). */
  readonly invite: boolean;
}

export interface MemberImportOutcome {
  readonly dryRun: boolean;
  readonly total: number;
  readonly valid: number;
  readonly created: number;
  /** M6: invitations requested by this import. Identity sends them from the outbox, so they arrive after the import. */
  readonly invitesQueued: number;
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
            if ((await tx.members.countForTenant()) + 1 > limit) return err(planLimit(limit));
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
        await memberNotificationPrefsChangedEffects(tx, before, after);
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
    // M8: archiving removes a person from the property, so it needs member:delete; other moves are member:update.
    const permission: Permission = to === 'archived' ? 'member:delete' : 'member:update';
    const t = await this.access(actor, propertyId, permission, meta, 'member', memberId);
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
   * Invitations are requested in the same transaction as the members (outbox, M6) and sent by identity's consumer.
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

    const plan = await this.read(tenantId, propertyId, actor, async (tx) => ({
      index: await tx.members.contactIndex(),
    }));
    // M3: the plan limit is tenant-wide, so the count runs tenant-wide (its own read, not the property's).
    const existingCount =
      limit !== null
        ? await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId, tenantWide: true }, (tx) =>
            tx.members.countForTenant(),
          )
        : 0;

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
    const base = { dryRun: opts.dryRun, total, valid: finalRows.length, invitesQueued: 0 };
    const sortedErrors = [...errors].sort((a, b) => a.line - b.line);

    if (limit !== null && existingCount + finalRows.length > limit) return err(planLimit(limit));
    if (opts.dryRun) return ok({ ...base, created: 0, errors: sortedErrors });

    const created = await abortable(() =>
      this.write(
        tenantId,
        propertyId,
        actor,
        async (tx) => {
          await tx.members.lockPropertyForNumbers();
          // Checked under the tenant lock before the first insert, so a refusal writes nothing (M3).
          if (limit !== null) {
            await tx.members.lockTenantForLimits();
            if ((await tx.members.countForTenant()) + finalRows.length > limit) return err(planLimit(limit));
          }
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
            if (opts.invite && hasContact(member))
              await memberInvitationRequestedEffects(tx, member, auditBy(actor, meta));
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
        },
        limit !== null,
      ),
    );
    if (!created.ok) return created;

    const invitesQueued = opts.invite ? created.value.filter(hasContact).length : 0;
    return ok({ ...base, created: created.value.length, invitesQueued, errors: sortedErrors });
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
        return ok(
          next.filter((o) => (o.isPrimary && isActiveOn(o, input.effectiveDate)) || changed.some((c) => c.id === o.id)),
        );
      }),
    );
  }

  // ---------------- Consumer (BR-ACC-02, MEM-08) ----------------

  /** BR-ACC-02: the units where the signed-in user's member holds an active occupancy today. */
  async myUnits(actor: Actor, meta: RequestMeta): R<MyUnit[]> {
    const t = await this.meAccess(actor, 'member:read', meta);
    if (!t.ok) return t;
    // M7 (ADR-0012 addendum M1): only properties where the caller's grants carry member:read.
    const allowed = propertyIdsWith(actor, t.value, 'member:read');
    const scope = { tenantId: t.value, propertyId: null, userId: actor.userId, tenantWide: true };
    const members = (await this.d.uow.run(scope, (tx) => tx.members.byUserInTenant(actor.userId))).filter(
      (m) => m.status !== 'archived' && inProperties(allowed, m.propertyId),
    );
    // D2 (BR-MNY-06): each member is judged on the property-local date of its own property; zones are read before the
    // occupancy transaction opens.
    if (members.length === 0) return ok([]);
    const zones = await this.d.properties.timezones(t.value, [...new Set(members.map((m) => m.propertyId))]);
    const rows: OccupancyWithMember[] = await this.d.uow.run(scope, async (tx) => {
      const out: OccupancyWithMember[] = [];
      for (const [day, ids] of memberIdsByLocalDay(members, zones, this.d.clock.now()))
        out.push(...(await tx.occupancies.activeForMembers(ids, day)));
      return out;
    });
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
        await memberNotificationPrefsChangedEffects(tx, before, after);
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
    return abortable(() => this.d.uow.run(scope, (tx) => linkInvitedMemberTx(tx, input)));
  }

  // ---------------- internals ----------------

  private memberCreatedEffects(tx: ResidencyTx, member: Member, actor: Actor, meta: RequestMeta): Promise<void> {
    return memberCreatedEffects(tx, member, auditBy(actor, meta), subjectOfMember(member, this.d.subjects));
  }

  private memberUpdatedAudit(
    tx: ResidencyTx,
    before: Member,
    after: Member,
    actor: Actor,
    meta: RequestMeta,
    action: string,
  ): Promise<void> {
    return memberUpdatedAudit(tx, before, after, auditBy(actor, meta), action, subjectOfMember(after, this.d.subjects));
  }

  private occupancyEffects(
    tx: ResidencyTx,
    o: Occupancy,
    action: 'created' | 'ended' | 'changed',
    actor: Actor,
    meta: RequestMeta,
  ): Promise<void> {
    return occupancyEffects(tx, o, action, auditBy(actor, meta));
  }

  private duplicateContact(tx: ResidencyTx, before: Member, after: Member): Promise<DomainError | null> {
    return duplicateContact(tx, before, after);
  }

  /**
   * The caller's own member in the active property. Only properties where the caller's grants carry member:read
   * count (M7). Without an active property, the caller's member is returned only when there is exactly one.
   */
  private async ownMember(tenantId: string, actor: Actor): Promise<Member | null> {
    const allowed = propertyIdsWith(actor, tenantId, 'member:read');
    const members = await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId, tenantWide: true }, (tx) =>
      tx.members.byUserInTenant(actor.userId),
    );
    const live = members.filter((m) => m.status !== 'archived' && inProperties(allowed, m.propertyId));
    return live.find((m) => m.propertyId === actor.activePropertyId) ?? (live.length === 1 ? (live[0] ?? null) : null);
  }

  private access(
    actor: Actor,
    propertyId: string,
    permission: Permission,
    meta: RequestMeta,
    entityType: string,
    entityId: string | null = null,
  ): R<string> {
    return staffAccess(this.d, actor, propertyId, permission, meta, entityType, entityId);
  }

  private meAccess(actor: Actor, permission: Permission, meta: RequestMeta): R<string> {
    return consumerAccess(this.d, actor, permission, meta);
  }

  private read<T>(tenantId: string, propertyId: string, actor: Actor, fn: (tx: ResidencyTx) => Promise<T>): Promise<T> {
    return readIn(this.d, tenantId, propertyId, actor, fn);
  }

  private write<T>(
    tenantId: string,
    propertyId: string,
    actor: Actor,
    fn: (tx: ResidencyTx) => Promise<Result<T, DomainError>>,
    tenantWide = false,
  ) {
    return writeIn(this.d, tenantId, propertyId, actor, fn, tenantWide);
  }

  private notFoundFor(
    actor: Actor,
    permission: Permission,
    tenantId: string,
    propertyId: string,
    entityType: string,
    entityId: string,
    meta: RequestMeta,
  ): R<never> {
    return notFoundFor(this.d, actor, permission, tenantId, propertyId, entityType, entityId, meta);
  }
}

/** Half-open overlap of an existing primary (end may be null) with an import row's period. */
function overlapsRow(o: Pick<Occupancy, 'startDate' | 'endDate'>, start: string, end: string | null): boolean {
  const aBeforeBEnd = end === null || o.startDate < end;
  const bBeforeAEnd = o.endDate === null || start < o.endDate;
  return aBeforeBEnd && bBeforeAEnd;
}
