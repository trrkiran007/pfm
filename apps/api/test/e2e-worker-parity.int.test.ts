import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I7 slice 9 fix pass (owner ruling R64 M2; arch M2): the journeys' Communications pipeline (test/support/e2e-communications.ts)
 * must be the worker's production wiring with only the provider adapters swapped. The API app may not import the worker app
 * (dependency-cruiser apps-do-not-import-each-other), so the pipeline re-composes the worker's ports; this test reads both
 * composition sources as text (no import crosses the boundary) and fails when they diverge:
 * - every port the worker's deliveryDepsOf binds is bound in the journeys' DeliveryDeps, and nothing more;
 * - the same for the announcement fan-out's ports (communicationsWorkerPorts' AnnouncementFanOut);
 * - no port outside the allowed differences (providers, jitter, monitor, web origin, receipt attachments) is bound to a constant
 *   (the F1 class of defect: a stubbed consent hid the store answering `kind:id` keys);
 * - the consent is the recorded consent and the quiet-hours flag reads com.quiet_hours, in both.
 */
const root = resolve(__dirname, '..', '..', '..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const WORKER = read('apps/worker/src/composition/build.ts');
const E2E = read('apps/api/test/support/e2e-communications.ts');

/** The ports whose binding may differ in the journeys (the providers and the run's own knobs). */
const MAY_DIFFER = new Set(['email', 'whatsapp', 'jitter', 'monitor', 'webBaseUrl', 'receiptAttachments']);

interface Entry {
  readonly key: string;
  readonly value: string;
}

/** The entries of the object literal that starts at the first `{` after `anchor` (spreads contribute their literal keys). */
function entriesAfter(src: string, anchor: string): Entry[] {
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error(`anchor not found: ${anchor}`);
  let i = src.indexOf('{', at + anchor.length - 1);
  const start = i + 1;
  let depth = 0;
  const parts: string[] = [];
  let from = start;
  for (; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === '/' && src[i + 1] === '/') {
      i = src.indexOf('\n', i);
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i = src.indexOf('*/', i) + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      for (i += 1; i < src.length && src[i] !== ch; i += 1) if (src[i] === '\\') i += 1;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ')' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        parts.push(src.slice(from, i));
        break;
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(src.slice(from, i));
      from = i + 1;
    }
  }
  const strip = (t: string) =>
    t
      .split('\n')
      .map((l) => l.replace(/^\s*\/\/.*$/, ''))
      .join('\n')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .trim();
  const out: Entry[] = [];
  for (const raw of parts.map(strip).filter((p) => p !== '')) {
    if (raw.startsWith('...')) {
      for (const m of raw.matchAll(/[?:]\s*\{\s*([A-Za-z_$][\w$]*)\s*:/g)) out.push({ key: m[1]!, value: raw });
      continue;
    }
    const m = /^([A-Za-z_$][\w$]*)\s*(?::\s*([\s\S]*))?$/.exec(raw);
    if (!m) throw new Error(`unparsed entry: ${raw.slice(0, 60)}`);
    out.push({ key: m[1]!, value: (m[2] ?? m[1]!).trim() });
  }
  return out;
}
const keysOf = (e: readonly Entry[]) => [...new Set(e.map((x) => x.key))].sort();
/** A port bound to a constant answer (`async () => true`, `() => null`, `new Set()` …), the stub shape F1 hid behind. */
const STUB = /(^|[{:,]\s*\w+:\s*)(async\s*)?\(\s*\)\s*=>\s*(true|false|null|undefined|0|\[\]|new (Set|Map)\b)/;

describe('R64 M2 the journeys’ delivery ports are the worker’s production wiring', () => {
  // deliveryDepsOf's parameter list comes first; its return statement holds the ports.
  const workerPorts = entriesAfter(WORKER.slice(WORKER.indexOf('function deliveryDepsOf(')), '  return {');
  const e2ePorts = entriesAfter(E2E, 'const deps: DeliveryDeps = {');

  it('R64 M2: the parser reads both compositions (guards the guard)', () => {
    expect(keysOf(workerPorts)).toEqual(expect.arrayContaining(['consent', 'uow', 'quietHoursFlag', 'backfill']));
  });

  it('R64 M2: every port the worker binds is bound in the journeys, and no other', () => {
    expect(keysOf(e2ePorts)).toEqual(keysOf(workerPorts));
  });

  it('R64 M2 / F1: outside the providers and run knobs, no journey port is a constant stub', () => {
    const stubbed = e2ePorts.filter((e) => !MAY_DIFFER.has(e.key) && STUB.test(e.value)).map((e) => e.key);
    expect(stubbed).toEqual([]);
  });

  it('R64 M2 / F1 / OQ-330 / COM-09: both bind the recorded WhatsApp consent and read the com.quiet_hours flag', () => {
    for (const src of [WORKER, E2E]) {
      expect(src).toMatch(/new RecordedWhatsAppConsent\(/);
      expect(src).toMatch(/getFlags\(t\)\)\[QUIET_HOURS_FLAG\] === true/);
      expect(src).toMatch(/new PreferenceBackfill\(/);
      expect(src).toMatch(/getPlanLimits\(t\)\)\?\.monthlyNotifications/);
    }
    expect(E2E).toMatch(/^\s*consent,$/m);
  });

  it('R64 M2: the announcement fan-out binds the same ports as the worker’s, none stubbed', () => {
    const w = entriesAfter(WORKER, 'announcementFanOut: new AnnouncementFanOut(');
    const e = entriesAfter(E2E, 'const announcementFanOut = new AnnouncementFanOut(');
    expect(keysOf(e)).toEqual(keysOf(w));
    expect(e.filter((x) => !MAY_DIFFER.has(x.key) && STUB.test(x.value)).map((x) => x.key)).toEqual([]);
  });
});
