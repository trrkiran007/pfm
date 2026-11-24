import { seedBilling } from './receivables';
import type { WorkerDb } from './db';
import { UuidV7Generator } from '@propsquare/platform';

/**
 * M7 (I4 slice 6): synthetic rows of the tenancy, property-registry and residency contexts, written as the owner, so the
 * production composition (the real published queries of those contexts) has data to read. Ids and dates only; every
 * name, address and e-mail is a placeholder on the reserved .test domain (CLAUDE.md section 13).
 */
const ids = new UuidV7Generator();

/** A tenant the scheduler can enumerate: a row of tenancy.tenant with the first plan (ps_system sees id and status only). */
export async function seedTenantRow(db: WorkerDb, tenantId: string): Promise<void> {
  await db.superPool.query(
    `INSERT INTO tenancy.tenant (id, legal_name, plan_id, status, country, default_currency, default_timezone,
       billing_contact, settings)
     SELECT $1, 'Synthetic Tenant', p.id, 'active', 'IN', 'INR', 'Asia/Kolkata', '{}'::jsonb, '{}'::jsonb
     FROM tenancy.plan p ORDER BY p.id LIMIT 1`,
    [tenantId],
  );
}

export interface ProductionProperty {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly timezone: string;
  readonly invoiceDay: number;
  /** The first unit is occupied by one resident (the bill-to member); the others stay without an occupant. */
  readonly unitCount: number;
}

/**
 * A property with billing set up, as the API leaves it: the tenancy property with the billing module on, its registry
 * units and unit type, one resident as primary owner of the first unit, and the receivables billing settings (seedBilling).
 */
export async function seedProductionProperty(db: WorkerDb, p: ProductionProperty): Promise<{ units: string[] }> {
  await db.superPool.query(
    `INSERT INTO tenancy.property (id, tenant_id, name, type, template_id, template_version, address, timezone, currency,
       settings, status)
     SELECT $1, $2, 'Synthetic Property', 'RESIDENTIAL_COMMUNITY', t.id, t.version, '{}'::jsonb, $3, 'INR', '{}'::jsonb,
            'active'
       FROM tenancy.property_template t WHERE t.code = 'RESIDENTIAL_COMMUNITY' ORDER BY t.version DESC LIMIT 1`,
    [p.propertyId, p.tenantId, p.timezone],
  );
  await db.superPool.query(
    `INSERT INTO tenancy.property_module (tenant_id, property_id, module_code, enabled) VALUES ($1, $2, 'billing', true)`,
    [p.tenantId, p.propertyId],
  );
  const typeId = ids.next();
  await db.superPool.query(
    `INSERT INTO property_registry.unit_type (id, tenant_id, property_id, name, kind) VALUES ($1, $2, $3, 'Flat', 'flat')`,
    [typeId, p.tenantId, p.propertyId],
  );
  const units: string[] = [];
  for (let i = 0; i < p.unitCount; i++) {
    const unitId = ids.next();
    units.push(unitId);
    await db.superPool.query(
      `INSERT INTO property_registry.unit (id, tenant_id, property_id, code, unit_type_id, area_x100, area_uom, status)
       VALUES ($1, $2, $3, $4, $5, 100000, 'sqft', $6)`,
      [unitId, p.tenantId, p.propertyId, `F-${101 + i}`, typeId, i === 0 ? 'occupied' : 'vacant'],
    );
  }
  const memberId = ids.next();
  await db.superPool.query(
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status)
     VALUES ($1, $2, $3, 'Synthetic Resident', $4, 'active')`,
    [memberId, p.tenantId, p.propertyId, `resident.${memberId}@example.test`],
  );
  await db.superPool.query(
    `INSERT INTO residency.occupancy (id, tenant_id, property_id, unit_id, member_id, type, start_date, is_primary)
     VALUES ($1, $2, $3, $4, $5, 'owner', '2026-01-01', true)`,
    [ids.next(), p.tenantId, p.propertyId, units[0], memberId],
  );
  await seedBilling(db, {
    tenantId: p.tenantId,
    propertyId: p.propertyId,
    invoiceDay: p.invoiceDay,
    runMode: 'wait_for_approval',
    units,
  });
  return { units };
}
