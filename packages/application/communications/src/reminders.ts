import {
  activeTenant,
  abortable,
  AppErrorCodes,
  appError,
  auditBy,
  guard,
  notFoundLogged,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  DUES_REMINDER_RULE_KIND,
  MvpChannels,
  formatSendTime,
  reminderDueDates,
  reminderOccurrenceKey,
  reminderRequestKey,
  reminderRunDue,
  validateDuesReminderRule,
  type ChannelKind,
} from '@propsquare/domain-communications';
import { err, ok, type Actor, type DomainError, type Permission } from '@propsquare/shared-kernel';
import { CommunicationsEvents } from './events';
import type { R } from './ports';
import type {
  DuesReminderDuePayload,
  DuesReminderSchedulerDeps,
  NotificationRuleDeps,
  ReminderPropertyFacts,
  StoredNotificationRule,
} from './reminder-ports';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03, OQ-323, OQ-337; I7.md "Dues reminders"): the dues reminder scheduler and the
 * notification-rule use cases.
 */

/** The catalogue key of the dues reminder (I7.md notice catalogue: type dues_reminder, quiet hours held). */
export const DUES_REMINDER_TEMPLATE_KEY = 'receivables.dues.reminder';

/** COM-03 (CLAUDE.md 1.12): the property's own rule when it has one, otherwise the platform default; null without either. */
export function effectiveRule(rows: readonly StoredNotificationRule[]): StoredNotificationRule | null {
  return rows.find((r) => r.tenantId !== null) ?? rows.find((r) => r.tenantId === null) ?? null;
}

export type ReminderRunOutcome =
  | {
      readonly kind: 'skipped';
      readonly reason: 'archived' | 'disabled' | 'no_rule' | 'not_due';
      readonly localDate: string | null;
    }
  | { readonly kind: 'already_run'; readonly localDate: string }
  | {
      readonly kind: 'run';
      readonly localDate: string;
      readonly occurrences: number;
      readonly requests: number;
      readonly skippedNoRecipient: number;
    };

/**
 * COM-03 / OQ-337 (I7.md "Dues reminders"): the scheduler of one tenant, run by the worker's tenant job every 5 minutes (ADR-0006:
 * the parent enumerates the active tenants on ps_system and fans out; this child runs under the tenant only). It reads the tenant's
 * properties through Tenancy's published query (under that tenant) and runs each property under its own RLS scope:
 *
 * 1. In one read transaction: the effective rule (the property's own, else the platform default); nothing when it is disabled,
 *    the property archived, the local send time not reached today in the property timezone, or today's run already opened.
 * 2. With no transaction open: Receivables' `openInvoicesDueOn` for today minus each offset (one batched read).
 * 3. In one communications transaction: the run row of (property, local date) (`ON CONFLICT DO NOTHING`: a second replica or
 *    tick writes nothing), one occurrence per (invoice, offset) (unique; the BR-COM-02 key), and per occurrence the event
 *    `communications.dues-reminder.due.v1` for the bill-to member (written with the occurrence; Communications' own intake turns
 *    it into the notice, as the plan-limit event): one, every channel, when the rule names every MVP channel, otherwise one per
 *    named channel (`<key>:<channel>`). Intake then applies BR-COM-01 and dispatch re-checks BR-COM-03.
 *
 * A failure rolls the property's transaction back, so the next tick runs the date again; the other properties still run and the
 * job then throws, so the queue retries it (ADR-0006). No escalation (OQ-323).
 */
export class DuesReminderScheduler {
  constructor(private readonly d: DuesReminderSchedulerDeps) {}

