/**
 * BKG-01: a booking takes one or more consecutive slots of one day. The list is the day's slots in time order, taken
 * or free as the server answered. Pure: the screen calls it on each click.
 */
export interface SelectableSlot {
  readonly startsAt: string;
  readonly free: boolean;
}

/**
 * Toggles one slot in a selection of consecutive slots:
 * - a free slot next to the run (or the first slot chosen) extends it; a free slot elsewhere starts a new run;
 * - a taken slot is never selected;
 * - a selected slot is released together with the slots after it, so the run stays consecutive.
 */
export function toggleConsecutive(
  slots: readonly SelectableSlot[],
  selected: readonly string[],
  startsAt: string,
): string[] {
  const index = slots.findIndex((s) => s.startsAt === startsAt);
  if (index < 0) return [...selected];
  const chosen = selected
    .map((x) => slots.findIndex((s) => s.startsAt === x))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b);
  const at = (i: number) => slots[i]!.startsAt;
  if (chosen.includes(index)) return chosen.filter((i) => i < index).map(at);
  const slot = slots[index]!;
  if (!slot.free) return [...selected];
  if (chosen.length === 0) return [slot.startsAt];
  const first = chosen[0]!;
  const last = chosen[chosen.length - 1]!;
  if (index === last + 1 || index === first - 1) return [...chosen.map(at), slot.startsAt].sort();
  return [slot.startsAt];
}
