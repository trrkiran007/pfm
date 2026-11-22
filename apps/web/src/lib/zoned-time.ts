/**
 * Local wall times of a property timezone (for example Asia/Kolkata) to UTC instants, using the zone's own offset
 * from Intl. Used only to build request bodies; availability and rules are computed by the server (API-04).
 */

/** `YYYY-MM-DDTHH:mm` read as if it were UTC, in milliseconds. */
const wallAsUtcMs = (local: string): number => Date.parse(`${local}:00Z`);

/** The zone's offset at an instant, in minutes east of UTC. */
function offsetAtMs(instantMs: number, timeZone: string): number {
  const second = Math.floor(instantMs / 1000) * 1000;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(second));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wallOfInstant = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((wallOfInstant - second) / 60000);
}

/** The offset of `timeZone` at the given local wall time, in minutes east of UTC. */
export function zoneOffsetMinutes(local: string, timeZone: string): number {
  return offsetAtMs(wallAsUtcMs(local), timeZone);
}

/** The UTC instant (ISO 8601) of a local wall time in `timeZone`. Two passes settle the offset across DST changes. */
export function localInZoneToInstant(local: string, timeZone: string): string {
  const wall = wallAsUtcMs(local);
  const first = wall - offsetAtMs(wall, timeZone) * 60000;
  const second = wall - offsetAtMs(first, timeZone) * 60000;
  return new Date(second).toISOString();
}
