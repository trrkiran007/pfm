import {
  BookingSettlement,
  GatewayCredentialService,
  OnlinePaymentService,
  type GatewayMonitor,
} from '@propsquare/application-receivables';
import { BookingCheckout } from '@propsquare/application-receivables/public';
import { OnlinePaymentSystemEntry } from '@propsquare/application-receivables/system-entry';
import { FakePaymentGateway, ReceiptTokenVault, ReceivablesGatewayVault } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerDb, type WorkerDb } from './support/db';
import {
  expectLedgerMatchesCache,
  fakeParties,
  flat,
  receivablesDepsFor,
  seedBilling,
  TEST_RECEIVABLES_KEK,
} from './support/receivables';

/**
 * I6 slice 4 fix pass F6 (OQ-240, OQ-141, ADR-0011 addendum C, ADR-0006 steps 3 and 5) in the worker over PostgreSQL as ps_app:
 * a booking order opened under the entity in force fails at the end of its window (the sweep); the collecting entity then
 * changes; the late capture (failed -> success) still posts under the order's entity with its whole lot reserved for the booking
 * and is alerted (receivables_booking_capture_entity_changed), never refused or retried; the confirmation then settles from the
 * snapshot kept with the order, under the snapshot's entity (paid from the reserved lot). Never thrown or refused.
 * Synthetic values only; the fake gateway.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-WORKER-240';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const rows = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await db.superPool.query(text, params)).rows as T[];

describe('OQ-240 / F6 a booking capture after a collecting entity change (the OQ-141 late capture path)', () => {
  it('OQ-240: the failed order captured late posts under its own entity, reserved for the booking and alerted; the settlement has an explicit outcome and never throws', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const unit = ids.next();
    const booking = ids.next();
    let now = new Date('2026-11-27T04:30:00.000Z');
    const clock = { now: () => now };
    const fakes = fakeParties([
      {
        tenantId,
        propertyId,
        timezone: 'Asia/Kolkata',
        units: [flat(unit, ids.next(), ids.next())],
        occupants: {},
        members: [],
      },
    ]);
    const { entityId } = await seedBilling(db, {
      tenantId,
      propertyId,
      invoiceDay: 1,
      runMode: 'auto_post',
      units: [],
    });
    const [head] = await rows<{ id: string }>(`SELECT id FROM receivables.charge_head WHERE property_id = $1 LIMIT 1`, [
      propertyId,
    ]);
    const deps = {
      ...receivablesDepsFor(db, clock, fakes),
      gatewaySecrets: new ReceivablesGatewayVault(TEST_RECEIVABLES_KEK),
      flags: { isEnabled: async () => false },
    };
    const actor = (role: 'TENANT_ADMIN' | 'CONSUMER'): Actor => ({
      userId: ids.next(),
      sessionId: ids.next(),
      isPlatformAdmin: false,
      activeTenantId: tenantId,
      activePropertyId: propertyId,
      grants: [{ role, tenantId, propertyId: role === 'TENANT_ADMIN' ? null : propertyId }],
    });
    const meta = { requestId: ids.next(), ip: '203.0.113.24', userAgent: null };
    const put = (await new GatewayCredentialService(deps).put(
      actor('TENANT_ADMIN'),
      propertyId,
      entityId,
      {
        keyId: 'rzp_test_SYNTHWRK240',
        keySecret: 'SYNTH-KEY-SECRET-WRK-240',
        webhookSecret: WEBHOOK_SECRET,
        idempotency: { key: `w-${ids.next()}`, requestHash: ids.next() },
      },
      meta,
    )) as { ok: true; value: { body: { credentialId: string } } };
    const credentialId = put.value.body.credentialId;
    const gateway = new FakePaymentGateway(deps.gatewaySecrets);
    const alerts: string[] = [];
    const monitor: GatewayMonitor = { count: () => undefined, alert: (n) => void alerts.push(n) };
    const tokens = new ReceiptTokenVault(TEST_RECEIVABLES_KEK);
    const svc = new OnlinePaymentService(
      deps,
      tokens,
      { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>([unit]) }) },
      gateway,
      monitor,
    );
    const charge = {
      chargeHeadId: head!.id,
      taxRateBp: 0,
      hsnSac: '999652',
      lineDescription: 'Amenity booking',
      roundOffEnabled: true,
      collectingEntityId: entityId,
      feeMinor: 150_000n,
      taxMinor: 0n,
      depositMinor: 0n,
      roundOffMinor: 0n,
      totalMinor: 150_000n,
    };
    const opened = await new BookingCheckout(svc).openOrder(
      {
        tenantId,
        propertyId,
        timezone: 'Asia/Kolkata',
        bookingId: booking,
        party: { kind: 'unit', id: unit },
        amountMinor: 150_000n,
        collectingEntityId: entityId,
        openedBy: 'consumer',
        method: null,
        expectedConvenienceFeeMinor: null,
        actor: actor('CONSUMER'),
        meta,
      },
      { charge },
    );
    expect(opened.ok, JSON.stringify(!opened.ok && opened.error)).toBe(true);
    if (!opened.ok) return;
    const paymentId = opened.value.paymentId;

    // OQ-141: the order fails at the end of its window (no capture yet).
    now = new Date('2026-11-28T04:30:00.000Z');
    const system = new OnlinePaymentSystemEntry(deps, tokens, gateway, monitor);
    expect(await system.sweepTenant(tenantId, 'sweep-240')).toMatchObject({ failed: 1 });
    // The collecting entity changes from tomorrow (property-local), with its own invoice series.
    const successor = ids.next();
    await db.superPool.query(`UPDATE receivables.collecting_entity SET effective_to = '2026-11-29' WHERE id = $1`, [
      entityId,
    ]);
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, tax_registration, effective_from,
         account_last4, wrapped_dek, bank_sealed)
       VALUES ($1,$2,$3,'Worker Successor Trust',NULL,'2026-11-29','4321','\\x00','\\x00')`,
      [successor, tenantId, propertyId],
    );
    await db.superPool.query(
      `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
       VALUES ($1,$2,$3,$4,'invoice',2026,'SUC')`,
      [ids.next(), tenantId, propertyId, successor],
    );
    now = new Date('2026-11-29T04:30:00.000Z');

    // OQ-141 / OQ-240: the late capture (failed -> success) under the order's entity.
    const paid = await gateway.checkout(opened.value.orderId);
    const d = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const answer = await svc.handleWebhook(
      { tenantId, credentialId, rawBody: d.rawBody, signature: d.signature, eventId: d.eventId },
      meta,
    );
    expect(answer.ok, JSON.stringify(!answer.ok && answer.error)).toBe(true);
    const [p] = await rows<{ state: string; entity: string; account: string }>(
      `SELECT state, collecting_entity_id AS entity, account_id AS account FROM receivables.payment WHERE id = $1`,
      [paymentId],
    );
    expect(p).toMatchObject({ state: 'success', entity: entityId });
    expect(alerts).toContain('receivables_booking_capture_entity_changed');
    const [reserved] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.advance_reservation WHERE booking_id = $1 AND payment_id = $2 AND kind = 'reserve'`,
      [booking, paymentId],
    );
    expect(reserved!.n).toBe('1');

    // ADR-0006 step 5: the confirmation settles from the snapshot under the snapshot's entity.
    const settlement = new BookingSettlement(deps, tokens, monitor);
    const outcome = await settlement.handle({
      eventId: ids.next(),
      eventType: 'bookings.booking.confirmed.v1',
      tenantId,
      propertyId,
      payload: {
        bookingId: booking,
        accountId: p!.account,
        paymentOption: 'online',
        chargeHeadId: head!.id,
        taxRateBp: 0,
        feeMinor: '150000',
        taxMinor: '0',
        roundOffMinor: '0',
        depositMinor: '0',
      },
    });
    const invoices = await rows<{ entity: string; status: string }>(
      `SELECT collecting_entity_id AS entity, status FROM receivables.invoice WHERE booking_reference = $1`,
      [booking],
    );
    const [kept] = await rows<{ settlement: string; reason: string | null }>(
      `SELECT settlement, settlement_reason AS reason FROM receivables.booking_charge WHERE booking_id = $1`,
      [booking],
    );
    // Observed and pinned: the invoice posts under the snapshot's (the order's) entity, paid from the reserved lot.
    expect(outcome).toBe('invoiced');
    expect(invoices).toEqual([{ entity: entityId, status: 'paid' }]);
    expect(kept!.settlement).toBe('invoiced');
    await expectLedgerMatchesCache(db, [propertyId]);
  });
});
