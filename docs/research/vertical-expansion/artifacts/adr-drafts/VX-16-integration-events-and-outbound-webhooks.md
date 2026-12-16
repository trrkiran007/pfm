# VX-16: Integration events and outbound webhooks (anti-corruption layer)

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 16, §3 "Integration"; R2-F11; R3-F04, F11; 03 C5; decision D8 as amended (03 §3)
- Themes: CAP-15 (integration platform: public API with service accounts, outbound webhooks, roster sync, exports)
- Wave: **W4**, parallel to W3. **CAP-15 is a prerequisite of the school wedge** (R2-F07: SIS roster sync).
- Requires: ADM-09 (public API keys and outbound webhooks, R3) pulled forward by the BRD revision. **D8 as amended**:
  the public API is pulled forward only with a signed wedge-3 design partner. Wedges 1–2 do without it, and the school
  wedge needs it. The OQ-341/OQ-345 allowlist pattern is binding.
- Depends on: VX-17 (service accounts). Depended on by: VX-03 (ERP roster creates guardian links), VX-15 (HIS codes
  in), E2E-V10.

## Context

- Internal events are `<context>.<aggregate>.<event>.v<n>`, additive only, with a breaking change shipped as `v<n+1>`
  alongside the old for one release (CLAUDE.md §9; ADR-0005 addendum A, OQ-343). Examples in code:
  `receivables.invoice.posted.v1`, `receivables.payment.succeeded.v1`, `bookings.booking.confirmed.v1`.
- The first draft said outbound webhooks come "from the outbox (ADR-0006)". If internal event schemas become partner
  contracts, they freeze, and every internal refactor becomes a partner-breaking change (R2-F11).
- The PII guard on notice data was a key denylist that leaked (`invoiceNo`, `phone`, `pan`). OQ-341 replaced it with an
  allowlist by key suffix (`*Id` UUID, `*Minor`, `*At`, codes) (`docs/OPEN_QUESTIONS.md:439`). The study's first
  integration-contract test was again a denylist (R3-F04).
- Customer-supplied webhook URLs bring SSRF risk (T16). SCIM and API tokens are long-lived tenant credentials (T15).

## Decision drivers

- §5: internal events stay private to the modular monolith. Partners get a separate, versioned contract.
- Non-negotiable 11: delivery is driven from the outbox, at-least-once, with idempotent consumers.
- §10 and non-negotiable 14: no PII in payloads. Ids only.
- §11: secrets only in the vault. Tokens are hashed at rest.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Expose internal events directly | No mapping | Freezes internal schemas. Leaks internal vocabulary. Partners see every refactor |
| **B. A separate integration contract plus an `integrations` context that consumes internal events and maps them** | Anti-corruption layer. Per-subscriber signing, retry, DLQ and replay owned in one place | A mapping layer to maintain. Two event catalogues |

## Proposed decision

Option B.

1. **Integration contract** under `packages/contracts/integrations/**`, with types in their own namespace
   `ext.<aggregate>.<event>.v<n>` (for example `ext.invoice.posted.v1`, `ext.receipt.issued.v1`,
   `ext.booking.confirmed.v1`, `ext.member.updated.v1`). It is versioned independently, additive only, and published
   with the OpenAPI document. The oasdiff gate covers it.
2. **Allowlist PII guard.** A CI lint walks every integration and event schema and fails on any key outside the
   allowlist: `*Id` (UUID), `*Minor` (integer paise), `*At` (ISO timestamp), `*Date` (`YYYY-MM-DD`), `*Code` (documented
   code), `currency`, `version`. **Free text is banned. Document numbers are banned** (ADR-0008). Names, UHIDs, Aadhaar,
   diagnoses, mobile numbers and emails never appear.
3. **`integrations` context**:
   - `subscription`: url, event-type allowlist, signing secret (envelope-encrypted, write-only, previous-secret window
     for rotation like OQ-378), status `active → disabled`.
   - `delivery`: attempt log, status, next attempt.
   - The `integrations` consumer reads internal events through its inbox, maps them to `ext.*`, and enqueues deliveries
     (BullMQ `jobId` = delivery id).
4. **Outbound delivery**:
   - Payload and signature: HMAC-SHA256 over timestamp + body, ids-only payload.
   - Retries: exponential backoff, 5 attempts by default (§9), then the dead-letter record and alert.
   - Auto-disable after N consecutive failures, with tenant notification. Replay by event id.
5. **SSRF controls**:
   - HTTPS only.
   - Resolve the host and **deny** private, loopback, link-local (including 169.254.169.254 metadata), CGNAT
     (100.64/10), multicast and IPv6 ULA/link-local ranges.
   - **Pin the resolved IP** for the connection (no DNS rebinding). **No redirects.**
   - Egress through a dedicated proxy; connect and read timeouts; a response size cap.
   - Registration-time validation **and** a re-check on every delivery.
6. **Inbound**:
   - Roster or cohort sync and sponsor payments use the public API with **service accounts** (VX-17): tenant-scoped,
     property- and permission-scoped, hashed tokens never returned after creation, rotatable, rate-limited, audited.
   - Roster sync is idempotent on the external reference and **never auto-deletes members** (drift report only, R3 §7.1).
7. **Internal events stay private.** Nothing outside the monolith subscribes to `<context>.*` types.

## Consequences

- Positive: partners get a stable contract and internal events can evolve. PII safety is enforced by CI, not review.
- Negative: a mapping layer per exposed event. A second catalogue to document.
- Risk: SSRF controls must be tested at the network level, not just by URL parsing.

## Migration and transition plan

New schema `integrations` (delta IN1). Identity adds service accounts (I2). New contract package path. Flags
`int.webhooks` and `int.service_accounts`. No contract steps on existing tables.

## Test obligations

Placeholder ids `CAP-15.n`.

- `CAP-15.1: allowlist PII guard rejects any integration schema key outside the allowlist (CI lint)` (R3-F04).
- `CAP-15.2: SSRF: private, loopback, link-local, metadata, CGNAT, IPv6 ULA and redirect targets are refused; a
  DNS-rebinding host is refused at delivery`.
- `CAP-15.3: deliveries are HMAC-signed; a rotated secret verifies with the previous secret during the window`.
- `CAP-15.4 (concurrency): duplicate and reordered roster events are idempotent; no member auto-deleted`.
- `CAP-15.5 (simulated clock): subscriber auto-disable after N failures; tenant notified`.
- `CAP-15.6: service-account token hashed, scoped to tenant (and property), never returned after creation`.
- Isolation: the `ps_system` outbound relay and the inbound service-account tenant lookup each name an explicit tenant.
  Subscription ids across tenants give 404. E2E-V10.

## Open questions and rulings needed

- D8 (as amended): pull forward with a signed wedge-3 design partner, or for the school wedge.
- Partner event catalogue v1: which `ext.*` types. Discovery with ERP and HIS partners.
- Tally and payroll-deduction exports (RPT-11) are file exports, not this contract.

## Links

- R2-F11: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F04, F11, T07, T15, T16: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0005](../../../../adr/0005-inter-context-communication.md), [ADR-0006](../../../../adr/0006-transactional-outbox-and-bullmq.md), [ADR-0018](../../../../adr/0018-communications-pipeline.md) (allowlist pattern)
