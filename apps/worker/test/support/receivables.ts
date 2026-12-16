import type {
  BillingParties,
  FeatureFlags,
  MemberRef,
  ModuleReader,
  PropertyDirectory,
  ReceivablesDeps,
  ReceivablesTx,
  ReceivablesUnitOfWork,
  UnitRef,
} from '@propsquare/application-receivables';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { PgAccessDenialLog } from '@propsquare/infrastructure-audit';
import { PgReceivablesUnitOfWork, ReceivablesBankVault } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { createHash } from 'node:crypto';
import type { WorkerDb } from './db';

/**
 * I4 slice 6 worker tests: the receivables database is real (RLS, the ledger, the runs, the outbox); the published queries
 * of the other contexts (tenancy, property-registry, residency) are faked at their boundary, as the worker tests fake the
 * tenancy lookup (support/deps.ts). Every fake answers only for the tenant it was given, so a cross-tenant read is visible.
 */

export const TEST_RECEIVABLES_KEK = Buffer.alloc(32, 9);
/** m13: the web base the test renders deep links on (the WEB_BASE_URL default). */
export const TEST_WEB_BASE_URL = 'http://localhost:3001';

export interface FakeProperty {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly timezone: string;
  readonly archived?: boolean;
  /** m13: the property's name, as the directory publishes it (a statement shows it). */
  readonly name?: string;
  readonly units: readonly UnitRef[];
  /** unit id to the member who is its primary occupant (A6). */
  readonly occupants?: Readonly<Record<string, string>>;
  readonly members?: readonly MemberRef[];
}

/** The published facts of the fake contexts, for every property the test seeds. */
export function fakeParties(properties: readonly FakeProperty[]) {
  const ofTenant = (t: string, p: string) => properties.find((x) => x.tenantId === t && x.propertyId === p);
  const parties: BillingParties = {
    allUnits: async (t, p) => [...(ofTenant(t, p)?.units ?? [])],
    units: async (t, p, ids) => (ofTenant(t, p)?.units ?? []).filter((u) => ids.includes(u.id)),
    primaryOccupants: async (t, p, unitIds) => {
      const occ = ofTenant(t, p)?.occupants ?? {};
      return unitIds.filter((u) => occ[u]).map((u) => ({ unitId: u, memberId: occ[u] as string }));
    },
    members: async (t, p, ids) => (ofTenant(t, p)?.members ?? []).filter((m) => ids.includes(m.id)),
    billableMembers: async (t, p) => (ofTenant(t, p)?.members ?? []).filter((m) => m.status !== 'archived'),
    templateChargeHeads: async () => [],
    existingUnitIds: async (t, p, ids) => (ofTenant(t, p)?.units ?? []).map((u) => u.id).filter((u) => ids.includes(u)),
    structureNodeIds: async (t, p, ids) =>
      ids.filter((id) => (ofTenant(t, p)?.units ?? []).some((u) => u.ancestry.includes(id))),
    unitTypeIds: async (t, p, ids) =>
      ids.filter((id) => (ofTenant(t, p)?.units ?? []).some((u) => u.unitTypeId === id)),
    parkingAllotments: async () => [],
  };
  const directory: PropertyDirectory = {
    find: async (t, p) => {
      const f = ofTenant(t, p);
      return f ? { timezone: f.timezone, archived: f.archived === true, name: f.name ?? 'Green Meadows' } : null;
    },
  };
  const modules: ModuleReader = { isEnabled: async (t, p) => ofTenant(t, p) !== undefined };
  const flags: FeatureFlags = { isEnabled: async () => false };
  return { parties, directory, modules, flags };
}

/** A unit of the fake registry: vacant, a flat of area 1000 hundredths of a square foot, under one tower. */
export function flat(id: string, tower: string, unitTypeId: string, code = `U-${id.slice(-6)}`): UnitRef {
  return {
    id,
    code,
    status: 'vacant',
    isParkingSpace: false,
    unitTypeId,
    areaX100: 100000n,
    areaUom: 'sqft',
    ancestry: [tower],
  };
}

/** The receivables deps the scheduler and the poster take, over the migrated database with a simulated clock. */
export function receivablesDepsFor(db: WorkerDb, clock: Clock, fakes: ReturnType<typeof fakeParties>): ReceivablesDeps {
  const ids = new UuidV7Generator();
  const infra = { pool: db.appPool, kek: TEST_RECEIVABLES_KEK, ids, clock };
  return {
    digest: (text) => createHash('sha256').update(text).digest('hex'),
    uow: new PgReceivablesUnitOfWork(infra),
    denials: new PgAccessDenialLog(db.appPool, { kek: Buffer.alloc(32, 7), ids, clock }),
    ids,
    clock,
    properties: fakes.directory,
    modules: fakes.modules,
    bank: new ReceivablesBankVault(TEST_RECEIVABLES_KEK),
    flags: fakes.flags,
    parties: fakes.parties,
    numberLookups: { hit: async () => ({ allowed: true }) },
  };
}

