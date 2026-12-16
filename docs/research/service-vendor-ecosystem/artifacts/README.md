# Developer artifacts: service-vendor ecosystem

2026-12-13 · descriptive, non-binding.

These are drafts for the development team to use **after the business gives a Go**. They are not requirements.
Nothing here overrides BRD §7, the ADRs in `docs/adr/` or `docs/OPEN_QUESTIONS.md`. Every proposed ID (BR-VND,
VND, VIS, MLR, PMT, PRC, MTR, SV-xx, OQC-V, RR-V, T-V, E2E-SV) is a candidate until the owner accepts it.

They are built on **revision 2** of the [consolidated report](../01-consolidated-report.md), after the
[cross-functional review](../03-cross-functional-review.md).

## Index

| File | What it gives the team | Start here if you are… |
|---|---|---|
| [adr-drafts/](adr-drafts/README.md) | SV-01..SV-12: posture, money-boundary guards G1–G8, context map, permit process manager, passes and codes, worker privacy, vendor as receivables party, metering, procurement, external roles, partner integrations, promotional comms | an architect or tech lead |
| [context-map.md](context-map.md) | 12 contexts plus `leasing` later; relationships, ownership, "never" rules, module codes and dependencies, ps_system paths | anyone |
| [schema-deltas.md](schema-deltas.md) | About 77 table and delta items per context, expand/contract staging, lock order, reconciliation additions, a 31-step migration sequence, 14 items that must not exist | a backend engineer |
| [event-and-api-catalogue.md](event-and-api-catalogue.md) | About 60 events (kebab-case), about 98 endpoints, 6 state machines | a backend or frontend engineer |
| [epics-and-stories.md](epics-and-stories.md) / [backlog.csv](backlog.csv) | 16 epics, 153 stories, about 49 TI with options (about 40 TI without); gap coverage: 131 of 144 gaps covered, 8 rejected, 5 deferred | product, a delivery lead |
| [brd-amendment-draft.md](brd-amendment-draft.md) | Proposed BRD §7 rules, functional requirements, roadmap retagging, E2E-26..40 (= E2E-SV01..15), NFR-32..43 | the owner, a BA |
| [catalogue-definitions.yaml](catalogue-definitions.yaml) | Configuration as data: 43 vendor families, 121 categories, 46 document types, 25 retention classes, 17 permit kinds, 14 pass kinds, access rules, 31 charge heads, tariff examples, modules and flags | engineers writing seeds |
| [security-privacy-model.md](security-privacy-model.md) | Actors and trust boundaries, threats T-V01..T-V30, pass and code design, worker data model, retention per class, counsel questions | security, the DPO |
| [test-strategy.md](test-strategy.md) | Isolation, concurrency, guard G1–G8 tests, simulated clock, E2E-SV01..SV15, k6 profiles, device lab, exit criteria per pack | QA, the contract-tester agent |
| [risk-register.md](risk-register.md) | RR-V01..RR-V52 and the operational readiness checklist | the delivery lead, ops |
| [open-question-candidates.md](open-question-candidates.md) | OQC-V01..V60 by owner, bundled with LG-01/04/05 | the owner, counsel, the CA |
| [discovery-pilot-and-economics.md](discovery-pilot-and-economics.md) | Discovery per segment pack, pilot metrics, packaging, cost formula, go/kill criteria | product, commercial |

## Corrections found while writing the artifacts

The artifact writers checked the reviews against the code. Where the code disagrees with a review, the code wins:

*Each source document affected (R2, R3, Tracks A, D, E, F and the earlier VX-04/05/06/10/12/14/15 drafts) now
carries a correction notice at the top that points here, plus inline ⚠ markers on the affected rows.*

| # | Item | Correction |
|---|---|---|
| C1 | R2-F08 cites `invoice_guard` in `0031:96-137` | It was last redefined in `0095_receivables_booking_invoice.sql`. R2's settlement-column allowlist leaves out `pdf_key`, which the worker writes after numbering; the fail-closed rewrite must allowlist it or invoice PDFs break (SV-07) |
| C2 | R2 proposes new events `receivables.invoice.settled.v1` and `…reopened.v1` | `receivables.invoice.settlement-changed.v1` already exists (`packages/contracts/src/events/receivables.test.ts:24`). Permits consume that event, extended or as `.v2` (SV-04), rather than two new types |
| C3 | Guard G1 as written blocks every import matching `/receivables/` | That would also block the Receivables **event contracts** that permits must consume. Scope G1 to `application-`/`infrastructure-receivables` packages and allow `packages/contracts` event schemas (SV-02) |
| C4 | dependency-cruiser coverage | `.dependency-cruiser.cjs` does not scan `apps/**`, and two worker files import the receivables package root. Extend the scan before G2/G3 can hold (SV-02) |
| C5 | Underscore event names (R2-F11) | They occurred in VX-12, VX-14 and VX-15 of the earlier study (not VX-16/17), its context map, schema deltas, stories and security model, and in Track D. **Fixed in place on 2026-12-13** (31 names, kebab-case per segment). The ADR-drafts README and SV-03 still quote the old names as before/after examples |
| C6 | VX-10a ledger and advance-origin names | They would collide with the booking-deposit names in `0109` and `0111`. Use distinct `security_deposit_*` names (schema-deltas) |
| C7 | Track E mess shape M2 (caterer as a collecting entity) | Superseded by revision 2: a vendor is never a collecting entity (R2-F02) |
| C8 | Move-out dues check vs the essential-access rule | The rule covers **gate access only**. A dues check before a move-out NOC is a property permission, not access. State this in BR-VND rules |
| C9 | Mailroom module dependency | R2-F20 makes mailroom depend on `visitors`; the context-map draft makes it independent of the `gate` module. Owner to confirm |
| C10 | Pass token kind | R3 asks for random tokens; R2 for signed offline tokens. Resolution: random, hashed tokens by default; signed short-lived tokens only if V9 allows offline (SV-05) |
| C11 | Permit effort | The stories sum to about 6.9 TI for permit v0 plus developer handover, about 0.9 TI over R3's range, because of the association snag workspace, tenant move-in and owner-delegate stories R1 added |

## Corrections to the earlier study's drafts

These apply to `docs/research/vertical-expansion/artifacts/adr-drafts/`; [adr-drafts/README.md](adr-drafts/README.md) has the detail.

- **VX-15** is split into `estate-ops` and `visitors`, and the vendor directory moves to `vendors`.
- **VX-05:** a vendor is a party kind of its own.
- **VX-06:** add `relationship_code`.
- **VX-10:** carve out VX-10a.
- **VX-04:** add a promotional consent purpose.
- **VX-12, VX-14 and VX-15:** kebab-case event names.
