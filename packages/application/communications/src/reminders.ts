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
  missedReminderDates,
  reminderDueDates,
  reminderOccurrenceKey,
  reminderRequestKey,
  reminderRunWindow,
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
  OpenInvoiceForReminder,
  ReminderPropertyFacts,
  ReminderRunState,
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
      readonly reason: 'archived' | 'disabled' | 'no_rule' | 'not_due' | 'module_disabled' | 'invalid_timezone';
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
 * The outcome of one property on one tick: today's, plus (R40 / OQ-405) yesterday's catch-up when it ran and the dates older than
 * yesterday found missed (recorded and alerted once, never sent). Each extra key is present only when there is something to say.
 */
export type ReminderPropertyOutcome = ReminderRunOutcome & {
  readonly catchUp?: ReminderRunOutcome;
  readonly missed?: readonly string[];
};

/** R43 m6: occurrences (with their events) written per transaction of a run. */
export const REMINDER_RUN_CHUNK_SIZE = 500;

/**
 * R43 m6: an unfinished run is resumed only once it is at least this old (the next 5-minute tick): a younger one is being written
 * by another replica on this tick (already_run). A run still writing past it is resumed alongside; the occurrence key keeps every
 * write once.
 */
export const REMINDER_RUN_RESUME_AFTER_MINUTES = 5;

/** NFR-13 style (R40 / OQ-405): a local date older than yesterday whose run never happened (alerted once per property and date). */
export const DUES_REMINDER_RUN_MISSED = 'dues_reminder_run_missed';

type RunState = ReminderRunState | undefined;
type Scope = { readonly tenantId: string; readonly propertyId: string; readonly userId: null };

