import {
  DEFAULT_PROPERTY_CHANNELS,
  NotificationTypes,
  candidateChannels,
  catalogueEntry,
  decideChannels,
  effectiveTemplates,
  isExternalChannel,
  isRecipient,
  staffAudienceSkipReason,
  type ChannelDecision,
  type IntakeSkipReason,
  type NoticeData,
  type Recipient,
} from '@propsquare/domain-communications';
import type { ChannelDecisionRecord, CommunicationsDeliveryTx, DeliveryDeps, PersonRef } from './delivery-ports';
import { personKey } from './delivery-ports';
import { CommunicationsEvents } from './events';
import type { PropertyMessagingFacts } from './ports';

/** ADR-0006 inbox consumer names of the intake (stable: part of the dedupe key). */
export const COMMUNICATIONS_INTAKE_CONSUMER = 'communications.intake';
/** BR-COM-06: the consumer that turns the month's plan-limit alert into the tenant admins' notice. */
export const PLAN_LIMIT_NOTICE_CONSUMER = 'communications.plan-limit-notice';
export const PLAN_LIMIT_TEMPLATE_KEY = 'communications.plan_limit_reached';
/** BR-COM-06 "the tenant admin is alerted": the permission only the tenant admin role holds (tenant-wide). */
export const PLAN_LIMIT_AUDIENCE_PERMISSION = 'tenant.settings:update';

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
}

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
 * R15 / OQ-360: before a member's preferences are read, the tenant's one-shot preference backfill is run (idempotent; a completed
 * tenant costs one indexed read), so no resident notice is decided, nor dispatched, before the backfill has completed.
 */
export class IntakeService {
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

  private async intake(consumer: string, input: NoticeRequestInput): Promise<IntakeOutcome> {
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
      blocked = staffAudienceSkipReason(recipient.permission);
      if (!blocked) {
        const userIds = await this.d.staff.withPermission(tenantId, propertyId, recipient.permission);
        persons = [...new Set(userIds)].map((id) => ({ kind: 'user' as const, id }));
        if (persons.length === 0) blocked = 'no_recipients';
      }
    } else
      persons = [
        recipient.kind === 'member'
          ? { kind: 'member', id: recipient.memberId }
          : { kind: 'user', id: recipient.userId },
      ];

    // ---- the facts other contexts own, read before the transaction ----
    const property: PropertyMessagingFacts | null = propertyId
      ? ((await this.d.properties.facts(tenantId, [propertyId])).find((p) => p.id === propertyId) ?? null)
      : null;
    if (!blocked && property?.status === 'archived') blocked = 'property_archived';
    const deciding = !blocked && candidates.channels.length > 0 && entry?.notificationType;
    const plan = deciding ? await this.d.plans.enabledChannels(tenantId) : [];
    const memberIds = persons.filter((p) => p.kind === 'member').map((p) => p.id);
    const userIds = persons.filter((p) => p.kind === 'user').map((p) => p.id);
    // R15 / OQ-360: the backfill before any resident preference is read.
    if (deciding && memberIds.length > 0) await this.d.backfill.run(tenantId);
    const members =
      deciding && memberIds.length && propertyId
        ? new Map((await this.d.members.getMembers(tenantId, propertyId, memberIds)).map((m) => [m.id, m] as const))
        : new Map<string, { email: string | null; mobile: string | null; status: string }>();
    const users = deciding && userIds.length ? await this.d.userContacts.contacts(tenantId, userIds) : new Map();
    // Item 9 (R14 m4): a staff user's WhatsApp consent counts their member consent in the property too.
    const staffConsent = new Map<string, boolean>();
    if (deciding && candidates.channels.includes('whatsapp'))
      for (const u of userIds) staffConsent.set(u, await this.d.consent.hasConsent(tenantId, u, propertyId));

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
      const propertyChannels = propertyId
        ? ((await tx.channelSettings.get())?.enabledChannels ?? DEFAULT_PROPERTY_CHANNELS)
        : DEFAULT_PROPERTY_CHANNELS;
      const notificationTypes = property ? property.notificationTypes : NotificationTypes;
      const inAppRevision = candidates.channels.includes('in_app')
        ? await this.inAppRevision(tx, req.templateKey)
        : null;
      for (const person of persons) {
        const prefs = (await tx.preferences.get(person))?.entries ?? [];
        const whatsapp =
          person.kind === 'member'
            ? (await tx.consent.consented([person], 'whatsapp')).size > 0
            : (staffConsent.get(person.id) ?? false);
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
          quietHours: null,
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
