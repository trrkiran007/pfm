import type {
  AnnouncementAttachmentPurge,
  AnnouncementScheduler,
  CallbackPurge,
  DispatchService,
  DuesReminderScheduler,
  PreferenceBackfill,
  UnmatchedCallbackCheck,
  UsageAlertCheck,
} from '@propsquare/application-communications';
import type { ScheduledJobDefinition, SystemJobDefinition, TenantIdJobDefinition } from '@propsquare/platform';

/** R15 (OQ-360): the scheduled job name of the one-shot preference backfill. */
export const PREFERENCE_BACKFILL_JOB = 'communications.preferences-backfill';

/**
 * R25 M4: the job id of the backfill a deferred intake asks for: one per tenant, so concurrent intakes enqueue it once while it is
 * retained. BullMQ refuses a custom id with a single colon, so `#` separates the tenant as in the scheduler's jobIdOf.
 */
export function backfillJobIdOf(tenantId: string): string {
  return `${PREFERENCE_BACKFILL_JOB}#${tenantId}`;
}

/** Once a day: the first slot after a deploy runs it; once a tenant is marked done, a later slot reads nothing for it. */
const BACKFILL_EVERY_MS = 24 * 3_600_000;

/** I7 slice 3 (BR-COM-04, ADR-0018): the delivery sweep: retries that are due and queued messages whose event was lost. */
export const DELIVERY_SWEEP_JOB = 'communications.delivery-sweep';
/** R20 (OQ-365): the daily, idempotent usage check of the current and the previous month. */
export const USAGE_CHECK_JOB = 'communications.usage-check';
const USAGE_CHECK_EVERY_MS = 24 * 3_600_000;
/** I7 slice 4 (ADR-0018): the platform check of provider callbacks still unmatched after the stored grace period. */
export const WEBHOOK_UNMATCHED_CHECK_JOB = 'communications.webhook-unmatched-check';
const WEBHOOK_UNMATCHED_CHECK_EVERY_MS = 5 * 60_000;
/** R30 / OQ-381: the daily purge of provider callbacks past their retention (unmatched 30 days after the alert, matched 90). */
export const CALLBACK_PURGE_JOB = 'communications.callback-purge';
const CALLBACK_PURGE_EVERY_MS = 24 * 3_600_000;
/** R32 m8: the daily purge of secret_message rows past their retention (90 days, ADR-0018 addendum D). */
export const SECRET_MESSAGE_PURGE_JOB = 'communications.secret-message-purge';
const SECRET_MESSAGE_PURGE_EVERY_MS = 24 * 3_600_000;
/** I7 slice 6 (COM-03): the dues reminder scheduler; each property runs once a day at its local send time (its run row). */
export const DUES_REMINDER_JOB = 'communications.dues-reminders';
const DUES_REMINDER_EVERY_MS = 5 * 60_000;
/** I7 slice 7 (COM-04): the scheduled announcements (due ones fired, catch-up included; stopped fan-outs resumed). */
export const ANNOUNCEMENT_JOB = 'communications.announcements';
const ANNOUNCEMENT_EVERY_MS = 5 * 60_000;
/** I7 slice 7 fix (R50 M1, OQ-422): the purge of announcement uploads never confirmed within 24 hours (hourly). */
export const ANNOUNCEMENT_UPLOAD_PURGE_JOB = 'communications.announcement-upload-purge';
const ANNOUNCEMENT_UPLOAD_PURGE_EVERY_MS = 3_600_000;

export interface CommunicationsJobsConfig {
  readonly backfill: Pick<PreferenceBackfill, 'run'>;
  /** I7 slice 3: the delivery jobs (omitted by compositions without dispatch). */
  readonly delivery?: {
    readonly sweepEveryMs: number;
    readonly sweep: Pick<DispatchService, 'sweep'>;
    readonly usage: Pick<UsageAlertCheck, 'run'>;
  };
  /** I7 slice 4: the unmatched-callback check (omitted by compositions without webhooks). */
  readonly callbacks?: {
    readonly unmatched: Pick<UnmatchedCallbackCheck, 'run'>;
    /** R30 / OQ-381: the daily retention purge (omitted by compositions that keep callbacks). */
    readonly purge?: Pick<CallbackPurge, 'run'>;
  };
  /** R32 m8: the secret_message retention purge (a system job on ps_system; omitted by compositions without it). */
  readonly secretMessages?: { readonly purge: { run(): Promise<unknown> } };
  /** I7 slice 6 (COM-03): the dues reminder scheduler (omitted by compositions without reminders; appended last). */
  readonly reminders?: Pick<DuesReminderScheduler, 'runTenant'>;
  /** I7 slice 7 (COM-04): the announcement scheduler (omitted by compositions without it; appended last). */
  readonly announcements?: Pick<AnnouncementScheduler, 'runTenant'>;
  /** I7 slice 7 fix (R50 M1): the upload purge (omitted by compositions without an object store; appended last). */
  readonly announcementUploads?: Pick<AnnouncementAttachmentPurge, 'runTenant'> | undefined;
}

