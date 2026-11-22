import { err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { invalid, Issues } from './issues';

/** PRP-09: at most six levels per property. */
export const MAX_DEPTH = 6;
/** PRP-11: node kinds; the kind drives defaults (no flats on a basement). */
export const NodeKinds = [
  'basement',
  'podium',
  'residential_floor',
  'amenity_floor',
  'refuge_floor',
  'terrace',
  'other',
] as const;
export type NodeKind = (typeof NodeKinds)[number];

export interface StructureLevel {
  readonly level: number;
  readonly name: string;
}

export interface StructureNode {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly parentId: string | null;
  readonly level: number;
  readonly name: string;
  /** PRP-10: numeric sort index of a floor (B8 = -8, G = 0). Null for non-floor nodes. */
  readonly sortIndex: number | null;
  /** PRP-10: label shown to people (B8, G, 12). Null for non-floor nodes. */
  readonly displayLabel: string | null;
  readonly kind: NodeKind;
  /** Materialised path of ids from the root, e.g. `/<root>/<child>/`. */
  readonly path: string;
  /** PRP-13: area recorded on this node itself, in hundredths; roll-up is computed on read. */
  readonly areaX100: bigint | null;
  readonly version: number;
}

export interface Scope {
  readonly tenantId: string;
  readonly propertyId: string;
}

const MAX_FLOORS_IN_RANGE = 200;
const FLOOR_RE = /^(?:B([1-9]\d?)|(G)|([1-9]\d?|0))$/i;

/** PRP-10: B8 → -8, G → 0, 12 → 12. Basement labels start at B1; the positive range is 1..99. */
export function parseFloorLabel(label: string): Result<number, DomainError> {
  const m = FLOOR_RE.exec(label.trim());
  if (!m) return err(invalid('floor', 'must be a basement label (B1..), G or a number'));
  if (m[1]) return ok(-Number(m[1]));
  if (m[2]) return ok(0);
  return ok(Number(m[3]));
}

/** Display label for a sort index: -8 → B8, 0 → G, 12 → 12. */
export function floorLabel(sortIndex: number): string {
  if (sortIndex < 0) return `B${-sortIndex}`;
  if (sortIndex === 0) return 'G';
  return String(sortIndex);
}

/** PRP-10/PRP-12: a floor range such as `B2..20` in physical order (B2, B1, G, 1 … 20). */
export function expandFloorRange(range: string): Result<number[], DomainError> {
  const parts = range.split('..');
  if (parts.length !== 2) return err(invalid('floors', 'use a range such as B2..20'));
  const from = parseFloorLabel(parts[0] ?? '');
  const to = parseFloorLabel(parts[1] ?? '');
  if (!from.ok) return from;
  if (!to.ok) return to;
  if (to.value < from.value) return err(invalid('floors', 'the range must ascend from its first floor'));
  const count = to.value - from.value + 1;
  if (count > MAX_FLOORS_IN_RANGE)
    return err(invalid('floors', `a range may hold at most ${MAX_FLOORS_IN_RANGE} floors`));
  return ok(Array.from({ length: count }, (_, i) => from.value + i));
}

/**
 * PRP-01/PRP-09: level names are contiguous from 1 to at most six. A level that still holds nodes
 * cannot be removed. `nodesByLevel` counts the nodes currently on each level.
 */
export function setStructureLevels(
  current: readonly StructureLevel[],
  next: readonly StructureLevel[],
  nodesByLevel: Readonly<Record<number, number>>,
): Result<StructureLevel[], DomainError> {
  const issues = new Issues();
  if (next.length > MAX_DEPTH) issues.add('levels', `at most ${MAX_DEPTH} levels per property`);
  const numbers = next.map((l) => l.level).sort((a, b) => a - b);
  if (numbers.some((n, i) => n !== i + 1)) issues.add('levels', 'levels must be numbered 1, 2, 3 … without gaps');
  for (const l of next) {
    if (!Number.isInteger(l.level) || l.level < 1 || l.level > MAX_DEPTH) issues.add('levels', 'level must be 1 to 6');
    if (typeof l.name !== 'string' || l.name.trim() === '' || l.name.trim().length > 60)
      issues.add(`levels.${l.level}`, 'name is required and at most 60 characters');
  }
  const keep = new Set(next.map((l) => l.level));
  for (const l of current) {
    if (!keep.has(l.level) && (nodesByLevel[l.level] ?? 0) > 0)
      issues.add(`levels.${l.level}`, 'cannot be removed while nodes exist on this level');
  }
  return issues.result(next.map((l) => ({ level: l.level, name: l.name.trim() })));
}

export interface NodeInput {
  readonly name: string;
  readonly kind?: NodeKind;
  /** Floor label (B8, G, 12). Makes this a floor node with a sort index. */
  readonly floorLabel?: string;
  readonly areaX100?: bigint | null;
}

/** PRP-09/PRP-10/PRP-11: create a structure node under `parent` (null = top level). */
export function createStructureNode(
  scope: Scope & { readonly id: string },
  levels: readonly StructureLevel[],
  parent: StructureNode | null,
  input: NodeInput,
): Result<StructureNode, DomainError> {
  const issues = new Issues();
  const level = parent ? parent.level + 1 : 1;
  if (level > MAX_DEPTH) issues.add('parentId', `structure depth is at most ${MAX_DEPTH} levels`);
  if (parent && parent.propertyId !== scope.propertyId) issues.add('parentId', 'must be a node of this property');
  if (level <= MAX_DEPTH && !levels.some((l) => l.level === level))
    issues.add('parentId', `level ${level} has no name yet; define the levels first`);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name === '' || name.length > 120) issues.add('name', 'is required and at most 120 characters');
  let sortIndex: number | null = null;
  let displayLabel: string | null = null;
  if (input.floorLabel !== undefined) {
    const parsed = parseFloorLabel(input.floorLabel);
    if (!parsed.ok) issues.add('floorLabel', 'must be a basement label (B1..), G or a number');
    else {
      sortIndex = parsed.value;
      displayLabel = floorLabel(parsed.value);
    }
  }
  const kind: NodeKind =
    input.kind ?? (sortIndex === null ? 'other' : sortIndex < 0 ? 'basement' : 'residential_floor');
  if (!(NodeKinds as readonly string[]).includes(kind)) issues.add('kind', 'is not a known node kind');
  const area = input.areaX100 ?? null;
  if (area !== null && area < 0n) issues.add('area', 'must not be negative');
  return issues.result({
    id: scope.id,
    tenantId: scope.tenantId,
    propertyId: scope.propertyId,
    parentId: parent?.id ?? null,
    level,
    name,
    sortIndex,
    displayLabel,
    kind,
    path: `${parent?.path ?? '/'}${scope.id}/`,
    areaX100: area,
    version: 1,
  });
}

