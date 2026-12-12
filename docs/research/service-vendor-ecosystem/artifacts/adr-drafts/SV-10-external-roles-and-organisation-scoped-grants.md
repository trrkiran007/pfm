# SV-10: External roles and organisation-scoped grants

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Extends ADR-0012 and ADR-0013; amends the
  earlier VX-17 draft. Needs owner approval and the IAM-08 (MFA) slice.
- Date: 2026-12-13
- Origin: R2-F05, R2-F06, R2 §5.5 and §7; R3-F07, R3-F08, T-V05, T-V06, T-V11, T-V12, T-V13; 01 §11 identity row
- Themes: SVC-02
- Wave / lane: Lane C (bookings and identity), 2–3 TI. **Not needed for permit v0 or the register's first slice**
  (vendors do not sign in until the vendor portal, work orders or supervisor pass requests).
- Depends on: VX-17 (roles as data, `expires_at`, MFA for multi-tenant users), SV-03. Depended on by: SV-05 (guard
  role), SV-07 (vendor reads), SV-09 (vendor bill submission).
- **Amends earlier drafts:** VX-17 decision 2 (adds `subject_org_id`) and decision 3 (expiry required for every
  external role, not only "vendor staff").

## Context

- `StaffRoles` (`packages/domain/shared-kernel/src/access/roles.ts:17-23`) drives staff audiences and plan limits
  (`countActiveStaff`). A vendor role added there would receive staff notices and consume staff seats (R2-F06).
- `role_assignment` (`infra/db/migrations/0005_identity.sql:100-115`) scopes by tenant and property only. A
  `VENDOR_ADMIN` grant at property P would read every vendor's workers, passes and bills in P; RLS stops at tenant and
  property (R2-F05).
- Users are global; tokens are single-tenant (ADR-0013). Vendor supervisors and technicians serve many tenants (T-V12).
- Supervisors issuing physical access is an elevation of privilege (R3-F08, T-V11).

## Decision

1. **`ExternalRoles`** — a separate class next to `StaffRoles` and consumer roles:
   `VENDOR_ADMIN`, `VENDOR_SUPERVISOR`, `VENDOR_TECHNICIAN`, `GUARD` (gate operator; property staff of a security
   agency), `AUDITOR_EXTERNAL` (read-only, if the owner wants it distinct from `AUDITOR`). With VX-17, these are system
   role rows of kind `external`.
   - Excluded from staff audiences, plan-limit counts (`countActiveStaff`), the staff console navigation, and consumer
     `/me` flows. Communications recipient kind `organisation` (SV-12) reaches vendor admins as a separate audience.
2. **Organisation scope.** `identity.role_assignment.subject_org_id uuid NULL` — a `vendors.vendor` id, no FK.
   - **Required** (CHECK) for every `external` role except `GUARD`, whose scope is the gate device's property (SV-05).
   - Permission matrix gains the qualifier **`own_vendor`**: e.g. `pass:request[own_vendor]`,
     `vendor_bill:submit[own_vendor]`, `work_order:update[own_vendor]`, `vendor_account:read[own_vendor]`. Use cases
     check `subject_org_id` against the record's `vendor_id` (application layer; RLS unchanged).
   - Reading another vendor's records in the same property → **404**, with an audited denial (BR-ACC-01).
3. **Expiry required.** `expires_at` is NOT NULL for every external-role assignment (CHECK on role kind); maximum length
   is a stored setting (default 12 months). The expiry sweeper (injected clock; `ps_system` enumerates tenants,
   per-tenant `ps_app` job) revokes the grant and its sessions and emits `identity.role-assignment.expired.v1`.
4. **MFA for 2+ tenants.** A user with active grants in **two or more tenants** must have IAM-08 MFA enrolled before a
   token for any tenant is issued (`MFA_REQUIRED` 403 with enrolment path). No cross-tenant inbox, search or
   notification aggregation; switching tenant re-authenticates per ADR-0013.
5. **Platform suspend.** `identity.user.suspended_at` set by a platform admin (audited, reason code) revokes all
   sessions in every tenant immediately and blocks login; emits `identity.user.suspended.v1`. Each tenant still owns its
   own grant revocation. This is the vendor-offboarding and stolen-device control (T-V12).