export interface SeedProperty {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly invoiceDay: number;
  readonly runMode: 'wait_for_approval' | 'auto_post';
  readonly units: readonly string[];
  readonly amountMinor?: number;
  readonly entityFrom?: string;
  /** The invoice prefix of the property's first series (unique per tenant and year); 'INV' by default. */
  readonly prefix?: string;
  /** When the billing was configured (property_billing.created_at, O1); a fixture without it is configured long before. */
  readonly setUpAt?: Date;
}

/**
 * Seeds (as the owner, bypassing RLS) what a run reads: the property's billing settings, one collecting entity in force,
 * one charge head and one fixed-amount fee plan, assigned to each unit. Ids are fresh, so seeds never collide.
 */
export async function seedBilling(db: WorkerDb, s: SeedProperty): Promise<{ entityId: string; planId: string }> {
  const ids = new UuidV7Generator();
  const entityId = ids.next();
  const headId = ids.next();
  const planId = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, tax_registration, effective_from,
       account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Worker Trust',NULL,$4,'1234','\\x00','\\x00')`,
    [entityId, s.tenantId, s.propertyId, s.entityFrom ?? '2024-04-01'],
  );
  // The series of the entity's first financial year, as the entity's creation opens it (OQ-84): a posting carries the prefix
  // of the latest series forward, so a property with no series could not number its first invoice.
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix,
       next_number)
     VALUES ($1,$2,$3,$4,'invoice',2026,$5,1)`,
    [ids.next(), s.tenantId, s.propertyId, entityId, s.prefix ?? 'INV'],
  );
  await db.superPool.query(
    `INSERT INTO receivables.property_billing (id, tenant_id, property_id, invoice_day, run_mode, created_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [ids.next(), s.tenantId, s.propertyId, s.invoiceDay, s.runMode, s.setUpAt ?? new Date('2000-01-01T00:00:00Z')],
  );
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, ledger_code, allocation_priority)
     VALUES ($1,$2,$3,'Maintenance',0,'GL-4100',100)`,
    [headId, s.tenantId, s.propertyId],
  );
  await db.superPool.query(
    `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle) VALUES ($1,$2,$3,'Monthly','monthly')`,
    [planId, s.tenantId, s.propertyId],
  );
  await db.superPool.query(
    `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind, amount_minor)
     VALUES ($1,$2,$3,$4,1,$5,'fixed',$6)`,
    [ids.next(), s.tenantId, s.propertyId, planId, headId, s.amountMinor ?? 100000],
  );
  for (const unit of s.units)
    await db.superPool.query(
      `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
       VALUES ($1,$2,$3,$4,'unit',$5)`,
      [ids.next(), s.tenantId, s.propertyId, planId, unit],
    );
  return { entityId, planId };
}

/** LEDGER invariant (BR-MNY-04): every account's cached balances equal the recomputation from its ledger rows. */
export async function expectLedgerMatchesCache(db: WorkerDb, propertyIds: readonly string[]): Promise<void> {
  const { rows } = await db.superPool.query(
    `SELECT a.id, a.balance_minor AS balance, a.advance_balance_minor AS advance_balance,
            coalesce(sum(l.balance_delta), 0) AS dues, coalesce(sum(l.advance_delta), 0) AS advance
       FROM receivables.billable_account a
       LEFT JOIN receivables.ledger_entry l ON l.account_id = a.id
      WHERE a.property_id = ANY($1::uuid[])
      GROUP BY a.id`,
    [propertyIds],
  );
  for (const r of rows) {
    if (BigInt(r.balance) !== BigInt(r.dues) || BigInt(r.advance_balance) !== BigInt(r.advance))
      throw new Error(`BR-MNY-04: account ${r.id} cache differs from its ledger`);
  }
}

/**
 * I7 slice 3 (ADR-0018 M4, OQ-342): notices are requested through the unit of work's writer (the receivables outbox). This wraps
 * a unit of work so every request is also recorded in `sent` before the real writer appends it; with `fail`, the writer throws,
 * as an outbox that cannot be written would (the notifier's transaction then rolls back with its inbox row).
 */
export function recordingRequests(
  uow: ReceivablesUnitOfWork,
  sent: NotificationRequest[],
  fail?: () => boolean,
): ReceivablesUnitOfWork {
  return new Proxy(uow, {
    get(target, prop, receiver) {
      if (prop === 'run')
        return <T>(scope: Parameters<ReceivablesUnitOfWork['run']>[0], fn: (tx: ReceivablesTx) => Promise<T>) =>
          target.run(scope, (tx) =>
            fn({
              ...tx,
              notifications: {
                request: async (r: NotificationRequest) => {
                  if (fail?.()) throw new Error('notice request could not be written');
                  sent.push(r);
                  await tx.notifications.request(r);
                },
              },
            }),
          );
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
