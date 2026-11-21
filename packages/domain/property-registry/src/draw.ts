import { mulberry32, shuffle } from './random';
import type { SpaceStatus } from './parking';

/** Algorithm version stored with every draw; a change means a new version, never an edit. */
export const DRAW_ALGORITHM_VERSION = 'draw-v1';

/** A flat in the snapshot: how many spaces it is entitled to and which tower it belongs to. */
export interface DrawFlat {
  readonly unitId: string;
  readonly code: string;
  /** The chosen tower (a structure node) that is an ancestor of the flat. */
  readonly towerId: string;
  readonly required: number;
  readonly requiresAccessible: boolean;
  readonly requiresEv: boolean;
}

export interface DrawSpace {
  readonly unitId: string;
  readonly code: string;
  readonly status: SpaceStatus;
  readonly accessible: boolean;
  readonly ev: boolean;
  readonly tandem: boolean;
  readonly locationNodeId: string;
  readonly servingTowerIds: readonly string[];
}

/** Eligible flats and spaces at the moment the draw was previewed (stored with the run). */
export interface DrawSnapshot {
  readonly towerIds: readonly string[];
  readonly flats: readonly DrawFlat[];
  readonly spaces: readonly DrawSpace[];
}

/** Rule set of a draw: which towers to draw and which flats staff excluded (BR-PRK-05). */
export interface DrawRules {
  readonly towerIds: readonly string[];
  readonly excludedUnitIds: readonly string[];
}

export interface DrawAllotment {
  readonly unitId: string;
  readonly spaceUnitId: string;
  readonly towerId: string;
}

export interface TowerOutcome {
  readonly towerId: string;
  readonly requiredSpaces: number;
  readonly allottedSpaces: number;
  readonly eligibleSpaces: number;
  readonly shortfall: number;
  readonly canConfirm: boolean;
}

export interface UnmatchedFlat {
  readonly unitId: string;
  readonly towerId: string;
  readonly required: number;
  readonly allotted: number;
  readonly shortfall: number;
}

export interface DrawResult {
  readonly algorithm: typeof DRAW_ALGORITHM_VERSION;
  readonly seed: number;
  readonly allotments: readonly DrawAllotment[];
  readonly towers: readonly TowerOutcome[];
  readonly unmatchedFlats: readonly UnmatchedFlat[];
  /** Assignable spaces of the drawn towers that no flat received. */
  readonly leftoverSpaces: readonly string[];
  /** BR-PRK-05: confirmation is blocked while any drawn tower is short of spaces. */
  readonly canConfirm: boolean;
}

const byId = <T extends { unitId: string }>(a: T, b: T) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0);

/**
 * PRK-07 / BR-PRK-02..06: the system draw as a pure function of (snapshot, rules, seed).
 *
 * - Only assignable spaces are drawn; locked and allotted spaces are never touched (BR-PRK-02).
 * - A flat only receives spaces whose serving towers include its tower (BR-PRK-03).
 * - Within a tower, flats are served in groups: accessible-needing, EV-needing, two-space (tandem
 *   pairs first), then all others. Inside each group the order is random from the seed (BR-PRK-04).
 * - Shortfalls are reported per tower; a tower short of spaces blocks confirmation (BR-PRK-05).
 * - Same snapshot, rules and seed give the same result; inputs are sorted first so their order does
 *   not matter (BR-PRK-06). The snapshot is never mutated.
 */
