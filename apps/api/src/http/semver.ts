/** Minimal strict semver (MAJOR.MINOR.PATCH, optional -prerelease ignored for ordering of the core). */
const SEMVER = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-[0-9A-Za-z.-]+)?$/;

export function parseSemver(v: string): [number, number, number] | null {
  const m = SEMVER.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `version` ≥ `minimum` comparing MAJOR.MINOR.PATCH. */
export function satisfiesMinimum(version: [number, number, number], minimum: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    const a = version[i] as number;
    const b = minimum[i] as number;
    if (a !== b) return a > b;
  }
  return true;
}
