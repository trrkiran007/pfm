import type { TenancyQueries } from '@propsquare/application-tenancy/public';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import { requireModule } from './module-guard';

const TENANT = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';

/** A fake of the published tenancy query port (no database needed for this rule). */
const fake = (enabled: Record<string, boolean>): { q: TenancyQueries; calls: unknown[][] } => {
  const calls: unknown[][] = [];
  const q = {
    isModuleEnabled: vi.fn(async (t: string, p: string, m: string) => {
      calls.push([t, p, m]);
      return enabled[m] === true;
    }),
  } as unknown as TenancyQueries;
  return { q, calls };
};

async function caught(p: Promise<void>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected requireModule to throw');
}

describe('ORG-04 requireModule', () => {
  it('ORG-04: Given the module is enabled, When a module route runs, Then the guard lets it through', async () => {
    const { q, calls } = fake({ billing: true });
    await expect(requireModule(q, TENANT, PROPERTY, 'billing')).resolves.toBeUndefined();
    expect(calls).toEqual([[TENANT, PROPERTY, 'billing']]);
  });

  it('ORG-04: Given the module is disabled, Then 403 MODULE_DISABLED naming the module', async () => {
    const { q } = fake({ billing: false });
    const e = await caught(requireModule(q, TENANT, PROPERTY, 'billing'));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.getStatus()).toBe(403);
    expect(e.code).toBe('MODULE_DISABLED');
    expect(e.details).toEqual([{ module: 'billing' }]);
    expect(e.message).toContain('billing');
  });

  it('ORG-04: only the requested module matters', async () => {
    const { q } = fake({ amenities: true, booking: false });
    await requireModule(q, TENANT, PROPERTY, 'amenities');
    expect((await caught(requireModule(q, TENANT, PROPERTY, 'booking'))).code).toBe('MODULE_DISABLED');
  });

  it('ORG-04: no tenant context (null) is treated as disabled without querying', async () => {
    const { q, calls } = fake({ billing: true });
    const e = await caught(requireModule(q, null, PROPERTY, 'billing'));
    expect(e.getStatus()).toBe(403);
    expect(calls).toEqual([]);
  });

  it('ORG-04: an unknown property (query says false) is also MODULE_DISABLED, revealing nothing more', async () => {
    const { q } = fake({});
    expect((await caught(requireModule(q, TENANT, '0193a1c2-7b4e-7c1d-9f00-0000000000ff', 'members'))).code).toBe(
      'MODULE_DISABLED',
    );
  });
});