6. **Supervisors request, never approve.** `VENDOR_SUPERVISOR` may `pass:request[own_vendor]` (creates a
   `pending_approval` pass request in `visitors`) but has **no** `pass:approve` or `pass:issue`. The household (for its
   unit) or the property (for common work) approves. Per-vendor caps on active passes are a stored setting. Same rule for
   crew on permits: the requester proposes crew counts; `visitors` issues passes only after permit activation (SV-04).
7. **Guard role.** `GUARD` has no resident-name search, no phone numbers, unit code and first name only; lookups are
   rate-limited and audited; attribution = guard user + device (SV-05).
8. **Events** (kebab-case): `identity.role-assignment.granted.v1`, `identity.role-assignment.revoked.v1`,
   `identity.role-assignment.expired.v1`, `identity.user.suspended.v1` — ids, role codes and `*At` only.
9. **Migration staging.** N: add `subject_org_id`, add the expiry and org CHECKs `NOT VALID` scoped to external roles
   (no existing rows match), `VALIDATE`. Role rows depend on VX-17 N; until VX-17 lands, the role CHECK is widened with
   `NOT VALID` → `VALIDATE` instead.

## Consequences

- Positive: vendor users cannot see other vendors, cannot consume staff seats, cannot keep access forever, and cannot
  issue physical access.
- Negative: a third role class to keep exhaustive in audiences, limits and UI; MFA friction for technicians serving
  many societies.
- Risk: application-layer org scope relies on every use case checking `own_vendor`; the isolation suite must include
  cross-vendor cases per endpoint.

## Alternatives considered

| Option | Why not |
|---|---|
| Vendor roles inside `StaffRoles` | Staff notices, plan seats, console access (R2-F06) |
| Org scope through RLS (`app.vendor_id`) | A third RLS dimension for one actor class; property RLS already in place; application check suffices (VX-17 reasoning) |
| Optional expiry | Grants outlive contracts (T-V12) |
| Supervisors issue passes directly | Elevation of privilege for physical access (T-V11) |

## Requirement and finding references

- Candidate `IAM-1x` (external roles, org scope, expiry, platform suspend), `IAM-08` (MFA, P1 MVP; mandatory for 2+
  tenants), `BR-ACC-01` (404 + audit), `VIS-xx` (pass request).
- Theme SVC-02. Gaps VBL-G02, VBL-G03, VBL-G04, VRT-G12, DLS-G13. Findings R2-F05, F06; R3-F07, F08. Threats T-V05,
  T-V06, T-V11, T-V12, T-V13.

## Tests that prove it

- `IAM-xx: an external role is never counted by countActiveStaff and never receives a staff audience notice` (role ×
  audience table test).
- `BR-ACC-01: a VENDOR_ADMIN of vendor A reading vendor B's passes, bills or account in the same property gets 404 and
  an audit denial`.
- `IAM-xx: an external-role assignment without expires_at or subject_org_id is refused by the CHECK`.
- `IAM-xx: grant expiry revokes the grant and its sessions on a simulated clock`.
- `IAM-08: a user with grants in two tenants and no MFA gets 403 MFA_REQUIRED for either tenant`.
- `IAM-xx (T-V12): platform suspend revokes sessions in every tenant within one request`.
- `VIS-xx (T-V11): a supervisor POST of an active pass → 403; a request creates pending_approval only`.
- `VIS-xx: the per-vendor active-pass cap returns 422 PLAN_LIMIT_REACHED-style VENDOR_PASS_CAP_REACHED`.
- `NFR-08 (T-V13): a vendor user with grants in tenants A and B sees nothing of A while in B (API, notifications,
  search, exports)`.

## Open questions

- Owner: is `GUARD` an external role (agency staff) or a staff role (property's own guards)? This draft supports both
  by scope, but plan-limit counting differs.
- Owner: default maximum external-grant length.
- Security: MFA factor for low-end devices (TOTP vs SMS OTP); SMS OTP is weaker but already used for consumers.
