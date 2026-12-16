# SV-02: Money-boundary guard rules G1–G8

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Becomes an ADR (amending ADR-0005) only
  after owner approval; it is the **first** engineering step of the vendor layer.
- Date: 2026-12-13
- Origin: R2-F01, R2-F02, R2-F08 (guard rewrite cross-reference), R2 §6 "Guard rules"; R3-F17; 01 §3 "Architecture
  guard"; replaces REG-G18
- Themes: SVC-18
- Wave / lane: step **G** of the common minimal slice (01 §12.2), about 0.5–1 TI, **before any vendor code**. Protects
  both studies (it also gates VX-05/06/09/10/11).
- Depends on: SV-01 (the rules it enforces). Depended on by: SV-03 to SV-12.
- Amends: ADR-0005 (published surface becomes two files for Receivables); earlier VX-06 (relationship code joins the
  route work).

## Context

Evidence checked on branch `i7-communications`:

- `.dependency-cruiser.cjs:111-123` (`application-cross-context-only-via-public`) lets any application package import
  any other context's `src/public.ts`. It does not look at `apps/*/src/composition/**`, where cross-context ports are
  actually bound (`apps/api/src/composition/build.ts:105-112` imports `AccountStandingQuery`, `AdvanceCreditQuery`,
  `BookingChargeQuery`, `BookingCheckout`, `BookingStaffPayments` from `@propsquare/application-receivables/public`;
  `BookingCheckout` is constructed at `build.ts:579-588`).
- `packages/application/receivables/src/public.ts:5-47` mixes read-only queries (`UnitInvoiceQuery`,
  `BookingChargeQuery`, `AdvanceCreditQuery`, `AccountStandingQuery`, `createNoticeDisplayQueries`) with money
  commands (`BookingCheckout`, which opens a gateway order; `BookingStaffPayments`; `BookingSettlement`). A context
  that needs only `AccountStanding` is allowed checkout as well.
- The only precedent is a per-context source scan, `packages/application/bookings/src/receivables-boundary.test.ts`
  (OQ-208).
- `PaymentGateway.createOrder` is referenced in application code only from
  `packages/application/receivables/src/online-payments.ts` (and its port in `ports.ts`).
- The API composition is a single 932-line `build.ts`; the worker already has partial per-context files
  (`apps/worker/src/composition/{bookings-jobs,online-payments,receivables-deps,receivables-runs}.ts`).
- Presentation drift exists today: `apps/worker/src/bookings/notification-attempts.ts:2` imports the receivables
  package root (`ReceivablesNotifier`), and `apps/worker/src/render/qr.ts:1` likewise. dependency-cruiser does not see
  `apps/**`, so G1/G3 must add presentation rules with an explicit, reviewed exception list.
- Pins today: `payment.purpose IN ('invoices','booking')` (`0066_receivables_payment_online_fix.sql:11`);
  `number_series.series IN ('invoice','opening','receipt')` (`0051_receivables_receipts.sql:100-102`); one live
  credential per entity (`0046_receivables_gateway_credential.sql:42-43`). No `relationship_code` exists on
  `receivables.collecting_entity` (`0029_receivables_foundation.sql:20-46`).

## Decision

Eight rules, landed together, each with a mechanism and a named test. Package names follow CLAUDE.md §2
(`@propsquare/<layer>-<ctx>`); new contexts are `vendors`, `visitors`, `integrations`, `estate-ops` (PG schema
`estate_ops`).

1. **G1 — vendor-facing contexts never import Receivables.** No file under
   `packages/{domain,application,infrastructure}/{vendors,visitors,integrations,estate-ops}/` or their presentation
   (`apps/api/src/modules/{vendors,visitors,integrations,estate-ops}*`, `apps/worker/src/{vendors,visitors,integrations,estate-ops}/`)
   imports a specifier matching `receivables`.

   ```js
   {
     name: 'g1-vendor-contexts-never-import-receivables',
     comment: 'SV-02 G1 (BR-VND-02): money stays in Receivables; vendor-facing contexts use their own ports.',
     severity: 'error',
     from: { path: '^(packages/(domain|application|infrastructure)/(vendors|visitors|integrations|estate-ops)/|apps/(api/src/modules|worker/src)/(vendors|visitors|integrations|estate-ops))' },
     to: { path: 'receivables', pathNot: '^packages/contracts/src/events/receivables' },
   },
   ```

   The one exception is the **event contract** (`packages/contracts/src/events/receivables.ts`): `estate-ops`
   consumes Receivables' settlement events (SV-04) through their published Zod schemas, which carry ids, paise and
   states only. Plus a source-scan test cloned from `receivables-boundary.test.ts` (catches dynamic `import()` and string paths that
   dependency-cruiser misses).

