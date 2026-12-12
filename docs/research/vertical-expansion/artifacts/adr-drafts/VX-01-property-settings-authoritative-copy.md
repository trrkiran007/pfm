# VX-01: Property settings are the authoritative copy

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 1; R2 §1 claim H2 ("confirmed, broader"); 03 disposition "H2 confirmed and broader" → OQC-01
- Themes: CAP-01 (precondition for every template-driven vertical)
- Wave: **W0, no code.** The OQ is raised now. If the owner rules H2 a defect against BRD §5 / ORG-03, it is fixed
  inside I8 as an **MVP defect**. It is not expansion work (R3 §4.4 item 1).
- Requires: owner ruling on OQC-01 (H2). It does not need a BRD §7 amendment.
- Depends on: none. Depended on by: VX-02, VX-14 (inventory mode), and every later template.

## Context

ORG-03 copies template settings into the property when it is created. The template docstring says so:
"Settings are COPIED into the property (ORG-03), never linked, so later template versions never change existing
properties" (`packages/domain/tenancy/src/template.ts:5-8`; the copy is made at `property.ts:73`). Two published reads
break that promise:

- `getProperties` builds `hasUnits` from the **current template by code**: `new Map((await tx.catalog.templates()).map((t) => [t.code, t.settings.hasUnits]))`
  and then `hasUnits.get(p.type)` (`packages/application/tenancy/src/queries.ts:47,55`). The repository returns the
  latest template version per code (`packages/infrastructure/tenancy/src/repositories.ts:309-315`).
- `getBillingProfile.defaultChargeHeads` also reads the template, not the copy (`queries.ts:67-73`).

The consumers of `hasUnits` are the member-number rule (`packages/application/residency/src/residency-service.ts:148`),
the "unit required" booking rule (`packages/application/bookings/src/booking-service.ts:197`) and the slot service
(`packages/application/bookings/src/slot-service.ts:316,351`).

Settings edits are also untyped. `updateSettings` accepts any key already present in the copy, with no type check
(`packages/domain/tenancy/src/property.ts:151-162`), and the contract is `settings: z.record(z.unknown())`
(`packages/contracts/src/v1/resources.ts:314`). So `PATCH … {hasUnits:false}` is stored and then silently ignored. That
contradicts the BRD §5 promise that every setting stays editable afterwards (BRD lines 392-393). Any template v2, or an
in-place template update like the precedent in `0120_tenancy_notification_types.sql:12-21`, would change the live
behaviour of existing properties.

## Decision drivers

- ORG-03 and the copy-not-link docstring; BRD §5 "every setting stays editable afterwards".
- Non-negotiable 12 (configuration is data): templates must be data a platform admin can version **without** changing
  live properties.
- Non-negotiable 1: no out-of-BRD scope in I8. The fix must stay inside ORG-03.
- Changing `hasUnits` on a live property breaks the unit-xor-member account meaning (`0030_receivables_ledger.sql:26`)
  and OQ-64.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Keep reading the live template (status quo) | No change | Template versions silently change live properties. Settings PATCH is a no-op for `hasUnits`. Blocks every new template version |
| B. Read from the property copy; edits unguarded | Simple. Honours ORG-03 | A `hasUnits` flip on a property with units, members or accounts corrupts the account semantics |
| **C. Read from the property copy, with typed validation and edit guards** | Honours ORG-03 and BRD §5. Safe | Needs one published-query fan-out for the guard. Narrowing the settings request schema is an oasdiff-visible change |

## Proposed decision

Option C.

1. Every published tenancy read (`getProperties.hasUnits`, `getBillingProfile.defaultChargeHeads`, and any future
   template-derived setting) reads `property.settings`, the copy. The live template is read **only** at provisioning.
2. `updateSettings` validates each key against a typed schema of `TemplateSettings`. The request contract becomes a
   typed partial object, with unknown keys refused. This is a request narrowing, so it needs an owner note in the oasdiff
   gate. It is acceptable before external API consumers exist (see OQC-03).
3. `hasUnits` may change only while the property has **no units, no members and no billable accounts**. The guard
   uses the published counts `PropertyRegistryQueries.countUnits`, `ResidencyQueries.countMembers` and a new Receivables
   `accountsExist` query, evaluated in the use case. A violation returns 422 `SETTING_LOCKED`. A race with a first unit
   creation is tolerated as stale and caught by T2 below.
4. T2 (optional, data only): a validation query reports properties whose copy differs from the template they were
   created from. It reports mismatches and never corrects them.

## Consequences

- Positive: templates become versionable data, which VX-02 needs, and a template never changes an existing property.
  A mixed campus can later choose its billing basis when it is provisioned.
- Negative: a pre-existing property keeps whatever copy it has, so a wrong copy must be fixed by an explicit settings
  edit. The guard adds one cross-context fan-out to a rare write.
- Neutral: `billingBasis` stays informational. No code reads it (Track A §1.1).

## Migration and transition plan

| Step | Release | Change |
|---|---|---|
| Expand | I8 (if ruled a defect) | Code only: the reads switch to the copy. Typed settings validation and the `SETTING_LOCKED` guard. No schema change |
| Migrate | same | Run T2 once on every environment. Fix mismatches by hand only with owner approval |
| Contract | — | None |

No feature flag. This is defect behaviour, not a new feature.

## Test obligations

Names use the owner-assigned OQ id, or ORG-03, until a requirement exists.

- `ORG-03: a template version change does not alter hasUnits of an existing property` (integration, Testcontainers).
- `ORG-03: getBillingProfile returns the property's copied defaultChargeHeads`.
- `ORG-03: PATCH settings with an unknown key or a wrongly typed value is 400`.
- `ORG-03: hasUnits cannot change once a unit, member or billable account exists (422 SETTING_LOCKED)`.
- Isolation: a tenant-B settings PATCH on a tenant-A property id returns 404 (NFR-08).

## Open questions and rulings needed

- OQC-01: is H2 an MVP defect against BRD §5 / ORG-03? The owner rules.
- Is the `hasUnits` guard right, or should `hasUnits` be immutable after provisioning? The BRD says editable, so the
  guard is proposed.

## Links

- R2 §1 (H2), §5 W0: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3 §4.4: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Track A H2: [../../tracks/A-platform-baseline.md](../../tracks/A-platform-baseline.md)
- 03 disposition: [../../03-cross-functional-review.md](../../03-cross-functional-review.md)
- Schema delta T2: [../schema-deltas.md](../schema-deltas.md)
