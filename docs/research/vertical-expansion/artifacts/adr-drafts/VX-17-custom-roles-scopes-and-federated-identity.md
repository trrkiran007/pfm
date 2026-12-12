# VX-17: Custom roles, scopes and federated identity (SSO, SCIM, service accounts, vendor grants)

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 17; R3-F11, F12; R1-F17; 03 §3 disagreement "Pull public API and custom roles forward (D8)"
- Themes: CAP-14 (roles and access), plus service accounts for CAP-15
- Wave: **W1 nominally** (identity stream, in parallel with Receivables), but **gated**. Custom roles and SSO are pulled
  forward **only with a signed wedge-3 design partner** (D8 as amended). Wedges 1–2 use **role labels** through
  terminology on the seven fixed roles. Otherwise they keep their BRD R2 timing (IAM-10, IAM-11).
- Requires: IAM-10 / IAM-11 (R2) re-tagged by the BRD revision. IAM-08 (MFA) made mandatory for multi-tenant users. No
  BRD §7 conflict: BR-ACC-01 ("authorised only if the user holds a role with the permission in the tenant and property")
  holds unchanged, with roles becoming data.
- Depends on: none. Depended on by: VX-16 (service accounts), VX-15 (vendor technicians), VX-03 (ERP roster creates
  links).

## Context

- Seven fixed roles: `role IN ('TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR',
  'CONSUMER')` plus the platform role (`infra/db/migrations/0005_identity.sql:104`). `TENANT_ADMIN` is tenant-wide and
  every other role is per property (`:111`).
- The permission matrix is a code constant: 22 resources × actions with qualifiers `own`, `below_own_level`,
  `cash_within_limit` (`packages/domain/shared-kernel/src/access/permissions.ts:13-296`). Ranks are in
  `roles.ts:2-42`.
- ADR-0013: access tokens carry `sub`, `sid`, `tid`, `pid`. Every request verifies the session, and **grants are loaded
  from the database** (ADR-0012). So roles as data need no token change, and revocation takes effect on the next request.
- Institutional buyers need registrar, warden, estate officer, chief engineer, biomedical engineer and fee clerk roles,
  scoped to a department or subtree (H17; HOSL-G12, G13; HED-G15).
- New threat surface: T14 (tenant-A IdP signs in a user who also holds tenant-B grants; unverified email linking), T15
  (SCIM and API tokens, deprovision lag), T17 (stolen vendor-technician phone opens many hospitals).

## Decision drivers

- Non-negotiable 3 and BR-ACC-01: authorisation in application use cases. RLS stays tenant and property.
- §11: Argon2id, rotating refresh tokens, device sign-out, ASVS L2. Secrets in the vault. Tokens hashed.
- §4: permission checks live in use cases, so GraphQL (R1) reuses them.

## Options considered

