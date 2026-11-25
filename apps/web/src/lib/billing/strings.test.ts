import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';

const SRC = join(__dirname, '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith('.tsx') ? [path] : [];
  });
}

const keys = messages as Record<string, string>;

/** Keys built at run time from a closed set of API values (the set is checked here, not inferred). */
const ENUM_KEYS: Record<string, string[]> = {
  'billing.entityStatus': ['in_force', 'scheduled', 'ended', 'cancelled'],
  'billing.seriesKind': ['invoice', 'opening'],
  'billing.cycle': ['monthly', 'quarterly', 'half_yearly', 'yearly'],
  'billing.plan.kind': ['fixed', 'per_area', 'per_unit_type'],
  'billing.assignment.target': ['unit', 'structure_node', 'unit_type', 'member', 'property_members'],
  'billing.runs.action': ['post', 'resume', 'discard'],
  'billing.runs.subject': ['unit', 'member'],
  'billing.runs.itemState': ['ready', 'posted', 'skipped', 'exception'],
  'billing.invoiceStatus': ['draft', 'posted', 'partially_paid', 'paid', 'cancelled'],
  'billing.invoice.source': ['ad_hoc', 'recurring', 'opening'],
  'billing.opening.rowStatus': ['valid', 'loaded', 'rejected'],
  'billing.opening.code': ['INVALID_KIND', 'ONE_PARTY', 'INVALID_VALUE', 'AMOUNT_OUT_OF_RANGE', 'INVALID_DATE'],
  'billing.statement.entryType': [
    'opening_due',
    'opening_advance',
    'invoice_posted',
    'invoice_cancelled',
    'credit_applied',
    'credit_reversed',
  ],
  'billing.settings.runMode': ['wait_for_approval', 'auto_post'],
  'billing.plan.uom': ['sqft', 'sqm'],
};

const FORM_KEYS = [
  'billing.form.invalidAmount',
  'billing.form.chargeHeadRequired',
  'billing.form.unitTypeRequired',
  'billing.form.linesRequired',
  'billing.form.descriptionRequired',
  'billing.form.invalidTax',
  'billing.bulk.targetsRequired',
  'billing.bulk.tooManyTargets',
  'billing.bulk.duplicateTarget',
  'billing.bulk.tooManyLines',
  'billing.bulk.duplicateHead',
];

describe('NFR-15 billing strings', () => {
  it('NFR-15: every billing string literal and every enumerated key is in messages/en.json', () => {
    const files = filesUnder(join(SRC, 'app', 'app', 'billing')).concat(
      filesUnder(join(SRC, 'app', 'app', 'my-billing')),
      [join(SRC, 'components', 'billing-ui.tsx'), join(SRC, 'components', 'fee-plan-lines.tsx')],
    );
    const used = new Set<string>();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(m[1] as string);
    }
    for (const [prefix, members] of Object.entries(ENUM_KEYS)) {
      for (const member of members) used.add(`${prefix}.${member}`);
    }
    for (const key of FORM_KEYS) used.add(key);
    const missing = [...used].filter((key) => !keys[key]);
    expect(missing).toEqual([]);
  });
});
