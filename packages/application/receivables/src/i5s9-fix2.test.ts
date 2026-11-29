import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { ReceiptReprintRow } from './p1-ports';
import type { ReceivablesScope, ReceivablesTx } from './ports';
import {
  RECEIPT_REPRINTS_PER_HOUR,
  RECEIPT_RESENDS_PER_RECEIPT_PER_HOUR,
  ReceiptReprintService,
} from './receipt-reprints';
import { SettlementUnmatchedAlerter } from './settlements';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 9 fix pass 2, application (coordinator defaults C6, C7; CLAUDE.md section 8; ADR-0004, ADR-0007, NFR-07, NFR-08).
 * The order of a copy request: authorise, flag, validate, the receipt lookup and its checks, the idempotent replay, then the
 * limits, then the write. A replay is never limited; a 404, 403, 409 or 400 never counts against a receipt's re-send cap.
 * Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000002a1';
const RECEIPT = '0195f3a0-0000-7000-8000-0000000002c1';
const UNKNOWN = '0195f3a0-0000-7000-8000-0000000002c9';
const actor = (role: Grant['role'] = 'ACCOUNTANT'): Actor => ({
  userId: USER,
  sessionId: '0195f3a0-0000-7000-8000-0000000002a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: role === 'TENANT_ADMIN' ? null : PROPERTY }],
});

interface Opts {
  /** The limiter's answer per key (allowed when absent). */
  readonly deny?: (key: string) => boolean;
  readonly rendered?: boolean;
  readonly payer?: boolean;
}

function harness(opts: Opts = {}) {
  const fake = new FakeReceivables();
  const limiter: string[] = [];
  const copies: ReceiptReprintRow[] = [];
  const base = fake.deps();
  const withReceipts = (tx: ReceivablesTx): ReceivablesTx =>
    ({
      ...tx,
      receipts: { get: async (id: string) => (id === RECEIPT ? { id: RECEIPT, version: 1 } : null) },
      receiptDocuments: {
        get: async (id: string) =>
          id === RECEIPT
            ? {
                receiptId: RECEIPT,
                renderedReceiptVersion: opts.rendered === false ? null : 1,
                facts: { payerMemberId: opts.payer === false ? null : '0195f3a0-0000-7000-8000-0000000002d1' },
              }
            : null,
      },
      receiptReprints: { insert: async (row: ReceiptReprintRow) => void copies.push(row) },
    }) as unknown as ReceivablesTx;
  const deps = {
    ...base,
    uow: {
      ...base.uow,
      run: <T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>) =>
        base.uow.run(scope, (tx) => fn(withReceipts(tx))),
      snapshot: <T>(scope: ReceivablesScope, fn: (tx: ReceivablesTx) => Promise<T>) =>
        base.uow.snapshot(scope, (tx) => fn(withReceipts(tx))),
    },
    numberLookups: {
      hit: async (key: string) => {
        limiter.push(key);
        return { allowed: !(opts.deny?.(key) ?? false) };
      },
    },
  };
  const reprints = new ReceiptReprintService(deps, {
    putObject: async () => undefined,
    presignGet: async () => ({ url: 'https://store.test/get', expiresAt: '2026-11-29T10:10:00.000Z' }),
  });
  return { fake, limiter, copies, reprints };
}

const USER_KEY = `receipt-reprint:${TENANT}:${USER}`;
const RECEIPT_KEY = `receipt-resend:${TENANT}:${RECEIPT}`;
const key = (k: string) => ({ key: k, requestHash: `hash-${k}` });

describe('RCT-07 C7 F1: an idempotent replay is answered before any limit', () => {
  it('RCT-07 / C7: a keyed re-send repeated 6 times answers the first copy 6 times, one copy written, the limits counted once', async () => {
    const { reprints, limiter, copies } = harness();
    const answers = [];
    for (let i = 0; i < 6; i++)
      answers.push(await reprints.request(actor(), PROPERTY, RECEIPT, 'resend', META, key('keyed-resend-0001')));
    expect(answers.every((a) => a.ok)).toBe(true);
    const first = answers[0]!.ok ? answers[0]!.value : null;
    for (const a of answers) expect(a.ok && a.value).toEqual(first);
    expect(copies).toHaveLength(1);
    expect(limiter).toEqual([USER_KEY, RECEIPT_KEY]);
  });

  it('RCT-07 / C7: a replay after the per-receipt cap and the per-user limit are reached still answers the first copy', async () => {
    let closed = false;
    const { reprints, copies } = harness({ deny: () => closed });
    const first = await reprints.request(actor(), PROPERTY, RECEIPT, 'resend', META, key('keyed-resend-0002'));
    expect(first.ok).toBe(true);
    closed = true;
    const fresh = await reprints.request(actor(), PROPERTY, RECEIPT, 'resend', META, key('keyed-resend-0003'));
    expect(!fresh.ok && fresh.error.code).toBe('RATE_LIMITED');
    const replay = await reprints.request(actor(), PROPERTY, RECEIPT, 'resend', META, key('keyed-resend-0002'));
    expect(replay.ok && replay.value).toEqual(first.ok && first.value);
    expect(copies).toHaveLength(1);
  });

  it('RCT-07 / ADR-0007: the same key with a different body stays 422 IDEMPOTENCY_KEY_REUSED and counts nothing', async () => {
    const { reprints, limiter } = harness();
    expect((await reprints.request(actor(), PROPERTY, RECEIPT, 'print', META, key('keyed-print-0001'))).ok).toBe(true);
    const before = limiter.length;
    const reused = await reprints.request(actor(), PROPERTY, RECEIPT, 'print', META, {
      key: 'keyed-print-0001',
      requestHash: 'another-body',
    });
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(limiter.length).toBe(before);
  });
});

