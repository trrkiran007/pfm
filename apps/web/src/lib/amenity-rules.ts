/**
 * AMN-05 eligibility and AMN-06 booking limits, as the amenity form edits them. The screen only shapes the request:
 * the server validates every rule again (CLAUDE.md section 1, API first). Membership plans are reserved (OQ-37) and
 * are not on this form.
 */
export const OCCUPANCY_TYPES = ['owner', 'tenant_occupant', 'family', 'lessee'] as const;
export type OccupancyType = (typeof OCCUPANCY_TYPES)[number];

export interface RulesForm {
  occupancyTypes: OccupancyType[];
  memberOnly: boolean;
  blockDefaulters: boolean;
  defaulterDays: string;
  advanceWindowDays: string;
  minNoticeMinutes: string;
  maxActivePerUnit: string;
  maxActivePerMember: string;
  maxHoursPerWeek: string;
}

export interface StoredRules {
  /** `reservedPlanCodes` is stored and returned, never edited here (OQ-37). */
  eligibility: {
    occupancyTypes: OccupancyType[];
    memberOnly: boolean;
    blockDefaulters: boolean;
    defaulterDays: number;
    reservedPlanCodes: string[];
  };
  limits: {
    advanceWindowDays: number;
    minNoticeMinutes: number;
    maxActivePerUnit: number | null;
    maxActivePerMember: number | null;
    maxHoursPerWeek: number | null;
  };
}

export type RulesBody =
  | {
      ok: true;
      value: {
        eligibility: {
          occupancyTypes: OccupancyType[];
          memberOnly: boolean;
          blockDefaulters: boolean;
          defaulterDays: number;
        };
        limits: {
          advanceWindowDays: number;
          minNoticeMinutes: number;
          maxActivePerUnit: number | null;
          maxActivePerMember: number | null;
          maxHoursPerWeek: number | null;
        };
      };
    }
  | { ok: false; field: keyof RulesForm };

/** A whole number from `min` to `max`, or undefined. Text, decimals and out-of-range values are refused. */
function whole(text: string, min: number, max: number): number | undefined {
  if (!/^\d+$/.test(text.trim())) return undefined;
  const n = Number(text.trim());
  return n >= min && n <= max ? n : undefined;
}

/** A cap: blank means no cap (null); otherwise a whole number from `min` to `max`. */
function cap(text: string, min: number, max: number): number | null | undefined {
  return text.trim() === '' ? null : whole(text, min, max);
}

/** The form as the amenity PATCH body, or the first field that is not valid. */
export function toRulesBody(form: RulesForm): RulesBody {
  if (form.occupancyTypes.length === 0) return { ok: false, field: 'occupancyTypes' };
  const defaulterDays = whole(form.defaulterDays, 1, 365);
  if (defaulterDays === undefined) return { ok: false, field: 'defaulterDays' };
  const advanceWindowDays = whole(form.advanceWindowDays, 1, 365);
  if (advanceWindowDays === undefined) return { ok: false, field: 'advanceWindowDays' };
  const minNoticeMinutes = whole(form.minNoticeMinutes, 0, 10080);
  if (minNoticeMinutes === undefined) return { ok: false, field: 'minNoticeMinutes' };
  const maxActivePerUnit = cap(form.maxActivePerUnit, 1, 100);
  if (maxActivePerUnit === undefined) return { ok: false, field: 'maxActivePerUnit' };
  const maxActivePerMember = cap(form.maxActivePerMember, 1, 100);
  if (maxActivePerMember === undefined) return { ok: false, field: 'maxActivePerMember' };
  const maxHoursPerWeek = cap(form.maxHoursPerWeek, 1, 168);
  if (maxHoursPerWeek === undefined) return { ok: false, field: 'maxHoursPerWeek' };
  return {
    ok: true,
    value: {
      eligibility: {
        occupancyTypes: [...form.occupancyTypes],
        memberOnly: form.memberOnly,
        blockDefaulters: form.blockDefaulters,
        defaulterDays,
      },
      limits: { advanceWindowDays, minNoticeMinutes, maxActivePerUnit, maxActivePerMember, maxHoursPerWeek },
    },
  };
}

/** The form fields that show what the amenity stores. */
export function fromAmenityRules(eligibility: StoredRules['eligibility'], limits: StoredRules['limits']): RulesForm {
  const text = (n: number | null) => (n === null ? '' : String(n));
  return {
    occupancyTypes: [...eligibility.occupancyTypes],
    memberOnly: eligibility.memberOnly,
    blockDefaulters: eligibility.blockDefaulters,
    defaulterDays: String(eligibility.defaulterDays),
    advanceWindowDays: String(limits.advanceWindowDays),
    minNoticeMinutes: String(limits.minNoticeMinutes),
    maxActivePerUnit: text(limits.maxActivePerUnit),
    maxActivePerMember: text(limits.maxActivePerMember),
    maxHoursPerWeek: text(limits.maxHoursPerWeek),
  };
}
