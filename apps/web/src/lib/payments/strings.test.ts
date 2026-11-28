import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';
import { errorMessageKey } from '../errors';
import { enumLabel } from './labels';

const SRC = join(__dirname, '..', '..');
const keys = messages as Record<string, string>;

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith('.tsx') ? [path] : [];
  });
}

/** The I5 slice 8 screens (staff payments, the consumer's payments and receipts and pay step, the public verification page). */
const PAGES = [
  ...filesUnder(join(SRC, 'app', 'app', 'payments')),
  ...filesUnder(join(SRC, 'app', 'app', 'my-billing', 'payments')),
  ...filesUnder(join(SRC, 'app', 'app', 'my-billing', 'receipts')),
  ...filesUnder(join(SRC, 'app', '(public)', 'verify')),
];
const SOURCES = [
  ...PAGES,
  join(SRC, 'components', 'payments-ui.tsx'),
  join(SRC, 'app', 'app', 'my-billing', 'invoices', '[invoiceId]', 'page.tsx'),
  join(SRC, 'app', 'app', 'billing', 'settings', 'page.tsx'),
];

/** Keys built at run time from a closed set of API values (OQ-121: an unknown value has its own fallback label). */
const ENUM_KEYS: Record<string, string[]> = {
  'payments.mode': ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online'],
  'payments.state': [
    'initiated',
    'success',
    'failed',
    'pending_confirmation',
    'rejected',
    'reversed',
    'received',
    'deposited',
    'cleared',
    'bounced',
  ],
  'payments.receiptState': ['provisional', 'issued', 'cancelled'],
  'payments.watermark': ['subject_to_realisation', 'cancelled'],
  'payments.cancelledCause': ['cheque_bounced', 'payment_reversed'],
  'payments.approvalKind': ['cash_limit', 'backdate', 'reversal'],
  'payments.decision': ['approved', 'rejected'],
  'payments.reversalState': ['pending', 'approved', 'rejected'],
  'payments.bounceOutcome': [
    'none',
    'charged',
    'charge_head_inactive',
    'unit_not_billable',
    'member_archived',
    'party_mismatch',
    'charge_not_postable',
    'waived',
  ],
  'payments.captureReview': ['amount_mismatch', 'second_capture'],
  'payments.collections.collector': ['staff', 'gateway', 'unattributed'],
  'payments.collections.cause': ['payment_reversed', 'cheque_bounced'],
  'payments.verify.status': ['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION'],
  // I5 slices 2 and 3 records: web labels for the new ledger entry types and the receipt series.
  'billing.statement.entryType': ['payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared'],
  'billing.seriesKind': ['receipt'],
};

const FORM_KEYS = [
  'payments.form.accountRequired',
  'payments.form.invalidAmount',
  'payments.form.invalidDate',
  'payments.form.chequeNumberRequired',
  'payments.form.chequeDateRequired',
  'payments.form.bankRequired',
  'payments.form.reasonRequired',
  'payments.settings.invalidCashLimit',
  'payments.settings.invalidWholeNumber',
  'payments.settings.invalidMinimum',
  'payments.settings.invalidBounceCharge',
  'payments.credential.keyIdRequired',
  'payments.credential.keySecretRequired',
  'payments.credential.webhookSecretRequired',
  'payments.unknownValue',
];

/** The error codes the payment operations document (OpenAPI), each with its own message. */
const PAYMENT_CODES = [
  'ALLOCATION_STALE',
  'COLLECTION_LINES_LIMIT',
  'GATEWAY_NOT_CONFIGURED',
  'GATEWAY_UNAVAILABLE',
  'CONFLICT',
  'CLIENT_UPDATE_REQUIRED',
  'IDEMPOTENCY_KEY_INVALID',
  'ENTITY_CHANGE_PENDING',
  'NO_COLLECTING_ENTITY',
  'NUMBER_SERIES_EXHAUSTED',
  'AMOUNT_OUT_OF_RANGE',
  'PROPERTY_ARCHIVED',
  'TAX_REGISTRATION_REQUIRED',
  'VERSION_CONFLICT',
  'INVALID_STATE',
  'RATE_LIMITED',
];

describe('NFR-15 payment strings (I5 slice 8)', () => {
  it('NFR-15: the slice 8 screens exist', () => {
    expect(PAGES.length).toBeGreaterThanOrEqual(14);
  });

  it('NFR-15: every string literal of the payment screens and every enumerated key is in messages/en.json', () => {
    const used = new Set<string>();
    for (const file of SOURCES) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(m[1] as string);
    }
    for (const [prefix, members] of Object.entries(ENUM_KEYS)) for (const m of members) used.add(`${prefix}.${m}`);
    for (const key of FORM_KEYS) used.add(key);
    expect([...used].filter((key) => !keys[key])).toEqual([]);
  });

  it('NFR-15 / CLAUDE.md 16: every payment screen derives its loading, empty and error states from the tested helpers', () => {
    for (const file of PAGES) {
      const text = readFileSync(file, 'utf8');
      expect(/\b(listState|itemState|verifyOutcomeOf|PageStates|ListStates)\b/.test(text), file).toBe(true);
    }
  });

  it('OQ-121: a value added to an API enum later shows a neutral label, never a raw key', () => {
    expect(enumLabel('payments.mode', 'cash')).toBe(keys['payments.mode.cash']);
    expect(enumLabel('payments.mode', 'crypto')).toBe(keys['payments.unknownValue']!.replace('{value}', 'crypto'));
  });

  it('CLAUDE.md section 8: every payment error code has its own translated message', () => {
    for (const code of PAYMENT_CODES) {
      expect(errorMessageKey(code), code).toBe(`errors.${code}`);
      expect(keys[`errors.${code}`], code).toBeTruthy();
    }
  });
});

describe('API-04 no money rule in the payment screens', () => {
  it('API-04: no screen adds, subtracts or multiplies amounts (every figure is the server’s)', () => {
    for (const file of SOURCES) {
      const text = readFileSync(file, 'utf8');
      expect(/Minor\s*[-+*/]\s*[\w(]|[\w)]\s*[-+*/]\s*\w*Minor\b/.test(text), file).toBe(false);
      expect(/parseFloat|toFixed\(/.test(text), file).toBe(false);
    }
  });
});