export interface NodePatch {
  readonly name?: string;
  readonly kind?: NodeKind;
  readonly areaX100?: bigint | null;
}

/** PRP-01/PRP-11: rename, re-kind or re-measure a node. Level, path and floor label are fixed. */
export function updateStructureNode(node: StructureNode, patch: NodePatch): Result<StructureNode, DomainError> {
  const issues = new Issues();
  if (patch.name !== undefined && (patch.name.trim() === '' || patch.name.trim().length > 120))
    issues.add('name', 'is required and at most 120 characters');
  if (patch.kind !== undefined && !(NodeKinds as readonly string[]).includes(patch.kind))
    issues.add('kind', 'is not a known node kind');
  if (patch.areaX100 !== undefined && patch.areaX100 !== null && patch.areaX100 < 0n)
    issues.add('area', 'must not be negative');
  return issues.result({
    ...node,
    name: patch.name?.trim() ?? node.name,
    kind: patch.kind ?? node.kind,
    areaX100: patch.areaX100 === undefined ? node.areaX100 : patch.areaX100,
    version: node.version + 1,
  });
}

/** Ids from the root to the node, read from its materialised path. */
export function pathIds(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

/**
 * PRP-13: area rolls up to every ancestor. Each node's value is its own area plus the areas of all
 * its descendants, in hundredths. Nodes outside `nodes` do not contribute.
 */
export function rollUpAreas(nodes: readonly StructureNode[]): Map<string, bigint> {
  const sums = new Map<string, bigint>(nodes.map((n) => [n.id, 0n]));
  for (const n of nodes) {
    if (n.areaX100 === null) continue;
    for (const ancestor of pathIds(n.path))
      if (sums.has(ancestor)) sums.set(ancestor, (sums.get(ancestor) ?? 0n) + n.areaX100);
  }
  return sums;
}

/** PRP-11: a basement holds parking only; every other kind can hold flats and other units. */
export function canHoldUnitKind(nodeKind: NodeKind, unitKind: string): boolean {
  return nodeKind !== 'basement' || unitKind === 'parking';
}