/**
 * COM-03 / OQ-337 (I7.md "Dues reminders"): the scheduler of one tenant, run by the worker's tenant job every 5 minutes (ADR-0006:
 * the parent enumerates the active tenants on ps_system and fans out; this child runs under the tenant only). It reads the tenant's
 * properties through Tenancy's published query (under that tenant) and runs each property under its own RLS scope:
 *
 * 1. Skipped: an archived property; an invalid timezone (OQ-409: counted `invalid_timezone`, the other properties still run); a
 *    property whose communications module is disabled (R43 / OQ-403: the due date recorded `module_disabled` and counted once).
 * 2. In one read transaction: the effective rule (the property's own, else the platform default), the run rows of yesterday and
 *    today, and the latest earlier row. A disabled rule records the due date `disabled` (counted once); a later enable that day
 *    still runs it.
 * 3. R40 / OQ-405: the dates to run are today once its local send time (on the 5-minute grid) is reached, and yesterday when it
 *    never ran (a tick after midnight runs the date whose last tick was missed). A property that never ran starts with today.
 *    The dates after the last row and before yesterday are missed: recorded, alerted once (`dues_reminder_run_missed`), never sent.
 * 4. Per date, with no transaction open: Receivables' `openInvoicesDueOn` for the date minus each offset (one batched read). Then
 *    the run row (`ON CONFLICT`: a second replica or tick writes nothing), and the occurrences with their
 *    `communications.dues-reminder.due.v1` events in transactions of at most `chunkSize` (R43 m6); one per (invoice, offset), the
 *    BR-COM-02 key; one event, every channel, when the rule names every MVP channel, otherwise one per named channel. A crash
 *    between chunks leaves the run unfinished; the next tick resumes it (the occurrence key keeps every write once). Finishing
 *    counts the run's occurrences.
 *
 * A failure of one property never stops the others; the job then throws, so the queue retries it (ADR-0006). No escalation
 * (OQ-323). Intake then applies BR-COM-01 and re-checks BR-COM-03 (R41); dispatch re-checks BR-COM-03 and the rule (R43).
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
        for (const o of [out.catchUp, out])
          if (o?.kind === 'run') {
            runs += 1;
            occurrences += o.occurrences;
          }
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length > 0) throw failures[0];
    return { properties: properties.length, runs, occurrences };
  }

  async runProperty(tenantId: string, property: ReminderPropertyFacts): Promise<ReminderPropertyOutcome> {
    if (property.status === 'archived') return { kind: 'skipped', reason: 'archived', localDate: null };
    const now = this.d.clock.now();
    const clock = reminderRunWindow(now, property.timezone, 0);
    if (!clock.ok) {
      this.d.monitor.count('dues_reminder_skipped', { tenantId, reason: 'invalid_timezone' });
      return { kind: 'skipped', reason: 'invalid_timezone', localDate: null };
    }
    const { today, yesterday } = clock.value;
    // CLAUDE.md section 5: Tenancy's gate is read with no transaction of ours open.
    const moduleOn = await this.d.modules.isEnabled(tenantId, property.id);
    const scope: Scope = { tenantId, propertyId: property.id, userId: null };
    const plan = await this.d.uow.run(scope, async (tx) => {
      const rule = effectiveRule(await tx.rules.listVisible(DUES_REMINDER_RULE_KIND));
      if (!rule) return null;
      const states = await tx.reminderRuns.states([yesterday, today]);
      const last = await tx.reminderRuns.latestBefore(yesterday);
      return { rule, states, last };
    });
    if (!plan) return { kind: 'skipped', reason: 'no_rule', localDate: null };
    const { rule, last } = plan;
    const stateOf = (date: string): RunState => plan.states.find((st) => st.localDate === date);
    const window = reminderRunWindow(now, property.timezone, rule.sendTimeMinutes);
    const todayDue = window.ok && window.value.todayDue;
    const yState = stateOf(yesterday);
    const tState = stateOf(today);
    // Yesterday: only a property that ran before catches up, and only a date with no row (or a run left unfinished).
    const yesterdayDue = (yState === undefined && last !== null) || (yState?.outcome === 'run' && !yState.finished);

    if (!moduleOn || !rule.enabled) {
      const reason = !moduleOn ? 'module_disabled' : 'disabled';
      for (const [date, due, st] of [
        [yesterday, yesterdayDue && yState === undefined, yState],
        [today, todayDue, tState],
      ] as const)
        if (due && st === undefined && (await this.record(scope, rule, date, reason, now)))
          this.d.monitor.count('dues_reminder_skipped', { tenantId, reason });
      return { kind: 'skipped', reason, localDate: null };
    }

    const missed = missedReminderDates(last, yesterday);
    const newlyMissed: string[] = [];
    for (const date of missed)
      if (await this.record(scope, rule, date, 'missed', now)) {
        newlyMissed.push(date);
        this.d.monitor.count(DUES_REMINDER_RUN_MISSED, { tenantId });
        this.d.monitor.alert(DUES_REMINDER_RUN_MISSED, { tenantId, propertyId: property.id, localDate: date });
      }

    const catchUp = yesterdayDue ? await this.runDate(tenantId, scope, rule, yesterday, yState, now) : undefined;
    let outcome: ReminderRunOutcome;
    if (!todayDue) outcome = { kind: 'skipped', reason: 'not_due', localDate: today };
    else outcome = await this.runDate(tenantId, scope, rule, today, tState, now);
    return {
      ...outcome,
      ...(catchUp ? { catchUp } : {}),
      ...(newlyMissed.length ? { missed: newlyMissed } : {}),
    };
  }

  private record(
    scope: Scope,
    rule: StoredNotificationRule,
    localDate: string,
    outcome: 'missed' | 'disabled' | 'module_disabled',
    now: Date,
  ): Promise<boolean> {
    return this.d.uow.run(scope, (tx) =>
      tx.reminderRuns.record({
        id: this.d.ids.next(),
        localDate,
        ruleId: rule.id,
        ruleVersion: rule.version,
        openedAt: now,
        outcome,
      }),
    );
  }

  /** One local date of one property: read the open invoices, open (or resume) its run, write the occurrences in chunks, finish. */
  private async runDate(
    tenantId: string,
    scope: Scope,
    rule: StoredNotificationRule,
    localDate: string,
    state: RunState,
    now: Date,
  ): Promise<ReminderRunOutcome> {
    const resume = state?.outcome === 'run' && !state.finished;
    if (resume && now.getTime() - state.openedAt.getTime() < REMINDER_RUN_RESUME_AFTER_MINUTES * 60_000)
      return { kind: 'already_run', localDate };
    if (state && !resume && state.outcome !== 'disabled' && state.outcome !== 'module_disabled')
      return { kind: 'already_run', localDate };
    const pairs = reminderDueDates(localDate, rule.offsetsDays);
    const offsetOf = new Map(pairs.map((p) => [p.dueDate, p.offsetDays] as const));
    // CLAUDE.md section 5: the published query runs in Receivables' own transaction, never inside ours.
    const invoices = await this.d.dues.openInvoicesDueOn(
      scope.tenantId,
      scope.propertyId,
      pairs.map((p) => p.dueDate),
    );
    let runId: string;
    if (resume) runId = state.id;
    else {
      const opened = await this.d.uow.run(scope, (tx) =>
        tx.reminderRuns.open({
          id: this.d.ids.next(),
          localDate,
          ruleId: rule.id,
          ruleVersion: rule.version,
          openedAt: now,
        }),
      );
      if (!opened) return { kind: 'already_run', localDate };
      runId = opened;
    }
    const everyChannel = MvpChannels.every((c) => rule.channels.includes(c));
    const channels: readonly (ChannelKind | null)[] = everyChannel ? [null] : rule.channels;
    let skippedNoRecipient = 0;
    const work: { readonly invoice: OpenInvoiceForReminder; readonly offsetDays: number; readonly memberId: string }[] =
      [];
    for (const invoice of invoices) {
      const offsetDays = offsetOf.get(invoice.dueDate);
      if (offsetDays === undefined) continue;
      if (!invoice.billToMemberId) {
        skippedNoRecipient += 1;
        continue;
      }
      work.push({ invoice, offsetDays, memberId: invoice.billToMemberId });
    }
    const size = Math.max(1, this.d.chunkSize ?? REMINDER_RUN_CHUNK_SIZE);
    let occurrences = 0;
    let requests = 0;
    for (let i = 0; i < work.length; i += size) {
      const chunk = work.slice(i, i + size);
      const written = await this.d.uow.run(scope, async (tx) => {
        let o = 0;
        let r = 0;
        for (const { invoice, offsetDays, memberId } of chunk) {
          const sourceKey = reminderOccurrenceKey(invoice.invoiceId, offsetDays);
          const occurrenceId = this.d.ids.next();
          const inserted = await tx.reminderOccurrences.insert({
            id: occurrenceId,
            runId,
            invoiceId: invoice.invoiceId,
            offsetDays,
            dueDate: invoice.dueDate,
            memberId,
            sourceKey,
          });
          if (!inserted) continue; // BR-COM-02: this invoice's reminder at this offset exists already.
          o += 1;
          for (const channel of channels) {
            const payload: DuesReminderDuePayload = {
              requestKey: channel ? reminderRequestKey(sourceKey, channel) : sourceKey,
              invoiceId: invoice.invoiceId,
              dueDate: invoice.dueDate,
              offsetDays,
              memberId,
              unitId: invoice.unitId,
              channel,
            };
            await tx.outbox.append({
              type: CommunicationsEvents.DuesReminderDue,
              tenantId,
              propertyId: scope.propertyId,
              aggregateId: occurrenceId,
              payload,
            });
            r += 1;
          }
        }
        return { o, r };
      });
      occurrences += written.o;
      requests += written.r;
    }
    await this.d.uow.run(scope, (tx) => tx.reminderRuns.finish(runId));
    this.d.monitor.count('dues_reminder_run', { tenantId, occurrences: String(occurrences) });
    return { kind: 'run', localDate, occurrences, requests, skippedNoRecipient };
  }
}

