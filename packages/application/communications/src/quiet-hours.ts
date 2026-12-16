import type { EventOutbox } from '@propsquare/application-kernel';
import type { QuietHoursInput, QuietHoursSetting } from '@propsquare/domain-communications';
import { isValidTimeZone } from '@propsquare/shared-kernel';
import { CommunicationsEvents } from './events';
import type { CommunicationsMonitor, MovedHold, QuietHoursBypassReader, QuietHoursFlagQuery } from './settings-ports';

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

/** R56 (CT O4, arch m5): the flag read failed; counted (tenant and stage only), treated as off for holding. */
export const QUIET_HOURS_FLAG_UNAVAILABLE = 'quiet_hours_flag_unavailable';
/** R56 (arch m1): the stored bypass list could not be read; counted (tenant and stage only), nothing is held. */
export const QUIET_HOURS_BYPASS_UNAVAILABLE = 'quiet_hours_bypass_unavailable';
/** R56 (CT O2): Tenancy gave no facts for the property (no timezone to read); counted under its own name, nothing is held. */
export const QUIET_HOURS_PROPERTY_MISSING = 'quiet_hours_property_missing';
/** R57: the inbox consumer that moves a property's holds when Tenancy reports the property changed (its timezone). */
export const QUIET_HOURS_ZONE_CONSUMER = 'communications.quiet-hours-zone';

/** Where a quiet-hours read was made (the attribute of the counters above). */
export type QuietHoursStage = 'intake' | 'fan_out' | 'dispatch' | 'sweep' | 'zone';

/**
 * The flag for the tenant; false when no flag port is bound (a composition without quiet hours). The settings API reads it as is
 * (a failure is a 500 there); the delivery path passes `safe`, so a failed read is counted and treated as off: nothing is held,
 * nothing waits and nothing is dropped (R56).
 */
export async function quietHoursOn(
  flag: QuietHoursFlagQuery | undefined,
  tenantId: string,
  safe?: { readonly monitor: CommunicationsMonitor; readonly stage: QuietHoursStage },
): Promise<boolean> {
  if (!flag) return false;
  if (!safe) return flag.isOn(tenantId);
  try {
    return await flag.isOn(tenantId);
  } catch {
    safe.monitor.count(QUIET_HOURS_FLAG_UNAVAILABLE, { tenantId, stage: safe.stage });
    return false;
  }
}

/**
 * The property's zone for quiet hours, or null (counted under `stage`): no facts for the property (`undefined` or null:
 * quiet_hours_property_missing, R56 O2) or a zone that is not valid (quiet_hours_timezone_invalid, OQ-453).
 */
export function quietZoneOf(
  timeZone: string | null | undefined,
  monitor: CommunicationsMonitor,
  tenantId: string,
  stage: QuietHoursStage,
): string | null {
  if (timeZone === undefined || timeZone === null) {
    monitor.count(QUIET_HOURS_PROPERTY_MISSING, { tenantId, stage });
    return null;
  }
  if (!isValidTimeZone(timeZone)) {
    monitor.count(QUIET_HOURS_TIMEZONE_INVALID, { tenantId, stage });
    return null;
  }
  return timeZone;
}

/**
 * The policy's quiet-hours input inside the caller's transaction, or null (nothing held): the flag off, no enabled setting, no
 * bypass reader bound, no property facts or an invalid zone (counted, see quietZoneOf), or a bypass read that failed (R56:
 * counted quiet_hours_bypass_unavailable; the Pg reader runs under a savepoint, so the caller's transaction stays usable).
 */
export async function quietHoursInputOf(input: {
  readonly on: boolean;
  readonly setting: QuietHoursSetting | null | undefined;
  readonly timeZone: string | null | undefined;
  readonly bypass: QuietHoursBypassReader | undefined;
  readonly monitor: CommunicationsMonitor;
  readonly tenantId: string;
  readonly stage: QuietHoursStage;
}): Promise<QuietHoursInput | null> {
  if (!input.on || !input.setting?.enabled || !input.bypass) return null;
  const zone = quietZoneOf(input.timeZone, input.monitor, input.tenantId, input.stage);
  if (zone === null) return null;
  let bypass: QuietHoursInput['bypass'];
  try {
    bypass = await input.bypass.get();
  } catch {
    input.monitor.count(QUIET_HOURS_BYPASS_UNAVAILABLE, { tenantId: input.tenantId, stage: input.stage });
    return null;
  }
  return { bypass, window: { start: input.setting.start, end: input.setting.end, timeZone: zone } };
}

/**
 * R54 (ADR-0018 Amendment G1): every queued message whose hold was set again, moved or released gets its own timed dispatch:
 * one `communications.message.rescheduled.v1` per message, written in the transaction that changed `not_before`. The relay
 * delays its job until `notBefore`; the minute sweep stays the safety net for a lost job.
 */
export async function scheduleMoved(outbox: EventOutbox, tenantId: string, moved: readonly MovedHold[]): Promise<void> {
  for (const m of moved)
    await outbox.append({
      type: CommunicationsEvents.MessageRescheduled,
      tenantId,
      propertyId: m.propertyId,
      aggregateId: m.id,
      payload: { messageId: m.id, channel: m.channel, notBefore: m.notBefore.toISOString() },
    });
}

/** COM-09: two settings are the same window (a change releases the property's held messages; OQ-452). */
export const sameQuietHours = (a: QuietHoursSetting, b: QuietHoursSetting): boolean =>
  a.enabled === b.enabled && a.start === b.start && a.end === b.end;
