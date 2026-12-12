# 04 — Bigger picture: production readiness and gaps

Snapshot 2026-11-26. Readiness labels in this document: **`[BUILT]`** exists in the repository and is
exercised by CI; **`[PARTIAL]`** some of it exists; **`[TBD / PENDING]`** nothing exists yet. Where an
item belongs to an iteration or gate, the README labels are added.

This document lists artefacts. It does not decide anything: each gap that needs an owner decision is
repeated in section 9 as a candidate for `docs/OPEN_QUESTIONS.md`.

## Readiness heat map

| Area | Readiness | Blocking launch? |
|---|---|---|
| Application code (MVP features) | `[PARTIAL]` I0–I4 built, I5 under way, I6–I8 pending | Yes |
| Automated tests and CI gates | `[BUILT]` | — |
| Infrastructure as code and deploy pipeline | `[TBD / PENDING]` | Yes |
| Staging environment | `[TBD / PENDING]` (PI-01..16 all open) | Yes (BRD: all E2E on staging) |
| DR, backup, incident response | `[TBD / PENDING]` | Yes (NFR-05) |
| Security assurance (threat model, pen test, ASVS L2) | `[PARTIAL]` controls built, assurance not | Yes (I8 exit: no high findings) |
| DPDP compliance | `[PARTIAL]` crypto-shredding built, legal review open | Yes (LG-04) |
| Messaging compliance (DLT, WhatsApp templates) | `[TBD / PENDING]` | Yes (LG-02, LG-03) |
| Payments regulatory | `[TBD / PENDING]` | Yes (LG-01) |
| Tax / GST sign-off | `[TBD / PENDING]` | Yes (LG-05) |
| FinOps model | `[TBD / PENDING]` | Yes (NFR-20, PI-13) |
| Customer onboarding playbook | `[PARTIAL]` import APIs built, playbook absent | Pilot |
| Operational runbooks | `[TBD / PENDING]` (`docs/runbooks/` does not exist) | Yes |
| Sales and partner collateral | `[TBD / PENDING]` | Commercial launch |

---

## 1. Infrastructure as code and Kubernetes (PI-01..16)

ADR-0009 decides Terraform for cloud resources, Helm for workloads, GitHub Actions for CI/CD, migrations
as a separate job before rollout, zero-downtime rolling deploys. The repository has:

| Artefact | State | Evidence |
|---|---|---|
| Local stack (Compose: PG16, Redis 7, SeaweedFS) | `[BUILT]` | `docker-compose.yml`, `infra/docker/*` |
| DB roles script (local only) | `[BUILT]` | `infra/docker/postgres/init/01-roles.sql` |
| CI verify job | `[BUILT]` | `.github/workflows/ci.yml` |
| oasdiff gate on push to main vs last tag | `[BUILT]` | `infra/ci/openapi-diff.sh` |
| Bucket policy | `[PARTIAL]` AWS-dialect template, explicitly unapplied (OQ-109) | `infra/terraform/object-storage/` |
| Application Dockerfiles (api, worker with Chromium, web) | `[TBD / PENDING]` | none in repo |
| Image build, scan (SBOM, CVE) and registry push | `[TBD / PENDING]` | — |
| Terraform/OpenTofu modules: LKE cluster, node pools, managed PG16 (+replica), Object Storage buckets, VPC/private network, firewall, DNS, certificates | `[TBD / PENDING]` | no `.tf` files |
| Terraform state backend and locking | `[TBD / PENDING]` | — |
| Helm charts: api, worker, web, PgBouncer, Redis (persistent volume), ingress, HPA, PodDisruptionBudget, network policies | `[TBD / PENDING]` | — |
| Migration job (runs as `ps_migrator`, before rollout) | `[TBD / PENDING]` (runner exists: `packages/infrastructure/platform/src/migrations/runner.ts`) | — |
| Secrets delivery (vault → pods) for `AUDIT_KEK`, `RECEIVABLES_KEK`, `AUTH_OTP_PEPPER`, `MFA_SECRET_KEY`, `AUTH_JWT_PRIVATE_KEY`, DB URLs | `[TBD / PENDING]` (PI-10, PI-15, PI-16) | — |
| Deploy workflow (staging on main, production on tag with approval) | `[TBD / PENDING]` | — |
| Seed/demo tenant job for staging | `[PARTIAL]` seed exists (`pnpm db:seed`), no staging job | — |

