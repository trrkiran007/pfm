/**
 * Property modules (section 5: "Modules are feature flags per property"). Canonical codes; the UI
 * shows terminology labels. A disabled module hides its screens and its API calls answer
 * 403 MODULE_DISABLED (ORG-04).
 */
export const ModuleCodes = [
  'structure', // structure and units (PRP)
  'parking', // PRK
  'members', // MEM
  'amenities', // AMN
  'booking', // BKG
  'billing', // BIL, PAY, RCT
  'communications', // COM
  'reports', // RPT
] as const;
export type ModuleCode = (typeof ModuleCodes)[number];

export const isModuleCode = (v: unknown): v is ModuleCode =>
  typeof v === 'string' && (ModuleCodes as readonly string[]).includes(v);

/** Modules a module depends on; enabling requires them, disabling them requires disabling this first. */
export const ModuleDependencies: Readonly<Partial<Record<ModuleCode, readonly ModuleCode[]>>> = {
  parking: ['structure'],
  booking: ['amenities'],
};

export type ModuleState = Readonly<Record<ModuleCode, boolean>>;

export function modulesFrom(enabled: readonly ModuleCode[]): ModuleState {
  return Object.fromEntries(ModuleCodes.map((m) => [m, enabled.includes(m)])) as ModuleState;
}

/** Problems with a requested module state (dependency violations), empty when valid. */
export function moduleDependencyIssues(state: ModuleState): Array<{ module: ModuleCode; requires: ModuleCode }> {
  const out: Array<{ module: ModuleCode; requires: ModuleCode }> = [];
  for (const m of ModuleCodes) {
    if (!state[m]) continue;
    for (const dep of ModuleDependencies[m] ?? []) if (!state[dep]) out.push({ module: m, requires: dep });
  }
  return out;
}
