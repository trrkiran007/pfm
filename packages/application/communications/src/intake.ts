import {
  ANNOUNCEMENT_AUTO_CANCELLED_TEMPLATE_KEY,
  DEFAULT_BACKFILL_WAIT_ALERT_MINUTES,
  DEFAULT_PROPERTY_CHANNELS,
  backfillWaitExceeded,
  isOpsMinutes,
  NotificationTypes,
  candidateChannels,
  catalogueEntry,
  decideChannels,
  effectiveTemplates,
  isExternalChannel,
  isRecipient,
  staffAudiencePermissions,
  staffAudienceSkipReason,
  duesReminderSendDecision,
  QUIET_HOURS_HELD_FOR,
  type ChannelDecision,
  type IntakeSkipReason,
  type NoticeData,
  type Recipient,
} from '@propsquare/domain-communications';
import type { ChannelDecisionRecord, CommunicationsDeliveryTx, DeliveryDeps, PersonRef } from './delivery-ports';
import { personKey } from './delivery-ports';
import { CommunicationsEvents } from './events';
import type { AnnouncementAutoCancelledPayload } from './announcement-ports';
import type { DuesReminderDuePayload } from './reminder-ports';
import { DUES_REMINDER_TEMPLATE_KEY } from './reminders';
import type { PropertyMessagingFacts } from './ports';
import { quietHoursInputOf, quietHoursOn } from './quiet-hours';

/** R26 (OQ-371): the ops alert of notices that waited on the tenant's preference backfill past the stored threshold. */
export const BACKFILL_WAIT_ALERT = 'notification_backfill_wait';
/** R29 m4: the most tenants whose last backfill-wait alert one intake remembers (the oldest is forgotten first). */
const WAIT_ALERT_MAX_TENANTS = 10_000;

/** ADR-0006 inbox consumer names of the intake (stable: part of the dedupe key). */
export const COMMUNICATIONS_INTAKE_CONSUMER = 'communications.intake';
/** BR-COM-06: the consumer that turns the month's plan-limit alert into the tenant admins' notice. */
export const PLAN_LIMIT_NOTICE_CONSUMER = 'communications.plan-limit-notice';
/** I7 slice 6 (COM-03): the inbox consumer of the dues reminder occurrences. */
export const DUES_REMINDER_CONSUMER = 'communications.dues-reminder';
export const PLAN_LIMIT_TEMPLATE_KEY = 'communications.plan_limit_reached';
/** BR-COM-06 "the tenant admin is alerted": the permission only the tenant admin role holds (tenant-wide). */
export const PLAN_LIMIT_AUDIENCE_PERMISSION = 'tenant.settings:update';
/** R47 (OQ-434): the inbox consumer of the auto-cancelled announcement notice (stable: part of the dedupe key). */
export const ANNOUNCEMENT_AUTO_CANCELLED_CONSUMER = 'communications.announcement-auto-cancelled';
/** R47: an announcement without an author is reported to the property's staff who edit announcements. */
export const ANNOUNCEMENT_AUTO_CANCELLED_AUDIENCE_PERMISSION = 'announcement:update';

/** One `<context>.notification.requested.v1` as the worker parsed it (leniently, OQ-128). */
export interface NoticeRequestInput {
  readonly consumer?: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly request: {
    readonly templateKey: string;
    /** BR-COM-02 source key. */
    readonly idempotencyKey: string;
    /** Checked here: an unknown recipient kind is `unsupported_recipient` (architect m10). */
    readonly recipient: unknown;
    readonly channel: string | null;
    readonly unitId: string | null;
    readonly data: NoticeData;
  };
  /** R26 (OQ-371): when the producer requested the notice (the envelope's `occurredAt`), for the backfill-wait alert. */
  readonly occurredAt?: Date | string | null;
}

