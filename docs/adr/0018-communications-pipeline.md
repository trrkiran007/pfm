# ADR-0018: The communications pipeline, providers and messaging webhooks

- Status: Accepted (I7 plan approved by the owner 2026-12-10; owner rulings OQ-315 to OQ-338)
- Date: 2026-12-10
- Origin: I7 plan (`docs/iterations/I7.md`, Design, slice 0); OQ-12, OQ-36, OQ-51, OQ-59 (architect m3 of I3), OQ-91, OQ-108,
  OQ-144, OQ-261, OQ-317, OQ-318, OQ-325, OQ-331, OQ-333, OQ-335; ADR-0005, ADR-0006, ADR-0008, ADR-0010, ADR-0014, ADR-0016,
  ADR-0017

## Context

Since I1 the contexts notify people through a thin notification port bound to a fake adapter (OQ-12). The I3 to I6 notifiers
call it inside their inbox transaction (OQ-59 m3), so a real provider call would run with a database transaction open and a
rollback could not take back a message already sent. I7 brings the Communications context proper (COM-01 to COM-09, COM-15):
templates, channel policy (BR-COM-01), idempotent delivery (BR-COM-02), reminders checked at send time (BR-COM-03), retries
(BR-COM-04), quiet hours and opt-out (BR-COM-05), metering (BR-COM-06), real email and WhatsApp providers and a delivery log fed
by provider callbacks. ADR-0005 forbids synchronous calls into Communications for notices; ADR-0006 requires every cross-context
side effect to leave through the outbox. Contact details belong to residency and identity, and no name, address, number, OTP or
token may be stored in `communications` or logged (CLAUDE.md sections 10 and 11).

## Decision

Request: the producer's outbox, never a provider call

- A producing context keeps its own rules about who is told. Its notifier calls the kernel notification port inside its own
  transaction, as today. In I7 the port is bound to an outbox adapter: it writes one `<context>.notification.requested.v1` event
  (for example `bookings.notification.requested.v1`, `receivables.notification.requested.v1`,
  `identity.notification.requested.v1`) into that context's own `outbox_event`, in the same transaction as the inbox row or the
  state change. Nothing leaves the process inside a database transaction (closes OQ-59 m3).
- The payload has one shared schema in `packages/contracts/events`: the template key, the BR-COM-02 source key (the causing event
  id, or that id with a channel suffix where a notifier already keys per channel), the recipient (`member`, `user`, or a `staff`
  audience named by a permission in the envelope's property, OQ-332), an optional channel hint (`in_app`, `email`, `whatsapp`,
  and the R1 shapes `sms` and `push`), an optional `unitId` (PRP-07) and template data. Template data is ids, states, dates,
  counts, codes and digit-string paise only: no free text, no whitespace, no `@`, and no key naming a name, number, contact,
  OTP, token or secret. Producers parse strictly, consumers leniently (OQ-128). Changes are additive; a breaking change is a new
  `v<n>`.
- The kernel port widens additively for this: the `whatsapp` channel and the staff audience. Existing callers do not change.

Intake: policy and BR-COM-02 in Communications

- A worker consumer `communications.intake` takes each request event, records its inbox row and its effect in one
  transaction, resolves the notification type of the template key, and runs the pure BR-COM-01 policy per channel in this order:
  channel enabled for the property, channel in the tenant's plan, type offered by the property's template (COM-08), recipient
  opted in (COM-06; WhatsApp also needs a recorded consent, OQ-330), contact present, then quiet hours (COM-09, behind
  `com.quiet_hours`, OQ-325). The first failing check is stored as the skip reason.
- It writes one `notification` row (the decision per channel, skips included), one `message` row per allowed external channel
  in `queued`, an in-app item when in-app is allowed, and `communications.message.queued.v1` per external message. A quiet-hours
  hold sets `not_before`.
- BR-COM-02 is a database guarantee: `message` is unique on `(tenant_id, source_event_id, recipient_key, channel)`. A redelivered
  or reordered request inserts nothing new. Staff audiences are expanded to individual users at intake, so the key names a user.

Dispatch: no transaction open around a provider call

