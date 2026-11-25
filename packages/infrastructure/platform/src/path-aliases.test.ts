import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * OQ-61 (I4 slice 0 review, M2): dependency-cruiser matches resolved source paths, and a workspace package without an
 * alias in tsconfig.depcruise.json resolves to dist and leaves the graph. So every code package must have an alias.
 */
const ROOT = resolve(__dirname, '../../../..');

const packagesWithoutAlias = (names: readonly string[], aliases: readonly string[]) =>
  names.filter((name) => !aliases.includes(name));

function codePackages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || ['node_modules', 'dist', 'src'].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    if (existsSync(join(path, 'package.json'))) {
      const { name } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as { name: string };
      return existsSync(join(path, 'src')) ? [name] : [];
    }
    return codePackages(path);
  });
}

describe('OQ-61 boundary checker coverage', () => {
  it('OQ-61: Given a package with no alias, When checked, Then it is reported', () => {
    const names = ['@propsquare/domain-bookings', '@propsquare/domain-receivables'];
    expect(packagesWithoutAlias(names, ['@propsquare/domain-bookings'])).toEqual(['@propsquare/domain-receivables']);
  });

  it('OQ-61: Given the workspace, When checked, Then every code package has a depcruise path alias', () => {
    const { compilerOptions } = JSON.parse(readFileSync(join(ROOT, 'tsconfig.depcruise.json'), 'utf8')) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    const names = codePackages(join(ROOT, 'packages'));
    expect(names.length).toBeGreaterThanOrEqual(21);
    expect(packagesWithoutAlias(names, Object.keys(compilerOptions.paths))).toEqual([]);
  });
});