/**
 * R15 (OQ-360, owner ruling 2026-12-11): the preference backfill of members created before I7 slice 2, run before slice 3
 * dispatches. A tenant job with no scheduler transaction (I4 slice 6 M4): the parent enumerates the active tenants on ps_system
 * and fans out one child per tenant (the only cross-tenant step); the child pages that tenant's members through Residency's
 * published query and seeds each in its own transaction with the tenant's RLS context. Idempotent: per-member inbox rows under a
 * deterministic event id (the member id) and the tenant's completion marker. A failure throws, so the queue retries and
 * dead-letters the child (ADR-0006).
 */
export function communicationsScheduledJobs(cfg: CommunicationsJobsConfig): ScheduledJobDefinition[] {
  const backfill: TenantIdJobDefinition = {
    kind: 'tenant',
    transaction: 'none',
    name: PREFERENCE_BACKFILL_JOB,
    everyMs: BACKFILL_EVERY_MS,
    run: async ({ tenantId }) => {
      await cfg.backfill.run(tenantId);
    },
  };
  // I7 slice 4 (ADR-0018): a system job (no tenant): the unmatched callbacks have none, and it reads no message row (definer).
  const purge = cfg.callbacks?.purge;
  const callbackJobs: SystemJobDefinition[] = cfg.callbacks
    ? [
        ...(purge
          ? [
              {
                kind: 'system' as const,
                name: CALLBACK_PURGE_JOB,
                everyMs: CALLBACK_PURGE_EVERY_MS,
                run: async () => {
                  await purge.run();
                },
              },
            ]
          : []),
        {
          kind: 'system',
          name: WEBHOOK_UNMATCHED_CHECK_JOB,
          everyMs: WEBHOOK_UNMATCHED_CHECK_EVERY_MS,
          run: async () => {
            await cfg.callbacks?.unmatched.run();
          },
        },
      ]
    : [];
  const secretPurge = cfg.secretMessages?.purge;
  if (secretPurge)
    callbackJobs.push({
      kind: 'system',
      name: SECRET_MESSAGE_PURGE_JOB,
      everyMs: SECRET_MESSAGE_PURGE_EVERY_MS,
      run: async () => {
        await secretPurge.run();
      },
    });
  // I7 slice 6 (COM-03, ADR-0006): a tenant job without a scheduler transaction: the parent enumerates the active tenants on
  // ps_system and fans out; the child runs that tenant's properties, each under its own RLS scope. A failure throws (retried).
  const reminders = cfg.reminders;
  const reminderJobs: TenantIdJobDefinition[] = reminders
    ? [
        {
          kind: 'tenant',
          transaction: 'none',
          name: DUES_REMINDER_JOB,
          everyMs: DUES_REMINDER_EVERY_MS,
          run: async ({ tenantId }) => {
            await reminders.runTenant(tenantId);
          },
        },
      ]
    : [];
  // I7 slice 7 (COM-04, OQ-335, ADR-0006): a tenant job without a scheduler transaction, every 5 minutes: the child fires the due
  // announcements of that tenant's properties (catch-up included, the module gate applied) and resumes a stopped fan-out by
  // re-emitting its trigger, each property under its own RLS scope. A failure throws (retried).
  const announcements = cfg.announcements;
  const announcementJobs: TenantIdJobDefinition[] = announcements
    ? [
        {
          kind: 'tenant',
          transaction: 'none',
          name: ANNOUNCEMENT_JOB,
          everyMs: ANNOUNCEMENT_EVERY_MS,
          run: async ({ tenantId }) => {
            await announcements.runTenant(tenantId);
          },
        },
      ]
    : [];
  // I7 slice 7 fix (R50 M1, OQ-422): a tenant job without a scheduler transaction, hourly: the child expires that tenant's upload
  // requests older than 24 hours, property by property (its RLS scope), and removes their objects. A failure throws (retried).
  const uploads = cfg.announcementUploads;
  if (uploads)
    announcementJobs.push({
      kind: 'tenant',
      transaction: 'none',
      name: ANNOUNCEMENT_UPLOAD_PURGE_JOB,
      everyMs: ANNOUNCEMENT_UPLOAD_PURGE_EVERY_MS,
      run: async ({ tenantId }) => {
        await uploads.runTenant(tenantId);
      },
    });
  if (!cfg.delivery) return [backfill, ...callbackJobs, ...reminderJobs, ...announcementJobs];
  const delivery = cfg.delivery;
  // Tenant jobs without a scheduler transaction: each send attempt opens its own transactions, and none is open at the provider.
  const sweep: TenantIdJobDefinition = {
    kind: 'tenant',
    transaction: 'none',
    name: DELIVERY_SWEEP_JOB,
    everyMs: delivery.sweepEveryMs,
    run: async ({ tenantId }) => {
      await delivery.sweep.sweep(tenantId);
    },
  };
  const usage: TenantIdJobDefinition = {
    kind: 'tenant',
    transaction: 'none',
    name: USAGE_CHECK_JOB,
    everyMs: USAGE_CHECK_EVERY_MS,
    run: async ({ tenantId }) => {
      await delivery.usage.run(tenantId);
    },
  };
  return [backfill, sweep, usage, ...callbackJobs, ...reminderJobs, ...announcementJobs];
}