2. **G2 — split the published surface.** `packages/application/receivables/src/public.ts` exports **queries only**
   (`AccountStandingQuery`, `AdvanceCreditQuery`, `BookingChargeQuery`, `UnitInvoiceQuery`, notice display queries).
   A new `src/public-commands.ts` exports `BookingCheckout`, `BookingStaffPayments`, `BookingSettlement`. Package
   `exports` gains `./public-commands`. The existing rule's `pathNot` admits both files; a new rule restricts who may
   import the commands file:

   ```js
   {
     name: 'g2-receivables-commands-importer-allowlist',
     comment: 'SV-02 G2: only the bookings composition binds Receivables money commands.',
     severity: 'error',
     from: { pathNot: '^apps/(api|worker)/src/composition/(bookings|bookings-jobs|receivables[^/]*)\\.ts$|^packages/application/receivables/' },
     to: { path: '^packages/application/receivables/(src|dist)/public-commands\\.(ts|js|d\\.ts)$' },
   },
   ```

   A source-scan test does the same for the bare specifier `@propsquare/application-receivables/public-commands`
   (dependency-cruiser resolves workspace aliases only when `tsConfig` is wired; the test does not depend on that).

3. **G3 — one composition file per context, with a binding test.** `apps/api/src/composition/build.ts` is split into
   `composition/<ctx>.ts` files plus a thin `build.ts` that wires them (the worker follows its existing pattern).
   - `composition/{vendors,visitors,integrations}.ts` import nothing from `application-receivables`.
   - `composition/estate-ops.ts` imports only `@propsquare/application-receivables/public` and binds **only**
     `AccountStandingQuery` (SV-04 dues check).
   - Binding test (OQ-208 pattern): parse each composition file's imports and assert the allowlist per context; assert
     `visitors.ts` binds no `AccountStandingQuery` (SV-01 essential access).