| Topic | Options | Choice |
|---|---|---|
| Role source | (a) permissions baked into token claims; (b) roles as data, loaded per request (today's ADR-0012 pattern) with a short cache keyed by assignment version | **(b)**: immediate revocation, no token bloat |
| Scope below property | (a) new RLS dimension; (b) a structure-node subtree checked in the application | **(b)**: RLS unchanged (tenant, property). Subtree is checked in use cases via `getStructureAncestry` |
| Who defines roles | (a) platform only; (b) tenant admins from the catalogue | **(b)**, bounded by `below_own_level` |

## Proposed decision

1. **`identity.role`**: system roles are platform rows (the current seven, immutable). Custom roles are tenant rows
   with a permission set drawn from the catalogue (data), a rank and a scope kind.
   - A custom role can never exceed its creator's own permissions or level (`below_own_level`).
   - `PLATFORM_ADMIN` and `TENANT_ADMIN` are not clonable.
2. **`role_assignment.role_id`** (FK) sits alongside the existing CHECK, then the CHECK is dropped (contract). Add
   `structure_node_id` (optional scope) and `expires_at`.
   - A node-scoped assignment authorises only records whose node is in the subtree.
   - The check is in the use case; RLS is unchanged.
3. **Grant expiry**: vendor-staff grants **require** `expires_at`. An expiry sweeper (injected clock) revokes them and
   their sessions. Each tenant revokes on its own. A platform-level "suspend user" exists for vendor offboarding (audited).
4. **MFA (IAM-08) is mandatory** for any user with active grants in **two or more tenants**, and for every
   custom role holding `approve` on money. There is **no cross-tenant inbox, search or notification aggregation**.
5. **SSO** (OIDC or SAML per tenant):
   - An SSO session is **scoped to the asserting tenant**. `POST /auth/context` to another tenant requires that tenant's
     own authentication.
   - Accounts are linked **only on a verified email** from the IdP. There is no auto-link on unverified claims
     (pre-account takeover).
   - A break-glass local admin is kept per tenant.
6. **SCIM and service accounts**:
   - Tokens are 256-bit, stored as a hash, scoped to tenant (and property and permission set), rotatable, rate-limited
     and audited, and **never returned after creation**.
   - Deprovisioning revokes sessions within an SLO of ≤ 5 minutes from the IdP event (IAM-09 path).
   - Service accounts are identity principals with no interactive login (VX-16).

## Consequences

- Positive: institutional roles without code releases. Department scoping. Federated sign-in with explicit tenant
  boundaries.
- Negative: an authorisation cache with version-keyed invalidation. A richer audit (permission changes are ADM-01
  events). The SSO and SCIM surface needs a pen test before sale.
- Risk: custom-role sprawl. A tenant-level cap is a plan limit.

## Migration and transition plan

Identity (deltas I1, I2).

| Release | Step |
|---|---|
| N (expand) | Create `role`, seeded with the seven system roles. Add `role_assignment.role_id` (nullable FK), `structure_node_id`, `expires_at`. Create `service_account`, `sso_connection`, `scim_token` (hashed) |
| N (migrate) | Backfill `role_id` from `role`. `NOT NULL` through `NOT VALID` → `VALIDATE`. Code reads `role_id` |
| N+1 (contract) | Drop the `role IN (...)` CHECK (`0005:104`). Keep the `role` text column one more release for rollback, then drop it |

Flags: `iam.custom_roles`, `iam.sso`, `iam.scim`, `iam.service_accounts`.

## Test obligations

Placeholder ids `CAP-14.n`.

- `CAP-14.1: a custom role cannot exceed the creator's permissions or level`.
- `CAP-14.2: a node-scoped role sees records in its subtree only; others 404`.
- `CAP-14.3: an SSO session is tenant-scoped; a context switch to another tenant requires that tenant's auth` (E2E-V11).
- `CAP-14.4: account linking refused on an unverified email claim`.
- `CAP-14.5 (concurrency): SCIM deprovision racing a refresh leaves the session dead`.
- `CAP-14.6 (simulated clock): vendor grant expiry revokes access and sessions`.
- `CAP-14.7: MFA enforced for a user with grants in two tenants`.
- `CAP-14.8: SCIM and API tokens hashed at rest, never returned after creation`.
- Isolation: a vendor user with grants in A and B sees nothing of A while in B (API, worker notifications, in-app
  centre). The SCIM tenant resolution `ps_system` path names an explicit tenant.

## Open questions and rulings needed

- D8 as amended: the trigger is a signed wedge-3 design partner.
- Deprovision SLO (≤ 5 min) as a BRD NFR.
- Do consumer-side roles split (guardian vs student)? Proposed: no. Relationships (VX-03) carry the difference, and
  `CONSUMER` stays one role.

## Links

- R3-F11, F12, T14, T15, T17: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- R1-F17: [../../reviews/R1-business-product-compliance.md](../../reviews/R1-business-product-compliance.md)
- Binding: [ADR-0012](../../../../adr/0012-platform-scope-and-access-policy.md), [ADR-0013](../../../../adr/0013-authentication-sessions-and-tokens.md), [ADR-0010](../../../../adr/0010-observability-and-security-baseline.md)
