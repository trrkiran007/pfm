import {
  abort,
  abortable,
  activeTenant,
  AppErrorCodes,
  appError,
  auditBy,
  guard,
  idempotentWrite,
  notFoundLogged,
  type IdempotentResponse,
  type Page,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  ANNOUNCEMENT_ATTACHMENTS_MAX,
  ANNOUNCEMENT_FANOUT_MAX_RESUMES,
  ANNOUNCEMENT_PENDING_UPLOAD_TTL_HOURS,
  ANNOUNCEMENT_TEMPLATE_KEY,
  ATTACHMENT_SNIFF_BYTES,
  DEFAULT_PROPERTY_CHANNELS,
  announcementMachine,
  announcementSourceKey,
  checkStoredAttachment,
  countAudienceChannels,
  decideChannels,
  effectiveTemplates,
  fanOutResumeDecision,
  gateAnnouncementWhatsApp,
  isAnnouncementEditable,
  isAnnouncementWhatsAppReady,
  isExternalChannel,
  QUIET_HOURS_HELD_FOR,
  type QuietHoursInput,
  type QuietHoursSetting,
  parseAudienceSpec,
  scheduledFireDecision,
  validateAnnouncementChannels,
  validateAnnouncementContent,
  validateAttachmentRequest,
  validateScheduledAt,
  type AnnouncementCancelReason,
  type AnnouncementChannelDecision,
  type AnnouncementStatus,
  type AudienceChannelCounts,
  type AudienceSpec,
  type ChannelDecision,
  type ChannelKind,
  type IntakeSkipReason,
  type PreferenceEntry,
} from '@propsquare/domain-communications';
import {
  authorize,
  err,
  isValidTimeZone,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type Permission,
} from '@propsquare/shared-kernel';
import {
  StoredAudienceUnreadable,
  type AnnouncementAttachmentPurgeDeps,
  type AnnouncementFanOutDeps,
  type AnnouncementSchedulerDeps,
  type AnnouncementServiceDeps,
  type AudienceDeps,
  type CommunicationsAnnouncementTx,
  type CommunicationsAnnouncementUnitOfWork,
  type DueAnnouncementRef,
  type OverdueAccountRef,
  type ResidencyAudienceFilter,
  type StoredAnnouncement,
  type StoredAttachment,
} from './announcement-ports';
import type { AnnouncementTitleQuery, ChannelDecisionRecord, PersonRef } from './delivery-ports';
import { CommunicationsEvents } from './events';
import { NoticeDeferred } from './intake';
import type { PropertyMessagingFacts, R } from './ports';
import { quietHoursInputOf, quietHoursOn } from './quiet-hours';

/**
 * I7 slice 7 (COM-04, BR-COM-02, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336, OQ-338; I7.md "Announcements (COM-04)"): the staff
 * use cases of announcements, the consumer's /me read, the audience resolution, the fan-out and the scheduled-send tenant job.
 */

export const ANNOUNCEMENT_CREATE: Permission = 'announcement:create';
export const ANNOUNCEMENT_READ: Permission = 'announcement:read';
export const ANNOUNCEMENT_UPDATE: Permission = 'announcement:update';
export const ANNOUNCEMENT_DELETE: Permission = 'announcement:delete';

/** ADR-0006: the inbox consumer of the fan-out (stable: part of the dedupe key). */
export const ANNOUNCEMENT_FANOUT_CONSUMER = 'communications.announcement-fanout';
/** COM-04: recipients written, and notified, per transaction of the fan-out. */
export const ANNOUNCEMENT_CHUNK_SIZE = 500;
/** COM-04: a fan-out without progress for this long is resumed by the tenant job (a worker died mid-batch). */
export const ANNOUNCEMENT_SEND_RESUME_AFTER_MINUTES = 5;
/** API-07: how long an upload link and a download link stay valid. */
export const ANNOUNCEMENT_UPLOAD_EXPIRES_SECONDS = 600;
export const ANNOUNCEMENT_DOWNLOAD_EXPIRES_SECONDS = 300;
/** COM-04: the most due (or stopped) announcements one tick handles per property; the rest wait for the next tick. */
export const ANNOUNCEMENT_TICK_LIMIT = 100;
/** NFR-13 style: a stopped fan-out the tenant job resumed. */
export const ANNOUNCEMENT_FANOUT_RESUMED = 'announcement_fanout_resumed';
/** R50 M3: a fan-out stopped more than ANNOUNCEMENT_FANOUT_MAX_RESUMES times; nothing resumes it again (ADR-0018 Addendum F). */
export const ANNOUNCEMENT_FANOUT_STUCK_ALERT = 'announcement_fanout_stuck';
/** R47 (OQ-435): a scheduled announcement found more than 24 hours past its time; cancelled `too_late`, never sent. */
export const ANNOUNCEMENT_SCHEDULE_MISSED_ALERT = 'announcement_schedule_missed';
/** R50 M3: a stored audience that no longer parses; that announcement is never fired or resumed again. */
export const ANNOUNCEMENT_AUDIENCE_UNREADABLE_ALERT = 'announcement_audience_unreadable';
/** R48: an overdue account the defaulters audience could not address (no bill-to member now); counted, skipped. */
export const ANNOUNCEMENT_DEFAULTER_NO_BILL_TO = 'announcement_defaulter_no_bill_to';
/** R50 M3 / OQ-409 pattern: a property the tenant job skipped (its timezone is invalid). */
export const ANNOUNCEMENT_SCHEDULER_SKIPPED = 'announcement_scheduler_skipped';
/** R50 M1: an upload request the purge expired (and the metric of a removal that failed). */
export const ANNOUNCEMENT_UPLOAD_EXPIRED = 'announcement_upload_expired';
export const ANNOUNCEMENT_UPLOAD_PURGE_FAILED = 'announcement_upload_purge_failed';

const ENTITY = 'announcement';
const AUDIENCE_PAGE = 1000;
const CONTACT_BATCH = 1000;
const SYSTEM_META: RequestMeta = { requestId: 'communications.worker', ip: null, userAgent: null };
const systemAudit = { actorUserId: null, actorKind: 'system' as const, meta: SYSTEM_META };

// ---------------------------------------------------------------- views ----------------------------------------------------

export interface AnnouncementAttachmentView {
  readonly id: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  /** API-07: a short-lived signed link, on reads of one announcement only; null in lists and write answers. */
  readonly downloadUrl: string | null;
}