- Transaction 1 claims the message `FOR UPDATE SKIP LOCKED`, re-checks the send-time conditions (preference, BR-COM-03 for dues
  reminders through Receivables' published query, property not archived), records the attempt and commits.
- The provider call then runs with no transaction open, using our message id as the provider's client reference.
- Transaction 2 records `sent` with the provider message id, or the attempt's failure.
- A crash between the provider's acceptance and transaction 2 can send once more on retry. Delivery is therefore at least once
  per message, and the client reference makes such a duplicate visible in the delivery log. This is accepted.
- Retries (BR-COM-04, OQ-335): transient failures (timeouts, 5xx, rate limits) back off exponentially with jitter, 3 retries (4
  attempts in all); a permanent rejection (invalid address, unapproved template, recipient blocked) fails at once with its
  reason code. A message that ends `failed` is a handled outcome: it is shown in the log and counted for the notification
  failure-rate alert (NFR-13). A job that throws unexpectedly goes to `platform.dead_letter` with the existing alert.
- Message states follow CLAUDE.md section 12: `queued` → `sent` → `delivered` | `failed`; `delivered` → `read`; `queued` →
  `failed` | `cancelled`. Every transition writes an append-only `message_event` row.

Providers (OQ-317, OQ-318, OQ-333)

- One provider-agnostic port per channel kind; callers never name a provider (COM-01). `EmailChannel` has two adapters, Amazon
  SES in the India region and SMTP, selected by configuration. `WhatsAppChannel` has one adapter, Touchbaze Engage (COM-15); no
  Meta or other BSP adapter in MVP. In-app is internal to Communications.
- Every port has a fake adapter used in every automated test and in local development. As for the payment gateway (ADR-0016),
  a fake refuses to start outside development and test.
- Sender identities and credentials are platform-level in MVP (one email domain, one WhatsApp number, one webhook secret per
  provider), read from the vault, never stored in a tenant table and never returned by any API. A sender per tenant is R3.
- Adapters live in `packages/infrastructure/communications`. A per-provider concurrency limiter runs in the worker.

Webhooks (OQ-333, ADR-0016 pattern)

- Provider status callbacks arrive at `POST /api/v1/webhooks/messaging/{provider}` (`touchbaze`, `ses`). The body is read raw
  and the signature is verified first: the Touchbaze shared-secret HMAC as the provider documents it, compared in constant time;
  SES through SNS with the signing-certificate host pinned to the region's SNS domain. A bad or missing signature answers 401,
  writes no row, is counted and alerted, and is rate limited per source.
- A verified callback is stored as a projection (OQ-144 pattern): provider message id, status, error code, timestamp and a hash
  of the body. Never an address, number or message text. The answer is 2xx once it is stored; processing is asynchronous.
- The tenant is found from our own message id: a `SECURITY DEFINER` function looks the provider message id up and returns only
  the tenant and property; processing then runs as `ps_app` under that tenant's RLS. No tenant scan and no `ps_system` read of
  message rows. An unknown id is kept as unmatched and alerted.
- Status only moves forward by rank (`queued` < `sent` < `delivered` < `read`; `failed` from `queued` or `sent`); a late or
  repeated callback changes nothing. SMTP reports `sent` only.

Secrets: `SecretMessageCommand` (OQ-331)

- OTPs and invitation links are not notifications: they carry a secret. Identity calls Communications' published command
  `SecretMessageCommand.send({ purpose, to, channel, secret, ... })` (ADR-0005: a published command runs in the callee's own
  transaction, is idempotent and may fail independently).
- The secret is passed to the provider adapter in memory only. It is never written to any table, outbox payload, job payload,
  log, trace, metric or Sentry event. The stored message keeps the purpose, a masked destination and the delivery status.
- The command is idempotent on (source id, recipient, channel). Email OTP and email invitations use it in I7; mobile OTP stays on
  the SMS fake until LG-03; invitations by WhatsApp wait for the consent ruling (Q-08).

Storage and privacy

- The `communications` schema owns its tables and its own `outbox_event`, `inbox_event` and `idempotency_key`, with common
  columns, RLS enabled and forced, the tenant policy and a restrictive property policy on property-scoped tables (ADR-0004).
  `ps_app` has no DELETE on `notification`, `message`, `message_event` and `channel_consent`. Reporting gets no access until a
  published `rpt_*` view exists.
- Communications stores ids, template keys and versions, template data without names, and a masked destination per message.
  Contacts are fetched at send time through residency's and identity's published queries and never stored. In-app items are
  rendered on read from the stored template version and data.
- No link, merge field or storage key carries an invoice or receipt number (ADR-0008); a receipt notice links to
  `/me/receipts/{receiptId}` and the verification token stays the renderer's (ADR-0017, OQ-322).

## Consequences

- Positive: a rollback in a producer can no longer leave a message sent; every notice has one durable request and one
  idempotent decision; providers can be replaced behind a port; the webhook path never reads across tenants; secrets never
  reach storage.
- Positive: the intake decision per channel, skips included, explains every message that was not sent.
- Negative: notices become eventually consistent (outbox relay plus intake plus dispatch); outbox lag and dispatch lag are
  alerting metrics (NFR-13).
- Negative: at-least-once delivery means a rare duplicate after a crash between acceptance and the second transaction; it is
  visible in the log through the provider client reference.
- Negative: the worker holds the platform provider credentials and the webhook secrets.

## Alternatives considered

- Producers call Communications synchronously (a published command per notice): rejected; ADR-0005 forbids synchronous calls for
  notices, and a provider call would still sit inside the producer's transaction.
- Send from the intake transaction: rejected; a provider call with a transaction open is the OQ-59 m3 defect.
- One outbox event type per notice (`booking.confirmed.notice.v1`, ...): rejected; the producers already emit domain events and
  the template key is data. One request schema per producing context is enough.
- A second WhatsApp provider or a Meta BSP adapter: rejected for MVP (OQ-318); the port keeps it possible.
- Find the webhook's tenant by scanning tenants as `ps_system`: rejected, as in ADR-0016.

## Related requirements

COM-01 to COM-09, COM-15, BR-COM-01 to BR-COM-06, IAM-01, IAM-03, IAM-04, RCT-05, BIL-06, PRP-07, NFR-08, NFR-10, NFR-13, NFR-15;
OQ-12, OQ-36, OQ-59, OQ-144, OQ-315 to OQ-338; ADR-0004, 0005, 0006, 0008, 0010, 0014, 0016, 0017.
