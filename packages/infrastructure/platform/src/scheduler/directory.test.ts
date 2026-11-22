import { describe, expect, it } from 'vitest';
import type { Pool } from '../db/pool';
import { SystemTenantDirectory } from './directory';

/** A ps_system pool double that records every statement, on the pool and on the connection it hands out. */
function recordingPool(rows: { id: string }[], failWith?: Error) {
  const statements: string[] = [];
  let released = false;
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (failWith && sql.startsWith('SELECT')) throw failWith;
      return { rows: sql.startsWith('SELECT') ? rows : [] };
    },
    release: () => {
      released = true;
    },
  };
  const pool = {
    connect: async () => client,
    query: async (sql: string) => {
      statements.push(`POOL ${sql}`);
      return { rows: [] };
    },
  };
  return { pool: pool as unknown as Pool, statements, wasReleased: () => released };
}

describe('ADR-0004 / m18 the system tenant directory reads in a read-only transaction', () => {
  it('m18: Given active tenants, When enumerated, Then the ids come from one read-only transaction on one connection', async () => {
    const { pool, statements, wasReleased } = recordingPool([{ id: 'tenant-a' }, { id: 'tenant-b' }]);
    const ids = await new SystemTenantDirectory(pool).activeTenantIds();
    expect(ids).toEqual(['tenant-a', 'tenant-b']);
    expect(statements[0]).toBe('BEGIN READ ONLY');
    expect(statements[1]).toMatch(/^SELECT id FROM tenancy\.tenant WHERE status = 'active'/);
    expect(statements[2]).toBe('COMMIT');
    expect(statements.some((s) => s.startsWith('POOL'))).toBe(false);
    expect(wasReleased()).toBe(true);
  });

  it('m18: Given a failing read, Then the transaction is rolled back and the connection released', async () => {
    const { pool, statements, wasReleased } = recordingPool([], new Error('boom'));
    await expect(new SystemTenantDirectory(pool).activeTenantIds()).rejects.toThrow('boom');
    expect(statements).toContain('ROLLBACK');
    expect(wasReleased()).toBe(true);
  });
});
