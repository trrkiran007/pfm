import { createHash } from 'node:crypto';
import {
  AccountService,
  BillingSettingsService,
  CollectingEntityService,
  InvoiceService,
  NumberSeriesService,
  type BillingParties,
  type CreateCollectingEntityInput,
  type MemberRef,
  type ReceivablesDeps,
  type ReceivablesTx,
  type ReceivablesUnitOfWork,
  type UnitRef,
} from '@propsquare/application-receivables';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { PgAccessDenialLog } from '@propsquare/infrastructure-audit';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, DomainError, Grant, Result } from '@propsquare/shared-kernel';
import { ReceivablesBankVault } from '../../src/bank-vault';
import { ReceivablesGatewayVault } from '../../src/gateway-vault';
import { PgReceivablesUnitOfWork } from '../../src/unit-of-work';
import type { TestDb } from './db';

/** The two keys are different, as they are in every environment (PI-16). */
/** The unit type every stub unit carries (the plans of the tests price it by its lines, not by its type). */
export const UNIT_TYPE = '0196f4d0-5555-7aaa-8bbb-000000000006';
export const RECEIVABLES_KEY = Buffer.alloc(32, 9);
export const AUDIT_KEY = Buffer.alloc(32, 5);

export const BANK = {
  accountHolderName: 'Synthetic Holder One',
  accountNumber: '123456789012',
  ifsc: 'TEST0000001',
  bankName: 'Synthetic Test Bank',
};

const ids = new UuidV7Generator();
let sequence = 0;

/**
 * The cross-context reads a posting needs (units, occupants, members), held in memory by property. The real queries
 * belong to property-registry and residency; this stub only answers what the test set up, and only for its tenant.
 */
