import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';
import { TRANSLATED_CODES } from '../errors';
import { CHECKOUT_METHODS } from '../payments/checkout';
import {
  DEPOSIT_KINDS,
  DEPOSIT_VIEW_STATES,
  OFFLINE_MODES,
  PAID_MESSAGE_KEYS,
  PAY_OPTION_LABELS,
  QUOTE_LINE_CODES,
  RETURN_STATES,
} from './paid';

const SRC = join(__dirname, '..', '..');
const keys = messages as Record<string, string>;

/** Every source file of the web app (pages, components and helpers), tests excluded. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) ? [path] : [];
  });
}

/** A literal key passed to t(): single or double quotes, any whitespace (a line break too) after the parenthesis. */
const LITERAL_KEY = /\bt\(\s*['"]([A-Za-z0-9_.-]+)['"]/g;

/** Keys built at run time from a closed set of API values (I6 slice 10): the sets are the helpers' own constants. */
const ENUM_KEYS: Record<string, readonly string[]> = {
  'paid.option': PAY_OPTION_LABELS,
  'paid.deposit': DEPOSIT_VIEW_STATES,
  'paid.return': RETURN_STATES,
  'staffBook.mode': OFFLINE_MODES,
  'depositRelease.kind': DEPOSIT_KINDS,
  'quote.method': CHECKOUT_METHODS,
  quote: QUOTE_LINE_CODES,
};

/** Copy that was true before paid bookings launched (I3) and must not come back anywhere. */
const STALE = /not (available|charged) yet|applies once payments launch|stored now/i;

describe('NFR-15 paid booking strings (I6 slice 10, fix F16)', () => {
  it('NFR-15: every literal key in the web sources (either quote, any whitespace) is in messages/en.json', () => {
    const missing: string[] = [];
    for (const f of filesUnder(SRC))
      for (const m of readFileSync(f, 'utf8').matchAll(LITERAL_KEY))
        if (!(m[1]! in keys)) missing.push(`${f.slice(SRC.length)}: ${m[1]}`);
    expect(missing).toEqual([]);
  });

  it('NFR-15: the literal-key scan sees double quotes and a line break after t(', () => {
    const sample = `t(\n  'paid.payNow'); t("paid.payTitle"); t( 'zz.one' )`;
    expect([...sample.matchAll(LITERAL_KEY)].map((m) => m[1])).toEqual(['paid.payNow', 'paid.payTitle', 'zz.one']);
  });

  it('NFR-15: every enumerated key and every key the helpers return is in messages/en.json', () => {
    const missing: string[] = [];
    for (const [prefix, values] of Object.entries(ENUM_KEYS))
      for (const v of values) if (!(`${prefix}.${v}` in keys)) missing.push(`${prefix}.${v}`);
    for (const v of RETURN_STATES) if (!(`paid.return.${v}.help` in keys)) missing.push(`paid.return.${v}.help`);
    for (const k of PAID_MESSAGE_KEYS) if (!(k in keys)) missing.push(k);
    expect(PAID_MESSAGE_KEYS.length).toBeGreaterThan(10);
    expect(missing).toEqual([]);
  });

  it('NFR-15 / CLAUDE.md section 8: every error code the screens translate has its en.json message', () => {
    expect(TRANSLATED_CODES.length).toBeGreaterThan(50);
    expect(TRANSLATED_CODES.filter((c) => !(`errors.${c}` in keys))).toEqual([]);
  });

  it('BKG-04 / AMN-04: no string anywhere still says paid bookings are not available or prices are not charged', () => {
    expect(Object.entries(keys).filter(([, v]) => STALE.test(v))).toEqual([]);
  });

  it('OQ-297: no member-facing deposit string has a place for a reason', () => {
    const member = Object.entries(keys).filter(([k]) => k.startsWith('paid.deposit.'));
    expect(member.length).toBe(DEPOSIT_VIEW_STATES.length);
    for (const [, v] of member) expect(v).not.toMatch(/\{reason\}/);
  });
});
