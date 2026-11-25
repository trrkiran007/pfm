import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return path.endsWith('.tsx') || path.endsWith('.ts') ? [path] : [];
  });
}

describe('m10 billing money is shown in the currency the API returns', () => {
  it('m10: no billing screen or billing component hard-codes the currency; the amounts carry the response currency', () => {
    const files = [
      ...filesUnder(join(SRC, 'app', 'app', 'billing')),
      ...filesUnder(join(SRC, 'app', 'app', 'my-billing')),
      join(SRC, 'components', 'billing-ui.tsx'),
    ];
    const offenders = files.filter((f) => /['"]INR['"]/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => f.slice(SRC.length + 1))).toEqual([]);
  });
});