export interface AnnouncementView {
  readonly id: string;
  readonly propertyId: string;
  readonly title: string;
  readonly body: string;
  readonly audience: AudienceSpec;
  readonly channels: readonly ChannelKind[];
  readonly status: AnnouncementStatus;
  readonly scheduledAt: string | null;
  readonly sendStartedAt: string | null;
  readonly sentAt: string | null;
  readonly cancelledAt: string | null;
  /** R47: why the system cancelled it when it was due; null when a person cancelled it or it is not cancelled. */
  readonly cancelReason: AnnouncementCancelReason | null;
  readonly recipientCount: number | null;
  readonly attachments: readonly AnnouncementAttachmentView[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

/** COM-04 /me: what a recipient sees (never the audience, the channels or the counts). */
export interface MyAnnouncementView {
  readonly id: string;
  readonly propertyId: string;
  readonly title: string;
  readonly body: string;
  readonly publishedAt: string | null;
  readonly attachments: readonly AnnouncementAttachmentView[];
}

export interface AttachmentUploadView {
  readonly attachmentId: string;
  readonly key: string;
  readonly url: string;
  readonly fields: Record<string, string>;
  readonly expiresAt: string;
  readonly maxBytes: number;
}

export interface AnnouncementInput {
  readonly title: string;
  readonly body: string;
  readonly audience: unknown;
  readonly channels: readonly string[];
}

export interface AnnouncementUpdateInput {
  readonly version: number;
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly audience?: unknown;
  readonly channels?: readonly string[] | undefined;
  /** R49 (OQ-437): a scheduled announcement's new time (future, at most 90 days); refused on a draft. */
  readonly scheduledAt?: Date | undefined;
}

export interface AnnouncementSendInput {
  readonly version: number;
  /** Null to send now; an instant in the future (at most 90 days) to schedule. */
  readonly scheduledAt: Date | null;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

export interface AnnouncementListQuery {
  readonly limit: number;
  readonly cursor?: string | undefined;
  readonly status?: AnnouncementStatus | undefined;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

const attachmentView = (a: StoredAttachment, downloadUrl: string | null = null): AnnouncementAttachmentView => ({
  id: a.id,
  fileName: a.fileName,
  contentType: a.contentType,
  sizeBytes: a.sizeBytes,
  downloadUrl,
});

function announcementView(a: StoredAnnouncement, attachments: readonly AnnouncementAttachmentView[]): AnnouncementView {
  return {
    id: a.id,
    propertyId: a.propertyId,
    title: a.title,
    body: a.body,
    audience: a.audience,
    channels: a.channels,
    status: a.status,
    scheduledAt: iso(a.scheduledAt),
    sendStartedAt: iso(a.sendStartedAt),
    sentAt: iso(a.sentAt),
    cancelledAt: iso(a.cancelledAt),
    cancelReason: a.cancelReason,
    recipientCount: a.recipientCount,
    attachments,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
    version: a.version,
  };
}

/** What an audit row keeps of an announcement: never a person (the audience is ids and codes). */
const auditValue = (a: StoredAnnouncement) => ({
  title: a.title,
  audience: a.audience,
  channels: a.channels,
  status: a.status,
  scheduledAt: iso(a.scheduledAt),
  version: a.version,
});

const forbidden = (permission: Permission): DomainError =>
  appError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [{ permission }]);
const versionConflict = (): DomainError =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The announcement was changed by someone else; reload it');
const invalidState = (from: AnnouncementStatus, to: string): DomainError =>
  appError(AppErrorCodes.INVALID_STATE, `An announcement cannot move from ${from} to ${to}`, [{ status: from }]);
const audienceEmpty = (): DomainError =>
  appError(AppErrorCodes.AUDIENCE_EMPTY, 'The audience of this announcement has no members');
const planLimit = (): DomainError =>
  appError(AppErrorCodes.PLAN_LIMIT_REACHED, "The month's notification volume of the plan is used up", [
    { limit: 'monthlyNotifications' },
  ]);
const timezoneInvalid = (): DomainError =>
  appError(
    AppErrorCodes.PROPERTY_TIMEZONE_INVALID,
    "The property's timezone is not valid; correct it in the property",
    [{ field: 'timezone' }],
  );
const notEditable = (status: AnnouncementStatus): DomainError =>
  appError(AppErrorCodes.INVALID_STATE, `An announcement that is ${status} can no longer be changed`, [{ status }]);
const uploadExpired = (): DomainError =>
  appError(AppErrorCodes.INVALID_STATE, 'The upload request expired; request a new upload', [{ status: 'expired' }]);
const moduleDisabled = (): DomainError =>
  appError(AppErrorCodes.MODULE_DISABLED, 'The communications module is not enabled for this property', [
    { module: 'communications' },
  ]);

/** `announcements/<tenant>/<property>/<announcement>/<attachment>`: UUIDs only (CLAUDE.md section 7). */
export const announcementAttachmentKey = (
  tenantId: string,
  propertyId: string,
  announcementId: string,
  attachmentId: string,
): string => `announcements/${tenantId}/${propertyId}/${announcementId}/${attachmentId}`;

/**
 * R50 M1 (OQ-422): where the signed upload writes, `announcements-pending/<tenant>/<property>/<announcement>/<attachment>`. The
 * confirm copies the object to the final key and checks that copy, so a later post to the still-valid upload policy changes only
 * the pending object; downloads sign the final key only. The purge removes pending objects of requests never confirmed.
 */
export const announcementPendingAttachmentKey = (
  tenantId: string,
  propertyId: string,
  announcementId: string,
  attachmentId: string,
): string => `announcements-pending/${tenantId}/${propertyId}/${announcementId}/${attachmentId}`;

const isUnreadable = (e: unknown): boolean =>
  e instanceof StoredAudienceUnreadable || (e instanceof Error && e.name === 'StoredAudienceUnreadable');

// ---------------------------------------------------------------- audience ----------------------------------------------------

async function pagedIds(
  read: (after: string | null) => Promise<{ readonly items: readonly string[]; readonly next: string | null }>,
): Promise<string[]> {
  const out: string[] = [];
  let after: string | null = null;
  for (;;) {
    const page = await read(after);
    out.push(...page.items);
    if (page.next === null || page.items.length === 0) return out;
    after = page.next;
  }
}

/**
 * COM-04 / OQ-327: the member ids an audience resolves to now, through the published queries of property-registry, Residency and
 * Receivables, never inside one of our transactions. De-duplicated and ascending; archived members never; a member of another
 * property never. A structure node includes its descendants: a unit belongs to it when the node is in the unit's ancestry.
 * Defaulters (R48): the accounts with an open, numbered invoice at least `minDaysOverdue` days overdue on the property's day
 * (BR-BIL-06); each account's recipient is its bill-to member now (a member account its member, a unit account the unit's primary
 * member through Residency, batched, OQ-145). An account with no bill-to member is counted (`noBillTo`) and skipped.
 */
export async function resolveAudience(
  d: AudienceDeps,
  tenantId: string,
  property: { readonly id: string; readonly timezone: string },
  spec: AudienceSpec,
  now: Date,
): Promise<string[]> {
  return (await resolveAudienceDetail(d, tenantId, property, spec, now)).memberIds;
}

export async function resolveAudienceDetail(
  d: AudienceDeps,
  tenantId: string,
  property: { readonly id: string; readonly timezone: string },
  spec: AudienceSpec,
  now: Date,
): Promise<{ readonly memberIds: string[]; readonly noBillTo: number }> {
  const propertyId = property.id;
  let noBillTo = 0;
  const members = (filter: ResidencyAudienceFilter) =>
    pagedIds((after) =>
      d.audience.members.audienceMemberIds({ tenantId, propertyId, asOf: now, filter, after, limit: AUDIENCE_PAGE }),
    );
  const active = async (ids: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (let i = 0; i < ids.length; i += AUDIENCE_PAGE)
      out.push(
        ...(await d.audience.members.activeMemberIds({
          tenantId,
          propertyId,
          memberIds: ids.slice(i, i + AUDIENCE_PAGE),
        })),
      );
    return out;
  };
  let ids: string[];
  switch (spec.kind) {
    case 'property':
      ids = await members({ kind: 'property' });
      break;
    case 'structure_nodes':
    case 'unit_types': {
      const units = await d.audience.units.getUnitFacts(tenantId, propertyId, null);
      const wanted = new Set(spec.kind === 'structure_nodes' ? spec.structureNodeIds : spec.unitTypeIds);
      const unitIds = units
        .filter((u) =>
          spec.kind === 'structure_nodes' ? u.ancestry.some((n) => wanted.has(n)) : wanted.has(u.unitTypeId),
        )
        .map((u) => u.id);
      ids = unitIds.length ? await members({ kind: 'units', unitIds }) : [];
      break;
    }
    case 'occupancy_types':
      ids = await members({ kind: 'occupancy_types', occupancyTypes: spec.occupancyTypes });
      break;
    case 'defaulters': {
      const today = localDateInZone(now, property.timezone);
      const billTo: string[] = [];
      let after: string | null = null;
      for (;;) {
        const page: { readonly items: readonly OverdueAccountRef[]; readonly next: string | null } =
          await d.audience.defaulters.defaulterAccounts({
            tenantId,
            propertyId,
            today,
            minDaysOverdue: spec.minDaysOverdue,
            after,
            limit: AUDIENCE_PAGE,
          });
        const unitIds = [...new Set(page.items.flatMap((a) => (a.memberId === null && a.unitId ? [a.unitId] : [])))];
        const primary = new Map<string, string>();
        if (unitIds.length > 0)
          for (const o of await d.audience.occupants.getPrimaryOccupants(tenantId, propertyId, unitIds, now))
            primary.set(o.unitId, o.memberId);
        for (const a of page.items) {
          const member = a.memberId ?? (a.unitId ? primary.get(a.unitId) : undefined);
          if (member) billTo.push(member);
          else noBillTo += 1;
        }
        if (page.next === null || page.items.length === 0) break;
        after = page.next;
      }
      ids = await active([...new Set(billTo)]);
      break;
    }
    case 'members':
      ids = await active(spec.memberIds);
      break;
  }
  return { memberIds: [...new Set(ids)].sort(), noBillTo };
}

// ---------------------------------------------------------------- staff use cases ----------------------------------------------

interface Entered {
  readonly tenantId: string;
  readonly property: PropertyMessagingFacts;
  readonly permission: Permission;
  readonly target: { tenantId: string; propertyId: string; entityType: string; entityId: string | null };
}

/**
 * COM-04 staff use cases (I7.md "Endpoints"). OQ-338: the tenant admin and the property manager create, read, edit, send and
 * cancel; the accountant and front desk create, read and send their own (CR; R69); the auditor reads; a consumer's `announcement:read` is the /me
 * read only, so a staff route needs a staff grant holding the permission. Another tenant's or property's announcement is 404 and
 * the attempt is logged (BR-ACC-01). Every write is audited.
 */
export class AnnouncementService {
  constructor(private readonly d: AnnouncementServiceDeps) {}

  private async enter(
    actor: Actor,
    propertyId: string,
    permission: Permission,
    entityId: string | null,
    meta: RequestMeta,
    write: boolean,
  ): R<Entered> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    if (!g.value.unrestricted) return err(forbidden(permission));
    // OQ-338: a consumer's grant reads its own announcements under /me only, never the staff routes.
    const staff = authorize(
      { ...actor, grants: actor.grants.filter((x) => x.role !== 'CONSUMER') },
      permission,
      target,
    );
    if (!staff.ok || !staff.value.unrestricted) return err(forbidden(permission));
    const [property] = await this.d.properties.facts(tid.value, [propertyId]);
    if (!property || property.id !== propertyId) return notFoundLogged(this.d.denials, actor, permission, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId))) return err(moduleDisabled());
    if (write && property.status === 'archived')
      return err(appError(AppErrorCodes.PROPERTY_ARCHIVED, 'The property is archived'));
    return ok({ tenantId: tid.value, property, permission, target });
  }