**Gate evidence still to collect (all Open):** PI-01 `btree_gist`, PI-02 PITR 15 min with restore
demo, PI-03 replica (I8), PI-04 PG16 policy, PI-05 role model and `ps_system` BYPASSRLS, PI-06 35-day
backups, PI-07 PgBouncer transaction mode, PI-08 private network + TLS, PI-09 object storage
encryption/signed URLs/lifecycle, PI-10 vault/KMS, PI-11 Redis persistence and re-relay drill, PI-12
Chromium sizing, PI-13 cost, PI-14 egress IP, PI-15 pepper consistency, PI-16 receivables KEK.
Any failure of PI-01..03 triggers the AWS Mumbai fallback (ADR-0009).

## 2. Disaster recovery, backup and incident response

| Artefact | State | Target / notes |
|---|---|---|
| RPO 15 min / RTO 4 h objectives | `[BUILT]` as requirements only (NFR-05) | — |
| Backup policy: daily, 35 days, PITR | `[TBD / PENDING]` (PI-02, PI-06) | Managed PG feature; prove restore |
| Quarterly restore test procedure and log | `[TBD / PENDING]` | NFR-05 "restore tested every quarter" |
| Object-storage versioning and cross-region copy decision (India-only residency, NFR-11) | `[TBD / PENDING]` | Second Indian region? Needs owner decision |
| Redis loss drill (re-relay from outbox) | `[PARTIAL]` design and code built (ADR-0006); drill not run (PI-11) | — |
| KEK backup and rotation procedure | `[PARTIAL]` rotation by re-wrap built (migration 0008, `kek_version`); vault backup not | KEK loss makes audit PII and bank details unreadable |
| Post-restore integrity check | `[PARTIAL]` nightly reconciliation job exists; a "run after restore" step is not written | Ledger vs caches, series gaps |
| Incident response playbook (severity levels, roles, comms, status page) | `[TBD / PENDING]` | — |
| DPDP breach notification procedure (NFR-10) | `[TBD / PENDING]` | Depends on LG-04 |
| Payment incident playbook (gateway outage, webhook storm, mis-routed webhook OQ-107) | `[TBD / PENDING]` | — |
| Maintenance windows outside 06:00–23:00 IST (NFR-04) | `[TBD / PENDING]` | — |

## 3. Security threat model, DPDP and penetration testing

### 3a. Threat model (STRIDE outline from the code; formal model `[TBD / PENDING]`)

| Threat | Asset | Built control | Residual / pending |
|---|---|---|---|
| Spoofing a user | Accounts | Argon2id, OTP limits, lockout, rotating refresh with reuse detection, TOTP | Real SMS provider; nonce CSP (OQ-29) |
| Spoofing the gateway | Payment truth | HMAC per credential, success only from webhook or server fetch | `[PENDING: I5]` |
| Tampering with money records | Invoices, ledger, receipts | Append-only, no DELETE grant, triggers freezing posted substance, reconciliation | Payment/receipt tables `[PENDING: I5]` |
| Repudiation | All writes | Audit log, 8-year retention, actor on every row | Audit export controls (ADM-02) built |
| Information disclosure across tenants | All data | FORCE RLS, fail closed, 404, isolation suite in CI | `ps_system` BYPASSRLS paths need continued tests |
| Enumeration via document numbers | Invoices, receipts | UUID ids, numbers never in paths; staff-only number filter, rate limited | Public verification token `[PENDING: I5]` |
| Leaking secrets | Bank details, gateway secrets, PII | Envelope encryption, write-only APIs, log redaction, Sentry scrubbing | KEKs in env until vault (PI-10) |
| Denial of service | API, OTP, payments | Redis rate limits on auth; body limits | WAF/CDN, payment and public-verify limits, k6 at scale |
| Elevation of privilege | Roles | Matrix in use cases, `below_own_level`, self-approval forbidden | Support sessions (ADM-06) `[PENDING: I6–I8]` |
| Supply chain | Dependencies, Chromium | Lockfile, pinned Chromium and oasdiff image | Dependency and image scanning in CI `[TBD / PENDING]` |

### 3b. DPDP Act compliance matrix