  async runTenant(
    tenantId: string,
  ): Promise<{ readonly properties: number; readonly runs: number; readonly occurrences: number }> {
    const properties = await this.d.properties.properties(tenantId);
    let runs = 0;
    let occurrences = 0;
    const failures: unknown[] = [];
    for (const property of properties) {
      try {
        const out = await this.runProperty(tenantId, property);
        if (out.kind === 'run') {
          runs += 1;
          occurrences += out.occurrences;
        }
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length > 0) throw failures[0];
    return { properties: properties.length, runs, occurrences };
  }

  async runProperty(tenantId: string, property: ReminderPropertyFacts): Promise<ReminderRunOutcome> {
    if (property.status === 'archived') return { kind: 'skipped', reason: 'archived', localDate: null };
    const now = this.d.clock.now();
    const scope = { tenantId, propertyId: property.id, userId: null };
    const plan = await this.d.uow.run(scope, async (tx) => {
      const rule = effectiveRule(await tx.rules.listVisible(DUES_REMINDER_RULE_KIND));
      if (!rule) return { kind: 'skipped', reason: 'no_rule', localDate: null } as const;
      if (!rule.enabled) return { kind: 'skipped', reason: 'disabled', localDate: null } as const;
      const due = reminderRunDue(now, property.timezone, rule.sendTimeMinutes);
      if (!due.due) return { kind: 'skipped', reason: 'not_due', localDate: due.localDate } as const;
      if (await tx.reminderRuns.exists(due.localDate))
        return { kind: 'already_run', localDate: due.localDate } as const;
      return { kind: 'go', rule, localDate: due.localDate } as const;
    });
    if (plan.kind !== 'go') return plan;
    const { rule, localDate } = plan;
    const pairs = reminderDueDates(localDate, rule.offsetsDays);
    const offsetOf = new Map(pairs.map((p) => [p.dueDate, p.offsetDays] as const));
    // CLAUDE.md section 5: the published query runs in Receivables' own transaction, never inside ours.
    const invoices = await this.d.dues.openInvoicesDueOn(
      tenantId,
      property.id,
      pairs.map((p) => p.dueDate),
    );
    const everyChannel = MvpChannels.every((c) => rule.channels.includes(c));
    const channels: readonly (ChannelKind | null)[] = everyChannel ? [null] : rule.channels;
    const outcome = await this.d.uow.run(scope, async (tx): Promise<ReminderRunOutcome> => {
      const runId = this.d.ids.next();
      const opened = await tx.reminderRuns.open({
        id: runId,
        localDate,
        ruleId: rule.id,
        ruleVersion: rule.version,
        openedAt: now,
      });
      if (!opened) return { kind: 'already_run', localDate };
      let occurrences = 0;
      let requests = 0;
      let skippedNoRecipient = 0;
      for (const invoice of invoices) {
        const offsetDays = offsetOf.get(invoice.dueDate);
        if (offsetDays === undefined) continue;
        if (!invoice.billToMemberId) {
          skippedNoRecipient += 1;
          continue;
        }
        const sourceKey = reminderOccurrenceKey(invoice.invoiceId, offsetDays);
        const occurrenceId = this.d.ids.next();
        const inserted = await tx.reminderOccurrences.insert({
          id: occurrenceId,
          runId,
          invoiceId: invoice.invoiceId,
          offsetDays,
          dueDate: invoice.dueDate,
          memberId: invoice.billToMemberId,
          sourceKey,
        });
        if (!inserted) continue; // BR-COM-02: this invoice's reminder at this offset exists already.
        occurrences += 1;
        for (const channel of channels) {
          const payload: DuesReminderDuePayload = {
            requestKey: channel ? reminderRequestKey(sourceKey, channel) : sourceKey,
            invoiceId: invoice.invoiceId,
            dueDate: invoice.dueDate,
            offsetDays,
            memberId: invoice.billToMemberId,
            unitId: invoice.unitId,
            channel,
          };
          await tx.outbox.append({
            type: CommunicationsEvents.DuesReminderDue,
            tenantId,
            propertyId: property.id,
            aggregateId: occurrenceId,
            payload,
          });
          requests += 1;
        }
      }
      await tx.reminderRuns.finish(runId, occurrences);
      return { kind: 'run', localDate, occurrences, requests, skippedNoRecipient };
    });
    if (outcome.kind === 'run')
      this.d.monitor.count('dues_reminder_run', { tenantId, occurrences: String(outcome.occurrences) });
    return outcome;
  }
}

// ---------------------------------------------------------------- the notification-rule endpoints -------------------------

/**
 * COM-03 (I7.md "Endpoints": tenant admin, property manager, accountant): the permission only these three roles hold unrestricted
 * among the staff roles (front desk and auditor read invoices; the consumer reads their own). The read is guarded by it too, as
 * the property's communication settings are guarded by property update (I7 slice 2).
 */
export const NOTIFICATION_RULE_PERMISSION: Permission = 'invoice:update';
const ENTITY = 'notification_rule';

export interface NotificationRuleView {
  readonly id: string;
  readonly kind: 'dues_reminder';
  /** `platform`: the stored BRD default (changing it stores the property's own rule); `property`: the property's own. */
  readonly scope: 'platform' | 'property';
  readonly propertyId: string | null;
  readonly offsetsDays: readonly number[];
  /** Local time in the property timezone, `HH:mm`. */
  readonly sendTime: string;
  readonly channels: readonly ChannelKind[];
  readonly enabled: boolean;
  readonly version: number;
  readonly updatedAt: string;
}

export interface NotificationRuleUpdate {
  readonly version: number;
  readonly offsetsDays: readonly number[];
  readonly sendTime: string;
  readonly channels: readonly string[];
  readonly enabled: boolean;
}

const versionConflict = (): DomainError =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The reminder schedule changed meanwhile; reload and retry');
const forbidden = (): DomainError =>
  appError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [
    { permission: NOTIFICATION_RULE_PERMISSION },
  ]);

