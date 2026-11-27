import type { NotificationRequest } from '@propsquare/application-kernel';
import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { PAYMENT_FAILED, PAYMENT_SUCCEEDED } from './events';
import { PAYMENT_PAID_MEANWHILE_TEMPLATE, ReceivablesNotifier } from './notifier';
import {
  GATEWAY_WEBHOOK_CONSUMER,
  OnlinePaymentErrorCodes,
  OnlinePaymentService,
  WEBHOOKS_PER_MINUTE,
} from './online-payments';
import type { ReceiptTokenIssuer } from './payments';
import type {
  GatewayMonitor,
  PaymentGateway,
  PaymentRow,
  ReceivablesUnitOfWork,
  WebhookCredentialResolver,
} from './ports';
import { FakeReceivables, META, PROPERTY, TENANT } from './testing';

/**
 * I5 slice 4, application (PAY-01, PAY-03, BR-PAY-02, BR-PAY-03, BR-ACC-01, BR-ACC-02, OQ-105, OQ-110, NFR-07, NFR-08, NFR-13):
 * the refusals the online use cases give before any transaction or gateway call (permission, shape, rate limits, an unknown
 * credential), and the payer's notice when an online payment became advance. The postings, the webhook application and the
 * isolation are proved over PostgreSQL (infrastructure and API suites). Synthetic values only.
 */
const USER = '0195f3a0-0000-7000-8000-0000000000a1';
const INVOICE = '0195f3a0-0000-7000-8000-0000000000e1';
const PAYMENT = '0195f3a0-0000-7000-8000-0000000000d1';
const CREDENTIAL = '0195f3a0-0000-7000-8000-0000000000c9';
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
const idem = { key: 'k-online-0001', requestHash: 'h1' };

function service(opts: { allowed?: boolean; resolved?: boolean } = {}) {
  const fake = new FakeReceivables();
  const calls = { gateway: 0, resolver: 0, limiter: [] as string[], counts: [] as string[], alerts: [] as string[] };
  const gateway = new Proxy({} as PaymentGateway, {
    get: () => async () => {
      calls.gateway += 1;
      throw new Error('the gateway is not reached in these tests');
    },
  });
  const resolver: WebhookCredentialResolver = {
    resolve: async () => {
      calls.resolver += 1;
      return opts.resolved ? { tenantId: TENANT, propertyId: PROPERTY, collectingEntityId: CREDENTIAL } : null;
    },
  };
  const monitor: GatewayMonitor = {
    count: (m) => void calls.counts.push(m),
    alert: (a) => void calls.alerts.push(a),
  };
  const deps = {
    ...fake.deps(),
    numberLookups: {
      hit: async (key: string) => {
        calls.limiter.push(key);
        return { allowed: opts.allowed ?? true };
      },
    },
  };
  return { fake, calls, svc: new OnlinePaymentService(deps, tokens, facts, gateway, resolver, monitor) };
}

describe('PAY-01 / OQ-110 / OQ-105 who may open an online order (refused before any transaction or gateway call)', () => {
  it.each(['FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const)(
    'OQ-105 / BR-ACC-01: %s cannot open a staff online order (FORBIDDEN)',
    async (role) => {
      const { fake, calls, svc } = service();
      const r = await svc.createOrder(actor(role), PROPERTY, { invoiceIds: [INVOICE], amountMinor: null }, idem, META);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns).toBe(0);
      expect(calls.gateway).toBe(0);
    },
  );

  it.each(['FRONT_DESK', 'AUDITOR'] as const)(
    'BR-ACC-02: %s has no own payment grant, so cannot pay an invoice under /me (FORBIDDEN)',
    async (role) => {
      const { fake, svc } = service();
      const r = await svc.payMyInvoice(actor(role), PROPERTY, INVOICE, { amountMinor: null }, idem, META);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns).toBe(0);
    },
  );

  it('PAY-01: invoiceIds that are not invoice ids are VALIDATION_FAILED before any transaction', async () => {
    const { fake, calls, svc } = service();
    for (const invoiceIds of [['not-an-id'], [42 as unknown as string]]) {
      const r = await svc.createOrder(actor('ACCOUNTANT'), PROPERTY, { invoiceIds, amountMinor: null }, idem, META);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'invoiceIds' }] });
    }
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });

  it('NFR-07: the per-user order limit answers RATE_LIMITED before any transaction or gateway call', async () => {
    const { fake, calls, svc } = service({ allowed: false });
    const r = await svc.createOrder(
      actor('ACCOUNTANT'),
      PROPERTY,
      { invoiceIds: [INVOICE], amountMinor: null },
      idem,
      META,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('RATE_LIMITED');
    expect(calls.limiter).toEqual([`online-order:${TENANT}:${USER}`]);
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });
});