| DPDP obligation | PropSquare mechanism | State |
|---|---|---|
| Notice and purpose | Privacy notice at sign-up and invitation | `[TBD / PENDING]` (text and screen) |
| Consent record | Stored consent per purpose and version | `[TBD / PENDING]`; data model has no consent table yet |
| Data minimisation | Documents carry name and unit, never contacts (OQ-78); ids in events and logs | `[BUILT]` |
| Access request (data principal) | Personal-data export (ADM-08) | `[ROADMAP: R1–R3]` |
| Correction | Profile edit (`PATCH /me/profile`) | `[BUILT]` |
| Erasure | Crypto-shredding of audit PII and invoice bill-to name; PDFs removed (ADR-0014, OQ-78) | Mechanism `[BUILT]`; flow `[ROADMAP: R1–R3]` |
| Retention | Audit 8 years configurable; financial records never deleted | `[PARTIAL]` period unconfirmed (Q-09, LG-04) |
| Security safeguards | Encryption at rest, TLS, RLS, ASVS L2 baseline | `[PARTIAL]` (infra pending) |
| Breach notification | Procedure and contacts | `[TBD / PENDING]` |
| Processors and residency | India region for DB, storage, email; Sentry scrubbed; Touchbaze and SMS confirmations | `[TBD / PENDING]` (LG-02) |
| Children's data | Family members may include minors | `[TBD / PENDING]` (not addressed in BRD; see section 9) |
| Legal review | Counsel sign-off | `[TBD / PENDING]` LG-04 |

### 3c. Penetration test checklist (for the I8 exit "no high-severity findings")

`[TBD / PENDING]` — proposed scope:

- [ ] ASVS L2 self-assessment against the built controls (auth, session, access control, validation,
      crypto, error handling, logging, data protection, API)
- [ ] Cross-tenant and cross-property IDOR on every route (automated suite exists; add manual pass)
- [ ] Token handling: refresh reuse, context switch, device sign-out, lockout bypass
- [ ] OTP brute force and rate-limit bypass through IP rotation
- [ ] Webhook forgery, replay, credential confusion (OQ-107, OQ-115)
- [ ] Public receipt verification: token guessing, rate limit, field leakage
- [ ] Signed URL scope, lifetime and key guessing on object storage
- [ ] CSV import injection (formula injection in exports), oversized files
- [ ] PDF renderer SSRF (Chromium loading remote resources from templates, logo uploads)
- [ ] CSP and XSS in the PWA (OQ-29)
- [ ] Infrastructure: Kubernetes RBAC, network policies, DB public exposure, bucket policy
- [ ] Secrets in images, logs, Sentry events

## 4. FinOps and unit economics

NFR-20: under **USD 300 per month** for the first 10 properties. NFR headline: MVP targets 200
properties, 100,000 units and 5,000 concurrent users at 99.5%. No cost model exists in the repo
(`[TBD / PENDING]`, PI-13). The table is a **structure to fill**, not a price list; the figures must
come from the provider's current Mumbai pricing.

| Line item | MVP (10 properties) sizing assumption | Scale (100,000 units) driver | Cost |
|---|---|---|---|
| LKE control plane + nodes (api, worker incl. Chromium, web, Redis, PgBouncer) | smallest HA node pool; staging shares nodes (R-M) | API pods by p95 (NFR-01), worker by render and run throughput (NFR-02) | to price |
| Managed PostgreSQL 16 (+PITR, 35-day backups) | single primary; replica deferred to I8 (R-M) | storage growth from ledger, audit partitions; replica for reporting | to price |
| Object storage + egress | PDFs per invoice/receipt per month | ~2 PDFs per unit per month at 100k units | to price |
| Load balancer, DNS, certificates | 1 | — | to price |
| Observability (Sentry, traces, logs retention) | free/low tiers | event volume | to price |
| Email (SES or equivalent) | invoices + receipts + OTP fallbacks | per message | to price |
| SMS OTP (DLT) | sign-ins | per OTP | to price (often passed through) |
| WhatsApp (Touchbaze) | invoices, receipts, reminders | per conversation; metered per plan (BR-COM-06) | to price |
| Razorpay MDR | borne by collecting entity (own merchant) | — | not platform cost |

Unit economics to derive once priced: infrastructure cost per unit per month, messaging cost per unit
per month, break-even plan price per tier (Q-02 still open).

