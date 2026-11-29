# ADR-0008: Sequential document numbers are never identifiers

- Status: Accepted
- Date: 2026-11-21
- Origin: owner security rule

## Context

Invoice and receipt numbers must be strictly sequential and gapless per property, series and
financial year (BR-MNY-05, RCT-02) for GST and audit. Sequential values are guessable. If a number
can be used to look up a document, an attacker can enumerate documents, infer collection volumes,
and probe for authorisation mistakes (insecure direct object reference). RCT-08 additionally
requires a public page reachable from a code or QR on each PDF.

## Decision

1. Human-visible numbers stay strictly sequential and gapless. Nothing in this ADR changes
   numbering.
2. Numbers are **never** lookup keys: not in URL paths, not in query parameters, not as lookup
   fields in request bodies, not in object-storage keys, not in signed-link payloads, not in deep
   links or notification links.
3. Every route and parameter identifies a record by its UUID v7 `id`, and every such lookup is
   guarded by RLS and application authorisation. A record of another tenant or property returns
   404.
4. Numbers appear only as display data: response body fields, PDFs, exports, notification text.
5. Public receipt verification (RCT-08) uses a separate verification token on the `receipt` entity:
   - at least 128 bits from a CSPRNG, URL-safe encoded;
   - stored only as a hash or keyed HMAC; the raw token exists only in the PDF link/QR;
   - unrelated to the receipt id and number; not derivable from them;
   - the public endpoint is rate-limited, returns an identical 404 for unknown tokens, and reveals
     only number, date, amount and property name;
   - the token grants nothing else: no PDF download, no payer data, no session.
6. PDF downloads use the receipt or invoice `id` on an authenticated endpoint that returns a
   short-lived signed URL (API-07). Storage keys are built from UUIDs.
7. Any future login-free link (for example payment links, PAY-12 in R1) follows the same pattern:
   its own random token, hashed at rest, minimal disclosure, expiry.
8. UUID v7 embeds a timestamp and is not a secret; it is an identifier, not a capability. Access
   control never relies on an id being unguessable.

Enforcement: contract lint on the OpenAPI document rejects path or query parameters named for
document numbers; isolation tests request other tenants' ids and expect 404; a test asserts the
verification response schema has exactly the four fields.

## Consequences

- Positive: enumeration by number is impossible by construction; the public surface is minimal and
  independent of internal ids.
- Negative: staff cannot fetch "receipt 000123" by typing it into a URL. Searching by number in
  staff screens needs an explicit decision (OQ-14) and is not built until then.
- Negative: one more column and a token lifecycle to manage. Tokens printed on PDFs cannot be
  rotated without re-issuing the PDF.
- The token column is populated from the first receipt (I5) even though the public page is R1, so
  no backfill or re-render is needed later.

## Alternatives considered

- Number plus a short checksum in the URL: rejected; still enumerable at low cost.
- Using the receipt UUID as the public link: rejected; couples a public capability to the internal
  identifier and leaks creation time.
- Signed, stateless token embedding the receipt id: rejected; cannot be revoked individually and
  exposes the id.
- Random, non-sequential numbers: rejected; violates BR-MNY-05.

## Related requirements

BR-MNY-05, RCT-02, RCT-06, RCT-08, BIL-07, BIL-10, API-06, API-07, BR-ACC-01, BR-ACC-02, NFR-06,
NFR-08, PAY-12.

## Addendum A (2026-11-21, owner rulings R-J and R-K)

Recorded as an addendum at the owner's request; points 1 to 8 above are unchanged.

**A1. Staff search by number (OQ-14).** A `number` query filter (exact match on the display
number, optionally with the series prefix) is allowed **only** on these authenticated, RLS-guarded
staff list endpoints:

- `GET /api/v1/properties/{propertyId}/invoices?number=...`
- `GET /api/v1/properties/{propertyId}/receipts?number=...`

Guardrails:

- The result is a normal list response (cursor page of records identified by `id`); the filter
  never turns into a direct lookup route.
- It requires a staff permission to read invoices/receipts in that property; the usual tenant and
  property authorisation and RLS apply; other tenants' or properties' numbers return an empty list.
- It is forbidden in URL path segments, on every `/me/*` route, on public (unauthenticated)
  endpoints, in deep links and in notification links.
- The endpoints are rate-limited like other staff list endpoints.
- The OpenAPI contract lint allows a parameter named `number` only on these two operations.

**A2. Public verification response (OQ-15).** The verification token column is populated from the
first receipt issued in I5 (the public page itself is R1, RCT-08). The public response contains
exactly five fields: number, date, amount, property name, and a non-PII validity indicator
`status` with values `VALID`, `CANCELLED` or `SUBJECT_TO_REALISATION` (a provisional cheque
receipt, ADR-0011). Nothing else is disclosed; the test asserting the response schema checks five
fields.

