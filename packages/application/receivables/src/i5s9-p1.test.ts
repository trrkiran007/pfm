import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { ConvenienceFeeService } from './convenience-fees';
import { OnlinePaymentService } from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type { GatewayMonitor, PaymentGateway } from './ports';
import { ReceiptReprintService, RECEIPT_REPRINTS_PER_HOUR } from './receipt-reprints';
import {
  SETTLEMENT_UPLOADS_PER_HOUR,
  SettlementImportService,
  settlementUploadKeyOf,
  type SettlementFiles,
} from './settlements';
import { FakeReceivables, META, OTHER_PROPERTY, PROPERTY, TENANT, withCopyReceipt } from './testing';

/**
 * I5 slice 9, application (PAY-09, PAY-11, RCT-07, Q-12, OQ-08, OQ-99, BR-ACC-01, BR-ACC-02, NFR-07): the P1 use cases behind
 * their flags. With a flag off every route of its feature answers 404 FEATURE_DISABLED (the platform's flag-off code, as PRK-09)
 * after the permission check and before any transaction; the P0 paths do not read these flags' routes at all. The refusals
 * before any transaction (permission, shape, rate limits) are proved here; the writes, the matching over PostgreSQL and the
 * isolation are proved in the infrastructure and API suites. Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000e1';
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
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const idem = { key: 'k-s9-0001', requestHash: 'h1' };

function harness(opts: { allowed?: boolean; off?: string[] } = {}) {
  const fake = new FakeReceivables();
  for (const f of opts.off ?? []) fake.flagsOff.add(f);
  const calls = { limiter: [] as string[], files: 0, signs: 0, gateway: 0 };
  // Fix pass 2 (C7): the copy request reads its receipt before any limit, so the fake answers one rendered receipt.
  const { deps } = withCopyReceipt(
    {
      ...fake.deps(),
      numberLookups: {
        hit: async (key: string) => {
          calls.limiter.push(key);
          return { allowed: opts.allowed ?? true };
        },
      },
    },
    RECEIPT,
  );
  const gateway = new Proxy({} as PaymentGateway, {
    get: () => async () => {
      calls.gateway += 1;
      throw new Error('the gateway is not reached in these tests');
    },
  });
  const monitor: GatewayMonitor = { count: () => undefined, alert: () => undefined };
  const files: SettlementFiles = {
    presignUpload: async () => {
      calls.signs += 1;
      return { url: 'https://store.test/upload', fields: { key: 'k' }, expiresAt: '2026-11-28T10:10:00.000Z' };
    },
    read: async () => {
      calls.files += 1;
      return null;
    },
  };
  const parser = {
    parse: () => {
      throw new Error('not parsed in these tests');
    },
  };
  return {
    fake,
    calls,
    fees: new ConvenienceFeeService(deps),
    online: new OnlinePaymentService(deps, tokens, facts, gateway, monitor),
    // I5 slice 9 fix (C6): the unmatched alert leaves through the outbox, so the import takes no alert sink.
    settlements: new SettlementImportService(deps, files, parser),
    reprints: new ReceiptReprintService(deps, {
      putObject: async () => undefined,
      presignGet: async () => ({ url: 'https://store.test/get', expiresAt: '2026-11-28T10:10:00.000Z' }),
    }),
  };
}

describe('Q-12 / PAY-09 convenience fee settings behind pay.convenience_fee', () => {
  it('Q-12: with the flag off the settings answer FEATURE_DISABLED before any transaction', async () => {
    const { fake, fees } = harness({ off: ['pay.convenience_fee'] });
    const r = await fees.get(actor('TENANT_ADMIN'), PROPERTY, META);
    expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    const u = await fees.update(actor('TENANT_ADMIN'), PROPERTY, { card: undefined }, 1, META);
    expect(!u.ok && u.error.code).toBe('FEATURE_DISABLED');
    expect(fake.txRuns).toBe(0);
  });

  it.each(['FRONT_DESK', 'CONSUMER'] as const)(
    'BR-ACC-01: %s cannot read the fee settings (FORBIDDEN)',
    async (role) => {
      const { fake, fees } = harness();
      const r = await fees.get(actor(role), PROPERTY, META);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns).toBe(0);
    },
  );

  it.each(['ACCOUNTANT', 'AUDITOR', 'FRONT_DESK'] as const)(
    'OQ-110: %s cannot change the fee settings (FORBIDDEN)',
    async (role) => {
      const { fake, fees } = harness();
      const r = await fees.update(
        actor(role),
        PROPERTY,
        { card: { bearer: 'payer', fixedMinor: 100, percentBp: 0 } },
        1,
        META,
      );
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns).toBe(0);
    },
  );

  it('PAY-09: a change that names no method is refused before anything is written', async () => {
    const { fake, fees } = harness();
    const r = await fees.update(actor('TENANT_ADMIN'), PROPERTY, {}, 1, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.txRuns).toBe(0);
  });

  it('Q-12: the fee quote answers FEATURE_DISABLED with the flag off (the pay screen then shows no fee)', async () => {
    const { fake, online, calls } = harness({ off: ['pay.convenience_fee'] });
    const r = await online.quoteMyInvoice(
      actor('CONSUMER'),
      PROPERTY,
      INVOICE,
      { amountMinor: null, method: 'card' },
      META,
    );
    expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });

  it.each(['FRONT_DESK', 'AUDITOR'] as const)('BR-ACC-02: %s has no own payment grant to ask a quote', async (role) => {
    const { online } = harness();
    const r = await online.quoteMyInvoice(actor(role), PROPERTY, INVOICE, { amountMinor: null, method: null }, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('PAY-09: an order naming an unknown method is refused before any transaction or gateway call', async () => {
    const { fake, online, calls } = harness();
    const r = await online.createOrder(
      actor('ACCOUNTANT'),
      PROPERTY,
      { invoiceIds: [INVOICE], amountMinor: null, method: 'emi' as never },
      idem,
      META,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });
});

describe('Q-12 / PAY-11 settlement import behind pay.settlement_import', () => {
  const input = {
    uploadKey: settlementUploadKeyOf(TENANT, PROPERTY, UPLOAD),
    collectingEntityId: ENTITY,
    periodFrom: '2026-11-01',
    periodTo: '2026-11-07',
  };

  it('Q-12: with the flag off upload, import, list and read answer FEATURE_DISABLED before any transaction', async () => {
    const { fake, settlements, calls } = harness({ off: ['pay.settlement_import'] });
    const a = actor('ACCOUNTANT');
    const results = [
      await settlements.requestUpload(a, PROPERTY, META),
      await settlements.importReport(a, PROPERTY, input, META),
      await settlements.list(a, PROPERTY, { limit: 20, cursor: null }, META),
      await settlements.get(a, PROPERTY, UPLOAD, META),
      await settlements.lines(a, PROPERTY, UPLOAD, { limit: 20, cursor: null, outcome: null }, META),
    ];
    for (const r of results) expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(fake.txRuns).toBe(0);
    expect(calls.signs + calls.files).toBe(0);
  });

  it.each(['FRONT_DESK', 'CONSUMER', 'AUDITOR'] as const)(
    'BR-ACC-01: %s cannot import a report (FORBIDDEN)',
    async (role) => {
      const { fake, settlements, calls } = harness();
      const r = await settlements.importReport(actor(role), PROPERTY, input, META);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns + calls.files).toBe(0);
    },
  );

  it.each(['FRONT_DESK', 'CONSUMER'] as const)('BR-ACC-01: %s cannot list imports (FORBIDDEN)', async (role) => {
    const { settlements } = harness();
    const r = await settlements.list(actor(role), PROPERTY, { limit: 20, cursor: null }, META);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('PAY-11 / ADR-0008: an upload key not issued for this tenant and property is refused before the file is read', async () => {
    const { fake, settlements, calls } = harness();
    for (const uploadKey of [
      settlementUploadKeyOf(TENANT, OTHER_PROPERTY, UPLOAD),
      `receivables/${TENANT}/${PROPERTY}/instruments/${UPLOAD}`,
      `${settlementUploadKeyOf(TENANT, PROPERTY, UPLOAD)}/../x`,
      42,
    ]) {
      const r = await settlements.importReport(actor('ACCOUNTANT'), PROPERTY, { ...input, uploadKey } as never, META);
      expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    }
    expect(fake.txRuns + calls.files).toBe(0);
  });

  it.each([
    ['a period ending before it starts', { periodFrom: '2026-11-07', periodTo: '2026-11-01' }, 'periodTo'],
    ['a period longer than 31 days', { periodFrom: '2026-10-01', periodTo: '2026-11-07' }, 'periodTo'],
    ['a malformed date', { periodFrom: '2026-13-01' }, 'periodFrom'],
    ['a malformed entity id', { collectingEntityId: 'entity-1' }, 'collectingEntityId'],
  ])('PAY-11: %s is refused before the file is read', async (_label, over, field) => {
    const { settlements, calls } = harness();
    const r = await settlements.importReport(actor('ACCOUNTANT'), PROPERTY, { ...input, ...over } as never, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ field })]);
    expect(calls.files).toBe(0);
  });

  it('PAY-11: a key with nothing uploaded under it is refused (VALIDATION_FAILED uploadKey), nothing written', async () => {
    const { fake, settlements, calls } = harness();
    const r = await settlements.importReport(actor('ACCOUNTANT'), PROPERTY, input, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ field: 'uploadKey' })]);
    expect(calls.files).toBe(1);
    expect(fake.txRuns).toBe(0);
  });

  it('NFR-07: settlement uploads are limited per user; over the limit nothing is signed', async () => {
    const { settlements, calls } = harness({ allowed: false });
    const r = await settlements.requestUpload(actor('ACCOUNTANT'), PROPERTY, META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(!r.ok && r.error.details).toEqual([{ window: '1h', limit: SETTLEMENT_UPLOADS_PER_HOUR }]);
    expect(calls.signs).toBe(0);
    expect(calls.limiter).toEqual([`settlement-upload:${TENANT}:${USER}`]);
  });

  it('PAY-11 / ADR-0008: an upload key names the tenant, the property and a UUID only', async () => {
    const { settlements } = harness();
    const r = await settlements.requestUpload(actor('ACCOUNTANT'), PROPERTY, META);
    expect(r.ok && r.value.key).toMatch(
      new RegExp(
        `^receivables/${TENANT}/${PROPERTY}/settlements/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
      ),
    );
    expect(r.ok && r.value.contentType).toBe('text/csv');
  });
});

describe('Q-12 / RCT-07 receipt re-print and re-send behind rct.duplicate_reprint', () => {
  it('Q-12: with the flag off re-print, re-send, the list and the link answer FEATURE_DISABLED before any transaction', async () => {
    const { fake, reprints } = harness({ off: ['rct.duplicate_reprint'] });
    const a = actor('ACCOUNTANT');
    const results = [
      await reprints.request(a, PROPERTY, RECEIPT, 'print', META),
      await reprints.request(a, PROPERTY, RECEIPT, 'resend', META),
      await reprints.list(a, PROPERTY, RECEIPT, META),
      await reprints.pdf(a, PROPERTY, RECEIPT, UPLOAD, META),
    ];
    for (const r of results) expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(fake.txRuns).toBe(0);
  });

  // I5 slice 9 fix (owner ruling R3): a copy is `receipt.copy:create` (tenant admin, property manager, accountant, front desk);
  // the consumer and the auditor hold none (the auditor's refusal is in i5s9-fix.test.ts).
  it.each(['CONSUMER'] as const)('BR-ACC-01: %s cannot re-print or re-send (FORBIDDEN)', async (role) => {
    const { fake, reprints } = harness();
    for (const kind of ['print', 'resend'] as const) {
      const r = await reprints.request(actor(role), PROPERTY, RECEIPT, kind, META);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    }
    expect(fake.txRuns).toBe(0);
  });

  it('RCT-07: an unknown kind is refused', async () => {
    const { fake, reprints } = harness();
    const r = await reprints.request(actor('ACCOUNTANT'), PROPERTY, RECEIPT, 'fax' as never, META);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(fake.txRuns).toBe(0);
  });

  it('NFR-07: re-prints and re-sends share a per-user limit; over it nothing is written', async () => {
    const { fake, reprints, calls } = harness({ allowed: false });
    const r = await reprints.request(actor('FRONT_DESK'), PROPERTY, RECEIPT, 'resend', META);
    expect(!r.ok && r.error.code).toBe('RATE_LIMITED');
    expect(!r.ok && r.error.details).toEqual([{ window: '1h', limit: RECEIPT_REPRINTS_PER_HOUR }]);
    expect(calls.limiter).toEqual([`receipt-reprint:${TENANT}:${USER}`]);
    // Fix pass 2 (F1, F2): the receipt is read first, so one transaction opens; over the limit it aborts and writes nothing.
    expect(fake.txRuns).toBe(1);
  });
});