/**
 * R25 M4 (OQ-360): a request that cannot be decided yet because the tenant's R15 preference backfill has not completed. The
 * backfill job has been asked for; the worker retries the event (it is never dead-lettered for this cause while its budget lasts).
 * Nothing is written: the inbox stays open.
 */
export class NoticeDeferred extends Error {
  readonly deferred = true as const;
  constructor(readonly reason: 'preferences_backfill_pending') {
    super(`notice deferred: ${reason}`);
    this.name = 'NoticeDeferred';
  }
}

/**
 * R41 / OQ-406 (BR-COM-03 at intake): Receivables gave no settlement state for a dues reminder's invoice. The intake fails
 * retryably (fail closed, as dispatch does): nothing is written and the inbox stays open, so the redelivery decides again.
 */
export class DuesReminderStatusUnavailable extends Error {
  constructor() {
    super('dues reminder: the invoice state is not available');
    this.name = 'DuesReminderStatusUnavailable';
  }
}

/** True for a deferral (a retry that is expected and not a fault), whatever realm built the error. */
export const isDeferredDelivery = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { deferred?: unknown }).deferred === true;

export interface IntakeOutcome {
  readonly duplicate: boolean;
  readonly notifications: number;
  readonly messages: number;
  readonly inApp: number;
}

const skipAll = (channel: string, reason: IntakeSkipReason): ChannelDecisionRecord => ({
  channel,
  outcome: 'skipped',
  reason,
  heldUntil: null,
});

const recordOf = (d: ChannelDecision): ChannelDecisionRecord =>
  d.outcome === 'skipped'
    ? { channel: d.channel, outcome: 'skipped', reason: d.reason, heldUntil: null }
    : d.outcome === 'held'
      ? { channel: d.channel, outcome: 'held', reason: null, heldUntil: d.heldUntil.toISOString() }
      : { channel: d.channel, outcome: 'allowed', reason: null, heldUntil: null };

/**
 * I7 slice 3 (COM-01, BR-COM-01, BR-COM-02, ADR-0018 "Intake"): turns one notice request into a `notification` per person (the
 * decision per channel, skips included), a `queued` message per allowed external channel with its `message.queued.v1`, and an
 * in-app item when in-app is allowed. The inbox row and every write share one transaction; the facts of other contexts (property,
 * plan, contacts, staff holders, a staff user's consent) are read before it through their published queries.
 *
 * R15 / OQ-360, R25 M4: before a member's preferences are read, intake reads the tenant's backfill marker (one indexed read). When
 * it is absent, it asks for the tenant's backfill job and defers (NoticeDeferred, retried by the worker), so no resident notice is
 * decided, nor dispatched, before the backfill has completed; the backfill itself never runs inside an intake.
 *
 * ADR-0018 addendum (R25 m6): a tenant-wide notice (no property; internal producers only, such as the plan-limit notice) runs the
 * property step against the platform default channel set and expands a staff audience to the tenant-wide holders only.
 */
export class IntakeService {
  /** R29 m4: when each tenant's backfill-wait alert was last raised (ms). */
  private readonly waitAlerted = new Map<string, number>();

  constructor(private readonly d: DeliveryDeps) {}

  async handle(input: NoticeRequestInput): Promise<IntakeOutcome> {
    return this.intake(input.consumer ?? COMMUNICATIONS_INTAKE_CONSUMER, input);
  }

  /** BR-COM-06 (OQ-336): the month's plan-limit alert becomes the `communications.plan_limit_reached` notice to the tenant admins. */
  async planLimitReached(input: {
    readonly eventId: string;
    readonly tenantId: string;
    readonly payload: { readonly usageMonth: string; readonly limitCount: number; readonly totalCount: number };
  }): Promise<IntakeOutcome> {
    return this.intake(PLAN_LIMIT_NOTICE_CONSUMER, {
      eventId: input.eventId,
      eventType: CommunicationsEvents.PlanLimitReached,
      tenantId: input.tenantId,
      propertyId: null,
      request: {
        templateKey: PLAN_LIMIT_TEMPLATE_KEY,
        idempotencyKey: input.eventId,
        recipient: { kind: 'staff', permission: PLAN_LIMIT_AUDIENCE_PERMISSION },
        channel: null,
        unitId: null,
        data: {
          usageMonth: input.payload.usageMonth,
          limitCount: input.payload.limitCount,
          totalCount: input.payload.totalCount,
        },
      },
    });
  }

