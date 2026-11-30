# ADR-0012: Platform scope in RLS and the access policy

- Status: Accepted
- Date: 2026-11-22

## Context

ADM-05 needs a platform admin console across tenants (tenants, plans, usage), while BRD section 4
says platform admins reach tenant *data* only through an audited support session (ADM-06, I8).
Login (IAM-06) must list a user's contexts before any tenant is chosen. Authorisation (BR-ACC-01)
must be enforced in the application layer of every context with one shared definition of roles and
permissions, while domain packages may import only their own context and the shared kernel.

## Decision

RLS scopes

- `platform.current_scope()` reads `app.scope` (`'tenant'` default, `'platform'`). The server sets
  `'platform'` only after verifying an active session of a user in `identity.platform_admin`.
- Platform scope grants **SELECT only**, and only on: `tenancy.tenant`, `tenancy.property`,
  `identity.role_assignment` (counts for usage), and audit rows with `tenant_id IS NULL`. Business
  tables of other contexts never get a platform clause.
- All writes, including provisioning, run under the target tenant's context: the provisioning use
  case generates the tenant id and sets it as `app.tenant_id` for the transaction.
- `platform.current_user_id()` reads `app.user_id`. `identity.role_assignment` and
  `identity.invitation` (accept path) add `user_id = platform.current_user_id()` so a signed-in
  user can list their own grants across tenants.

Access policy

- Roles, permissions and the section 4 matrix live in `packages/domain/shared-kernel/src/access`
  as pure data and functions, because every context's application layer must evaluate them.
- `authorize(actor, permission, target)` order: wrong tenant → `NOT_FOUND`; property outside the
  actor's grants → `NOT_FOUND`; in scope without the permission → `FORBIDDEN`. Each NOT_FOUND is
  audited as `access.denied` (BR-ACC-01).
- Grants are loaded per request from `identity.role_assignment`, never trusted from the token, so
  role changes and deactivation take effect on the next request (IAM-09).
- Cross-context calls use ports owned by the calling context, bound in the composition root to the
  provider's `public.ts` (no package cycles).

## Consequences

- Platform admins can run the console without any tenant data exposure beyond names, plans and
  counts; support sessions (I8) remain the only path to tenant data.
- The access matrix is shared code: a change to it is reviewed as a policy change and covered by a
  table-driven test of every role × permission.
- One more session setting (`app.scope`) that must never be derived from client input.

## Alternatives considered

- Platform admins using `ps_system`: rejected; ps_system is for the relay and schedulers only.
- SECURITY DEFINER lookup functions for contexts: rejected; `FORCE ROW LEVEL SECURITY` applies to
  the function owner as well, and a policy on `user_id` is simpler to test.
- A separate identity "policy service" queried by every context: rejected; extra hop per request
  for a pure function.

## Related requirements

ADM-05, ADM-06, IAM-05, IAM-06, IAM-09, ORG-01, BR-ACC-01, BR-ACC-02, NFR-08; ADR-0004, ADR-0005.

## Addendum A (2026-11-22, I1 review)

- **Feature-flag defaults (ADM-05):** `tenancy.feature_flag` rows with `tenant_id IS NULL` (platform
  defaults) are writable in platform scope. This is the only platform-scope write; it touches no
  tenant data. Tenant overrides are still written under the target tenant's context.
- **Scope from carrying grants (M1):** wherever a use case derives "which properties may this actor
  see", it uses only grants whose role carries the permission (`permissionScope` /
  `propertyIdsWith`), with qualifiers resolved per property. Unrelated grants never widen scope.
- **Listing users (B1):** requires an unrestricted `staff:read`; including consumers also requires an
  unrestricted `member:read`. Qualified grants (`own`, `own_profile`) never list other people.
- **Consumer invitations (IAM-04):** staff holding `member:create` in the property (property manager,
  front desk) may invite CONSUMERs there; staff roles keep the "below own level" rule.

## Addendum B (2026-11-30, I6 slice 1 architect review)

- **Ids named in a request body:** an id the body names as a reference (a charge head, a fee plan, a collecting entity
  and the like) that is missing, deleted, or belongs to another property or tenant gets one uniform 400
  `VALIDATION_FAILED` on that field, the same body whichever case applies, and no denial row. 404 with a denial row
  (BR-ACC-01) stays the answer for the resource named in the path. The path checks (404, then 409) run first. This
  records what I4 already does for charge heads, fee plan lines, invoice lines, parking billing and payment settings.
- Counting these 400s on a security metric (no PII) so probing stays visible is I8 hardening.