## 5. Customer onboarding playbook (society migration)

`[PARTIAL]`: the tooling exists; a written playbook does not.

| Step | Tool in the product | State |
|---|---|---|
| Commercial: plan tier, limits | Platform console, seeded plans (OQ-24) | `[PARTIAL]` real tiers open (Q-02) |
| Provision tenant, first tenant admin | `POST /platform/tenants` | `[BUILT]` |
| Property from template; modules; terminology | Properties API and screens | `[BUILT]` |
| Structure (towers, floors, units), bulk generator | Registry API; screens `[PENDING: I6–I8]` (OQ-39) | `[PARTIAL]` |
| Unit CSV import (template download, row errors) | `GET units/import-template`, `POST units/import` | `[BUILT]` API |
| Member CSV import and invitations | `POST members/import` | `[BUILT]` API; delivery fake until I7 |
| Parking inventory, entitlements, draw or allotment import | Parking API | `[BUILT]` API |
| Collecting entity: legal name, **GSTIN**, bank details (masked) | Billing entities screen | `[BUILT]`; GSTIN and bank **verification** procedure `[TBD / PENDING]` |
| Number series, prefixes per GSTIN, FY start month | Series screen (OQ-82..84) | `[BUILT]`; CA sign-off LG-05 |
| Charge heads (HSN/SAC, tax rate), fee plans, assignments | Billing screens | `[BUILT]`; rates set by customer's accountant (Q-07) |
| **Opening balances** (dues and advances, dry run first) | `POST opening-balances/import` (OQ-74) | `[BUILT]` |
| Razorpay merchant onboarding per entity, credential entry | Gateway credential (write-only) | `[IN PROGRESS: I5]`; merchant KYC external (BRD R-03) |
| Payment settings (partial, cash limit, back-dating, cheque credit) | Payment settings | `[IN PROGRESS: I5]` |
| Receipt/invoice document template (logo, signature) | Template (OQ-100) | `[PENDING: I5]` |
| DLT sender ID and templates; WhatsApp templates | External registration | `[LAUNCH GATE / EXTERNAL]` LG-03, COM-15 |
| Go-live checklist: trial run preview, reconcile opening totals to society's books, sign-off by committee | — | `[TBD / PENDING]` |
| Target: new property live within 1 working day (BRD G-6) | — | `[TBD / PENDING]` (measure in pilot) |
| Pilot-specific: Candeur parking billing mode (Q-14) | `prk.billing` setting | Open question |

## 6. Operational runbooks

`docs/runbooks/` is named in `CLAUDE.md` but does not exist. Everything below is `[TBD / PENDING]`
unless stated.

| Runbook | Triggers | Mechanism already built | To write |
|---|---|---|---|
| Nightly reconciliation alert triage | `receivables.reconciliation` mismatch or series gap | Job and finding table `[BUILT]`; never auto-corrects (R-01) | Diagnosis queries, escalation, correction via reversal only |
| Dead-letter queue replay | Alert on `platform.dead_letter` | Id-only dead letters `[IN PROGRESS: I5]`; inbox makes consumers idempotent | Replay command (re-enqueue from outbox by event id), verification, dead-letter growth threshold |
| Outbox lag | Unpublished rows age | Relay with `attempts`, `last_error` | Lag metric and alert (NFR-13), Redis recovery |
| Razorpay key rotation | Scheduled or compromise | New credential id per update; replaced credential keeps verifying its own orders (OQ-115); KEK versioning | Merchant dashboard steps, webhook URL update, overlap window, verification |
| KEK rotation (`AUDIT_KEK`, `RECEIVABLES_KEK`) | Schedule or compromise | Re-wrap by `kek_version` | Rotation job procedure, vault steps |
| Financial year rollover | 1 April (or configured start) | Lazy series creation on first posting; `POST number-series` to open next FY (OQ-84) | Pre-open checklist, prefix review per GSTIN, CA confirmation |
| Invoice run failure / resume | Run `failed` | Resumable, idempotent run, sweep job | Operator resume and discard decision tree |
| Webhook verification failure spike | NFR-13 alert | Counted and alerted `[PENDING: I5]` | Distinguish secret mismatch, attack, misrouted URL |
| Collecting-entity change | Society handover | Next-day effect, blocked with open balances (OQ-04, OQ-67) | Customer communication, bank-detail verification call-back |
| Audit partition maintenance and retention | Monthly | `audit.ensure_partitions(3)` daily | Retention drop procedure (DDL as `ps_migrator`, never row deletes) |
| Cheque bounce operations | Bank return | `[PENDING: I5]` | Front-office steps and resident notice |
| Support session (ADM-06) | Customer ticket | `[PENDING: I6–I8]` | Approval, time box, audit review |

