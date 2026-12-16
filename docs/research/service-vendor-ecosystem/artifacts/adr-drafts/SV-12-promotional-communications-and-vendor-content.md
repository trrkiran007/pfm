# SV-12: Promotional communications and vendor content

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Extends ADR-0018 and the earlier VX-04
  consent ledger. Needs counsel (TRAI TCCCPR, DPDP consent, ASCI, dark-patterns guidelines, IT Rules grievance), V10 and
  V16, and owner approval.
- Date: 2026-12-13
- Origin: 01 §3 "Vendor content and ranking", §14 V10, V16; Track E FEL-G16/G17, Track G REG-G08; VBL-G14, UTL-G17;
  R3-F12, T-V21; VX-04
- Themes: SVC-14 (and SVC-16 for children)
- Wave / lane: Lane C, inside the club pack (interest lists) and the register pack (vendor notices); about 1–1.5 TI.
  Needs VX-04 (consent ledger, W2) first; until then promotional sends are disabled.
- Depends on: SV-01 (P3), VX-04, ADR-0018. Depended on by: none.
- **Amends earlier drafts:** VX-04 (adds consent purpose `promotional_vendor_offers`; minors are never recipients);
  ADR-0018 template categories (adds `promotional`).

## Context

- ADR-0018 delivers transactional and service notices with quiet hours, preferences and metering. There is no
  promotional category and no separate consent purpose.
- TRAI TCCCPR separates promotional from transactional/service messages (DND, headers, consent templates); WhatsApp
  business policy and ASCI add labelling rules. DPDP requires purpose-specific consent.
- The posture forbids vendor-authored broadcasts, paid ranking and revenue from residents' attention (SV-01 P3); the
  property may still tell residents about a vendor drive or a stall it licenses.
- Children: no marketing to minors (01 §3; VX-04 decision 5).

## Decision

1. **Category `promotional`** in communications templates (data), distinct from `transactional` and `service`.
   Promotional messages: respect DND/quiet hours, use the promotional sender/headers per channel policy, carry an
   unsubscribe path, are metered separately, and are never sent to a recipient without the consent below.
2. **Consent purpose** `promotional_vendor_offers` (VX-04 platform lookup, `transactional_exempt = false`).
   Communications checks it at fan-out **and** at dispatch; withdrawal moves queued promotional messages to
   `cancelled` (BR-COM-03 pattern). Default for every member: **not given**. Consent is captured in-app with a plain
   notice; no pre-ticked boxes (dark-patterns self-audit).
3. **Property-authored only.** Only staff with `announcement:publish` create promotional content. Vendors have no
   send, draft or broadcast permission (`ExternalRoles` hold none). A vendor may submit a **proposal** (text + offer
   details) through the register, which staff may adopt and edit; the sent message's author is the staff user.
4. **Sponsored label.** Any message or listing that mentions a specific vendor's commercial offer carries a fixed
   "Sponsored by the property's vendor: <vendor display name>" label (template-enforced, not editable) and the
   related-party disclosure where `related_party_code` is set (SV-01 P4). PropSquare receives nothing for it (P3).
5. **Interest lists.** `communications.interest_list` (property-scoped, data: e.g. "yoga batch", "car-wash
   subscription at the property bay"): members opt in explicitly; audience = list members with promotional consent;
   leaving the list is one tap. Lists are never exported to or readable by vendors; a vendor sees only an aggregate
   count above a minimum (≥ 5).
6. **Blocked categories** (data, platform rows + tenant additions; NN 12): financial products (insurance, loans,
   investments — IRDAI/SEBI solicitation), betting/gambling, tobacco/alcohol, junk food near schools (FSSAI school
   regulations, institution properties), political content, and any health treatment claim. A template or proposal
   tagged with a blocked category is refused (422 `CONTENT_CATEGORY_BLOCKED`).
7. **No minors.** A member who is a minor (or a dependent with `contact_mode = via_guardian`, VX-03) is never a
   recipient of promotional content and never on an interest list; guardians may enrol a child in a property-run class,
   which is a booking, not a list. Open/click tracking is off for all promotional messages (OQ-376 pattern extended).
8. **Organisation recipients.** A recipient kind `organisation` (vendor id) lets the property send **service** notices
   to vendor admins (document expiry, contract renewal, outage windows) — never promotional content to vendors about
   residents.
9. **Provider outage notices** (ISP, CGD, DISCOM) are `service` category, authored by staff, targeted by structure
   node; a provider may submit the notice text through its connection (SV-11) as a proposal only.
10. **Grievance and takedown.** A resident can report a promotional message; the property's grievance contact handles
    it; takedown timelines per counsel (IT Rules). Reports and actions are audited.

## Consequences

- Positive: the property can promote its own licensed services and vendor drives lawfully, with consent and labels,
  without PropSquare monetising attention.
- Negative: more templates, a new consent purpose, interest lists and a blocked-category vocabulary to maintain.
- Risk: committees will want vendor-sponsored broadcasts "for free"; the product must refuse vendor authorship.

## Alternatives considered

| Option | Why not |
|---|---|
| Vendors broadcast directly | Spam, dark patterns, P3, TRAI exposure |
| Promotional content under the `announcements` purpose | Not purpose-specific (DPDP); TRAI classification |
| Paid placement in the directory | P3; dark-patterns guidelines |
| Allow minors with guardian consent | No business need; DPDP children's duties; 01 §3 |

## Requirement and finding references

- Candidate `COM-1x` (promotional category, interest lists, organisation recipients), `BR-COM-0x` (promotional consent),
  `BR-VND-03` (no attention revenue), `BR-VND-04` (disclosure).
- Themes SVC-14, SVC-16. Gaps VBL-G14, FEL-G16, FEL-G17, REG-G08, UTL-G17. Findings R3-F12. Threat T-V21. Decisions
  V10, V16.

## Tests that prove it

- `BR-COM-0x: a promotional message to a member without promotional_vendor_offers consent is never dispatched`
  (checked at fan-out and at dispatch).
- `BR-COM-0x: withdrawing consent cancels queued promotional messages`.
- `COM-xx: a vendor user cannot create, edit or send any template or announcement` (permission tests per endpoint).
- `COM-xx: a promotional message naming a vendor carries the non-editable sponsored label and related-party
  disclosure`.
- `COM-xx (T-V21): a minor is never in a promotional audience or interest list`.
- `COM-xx: a template tagged with a blocked category → 422 CONTENT_CATEGORY_BLOCKED`.
- `COM-xx: interest-list membership is not readable by vendors; counts below 5 are suppressed`.
- `COM-xx: promotional messages have open/click tracking off`.
- `NFR-08: interest lists and promotional sends are tenant- and property-isolated`.
- Simulated clock: quiet hours and DND windows for promotional sends in the property timezone.

## Open questions

- Counsel: TRAI TCCCPR classification of property-to-resident vendor offers; consent template wording; ASCI labelling.
- Owner (V10): enable promotional sends at all in the first release of the pack?
- Owner: is the blocked-category list platform-fixed, or may tenants remove entries (proposal: add only, never remove)?
