// Composition root of the worker: the only place where the residency consumer is bound to its adapters (CLAUDE.md §4).
import { JoinApprovalGrant } from '@propsquare/application-identity';
import { InvitationLinker } from '@propsquare/application-residency';
import { PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import type { Pool } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { EventDispatcher } from '../dispatcher';
import { JoinApprovalGrantHandler } from '../identity/join-approval-grant.handler';
import { InvitationAcceptedLinkHandler } from '../residency/invitation-accepted.handler';

export interface WorkerDeps {
  /** Runtime role (ps_app, RLS enforced): consumers write their own context under the tenant of the event. */
  readonly pool: Pool;
  /** Key-encryption key for audit PII (ADR-0014); the audit rows written by a consumer are encrypted like the API's. */
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Every event consumer of the worker, registered once. */
export function buildDispatcher(deps: WorkerDeps): EventDispatcher {
  const residencyUow = new PgResidencyUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock });
  const linker = new InvitationLinker({ uow: residencyUow });
  const identityUow = new PgIdentityUnitOfWork({ pool: deps.pool, kek: deps.kek, ids: deps.ids, clock: deps.clock });
  const grant = new JoinApprovalGrant({ uow: identityUow, ids: deps.ids, clock: deps.clock });
  return new EventDispatcher()
    .register(new InvitationAcceptedLinkHandler(linker))
    .register(new JoinApprovalGrantHandler(grant));
}
