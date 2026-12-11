import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { MvpChannels, isExternalChannel, type ChannelKind } from './channels';

/**
 * BR-COM-06 / OQ-336 (I7.md "Metering"): external sends accepted by the provider are counted per tenant, calendar month in
 * Asia/Kolkata and channel; in-app is not counted. India has no daylight saving, so the month is UTC shifted by 05:30.
 */
export const USAGE_TIME_ZONE = 'Asia/Kolkata';
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** `YYYY-MM` of the Asia/Kolkata calendar month holding `at`. */
export function usageMonth(at: Date): string {
  const local = new Date(at.getTime() + IST_OFFSET_MS);
  return `${String(local.getUTCFullYear()).padStart(4, '0')}-${String(local.getUTCMonth() + 1).padStart(2, '0')}`;
}

export const USAGE_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const isUsageMonth = (value: unknown): value is string =>
  typeof value === 'string' && USAGE_MONTH_RE.test(value);

/** OQ-336: in-app is internal and never counted. */
export const isCountedChannel = (channel: ChannelKind): boolean => isExternalChannel(channel);

/** OQ-336: at or above 100% of the plan's monthly volume; a plan without a limit (null) is never exhausted. */
export const isQuotaExhausted = (total: number, limit: number | null): boolean => limit !== null && total >= limit;

/**
 * BR-COM-06 / R17 (OQ-362): the month's volume is at or above 100% of the plan's limit (null: no limit, never). Whether the alert
 * is raised is decided by the stored once-per-tenant-and-month marker (its unique key), not by this arithmetic, so a send after
 * a mid-month downgrade that leaves the tenant above the new limit raises it too.
 */
export const reachedLimit = (total: number, limit: number | null): boolean => limit !== null && total >= limit;

/** Whole per cent, rounded down; null without a limit; a zero limit is 100%. */
export function usagePercent(total: number, limit: number | null): number | null {
  if (limit === null) return null;
  if (limit <= 0) return 100;
  return Math.floor((total * 100) / limit);
}

/**
 * COM-08: the channels a property enables. In-app and email by default; WhatsApp is switched on by staff (OQ-330 keeps it off
 * by default).
 */
export const DEFAULT_PROPERTY_CHANNELS: readonly ChannelKind[] = ['in_app', 'email'];

/**
 * COM-08: a property may enable only MVP channels its plan allows (422 CHANNEL_NOT_IN_PLAN), and in-app always stays enabled so
 * invoice and receipt notices keep a channel (COM-06; 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED). Answered in canonical order.
 */
export function validatePropertyChannels(
  requested: readonly string[],
  planChannels: readonly string[],
): Result<ChannelKind[], DomainError> {
  for (const c of requested)
    if (!(MvpChannels as readonly string[]).includes(c))
      return err(
        domainError('VALIDATION_FAILED', 'Validation failed', [
          { field: 'enabledChannels', message: `${c} is not a channel a property can enable` },
        ]),
      );
  const wanted = MvpChannels.filter((c) => requested.includes(c));
  if (!wanted.includes('in_app'))
    return err(
      domainError(
        'FINANCIAL_NOTICE_CHANNEL_REQUIRED',
        'In-app notifications stay enabled: invoice and receipt notices always need a channel',
        [{ channel: 'in_app' }],
      ),
    );
  // R14 m1 (OQ-359): in-app is never plan-gated; only the external channels are checked against the plan.
  const missing = wanted.find((c) => c !== 'in_app' && !planChannels.includes(c));
  if (missing)
    return err(domainError('CHANNEL_NOT_IN_PLAN', 'The plan does not include this channel', [{ channel: missing }]));
  return ok([...wanted]);
}