  /**
   * R49 (OQ-423): composing (edit, attach, confirm) someone else's announcement needs `announcement:update`; a holder of
   * `announcement:create` only composes their own (`created_by` is them). The caller checks `ownOnly` against the row it reads.
   */
  private async enterEditor(
    actor: Actor,
    propertyId: string,
    id: string,
    meta: RequestMeta,
  ): R<{ readonly e: Entered; readonly ownOnly: boolean }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId: id };
    const staff = { ...actor, grants: actor.grants.filter((x) => x.role !== 'CONSUMER') };
    const can = authorize(staff, ANNOUNCEMENT_UPDATE, target);
    const ownOnly = !(can.ok && can.value.unrestricted);
    const e = await this.enter(actor, propertyId, ownOnly ? ANNOUNCEMENT_CREATE : ANNOUNCEMENT_UPDATE, id, meta, true);
    if (!e.ok) return e;
    return ok({ e: e.value, ownOnly });
  }

  private scope(e: Entered, actor: Actor) {
    return { tenantId: e.tenantId, propertyId: e.property.id, userId: actor.userId };
  }

  private audit(e: Entered, actor: Actor, meta: RequestMeta) {
    return { entityType: ENTITY, tenantId: e.tenantId, propertyId: e.property.id, ...auditBy(actor, meta) };
  }

  private async signed(attachments: readonly StoredAttachment[]): Promise<AnnouncementAttachmentView[]> {
    return Promise.all(
      attachments.map(async (a) =>
        attachmentView(a, await this.d.storage.presignDownload(a.storageKey, ANNOUNCEMENT_DOWNLOAD_EXPIRES_SECONDS)),
      ),
    );
  }

  async create(actor: Actor, propertyId: string, input: AnnouncementInput, meta: RequestMeta): R<AnnouncementView> {
    const e = await this.enter(actor, propertyId, ANNOUNCEMENT_CREATE, null, meta, true);
    if (!e.ok) return e;
    const content = validateAnnouncementContent(input);
    if (!content.ok) return content;
    const audience = parseAudienceSpec(input.audience);
    if (!audience.ok) return audience;
    const channels = validateAnnouncementChannels(input.channels);
    if (!channels.ok) return channels;
    return this.d.uow.run(this.scope(e.value, actor), async (tx) => {
      const saved = await tx.announcements.insert({
        id: this.d.ids.next(),
        ...content.value,
        audience: audience.value,
        channels: channels.value,
      });
      await tx.audit.record({
        ...this.audit(e.value, actor, meta),
        action: 'communications.announcement.created',
        entityId: saved.id,
        before: null,
        after: auditValue(saved),
      });
      return ok(announcementView(saved, []));
    });
  }

  /**
   * COM-04 / R49 (OQ-437): a draft or a scheduled announcement is edited at the version read; the status never changes. A new time
   * of a scheduled announcement is validated (future, at most 90 days) and, as at the send, the plan limit is checked again
   * (OQ-336); a new audience (or time) must still reach somebody (AUDIENCE_EMPTY). A time on a draft is refused: the send
   * schedules it. OQ-423: someone else's announcement needs `announcement:update`.
   */
  async update(
    actor: Actor,
    propertyId: string,
    id: string,
    input: AnnouncementUpdateInput,
    meta: RequestMeta,
  ): R<AnnouncementView> {
    const entered = await this.enterEditor(actor, propertyId, id, meta);
    if (!entered.ok) return entered;
    const { e, ownOnly } = entered.value;
    const { tenantId, property } = e;
    const now = this.d.clock.now();
    // Published reads before our transaction (CLAUDE.md section 5), on the row as read; the lock re-checks its version.
    const row = await this.d.uow.run(this.scope(e, actor), (tx) => tx.announcements.get(id));
    if (!row) return notFoundLogged(this.d.denials, actor, e.permission, e.target, meta);
    if (ownOnly && row.createdBy !== actor.userId) return err(forbidden(ANNOUNCEMENT_UPDATE));
    if (!isAnnouncementEditable(row.status)) return err(notEditable(row.status));
    if (row.version !== input.version) return err(versionConflict());
    const content = validateAnnouncementContent({ title: input.title ?? row.title, body: input.body ?? row.body });
    if (!content.ok) return content;
    const audience = input.audience === undefined ? ok(row.audience) : parseAudienceSpec(input.audience);
    if (!audience.ok) return audience;
    const channels =
      input.channels === undefined ? ok([...row.channels]) : validateAnnouncementChannels(input.channels);
    if (!channels.ok) return channels;
    if (input.scheduledAt !== undefined) {
      if (row.status !== 'scheduled')
        return err(
          appError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
            {
              field: 'scheduledAt',
              message: 'only a scheduled announcement has a time; a draft is scheduled by the send',
            },
          ]),
        );
      const at = validateScheduledAt(input.scheduledAt, now);
      if (!at.ok) return at;
    }
    if (row.status === 'scheduled') {
      if (!isValidTimeZone(property.timezone)) return err(timezoneInvalid());
      if (input.scheduledAt !== undefined && (await this.d.quota.isAnnouncementQuotaExhausted(tenantId, now)))
        return err(planLimit());
      if (
        (input.audience !== undefined || input.scheduledAt !== undefined) &&
        (await resolveAudience(this.d, tenantId, property, audience.value, now)).length === 0
      )
        return err(audienceEmpty());
    }
    return abortable(() =>
      this.d.uow.run(this.scope(e, actor), async (tx) => {
        const current = await tx.announcements.get(id, { forUpdate: true });
        if (!current) return notFoundLogged(this.d.denials, actor, e.permission, e.target, meta);
        if (!isAnnouncementEditable(current.status)) return err(notEditable(current.status));
        if (current.version !== input.version || current.status !== row.status) return err(versionConflict());
        const saved = await tx.announcements.updateContent(
          id,
          { ...content.value, audience: audience.value, channels: channels.value },
          input.version,
          input.scheduledAt,
        );
        if (!saved) return err(versionConflict());
        await tx.audit.record({
          ...this.audit(e, actor, meta),
          action: 'communications.announcement.updated',
          entityId: id,
          before: auditValue(current),
          after: auditValue(saved),
        });
        const files = (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [];
        return ok(
          announcementView(
            saved,
            files.map((f) => attachmentView(f)),
          ),
        );
      }),
    );
  }

  async get(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<AnnouncementView> {
    const e = await this.enter(actor, propertyId, ANNOUNCEMENT_READ, id, meta, false);
    if (!e.ok) return e;
    const read = await this.d.uow.run(this.scope(e.value, actor), async (tx) => {
      const row = await tx.announcements.get(id);
      if (!row) return null;
      return { row, files: (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [] };
    });
    if (!read) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
    return ok(announcementView(read.row, await this.signed(read.files)));
  }

  async list(
    actor: Actor,
    propertyId: string,
    query: AnnouncementListQuery,
    meta: RequestMeta,
  ): R<Page<AnnouncementView>> {
    const e = await this.enter(actor, propertyId, ANNOUNCEMENT_READ, null, meta, false);
    if (!e.ok) return e;
    return this.d.uow.run(this.scope(e.value, actor), async (tx) => {
      const page = await tx.announcements.page({ status: query.status }, { limit: query.limit, cursor: query.cursor });
      const files = page.items.length
        ? await tx.announcementAttachments.confirmedOf(page.items.map((a) => a.id))
        : new Map<string, StoredAttachment[]>();
      return ok({
        items: page.items.map((a) =>
          announcementView(
            a,
            (files.get(a.id) ?? []).map((f) => attachmentView(f)),
          ),
        ),
        nextCursor: page.nextCursor,
      });
    });
  }

  /**
   * BR-COM-05 / COM-06 (I7.md "audience preview"): how many members the audience reaches now and, per channel, how many would get
   * it after the property's channels, the plan, their preferences, WhatsApp consent and contact points. Counts only, never a
   * person. An empty audience is 422 AUDIENCE_EMPTY.
   */
  async preview(actor: Actor, propertyId: string, id: string, meta: RequestMeta): R<AudienceChannelCounts> {
    // OQ-338 (I7.md "Endpoints"): the preview is part of composing, announcement C (the auditor reads, never previews).
    const e = await this.enter(actor, propertyId, ANNOUNCEMENT_CREATE, id, meta, false);
    if (!e.ok) return e;
    const { tenantId, property } = e.value;
    const row = await this.d.uow.run(this.scope(e.value, actor), (tx) => tx.announcements.get(id));
    if (!row) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
    // R50 M3: no property day without a valid zone.
    if (!isValidTimeZone(property.timezone)) return err(timezoneInvalid());
    const now = this.d.clock.now();
    const memberIds = await resolveAudience(this.d, tenantId, property, row.audience, now);
    if (memberIds.length === 0) return err(audienceEmpty());
    const plan = await this.d.plans.enabledChannels(tenantId);
    const contacts = await contactsOf(this.d.directory, tenantId, property.id, memberIds);
    const decisions = await this.d.uow.run(this.scope(e.value, actor), async (tx) => {
      const facts = await channelFacts(tx, row.channels, memberIds);
      // R46: WhatsApp counts only once the linked mapping is approved.
      return memberIds.map((m) =>
        gateAnnouncementWhatsApp(
          decideFor(row.channels, property, plan, facts, m, contacts.get(m) ?? null, now),
          facts.whatsappReady,
        ),
      );
    });
    return ok(countAudienceChannels(decisions));
  }

  /**
   * COM-04 / OQ-335 / OQ-336 (`POST .../send` with Idempotency-Key): send now (draft -> sending, with the fan-out's
   * `communications.announcement.send-requested.v1` in the same transaction) or at `scheduledAt` (draft -> scheduled; the tenant
   * job fires it). At 100% of the plan's monthly volume the send is 422 PLAN_LIMIT_REACHED (OQ-336; transactional notices are never
   * blocked). An empty audience is 422 AUDIENCE_EMPTY. The same key replays the first answer; another key once sending started is
   * 409 INVALID_STATE (the row lock serialises a parallel second send). R69 (OQ-423): sending or scheduling someone else's
   * announcement needs `announcement:update`; a holder of `announcement:create` only sends their own.
   */
  async send(
    actor: Actor,
    propertyId: string,
    id: string,
    input: AnnouncementSendInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<AnnouncementView>> {
    const entered = await this.enterEditor(actor, propertyId, id, meta);
    if (!entered.ok) return entered;
    const { ownOnly } = entered.value;
    const e = ok(entered.value.e);
    const { tenantId, property } = e.value;
    const now = this.d.clock.now();
    if (input.scheduledAt !== null) {
      const at = validateScheduledAt(input.scheduledAt, now);
      if (!at.ok) return at;
    }
    // Published reads before our transaction (CLAUDE.md section 5); decided under the row lock after the key is claimed.
    const row = await this.d.uow.run(this.scope(e.value, actor), (tx) => tx.announcements.get(id));
    if (!row) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
    if (ownOnly && row.createdBy !== actor.userId) return err(forbidden(ANNOUNCEMENT_UPDATE));
    const to: AnnouncementStatus = input.scheduledAt === null ? 'sending' : 'scheduled';
    // R49 (OQ-432): a scheduled announcement may be sent now; it is checked like a draft (plan, audience) before it moves.
    const startable = announcementMachine.canTransition(row.status, to);
    if (startable && !isValidTimeZone(property.timezone)) return err(timezoneInvalid());
    const empty = startable && (await resolveAudience(this.d, tenantId, property, row.audience, now)).length === 0;
    const exhausted = startable && (await this.d.quota.isAnnouncementQuotaExhausted(tenantId, now));
    return abortable(() =>
      this.d.uow.run(this.scope(e.value, actor), async (tx) => {
        const claim = {
          key: input.idempotency.key,
          requestHash: input.idempotency.requestHash,
          tenantId,
          actorId: actor.userId,
          now,
        };
        const response = await idempotentWrite(tx.idempotency, claim, async () => {
          const current = await tx.announcements.get(id, { forUpdate: true });
          if (!current) return abort({ code: 'NOT_FOUND', message: 'Not found' });
          if (!announcementMachine.canTransition(current.status, to)) return abort(invalidState(current.status, to));
          // Only a version really stale answers VERSION_CONFLICT (R49): the checks above were made on this very version.
          if (current.version !== input.version || current.version !== row.version) return abort(versionConflict());
          if (exhausted) return abort(planLimit());
          if (empty) return abort(audienceEmpty());
          const saved = await tx.announcements.transition(
            id,
            { from: current.status, to },
            to === 'sending' ? { sendStartedAt: now } : { scheduledAt: input.scheduledAt },
            input.version,
          );
          if (!saved) return abort(versionConflict());
          if (to === 'sending') await requestFanOut(tx, saved);
          await tx.audit.record({
            ...this.audit(e.value, actor, meta),
            action:
              to === 'sending' ? 'communications.announcement.send_requested' : 'communications.announcement.scheduled',
            entityId: id,
            before: auditValue(current),
            after: auditValue(saved),
          });
          const files = (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [];
          return {
            status: 200,
            body: announcementView(
              saved,
              files.map((f) => attachmentView(f)),
            ),
          };
        });
        return ok(response);
      }),
    );
  }

  /** OQ-335: a draft or a scheduled announcement is cancelled (version checked); once sending started it cannot be (409). */
  async cancel(
    actor: Actor,
    propertyId: string,
    id: string,
    input: { readonly version: number },
    meta: RequestMeta,
  ): R<AnnouncementView> {
    const e = await this.enter(actor, propertyId, ANNOUNCEMENT_DELETE, id, meta, true);
    if (!e.ok) return e;
    const now = this.d.clock.now();
    return this.d.uow.run(this.scope(e.value, actor), async (tx) => {
      const row = await tx.announcements.get(id, { forUpdate: true });
      if (!row) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
      if (!announcementMachine.canTransition(row.status, 'cancelled'))
        return err(invalidState(row.status, 'cancelled'));
      if (row.version !== input.version) return err(versionConflict());
      const saved = await tx.announcements.transition(
        id,
        { from: row.status, to: 'cancelled' },
        { cancelledAt: now },
        input.version,
      );
      if (!saved) return err(versionConflict());
      await tx.audit.record({
        ...this.audit(e.value, actor, meta),
        action: 'communications.announcement.cancelled',
        entityId: id,
        before: auditValue(row),
        after: auditValue(saved),
      });
      const files = (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [];
      return ok(
        announcementView(
          saved,
          files.map((f) => attachmentView(f)),
        ),
      );
    });
  }

  /**
   * OQ-326 / API-07: a signed upload link for one file of a draft or a scheduled announcement (PDF, PNG or JPEG, at most 5 MB, at
   * most 3 confirmed files) under a UUID key. The file counts once confirmed. R50 M1 (OQ-422): the link writes to the pending key;
   * at most ANNOUNCEMENT_PENDING_UPLOADS_MAX requests wait for their confirm. R49 (OQ-423): someone else's announcement needs
   * `announcement:update`; a holder of `announcement:create` attaches to their own.
   */
  async requestAttachmentUpload(
    actor: Actor,
    propertyId: string,
    id: string,
    input: { readonly contentType: string; readonly sizeBytes: number; readonly fileName: string },
    meta: RequestMeta,
  ): R<AttachmentUploadView> {
    const entered = await this.enterEditor(actor, propertyId, id, meta);
    if (!entered.ok) return entered;
    const { e, ownOnly } = entered.value;
    const { tenantId } = e;
    const attachmentId = this.d.ids.next();
    const key = announcementPendingAttachmentKey(tenantId, propertyId, id, attachmentId);
    const written = await this.d.uow.run(this.scope(e, actor), async (tx) => {
      const row = await tx.announcements.get(id, { forUpdate: true });
      if (!row) return notFoundLogged(this.d.denials, actor, e.permission, e.target, meta);
      if (ownOnly && row.createdBy !== actor.userId) return err(forbidden(ANNOUNCEMENT_UPDATE));
      if (!isAnnouncementEditable(row.status)) return err(invalidState(row.status, 'draft'));
      const confirmed = (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [];
      const checked = validateAttachmentRequest({
        ...input,
        confirmedCount: confirmed.length,
        pendingCount: await tx.announcementAttachments.pendingCount(id),
      });
      if (!checked.ok) return checked;
      await tx.announcementAttachments.insert({
        id: attachmentId,
        announcementId: id,
        storageKey: announcementAttachmentKey(tenantId, propertyId, id, attachmentId),
        ...checked.value,
      });
      await tx.audit.record({
        ...this.audit(e, actor, meta),
        action: 'communications.announcement.attachment_requested',
        entityId: id,
        before: null,
        after: { attachmentId, contentType: checked.value.contentType, sizeBytes: checked.value.sizeBytes },
      });
      return ok(checked.value);
    });
    if (!written.ok) return written;
    const signed = await this.d.storage.presignUpload({
      key,
      contentType: written.value.contentType,
      maxBytes: written.value.sizeBytes,
      expiresInSeconds: ANNOUNCEMENT_UPLOAD_EXPIRES_SECONDS,
    });
    return ok({ attachmentId, key, ...signed, maxBytes: written.value.sizeBytes });
  }

  /**
   * OQ-326 (confirm): the uploaded object must exist (404 otherwise). R50 M1 (OQ-422): it is copied to the final key first and
   * the copy is checked: the declared type, within the limit, and its leading bytes showing that type (400 VALIDATION_FAILED, field
   * `file`, otherwise); a post to the upload policy after the copy changes only the pending object. A request older than its
   * lifetime (24 hours) or purged is 409. Confirming twice answers the same file. R50 m5: a confirm is a change of the announcement
   * (version + 1). R49 (OQ-423): someone else's announcement needs `announcement:update`.
   */
  async confirmAttachment(
    actor: Actor,
    propertyId: string,
    id: string,
    attachmentId: string,
    meta: RequestMeta,
  ): R<AnnouncementAttachmentView> {
    const entered = await this.enterEditor(actor, propertyId, id, meta);
    if (!entered.ok) return entered;
    const { e, ownOnly } = entered.value;
    const target = { ...e.target, entityType: 'announcement_attachment', entityId: attachmentId };
    const read = await this.d.uow.run(this.scope(e, actor), async (tx) => {
      const row = await tx.announcements.get(id);
      const file = row ? await tx.announcementAttachments.get(attachmentId, id) : null;
      return row && file ? { row, file } : null;
    });
    if (!read) return notFoundLogged(this.d.denials, actor, e.permission, target, meta);
    if (ownOnly && read.row.createdBy !== actor.userId) return err(forbidden(ANNOUNCEMENT_UPDATE));
    if (read.file.confirmedAt) return ok(attachmentView(read.file));
    if (!isAnnouncementEditable(read.row.status)) return err(invalidState(read.row.status, 'draft'));
    const now = this.d.clock.now();
    const expiresAt = read.file.createdAt.getTime() + ANNOUNCEMENT_PENDING_UPLOAD_TTL_HOURS * 3_600_000;
    if (read.file.expiredAt || now.getTime() >= expiresAt) return err(uploadExpired());
    const pending = announcementPendingAttachmentKey(e.tenantId, propertyId, id, attachmentId);
    if (!(await this.d.storage.inspectObject(pending)))
      return err({ code: 'NOT_FOUND', message: 'No file was uploaded for this attachment' });
    await this.d.storage.copyObject(pending, read.file.storageKey);
    const stored = await this.d.storage.inspectObject(read.file.storageKey);
    const prefix = stored ? await this.d.storage.readPrefix(read.file.storageKey, ATTACHMENT_SNIFF_BYTES) : null;
    const check = checkStoredAttachment(read.file, stored, prefix);
    if (check.kind === 'missing')
      return err({ code: 'NOT_FOUND', message: 'No file was uploaded for this attachment' });
    if (check.kind === 'invalid')
      return err(
        appError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'file', message: `the uploaded file does not match its declared ${check.reason}` },
        ]),
      );
    const done = await this.d.uow.run(this.scope(e, actor), async (tx) => {
      const row = await tx.announcements.get(id, { forUpdate: true });
      if (!row) return notFoundLogged(this.d.denials, actor, e.permission, target, meta);
      if (!isAnnouncementEditable(row.status)) return err(invalidState(row.status, 'draft'));
      const confirmed = (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [];
      if (confirmed.some((f) => f.id === attachmentId)) return ok(attachmentView(read.file));
      if (confirmed.length >= ANNOUNCEMENT_ATTACHMENTS_MAX)
        return err(
          appError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
            { field: 'attachments', message: `an announcement carries at most ${ANNOUNCEMENT_ATTACHMENTS_MAX} files` },
          ]),
        );
      if (!(await tx.announcementAttachments.confirm(attachmentId, now))) return err(uploadExpired());
      await tx.announcements.bumpVersion(id);
      await tx.audit.record({
        ...this.audit(e, actor, meta),
        action: 'communications.announcement.attachment_confirmed',
        entityId: id,
        before: null,
        after: { attachmentId, contentType: read.file.contentType, sizeBytes: read.file.sizeBytes },
      });
      return ok(attachmentView(read.file));
    });
    // The pending object is no longer needed once confirmed (best effort: the purge never touches a confirmed request).
    if (done.ok) await this.d.storage.deleteObject(pending).catch(() => undefined);
    return done;
  }
}

/** The fan-out's trigger, in the transaction that moved the announcement to `sending` (or resumed it). */
async function requestFanOut(
  tx: CommunicationsAnnouncementTx,
  a: { readonly id: string; readonly tenantId: string; readonly propertyId: string },
): Promise<void> {
  await tx.outbox.append({
    type: CommunicationsEvents.AnnouncementSendRequested,
    tenantId: a.tenantId,
    propertyId: a.propertyId,
    aggregateId: a.id,
    payload: { announcementId: a.id },
  });
}

// ---------------------------------------------------------------- channel decisions --------------------------------------------

type Contact = { readonly email: string | null; readonly mobile: string | null };

async function contactsOf(
  directory: AnnouncementServiceDeps['directory'],
  tenantId: string,
  propertyId: string,
  memberIds: readonly string[],
): Promise<Map<string, Contact>> {
  const out = new Map<string, Contact>();
  for (let i = 0; i < memberIds.length; i += CONTACT_BATCH)
    for (const m of await directory.getMembers(tenantId, propertyId, memberIds.slice(i, i + CONTACT_BATCH)))
      out.set(m.id, { email: m.email, mobile: m.mobile });
  return out;
}

interface ChannelFacts {
  readonly propertyChannels: readonly string[];
  /** I7 slice 8 (COM-09): the property's stored quiet hours (read with its channels; used only with the flag on). */
  readonly quietHours: QuietHoursSetting | null;
  readonly prefs: ReadonlyMap<string, readonly PreferenceEntry[]>;
  readonly consented: ReadonlySet<string>;
  /** R46: an approved WhatsApp mapping of the announcement carries the link (read once per chunk). */
  readonly whatsappReady: boolean;
}

/** R25 m1: one preference read and one consent read for the whole chunk, with the property's channels. */
async function channelFacts(
  tx: CommunicationsAnnouncementTx,
  channels: readonly ChannelKind[],
  memberIds: readonly string[],
  quietOn = false,
): Promise<ChannelFacts> {
  const persons: PersonRef[] = memberIds.map((id) => ({ kind: 'member', id }));
  // R56.2: with quiet hours on, FOR SHARE: a window PUT waits until this chunk's holds have committed, then moves them.
  const setting = quietOn ? await tx.channelSettings.get({ forShare: true }) : await tx.channelSettings.get();
  return {
    propertyChannels: setting?.enabledChannels ?? DEFAULT_PROPERTY_CHANNELS,
    quietHours: setting?.quietHours ?? null,
    prefs: await tx.preferences.entriesOf(persons),
    consented: channels.includes('whatsapp') ? await tx.consent.consented(persons, 'whatsapp') : new Set<string>(),
    whatsappReady: channels.includes('whatsapp') && isAnnouncementWhatsAppReady(await tx.whatsappMappings.list()),
  };
}

function decideFor(
  channels: readonly ChannelKind[],
  property: PropertyMessagingFacts,
  plan: readonly string[],
  facts: ChannelFacts,
  memberId: string,
  contact: Contact | null,
  now: Date,
  quietHours: QuietHoursInput | null = null,
): ChannelDecision[] {
  return decideChannels({
    type: 'announcement',
    templateKey: ANNOUNCEMENT_TEMPLATE_KEY,
    channels,
    property: { enabledChannels: facts.propertyChannels, notificationTypes: property.notificationTypes },
    plan: { enabledChannels: plan },
    preferences: facts.prefs.get(`member:${memberId}`) ?? [],
    consent: { whatsapp: facts.consented.has(memberId) },
    contacts: { email: Boolean(contact?.email), whatsapp: Boolean(contact?.mobile) },
    // COM-09: the fan-out passes the property's window with the flag on; the audience preview never does (it counts reach).
    quietHours,
    now,
  });
}

const recordOf = (d: AnnouncementChannelDecision): ChannelDecisionRecord =>
  d.outcome === 'skipped'
    ? { channel: d.channel, outcome: 'skipped', reason: d.reason, heldUntil: null }
    : d.outcome === 'held'
      ? { channel: d.channel, outcome: 'held', reason: null, heldUntil: d.heldUntil.toISOString() }
      : { channel: d.channel, outcome: 'allowed', reason: null, heldUntil: null };

// ---------------------------------------------------------------- the fan-out ----------------------------------------------

export type AnnouncementFanOutOutcome =
  | { readonly kind: 'missing' }
  | { readonly kind: 'not_sending'; readonly status: AnnouncementStatus }
  /** Another worker holds the remaining recipients; it finishes, or the tenant job resumes a stopped fan-out. */
  | { readonly kind: 'in_progress'; readonly notified: number }
  | { readonly kind: 'sent'; readonly recipients: number; readonly notified: number }
  /** R50 M3: its stored audience no longer parses; it is never resumed (alerted once, ADR-0018 Addendum F). */
  | { readonly kind: 'stuck' };

/**
 * COM-04 / BR-COM-02 (I7.md "Announcements"): the fan-out of one sending announcement, run by the worker on
 * `communications.announcement.send-requested.v1`. Resumable at every step; a duplicate trigger of a sent announcement does
 * nothing (the announcement's state is the dedupe; the inbox records the trigger that finished it).
 *
 * 1. R15 / OQ-360: before any member's preferences are read, the tenant's backfill marker; absent, the backfill is asked for and the
 *    fan-out defers (NoticeDeferred, retried), writing nothing.
 * 2. Recipients are resolved when sending starts, through the published queries between our transactions, and written in chunks
 *    (`INSERT ... ON CONFLICT DO NOTHING`), then the resolved mark and count (once). A crash before the mark resolves again: the
 *    rows already written stay, and members who joined meanwhile are added.
 * 3. Chunk by chunk: the pending recipients are peeked, their contacts read through Residency (no transaction open), then, in one
 *    transaction, locked `FOR UPDATE SKIP LOCKED`, decided per channel (BR-COM-01, BR-COM-05: an opted-out channel is skipped and
 *    recorded) and written as intake writes a notice: one notification per member, a queued message per allowed external channel
 *    with its `message.queued.v1`, an in-app item, all keyed (announcement, member, channel); then marked notified. A crash between
 *    chunks resumes at the first pending recipient; a chunk is written once.
 * 4. With nobody pending, `sending` -> `sent` (sentAt), audited as the system.
 */
export class AnnouncementFanOut {
  constructor(private readonly d: AnnouncementFanOutDeps) {}

  async run(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly announcementId: string;
    readonly eventId: string;
  }): Promise<AnnouncementFanOutOutcome> {
    const { tenantId, propertyId, announcementId: id } = input;
    const scope = { tenantId, propertyId, userId: null };
    const chunk = this.d.chunkSize ?? ANNOUNCEMENT_CHUNK_SIZE;
    let row: StoredAnnouncement | null;
    try {
      row = await this.d.uow.run(scope, (tx) => tx.announcements.get(id));
    } catch (e) {
      if (!isUnreadable(e)) throw e;
      // R50 M3: deterministic, so never retried: stop resuming it and alert once.
      await this.d.uow.run(scope, (tx) => tx.announcements.stopResuming(id, ANNOUNCEMENT_FANOUT_MAX_RESUMES));
      this.d.monitor.alert(ANNOUNCEMENT_AUDIENCE_UNREADABLE_ALERT, { tenantId });
      return { kind: 'stuck' };
    }
    if (!row) return { kind: 'missing' };
    if (row.status !== 'sending') return { kind: 'not_sending', status: row.status };

    if (!(await this.d.backfill.isDone(tenantId))) {
      await this.d.backfill.schedule(tenantId);
      throw new NoticeDeferred('preferences_backfill_pending');
    }
    const [property] = await this.d.properties.facts(tenantId, [propertyId]);
    const now = this.d.clock.now();

    // ---- stage 1: the recipients, resolved when sending starts ----
    if (!row.recipientsResolvedAt) {
      const resolved = property
        ? await resolveAudienceDetail(this.d, tenantId, property, row.audience, row.sendStartedAt ?? now)
        : { memberIds: [], noBillTo: 0 };
      for (let i = 0; i < resolved.noBillTo; i += 1)
        this.d.monitor.count(ANNOUNCEMENT_DEFAULTER_NO_BILL_TO, { tenantId });
      const memberIds = resolved.memberIds;
      for (let i = 0; i < memberIds.length; i += chunk) {
        const part = memberIds.slice(i, i + chunk);
        // R50 m1: each chunk locks the row and writes only while it is sending and its recipients are not yet resolved.
        const wrote = await this.d.uow.run(scope, async (tx) => {
          const current = await tx.announcements.get(id, { forUpdate: true });
          if (!current || current.status !== 'sending' || current.recipientsResolvedAt) return false;
          await tx.announcementRecipients.insertMany(id, part);
          await tx.announcements.touch(id);
          return true;
        });
        if (!wrote) break;
      }
      await this.d.uow.run(scope, async (tx) =>
        tx.announcements.markRecipientsResolved(id, await tx.announcementRecipients.count(id), now),
      );
    }

    // ---- stage 2: the notices, chunk by chunk ----
    const blocked: IntakeSkipReason | null = !property || property.status === 'archived' ? 'property_archived' : null;
    const plan = blocked ? [] : await this.d.plans.enabledChannels(tenantId);
    // I7 slice 8 (COM-09, Q-12): the flag, read once per run before the chunk transactions.
    const quietOn = blocked
      ? false
      : await quietHoursOn(this.d.quietHoursFlag, tenantId, { monitor: this.d.monitor, stage: 'fan_out' });
    let notified = 0;
    for (;;) {
      const peek = await this.d.uow.run(scope, (tx) => tx.announcementRecipients.pendingPeek(id, chunk));
      if (peek.length === 0) break;
      const contacts = blocked
        ? new Map<string, Contact>()
        : await contactsOf(this.d.directory, tenantId, propertyId, peek);
      const done = await this.d.uow.run(scope, async (tx) => {
        const locked = await tx.announcementRecipients.lockPending(id, peek);
        if (locked.length === 0) return 0;
        await this.notify(tx, row, property ?? null, blocked, plan, locked, contacts, now, quietOn);
        await tx.announcementRecipients.markNotified(id, locked, now);
        await tx.announcements.touch(id);
        return locked.length;
      });
      if (done === 0) return { kind: 'in_progress', notified };
      notified += done;
    }

    // ---- stage 3: sent ----
    const finished = await this.d.uow.run(scope, async (tx) => {
      const current = await tx.announcements.get(id, { forUpdate: true });
      if (!current || current.status !== 'sending') return current;
      if (!current.recipientsResolvedAt || (await tx.announcementRecipients.pendingCount(id)) > 0) return null;
      const saved = await tx.announcements.transition(id, { from: 'sending', to: 'sent' }, { sentAt: now });
      if (!saved) return null;
      await tx.audit.record({
        ...systemAudit,
        action: 'communications.announcement.sent',
        entityType: ENTITY,
        entityId: id,
        tenantId,
        propertyId,
        before: { status: 'sending' },
        after: { status: 'sent', recipientCount: saved.recipientCount },
      });
      if (!(await tx.inbox.seen(ANNOUNCEMENT_FANOUT_CONSUMER, input.eventId)))
        await tx.inbox.record(ANNOUNCEMENT_FANOUT_CONSUMER, input.eventId, tenantId);
      return saved;
    });
    if (!finished || finished.status !== 'sent') return { kind: 'in_progress', notified };
    this.d.monitor.count('announcement_sent', { tenantId });
    return { kind: 'sent', recipients: finished.recipientCount ?? 0, notified };
  }

  private async notify(
    tx: CommunicationsAnnouncementTx,
    a: StoredAnnouncement,
    property: PropertyMessagingFacts | null,
    blocked: IntakeSkipReason | null,
    plan: readonly string[],
    memberIds: readonly string[],
    contacts: ReadonlyMap<string, Contact>,
    now: Date,
    quietOn = false,
  ): Promise<void> {
    const sourceEventId = announcementSourceKey(a.id);
    const data = { announcementId: a.id };
    const base = {
      propertyId: a.propertyId,
      sourceEventId,
      sourceType: CommunicationsEvents.AnnouncementSendRequested,
      templateKey: ANNOUNCEMENT_TEMPLATE_KEY,
      notificationType: 'announcement' as const,
      unitId: null,
      data,
    };
    if (blocked || !property) {
      for (const m of memberIds)
        await tx.notifications.insert({
          id: this.d.ids.next(),
          ...base,
          recipientKey: `member:${m}`,
          decisions: [{ channel: '*', outcome: 'skipped', reason: blocked ?? 'property_archived', heldUntil: null }],
        });
      return;
    }
    const facts = await channelFacts(tx, a.channels, memberIds, quietOn);
    const inAppRevision = a.channels.includes('in_app') ? await inAppRevisionOf(tx) : null;
    // COM-09 / BR-COM-05: announcements respect quiet hours: external channels are held until the window ends.
    const quietHours = await quietHoursInputOf({
      on: quietOn,
      setting: facts.quietHours,
      timeZone: property.timezone,
      bypass: tx.quietHoursBypass,
      monitor: this.d.monitor,
      tenantId: a.tenantId,
      stage: 'fan_out',
    });
    for (const memberId of memberIds) {
      // R46: WhatsApp is recorded skipped `template_not_approved` (no message, no alert) until the linked mapping is approved.
      const decisions = gateAnnouncementWhatsApp(
        decideFor(a.channels, property, plan, facts, memberId, contacts.get(memberId) ?? null, now, quietHours),
        facts.whatsappReady,
      );
      const notificationId = this.d.ids.next();
      const inserted = await tx.notifications.insert({
        id: notificationId,
        ...base,
        recipientKey: `member:${memberId}`,
        decisions: decisions.map(recordOf),
      });
      if (!inserted) continue; // BR-COM-02: written by an earlier run.
      for (const decision of decisions) {
        if (decision.outcome === 'skipped') continue;
        const notBefore = decision.outcome === 'held' ? decision.heldUntil : null;
        if (!isExternalChannel(decision.channel)) {
          await tx.inApp.insert({
            id: this.d.ids.next(),
            notificationId,
            sourceEventId,
            propertyId: a.propertyId,
            recipientKind: 'member',
            recipientId: memberId,
            templateKey: ANNOUNCEMENT_TEMPLATE_KEY,
            notificationType: 'announcement',
            templateRevisionId: inAppRevision,
            unitId: null,
            data,
          });
          continue;
        }
        const messageId = this.d.ids.next();
        const added = await tx.messages.insert({
          id: messageId,
          notificationId,
          propertyId: a.propertyId,
          sourceEventId,
          recipientKind: 'member',
          recipientId: memberId,
          channel: decision.channel as Exclude<ChannelKind, 'in_app'>,
          templateKey: ANNOUNCEMENT_TEMPLATE_KEY,
          notificationType: 'announcement',
          unitId: null,
          data,
          notBefore,
          ...(notBefore ? { heldFor: QUIET_HOURS_HELD_FOR } : {}),
        });
        if (!added) continue;
        await tx.messages.appendEvent({
          id: this.d.ids.next(),
          messageId,
          fromStatus: null,
          toStatus: 'queued',
          code: null,
          at: now,
        });
        await tx.outbox.append({
          type: CommunicationsEvents.MessageQueued,
          tenantId: a.tenantId,
          propertyId: a.propertyId,
          aggregateId: messageId,
          payload: { messageId, channel: decision.channel, notBefore: notBefore ? notBefore.toISOString() : null },
        });
      }
    }
  }
}

