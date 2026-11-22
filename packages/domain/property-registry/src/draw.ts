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
  /** M1: spaces sharing a key form one tandem pair (at most two). Absent in snapshots made before migration 0016. */
  readonly tandemPairKey?: string | null;
  readonly locationNodeId: string;
  readonly servingTowerIds: readonly string[];
}

/** Attributes a flat can require of its spaces (BR-PRK-04). */
export type RequiredAttribute = 'accessible' | 'ev';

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
  /** M1: attribute needs that no free space could meet; such a flat receives no space and blocks confirmation. */
  readonly unmetAttributes: readonly RequiredAttribute[];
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
      const plan = planFlat(flat, pool, taken);
      if (plan.unmet.length > 0) {
        unmatched.push({
          unitId: flat.unitId,
          towerId,
          required: flat.required,
          allotted: 0,
          shortfall: flat.required,
          unmetAttributes: plan.unmet,
        });
        continue;
      }
      for (const s of plan.picks) {
        taken.add(s.unitId);
        allotments.push({ unitId: flat.unitId, spaceUnitId: s.unitId, towerId });
      }
      got += plan.picks.length;
      if (plan.picks.length < flat.required) {
        unmatched.push({
          unitId: flat.unitId,
          towerId,
          required: flat.required,
          allotted: plan.picks.length,
          shortfall: flat.required - plan.picks.length,
          unmetAttributes: [],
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

const hasPairKey = (s: DrawSpace) => typeof s.tandemPairKey === 'string' && s.tandemPairKey !== '';
const meets = (s: DrawSpace, a: RequiredAttribute) => (a === 'accessible' ? s.accessible : s.ev);

interface FlatPlan {
  readonly picks: DrawSpace[];
  readonly unmet: RequiredAttribute[];
}

/**
 * Spaces for one flat from the tower's shuffled pool (BR-PRK-04). Never more than `required`; a pair half is never
 * handed out singly; a flat whose attribute needs cannot be met gets no space (and names what is unmet).
 */
function planFlat(flat: DrawFlat, pool: readonly DrawSpace[], taken: ReadonlySet<string>): FlatPlan {
  const free = pool.filter((s) => !taken.has(s.unitId));
  const used = new Set<string>();
  const picks: DrawSpace[] = [];
  const take = (s: DrawSpace) => {
    picks.push(s);
    used.add(s.unitId);
  };
  const wanted: RequiredAttribute[] = [
    ...(flat.requiresAccessible ? (['accessible'] as const) : []),
    ...(flat.requiresEv ? (['ev'] as const) : []),
  ];
  const unmetNow = () => wanted.filter((a) => !picks.some((p) => meets(p, a)));
  const candidates = () => free.filter((s) => !used.has(s.unitId) && !hasPairKey(s));

  // One space that meets every outstanding need beats one that meets only some of them.
  while (unmetNow().length > 0 && picks.length < flat.required) {
    const need = unmetNow();
    const next =
      candidates().find((s) => need.every((a) => meets(s, a))) ??
      candidates().find((s) => need.some((a) => meets(s, a)));
    if (!next) break;
    take(next);
  }
  const unmet = unmetNow();
  if (unmet.length > 0) return { picks: [], unmet };

  // A two-space flat takes a whole tandem pair (both halves share a key) before single spaces.
  if (flat.required - picks.length >= 2) {
    const pair = findPair(free.filter((s) => !used.has(s.unitId)));
    if (pair) for (const s of pair) take(s);
  }
  // Keep specialised spaces for the flats that need them: plain spaces first.
  while (picks.length < flat.required) {
    const next = candidates().find((s) => !s.accessible && !s.ev) ?? candidates()[0];
    if (!next) break;
    take(next);
  }
  return { picks, unmet: [] };
}

/** Two spaces that share a pair key and are both free (a half whose partner is unavailable is not a pair). */
function findPair(free: readonly DrawSpace[]): [DrawSpace, DrawSpace] | null {
  const byKey = new Map<string, DrawSpace[]>();
  for (const s of free) {
    if (!hasPairKey(s)) continue;
    const key = s.tandemPairKey as string;
    byKey.set(key, [...(byKey.get(key) ?? []), s]);
  }
  for (const members of byKey.values()) if (members.length === 2) return [members[0]!, members[1]!];
  return null;
}