  /**
   * R47 (OQ-434, OQ-435): the system cancelled a due scheduled announcement; its author is told in-app with the
   * `communications.announcement.auto_cancelled` staff notice naming the announcement and the reason (the property's
   * announcement editors when it has no author). Once per event (the inbox).
   */
  async announcementAutoCancelled(input: {
    readonly eventId: string;
    readonly tenantId: string;
    readonly propertyId: string;
    readonly payload: AnnouncementAutoCancelledPayload;
  }): Promise<IntakeOutcome> {
    const author = input.payload.authorUserId;
    return this.intake(ANNOUNCEMENT_AUTO_CANCELLED_CONSUMER, {
      eventId: input.eventId,
      eventType: CommunicationsEvents.AnnouncementAutoCancelled,
      tenantId: input.tenantId,
      propertyId: input.propertyId,
      request: {
        templateKey: ANNOUNCEMENT_AUTO_CANCELLED_TEMPLATE_KEY,
        idempotencyKey: input.eventId,
        recipient: author
          ? { kind: 'user', userId: author }
          : { kind: 'staff', permission: ANNOUNCEMENT_AUTO_CANCELLED_AUDIENCE_PERMISSION },
        channel: 'in_app',
        unitId: null,
        data: { announcementId: input.payload.announcementId, cancelReason: input.payload.cancelReason },
      },
    });
  }

  /**
   * COM-03 / BR-COM-02 (I7 slice 6): a due dues reminder occurrence becomes the `receivables.dues.reminder` notice to the bill-to
   * member, keyed by its occurrence (and channel, when the rule names some channels only).
   *
   * R41 / OQ-406: BR-COM-03 is checked here first, through Receivables' published `forInvoices` read before our transaction: an
   * invoice paid or cancelled since the scheduler read it is reminded on no channel, in-app included (the notification records
   * `invoice_settled`); no answer or a failing read fails the intake retryably (counted). Dispatch re-checks external messages.
   */
  async duesReminderDue(input: {
    readonly eventId: string;
    readonly tenantId: string;
    readonly propertyId: string;
    readonly payload: DuesReminderDuePayload;
  }): Promise<IntakeOutcome> {
    const p = input.payload;
    let states: readonly { readonly invoiceId: string; readonly state: string }[];
    try {
      states = await this.d.invoiceStatus.forInvoices(input.tenantId, input.propertyId, [p.invoiceId]);
    } catch (e) {
      this.d.monitor.count('invoice_status_unavailable', { tenantId: input.tenantId, stage: 'intake' });
      throw e;
    }
    const decision = duesReminderSendDecision(states.find((s) => s.invoiceId === p.invoiceId)?.state ?? null);
    if (decision.kind === 'unavailable') {
      this.d.monitor.count('invoice_status_unavailable', { tenantId: input.tenantId, stage: 'intake' });
      throw new DuesReminderStatusUnavailable();
    }
    const preset: IntakeSkipReason | null = decision.kind === 'cancel' ? 'invoice_settled' : null;
    return this.intake(
      DUES_REMINDER_CONSUMER,
      {
        eventId: input.eventId,
        eventType: CommunicationsEvents.DuesReminderDue,
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        request: {
          templateKey: DUES_REMINDER_TEMPLATE_KEY,
          idempotencyKey: p.requestKey,
          recipient: { kind: 'member', memberId: p.memberId },
          channel: p.channel,
          unitId: p.unitId,
          data: { invoiceId: p.invoiceId, dueDate: p.dueDate },
        },
      },
      preset,
    );
  }

