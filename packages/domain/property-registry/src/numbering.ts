import { err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { floorLabel } from './structure';
import { invalid } from './issues';

/** Largest batch one preview or apply may create (PRP-12). */
export const MAX_BATCH = 5000;
export const MAX_CODE_LENGTH = 40;

export interface NumberingInput {
  /** e.g. `A-{floor:02}{nn}`. Tokens: {tower} {floor} {floor:NN} {nn} {n}. */
  readonly pattern: string;
  readonly tower: string;
  /** Floor sort indices (see structure.expandFloorRange). */
  readonly floors: readonly number[];
  readonly positionsPerFloor: number;
  readonly skipFloors: readonly number[];
  readonly skipPositions: readonly number[];
  /** Codes already used in the property; compared case-insensitively. */
  readonly existingCodes: readonly string[];
}

export interface NumberedCode {
  readonly floor: number;
  readonly floorLabel: string;
  readonly position: number;
  readonly code: string;
}

export interface Collision {
  readonly code: string;
  readonly floor: number;
  readonly position: number;
  readonly reason: 'existing' | 'duplicate_in_batch';
}

export interface NumberingPreview {
  readonly codes: readonly NumberedCode[];
  readonly collisions: readonly Collision[];
  readonly count: number;
}

const TOKEN_RE = /\{([^{}]*)\}/g;

function renderToken(token: string, floor: number, position: number, tower: string): string | null {
  if (token === 'tower') return tower;
  if (token === 'floor') return floorLabel(floor);
  if (token === 'nn') return String(position).padStart(2, '0');
  if (token === 'n') return String(position);
  const m = /^floor:(\d{1,2})$/.exec(token);
  if (m) {
    const width = Number(m[1]);
    const digits = String(Math.abs(floor)).padStart(width, '0');
    return floor < 0 ? `B${digits}` : digits;
  }
  return null;
}

/** Validate a pattern once, before any rendering. Returns an error describing the first problem. */
function checkPattern(pattern: string, tower: string): DomainError | null {
  if (pattern.trim() === '' || pattern.length > 60) return invalid('pattern', 'is required and at most 60 characters');
  const tokens = [...pattern.matchAll(TOKEN_RE)].map((m) => m[1] ?? '');
  for (const t of tokens) {
    if (t === 'tower' || t === 'floor' || t === 'nn' || t === 'n' || /^floor:\d{1,2}$/.test(t)) continue;
    return invalid('pattern', `unknown token {${t}}`);
  }
  if (pattern.replace(TOKEN_RE, '').includes('{') || pattern.replace(TOKEN_RE, '').includes('}'))
    return invalid('pattern', 'braces must enclose a token');
  if (!tokens.some((t) => t === 'nn' || t === 'n')) return invalid('pattern', 'must contain {nn} or {n}');
  if (tokens.includes('tower') && tower.trim() === '')
    return invalid('tower', 'is needed when the pattern uses {tower}');
  return null;
}

/**
 * PRP-12 / PRK-10: render every code of a batch and report collisions. Pure: nothing is written, and
 * the same input always gives the same preview. Batch order is floor (ascending), then position.
 */
export function previewNumbering(input: NumberingInput): Result<NumberingPreview, DomainError> {
  const patternError = checkPattern(input.pattern, input.tower);
  if (patternError) return err(patternError);
  if (!Number.isInteger(input.positionsPerFloor) || input.positionsPerFloor < 1 || input.positionsPerFloor > 999)
    return err(invalid('positionsPerFloor', 'must be a whole number from 1 to 999'));
  if (input.floors.length === 0) return err(invalid('floors', 'pick at least one floor'));

  const skipFloors = new Set(input.skipFloors);
  const skipPositions = new Set(input.skipPositions);
  const floors = [...new Set(input.floors)].filter((f) => !skipFloors.has(f)).sort((a, b) => a - b);
  const positions = Array.from({ length: input.positionsPerFloor }, (_, i) => i + 1).filter(
    (p) => !skipPositions.has(p),
  );
  if (floors.length * positions.length > MAX_BATCH)
    return err(invalid('floors', `a batch may create at most ${MAX_BATCH} codes`));

  const codes: NumberedCode[] = [];
  for (const floor of floors) {
    for (const position of positions) {
      const code = input.pattern.replace(
        TOKEN_RE,
        (_, token: string) => renderToken(token, floor, position, input.tower) ?? '',
      );
      if (code.trim() === '' || code.length > MAX_CODE_LENGTH)
        return err(invalid('pattern', `codes must be 1 to ${MAX_CODE_LENGTH} characters`));
      codes.push({ floor, floorLabel: floorLabel(floor), position, code: code.trim() });
    }
  }

  const existing = new Set(input.existingCodes.map((c) => c.trim().toLowerCase()));
  const seen = new Set<string>();
  const collisions: Collision[] = [];
  for (const c of codes) {
    const key = c.code.toLowerCase();
    if (existing.has(key)) collisions.push({ code: c.code, floor: c.floor, position: c.position, reason: 'existing' });
    else if (seen.has(key))
      collisions.push({ code: c.code, floor: c.floor, position: c.position, reason: 'duplicate_in_batch' });
    seen.add(key);
  }
  return ok({ codes, collisions, count: codes.length });
}