function ruleView(row: StoredNotificationRule): NotificationRuleView {
  return {
    id: row.id,
    kind: row.kind,
    scope: row.tenantId === null ? 'platform' : 'property',
    propertyId: row.propertyId,
    offsetsDays: [...row.offsetsDays],
    sendTime: formatSendTime(row.sendTimeMinutes),
    channels: [...row.channels],
    enabled: row.enabled,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const auditValue = (row: Pick<StoredNotificationRule, 'offsetsDays' | 'sendTimeMinutes' | 'channels' | 'enabled'>) => ({
  offsetsDays: [...row.offsetsDays],
  sendTime: formatSendTime(row.sendTimeMinutes),
  channels: [...row.channels],
  enabled: row.enabled,
});

/**
 * COM-03 (I7.md "Endpoints": `GET/PUT .../notification-rules/{ruleId}` with `version`): the property's dues reminder schedule.
 * The platform default is the stored BRD schedule (-3, 0, 3, 7, 15 days at 10:00, every channel); changing it stores the
 * property's own rule (version 1), as an edited platform template stores the property's override (OQ-348). A rule of another
 * property or tenant is 404 and the attempt is logged (BR-ACC-01); RLS hides it. Every write is audited.
 */
export class NotificationRuleService {
  constructor(private readonly d: NotificationRuleDeps) {}

  private async enter(
    actor: Actor,
    propertyId: string,
    ruleId: string,
    meta: RequestMeta,
    write: boolean,
  ): R<{ tenantId: string; target: { tenantId: string; propertyId: string; entityType: string; entityId: string } }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId: ruleId };
    const g = await guard(this.d.denials, actor, NOTIFICATION_RULE_PERMISSION, target, meta);
    if (!g.ok) return g;
    if (!g.value.unrestricted) return err(forbidden());
    const [facts] = await this.d.properties.facts(tid.value, [propertyId]);
    if (!facts || facts.id !== propertyId)
      return notFoundLogged(this.d.denials, actor, NOTIFICATION_RULE_PERMISSION, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId)))
      return err(
        appError(AppErrorCodes.MODULE_DISABLED, 'The communications module is not enabled for this property', [
          { module: 'communications' },
        ]),
      );
    if (write && facts.status === 'archived')
      return err(appError(AppErrorCodes.PROPERTY_ARCHIVED, 'The property is archived'));
    return ok({ tenantId: tid.value, target });
  }

  async get(actor: Actor, propertyId: string, ruleId: string, meta: RequestMeta): R<NotificationRuleView> {
    const e = await this.enter(actor, propertyId, ruleId, meta, false);
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const row = await tx.rules.get(ruleId);
      if (!row) return notFoundLogged(this.d.denials, actor, NOTIFICATION_RULE_PERMISSION, e.value.target, meta);
      return ok(ruleView(row));
    });
  }

  async put(
    actor: Actor,
    propertyId: string,
    ruleId: string,
    input: NotificationRuleUpdate,
    meta: RequestMeta,
  ): R<NotificationRuleView> {
    const e = await this.enter(actor, propertyId, ruleId, meta, true);
    if (!e.ok) return e;
    const checked = validateDuesReminderRule(input);
    if (!checked.ok) return checked;
    const value = checked.value;
    const tenantId = e.value.tenantId;
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const row = await tx.rules.get(ruleId, { forUpdate: true });
        if (!row) return notFoundLogged(this.d.denials, actor, NOTIFICATION_RULE_PERMISSION, e.value.target, meta);
        if (row.version !== input.version) return err(versionConflict());
        const audit = { entityType: ENTITY, tenantId, propertyId, ...auditBy(actor, meta) };
        if (row.tenantId === null) {
          // The property has its own rule already: the default is no longer the one to change (as a template, OQ-348).
          if ((await tx.rules.listVisible(row.kind)).some((r) => r.tenantId !== null)) return err(versionConflict());
          const saved = await tx.rules.insertOverride({ id: this.d.ids.next(), kind: row.kind, ...value });
          if (!saved) return err(versionConflict());
          await tx.audit.record({
            ...audit,
            action: 'communications.notification-rule.overridden',
            entityId: saved.id,
            before: { defaultId: row.id, ...auditValue(row) },
            after: auditValue(saved),
          });
          return ok(ruleView(saved));
        }
        const saved = await tx.rules.update(row.id, value, input.version);
        if (!saved) return err(versionConflict());
        await tx.audit.record({
          ...audit,
          action: 'communications.notification-rule.updated',
          entityId: row.id,
          before: auditValue(row),
          after: auditValue(saved),
        });
        return ok(ruleView(saved));
      }),
    );
  }
}
