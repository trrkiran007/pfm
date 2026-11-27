import { PaymentSettingsService } from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';
import { makeWorld, value } from './support/world';

/**
 * OQ-150 over PostgreSQL as ps_app with RLS (OQ-141, migration 0069, CLAUDE.md section 1.12): the online order validity window
 * is read and written through the payment settings, stored in `property_billing.online_order_validity_minutes`, the column the
 * slice 4 sweep reads. Synthetic data only.
 */
let db: TestDb;
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const stored = async (property: string) =>
  (
    await db.superPool.query<{ m: number; version: number }>(
      `SELECT online_order_validity_minutes AS m, version FROM receivables.property_billing WHERE property_id = $1`,
      [property],
    )
  ).rows[0];

describe('OQ-150 the order validity window through the payment settings', () => {
  it('OQ-150: a change is stored in online_order_validity_minutes, read back, and the window the sweep reads', async () => {
    const w = makeWorld(db, '2026-11-27T10:00:00');
    const property = w.property();
    const svc = new PaymentSettingsService(w.deps);
    const before = value(await svc.get(w.admin, property, w.meta));
    expect(before.onlineOrderValidityMinutes).toBe(1440);
    const saved = value(
      await svc.update(w.admin, property, { onlineOrderValidityMinutes: 45 }, before.version, w.meta),
    );
    expect(saved.onlineOrderValidityMinutes).toBe(45);
    expect(await stored(property)).toEqual({ m: 45, version: saved.version });
    expect(value(await svc.get(w.admin, property, w.meta)).onlineOrderValidityMinutes).toBe(45);
    const swept = await w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
      tx.paymentSettings.onlineOrderValidityMinutes(),
    );
    expect(swept).toBe(45);
  });

  it('OQ-150: another setting saved later keeps the stored window', async () => {
    const w = makeWorld(db, '2026-11-27T10:00:00');
    const property = w.property();
    const svc = new PaymentSettingsService(w.deps);
    const v1 = value(await svc.get(w.admin, property, w.meta));
    const v2 = value(await svc.update(w.admin, property, { onlineOrderValidityMinutes: 10_080 }, v1.version, w.meta));
    const v3 = value(await svc.update(w.admin, property, { backdateLimitDays: 10 }, v2.version, w.meta));
    expect(v3.onlineOrderValidityMinutes).toBe(10_080);
    expect((await stored(property))!.m).toBe(10_080);
  });

  it('OQ-150: the audit row of a change names the window before and after', async () => {
    const w = makeWorld(db, '2026-11-27T10:00:00');
    const property = w.property();
    const svc = new PaymentSettingsService(w.deps);
    const v1 = value(await svc.get(w.admin, property, w.meta));
    value(await svc.update(w.admin, property, { onlineOrderValidityMinutes: 60 }, v1.version, w.meta));
    const { rows } = await db.superPool.query<{ before: Record<string, unknown>; after: Record<string, unknown> }>(
      `SELECT before, after FROM audit.audit_log
        WHERE property_id = $1 AND action = 'receivables.payment_settings.updated'`,
      [property],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]!.before).toMatchObject({ onlineOrderValidityMinutes: 1440 });
    expect(rows[0]!.after).toMatchObject({ onlineOrderValidityMinutes: 60 });
  });
});