/** OQ-349: the revision of the property's effective in-app announcement template at its current version (null without one). */
async function inAppRevisionOf(tx: CommunicationsAnnouncementTx): Promise<string | null> {
  const rows = await tx.templates.listVisible({ templateKey: ANNOUNCEMENT_TEMPLATE_KEY, channel: 'in_app' });
  const effective = effectiveTemplates(rows.filter((r) => !r.deletedAt))[0];
  if (!effective) return null;
  return (
    (await tx.revisionTexts.currentOf([{ id: effective.id, version: effective.version }])).get(effective.id) ?? null
  );
}

// ---------------------------------------------------------------- the scheduled send ----------------------------------------

export interface AnnouncementTickResult {
  readonly properties: number;
  readonly fired: number;
  readonly resumed: number;
  /** R47: scheduled announcements the system cancelled at the tick (plan used up, empty audience, too late). */
  readonly cancelled: number;
}

/**
 * COM-04 (I7.md "Announcements": scheduled send) on the worker's 5-minute tenant job (ADR-0006: the parent enumerates the active
 * tenants on ps_system and fans out; this child runs under the tenant only), so a scheduled send fires up to 5 minutes after its
 * time. Per property, skipped when archived, when its communications module is disabled (R43 pattern: read with no transaction
 * open; a due one fires once enabled again), or when its timezone is invalid (R50 M3, OQ-409 pattern: counted):
 *
 * - each announcement still sending without progress for ANNOUNCEMENT_SEND_RESUME_AFTER_MINUTES (a worker died mid-batch) gets its
 *   event again, at most ANNOUNCEMENT_FANOUT_MAX_RESUMES times (R50 M3); the next stop raises `announcement_fanout_stuck` once and
 *   nothing re-emits it (it stays sending for an operator, ADR-0018 Addendum F);
 * - each scheduled announcement due at the tick (`scheduled_at <= now`) is decided on what it is (R47): more than 24 hours late it
 *   is cancelled `too_late` and alerted (`announcement_schedule_missed`), never sent; otherwise the plan's volume is checked for the
 *   month it fires in and its audience resolved again (published reads, no transaction open): used up or empty, it is cancelled
 *   `plan_limit_reached` or `audience_empty`; else scheduled -> sending with the fan-out's event. A system cancel is audited and
 *   writes `communications.announcement.auto-cancelled.v1` (the author is told in-app) in the same transaction. A row changed
 *   since it was read waits for the next tick. An audience that no longer parses is never fired (alerted once).
 *
 * A failure of one property never stops the others; the job then throws, so the queue retries it.
 */
