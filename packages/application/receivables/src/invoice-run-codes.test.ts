import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUN_ITEM_CODES } from '@propsquare/domain-receivables';

describe('C9 BIL-05 invoice run item codes', () => {
  it('C9: the item code CHECK in migration 0044 (the latest that defines it) lists exactly the documented run item codes of the domain', () => {
    const sql = readFileSync(
      join(__dirname, '../../../../infra/db/migrations/0044_receivables_parking_billing.sql'),
      'utf8',
    );
    const block = /invoice_run_item_code_known CHECK \(code IS NULL OR code IN \(([\s\S]*?)\)\)/.exec(sql)?.[1] ?? '';
    const listed = [...block.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toEqual([...RUN_ITEM_CODES].sort());
  });
});