export class StubParties implements BillingParties {
  readonly unitRows: {
    tenantId: string;
    propertyId: string;
    id: string;
    status: UnitRef['status'];
    isParkingSpace?: boolean;
    /** BIL-07: the unit code the registry publishes (a rename changes it; a posted invoice keeps the one it had). */
    code?: string;
  }[] = [];
  readonly occupants: { tenantId: string; propertyId: string; unitId: string; memberId: string }[] = [];
  readonly memberRows: {
    tenantId: string;
    propertyId: string;
    id: string;
    name: string;
    status: MemberRef['status'];
  }[] = [];
  /** I4 slice 5: every unit of the property (the recurring run's subjects). */
  async allUnits(tenantId: string, propertyId: string): Promise<UnitRef[]> {
    return this.unitRows
      .filter((u) => u.tenantId === tenantId && u.propertyId === propertyId)
      .map(({ id, code, status, isParkingSpace }) => ({
        id,
        code: code ?? id,
        status,
        isParkingSpace: isParkingSpace ?? false,
        unitTypeId: UNIT_TYPE,
        areaX100: 10000n,
        areaUom: 'sqft' as const,
        ancestry: [],
      }));
  }
  async units(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<UnitRef[]> {
    return this.unitRows
      .filter((u) => u.tenantId === tenantId && u.propertyId === propertyId && unitIds.includes(u.id))
      .map(({ id, code, status, isParkingSpace }) => ({
        id,
        code: code ?? id,
        status,
        isParkingSpace: isParkingSpace ?? false,
        unitTypeId: '0195f3a0-0000-7000-8000-0000000000e1',
        areaX100: null,
        areaUom: null,
        ancestry: [],
      }));
  }
  /** I4 slice 4: the template's charge heads (none in the synthetic world). */
  async templateChargeHeads(): Promise<never[]> {
    return [];
  }
  /** I4 slice 4 (BIL-03): no structure node or unit type is modelled in the synthetic world. */
  async existingUnitIds(): Promise<string[]> {
    return [];
  }
  async structureNodeIds(): Promise<string[]> {
    return [];
  }
  async unitTypeIds(): Promise<string[]> {
    return [];
  }
  async primaryOccupants(tenantId: string, propertyId: string, unitIds: readonly string[]) {
    return this.occupants
      .filter((o) => o.tenantId === tenantId && o.propertyId === propertyId && unitIds.includes(o.unitId))
      .map((o) => ({ unitId: o.unitId, memberId: o.memberId }));
  }
  /** I4 slice 5 (A6): the parking spaces allotted to the given flats. */
  readonly allotments: {
    tenantId: string;
    propertyId: string;
    flatUnitId: string;
    spaceUnitId: string;
    spaceCode: string;
  }[] = [];
  async parkingAllotments(tenantId: string, propertyId: string, flatUnitIds: readonly string[]) {
    return this.allotments
      .filter((a) => a.tenantId === tenantId && a.propertyId === propertyId && flatUnitIds.includes(a.flatUnitId))
      .map((a) => ({ flatUnitId: a.flatUnitId, spaceUnitId: a.spaceUnitId, spaceCode: a.spaceCode }));
  }
  /** I4 slice 9 (BIL-14): the occupancies overlapping a window (the stub world has none; move-in cases are proved in the suites). */
  async occupanciesOverlapping(_tenantId: string, _propertyId: string, _from: string, _to: string) {
    return [] as never[];
  }
  /** I4 slice 5 (R2, OQ-64): the property's members that are not archived. */
  async billableMembers(tenantId: string, propertyId: string): Promise<MemberRef[]> {
    return this.memberRows
      .filter((m) => m.tenantId === tenantId && m.propertyId === propertyId && m.status !== 'archived')
      .map(({ id, name, status }) => ({ id, name, status }));
  }
  async members(tenantId: string, propertyId: string, memberIds: readonly string[]): Promise<MemberRef[]> {
    return this.memberRows
      .filter((m) => m.tenantId === tenantId && m.propertyId === propertyId && memberIds.includes(m.id))
      .map(({ id, name, status }) => ({ id, name, status }));
  }
}
/** A syntactically valid, synthetic registration that no other test uses. */
export const registration = () => `37SYNTH${String(++sequence).padStart(4, '0')}S1Z5`;

export function value<T>(result: Result<T, DomainError>): T {
  if (!result.ok) throw new Error(`setup failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

/**
 * One tenant with any number of properties over the runtime role (RLS on) and a clock the test sets as IST wall-clock
 * time. The use cases are the production ones; only tenancy's directory and module answers are substituted.
 */
export function makeWorld(db: TestDb, startIst: string, overrides: Partial<ReceivablesDeps> = {}) {
  const tenant = ids.next();
  let now = new Date(`${startIst}+05:30`);
  const clock = { now: () => now };
  const properties = new Set<string>();
  const deps: ReceivablesDeps = {
    uow: new PgReceivablesUnitOfWork({ pool: db.appPool, kek: AUDIT_KEY, ids, clock }),
    denials: new PgAccessDenialLog(db.appPool, { kek: AUDIT_KEY, ids, clock }),
    ids,
    clock,
    properties: {
      find: async (t, p) =>
        t === tenant && properties.has(p) ? { timezone: 'Asia/Kolkata', archived: false, name: 'Green Meadows' } : null,
    },
    modules: { isEnabled: async () => true },
    bank: new ReceivablesBankVault(RECEIVABLES_KEY),
    gatewaySecrets: new ReceivablesGatewayVault(RECEIVABLES_KEY),
    flags: { isEnabled: async () => true },
    // N1: the number lookups are limited in production; the test world never limits them.
    numberLookups: { hit: async () => ({ allowed: true }) },
    parties: new StubParties(),
    // I4 slice 5 (OQ-66): the production digest is SHA-256; the test world uses the same function.
    digest: (text: string) => createHash('sha256').update(text).digest('hex'),
    ...overrides,
  };
  const actor = (role: Grant['role'], propertyId: string | null = null, tenantId: string = tenant): Actor => ({
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role, tenantId, propertyId }],
  });
  const admin = actor('TENANT_ADMIN');
  const meta = { requestId: ids.next() as string, ip: null, userAgent: null };
  const entities = new CollectingEntityService(deps);
  const settings = new BillingSettingsService(deps);
  const series = new NumberSeriesService(deps);
  const invoices = new InvoiceService(deps);
  const accounts = new AccountService(deps);
  return {
    tenant,
    deps,
    parties: deps.parties as StubParties,
    admin,
    actor,
    meta,
    svc: { entities, settings, series, invoices, accounts },
    setTime(ist: string) {
      now = new Date(`${ist}+05:30`);
    },
    property(): string {
      const id = ids.next();
      properties.add(id);
      return id;
    },
    create(propertyId: string, over: Partial<CreateCollectingEntityInput> = {}) {
      return entities.create(
        admin,
        propertyId,
        {
          legalName: 'Synthetic Maintenance Trust',
          // R1 / OQ-70: a taxed line needs a registration; a synthetic one unless a test passes null.
          taxRegistration: '36SYNTH0002Q1Z5',
          bank: BANK,
          idempotency: { key: `create-${ids.next()}`, requestHash: 'create' },
          ...over,
        },
        meta,
      );
    },
    open(propertyId: string, collectingEntityId: string, kind: 'invoice' | 'opening', financialYear: number) {
      return series.open(
        admin,
        propertyId,
        { collectingEntityId, series: kind, financialYear },
        { key: `open-${ids.next()}`, requestHash: 'open' },
        meta,
      );
    },
    /** The stored series of a property as the superuser reads them, never through a repository. */
    async stored(propertyId: string) {
      const { rows } = await db.superPool.query<{
        id: string;
        collecting_entity_id: string;
        series: 'invoice' | 'opening';
        financial_year: number;
        prefix: string;
        version: number;
        retired_at: Date | null;
      }>(
        `SELECT id, collecting_entity_id, series, financial_year, prefix, version, retired_at
           FROM receivables.number_series WHERE property_id = $1 ORDER BY series, financial_year, prefix`,
        [propertyId],
      );
      return rows;
    },
  };
}

export type TestWorld = ReturnType<typeof makeWorld>;

/**
 * I7 slice 3 (OQ-342): notices are requested through the unit of work's writer (the receivables outbox). This wraps a unit of work
 * so every request is also recorded in `sent` before the real writer appends `receivables.notification.requested.v1`.
 */
export function recordingRequests(uow: ReceivablesUnitOfWork, sent: NotificationRequest[]): ReceivablesUnitOfWork {
  return new Proxy(uow, {
    get(target, prop, receiver) {
      if (prop === 'run')
        return <T>(scope: Parameters<ReceivablesUnitOfWork['run']>[0], fn: (tx: ReceivablesTx) => Promise<T>) =>
          target.run(scope, (tx) =>
            fn({
              ...tx,
              notifications: {
                request: async (r: NotificationRequest) => {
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
