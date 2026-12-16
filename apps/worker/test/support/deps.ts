import type { TenancyLookup } from '@propsquare/application-identity';
import { FakeInvitationSender, type InvitationSender } from '@propsquare/infrastructure-identity';
import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import type { WorkerDb } from './db';

/** Pepper for the worker tests (at least 16 characters, as the hasher requires). */
export const TEST_PEPPER = 'worker-test-pepper-0123456789';

/**
 * Tenancy facts the invitation consumer reads (settings, tenant name, active property). The tenancy schema is a
 * different context; the worker tests fake this port at its boundary and keep the rest real.
 */
export function fakeTenancy(): TenancyLookup {
  return {
    staffUserLimit: async () => null,
    tenantSettings: async () => ({
      invitationExpiryDays: 7,
      mfaRequiredForStaff: false,
      invitationIssuesPerUserPerHour: 20,
      invitationIssuesPerTenantPerHour: 100,
    }),
    tenantName: async () => 'Demo Estates',
    existingPropertyIds: async (_tenantId, ids) => [...ids],
    properties: async () => [],
    flagEnabled: async () => true,
  };
}

/** Everything `buildDispatcher` needs in the worker tests, against the migrated test database. */
export function workerDeps(db: WorkerDb, kek: Buffer, invitationSender: InvitationSender = new FakeInvitationSender()) {
  return {
    pool: db.appPool,
    kek,
    ids: new UuidV7Generator(),
    clock: new SystemClock(),
    pepper: TEST_PEPPER,
    nodeEnv: 'test',
    invitationSender,
    tenancy: fakeTenancy(),
  };
}