export function runDraw(snapshot: DrawSnapshot, rules: DrawRules, seed: number): DrawResult {
  const rng = mulberry32(seed);
  const excluded = new Set(rules.excludedUnitIds);
  const towers = [...new Set(rules.towerIds)].sort();
  const flats = snapshot.flats
    .filter((f) => !excluded.has(f.unitId) && f.required > 0 && towers.includes(f.towerId))
    .sort(byId);
  const assignable = snapshot.spaces.filter((s) => s.status === 'assignable').sort(byId);
  const taken = new Set<string>();
  const allotments: DrawAllotment[] = [];
  const unmatched: UnmatchedFlat[] = [];
  const outcomes: TowerOutcome[] = [];
  const leftover: string[] = [];

  for (const towerId of towers) {
    const pool = shuffle(
      assignable.filter((s) => s.servingTowerIds.includes(towerId)),
      rng,
    );
    const towerFlats = flats.filter((f) => f.towerId === towerId);
    const ordered = orderFlats(towerFlats, rng);
    let required = 0;
    let got = 0;
    for (const flat of ordered) {
      required += flat.required;
      const picks = pickSpaces(flat, pool, taken);
      for (const s of picks) {
        taken.add(s.unitId);
        allotments.push({ unitId: flat.unitId, spaceUnitId: s.unitId, towerId });
      }
      got += picks.length;
      if (picks.length < flat.required) {
        unmatched.push({
          unitId: flat.unitId,
          towerId,
          required: flat.required,
          allotted: picks.length,
          shortfall: flat.required - picks.length,
        });
      }
    }
    const left = pool.filter((s) => !taken.has(s.unitId)).map((s) => s.unitId);
    leftover.push(...left);
    outcomes.push({
      towerId,
      requiredSpaces: required,
      allottedSpaces: got,
      eligibleSpaces: pool.length,
      shortfall: required - got,
      canConfirm: required === got,
    });
  }

  const canConfirm = allotments.length > 0 && outcomes.every((o) => o.canConfirm);
  return {
    algorithm: DRAW_ALGORITHM_VERSION,
    seed,
    allotments,
    towers: outcomes,
    unmatchedFlats: unmatched,
    leftoverSpaces: [...new Set(leftover)].sort(),
    canConfirm,
  };
}

/** BR-PRK-04: accessible-needing, EV-needing, two-space, then others; random order within each group. */
function orderFlats(flats: readonly DrawFlat[], rng: () => number): DrawFlat[] {
  const groupOf = (f: DrawFlat) => (f.requiresAccessible ? 0 : f.requiresEv ? 1 : f.required >= 2 ? 2 : 3);
  const out: DrawFlat[] = [];
  for (const g of [0, 1, 2, 3])
    out.push(
      ...shuffle(
        flats.filter((f) => groupOf(f) === g),
        rng,
      ),
    );
  return out;
}

/** Pick the spaces for one flat from the tower's shuffled pool, honouring its attribute needs. */
function pickSpaces(flat: DrawFlat, pool: readonly DrawSpace[], taken: ReadonlySet<string>): DrawSpace[] {
  const free = pool.filter((s) => !taken.has(s.unitId));
  const picks: DrawSpace[] = [];
  const take = (s: DrawSpace) => {
    picks.push(s);
    const i = free.indexOf(s);
    if (i >= 0) free.splice(i, 1);
  };
  if (flat.requiresAccessible) {
    const s = free.find((x) => x.accessible);
    if (s) take(s);
  }
  if (flat.requiresEv) {
    const s = free.find((x) => x.ev && !picks.includes(x));
    if (s) take(s);
  }
  const need = flat.required;
  if (need - picks.length >= 2) {
    const pair = tandemPair(free);
    if (pair) for (const s of pair) take(s);
  }
  while (picks.length < need) {
    // Keep specialised spaces for the flats that need them: plain spaces first.
    const idx = free.findIndex((x) => !x.accessible && !x.ev);
    const next = idx >= 0 ? free[idx] : free[0];
    if (!next) break;
    take(next);
  }
  return picks;
}

/** Two tandem spaces at the same location, in pool order. */
function tandemPair(free: readonly DrawSpace[]): [DrawSpace, DrawSpace] | null {
  const tandem = free.filter((s) => s.tandem);
  for (const a of tandem) {
    const b = tandem.find((x) => x !== a && x.locationNodeId === a.locationNodeId);
    if (b) return [a, b];
  }
  return null;
}