describe('RCT-07 C7 F2: the per-receipt cap counts only a copy that will be written', () => {
  it('RCT-07 / NFR-08: a receipt not found in the caller’s property is an audited 404 that never touches the receipt’s cap', async () => {
    const { fake, reprints, limiter, copies } = harness();
    for (let i = 0; i < 6; i++) {
      const r = await reprints.request(actor(), PROPERTY, UNKNOWN, 'resend', META);
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    }
    expect(limiter.filter((k) => k.startsWith('receipt-resend:'))).toEqual([]);
    expect(fake.denials).toHaveLength(6);
    expect(copies).toEqual([]);
  });

  it('RCT-07 / NFR-07: misses count against the caller’s own per-user limit (flood protection); over it a miss is 429, still audited', async () => {
    const { fake, reprints, limiter } = harness({ deny: (k) => k === USER_KEY });
    const r = await reprints.request(actor(), PROPERTY, UNKNOWN, 'resend', META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(!r.ok && r.error.details).toEqual([{ window: '1h', limit: RECEIPT_REPRINTS_PER_HOUR }]);
    expect(limiter).toEqual([USER_KEY]);
    expect(fake.denials).toHaveLength(1);
  });

  it('RCT-07 / RCT-01: a refused 409 pdf_not_rendered counts against no limit and writes nothing', async () => {
    const { reprints, limiter, copies } = harness({ rendered: false });
    for (const kind of ['print', 'resend'] as const) {
      const r = await reprints.request(actor(), PROPERTY, RECEIPT, kind, META);
      expect(!r.ok && r.error.details).toEqual([{ reason: 'pdf_not_rendered' }]);
    }
    expect(limiter).toEqual([]);
    expect(copies).toEqual([]);
  });

  it('RCT-07 / RCT-05: a refused 409 no_recipient counts against no limit', async () => {
    const { reprints, limiter } = harness({ payer: false });
    const r = await reprints.request(actor(), PROPERTY, RECEIPT, 'resend', META);
    expect(!r.ok && r.error.details).toEqual([{ reason: 'no_recipient' }]);
    expect(limiter).toEqual([]);
  });

  it('RCT-07 / BR-ACC-01: a 403 and a 400 count against no limit', async () => {
    const { reprints, limiter } = harness();
    const forbidden = await reprints.request(actor('AUDITOR'), PROPERTY, RECEIPT, 'resend', META);
    const invalid = await reprints.request(actor(), PROPERTY, 'not-a-uuid', 'resend', META);
    expect([!forbidden.ok && forbidden.error.code, !invalid.ok && invalid.error.code]).toEqual([
      'FORBIDDEN',
      'VALIDATION_FAILED',
    ]);
    expect(limiter).toEqual([]);
  });

  it('RCT-07 / C7: a new re-send counts the per-user limit, then the receipt’s cap (5), and over the cap writes nothing', async () => {
    const { reprints, limiter, copies } = harness({ deny: (k) => k === RECEIPT_KEY });
    const r = await reprints.request(actor(), PROPERTY, RECEIPT, 'resend', META);
    expect(!r.ok && r.error.details).toEqual([
      { window: '1h', limit: RECEIPT_RESENDS_PER_RECEIPT_PER_HOUR, scope: 'receipt' },
    ]);
    expect(limiter).toEqual([USER_KEY, RECEIPT_KEY]);
    expect(copies).toEqual([]);
  });
});

describe('PAY-11 C6 F3: the unmatched alert consumer locks its inbox row before the seen check', () => {
  it('C6 / NFR-13: the order is lock, seen, alert, record (one alert under concurrent delivery; at least once on a crash)', async () => {
    const order: string[] = [];
    const alerter = new SettlementUnmatchedAlerter({
      uow: {
        run: async (_s: unknown, fn: (tx: never) => Promise<unknown>) =>
          fn({
            inbox: {
              lock: async (subject: string) => void order.push(`lock:${subject}`),
              seen: async () => (order.push('seen'), false),
              record: async () => void order.push('record'),
            },
          } as never),
      } as never,
      alerts: { alert: () => void order.push('alert') },
    });
    const eventId = '0195f3a0-0000-7000-8000-0000000002e1';
    await alerter.handle({
      eventId,
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: {
        importId: '0195f3a0-0000-7000-8000-0000000002d9',
        collectingEntityId: '0195f3a0-0000-7000-8000-0000000002b1',
        flagged: 1,
        counts: { amountMismatch: 0, unknown: 1, missing: 0, duplicateLine: 0, nonPaymentEntry: 0 },
      },
    });
    expect(order).toEqual([`lock:receivables.settlement-alerter:${eventId}`, 'seen', 'alert', 'record']);
  });
});
