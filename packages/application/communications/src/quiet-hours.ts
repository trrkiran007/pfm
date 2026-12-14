import type { QuietHoursInput, QuietHoursSetting } from '@propsquare/domain-communications';
import { isValidTimeZone } from '@propsquare/shared-kernel';
import type { CommunicationsMonitor, QuietHoursBypassReader, QuietHoursFlagQuery } from './settings-ports';

/**
 * I7 slice 8 (COM-09, BR-COM-05, OQ-325; ADR-0018 Addendum G): how intake, the announcement fan-out and dispatch build the
 * quiet-hours input of the policy. Nothing is held unless the flag `com.quiet_hours` is on for the tenant (Tenancy's published
 * query, read before a transaction opens), the property's stored quiet hours are enabled, its timezone is valid and the stored
 * bypass list can be read. With the flag off the input is null: behaviour is exactly as before the slice (Q-12).
 */

/** The P1 flag key (Tenancy's FeatureFlagKeys). */
export const QUIET_HOURS_FLAG = 'com.quiet_hours';
/** OQ-453: counted (tenant and stage only) when a property's timezone is not valid: nothing is held, nothing is lost. */
export const QUIET_HOURS_TIMEZONE_INVALID = 'quiet_hours_timezone_invalid';
/** NFR-13: a queued message dispatch held for quiet hours (the send-time re-check). */
export const QUIET_HOURS_HELD_METRIC = 'quiet_hours_held';
/** NFR-13: held messages the sweep released because the flag or the property's quiet hours are off. */
export const QUIET_HOURS_RELEASED_METRIC = 'quiet_hours_released';

/** The flag for the tenant; false when no flag port is bound (a composition without quiet hours). */
export async function quietHoursOn(flag: QuietHoursFlagQuery | undefined, tenantId: string): Promise<boolean> {
  return flag ? flag.isOn(tenantId) : false;
}

/**
 * The policy's quiet-hours input inside the caller's transaction, or null (nothing held): the flag off, no enabled setting, no
 * bypass reader bound, or an invalid property timezone (counted under `stage`).
 */
export async function quietHoursInputOf(input: {
  readonly on: boolean;
  readonly setting: QuietHoursSetting | null | undefined;
  readonly timeZone: string | null | undefined;
  readonly bypass: QuietHoursBypassReader | undefined;
  readonly monitor: CommunicationsMonitor;
  readonly tenantId: string;
  readonly stage: 'intake' | 'fan_out' | 'dispatch';
}): Promise<QuietHoursInput | null> {
  if (!input.on || !input.setting?.enabled || !input.bypass) return null;
  if (!input.timeZone || !isValidTimeZone(input.timeZone)) {
    input.monitor.count(QUIET_HOURS_TIMEZONE_INVALID, { tenantId: input.tenantId, stage: input.stage });
    return null;
  }
  return {
    bypass: await input.bypass.get(),
    window: { start: input.setting.start, end: input.setting.end, timeZone: input.timeZone },
  };
}

/** COM-09: two settings are the same window (a change releases the property's held messages; OQ-452). */
export const sameQuietHours = (a: QuietHoursSetting, b: QuietHoursSetting): boolean =>
  a.enabled === b.enabled && a.start === b.start && a.end === b.end;