4. **G4 — Receivables consumers are a declared effect-class map.** Receivables' worker registration exports
   `RECEIVABLES_CONSUMERS: ReadonlyMap<EventType, EffectClass>` with classes:
   - `draft_or_autopost_by_receivables_rule` (e.g. `estate-ops.permit.approved.v1` → drafts fee and deposit demands
     under origin keys; posting follows Receivables' own stored setting);
   - `assignment_only` (e.g. a future `leasing.agreement.activated.v1` → fee-plan assignment to a vendor account);
   - `saga_settlement` (the existing `bookings.booking.*` decisions of ADR-0006).

   A contract test fails if (a) any `vendors.*`, `visitors.*` or `integrations.*` type appears in the map; (b) a handler
   is registered for a type absent from the map; (c) a handler of class `draft_or_autopost…` or `assignment_only`
   reaches `PaymentGateway`, `GatewayVault` or the receipt series (checked by a spy-port harness).

5. **G5 — gateway order creation has two callers.** `PaymentGateway.createOrder` and `gateway-vault` are referenced only
   from `packages/application/receivables/src/{online-payments,booking-checkout}.ts`, their tests, and the receivables
   composition. dependency-cruiser rule on `packages/infrastructure/receivables/src/(razorpay-gateway|gateway-vault)`
   from anywhere but `packages/infrastructure/receivables/` and `apps/*/src/composition/receivables*`; plus a
   source scan for the identifier `createOrder`.

6. **G6 — schema pins.** A SQL catalogue test (`pg_constraint` / `pg_get_constraintdef`) pins:
   - `receivables.payment.purpose` ⊆ {`invoices`, `booking`};
   - `receivables.collecting_entity.relationship_code` ∈ {`owner_association`, `developer_agency`, `institution`,
     `affiliate_counsel_approved`} (added by SV-07's migration; NOT NULL after backfill to `owner_association` or
     `developer_agency` per tenant setting) — **no `vendor` value, ever**;
   - `receivables.number_series.series` kinds (today `invoice`, `opening`, `receipt`).

   Any migration that widens one of these must carry a header line `-- ADR: <ADR id>` naming an accepted ADR; a
   migration lint (same job as R2-F14's NOT VALID lint) fails otherwise.

7. **G7 — no money columns outside Receivables.** An `information_schema.columns` test over every schema except
   `receivables` and `audit` fails on a column name matching
   `^(gateway_|.*order_id$|.*payout.*|.*commission.*|.*settlement.*|.*wallet.*)` and on any `*_minor` column not named
   `recorded_*_minor` (procurement, SV-09) or a declared non-money integer (`*_qty`, `*_units`, `*_count`). Exceptions
   are an explicit list in the test with an ADR reference (bookings' existing price snapshot columns are listed by
   name).

8. **G8 — OpenAPI lint.** A companion to `pnpm openapi:diff`: no operation tagged `vendors`, `visitors`, `integrations`
   or `estate-ops` has an `operationId` or path segment matching `checkout|order|pay(?!ment-handle)|settle|payout`, no
   request or response schema in those tags has a property matching `amount|.*Minor$` except `recorded*Minor`, and no
   response anywhere contains a credential-shaped property (`secret|keySecret|apiKey|webhookSecret`).

9. **Order of landing.** G2 and G3 first (mechanical refactor, no behaviour change, existing tests green), then G1/G5
   rules (they pass vacuously until the contexts exist, which is the point), then G6/G7 tests, then G8. The fail-closed
   `invoice_guard` rewrite (R2-F08) is a sibling task in the same step, specified in SV-07 decision 6.

10. **Never behind a flag.** G1–G8 are CI gates. A flag may turn a feature off, never a control (01 §12).

## Consequences

- Positive: the posture (SV-01) becomes a build failure instead of a review comment; the risky dependency (vendor flow
  → checkout) becomes visible where it is actually bound.
- Positive: splitting `build.ts` reduces merge conflicts for three parallel lanes.
- Negative: about 0.5–1 TI of refactoring with no feature output; every future Receivables command needs an allowlist
  decision.
- Negative: G7's name-based scan can false-positive; the exception list is reviewed like an ADR.
- Risk: the existing presentation imports of the receivables root (`notification-attempts.ts`, `render/qr.ts`) must be
  moved to `public.ts` or listed as reviewed exceptions, or G1-style presentation rules cannot be generalised.

## Alternatives considered

| Option | Why not |
|---|---|
| REG-G18 as written ("fails if any vendor flow writes to receivables") | Already impossible at schema level; misses the real paths (published commands, composition binding, relationship code) (R2-F01, R3-F17) |
| Review-only enforcement | Not testable; the study's whole posture rests on it |
| Separate `payments` context to isolate gateway code | Splits Receivables, which CLAUDE.md §3 forbids (BR-MNY-04/05 need one transaction) |
| ESLint `no-restricted-imports` only | Does not see composition wiring semantics or the DB; kept as a fast local hint, not the gate |

## Requirement and finding references

- Candidate `BR-VND-02` (P2) and the BRD architecture NFR the owner chooses for it; NN 3, 4, 9, 11.
- Findings R2-F01, R2-F02, R2-F14, R2-F22, R3-F17. Threat T-V23. Gap REG-G18.

## Tests that prove it

- `BR-VND-02 (G1): no vendors, visitors, integrations or estate-ops source imports a receivables package` (source scan
  + `pnpm arch:check`).
- `BR-VND-02 (G2): public.ts exports no class whose port reaches PaymentGateway` (type-level test + scan).
- `BR-VND-02 (G2): only bookings and receivables composition files import public-commands`.
- `BR-VND-02 (G3): estate-ops composition binds AccountStandingQuery and nothing else from receivables`.
- `BR-VIS-01 (G3): visitors composition binds no AccountStandingQuery`.
- `BR-VND-02 (G4): RECEIVABLES_CONSUMERS has no vendors.*, visitors.* or integrations.* key; every registered handler
  is in the map`.
- `BR-VND-02 (G5): createOrder is referenced only from online-payments and booking-checkout`.
- `BR-VND-02 (G6): collecting_entity.relationship_code admits no vendor value; payment.purpose and series kinds are
  pinned` (Testcontainers catalogue test).
- `BR-VND-02 (G6): a migration widening a pinned CHECK without an ADR header fails the lint`.
- `BR-VND-02 (G7): no money-shaped column outside receivables except recorded_*_minor and the listed exceptions`.
- `BR-VND-02 (G8): vendor-facing OpenAPI tags carry no checkout, order, pay or amount semantics`.

## Open questions

- Owner: should G1–G8 be one ADR amending ADR-0005, or an addendum to ADR-0005 plus a CI section in ADR-0010?
- Architect: do the existing receivables-root imports in `apps/worker/src/bookings/notification-attempts.ts` and
  `apps/worker/src/render/qr.ts` move to `public.ts` (preferred) or become listed exceptions?
- Default `relationship_code` for existing entities: one tenant-level setting, or per entity at backfill with a staff
  confirmation screen?