  private async intake(
    consumer: string,
    input: NoticeRequestInput,
    preset: IntakeSkipReason | null = null,
  ): Promise<IntakeOutcome> {
    const { tenantId, propertyId } = input;
    const req = input.request;
    const entry = catalogueEntry(req.templateKey);
    const candidates = candidateChannels(entry, req.channel);

    // ---- who: one person, or a staff audience expanded through identity's published query (OQ-332) ----
    let persons: PersonRef[] = [];
    let audienceKey = 'unknown';
    let blocked: IntakeSkipReason | null = null;
    const recipient: Recipient | null = isRecipient(req.recipient) ? req.recipient : null;
    if (!recipient) blocked = 'unsupported_recipient';
    else if (recipient.kind === 'staff') {
      audienceKey = `staff:${recipient.permission}`;
      blocked = staffAudienceSkipReason(recipient.permission, recipient.alsoPermissions ?? []);
      if (!blocked) {
        // OQ-392 (R32 m1): each person once across the audience's permissions. OQ-393 (R35): only the named roles' grants, and
        // never the excluded users (the recorder of a payment awaiting confirmation).
        const opts = recipient.roles?.length ? { roles: recipient.roles } : undefined;
        const userIds: string[] = [];
        for (const permission of staffAudiencePermissions(recipient))
          userIds.push(...(await this.d.staff.withPermission(tenantId, propertyId, permission, opts)));
        const except = new Set(recipient.exceptUserIds ?? []);
        persons = [...new Set(userIds)].filter((id) => !except.has(id)).map((id) => ({ kind: 'user' as const, id }));
        if (persons.length === 0) blocked = 'no_recipients';
      }
    } else
      persons = [
        recipient.kind === 'member'
          ? { kind: 'member', id: recipient.memberId }
          : { kind: 'user', id: recipient.userId },
      ];

    // R41: a reason decided before intake (a settled dues reminder) skips every channel, in-app included.
    if (preset && !blocked) blocked = preset;

    // ---- the facts other contexts own, read before the transaction ----
    const property: PropertyMessagingFacts | null = propertyId
      ? ((await this.d.properties.facts(tenantId, [propertyId])).find((p) => p.id === propertyId) ?? null)
      : null;
    if (!blocked && property?.status === 'archived') blocked = 'property_archived';
    const deciding = !blocked && candidates.channels.length > 0 && entry?.notificationType;
    const plan = deciding ? await this.d.plans.enabledChannels(tenantId) : [];
    const memberIds = persons.filter((p) => p.kind === 'member').map((p) => p.id);
    const userIds = persons.filter((p) => p.kind === 'user').map((p) => p.id);
    // R15 / OQ-360, R25 M4: the marker before any resident preference is read; absent → the job is asked for and we defer.
    if (deciding && memberIds.length > 0 && !(await this.d.backfill.isDone(tenantId))) {
      await this.d.backfill.schedule(tenantId);
      await this.alertLongWait(tenantId, input.occurredAt ?? null);
      throw new NoticeDeferred('preferences_backfill_pending');
    }
    const members =
      deciding && memberIds.length && propertyId
        ? new Map((await this.d.members.getMembers(tenantId, propertyId, memberIds)).map((m) => [m.id, m] as const))
        : new Map<string, { email: string | null; mobile: string | null; status: string }>();
    const users = deciding && userIds.length ? await this.d.userContacts.contacts(tenantId, userIds) : new Map();
    // Item 9 (R14 m4): a staff user's WhatsApp consent counts their member consent in the property too. R25 m1: one read.
    const staffConsent =
      deciding && candidates.channels.includes('whatsapp') && userIds.length
        ? await this.d.consent.consentedUsers(tenantId, userIds, propertyId)
        : new Set<string>();
    // I7 slice 8 (COM-09, Q-12): the flag, read before our transaction, only for a property's notice that is decided.
    const quietOn =
      deciding && propertyId
        ? await quietHoursOn(this.d.quietHoursFlag, tenantId, { monitor: this.d.monitor, stage: 'intake' })
        : false;

    const now = this.d.clock.now();
    const sourceType = input.eventType;
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(consumer, input.eventId))
        return { duplicate: true, notifications: 0, messages: 0, inApp: 0 };
      const out = { duplicate: false, notifications: 0, messages: 0, inApp: 0 };
      const base = {
        propertyId,
        sourceEventId: req.idempotencyKey,
        sourceType,
        templateKey: req.templateKey,
        notificationType: entry?.notificationType ?? null,
        unitId: req.unitId,
        data: req.data,
      };
      if (blocked || !deciding) {
        const decisions = blocked
          ? [skipAll('*', blocked)]
          : candidates.skipped.map((s) => skipAll(s.channel, s.reason));
        const keys = persons.length ? persons.map(personKey) : [audienceKey];
        for (const recipientKey of keys)
          if (await tx.notifications.insert({ id: this.d.ids.next(), ...base, recipientKey, decisions }))
            out.notifications += 1;
        await tx.inbox.record(consumer, input.eventId, tenantId);
        return out;
      }
      // R56.2: with quiet hours on, the setting is read FOR SHARE: a window PUT waits for this hold to commit, then moves it.
      const setting = propertyId
        ? quietOn
          ? await tx.channelSettings.get({ forShare: true })
          : await tx.channelSettings.get()
        : null;
      const propertyChannels = setting?.enabledChannels ?? DEFAULT_PROPERTY_CHANNELS;
      // COM-09 / BR-COM-05: the property's window and the stored bypass list, with the flag on only (otherwise null).
      const quietHours = await quietHoursInputOf({
        on: quietOn,
        setting: setting?.quietHours,
        timeZone: property?.timezone,
        bypass: tx.quietHoursBypass,
        monitor: this.d.monitor,
        tenantId,
        stage: 'intake',
      });
      const notificationTypes = property ? property.notificationTypes : NotificationTypes;
      const inAppRevision = candidates.channels.includes('in_app')
        ? await this.inAppRevision(tx, req.templateKey)
        : null;
      // R25 m1: one preference read and one member-consent read for the whole audience.
      const prefsOf = await tx.preferences.entriesOf(persons);
      const memberPersons = persons.filter((p) => p.kind === 'member');
      const consentedMembers =
        memberPersons.length && candidates.channels.includes('whatsapp')
          ? await tx.consent.consented(memberPersons, 'whatsapp')
          : new Set<string>();
      for (const person of persons) {
        const prefs = prefsOf.get(personKey(person)) ?? [];
        const whatsapp = person.kind === 'member' ? consentedMembers.has(person.id) : staffConsent.has(person.id);
        const contact = person.kind === 'member' ? members.get(person.id) : users.get(person.id);
        const decisions = decideChannels({
          type: entry!.notificationType!,
          templateKey: req.templateKey,
          channels: candidates.channels,
          property: { enabledChannels: propertyChannels, notificationTypes },
          plan: { enabledChannels: plan },
          preferences: prefs,
          consent: { whatsapp },
          contacts: { email: Boolean(contact?.email), whatsapp: Boolean(contact?.mobile) },
          quietHours,
          now,
        });
        const notificationId = this.d.ids.next();
        const inserted = await tx.notifications.insert({
          id: notificationId,
          ...base,
          recipientKey: personKey(person),
          decisions: [...candidates.skipped.map((s) => skipAll(s.channel, s.reason)), ...decisions.map(recordOf)],
        });
        if (!inserted) continue; // BR-COM-02: a redelivered or reordered request inserts nothing new.
        out.notifications += 1;
        for (const decision of decisions) {
          if (decision.outcome === 'skipped') continue;
          const notBefore = decision.outcome === 'held' ? decision.heldUntil : null;
          if (!isExternalChannel(decision.channel)) {
            const added = await tx.inApp.insert({
              id: this.d.ids.next(),
              notificationId,
              sourceEventId: req.idempotencyKey,
              propertyId,
              recipientKind: person.kind,
              recipientId: person.id,
              templateKey: req.templateKey,
              notificationType: entry!.notificationType,
              templateRevisionId: inAppRevision,
              unitId: req.unitId,
              data: req.data,
            });
            if (added) out.inApp += 1;
            continue;
          }
          const messageId = this.d.ids.next();
          const added = await tx.messages.insert({
            id: messageId,
            notificationId,
            propertyId,
            sourceEventId: req.idempotencyKey,
            recipientKind: person.kind,
            recipientId: person.id,
            channel: decision.channel as Exclude<typeof decision.channel, 'in_app'>,
            templateKey: req.templateKey,
            notificationType: entry!.notificationType,
            unitId: req.unitId,
            data: req.data,
            notBefore,
            ...(notBefore ? { heldFor: QUIET_HOURS_HELD_FOR } : {}),
          });
          if (!added) continue;
          out.messages += 1;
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
            tenantId,
            propertyId,
            aggregateId: messageId,
            payload: { messageId, channel: decision.channel, notBefore: notBefore ? notBefore.toISOString() : null },
          });
        }
      }
      await tx.inbox.record(consumer, input.eventId, tenantId);
      return out;
    });
  }

  /**
   * R26 (OQ-371): a notice that has waited on the tenant's preference backfill longer than the stored threshold (default 30
   * minutes) raises the ops alert `notification_backfill_wait` (tenant id only). The notice stays deferred, never dead-lettered.
   */
  private async alertLongWait(tenantId: string, occurredAt: Date | string | null): Promise<void> {
    if (occurredAt === null) return;
    const at = occurredAt instanceof Date ? occurredAt : new Date(occurredAt);
    if (Number.isNaN(at.getTime())) return;
    const stored = await this.d.opsSettings?.get().catch(() => null);
    const minutes = isOpsMinutes(stored?.backfillWaitAlertMinutes)
      ? stored.backfillWaitAlertMinutes
      : DEFAULT_BACKFILL_WAIT_ALERT_MINUTES;
    const now = this.d.clock.now();
    if (!backfillWaitExceeded(at, now, minutes)) return;
    // R29 m4: once per tenant per window (the threshold), however many deferred notices retry meanwhile (per worker process).
    const last = this.waitAlerted.get(tenantId);
    if (last !== undefined && now.getTime() - last <= minutes * 60_000) return;
    this.waitAlerted.set(tenantId, now.getTime());
    if (this.waitAlerted.size > WAIT_ALERT_MAX_TENANTS)
      this.waitAlerted.delete(this.waitAlerted.keys().next().value as string);
    // OQ-384 (R35): with a shared window, only the worker that claims it alerts (once per tenant per window across workers).
    if (this.d.alertWindows) {
      const until = new Date(now.getTime() + minutes * 60_000);
      const claimed = await this.d.alertWindows.claim(BACKFILL_WAIT_ALERT, tenantId, until).catch(() => true);
      if (!claimed) return;
    }
    this.d.monitor.alert(BACKFILL_WAIT_ALERT, { tenantId });
  }

  /** OQ-349: the revision of the property's effective in-app template of the key at its current version (null without one). */
  private async inAppRevision(tx: CommunicationsDeliveryTx, templateKey: string): Promise<string | null> {
    const rows = await tx.templates.listVisible({ templateKey, channel: 'in_app' });
    const effective = effectiveTemplates(rows.filter((r) => !r.deletedAt))[0];
    if (!effective) return null;
    return (
      (await tx.revisionTexts.currentOf([{ id: effective.id, version: effective.version }])).get(effective.id) ?? null
    );
  }
}
