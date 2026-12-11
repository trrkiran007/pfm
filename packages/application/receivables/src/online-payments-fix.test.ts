import type { NotificationRequest } from '@propsquare/application-kernel';
import { describe, expect, it } from 'vitest';
import { GATEWAY_EVENT_RECEIVED } from './events';
import { PAYMENT_PAID_MEANWHILE_TEMPLATE, ReceivablesNotifier } from './notifier';
import {
  OnlinePaymentService,
  WEBHOOK_SOURCE_FAILURES_PER_MINUTE,
  WEBHOOK_UNKNOWN_CREDENTIAL_METRIC,
  WEBHOOK_VERIFICATION_FAILED_ALERT,
  WEBHOOK_VERIFICATION_FAILED_METRIC,
  WEBHOOKS_PER_MINUTE,
} from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type {
  AccountRow,
  GatewayCredentialRow,
  GatewayMonitor,
  GatewayWebhookReading,
  PaymentGateway,
  PaymentRow,
  ReceivablesUnitOfWork,
} from './ports';
import { FakeReceivables, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 4 fix pass, application (OQ-143, OQ-145, PAY-03, NFR-07, NFR-08, NFR-13; ADR-0016 as reworked): the webhook route names
 * its tenant, so the credential is one lookup under that tenant's RLS (no ps_system scan, no tenant-status filter). An unknown
 * tenant or credential is 404 under a per-source limit and counted; a bad signature writes no row (metric and alert) and is
 * limited per source; only a correctly signed delivery counts against the credential's limit. The paid-meanwhile notice goes
 * to the account's primary billing contact and to the staff member who opened the order. Synthetic values only.
 */
const CREDENTIAL = '0195f3a0-0000-7000-8000-0000000000c9';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000a9';
const UNIT = '0195f3a0-0000-7000-8000-0000000000b1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b2';
const STAFF = '0195f3a0-0000-7000-8000-0000000000a1';
const META = { requestId: 'req-fix-0001', ip: '203.0.113.7', userAgent: null };
const tokens: ReceiptTokenIssuer = {
  issue: async () => ({ hmac: Uint8Array.of(1), hmacKeyVersion: 1, sealed: Uint8Array.of(2), sealKeyVersion: 1 }),
};
const facts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const credentialRow: GatewayCredentialRow = {
  id: CREDENTIAL,
  collectingEntityId: '0195f3a0-0000-7000-8000-0000000000e9',
  provider: 'razorpay',
  keyId: 'rzp_test_SYNTH0001',
  kekVersion: 1,
  wrappedDek: Uint8Array.of(1),
  keySecretSealed: Uint8Array.of(2),
  webhookSecretSealed: Uint8Array.of(3),
  status: 'live',
  replacedBy: null,
  updatedAt: new Date('2026-11-27T00:00:00.000Z'),
  version: 1,
};

function service(opts: { credential?: boolean; valid?: boolean; allowed?: (key: string) => boolean } = {}) {
  const fake = new FakeReceivables();
  const calls = {
    lookups: [] as string[],
    readWebhook: 0,
    otherGateway: 0,
    limiter: [] as string[],
    counts: [] as string[],
    alerts: [] as string[],
  };
  const reading: GatewayWebhookReading =
    opts.valid === false
      ? { valid: false, payloadHash: 'a'.repeat(64) }
      : { valid: true, payloadHash: 'b'.repeat(64), event: null };
  const gateway = new Proxy({} as PaymentGateway, {
    get: (_t, name) =>
      name === 'readWebhook'
        ? async () => {
            calls.readWebhook += 1;
            return reading;
          }
        : async () => {
            calls.otherGateway += 1;
            throw new Error('not reached');
          },
  });
  const monitor: GatewayMonitor = {
    count: (m) => void calls.counts.push(m),
    alert: (a) => void calls.alerts.push(a),
  };
  const base = fake.deps();
  const uow: ReceivablesUnitOfWork = {
    ...base.uow,
    gatewayCredentialInTenant: async (tenantId: string, credentialId: string) => {
      calls.lookups.push(`${tenantId}:${credentialId}`);
      return opts.credential === false ? null : { propertyId: PROPERTY, credential: credentialRow };
    },
  };
  const deps = {
    ...base,
    uow,
    numberLookups: {
      hit: async (key: string) => {
        calls.limiter.push(key);
        return { allowed: opts.allowed ? opts.allowed(key) : true };
      },
    },
  };
  return { fake, calls, svc: new OnlinePaymentService(deps, tokens, facts, gateway, monitor) };
}

const delivery = (tenantId = TENANT, credentialId = CREDENTIAL) => ({
  tenantId,
  credentialId,
  rawBody: new TextEncoder().encode('{}'),
  signature: 'a'.repeat(64),
  eventId: 'evt_SYNTH0000000001',
});

describe('OQ-143 / NFR-08 the webhook names its tenant: one lookup under that tenant’s RLS', () => {
  it('OQ-143: a tenant or credential id that is not a UUID is NOT_FOUND under the per-source limit; nothing is looked up', async () => {
    for (const d of [delivery('../../etc'), delivery(TENANT, 'nope')]) {
      const { fake, calls, svc } = service();
      const r = await svc.handleWebhook(d, META);
      expect(!r.ok && r.error.code).toBe('NOT_FOUND');
      expect(calls.lookups).toEqual([]);
      expect(calls.limiter).toEqual([`webhook-source:${META.ip}`]);
      expect(fake.txRuns).toBe(0);
    }
  });

  it('OQ-143 / NFR-13: an unknown credential in the named tenant is NOT_FOUND, counted, limited per source; no transaction', async () => {
    const { fake, calls, svc } = service({ credential: false });
    const r = await svc.handleWebhook(delivery(), META);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(calls.lookups).toEqual([`${TENANT}:${CREDENTIAL}`]);
    expect(calls.counts).toEqual([WEBHOOK_UNKNOWN_CREDENTIAL_METRIC]);
    expect(calls.limiter).toEqual([`webhook-source:${META.ip}`]);
    expect(calls.readWebhook + calls.otherGateway).toBe(0);
    expect(fake.txRuns).toBe(0);
  });

  it('NFR-07: unknown deliveries from one source over its limit are RATE_LIMITED', async () => {
    const { svc } = service({ credential: false, allowed: (k) => !k.startsWith('webhook-source:') });
    const r = await svc.handleWebhook(delivery(), META);
    expect(!r.ok && r.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: [{ window: '1m', limit: WEBHOOK_SOURCE_FAILURES_PER_MINUTE }],
    });
  });

  it('m4 / NFR-13: a bad signature writes no row (no transaction), is counted and alerted, and never touches the credential limit', async () => {
    const { fake, calls, svc } = service({ valid: false });
    const r = await svc.handleWebhook(delivery(), META);
    expect(!r.ok && r.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(fake.txRuns).toBe(0);
    expect(calls.counts).toEqual([WEBHOOK_VERIFICATION_FAILED_METRIC]);
    expect(calls.alerts).toEqual([WEBHOOK_VERIFICATION_FAILED_ALERT]);
    expect(calls.limiter).toEqual([`webhook-source:${META.ip}`]);
  });

  it('OQ-143 / NFR-07: only a correctly signed delivery counts against the credential’s limit; over it is RATE_LIMITED', async () => {
    const { fake, calls, svc } = service({ allowed: (k) => !k.startsWith('webhook:') });
    const r = await svc.handleWebhook(delivery(), META);
    expect(!r.ok && r.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: [{ window: '1m', limit: WEBHOOKS_PER_MINUTE }],
    });
    expect(calls.readWebhook).toBe(1);
    expect(calls.limiter).toEqual([`webhook:${CREDENTIAL}`]);
    expect(fake.txRuns).toBe(0);
  });

  it('OQ-143: the stored event leaves through the outbox as receivables.gateway-event.received.v1', () => {
    expect(GATEWAY_EVENT_RECEIVED).toBe('receivables.gateway-event.received.v1');
  });
});