export class AnnouncementScheduler {
  constructor(private readonly d: AnnouncementSchedulerDeps) {}

  async runTenant(tenantId: string): Promise<AnnouncementTickResult> {
    const properties = await this.d.properties.properties(tenantId);
    let fired = 0;
    let resumed = 0;
    let cancelled = 0;
    const failures: unknown[] = [];
    for (const property of properties) {
      try {
        if (property.status === 'archived') continue;
        if (!(await this.d.modules.isEnabled(tenantId, property.id))) continue;
        if (!isValidTimeZone(property.timezone)) {
          this.d.monitor.count(ANNOUNCEMENT_SCHEDULER_SKIPPED, { tenantId, reason: 'invalid_timezone' });
          continue;
        }
        const out = await this.runProperty(tenantId, { id: property.id, timezone: property.timezone });
        fired += out.fired;
        resumed += out.resumed;
        cancelled += out.cancelled;
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length > 0) throw failures[0];
    return { properties: properties.length, fired, resumed, cancelled };
  }

  private async runProperty(
    tenantId: string,
    property: { readonly id: string; readonly timezone: string },
  ): Promise<{ fired: number; resumed: number; cancelled: number }> {
    const now = this.d.clock.now();
    const propertyId = property.id;
    const scope = { tenantId, propertyId, userId: null };
    const staleBefore = new Date(now.getTime() - ANNOUNCEMENT_SEND_RESUME_AFTER_MINUTES * 60_000);
    const { resumed, due } = await this.d.uow.run(scope, async (tx) => {
      let n = 0;
      const stale = await tx.announcements.staleSending(
        staleBefore,
        ANNOUNCEMENT_TICK_LIMIT,
        ANNOUNCEMENT_FANOUT_MAX_RESUMES,
      );
      for (const a of stale) {
        const decision = fanOutResumeDecision(a.resumeCount);
        if (decision === 'stopped') continue;
        await tx.announcements.recordResume(a.id);
        if (decision === 'stuck') {
          this.d.monitor.alert(ANNOUNCEMENT_FANOUT_STUCK_ALERT, { tenantId });
          continue;
        }
        await requestFanOut(tx, { id: a.id, tenantId, propertyId });
        n += 1;
        this.d.monitor.count(ANNOUNCEMENT_FANOUT_RESUMED, { tenantId });
      }
      return { resumed: n, due: await tx.announcements.dueScheduled(now, ANNOUNCEMENT_TICK_LIMIT) };
    });
    let fired = 0;
    let cancelled = 0;
    for (const ref of due) {
      const decision = scheduledFireDecision(ref.scheduledAt, now);
      if (decision === 'not_due') continue;
      if (decision === 'too_late') {
        if (await this.autoCancel(scope, ref, 'too_late', now)) {
          cancelled += 1;
          this.d.monitor.alert(ANNOUNCEMENT_SCHEDULE_MISSED_ALERT, { tenantId });
        }
        continue;
      }
      const row = await this.readable(scope, (tx) => tx.announcements.get(ref.id), ref.id);
      if (!row || row.status !== 'scheduled' || row.version !== ref.version) continue;
      const exhausted = await this.d.quota.isAnnouncementQuotaExhausted(tenantId, now);
      const empty = !exhausted && (await resolveAudience(this.d, tenantId, property, row.audience, now)).length === 0;
      if (exhausted || empty) {
        if (await this.autoCancel(scope, ref, exhausted ? 'plan_limit_reached' : 'audience_empty', now)) cancelled += 1;
        continue;
      }
      const started = await this.d.uow.run(scope, async (tx) => {
        const current = await tx.announcements.get(ref.id, { forUpdate: true });
        if (!current || current.status !== 'scheduled' || current.version !== ref.version) return false;
        const saved = await tx.announcements.transition(
          ref.id,
          { from: 'scheduled', to: 'sending' },
          { sendStartedAt: now },
          ref.version,
        );
        if (!saved) return false;
        await requestFanOut(tx, saved);
        await tx.audit.record({
          ...systemAudit,
          action: 'communications.announcement.send_started',
          entityType: ENTITY,
          entityId: ref.id,
          tenantId,
          propertyId,
          before: { status: 'scheduled', scheduledAt: iso(current.scheduledAt) },
          after: { status: 'sending', sendStartedAt: now.toISOString() },
        });
        return true;
      });
      if (started) fired += 1;
    }
    return { fired, resumed, cancelled };
  }

  /** R50 M3: a read that meets an audience that no longer parses stops that announcement (alerted once) and answers null. */
  private async readable<T>(
    scope: { tenantId: string; propertyId: string; userId: null },
    fn: (tx: CommunicationsAnnouncementTx) => Promise<T>,
    id: string,
  ): Promise<T | null> {
    try {
      return await this.d.uow.run(scope, fn);
    } catch (e) {
      if (!isUnreadable(e)) throw e;
      await this.d.uow.run(scope, (tx) => tx.announcements.stopResuming(id, ANNOUNCEMENT_FANOUT_MAX_RESUMES));
      this.d.monitor.alert(ANNOUNCEMENT_AUDIENCE_UNREADABLE_ALERT, { tenantId: scope.tenantId });
      return null;
    }
  }

  /** R47: scheduled -> cancelled by the system with its reason, audited, and the author's notice requested (one transaction). */
  private async autoCancel(
    scope: { tenantId: string; propertyId: string; userId: null },
    ref: DueAnnouncementRef,
    reason: AnnouncementCancelReason,
    now: Date,
  ): Promise<boolean> {
    const done = await this.readable(
      scope,
      async (tx) => {
        const current = await tx.announcements.get(ref.id, { forUpdate: true });
        if (!current || current.status !== 'scheduled' || current.version !== ref.version) return false;
        const saved = await tx.announcements.transition(
          ref.id,
          { from: 'scheduled', to: 'cancelled' },
          { cancelledAt: now, cancelReason: reason },
          ref.version,
        );
        if (!saved) return false;
        await tx.outbox.append({
          type: CommunicationsEvents.AnnouncementAutoCancelled,
          tenantId: scope.tenantId,
          propertyId: scope.propertyId,
          aggregateId: ref.id,
          payload: { announcementId: ref.id, cancelReason: reason, authorUserId: current.createdBy },
        });
        await tx.audit.record({
          ...systemAudit,
          action: 'communications.announcement.auto_cancelled',
          entityType: ENTITY,
          entityId: ref.id,
          tenantId: scope.tenantId,
          propertyId: scope.propertyId,
          before: auditValue(current),
          after: { ...auditValue(saved), cancelReason: reason },
        });
        return true;
      },
      ref.id,
    );
    return done === true;
  }
}

/** R50 M1 (OQ-422): upload requests per property the purge handles per tick (the rest wait for the next tick). */
export const ANNOUNCEMENT_PURGE_LIMIT = 500;

/**
 * R50 M1 (OQ-422) on the worker's tenant job: upload requests never confirmed within ANNOUNCEMENT_PENDING_UPLOAD_TTL_HOURS are
 * marked expired first (a confirm racing it then fails, so a confirmed file is never removed), then their pending object and any
 * unconfirmed copy at the final key are removed. Rows are never deleted (the purge needs no delete grant). A removal that fails is
 * counted; one failing property never stops the others, and the job then throws so the queue retries it.
 */
export class AnnouncementAttachmentPurge {
  constructor(private readonly d: AnnouncementAttachmentPurgeDeps) {}

