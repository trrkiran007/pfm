# ADR-0016: Payment webhook ingestion and tenant resolution

- Status: Proposed (I5 slice 4; for the owner to accept)
- Date: 2026-11-27
- Origin: I5 slice 4 brief (webhook, server verification, idempotency); OQ-107, OQ-115; I5 slice 1 record "a narrow webhook
  tenant resolver (slice 4)"

## Context

Razorpay calls `POST /api/v1/webhooks/payments/razorpay/{credentialId}` without any of our tokens. The URL names a gateway
credential and nothing else, yet every receivables row lives behind tenant and property RLS (ADR-0004), and ps_system is
narrowed to the outbox and the scheduler's tenant directory (H-1; the QA catalogue and slice 1 guard tests assert that ps_system
holds nothing on any receivables table but the outbox). The handler must verify the signature with the credential that owned the
order (ADR-0010, OQ-115), answer fast, never lose a captured payment, apply each payment once (BR-PAY-02) and keep no card or
bank data (BR-PAY-09).

## Decision

Route and body

- The route is `/api/v1/webhooks/payments/razorpay/{credentialId}`, the path the contract has published since slice 1
  (`razorpayWebhookPath`). The global prefix no longer excludes a root `/webhooks` path; nothing is served there.
- The body is read raw (a dedicated raw parser for this route only, 256 KB) so the signature covers the exact bytes; no JSON
  parser touches it before the check. Headers `X-Razorpay-Signature` and `X-Razorpay-Event-Id`.

Tenant resolution

- `WebhookCredentialResolver` is an application port. The adapter `TenantScanCredentialResolver` uses only grants that already
  exist: the ps_system tenant directory (migration 0024: tenant ids and status) enumerates tenants, and the credential is looked
  up as ps_app in each tenant's own RLS transaction (tenant named explicitly, property unset) until its owner is found. Only the
  tenant, property and collecting entity of the credential leave the adapter. Every further query runs in that tenant and
  property's RLS transaction.
- Not chosen now: a column grant `SELECT (id, tenant_id, property_id, collecting_entity_id)` on `gateway_credential` to ps_system,
  which is O(1) but contradicts two existing assertions (QA catalogue: ps_system holds nothing on receivables tables but the
  outbox; slice 1 guard: ps_system cannot read `gateway_credential`). Proposed to the owner as an OQ; the port lets the adapter
  change without touching the use case. The scan costs one short read per tenant until the owner is found; acceptable for MVP
  tenant counts, to be revisited before tenant counts grow.

Verification and storage

- The signature is HMAC-SHA256 (hex) of the raw body under the credential's webhook secret, compared in constant time; the
  secret is opened from its envelope inside the adapter call only. A replaced credential keeps verifying its own orders
  (OQ-115).
- Every delivery is stored in `receivables.gateway_event` in the resolved tenant and property before the answer. A bad or
  missing signature stores only the SHA-256 of the body (no event id, type or body), changes nothing else, answers 400
  `WEBHOOK_SIGNATURE_INVALID` and increments `receivables_webhook_verification_failed` (NFR-13).
- A verified event is unique per credential and gateway event id (one merchant account per credential, PAY-08), so the same
  Razorpay event delivered to two credential URLs is not mistaken for a duplicate. Its stored body is a projection: event type,
  account id, creation time, and the payment's and order's ids, amounts, currencies and statuses. Contact, email, VPA, card,
  bank and notes fields are dropped before storage (BR-PAY-09, CLAUDE.md section 10); the payload hash covers the whole raw body.

Application: inline, after the raw event is committed

- The handler commits the raw event in one transaction, then applies it in a second transaction that writes the inbox row
  `(receivables.gateway-webhook, gateway_event.id)` and marks the event processed with its outcome. Chosen over a worker job
  because the posting is one short database transaction with no I/O (ADR-0007), the payer's return and E2E-03 see the receipt at
  once, and the gateway's own redelivery is the retry: a lock wait or a collision (409) or any unexpected failure (500) leaves the
  event unprocessed and the gateway delivers it again; a delivery of an event already processed answers 200 and changes nothing.
- The application is shared with server verification (`POST .../payments/{id}/verify`): both lock the posting gate FOR SHARE,
  the payer's account and the payment row FOR UPDATE (ADR-0015 addendum E), so a webhook and a verification racing produce one
  payment and one receipt. Idempotency is on the payment row's state and the gateway payment id, unique per credential.
- Outcomes: `applied`, `failed`, `duplicate`, `ignored` (events the flow does not act on), and the review outcomes
  `unknown_order`, `foreign_order` (an order of another credential, OQ-107), `amount_mismatch`, `second_capture`,
  `captured_after_failure` and `refused` (a deterministic posting refusal rolled back to its savepoint). A review outcome is
  stored with `needs_review`, answered 200 and alerted (`receivables_gateway_event_review`); it is never applied to another
  entity. Successes and failures are counted for the payment failure rate.

## Consequences

- Positive: no new cross-tenant grant; the signature is checked before anything is parsed; every delivery is accounted for; a
  duplicate or a race never posts twice; no payer data is stored.
- Negative: resolution reads once per tenant until the owner is found; an event whose application fails deterministically is
  stored as `refused` and needs an operator; an event left unprocessed after the gateway stops retrying (24 h for Razorpay) needs
  a sweep (recorded for I8 hardening).
- The API process holds a small ps_system pool (`DATABASE_SYSTEM_URL`) for the tenant directory.

## Related requirements

PAY-01, PAY-03, PAY-08, BR-PAY-01, BR-PAY-02, BR-PAY-03, BR-PAY-09, NFR-08, NFR-13, E2E-03; ADR-0004, 0006, 0007, 0010, 0011, 0015.
