# ADR-0017: Receipt documents, the document template and public verification

- Status: Proposed (I5 slice 6; the public verification read awaits an owner ruling)
- Date: 2026-11-27
- Origin: I5 slice 6 brief (RCT-01, RCT-03 to RCT-06, RCT-08); OQ-98, OQ-100, OQ-104, OQ-108, OQ-120, OQ-128; ADR-0008 with
  Addendum A2

## Context

Every receipt needs a PDF within 60 seconds (RCT-01) that shows the RCT-03 content, carries the "Subject to Realisation" or
"Cancelled" watermark (BR-PAY-05, RCT-06), prints a verification code and QR (RCT-08), and uses a per-property template with a
logo, a signature image and footer text (RCT-04, OQ-100) that also applies to invoices posted after it is set. A receipt moves
(provisional to issued on clearing, issued to cancelled on a bounce or reversal) and its events arrive unordered (OQ-128). The
public page names no tenant, yet every receivables row is behind tenant RLS (ADR-0004).

## Decision

1. **Owning context: receivables.** The receipt, its payment, allocations, ledger row and number live there, and the template is
   a billing document setting printed on receipts and invoices alike. Tenancy keeps the ORG-02 tenant logo (branding), which is
   not a document template.
2. **Template versions are append-only** (`receivables.document_template`, migration 0072). A document prints the version in
   force when it was issued (a receipt's `issued_at`, an invoice's creation) and records it (`receipt_document.template_version`,
   `invoice.document_template_version`, both set once), so a later change never alters an issued document. Images are uploads
   of the property by signed POST (PNG or JPEG, at most 512 KiB, keys of UUIDs only), embedded in the PDF as data URIs.
3. **Render from the current state.** The render queue gains `receipt_issued` and `receipt_cancelled`. The renderer reads the
   receipt as it stands, whatever version the event named; a version already rendered renders nothing; each newer version
   rendered writes `receivables.receipt.rendered.v1` in the recording transaction (ids and versions only).
4. **Facts stored once, no names stored.** At the first render the renderer stores with the receipt's document row what does
   not live on the receipt: property name and address and the issuer and tax registration (published queries and the entity
   row), the unit label, and the payer member and collector user as ids. Names are read through the published queries at each
   render (OQ-78: no name is kept in receivables).
5. **Delivery leaves through the outbox.** The notifier consumes `receipt.rendered.v1` and sends on each channel the tenant's plan
   enables that the notification port carries; none is recorded `skipped_no_channel` (OQ-108). The receipt is always under /me.
6. **The token stays the renderer's.** Only the renderer unseals the token (OQ-120) to print the code, the link
   `<web origin>/verify/receipts/<token>` and a QR drawn by a small encoder in the worker (byte mode, level M, versions 1 to 10).
7. **Public verification (proposed, not in force).** `GET /api/v1/public/receipts/verify/{token}` answers exactly the five fields
   of Addendum A2 and 404 for anything else, rate-limited per source. The lookup by HMAC needs a read with no tenant in context;
   the ADR-0004 rules as asserted today allow no policy that widens `tenant_isolation`, and only ps_system bypasses RLS. Until
   the owner rules (a narrow SELECT policy on `receipt`, a ps_system scope, or a tenant-qualified link), the production lookup
   (ps_app, no tenant) finds nothing and every token answers 404 (fail closed).

## Consequences

- Positive: a late or duplicate job can never print an outdated receipt; a template change never rewrites history; no personal
  data is stored for documents beyond what the receipt and payment already hold.
- Negative: names on a re-rendered receipt follow the current published names (a renamed member prints the new name).
- Negative: RCT-08 is not usable end to end until the ruling in point 7.

## Related requirements

RCT-01, RCT-03, RCT-04, RCT-05, RCT-06, RCT-08, BR-PAY-05, OQ-98, OQ-100, OQ-104, OQ-108, OQ-120, OQ-128, ADR-0004, ADR-0008.
