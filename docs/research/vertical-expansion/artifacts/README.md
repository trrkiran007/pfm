# Artifacts — dev-ready drafts for a business Go

2026-12-13 · **Draft, non-binding.** These are inputs to a BRD revision and to the gated iteration workflow
(plan → owner approval → slices → sign-off). They are not a replacement for either. ADR drafts are numbered
`VX-nn`. They move into `docs/adr/` only after the owner approves them. Open-question candidates `OQC-nn` move
into `docs/OPEN_QUESTIONS.md` only through owner triage.

| Artifact | Use it to | Notes |
|---|---|---|
| [brd-amendment-draft.md](brd-amendment-draft.md) | Draft the BRD revision: about 120 requirement rows under new prefixes (HSG, CNS, LSE, ALC, INT, CMP, MNT, VIS) plus extensions, §7 amendments A-1..A-12, templates, E2E-11..25, NFR-21..31, and a wave → R1/R2/R3 mapping | Requires the owner's Go and adviser input |
| [epics-and-stories.md](epics-and-stories.md) | Plan iterations: 20 epics, 135 stories, Given/When/Then with permission and isolation criteria, test name prefixes | The bottom-up sum is about **46 TI**, the top end of R3's top-down 33–44 TI. Use it as the upper bound. |
| [backlog.csv](backlog.csv) | Import into a backlog tool (135 rows) | Covers every matrix gap except the deliberately rejected CLN-G17, CLN-G19 and HOSL-G27 |
| [template-definitions.yaml](template-definitions.yaml) | Seed the 9 org-type templates as data (ORG-03) | Every charge head is flagged `ca_confirmation_required: true` |
| [adr-drafts/](adr-drafts/README.md) | Decide architecture: VX-01..VX-18, with options, consequences, transition plans and test obligations | CAP-06 (rating bases), CAP-07 (adjustments, mostly R1 BIL-15/16/17) and CAP-17 (portfolio layer) have no ADR draft yet. Write them at iteration planning. |
| [schema-deltas.md](schema-deltas.md) | Plan migrations: one file per schema, expand → migrate → contract, with the V1–V3 transition rule | Evidence checked against migrations |
| [context-map.md](context-map.md) | See current and proposed contexts, published queries and commands, events, and a mermaid diagram | New contexts: leasing, allocation, compliance, maintenance, visitors, integrations |
| [security-privacy-model.md](security-privacy-model.md) | Threat model T01–T23, children's-data controls, money-out controls, PII allowlist, retention, crypto-shredding subjects, SSO/SCIM/SSRF, breach outline | Retention periods are suggestions for counsel |
| [test-strategy.md](test-strategy.md) | Test plan per theme, isolation (`ps_system` and worker), concurrency, simulated clock, synthetic seed, E2E-V01..V15, k6 at 30k, runbooks, alerts, SLOs | Extends CLAUDE.md §13 |
| [risk-register.md](risk-register.md) | Track risks RR-01..RR-47 against decisions D1–D19 | |
| [open-question-candidates.md](open-question-candidates.md) | Owner triage of OQC-01..12 | **OQC-01 and OQC-02 concern the current MVP** |
| [discovery-pilot-and-economics.md](discovery-pilot-and-economics.md) | Business discovery, sizing, competitors, economics skeleton, go/no-go checklist, wedge 1a pilot plan | Numbers marked ⚑ are placeholders |

**Corrections the ADR author found while checking evidence**, now reflected in the report:

- The invoice series year already comes from the posting day (`posting.ts:272`), so VX-08 is narrower than
  first thought.
- Run snapshots are already stored per item (`0034:96,110`).
- The collecting-entity event is `receivables.collecting-entity.changed.v1`; VX-06 extends it.
- TDS settlement needs a **BR-MNY-04** amendment (VX-11).