  async runTenant(tenantId: string): Promise<{ readonly properties: number; readonly expired: number }> {
    const properties = await this.d.properties.properties(tenantId);
    const now = this.d.clock.now();
    const before = new Date(now.getTime() - ANNOUNCEMENT_PENDING_UPLOAD_TTL_HOURS * 3_600_000);
    let expired = 0;
    const failures: unknown[] = [];
    for (const property of properties) {
      try {
        const scope = { tenantId, propertyId: property.id, userId: null };
        const gone = await this.d.uow.run(scope, async (tx) => {
          const out: StoredAttachment[] = [];
          for (const a of await tx.announcementAttachments.expiredPending(before, ANNOUNCEMENT_PURGE_LIMIT))
            if (await tx.announcementAttachments.expire(a.id, now)) out.push(a);
          return out;
        });
        for (const a of gone) {
          expired += 1;
          this.d.monitor.count(ANNOUNCEMENT_UPLOAD_EXPIRED, { tenantId });
          for (const key of [
            announcementPendingAttachmentKey(tenantId, property.id, a.announcementId, a.id),
            a.storageKey,
          ])
            await this.d.storage
              .deleteObject(key)
              .catch(() => this.d.monitor.count(ANNOUNCEMENT_UPLOAD_PURGE_FAILED, { tenantId }));
        }
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length > 0) throw failures[0];
    return { properties: properties.length, expired };
  }
}

// ---------------------------------------------------------------- /me ----------------------------------------------------------

/**
 * COM-04 (`GET /me/announcements`, `GET /me/announcements/{announcementId}`): the announcements the caller's member in the active
 * property is a recipient of (sending or sent), newest first, with signed downloads of the confirmed files on the detail. Another
 * announcement is 404 and the attempt is logged (BR-ACC-01).
 */
export class MyAnnouncementService {
  constructor(private readonly d: AnnouncementServiceDeps) {}

