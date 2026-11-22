import { domainError, err, isUuid, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { BookingErrorCodes, Issues } from './errors';

export type BookingMode = 'exclusive' | 'shared';
export type ApprovalMode = 'auto_confirm' | 'staff_approval';
export type AmenityStatus = 'active' | 'under_maintenance' | 'hidden';
export type OccupancyType = 'owner' | 'tenant_occupant' | 'family' | 'lessee';

export const BOOKING_MODES: readonly BookingMode[] = ['exclusive', 'shared'];
export const APPROVAL_MODES: readonly ApprovalMode[] = ['auto_confirm', 'staff_approval'];
export const AMENITY_STATUSES: readonly AmenityStatus[] = ['active', 'under_maintenance', 'hidden'];
export const OCCUPANCY_TYPES: readonly OccupancyType[] = ['owner', 'tenant_occupant', 'family', 'lessee'];

/** AMN-05: who may book. Membership plans are a reserved list until subscriptions exist (OQ-37). */
export interface Eligibility {
  readonly occupancyTypes: readonly OccupancyType[];
  readonly memberOnly: boolean;
  readonly blockDefaulters: boolean;
  readonly defaulterDays: number;
  readonly reservedPlanCodes: readonly string[];
}

/** AMN-06: booking limits. Null caps mean "no cap". */
export interface BookingLimits {
  readonly advanceWindowDays: number;
  readonly minNoticeMinutes: number;
  readonly maxActivePerUnit: number | null;
  readonly maxActivePerMember: number | null;
  readonly maxHoursPerWeek: number | null;
}

export interface Amenity {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly name: string;
  readonly category: string;
  readonly description: string | null;
  readonly locationText: string | null;
  readonly capacity: number;
  readonly rulesText: string | null;
  readonly status: AmenityStatus;
  readonly mode: BookingMode;
  readonly approvalMode: ApprovalMode;
  readonly slotMinutes: number;
  readonly bufferMinutes: number;
  readonly structureNodeId: string | null;
  readonly photos: readonly string[];
  readonly eligibility: Eligibility;
  readonly limits: BookingLimits;
  readonly version: number;
}

export interface AmenityIds {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
}

export interface CreateAmenityInput {
  readonly name: string;
  readonly category: string;
  readonly description?: string | null | undefined;
  readonly locationText?: string | null | undefined;
  readonly capacity?: number | undefined;
  readonly rulesText?: string | null | undefined;
  readonly status?: AmenityStatus | undefined;
  readonly mode: BookingMode;
  readonly approvalMode?: ApprovalMode | undefined;
  readonly slotMinutes?: number | undefined;
  readonly bufferMinutes?: number | undefined;
  readonly structureNodeId?: string | null | undefined;
  readonly photos?: readonly string[] | undefined;
  readonly eligibility?: Partial<Eligibility> | undefined;
  readonly limits?: Partial<BookingLimits> | undefined;
}

export type AmenityPatch = Partial<Omit<CreateAmenityInput, 'mode'>> & { readonly mode?: BookingMode | undefined };

export const DEFAULT_ELIGIBILITY: Eligibility = {
  occupancyTypes: OCCUPANCY_TYPES,
  memberOnly: false,
  blockDefaulters: false,
  defaulterDays: 60,
  reservedPlanCodes: [],
};

export const DEFAULT_LIMITS: BookingLimits = {
  advanceWindowDays: 30,
  minNoticeMinutes: 60,
  maxActivePerUnit: null,
  maxActivePerMember: null,
  maxHoursPerWeek: null,
};

const MAX_PHOTOS = 10;
const isSlotMinutes = (v: number) => Number.isInteger(v) && v >= 15 && v <= 1440 && v % 5 === 0;
const isBufferMinutes = (v: number) => Number.isInteger(v) && v >= 0 && v <= 240 && v % 5 === 0;
const isIntIn = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** The fields every amenity carries once defaults are applied. */
interface Resolved {
  name: string;
  category: string;
  description: string | null;
  locationText: string | null;
  capacity: number;
  rulesText: string | null;
  status: AmenityStatus;
  mode: BookingMode;
  approvalMode: ApprovalMode;
  slotMinutes: number;
  bufferMinutes: number;
  structureNodeId: string | null;
  photos: string[];
  eligibility: Eligibility;
  limits: BookingLimits;
}

/** Validates every field of an amenity (AMN-01..07). Shared by create and update. */
function resolve(input: CreateAmenityInput, base: Partial<Resolved>): Result<Resolved, DomainError> {
  const issues = new Issues();
  const name = (input.name ?? '').trim();
  if (name.length < 1 || name.length > 120) issues.add('name', 'must be 1 to 120 characters');
  const category = (input.category ?? '').trim();
  if (category.length < 1 || category.length > 60) issues.add('category', 'must be 1 to 60 characters');
  const description = input.description === undefined ? (base.description ?? null) : input.description;
  if (description !== null && description.length > 2000) issues.add('description', 'must be at most 2000 characters');
  const locationText = input.locationText === undefined ? (base.locationText ?? null) : input.locationText;
  if (locationText !== null && locationText.length > 200) issues.add('locationText', 'must be at most 200 characters');
  const rulesText = input.rulesText === undefined ? (base.rulesText ?? null) : input.rulesText;
  if (rulesText !== null && rulesText.length > 4000) issues.add('rulesText', 'must be at most 4000 characters');

  const status = input.status ?? base.status ?? 'active';
  if (!AMENITY_STATUSES.includes(status)) issues.add('status', 'must be active, under_maintenance or hidden');
  const mode = input.mode;
  if (!BOOKING_MODES.includes(mode)) issues.add('mode', 'must be exclusive or shared');
  const approvalMode = input.approvalMode ?? base.approvalMode ?? 'auto_confirm';
  if (!APPROVAL_MODES.includes(approvalMode)) issues.add('approvalMode', 'must be auto_confirm or staff_approval');
  const slotMinutes = input.slotMinutes ?? base.slotMinutes ?? 60;
  if (!isSlotMinutes(slotMinutes)) issues.add('slotMinutes', 'must be 15 to 1440 minutes in steps of 5');
  const bufferMinutes = input.bufferMinutes ?? base.bufferMinutes ?? 0;
  if (!isBufferMinutes(bufferMinutes)) issues.add('bufferMinutes', 'must be 0 to 240 minutes in steps of 5');

  let capacity: number;
  if (mode === 'exclusive') {
    capacity = 1;
    if (input.capacity !== undefined && input.capacity !== 1)
      issues.add('capacity', 'an exclusive amenity holds one booking per slot');
  } else {
    capacity = input.capacity ?? base.capacity ?? 0;
    if (!isIntIn(capacity, 1, 500)) issues.add('capacity', 'a shared amenity needs a capacity of 1 to 500');
  }

  const structureNodeId = input.structureNodeId === undefined ? (base.structureNodeId ?? null) : input.structureNodeId;
  if (structureNodeId !== null && !isUuid(structureNodeId)) issues.add('structureNodeId', 'must be a UUID or null');

  const photos = [...(input.photos ?? base.photos ?? [])];
  if (photos.length > MAX_PHOTOS || photos.some((p) => !isUuid(p)))
    issues.add('photos', `at most ${MAX_PHOTOS} photos, each a storage id`);

  const e: Eligibility = { ...DEFAULT_ELIGIBILITY, ...(base.eligibility ?? {}), ...(input.eligibility ?? {}) };
  const eligibility = validateEligibility(e, issues);
  const l: BookingLimits = { ...DEFAULT_LIMITS, ...(base.limits ?? {}), ...(input.limits ?? {}) };
  const limits = validateLimits(l, issues);

  if (issues.failed) return issues.result({} as Resolved);
  return ok({
    name,
    category,
    description,
    locationText,
    capacity,
    rulesText,
    status,
    mode,
    approvalMode,
    slotMinutes,
    bufferMinutes,
    structureNodeId,
    photos,
    eligibility,
    limits,
  });
}

function validateEligibility(e: Eligibility, issues: Issues): Eligibility {
  const types = [...e.occupancyTypes];
  if (types.length < 1 || new Set(types).size !== types.length || types.some((t) => !OCCUPANCY_TYPES.includes(t)))
    issues.add('eligibility.occupancyTypes', 'needs one or more of owner, tenant_occupant, family, lessee');
  if (typeof e.memberOnly !== 'boolean') issues.add('eligibility.memberOnly', 'must be true or false');
  if (typeof e.blockDefaulters !== 'boolean') issues.add('eligibility.blockDefaulters', 'must be true or false');
  if (!isIntIn(e.defaulterDays, 1, 365)) issues.add('eligibility.defaulterDays', 'must be 1 to 365 days');
  const plans = [...e.reservedPlanCodes];
  if (plans.length > 10 || plans.some((p) => p.trim().length < 1 || p.length > 40))
    issues.add('eligibility.reservedPlanCodes', 'at most 10 codes of 1 to 40 characters');
  return { ...e, occupancyTypes: types, reservedPlanCodes: plans };
}

function validateLimits(l: BookingLimits, issues: Issues): BookingLimits {
  if (!isIntIn(l.advanceWindowDays, 1, 365)) issues.add('limits.advanceWindowDays', 'must be 1 to 365 days');
  if (!isIntIn(l.minNoticeMinutes, 0, 10080)) issues.add('limits.minNoticeMinutes', 'must be 0 to 10080 minutes');
  const cap = (v: number | null, max: number, field: string) => {
    if (v !== null && !isIntIn(v, 1, max)) issues.add(field, `must be empty or 1 to ${max}`);
  };
  cap(l.maxActivePerUnit, 100, 'limits.maxActivePerUnit');
  cap(l.maxActivePerMember, 100, 'limits.maxActivePerMember');
  cap(l.maxHoursPerWeek, 168, 'limits.maxHoursPerWeek');
  return { ...l };
}

const toAmenity = (ids: AmenityIds, r: Resolved, version: number): Amenity => ({
  id: ids.id,
  tenantId: ids.tenantId,
  propertyId: ids.propertyId,
  ...r,
  version,
});

/** AMN-01..07: a new amenity, active unless stated otherwise, at version 1. */
export function createAmenity(input: CreateAmenityInput, ids: AmenityIds): Result<Amenity, DomainError> {
  const r = resolve(input, {});
  if (!r.ok) return r;
  return ok(toAmenity(ids, r.value, 1));
}

/**
 * Applies a patch to an amenity. AMN-02: the booking mode cannot change while future active bookings
 * exist (409 INVALID_STATE). Switching to exclusive without a capacity sets capacity to 1.
 */
export function updateAmenity(
  current: Amenity,
  patch: AmenityPatch,
  futureActiveBookings: number,
): Result<Amenity, DomainError> {
  if (patch.mode !== undefined && patch.mode !== current.mode && futureActiveBookings > 0) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'The booking mode cannot change while future bookings are active', [
        { futureActiveBookings },
      ]),
    );
  }
  const mode = patch.mode ?? current.mode;
  const capacity = patch.capacity !== undefined ? patch.capacity : mode === 'exclusive' ? undefined : current.capacity;
  const input: CreateAmenityInput = {
    ...patch,
    name: patch.name ?? current.name,
    category: patch.category ?? current.category,
    mode,
    capacity,
    description: patch.description,
    locationText: patch.locationText,
    rulesText: patch.rulesText,
  };
  const base: Partial<Resolved> = {
    description: current.description,
    locationText: current.locationText,
    rulesText: current.rulesText,
    status: current.status,
    approvalMode: current.approvalMode,
    slotMinutes: current.slotMinutes,
    bufferMinutes: current.bufferMinutes,
    capacity: current.capacity,
    structureNodeId: current.structureNodeId,
    photos: [...current.photos],
    eligibility: current.eligibility,
    limits: current.limits,
  };
  const r = resolve(input, base);
  if (!r.ok) return r;
  return ok(
    toAmenity(
      { id: current.id, tenantId: current.tenantId, propertyId: current.propertyId },
      r.value,
      current.version + 1,
    ),
  );
}