// ---------------------------------------------------------------- the notification-rule endpoints -------------------------

/**
 * COM-03 / OQ-408 (owner ruling R43 m1): the schedule's own resource, granted to the tenant admin, the property manager and the
 * accountant (exactly the roles that held the borrowed invoice:update). Reads check read, writes check update.
 */
export const NOTIFICATION_RULE_READ: Permission = 'notification_rule:read';
export const NOTIFICATION_RULE_UPDATE: Permission = 'notification_rule:update';
/** The write permission (kept as the slice 6 name). */
export const NOTIFICATION_RULE_PERMISSION: Permission = NOTIFICATION_RULE_UPDATE;
const ENTITY = 'notification_rule';
const RESET_AUDIT_ACTION = 'communications.notification-rule.reset';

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
const forbidden = (permission: Permission): DomainError =>
  appError(AppErrorCodes.FORBIDDEN, 'You do not have permission for this action', [{ permission }]);
const overridden = (ruleId: string): DomainError =>
  appError(
    AppErrorCodes.NOTIFICATION_RULE_OVERRIDDEN,
    'The property has its own reminder schedule; read or change that rule instead',
    [{ ruleId }],
  );
const badCursor = (): DomainError =>
  appError(AppErrorCodes.VALIDATION_FAILED, 'The cursor is not valid for this list', [
    { field: 'cursor', code: 'invalid' },
  ]);

