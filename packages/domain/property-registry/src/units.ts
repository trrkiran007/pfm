import { err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { invalid, Issues } from './issues';
import { canHoldUnitKind, type StructureNode } from './structure';

export const UnitKinds = ['flat', 'parking', 'other'] as const;
export type UnitKind = (typeof UnitKinds)[number];

export const UnitStatuses = ['occupied', 'vacant', 'blocked'] as const;
export type UnitStatus = (typeof UnitStatuses)[number];

export const AreaUoms = ['sqft', 'sqm'] as const;
export type AreaUom = (typeof AreaUoms)[number];

/** PRP-02: up to ten custom attributes per unit. */
export const MAX_CUSTOM_ATTRIBUTES = 10;
export type CustomValue = string | number | boolean | null;
export type CustomAttributes = Readonly<Record<string, CustomValue>>;

export const MAX_UNIT_CODE = 40;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9 _/.-]*$/;
const CUSTOM_KEY_RE = /^[a-z][A-Za-z0-9_]{0,39}$/;

export interface UnitScope {
  readonly tenantId: string;
  readonly propertyId: string;
}

export interface UnitType {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly name: string;
  readonly kind: UnitKind;
  /** PRP-03: default fee plan reference, reserved for I4. */
  readonly defaultFeePlanId: string | null;
  readonly version: number;
}

export interface UnitTypeInput {
  readonly name: string;
  readonly kind: UnitKind;
  readonly defaultFeePlanId?: string | null;
}

export function createUnitType(id: string, scope: UnitScope, input: UnitTypeInput): Result<UnitType, DomainError> {
  const issues = new Issues();
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 60) issues.add('name', 'is required and at most 60 characters');
  if (!(UnitKinds as readonly string[]).includes(input.kind)) issues.add('kind', 'must be flat, parking or other');
  return issues.result({
    id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    name,
    kind: input.kind,
    defaultFeePlanId: input.defaultFeePlanId ?? null,
    version: 1,
  });
}

export function updateUnitType(t: UnitType, patch: Partial<UnitTypeInput>): Result<UnitType, DomainError> {
  const issues = new Issues();
  if (patch.name !== undefined && (patch.name.trim() === '' || patch.name.trim().length > 60))
    issues.add('name', 'is required and at most 60 characters');
  if (patch.kind !== undefined && !(UnitKinds as readonly string[]).includes(patch.kind))
    issues.add('kind', 'must be flat, parking or other');
  return issues.result({
    ...t,
    name: patch.name?.trim() ?? t.name,
    kind: patch.kind ?? t.kind,
    defaultFeePlanId: patch.defaultFeePlanId === undefined ? t.defaultFeePlanId : patch.defaultFeePlanId,
    version: t.version + 1,
  });
}

/** Parse a decimal string (no floats) into integer hundredths. `1250.5` → 125050n. */
export function parseArea(value: string): Result<bigint, DomainError> {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) return err(invalid('area', 'must be a decimal number with at most two places'));
  const whole = BigInt(m[1] ?? '0');
  const frac = BigInt((m[2] ?? '').padEnd(2, '0'));
  return ok(whole * 100n + frac);
}

