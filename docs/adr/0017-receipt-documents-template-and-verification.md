# ADR-0017: Receipt documents, the document template and public verification

- Status: Accepted (owner rulings OQ-159, OQ-160 and OQ-161 of 2026-11-28; coordinator defaults OQ-162 and OQ-163)
- Date: 2026-11-27, accepted 2026-11-28
- Origin: I5 slice 6 brief and its fix pass (RCT-01, RCT-03 to RCT-06, RCT-08); OQ-78, OQ-98, OQ-100, OQ-104, OQ-108, OQ-120,
  OQ-128, OQ-159 to OQ-163; ADR-0004, ADR-0008 with Addenda A2 and B, ADR-0014

## Context

Every receipt needs a PDF within 60 seconds (RCT-01) that shows the RCT-03 content, carries the "Subject to Realisation" or
"Cancelled" watermark (BR-PAY-05, RCT-06), prints a verification code and QR (RCT-08), and uses a per-property template with a
logo, a signature image and footer text (RCT-04, OQ-100) that also applies to invoices posted after it is set. A receipt moves
(provisional to issued on clearing, issued to cancelled on a bounce or reversal) and its events arrive unordered (OQ-128). The
public page names no tenant, yet every receivables row is behind tenant RLS (ADR-0004).

## Decision

1. **Owning context: receivables.** The receipt, its payment, allocations, ledger row and number live there, and the template is
   a billing document setting printed on receipts and invoices alike. Tenancy keeps the ORG-02 tenant logo (branding), which is
   not a document template. The template uses the `billing_setup` permission row (OQ-162, coordinator default).
2. **Template versions are append-only** (`receivables.document_template`, migration 0072). A document prints the version in
   force when it was issued (a receipt's `issued_at`, an invoice's creation) and records it (`receipt_document.template_version`,
   `invoice.document_template_version`, both set once), so a later change never alters an issued document. Images are uploads
   of the property by signed POST (PNG or JPEG, at most 512 KiB, keys of UUIDs only), embedded in the PDF as data URIs. An image
   is frozen once named (architect m2, migration 0075): the version records the SHA-256 and size of the bytes it named, and a
   render embeds the image only while the stored bytes still match (an overwritten upload prints no image, never other bytes).
3. **Render from the current state, a key per render.** The render queue gains `receipt_issued` and `receipt_cancelled`. The
   renderer reads the receipt as it stands, whatever version the event named; a version already rendered renders nothing; each
   newer version rendered writes `receivables.receipt.rendered.v1` in the recording transaction (ids and versions only). Every
   render writes its own object key `receivables/{tenant}/{property}/receipts/{receipt}/{render}.pdf` (UUIDs only); the recorded
   key and rendered version move together and only forward (migration 0074), and the recording transaction first confirms that
   this render still holds its claim, so a stalled older render whose lease was taken over records nothing and overwrites
   nothing (architect M2).
4. **Facts stored once, names printed as at issue (OQ-161).** At the first render the renderer gathers what does not live on the
   receipt (property name and address, issuer and tax registration, the unit label, the payer member and collector user ids)
   and persists it with the document row before rendering; every render, the first included, prints the persisted row, never a
   second gathering. The payer's name is sealed exactly as an invoice seals its bill-to name (OQ-78: ADR-0014 member subject key,
   the same cipher, associated data bound to the receipt id). ADR-0014 already keys personal data by user id as a subject (ADM-08
   shreds the user id), so the collector's display name is sealed the same way under the user's subject key. Every later copy
   (cancelled, cleared cheque) opens them and prints the names of the original; after erasure the key is gone and the copy prints
   a dash. The staff name read is limited to users with a role assignment in the tenant (architect m1).
5. **What a copy lists (architect M3).** A cancelled receipt prints the invoices it settled when issued (its original allocation
   rows, never the reversal rows) under "Invoices settled when issued", next to the cancel note; a provisional receipt with
   nothing settled prints "On realisation" and never advance credit.
6. **Delivery leaves through the outbox.** The notifier consumes `receipt.rendered.v1` and sends on each channel the tenant's plan
   enables that the notification port carries, with one idempotency key per channel (contract-tester C3); none is recorded
   `skipped_no_channel` (OQ-108). The receipt is always under /me.
7. **The token stays the renderer's.** Only the renderer unseals the token (OQ-120) to print the code, the link and a QR drawn by a
   small encoder in the worker (byte mode, level M, versions 1 to 10), checked against golden full matrices of an external encoder
   (OQ-163; the physical-scanner check is on the launch checklist). The sealed column is not readable by `ps_app` directly: the
   renderer reads it through the SECURITY DEFINER function `receivables.receipt_token_for_render`, which answers only the receipt
   of the tenant and property in context (architect m8, migration 0076). The worker refuses to start when the longest link of
   its web origin does not fit the QR (architect m5).
8. **Public verification (ADR-0008 Addendum B).** The token carries its tenant, encrypted (OQ-159): the server decrypts the prefix,
   reads under that tenant's ordinary RLS as `ps_app` (no policy exception, no `ps_system`, no role) and matches the HMAC of the
   whole token in constant time; the property name comes from the stored facts. The check is `POST /api/v1/public/receipts/verifications`
   with the token in the body (OQ-160), counted per source before the body is read, answering exactly the five fields or the same
   bare 404; the printed link is `<WEB_BASE_URL>/verify/receipts#<token>` (the fragment never reaches a server).
9. **Key versions.** Tokens, HMACs and sealed copies carry their key version; the vault opens and verifies every configured
   version. Only key version 1 is configured until I8 hardening adds rotation configuration (architect m7).

## Consequences

- Positive: a late, duplicate or stalled job can never print or record an outdated receipt; a template change never rewrites
  history; a copy prints the names of its original and forgets them on erasure; the public check needs no RLS exception and no
  token reaches a log, a proxy or a trace.
- Negative: each re-render leaves the earlier render's object in the store (UUID keys, never served once superseded); their
  removal is not decided here.
- Negative: a receipt issued before the token format of the slice 6 fix (no production receipt exists; I5 is unreleased) prints a
  link that answers 404.
- Negative: a column added to `receivables.receipt` later needs its own SELECT grant to `ps_app` (migration 0076 grants by
  column).

## Correction

The proposed version of this record read OQ-78 as "no name is kept in receivables". OQ-78 accepts the bill-to name sealed under the
ADR-0014 subject key, so a name may be kept sealed; point 4 follows it.

## Related requirements

RCT-01, RCT-03, RCT-04, RCT-05, RCT-06, RCT-08, BR-PAY-05, OQ-78, OQ-98, OQ-100, OQ-104, OQ-108, OQ-120, OQ-128, OQ-159, OQ-160,
OQ-161, OQ-162, OQ-163, ADR-0004, ADR-0008, ADR-0014.