## Addendum B (2026-11-28, owner rulings OQ-159 and OQ-160)

Recorded as an addendum at the owner's request; points 1 to 8 and Addendum A are unchanged. Built in the I5 slice 6 fix pass.

**B1. The token carries its tenant, encrypted (OQ-159).** A receipt verification token is 33 bytes, printed base64url without
padding (44 characters):

- one key-version byte (1 until rotation configuration arrives with I8 hardening);
- the receipt's tenant UUID (16 bytes) encrypted as one AES-256 block under a tenant subkey derived from that version of
  `RECEIVABLES_KEK` by labelled HMAC-SHA256 (`propsquare.receivables.receipt-token-tenant.v<n>`), used for nothing else: never
  the HMAC key of verification and never the seal key of the renderer's copy (OQ-120);
- 128 bits from a CSPRNG (the point 5 minimum).

The server decrypts the prefix and opens an ordinary tenant-scoped transaction as `ps_app` (ADR-0004): no new policy, no
`ps_system`, no new role, no assertion weakened. In it, it selects the receipt whose stored HMAC equals the HMAC of the whole
token and compares it in constant time under the key version recorded on the receipt. The property name comes from the
receipt's stored document facts in the same receivables transaction, so the public path makes no cross-context call; a receipt
not yet rendered has no stored facts and answers like an unknown token. An invalid prefix, a key version that is not
configured, a block that decrypts to no UUID (looked up under a stand-in tenant that owns nothing), a token of another tenant,
an unknown token and a malformed one (looked up as a stand-in token) all do the same work and answer the same 404 with no
detail. The answer stays exactly the five fields of Addendum A2.

**B2. The token travels in a POST body and a URL fragment (OQ-160).** The public check is `POST /api/v1/public/receipts/verifications`
with `{ "token": "..." }`: unauthenticated, limited per source address before the body is read, the client-version check as on
every route, not idempotent-keyed (a read). Its body is read by the route itself (bounded, never refused by a parser), so a body
that is not JSON, of the wrong shape or too large is the same 404; the documented codes are 404 and 429 (426 as everywhere).
The token is never a path segment or a query parameter. The printed link and the QR open the web page
`<WEB_BASE_URL>/verify/receipts#<token>`, whose fragment browsers never send to a server; the page posts the token. Tests prove
that no access log line, other log line on the path, span attribute or process output contains the token. The unreleased route
`GET /public/receipts/verify/{token}` is removed.

## Addendum C (2026-11-28, owner ruling OQ-170; coordinator default OQ-172)

Recorded as an addendum; points 1 to 8 and Addenda A and B are unchanged except as A1's "optionally with the series prefix" is
read here. Built in the I5 slice 7 fix pass.

**C1. The number with or without its series prefix (OQ-170).** The A1 `number` filter of the two staff lists
(`GET .../invoices` and `GET .../receipts`) accepts exactly two forms:

- the full display number `PREFIX/YYYY/NNNNNN` (the prefix is 1 to 4 capitals, digits or hyphens), matched exactly against the
  stored display number;
- the number without its series prefix, `YYYY/NNNNNN`, matched exactly against the part of the stored display number after its
  prefix (the text after the first `/`).

Nothing else is accepted (400 `VALIDATION_FAILED`): no partial year or sequence, no lower case, no surrounding space, no `LIKE`
or prefix search. The OpenAPI pattern is `^(?:[A-Z0-9-]{1,4}\/)?[0-9]{4}\/[0-9]{6}$` on both operations; oasdiff reports the
widening as a warning only (`request-parameter-pattern-changed`), not as a breaking change.

**C2. More than one match.** Without the prefix, documents of more than one series of the same property can share the part
after the prefix: receipts of two collecting entities of the property (each entity has its own receipt series and prefix,
OQ-01), and on the invoice list the invoice and opening series of each entity. The list answers every match as an ordinary
cursor page of records identified by `id`, in the list's own order; the answer is still a search of that list, never a lookup.
Other tenants' and other properties' documents are never matched (A1).

**C3. One budget per tenant and user (OQ-172).** The two number searches spend one budget of 30 a minute keyed by tenant and
user (`number:<tenant>:<user>`); the I4 invoice key named the user only and is corrected. Past it the answer is 429
`RATE_LIMITED`. The limit is a recorded constant, not a BRD setting.

**C4. Indexes.** Migration 0079 adds expression indexes on the part after the prefix for both tables, inside tenant and
property. The number stays a display field (points 1 to 8).
