import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I6 slice 1 (OQ-208, ADR-0005, CLAUDE.md sections 4 and 5): Bookings reaches Receivables only through receivables'
 * published interface. No bookings source file (domain, application, infrastructure, presentation) imports a receivables
 * package other than `@propsquare/application-receivables/public`, and none computes tax: the booking charge is bound in
 * the composition root to `BookingChargeQuery` imported from that public entry. dependency-cruiser enforces the same rule
 * (`application-cross-context-only-via-public`); this test pins it for the bookings context by name.
 */
const ROOT = resolve(__dirname, '../../../..');
const BOOKINGS_SOURCES = [
  'packages/domain/bookings/src',
  'packages/application/bookings/src',
  'packages/infrastructure/bookings/src',
];
/** The bookings presentation of the API (controllers and views named after amenities or bookings). */
const API_MODULES = 'apps/api/src/modules';
const BOOKINGS_FILES = readdirSync(resolve(ROOT, API_MODULES))
  .filter((n) => /^(amenit|booking)/.test(n) && n.endsWith('.ts') && !n.endsWith('.test.ts'))
  .map((n) => `${API_MODULES}/${n}`);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

const importsOf = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/from\s+'([^']+)'|import\(\s*'([^']+)'\s*\)/g)].map(
    (m) => m[1] ?? m[2] ?? '',
  );

describe('ADR-0005 / OQ-208 bookings reaches receivables only through its public.ts', () => {
  const files = [
    ...BOOKINGS_SOURCES.flatMap((d) => sourceFiles(join(ROOT, d))),
    ...BOOKINGS_FILES.map((f) => join(ROOT, f)),
  ];

  it('OQ-208: the scan covers the bookings sources', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('OQ-208 / F8: no bookings source (domain, application, infrastructure, presentation) imports any receivables package, public.ts included', () => {
    const offenders = files.flatMap((f) =>
      importsOf(f)
        .filter((spec) => /receivables/.test(spec))
        .map((spec) => `${f.slice(ROOT.length + 1)} -> ${spec}`),
    );
    expect(offenders).toEqual([]);
  });

  it('OQ-208 / F8: the composition root imports receivables application code for bookings only from public.ts', () => {
    const build = readFileSync(join(ROOT, 'apps/api/src/composition/build.ts'), 'utf8');
    const specs = importsOf(join(ROOT, 'apps/api/src/composition/build.ts'));
    expect(specs).toContain('@propsquare/application-receivables/public');
    // BookingChargeQuery is named only in the import from public.ts, never from the package root.
    const rootImport = build.match(/import\s*\{([^}]*)\}\s*from\s*'@propsquare\/application-receivables'/);
    expect(rootImport?.[1] ?? '').not.toMatch(/\bBookingChargeQuery\b/);
  });

  it('BR-MNY-02: no bookings source computes tax (lineTax, invoiceTotals, roundOffTo or a basis-point division)', () => {
    const offenders = files.filter((f) =>
      /\b(lineTax|invoiceTotals|roundOffTo|bookingCharge)\s*\(|10_?000n/.test(readFileSync(f, 'utf8')),
    );
    expect(offenders.map((f) => f.slice(ROOT.length + 1))).toEqual([]);
  });

  it('OQ-208: the API composition binds the BookingCharges port to BookingChargeQuery from receivables public.ts', () => {
    const build = readFileSync(join(ROOT, 'apps/api/src/composition/build.ts'), 'utf8');
    expect(build).toMatch(
      /import\s*\{[^}]*\bBookingChargeQuery\b[^}]*\}\s*from\s*'@propsquare\/application-receivables\/public'/,
    );
    expect(build).toMatch(/charges:\s*bookingCharges/);
  });

  it('OQ-208 / F9: BookingChargeQuery is constructed before the bookings dependencies that use it (no temporal dead zone)', () => {
    const build = readFileSync(join(ROOT, 'apps/api/src/composition/build.ts'), 'utf8');
    const constructed = build.indexOf('new BookingChargeQuery(');
    expect(constructed).toBeGreaterThan(0);
    expect(constructed).toBeLessThan(build.indexOf('const bookingCharges'));
    expect(constructed).toBeLessThan(build.indexOf('const bookingsDeps'));
  });
});