/** R42 / API-08: the rule list is ordered by kind; the cursor is the kind of the last rule answered (a known kind only). */
const RULE_KINDS: readonly string[] = [DUES_REMINDER_RULE_KIND];
const ruleCursor = {
  encode: (kind: string): string => kind,
  decode: (cursor: string): string | null => (RULE_KINDS.includes(cursor) ? cursor : null),
};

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
    ruleId: string | null,
    meta: RequestMeta,
    write: boolean,
  ): R<{
    tenantId: string;
    permission: Permission;
    target: { tenantId: string; propertyId: string; entityType: string; entityId: string | null };
  }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const permission = write ? NOTIFICATION_RULE_UPDATE : NOTIFICATION_RULE_READ;
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId: ruleId };
    const g = await guard(this.d.denials, actor, permission, target, meta);
    if (!g.ok) return g;
    if (!g.value.unrestricted) return err(forbidden(permission));
    const [facts] = await this.d.properties.facts(tid.value, [propertyId]);
    if (!facts || facts.id !== propertyId) return notFoundLogged(this.d.denials, actor, permission, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId)))
      return err(
        appError(AppErrorCodes.MODULE_DISABLED, 'The communications module is not enabled for this property', [
          { module: 'communications' },
        ]),
      );
    if (write && facts.status === 'archived')
      return err(appError(AppErrorCodes.PROPERTY_ARCHIVED, 'The property is archived'));
    return ok({ tenantId: tid.value, permission, target });
  }

  /**
   * R42 / OQ-400 (`GET .../notification-rules`): the effective rule of each kind for the property (its own, else the platform
   * default) and the platform default's id, ordered by kind and paged by `limit` and `cursor` (a cursor not from this list is 400).
   */
  async list(
    actor: Actor,
    propertyId: string,
    page: { readonly limit: number; readonly cursor?: string | undefined },
    meta: RequestMeta,
  ): R<{
    readonly items: NotificationRuleView[];
    readonly nextCursor: string | null;
    readonly defaultId: string | null;
  }> {
    const e = await this.enter(actor, propertyId, null, meta, false);
    if (!e.ok) return e;
    let after: string | null = null;
    if (page.cursor !== undefined) {
      after = ruleCursor.decode(page.cursor);
      if (after === null) return err(badCursor());
    }
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const rows = await tx.rules.listVisible(DUES_REMINDER_RULE_KIND);
      const defaultId = rows.find((r) => r.tenantId === null)?.id ?? null;
      const effective = [effectiveRule(rows)].filter((r): r is StoredNotificationRule => r !== null);
      const all = effective
        .sort((a, b) => a.kind.localeCompare(b.kind))
        .filter((r) => after === null || r.kind > after);
      const items = all.slice(0, Math.max(1, page.limit));
      const more = all.length > items.length;
      return ok({
        items: items.map(ruleView),
        nextCursor: more && items.length ? ruleCursor.encode(items.at(-1)!.kind) : null,
        defaultId,
      });
    });
  }

  async get(actor: Actor, propertyId: string, ruleId: string, meta: RequestMeta): R<NotificationRuleView> {
    const e = await this.enter(actor, propertyId, ruleId, meta, false);
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const row = await tx.rules.get(ruleId);
      if (!row) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
      return ok(ruleView(row));
    });
  }

  /**
   * R42 / OQ-400 (`POST .../notification-rules/{ruleId}/reset`): removes the property's own rule (soft delete, with its version),
   * audited; the platform default applies again and is answered. The default itself has nothing to reset (409 INVALID_STATE).
   * No outbox event: nothing outside Communications reacts to a rule change.
   */
  async reset(
    actor: Actor,
    propertyId: string,
    ruleId: string,
    input: { readonly version: number },
    meta: RequestMeta,
  ): R<NotificationRuleView> {
    const e = await this.enter(actor, propertyId, ruleId, meta, true);
    if (!e.ok) return e;
    const tenantId = e.value.tenantId;
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const row = await tx.rules.get(ruleId, { forUpdate: true });
        if (!row) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
        if (row.tenantId === null)
          return err(appError(AppErrorCodes.INVALID_STATE, 'The platform default has no override to reset'));
        if (row.version !== input.version) return err(versionConflict());
        if (!(await tx.rules.softDelete(row.id, input.version))) return err(versionConflict());
        const fallback = (await tx.rules.listVisible(row.kind)).find((r) => r.tenantId === null) ?? null;
        await tx.audit.record({
          entityType: ENTITY,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          action: RESET_AUDIT_ACTION,
          entityId: row.id,
          before: auditValue(row),
          after: { defaultId: fallback?.id ?? null },
        });
        if (!fallback) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
        return ok(ruleView(fallback));
      }),
    );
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
        if (!row) return notFoundLogged(this.d.denials, actor, e.value.permission, e.value.target, meta);
        if (row.version !== input.version) return err(versionConflict());
        const audit = { entityType: ENTITY, tenantId, propertyId, ...auditBy(actor, meta) };
        if (row.tenantId === null) {
          // R42 / OQ-400: the property has its own rule already: the default is no longer the one to change; name the override.
          const own = (await tx.rules.listVisible(row.kind)).find((r) => r.tenantId !== null);
          if (own) return err(overridden(own.id));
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