## 7. Product and sales collateral

| Artefact | State | Source material available |
|---|---|---|
| Interactive demo script (Demo Estates: Green Meadows, Meadows Club) | `[TBD / PENDING]` | Seed (`pnpm db:seed`), E2E-02 browser journey |
| Demo environment (staging tenant, reset nightly) | `[TBD / PENDING]` | Needs staging |
| API partner integration guide | `[PARTIAL]` OpenAPI 3 document (151 paths, examples) and typed client exist; no guide | `packages/contracts/openapi/openapi.json` |
| Admin user manual (staff console) | `[TBD / PENDING]` | Screens, en.json strings |
| Resident quick-start (PWA install, OTP, pay, receipts) | `[TBD / PENDING]` | — |
| Security and compliance overview for procurement | `[PARTIAL]` this blueprint and ADRs; no customer-facing version | Documents 01, 02 |
| Pricing sheet | `[TBD / PENDING]` | Q-02 open |
| Pilot success criteria (Candeur) | `[TBD / PENDING]` | BRD goals G-2, G-6 |

## 8. Quality and engineering readiness (what already gives confidence)

| Asset | State |
|---|---|
| Named test per business rule and requirement (NFR-17) | `[BUILT]` through I4 |
| Domain coverage ≥ 80% lines | `[BUILT]` (Vitest preset) |
| Testcontainers integration with real PG and Redis | `[BUILT]` |
| Cross-tenant isolation suite (NFR-08) | `[BUILT]` |
| Concurrency harness (bookings, numbering, invoice runs) | `[BUILT]`; webhooks `[PENDING: I5]` |
| Playwright browser journey (E2E-02), axe | `[BUILT]` |
| k6 performance script (`pnpm test:perf`) | `[PARTIAL]` local only; staging run in I8 |
| Contract gate (OpenAPI generated, oasdiff) | `[BUILT]` |
| Architecture boundary checks | `[BUILT]` |
| CI on `main` after each release push | `[BUILT]` |
| API-08 `fields` on 39 older reads (OQ-87) | `[TBD / PENDING]` I8 |

## 9. Gaps that need an owner decision (candidates for `docs/OPEN_QUESTIONS.md`)

These were found while writing the blueprint. None is decided here.

| # | Gap | Why it matters | Suggested next step |
|---|---|---|---|
| G1 | Webhook path: contracts return `/api/v1/webhooks/payments/razorpay/{id}`; the API excludes `webhooks/*` from the `/api` prefix (CLAUDE.md section 8 shows `/webhooks/...`) | Razorpay would be configured with a URL that 404s | Rule before I5 slice 4 |
| G2 | I5 plan lists migration 0047 as `receivables_payments`; 0047 is `tenancy_flags_i5` | Plan and code disagree | Update `docs/iterations/I5.md` |
| G3 | No consent-record entity in the data model | DPDP consent proof | Add with LG-04 outcome |
| G4 | Minors among family members | DPDP verifiable parental consent | Legal review (LG-04) |
| G5 | Object storage backup/versioning within India | RPO for PDFs and uploads; residency | Decide with PI-09 |
| G6 | Real OTP delivery before any pilot user can sign in | OTP is the primary consumer sign-in; adapter is fake in production composition | Pull a real SMS adapter forward from I7 or accept email/password for pilot |
| G7 | Alert routing (on-call channel, paging) | NFR-13 alerts currently end in logs and Sentry | Decide tool in I8 plan |
| G8 | ADR index lacks ADR-0015 | Discoverability | Add row |
| G9 | ADR-0009 Addendum A names MinIO; Compose uses SeaweedFS | Doc drift | Note in ADR addendum |
| G10 | No Dockerfiles, Helm or Terraform yet, while I0's staging exit criterion is still open | Every later "on staging" exit depends on it | Schedule infra track in parallel with I5–I6 |