  private async enter(
    actor: Actor,
    entityId: string | null,
    meta: RequestMeta,
  ): R<{ tenantId: string; propertyId: string | null; memberId: string | null }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const propertyId = actor.activePropertyId;
    if (!propertyId) return ok({ tenantId: tid.value, propertyId: null, memberId: null });
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId };
    const g = await guard(this.d.denials, actor, ANNOUNCEMENT_READ, target, meta);
    if (!g.ok) return g;
    if (!(await this.d.modules.isEnabled(tid.value, propertyId))) return err(moduleDisabled());
    const memberId = await this.d.memberOfUser.memberIdForUser({
      tenantId: tid.value,
      propertyId,
      userId: actor.userId,
    });
    return ok({ tenantId: tid.value, propertyId, memberId });
  }

  async list(
    actor: Actor,
    query: { readonly limit: number; readonly cursor?: string | undefined },
    meta: RequestMeta,
  ): R<Page<MyAnnouncementView>> {
    const e = await this.enter(actor, null, meta);
    if (!e.ok) return e;
    const { tenantId, propertyId, memberId } = e.value;
    if (!propertyId || !memberId) return ok({ items: [], nextCursor: null });
    return this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const page = await tx.announcementRecipients.pageForMembers([memberId], {
        limit: query.limit,
        cursor: query.cursor,
      });
      const rows = new Map((await tx.announcements.getMany(page.items)).map((a) => [a.id, a] as const));
      const files = page.items.length
        ? await tx.announcementAttachments.confirmedOf(page.items)
        : new Map<string, StoredAttachment[]>();
      const items = page.items.flatMap((id) => {
        const a = rows.get(id);
        return a && (a.status === 'sending' || a.status === 'sent')
          ? [
              myView(
                a,
                (files.get(id) ?? []).map((f) => attachmentView(f)),
              ),
            ]
          : [];
      });
      return ok({ items, nextCursor: page.nextCursor });
    });
  }

  async get(actor: Actor, id: string, meta: RequestMeta): R<MyAnnouncementView> {
    const e = await this.enter(actor, id, meta);
    if (!e.ok) return e;
    const { tenantId, propertyId, memberId } = e.value;
    const read =
      propertyId && memberId
        ? await this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
            if (!(await tx.announcementRecipients.isRecipient(id, [memberId]))) return null;
            const a = await tx.announcements.get(id);
            if (!a || (a.status !== 'sending' && a.status !== 'sent')) return null;
            return { a, files: (await tx.announcementAttachments.confirmedOf([id])).get(id) ?? [] };
          })
        : null;
    if (!read)
      return notFoundLogged(
        this.d.denials,
        actor,
        ANNOUNCEMENT_READ,
        { tenantId, propertyId, entityType: ENTITY, entityId: id },
        meta,
      );
    const attachments = await Promise.all(
      read.files.map(async (f) =>
        attachmentView(f, await this.d.storage.presignDownload(f.storageKey, ANNOUNCEMENT_DOWNLOAD_EXPIRES_SECONDS)),
      ),
    );
    return ok(myView(read.a, attachments));
  }
}

const myView = (a: StoredAnnouncement, attachments: readonly AnnouncementAttachmentView[]): MyAnnouncementView => ({
  id: a.id,
  propertyId: a.propertyId,
  title: a.title,
  body: a.body,
  publishedAt: iso(a.sendStartedAt),
  attachments,
});

/** COM-04: the announcement titles a notice renders, read in our own schema (one transaction per property). */
export function createAnnouncementTitleQuery(uow: CommunicationsAnnouncementUnitOfWork): AnnouncementTitleQuery {
  return {
    async titles(tenantId, propertyId, announcementIds) {
      if (announcementIds.length === 0) return new Map();
      return uow.run({ tenantId, propertyId, userId: null }, (tx) => tx.announcements.titles(announcementIds));
    },
  };
}
