import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I4 slice 5 (R3, CLAUDE.md section 4 and 5): the actor-less system entry point of invoice runs is reached only from the
 * worker's composition root. The HTTP API never imports it, directly or through the package subpath, so a request can never
 * plan or post a run as the system actor. This file is the one place that names the tokens.
 */
const FORBIDDEN = ['@propsquare/application-receivables/system-entry', 'InvoiceRunSystemEntry'];
const apiRoot = process.cwd();
const self = resolve(apiRoot, 'src/composition/system-boundary.test.ts');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(name) ? [path] : [];
  });
}

describe('R3 (CLAUDE.md section 5): apps/api cannot reach the system entry point', () => {
  it('R3: no source or test file of apps/api names the system entry point or its subpath', () => {
    const files = [...sourceFiles(resolve(apiRoot, 'src')), ...sourceFiles(resolve(apiRoot, 'test'))].filter(
      (file) => resolve(file) !== self,
    );
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((file) => {
      const text = readFileSync(file, 'utf8');
      return FORBIDDEN.some((token) => text.includes(token));
    });
    expect(offenders).toEqual([]);
  });

  it('R3: the package index does not export the entry point (only its subpath, which the worker uses)', () => {
    const index = readFileSync(resolve(apiRoot, '../../packages/application/receivables/src/index.ts'), 'utf8');
    expect(index).not.toContain('system-entry');
  });
});