/** Hundredths back to a decimal string with two places: 125050n → "1250.50". */
export function formatArea(x: bigint): string {
  const sign = x < 0n ? '-' : '';
  const abs = x < 0n ? -x : x;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

export interface Unit {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly code: string;
  readonly unitTypeId: string;
  readonly structureNodeId: string | null;
  readonly areaX100: bigint | null;
  readonly areaUom: AreaUom | null;
  readonly bedrooms: number | null;
  readonly status: UnitStatus;
  readonly customAttributes: CustomAttributes;
  readonly parentUnitId: string | null;
  readonly version: number;
}

export interface UnitInput {
  readonly code: string;
  readonly unitTypeId: string;
  readonly structureNodeId: string | null;
  readonly area?: string | null;
  readonly areaUom?: AreaUom | null;
  readonly bedrooms?: number | null;
  readonly status?: UnitStatus;
  readonly customAttributes?: Readonly<Record<string, unknown>>;
  readonly parentUnitId?: string | null;
}

export interface UnitContext {
  readonly unitType: UnitType;
  readonly node: StructureNode | null;
  readonly parent: Unit | null;
}

export interface UnitPatch {
  readonly code?: string;
  readonly unitTypeId?: string;
  readonly structureNodeId?: string | null;
  readonly area?: string | null;
  readonly areaUom?: AreaUom | null;
  readonly bedrooms?: number | null;
  readonly status?: UnitStatus;
  readonly customAttributes?: Readonly<Record<string, unknown>>;
  readonly parentUnitId?: string | null;
}

/** PRP-02: custom attributes are at most ten keys, with text, number, boolean or null values. */
export function checkCustomAttributes(value: unknown): Result<CustomAttributes, DomainError> {
  if (value === undefined || value === null) return ok({});
  if (typeof value !== 'object' || Array.isArray(value)) return err(invalid('customAttributes', 'must be an object'));
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_ATTRIBUTES)
    return err(invalid('customAttributes', `at most ${MAX_CUSTOM_ATTRIBUTES} attributes per unit`));
  const out: Record<string, CustomValue> = {};
  for (const [k, v] of entries) {
    if (!CUSTOM_KEY_RE.test(k))
      return err(invalid(`customAttributes.${k}`, 'keys are camelCase letters, digits or underscores'));
    if (typeof v === 'string') {
      if (v.length > 200) return err(invalid(`customAttributes.${k}`, 'text values are at most 200 characters'));
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
    else return err(invalid(`customAttributes.${k}`, 'must be text, a number, true/false or null'));
  }
  return ok(out);
}

/** PRP-05: codes are unique per property, case-insensitively; returns the issue if `code` is taken. */
export function uniqueCodeIssues(code: string, taken: readonly string[]): DomainError[] {
  const key = code.trim().toLowerCase();
  return taken.some((t) => t.trim().toLowerCase() === key) ? [invalid('code', 'is already used in this property')] : [];
}

/** Shared field checks for create and update. */
function checkFields(
  p: {
    code?: string;
    area?: string | null;
    areaUom?: AreaUom | null;
    bedrooms?: number | null;
    status?: string;
    customAttributes?: unknown;
  },
  issues: Issues,
): { areaX100: bigint | null | undefined; attrs: CustomAttributes | undefined } {
  if (p.code !== undefined) {
    const c = p.code.trim();
    if (c === '' || c.length > MAX_UNIT_CODE || !CODE_RE.test(c))
      issues.add('code', `is required, at most ${MAX_UNIT_CODE} characters, letters, digits, space, - _ / .`);
  }
  let areaX100: bigint | null | undefined = undefined;
  if (p.area !== undefined) {
    if (p.area === null) areaX100 = null;
    else {
      const a = parseArea(p.area);
      if (!a.ok) issues.add('area', 'must be a decimal number with at most two places');
      else areaX100 = a.value;
      if (!p.areaUom || !(AreaUoms as readonly string[]).includes(p.areaUom))
        issues.add('areaUom', 'is required with an area: sqft or sqm');
    }
  }
  if (p.areaUom !== undefined && p.areaUom !== null && !(AreaUoms as readonly string[]).includes(p.areaUom))
    issues.add('areaUom', 'must be sqft or sqm');
  if (
    p.bedrooms !== undefined &&
    p.bedrooms !== null &&
    (!Number.isInteger(p.bedrooms) || p.bedrooms < 0 || p.bedrooms > 10)
  )
    issues.add('bedrooms', 'must be a whole number from 0 to 10');
  if (p.status !== undefined && !(UnitStatuses as readonly string[]).includes(p.status))
    issues.add('status', 'must be occupied, vacant or blocked');
  let attrs: CustomAttributes | undefined;
  if (p.customAttributes !== undefined) {
    const checked = checkCustomAttributes(p.customAttributes);
    if (!checked.ok)
      issues.add(checked.error.details?.[0]?.field as string, String(checked.error.details?.[0]?.message));
    else attrs = checked.value;
  }
  return { areaX100, attrs };
}

function checkPlacement(
  unitType: UnitType,
  node: StructureNode | null,
  parent: Unit | null,
  parentUnitId: string | null | undefined,
  scope: UnitScope,
  issues: Issues,
) {
  if (node && !canHoldUnitKind(node.kind, unitType.kind))
    issues.add('structureNodeId', 'flats cannot be placed on a basement; use a parking space');
  if (node && node.propertyId !== scope.propertyId) issues.add('structureNodeId', 'must be a node of this property');
  if (parentUnitId) {
    if (
      !parent ||
      parent.id !== parentUnitId ||
      parent.propertyId !== scope.propertyId ||
      parent.tenantId !== scope.tenantId
    )
      issues.add('parentUnitId', 'must be a unit of this property');
  }
}

/** Build a unit row without the flat/parking check: used by the parking module for spaces. */
export function createUnitRecord(
  id: string,
  scope: UnitScope,
  input: UnitInput,
  ctx: UnitContext,
): Result<Unit, DomainError> {
  const issues = new Issues();
  if (ctx.unitType.id !== input.unitTypeId) issues.add('unitTypeId', 'is not the unit type given');
  if (ctx.unitType.propertyId !== scope.propertyId) issues.add('unitTypeId', 'must be a unit type of this property');
  const fields = checkFields(
    {
      code: input.code,
      area: input.area ?? undefined,
      areaUom: input.areaUom ?? null,
      bedrooms: input.bedrooms ?? null,
      status: input.status ?? 'vacant',
      customAttributes: input.customAttributes,
    },
    issues,
  );
  if (input.code === undefined || input.code === null || input.code.trim() === '') issues.add('code', 'is required');
  if (input.area != null && input.areaUom == null) issues.add('areaUom', 'is required with an area');
  checkPlacement(ctx.unitType, ctx.node, ctx.parent, input.parentUnitId, scope, issues);
  return issues.result({
    id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    code: (input.code ?? '').trim(),
    unitTypeId: input.unitTypeId,
    structureNodeId: input.structureNodeId,
    areaX100: fields.areaX100 ?? null,
    areaUom: input.area == null ? null : (input.areaUom ?? null),
    bedrooms: input.bedrooms ?? null,
    status: input.status ?? 'vacant',
    customAttributes: fields.attrs ?? {},
    parentUnitId: input.parentUnitId ?? null,
    version: 1,
  });
}

/** PRP-02: create a flat or other unit. Parking spaces go through the parking endpoints. */
export function createUnit(
  id: string,
  scope: UnitScope,
  input: UnitInput,
  ctx: UnitContext,
): Result<Unit, DomainError> {
  if (ctx.unitType.kind === 'parking')
    return err(invalid('unitTypeId', 'parking spaces are created through the parking endpoints'));
  return createUnitRecord(id, scope, input, ctx);
}

/** PRP-02 PATCH: change a unit; the version increases. */
export function updateUnit(
  u: Unit,
  patch: UnitPatch,
  ctx: { readonly unitType: UnitType; readonly node: StructureNode | null; readonly parent?: Unit | null },
): Result<Unit, DomainError> {
  const issues = new Issues();
  const fields = checkFields(
    {
      code: patch.code,
      area: patch.area,
      areaUom: patch.areaUom,
      bedrooms: patch.bedrooms,
      status: patch.status,
      customAttributes: patch.customAttributes,
    },
    issues,
  );
  if (patch.area !== undefined && patch.area !== null && patch.areaUom === undefined && u.areaUom === null)
    issues.add('areaUom', 'is required with an area');
  checkPlacement(
    ctx.unitType,
    ctx.node,
    ctx.parent ?? null,
    patch.parentUnitId,
    { tenantId: u.tenantId, propertyId: u.propertyId },
    issues,
  );
  const nextArea = patch.area === undefined ? u.areaX100 : (fields.areaX100 ?? null);
  return issues.result({
    ...u,
    code: patch.code?.trim() ?? u.code,
    unitTypeId: patch.unitTypeId ?? u.unitTypeId,
    structureNodeId: patch.structureNodeId === undefined ? u.structureNodeId : patch.structureNodeId,
    areaX100: nextArea,
    areaUom: patch.area === null ? null : (patch.areaUom ?? u.areaUom),
    bedrooms: patch.bedrooms === undefined ? u.bedrooms : patch.bedrooms,
    status: patch.status ?? u.status,
    customAttributes: fields.attrs ?? u.customAttributes,
    parentUnitId: patch.parentUnitId === undefined ? u.parentUnitId : patch.parentUnitId,
    version: u.version + 1,
  });
}