describe('OQ-145 / BR-PAY-03 the paid-meanwhile notice: the primary billing contact and the staff opener', () => {
  function notifier(payment: Partial<PaymentRow>, account: Partial<AccountRow>, occupant: string | null) {
    const sent: NotificationRequest[] = [];
    const inbox = new Set<string>();
    const asked: string[][] = [];
    const uow = {
      run: async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          // I7 slice 3 (OQ-342): notices are requested through the unit of work.
          notifications: { request: async (r: NotificationRequest) => void sent.push(r) },
          inbox: {
            seen: async (c: string, id: string) => inbox.has(`${c}|${id}`),
            record: async (c: string, id: string) => void inbox.add(`${c}|${id}`),
          },
          payments: {
            get: async () => ({ id: PAYMENT, accountId: ACCOUNT, recordedBy: STAFF, ...payment }) as PaymentRow,
          },
          accounts: {
            get: async () => ({ id: ACCOUNT, unitId: null, memberId: null, ...account }) as AccountRow,
          },
        }),
    } as unknown as ReceivablesUnitOfWork;
    const n = new ReceivablesNotifier({
      uow,
      contacts: {
        primaryOccupants: async (_t, _p, unitIds) => {
          asked.push([...unitIds]);
          return occupant ? [{ unitId: unitIds[0]!, memberId: occupant }] : [];
        },
      },
      clock: { now: () => new Date('2026-11-27T10:00:00.000Z') },
    });
    return { n, sent, asked };
  }
  const input = (eventId = 'e-1') => ({
    eventId,
    tenantId: TENANT,
    propertyId: PROPERTY,
    payload: { paymentId: PAYMENT, channel: 'online' as const, advanceMinor: '118000' },
  });

  it('OQ-145: a staff order on a unit account tells the unit’s primary occupant and the staff opener, each once', async () => {
    const { n, sent, asked } = notifier({ openedBy: 'staff' }, { unitId: UNIT }, MEMBER);
    expect(await n.handlePaymentSucceeded(input())).toBe('sent');
    expect(asked).toEqual([[UNIT]]);
    const data = { paymentId: PAYMENT, advanceMinor: '118000' };
    expect(sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        recipient: { memberId: MEMBER },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data,
        idempotencyKey: 'e-1:billing-contact',
      },
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        recipient: { userId: STAFF },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data,
        idempotencyKey: 'e-1:opener',
      },
    ]);
  });

  it('OQ-145: a consumer’s own order tells the billing contact (the member of a member account) and nobody else', async () => {
    const { n, sent, asked } = notifier({ openedBy: 'consumer' }, { memberId: MEMBER }, null);
    expect(await n.handlePaymentSucceeded(input('e-2'))).toBe('sent');
    expect(asked).toEqual([]);
    expect(sent.map((s) => s.recipient)).toEqual([{ memberId: MEMBER }]);
  });

  it('OQ-145: a vacant unit and a consumer opener: nobody to tell (recorded once)', async () => {
    const { n, sent } = notifier({ openedBy: 'consumer' }, { unitId: UNIT }, null);
    expect(await n.handlePaymentSucceeded(input('e-3'))).toBe('no_recipient');
    expect(await n.handlePaymentSucceeded(input('e-3'))).toBe('duplicate');
    expect(sent).toEqual([]);
  });
});
