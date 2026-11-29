import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  RECEIPT_RESENDS_PER_RECEIPT_PER_HOUR,
  RECEIPT_REPRINTS_PER_HOUR,
  ReceiptReprintService,
} from './receipt-reprints';
import {
  DEFAULT_SETTLEMENT_LAG_DAYS,
  MAX_SETTLEMENT_LINES,
  SETTLEMENT_ALERT_CONSUMER,
  SETTLEMENT_IMPORTS_PER_HOUR,
  SETTLEMENT_UNMATCHED,
  SETTLEMENT_UNMATCHED_ALERT,
  SettlementImportService,
  SettlementLagService,
  SettlementUnmatchedAlerter,
  settlementUploadKeyOf,
  type SettlementFiles,
} from './settlements';
import { FakeReceivables, META, PROPERTY, TENANT, withCopyReceipt } from './testing';

/**
 * I5 slice 9 fix pass, application (owner rulings R3, R6; coordinator defaults C4, C6, C7; 2026-11-29). The refusals and limits
 * before any transaction; the writes, the matching over PostgreSQL and the isolation are proved in the infrastructure and API
 * suites. Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const RECEIPT = '0195f3a0-0000-7000-8000-0000000000c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000b1';
const UPLOAD = '0195f3a0-0000-7000-8000-0000000000f1';
const actor = (role: Grant['role']): Actor => ({
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY }],
});

function harness(opts: { deny?: (key: string) => boolean; off?: string[]; bytes?: Uint8Array | null } = {}) {
  const fake = new FakeReceivables();
  for (const f of opts.off ?? []) fake.flagsOff.add(f);
  const calls = { limiter: [] as string[], files: 0, parsed: [] as (number | undefined)[] };
  // Fix pass 2 (C7): the copy request reads its receipt before any limit, so the fake answers one rendered receipt.
  const { deps } = withCopyReceipt(
    {
      ...fake.deps(),
      numberLookups: {
        hit: async (key: string) => {
          calls.limiter.push(key);
          return { allowed: !(opts.deny?.(key) ?? false) };
        },
      },
    },
    RECEIPT,
  );
  const files: SettlementFiles = {
    presignUpload: async () => ({
      url: 'https://store.test/upload',
      fields: {},
      expiresAt: '2026-11-28T10:10:00.000Z',
    }),
    read: async () => {
      calls.files += 1;
      return opts.bytes ?? null;
    },
  };
  const lines = Array.from({ length: MAX_SETTLEMENT_LINES + 1 }, (_, i) => ({
    lineNo: i + 2,
    type: 'payment',
    gatewayPaymentId: `pay_SYNTH${String(i).padStart(8, '0')}`,
    amountMinor: 100n,
    feeMinor: 0n,
    taxMinor: 0n,
  }));
  const parser = {
    parse: (_bytes: Uint8Array, maxLines?: number) => {
      calls.parsed.push(maxLines);
      return { ok: true as const, value: { sha256: 'a'.repeat(64), lines } };
    },
  };
  return {
    fake,
    calls,
    settlements: new SettlementImportService(deps, files, parser),
    lag: new SettlementLagService(deps),
    reprints: new ReceiptReprintService(deps, {
      putObject: async () => undefined,
      presignGet: async () => ({ url: 'https://store.test/get', expiresAt: '2026-11-28T10:10:00.000Z' }),
    }),
  };
}

const importInput = {
  uploadKey: settlementUploadKeyOf(TENANT, PROPERTY, UPLOAD),
  collectingEntityId: ENTITY,
  periodFrom: '2026-11-27',
  periodTo: '2026-11-27',
};

describe('RCT-07 R3: the auditor makes no copy', () => {
  it.each(['print', 'resend'] as const)(
    'R3 / BR-ACC-01: the auditor cannot ask a %s (FORBIDDEN before the limiter and any transaction)',
    async (kind) => {
      const { fake, reprints, calls } = harness();
      const r = await reprints.request(actor('AUDITOR'), PROPERTY, RECEIPT, kind, META);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(calls.limiter).toEqual([]);
      expect(fake.txRuns).toBe(0);
    },
  );

  it.each(['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK'] as const)(
    'R3: %s may ask a copy (passes the permission and reaches the per-user limit)',
    async (role) => {
      const { reprints, calls } = harness({ deny: () => true });
      const r = await reprints.request(actor(role), PROPERTY, RECEIPT, 'print', META);
      expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
      expect(calls.limiter).toEqual([`receipt-reprint:${TENANT}:${USER}`]);
    },
  );
});

describe('RCT-07 C7: a per-receipt re-send cap', () => {
  it('C7: the cap is a recorded constant of 5 re-sends of one receipt an hour (OQ-172 style), beside the per-user 30', () => {
    expect(RECEIPT_RESENDS_PER_RECEIPT_PER_HOUR).toBe(5);
    expect(RECEIPT_REPRINTS_PER_HOUR).toBe(30);
  });

  it('C7 / NFR-07: over the per-receipt cap a re-send is RATE_LIMITED naming the receipt scope; nothing is written', async () => {
    const { fake, reprints, calls } = harness({ deny: (k) => k.startsWith('receipt-resend:') });
    const r = await reprints.request(actor('ACCOUNTANT'), PROPERTY, RECEIPT, 'resend', META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(!r.ok && r.error.details).toEqual([
      { window: '1h', limit: RECEIPT_RESENDS_PER_RECEIPT_PER_HOUR, scope: 'receipt' },
    ]);
    expect(calls.limiter).toEqual([`receipt-reprint:${TENANT}:${USER}`, `receipt-resend:${TENANT}:${RECEIPT}`]);
    // Fix pass 2 (F1, F2): the receipt is read first, so one transaction opens; over the cap it aborts and writes nothing.
    expect(fake.txRuns).toBe(1);
  });

  it('C7: a re-print is not counted against the re-send cap of its receipt', async () => {
    const { reprints, calls } = harness();
    await reprints.request(actor('ACCOUNTANT'), PROPERTY, RECEIPT, 'print', META).catch(() => null);
    expect(calls.limiter).toEqual([`receipt-reprint:${TENANT}:${USER}`]);
  });
});

describe('PAY-11 C4: the import route is limited and the parser is bounded', () => {
  it('C4 / NFR-07: imports are limited per user like uploads; over it nothing is read', async () => {
    expect(SETTLEMENT_IMPORTS_PER_HOUR).toBe(30);
    const { fake, settlements, calls } = harness({ deny: (k) => k.startsWith('settlement-import:') });
    const r = await settlements.importReport(actor('ACCOUNTANT'), PROPERTY, importInput, META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(!r.ok && r.error.details).toEqual([{ window: '1h', limit: SETTLEMENT_IMPORTS_PER_HOUR }]);
    expect(calls.limiter).toEqual([`settlement-import:${TENANT}:${USER}`]);
    expect(calls.files).toBe(0);
    expect(fake.txRuns).toBe(0);
  });

  it('C4: the parser is asked to stop after MAX + 1 lines; more than MAX is refused before any transaction', async () => {
    const { fake, settlements, calls } = harness({ bytes: new TextEncoder().encode('x') });
    const r = await settlements.importReport(actor('ACCOUNTANT'), PROPERTY, importInput, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([
      { field: 'file', message: `a report has at most ${MAX_SETTLEMENT_LINES} lines` },
    ]);
    expect(calls.parsed).toEqual([MAX_SETTLEMENT_LINES]);
    expect(fake.txRuns).toBe(0);
  });
});

describe('PAY-11 R6: the stored settlement lag (payment settings, shared version)', () => {
  it('R6 / R9: the default lag is 5 days', () => {
    expect(DEFAULT_SETTLEMENT_LAG_DAYS).toBe(5);
  });

  it('Q-12: with pay.settlement_import off the lag reads and writes answer FEATURE_DISABLED before any transaction', async () => {
    const { fake, lag } = harness({ off: ['pay.settlement_import'] });
    for (const r of [
      await lag.get(actor('TENANT_ADMIN'), PROPERTY, META),
      await lag.update(actor('TENANT_ADMIN'), PROPERTY, 2, 1, META),
    ])
      expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(fake.txRuns).toBe(0);
  });

  it.each(['FRONT_DESK', 'CONSUMER'] as const)('BR-ACC-01: %s cannot read the lag (FORBIDDEN)', async (role) => {
    const { fake, lag } = harness();
    const r = await lag.get(actor(role), PROPERTY, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    expect(fake.txRuns).toBe(0);
  });

  it.each(['ACCOUNTANT', 'AUDITOR'] as const)(
    'OQ-110: %s reads payment settings but cannot change the lag (FORBIDDEN)',
    async (role) => {
      const { fake, lag } = harness();
      const r = await lag.update(actor(role), PROPERTY, 2, 1, META);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns).toBe(0);
    },
  );

  it.each([-1, 31, 1.5, Number.NaN])(
    'R6: a lag of %s days is refused (VALIDATION_FAILED) before any transaction',
    async (days) => {
      const { fake, lag } = harness();
      const r = await lag.update(actor('PROPERTY_MANAGER'), PROPERTY, days, 1, META);
      expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
      expect(!r.ok && r.error.details).toEqual([
        { field: 'settlementLagDays', message: 'must be a whole number of days from 0 to 30' },
      ]);
      expect(fake.txRuns).toBe(0);
    },
  );
});

describe('PAY-11 C6: the unmatched alert leaves through the outbox', () => {
  const event = {
    eventId: '0195f3a0-0000-7000-8000-0000000000e9',
    tenantId: TENANT,
    propertyId: PROPERTY,
    payload: {
      importId: '0195f3a0-0000-7000-8000-0000000000d1',
      collectingEntityId: ENTITY,
      flagged: 3,
      counts: { amountMismatch: 1, unknown: 0, missing: 1, duplicateLine: 0, nonPaymentEntry: 1 },
    },
  };

  it('C6 / NFR-13: the event type and consumer are named; the alert carries ids and counts only', async () => {
    expect(SETTLEMENT_UNMATCHED).toBe('receivables.settlement.unmatched.v1');
    expect(SETTLEMENT_ALERT_CONSUMER).toBe('receivables.settlement-alerter');
    const order: string[] = [];
    const alerts: { name: string; attrs: Record<string, unknown> }[] = [];
    const alerter = new SettlementUnmatchedAlerter({
      uow: {
        run: async (_scope: unknown, fn: (tx: never) => Promise<unknown>) =>
          fn({
            inbox: {
              lock: async () => void order.push('lock'),
              seen: async () => (order.push('seen'), false),
              record: async () => void order.push('record'),
            },
          } as never),
      } as never,
      alerts: { alert: (name, attrs) => (order.push('alert'), alerts.push({ name, attrs: { ...attrs } })) },
    });
    expect(await alerter.handle(event)).toBe('alerted');
    expect(alerts).toEqual([
      {
        name: SETTLEMENT_UNMATCHED_ALERT,
        attrs: {
          tenantId: TENANT,
          propertyId: PROPERTY,
          importId: event.payload.importId,
          collectingEntityId: ENTITY,
          flagged: 3,
          amountMismatch: 1,
          unknown: 0,
          missing: 1,
          duplicateLine: 0,
          nonPaymentEntry: 1,
        },
      },
    ]);
    // At least once: the alert is raised before the inbox row is written, so a crash between the two repeats it, never loses it.
    // Fix pass 2 (F3): the event's inbox subject is locked first, so concurrent deliveries raise one alert.
    expect(order).toEqual(['lock', 'seen', 'alert', 'record']);
  });

  it('C6: an event already in the inbox raises nothing', async () => {
    const alerts: string[] = [];
    const alerter = new SettlementUnmatchedAlerter({
      uow: {
        run: async (_s: unknown, fn: (tx: never) => Promise<unknown>) =>
          fn({
            inbox: { lock: async () => undefined, seen: async () => true, record: async () => undefined },
          } as never),
      } as never,
      alerts: { alert: (name) => void alerts.push(name) },
    });
    expect(await alerter.handle(event)).toBe('duplicate');
    expect(alerts).toEqual([]);
  });
});
