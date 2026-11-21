import { Issues } from './validation';

/**
 * Terminology dictionary keys (section 5). Code and APIs always use the canonical names; labels are
 * a per-property dictionary for the UI and notification templates (ORG-05).
 */
export const TerminologyKeys = [
  'unit',
  'units',
  'member',
  'members',
  'resident',
  'amenity',
  'amenities',
  'maintenance',
  'booking',
  'structure.phase',
  'structure.block',
  'structure.tower',
  'structure.floor',
  'structure.zone',
] as const;
export type TerminologyKey = (typeof TerminologyKeys)[number];
export type Terminology = Readonly<Partial<Record<TerminologyKey, string>>>;

export const isTerminologyKey = (v: unknown): v is TerminologyKey =>
  typeof v === 'string' && (TerminologyKeys as readonly string[]).includes(v);

const MAX_LABEL = 40;

/** Validate a terminology patch: known keys, 1–40 character labels, or null to reset to the template default. */
export function validateTerminologyPatch(patch: Readonly<Record<string, unknown>>) {
  const issues = new Issues();
  for (const [k, v] of Object.entries(patch)) {
    if (!isTerminologyKey(k)) issues.add(`terminology.${k}`, 'is not a known term');
    else if (v !== null && (typeof v !== 'string' || v.trim().length === 0 || v.trim().length > MAX_LABEL)) {
      issues.add(`terminology.${k}`, `must be 1–${MAX_LABEL} characters or null`);
    }
  }
  return issues.result(patch as Readonly<Record<TerminologyKey, string | null>>);
}

/** Apply a validated patch: null removes the override. */
export function applyTerminologyPatch(
  current: Terminology,
  patch: Readonly<Partial<Record<TerminologyKey, string | null>>>,
): Terminology {
  const next: Partial<Record<TerminologyKey, string>> = { ...current };
  for (const [k, v] of Object.entries(patch) as Array<[TerminologyKey, string | null]>) {
    if (v === null) delete next[k];
    else next[k] = v.trim();
  }
  return next;
}