describe('PAY-03 server verification: the refusals before any transaction or gateway call', () => {
  it('PAY-03: a gatewayPaymentId that is not a gateway id, or a malformed signature, is VALIDATION_FAILED', async () => {
    const { fake, calls, svc } = service();
    for (const [input, field] of [
      [{ gatewayPaymentId: 'nope' }, 'gatewayPaymentId'],
      [{ gatewayPaymentId: 7 }, 'gatewayPaymentId'],
      [{ gatewayPaymentId: 'pay_SYNTH0000000001', signature: 'xyz' }, 'signature'],
    ] as const) {
      const r = await svc.verify(actor('ACCOUNTANT'), PROPERTY, PAYMENT, input, idem, META);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field }] });
    }
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });

  it.each(['FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const)(
    'BR-ACC-01: %s cannot verify a payment on the staff route (FORBIDDEN)',
    async (role) => {
      const { fake, svc } = service();
      const r = await svc.verify(
        actor(role),
        PROPERTY,
        PAYMENT,
        { gatewayPaymentId: 'pay_SYNTH0000000001' },
        idem,
        META,
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
      expect(fake.txRuns).toBe(0);
    },
  );

  it('NFR-07: the per-user verification limit answers RATE_LIMITED before any transaction or gateway call', async () => {
    const { fake, calls, svc } = service({ allowed: false });
    const r = await svc.verify(
      actor('ACCOUNTANT'),
      PROPERTY,
      PAYMENT,
      { gatewayPaymentId: 'pay_SYNTH0000000001' },
      idem,
      META,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('RATE_LIMITED');
    expect(calls.limiter).toEqual([`online-verify:${TENANT}:${USER}`]);
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });
});

describe('PAY-03 / NFR-08 the webhook before any tenant transaction', () => {
  const delivery = (credentialId = CREDENTIAL) => ({
    credentialId,
    rawBody: new TextEncoder().encode('{}'),
    signature: 'a'.repeat(64),
    eventId: 'evt_SYNTH0000000001',
  });

  it('NFR-08: a credential id that is not a UUID is NOT_FOUND; nothing is resolved, opened or called', async () => {
    const { fake, calls, svc } = service({ resolved: true });
    const r = await svc.handleWebhook(delivery('../../etc'), META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(calls.resolver).toBe(0);
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });

  it('NFR-08: an unknown credential is NOT_FOUND; no tenant transaction opens and the gateway adapter is not called', async () => {
    const { fake, calls, svc } = service({ resolved: false });
    const r = await svc.handleWebhook(delivery(), META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(calls.resolver).toBe(1);
    expect(fake.txRuns).toBe(0);
    expect(calls.gateway).toBe(0);
  });

  it('NFR-07: the per-credential webhook limit answers RATE_LIMITED before the credential is resolved', async () => {
    const { calls, svc } = service({ allowed: false, resolved: true });
    const r = await svc.handleWebhook(delivery(), META);
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.error).toMatchObject({ code: 'RATE_LIMITED', details: [{ window: '1m', limit: WEBHOOKS_PER_MINUTE }] });
    expect(calls.limiter).toEqual([`webhook:${CREDENTIAL}`]);
    expect(calls.resolver).toBe(0);
  });

  it('PAY-03: the stable codes and the inbox consumer of the webhook are fixed', () => {
    expect(OnlinePaymentErrorCodes).toEqual({
      GATEWAY_NOT_CONFIGURED: 'GATEWAY_NOT_CONFIGURED',
      GATEWAY_UNAVAILABLE: 'GATEWAY_UNAVAILABLE',
      WEBHOOK_SIGNATURE_INVALID: 'WEBHOOK_SIGNATURE_INVALID',
    });
    expect(GATEWAY_WEBHOOK_CONSUMER).toBe('receivables.gateway-webhook');
    expect(PAYMENT_FAILED).toBe('receivables.payment.failed.v1');
  });
});

describe('BR-PAY-03 the payer is told when an online payment became advance (notification port fake, OQ-12)', () => {
  function notifier(payment: Partial<PaymentRow> | null) {
    const sent: NotificationRequest[] = [];
    const inbox = new Set<string>();
    const uow = {
      run: async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          inbox: {
            seen: async (c: string, id: string) => inbox.has(`${c}|${id}`),
            record: async (c: string, id: string) => void inbox.add(`${c}|${id}`),
          },
          payments: {
            get: async () => (payment ? ({ id: PAYMENT, recordedBy: USER, ...payment } as PaymentRow) : null),
          },
        }),
    } as unknown as ReceivablesUnitOfWork;
    const n = new ReceivablesNotifier({
      uow,
      notifications: { send: async (r) => (sent.push(r), { outcome: 'sent' }) as never },
    });
    return { n, sent, inbox };
  }
  const input = (channel: 'online' | 'offline', advanceMinor: string, eventId = 'e-1') => ({
    eventId,
    tenantId: TENANT,
    propertyId: PROPERTY,
    payload: { paymentId: PAYMENT, channel, advanceMinor },
  });

  it('BR-PAY-03: the notifier subscribes to payment.succeeded.v1 besides invoice.posted.v1', () => {
    expect(ReceivablesNotifier.eventTypes).toContain(PAYMENT_SUCCEEDED);
  });

  it('BR-PAY-03: an online payment with advance tells the user who opened the order, with ids and paise only', async () => {
    const { n, sent } = notifier({});
    expect(await n.handlePaymentSucceeded(input('online', '118000'))).toBe('sent');
    expect(sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        recipient: { userId: USER },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data: { paymentId: PAYMENT, advanceMinor: '118000' },
        idempotencyKey: 'e-1',
      },
    ]);
  });

  it('BR-PAY-03: an online payment fully applied, or an offline overpayment, sends nothing (recorded once in the inbox)', async () => {
    const { n, sent, inbox } = notifier({});
    expect(await n.handlePaymentSucceeded(input('online', '0', 'e-2'))).toBe('not_paid_meanwhile');
    expect(await n.handlePaymentSucceeded(input('offline', '5000', 'e-3'))).toBe('not_paid_meanwhile');
    expect(sent).toEqual([]);
    expect(inbox.size).toBe(2);
  });

  it('ADR-0006: a repeated delivery of the event sends nothing more', async () => {
    const { n, sent } = notifier({});
    await n.handlePaymentSucceeded(input('online', '118000', 'e-4'));
    expect(await n.handlePaymentSucceeded(input('online', '118000', 'e-4'))).toBe('duplicate');
    expect(sent).toHaveLength(1);
  });
});
