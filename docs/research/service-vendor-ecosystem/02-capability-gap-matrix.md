# Capability gap matrix — service-vendor ecosystem

2026-12-13 · descriptive, non-binding · generated from the gap registers of tracks A–G. The rows are also available as a CSV:
[02-capability-gap-matrix.csv](02-capability-gap-matrix.csv).

**How to read it.** All 144 gaps map to one of 18 platform capability themes (SVC-01..18), defined in
[01-consolidated-report.md §6](01-consolidated-report.md#6-capability-themes). Each cell shows the highest normalised severity
that track gave the theme, followed by the gaps behind it. Severity is normalised as follows:

- **High:** H, blocker, S1.
- **Medium:** M, major, S2.
- **Low:** L, minor, S3.

The raw value is kept alongside. Effort is not normalised, because the tracks used different scales.

**Verdict mix (worst verdict named in each row):** F1 6, F2 68, F3 53, F4/out 16, other 1.

## Pivot: themes × tracks

| Theme | Name | A Platform | B Daily living | C Utilities | D Home repair | E Food/edu/lifestyle | F Facility B2B | G Regulation | Gaps |
|---|---|---|---|---|---|---|---|---|---|
| SVC-01 | Vendor party, registry, categories and verification | High (VBL-G01, VBL-G06) | Medium (DLS-G12, DLS-G14) | Medium (UTL-G10) | Medium (HRS-G08) | High (FEL-G01, FEL-G18) | High (VRT-G01, VRT-G02, VRT-G21) | High (REG-G01, REG-G02) | 13 |
| SVC-02 | Vendor identities, roles and vendor portal | High (VBL-G02, VBL-G03, VBL-G04, VBL-G20) | Medium (DLS-G13) | — | — | — | High (VRT-G12, VRT-G13) | Low (REG-G17) | 8 |
| SVC-03 | Gate passes, worker access and attendance | High (VBL-G05) | High (DLS-G01, DLS-G02, DLS-G03, DLS-G04, DLS-G08, DLS-G16, DLS-G22) | Medium (UTL-G14) | High (HRS-G03, HRS-G07, HRS-G15) | Medium (FEL-G14) | — | Medium (REG-G04) | 14 |
| SVC-04 | Mailroom, parcels and lockers | — | High (DLS-G05, DLS-G06) | — | — | — | — | — | 2 |
| SVC-05 | Property permissions: work permits, move-in/out, approvals | — | — | Medium (UTL-G15) | High (HRS-G01, HRS-G04, HRS-G11) | — | Medium (VRT-G20) | — | 5 |
| SVC-06 | Vendor as billable party (B2B invoicing) | Medium (VBL-G09, VBL-G11) | High (DLS-G09) | — | — | High (FEL-G02, FEL-G19) | Medium (VRT-G15) | Medium (REG-G11) | 7 |
| SVC-07 | Space licences, concessions and revenue share | — | Medium (DLS-G10) | Medium (UTL-G05, UTL-G11, UTL-G13) | — | Medium (FEL-G03, FEL-G04, FEL-G13, FEL-G22) | Medium (VRT-G16) | — | 9 |
| SVC-08 | Metered utilities and pass-through billing | — | — | High (UTL-G01, UTL-G02, UTL-G03, UTL-G04, UTL-G06, UTL-G07, UTL-G08, UTL-G09, UTL-G16, UTL-G21) | — | Medium (FEL-G12) | — | Low (REG-G13) | 12 |
| SVC-09 | Deposits, credit notes, refunds and TDS | — | — | Medium (UTL-G12) | High (HRS-G02, HRS-G05) | Medium (FEL-G11) | — | — | 4 |
| SVC-10 | Vendor and service bookings | Medium (VBL-G08) | Medium (DLS-G11, DLS-G21) | — | Medium (HRS-G06) | High (FEL-G05, FEL-G06, FEL-G07, FEL-G08, FEL-G09, FEL-G10) | — | — | 10 |
| SVC-11 | Work orders, helpdesk, snagging and service history | Medium (VBL-G07, VBL-G21) | — | — | Medium (HRS-G09, HRS-G10, HRS-G14, HRS-G17) | — | Medium (VRT-G06) | — | 7 |
| SVC-12 | Procurement, contracts and payables register | Medium (VBL-G13) | — | — | — | — | Medium (VRT-G04, VRT-G05, VRT-G07, VRT-G08, VRT-G09, VRT-G10, VRT-G11, VRT-G19, VRT-G22) | Medium (REG-G14, REG-G15) | 12 |
| SVC-13 | Compliance registers (statutory, waste, BMW, transport, connectivity) | — | Medium (DLS-G17) | Low (UTL-G18) | — | — | Medium (VRT-G03, VRT-G17, VRT-G18) | — | 5 |
| SVC-14 | Communications, offers and marketing consent | Medium (VBL-G14, VBL-G15) | — | Medium (UTL-G17) | — | Medium (FEL-G16, FEL-G17) | — | High (REG-G08) | 6 |
| SVC-15 | Integrations, discovery and payment hand-off | Medium (VBL-G17, VBL-G18) | Medium (DLS-G07) | Low (UTL-G19) | Low (HRS-G12) | — | — | Medium (REG-G07, REG-G16) | 7 |
| SVC-16 | Privacy, safety, trust and ratings | High (VBL-G16, VBL-G19) | High (DLS-G15) | High (UTL-G20) | Low (HRS-G13) | High (FEL-G15) | — | High (REG-G03, REG-G05, REG-G06, REG-G09, REG-G10) | 11 |
| SVC-17 | Vendor and gate reporting | — | Low (DLS-G18) | — | — | — | Medium (VRT-G14) | — | 2 |
| SVC-18 | Rejected or counsel-gated money flows and guards | High (VBL-G10, VBL-G12) | Low (DLS-G19, DLS-G20) | — | n/a (HRS-G16) | n/a (FEL-G20, FEL-G21) | — | High (REG-G12, REG-G18, REG-G19) | 10 |

## Every gap

| Theme | Gap | Track | Description | Verdict | Severity (normalised / raw) | Effort (track scale) |
|---|---|---|---|---|---|---|
| SVC-01 | [DLS-G12](tracks/B-daily-living-doorstep.md) | B Daily living | Vendor business directory (property-approved vendors, trades, contacts, documents such as FSSAI number, licence expiry) | F3 (`visitors` or `maintenance` vendor directory) | Medium / M | M |
| SVC-01 | [DLS-G14](tracks/B-daily-living-doorstep.md) | B Daily living | Verification status tracking: police verification and BGV recorded as status + date + issuing authority code; document upload optional and short-retention; no certificate number at rest unless counsel agrees | F3 + F4 | Medium / M | S |
| SVC-01 | [FEL-G01](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Vendor party / registry: a non-resident organisation or individual with category codes, GSTIN, compliance documents (FSSAI, police-verification attestation, insurance, trade licence) and validity dates, with expiry reminders | F3 | High / blocker (wedge) | L |
| SVC-01 | [FEL-G18](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Directory for external vendors (tiffin, salon-at-home, tutors, vets) with verification dates, no ranking, no PropSquare commission | F3 | Medium / minor | M |
| SVC-01 | [HRS-G08](tracks/D-home-repair-on-demand.md) | D Home repair | Approved-vendor directory: categories, documents, licence / insurance expiry, police-verification status flag (no documents of the person beyond what is needed), block list with reason | F3 `maintenance` | Medium / M | M |
| SVC-01 | [REG-G01](tracks/G-regulation-money-trust.md) | G Regulation | No vendor entity in any context: name, categories, contact channel (masked), payment handle (display only), properties served, status. BRD has it only as R2 "staff and vendor directory" | F3 (new aggregate; likely a `vendors`/estate-operations context, VX-15) | High / High | M |
| SVC-01 | [REG-G02](tracks/G-regulation-money-trust.md) | G Regulation | Vendor category vocabulary with required licences/documents per category (PSARA, FSSAI, electrical, lift, pest control, insurance) | F1 (data) on top of G01 | Medium / Medium | S |
| SVC-01 | [UTL-G10](tracks/C-utilities-connectivity-energy.md) | C Utilities | Provider (vendor) register with category, regulatory ids, agreement, insurance, allowed zones | F3 | Medium / S2 | 3–4 |
| SVC-01 | [VBL-G01](tracks/A-platform-baseline.md) | A Platform | No vendor organisation, category, approval or worker record anywhere. Recommend a dedicated `vendors` context (tenant record + property approval + worker), not a sub-module of `maintenance`, because directory, gate, offers and licences all use it | F3 | High / H | L |
| SVC-01 | [VBL-G06](tracks/A-platform-baseline.md) | A Platform | No vendor document verification with validity and reminders | F3 | Medium / M | M |
| SVC-01 | [VRT-G01](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Vendor master as a tenant-scoped party: legal name, PAN, GSTIN + constitution (body corporate flag), categories, sites served, contacts (minimal PII), bank details encrypted write-only for export | F3 | High / blocker | M |
| SVC-01 | [VRT-G02](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Vendor document register with type codes (PSARA, lift maintainer, fire licensed agency, electrical contractor, pest-control licence, CBWTF agreement, insurance, EPF/ESI registration, contract-labour licence), validity daterange, verification status and method, expiry reminders | F3 | High / blocker | M |
| SVC-01 | [VRT-G21](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Licence look-up integrations (PSARA public list, state lift/fire licensed-agency lists, GSTIN validation, PAN-name match) | F4 → adapter | Medium / minor | S each |
| SVC-02 | [DLS-G13](tracks/B-daily-living-doorstep.md) | B Daily living | Vendor-worker login (vendor supervisor manages own riders' passes) with grant expiry, multi-property within a tenant, MFA when multi-tenant | F2 identity | Medium / M | M |
| SVC-02 | [REG-G17](tracks/G-regulation-money-trust.md) | G Regulation | B2B workspace for vendor firms (job cards, own staff site attendance, invoices to property on vendor's own merchant account) | F3 (product line) | Low / Low now | L |
| SVC-02 | [VBL-G02](tracks/A-platform-baseline.md) | A Platform | No vendor roles; role list closed in code and DB CHECK | F2 | High / H | M |
| SVC-02 | [VBL-G03](tracks/A-platform-baseline.md) | A Platform | Grants never expire; no platform-level suspend for a multi-tenant vendor user | F2 | High / H | M |
| SVC-02 | [VBL-G04](tracks/A-platform-baseline.md) | A Platform | MFA not mandatory for users with grants in 2+ tenants (T17) | F2 | Medium / M | S |
| SVC-02 | [VBL-G20](tracks/A-platform-baseline.md) | A Platform | Platform scope is SELECT-only on a fixed list; a global vendor registry needs a new readable surface | F2 (platform) | Medium / M (only for model (a)) | M |
| SVC-02 | [VRT-G12](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Vendor technician identities across tenants with expiring grants, MFA, platform suspend | F2 | High / blocker for G06 | M |
| SVC-02 | [VRT-G13](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Vendor portal (vendor org uploads documents once, sees its work orders and bill status per tenant separately) | F3 | Medium / minor (MVP of the line), major for IFM channel | L |
| SVC-03 | [DLS-G01](tracks/B-daily-living-doorstep.md) | B Daily living | Pass-holder registry: worker/vendor-worker person record (name, photo optional, trade code, masked ID ref, verification status code), not an occupant | F3 `visitors` | High / H | L |
| SVC-03 | [DLS-G02](tracks/B-daily-living-doorstep.md) | B Daily living | Household links: one worker linked to many units, each link owned by a household, revocable by the household or the property; days/hours schedule per link | F3 | High / H | M |
| SVC-03 | [DLS-G03](tracks/B-daily-living-doorstep.md) | B Daily living | Gate check-in/out and attendance events: pass code / QR / guard lookup; offline-tolerant guard device; per-link attendance view for the household; worker can see her own log | F3 | High / H | L |
| SVC-03 | [DLS-G04](tracks/B-daily-living-doorstep.md) | B Daily living | Delivery pre-approval and auto-approval: household pre-approves a delivery (platform, window, count); property allows auto-approval per platform; leave-at-gate vs to-door | F3 | High / H | M |
| SVC-03 | [DLS-G08](tracks/B-daily-living-doorstep.md) | B Daily living | Property access rules as data: worker hours, delivery modes, lift rule notices, registration-required flags, max passes per unit | F1 on DLS-G01..05 | Medium / M | S |
| SVC-03 | [DLS-G16](tracks/B-daily-living-doorstep.md) | B Daily living | Restriction / blacklist with due process: property can suspend a pass with reason code, review date, audit; no cross-property or cross-tenant sharing of blacklists | F3 | Medium / M | S |
| SVC-03 | [DLS-G22](tracks/B-daily-living-doorstep.md) | B Daily living | Guard device constraints: low-end Android, shared device, poor network, multilingual (Hindi + regional), large-button UI, voice prompts | F2 web/PWA | High / H (adoption) | M |
| SVC-03 | [FEL-G14](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Vendor-visit passes (tutor, trainer, nurse, caterer staff) with recurring validity, never linked to a reason | F3 | Medium / major (child safety, events) | L |
| SVC-03 | [HRS-G03](tracks/D-home-repair-on-demand.md) | D Home repair | Worker and goods passes linked to a permit (recurring crew pass, goods-in / goods-out pass, truck pass) | F3 `visitors` | High / H | L |
| SVC-03 | [HRS-G07](tracks/D-home-repair-on-demand.md) | D Home repair | Work-hour and quiet-period rules for worker entry (distinct from amenity schedules and COM quiet hours) | F2 | Medium / M | S |
| SVC-03 | [HRS-G15](tracks/D-home-repair-on-demand.md) | D Home repair | Lock-out authorisation protocol (who may authorise a locksmith; identity check log) | F3 visitors | Low / L | S |
| SVC-03 | [REG-G04](tracks/G-regulation-money-trust.md) | G Regulation | Gate pass for vendor workers tied to a vendor and a unit (time-boxed) | F2 (R2 visitor management) | Medium / Medium | M |
| SVC-03 | [UTL-G14](tracks/C-utilities-connectivity-energy.md) | C Utilities | Technician gate pass and work permit (rooftop, HT room) | F3 | Medium / S2 | (part of visitors/CAP-16) |
| SVC-03 | [VBL-G05](tracks/A-platform-baseline.md) | A Platform | No gate pass / attendance for recurring workers (maids, drivers, milk) | F3 | High / H | L |
| SVC-04 | [DLS-G05](tracks/B-daily-living-doorstep.md) | B Daily living | Mailroom: parcel intake (carrier, size, shelf), notify, OTP/code handover, proxy collection by a household member, returns desk, ageing and escalation | F3 | High / H | M |
| SVC-04 | [DLS-G06](tracks/B-daily-living-doorstep.md) | B Daily living | Locker integration: deposit/collect events from locker provider; pass code delivery | F4 via `integrations` | Medium / M | M |
| SVC-05 | [HRS-G01](tracks/D-home-repair-on-demand.md) | D Home repair | Work permit aggregate (move, renovation, interior, facade, EV charger, CCTV) with state machine, scope tiers, rules as data, violations, completion | F3 (inside `maintenance` or a small `permits` module) | High / H | M |
| SVC-05 | [HRS-G04](tracks/D-home-repair-on-demand.md) | D Home repair | Multi-step approval (owner consent → committee → manager) with reasons | F2 | Medium / M | M |
| SVC-05 | [HRS-G11](tracks/D-home-repair-on-demand.md) | D Home repair | Inspection checklist with photo evidence | F3 (shared with helpdesk / compliance) | Medium / M | S |
| SVC-05 | [UTL-G15](tracks/C-utilities-connectivity-energy.md) | C Utilities | EV charger request, load-approval workflow at an allotted bay; charger as space attribute with OCPP id | F2 | Medium / S2 | 2 |
| SVC-05 | [VRT-G20](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Shared approval engine (maker-checker, thresholds as data, quorum) used by refunds (VX-10), payment reversal (PAY-07), payables | F2/F3 | Medium / major (cross-cutting) | M |
| SVC-06 | [DLS-G09](tracks/B-daily-living-doorstep.md) | B Daily living | Vendor as billable party (organisation, GSTIN, place of supply) for licence fees and stall fees | F2 Receivables | High / H (for revenue) | M |
| SVC-06 | [FEL-G02](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Vendor as a billable party in Receivables (invoice the vendor, not a unit or member) | F2 | High / blocker | M |
| SVC-06 | [FEL-G19](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Stall-fee / sponsorship receipting for associations (festival committee as collecting entity) | F2 | Medium / minor | S |
| SVC-06 | [REG-G11](tracks/G-regulation-money-trust.md) | G Regulation | Vendor as payer for property income (kiosk licence, ISP access fee, concession share) | F2 (Receivables; VX-05 payer model) | Medium / Medium | M |
| SVC-06 | [VBL-G09](tracks/A-platform-baseline.md) | A Platform | A billable party is unit XOR member; vendors without a unit must be faked as members (pollutes audiences, plan limits) | F2 | Medium / M | M |
| SVC-06 | [VBL-G11](tracks/A-platform-baseline.md) | A Platform | No B2B invoice fields (buyer legal name, GSTIN, place of supply) for licence fees to vendors | F2 | Medium / M | M |
| SVC-06 | [VRT-G15](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Recharge of vendor costs to accounts (repair levy, marketing fund, DG units) via Receivables drafts | F2 | Medium / minor | S |
| SVC-07 | [DLS-G10](tracks/B-daily-living-doorstep.md) | B Daily living | Licence agreements for kiosks, laundry store, car-wash concession, canteen: term, fee, escalation, deposit, renewal alerts; publishes schedules to Receivables | F2/F3 (`leasing`) | Medium / M | L |
| SVC-07 | [FEL-G03](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Revenue share and minimum guarantee from turnover declarations (concessions, academies, class fees, aggregator settlements) | F2 | Medium / major | M |
| SVC-07 | [FEL-G04](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Lease / licence schedule for concessions, crèche, salon (term, escalation, lock-in, deposit) | F2/F3 | Medium / major | L |
| SVC-07 | [FEL-G13](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Caterer as a second collecting entity on one property | F2 | Medium / major (M2 mess, campus canteens) | (in W1) |
| SVC-07 | [FEL-G22](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Fitness-aggregator check-in reconciliation (visits × rate → invoice to aggregator) | F2 | Medium / minor | S |
| SVC-07 | [UTL-G05](tracks/C-utilities-connectivity-energy.md) | C Utilities | Multiple collecting entities per property, chosen by charge head (pass-through vs maintenance vs licence income) | F2 | Medium / S2 | 3–4 |
| SVC-07 | [UTL-G11](tracks/C-utilities-connectivity-energy.md) | C Utilities | Licence agreements for tower/IBS/ISP rack/CPO host with escalation, deposit, schedules to receivables | F2 | Medium / S2 (income) | 3–4 |
| SVC-07 | [UTL-G13](tracks/C-utilities-connectivity-energy.md) | C Utilities | Space inventory: riser, rack units, rooftop zones, dish farm; allotment to provider | F2 | Low / S3 | 2 |
| SVC-07 | [VRT-G16](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Concessionaire revenue share / minimum guarantee billing (malls, clubs, canteens) | F2 | Medium / major for mall/club | M |
| SVC-08 | [FEL-G12](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Per-meal metered import (count only, never items or diet) | F2 | Medium / minor | M |
| SVC-08 | [REG-G13](tracks/G-regulation-money-trust.md) | G Regulation | Property-supplied services (society-run laundry, re-billed pest control) as charge heads; pure-agent reimbursement line kind | F1 for principal (existing charge heads); F2 for pure-agent line | Low / Low | S |
| SVC-08 | [UTL-G01](tracks/C-utilities-connectivity-energy.md) | C Utilities | Meter and reading model (append-only readings, integer register units, rollover/replacement, flags) | F2 | High / S1 (RES single-point, MAL, COM) | 3–4 |
| SVC-08 | [UTL-G02](tracks/C-utilities-connectivity-energy.md) | C Utilities | `metered` plan-line kind with tariff-as-data (slabs, fixed, minimum, DG rate), estimates and true-up | F2 | High / S1 | 3–4 |
| SVC-08 | [UTL-G03](tracks/C-utilities-connectivity-energy.md) | C Utilities | Invoice line quantity / uom / unit rate / reading references (display on invoice PDF) | F2 | High / S1 | 1–2 |
| SVC-08 | [UTL-G04](tracks/C-utilities-connectivity-energy.md) | C Utilities | Per-line tax treatment: taxable / exempt / nil / pure-agent reimbursement; bill of supply where applicable; IGST | F2 | High / S1 | 2–3 |
| SVC-08 | [UTL-G06](tracks/C-utilities-connectivity-energy.md) | C Utilities | Utility cost statement input (DISCOM bill, diesel purchase, tanker loads) and no-profit-no-loss reconciliation report per utility and period | F2 | Medium / S2 | 2 |
| SVC-08 | [UTL-G07](tracks/C-utilities-connectivity-energy.md) | C Utilities | Common-cost allocation line (cost ÷ basis: area, units, occupied units, sub-meter share) | F2 | Medium / S2 | 1–2 |
| SVC-08 | [UTL-G08](tracks/C-utilities-connectivity-energy.md) | C Utilities | Reading import (CSV first; validated preview, partial accept) and anomaly exceptions in run preview | F2 | High / S1 | 2 |
| SVC-08 | [UTL-G09](tracks/C-utilities-connectivity-energy.md) | C Utilities | AMR/IoT and prepaid-meter vendor adapters (pull readings, balance view, recharge instruction after verified payment) | F3 | Medium / S2 | 3–5 per vendor family |
| SVC-08 | [UTL-G16](tracks/C-utilities-connectivity-energy.md) | C Utilities | EV session import (CSV / CPO backend export / OCPP CSMS webhook) billed per kWh | F2/F3 | Low / S3 | 2 + adapter |
| SVC-08 | [UTL-G21](tracks/C-utilities-connectivity-energy.md) | C Utilities | Meter attributes for accuracy class, calibration/verification due date, seal number; expiry alert | F1 | Low / S3 | <1 |
| SVC-09 | [FEL-G11](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Mess rebates as rule-computed credit notes from approved leave (no reason text) | F2 | Medium / major (HST) | M |
| SVC-09 | [HRS-G02](tracks/D-home-repair-on-demand.md) | D Home repair | Long-lived security deposit on the account (held for weeks / months, released with approval, deductions as ad-hoc invoices) | F2 receivables | High / H | M |
| SVC-09 | [HRS-G05](tracks/D-home-repair-on-demand.md) | D Home repair | Refund deposit to source / bank instead of advance credit | F2 | Medium / M | M |
| SVC-09 | [UTL-G12](tracks/C-utilities-connectivity-energy.md) | C Utilities | TDS receivable on receipts and Form 16A tracking | F2 | Medium / S2 | 1–2 |
| SVC-10 | [DLS-G11](tracks/B-daily-living-doorstep.md) | B Daily living | Stall/bay booking by a vendor (weekly haat, car-wash bay, mobile groomer slot) | F2 Bookings | Medium / M | M |
| SVC-10 | [DLS-G21](tracks/B-daily-living-doorstep.md) | B Daily living | Service-lift and loading-bay reservation for heavy deliveries (furniture, water cans in bulk, move-in) | F2 Bookings (resource kind) | Low / L | S |
| SVC-10 | [FEL-G05](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Non-member / vendor bookers with a vendor rate group and eligibility "vendors allowed" | F2 | High / blocker (trainer model) | M |
| SVC-10 | [FEL-G06](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Recurring booking series for term batches | F2 | Medium / major | M |
| SVC-10 | [FEL-G07](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Vendor share-of-inventory caps (prime-time protection for residents) | F2 | Medium / minor | S |
| SVC-10 | [FEL-G08](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Multi-resource amenities for courts, lanes, stalls | F2 | Medium / major (academies, flea markets) | M |
| SVC-10 | [FEL-G09](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Property-run class plans (session packs, rosters, cancellations) | F2 | Medium / major (CLB) | L |
| SVC-10 | [FEL-G10](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Event vendor panel per amenity and category, booking vendor declaration, conditional levy add-on, compliance gate | F2 | Medium / major (CLB, large RES) | M |
| SVC-10 | [HRS-G06](tracks/D-home-repair-on-demand.md) | D Home repair | Booking for a non-member (incoming tenant, mover company) | F2 | Medium / M | S |
| SVC-10 | [VBL-G08](tracks/A-platform-baseline.md) | A Platform | Bookings has no provider party; payee is always the property's collecting entity | F2 | Medium / M | M |
| SVC-11 | [HRS-G09](tracks/D-home-repair-on-demand.md) | D Home repair | Ticket reclassification unit ↔ common ↔ neighbour, with who-pays recorded | F3 helpdesk | Medium / M | S |
| SVC-11 | [HRS-G10](tracks/D-home-repair-on-demand.md) | D Home repair | Snagging / defect-liability workspace (unit and association snag lists, evidence, 30-day clock, developer acknowledgement) with association ownership | F3 helpdesk + R1 handover | Medium / M | M |
| SVC-11 | [HRS-G14](tracks/D-home-repair-on-demand.md) | D Home repair | Society-wide service drive (pest, tank, facade cleaning) billed per unit, with notice and opt-in | F1–F2 (ad-hoc invoice run + COM) | Low / L | S |
| SVC-11 | [HRS-G17](tracks/D-home-repair-on-demand.md) | D Home repair | Unit-level service history ("what was done in my flat": permits, inspections, defects) visible to the next owner on transfer | F2 / F3 | Low / L | S |
| SVC-11 | [VBL-G07](tracks/A-platform-baseline.md) | A Platform | No work orders assignable to vendor workers | F3 | Medium / M | XL |
| SVC-11 | [VBL-G21](tracks/A-platform-baseline.md) | A Platform | No reported-payment record for vendor-collected money (cash or vendor UPI) distinct from payment truth | F2 | Low / L | S |
| SVC-11 | [VRT-G06](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Work orders from helpdesk and PPM assigned to vendors, technician check-in/out, photos, checklists, SLA timers | F3 | Medium / major | L |
| SVC-12 | [REG-G14](tracks/G-regulation-money-trust.md) | G Regulation | Vendor contracts, POs and payables for the property's own vendors | F4 → Tally/Zoho (R2 export); R3 vendor contracts | Medium / Medium | — |
| SVC-12 | [REG-G15](tracks/G-regulation-money-trust.md) | G Regulation | Committee governance aids: publish vendor selection, interest declaration by committee members, disclosure of any fee the society earns from a vendor | F2 (R1 association governance, RWA-02..06) | Medium / Medium (politics) | S |
| SVC-12 | [VBL-G13](tracks/A-platform-baseline.md) | A Platform | No payables, AMC contracts, POs, payouts | F3 (register) / F4 (pay) | Medium / M | L |
| SVC-12 | [VRT-G04](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Contracts/AMC with rate models (lump sum, man-month by role × shift, per visit, per kg, per call-out), SLA metrics and penalty rules as data, renewal notice | F3 | Medium / major | L |
| SVC-12 | [VRT-G05](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Purchase request → quotes → approval → PO/award, configurable minimum quotes and value thresholds, committee quorum approval with recorded votes and conflict-of-interest declaration | F3 | Medium / major (associations) | L |
| SVC-12 | [VRT-G07](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Contract-staff deployment and attendance per post/shift, ingested via API/CSV from agency systems or a guard app; no hardware drivers | F3 | Medium / major (security, housekeeping) | M |
| SVC-12 | [VRT-G08](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Vendor bill capture and three-way match (contract/PO, attendance or completed work orders, bill), SLA deductions, maker-checker approval, `recorded_paid` with external reference | F3 + BRD amendment | Medium / major | L |
| SVC-12 | [VRT-G09](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Tax flags on vendor bills: TDS section code (s.393 IT Act 2025 table entry / legacy 194C), rate, threshold tracking per vendor per FY; GST RCM flag (security services from non-body-corporate) | F3 | Medium / major | M |
| SVC-12 | [VRT-G10](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Tally / Zoho Books export of purchase vouchers and vendor masters (file first, API later) | F2 | Medium / major | M |
| SVC-12 | [VRT-G11](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Monthly principal-employer checklist per contractor (wage proof, EPF ECR/ESI challans, licence validity, minimum-wage rate per state notification as data) with alerts and evidence | F3 | Medium / major | M |
| SVC-12 | [VRT-G19](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Mess per-head counts feeding caterer bill verification (hostel/PG) | F3 | Medium / minor | S |
| SVC-12 | [VRT-G22](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | GST e-invoice IRN / QR validation of inward vendor invoices (verify signed QR offline; IRN status via GSP where licensed) | F4 → adapter | Medium / minor | M |
| SVC-13 | [DLS-G17](tracks/B-daily-living-doorstep.md) | B Daily living | Waste and recycling log: daily wet/dry/sanitary quantities, compost output, vendor pickups, SWM 2026 bulk-generator annual return evidence; e-waste handed to registered recycler | F3 `compliance`/`maintenance` | Medium / M (H for large societies, campuses) | M |
| SVC-13 | [UTL-G18](tracks/C-utilities-connectivity-energy.md) | C Utilities | Connectivity-rating evidence pack (provider presence, infrastructure inventory, survey docs) | F2 | Low / S3 | 1–2 |
| SVC-13 | [VRT-G03](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Owner-side compliance register linking statutory items (fire NOC, Form B certificates, lift licences per lift, SPCB CTO, structural audit) to the vendor that services them | F3 | Medium / major | M |
| SVC-13 | [VRT-G17](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | BMW manifest log with CBWTF agreement link (quantities by category, barcode refs, no patient data) and Form IV data export | F3 | Medium / major (hospital wedge only) | S |
| SVC-13 | [VRT-G18](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | School transport contractor compliance (vehicle fitness, permits, driver verification status, attendant) | F3 | Medium / major (school wedge) | S |
| SVC-14 | [FEL-G16](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Interest-list audiences (opt-in "yoga updates", "summer camp") instead of demographic targeting | F2 | Medium / minor | S–M |
| SVC-14 | [FEL-G17](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Vendor-content policy: property-authored notices only; a "sponsored" flag when a notice promotes a commercial vendor; blocked categories (financial products) unless the tenant attests regulatory compliance | F2 (policy + small UI) | Medium / major (regulatory) | S |
| SVC-14 | [REG-G08](tracks/G-regulation-money-trust.md) | G Regulation | Marketing consent purpose for third-party/vendor promotions distinct from property announcements; minors excluded | F2 (VX-04 consent ledger) | High / High (TRAI/DPDP) | M |
| SVC-14 | [UTL-G17](tracks/C-utilities-connectivity-energy.md) | C Utilities | Outage / shutdown notices targeted by structure node, with provider as author (moderated) | F1/F2 | Medium / S2 | 1 |
| SVC-14 | [VBL-G14](tracks/A-platform-baseline.md) | A Platform | No `promotional` notification category, purpose-scoped consent or separate quota for third-party offers | F2 | Medium / M | M |
| SVC-14 | [VBL-G15](tracks/A-platform-baseline.md) | A Platform | No organisation-level recipient (a vendor org cannot receive a notice; only its users) | F2 | Low / L | S |
| SVC-15 | [DLS-G07](tracks/B-daily-living-doorstep.md) | B Daily living | Aggregator pass requests (Snabbit/InstaHelp/Pronto, quick-commerce): signed inbound request for a time-boxed pass for a named unit, confirmed by the household | F4 via `integrations` | Medium / M | M |
| SVC-15 | [HRS-G12](tracks/D-home-repair-on-demand.md) | D Home repair | Aggregator deep link / partner booking with prefilled address and an auto-issued expected-visitor pass | F1 (link) / F3 (`integrations` webhooks) | Low / L | S / M |
| SVC-15 | [REG-G07](tracks/G-regulation-money-trust.md) | G Regulation | Display-only vendor payment handle (QR/intent link), explicitly outside Receivables, never a `payment` row; label "pay the vendor directly" | F2 (UI + vendor field) | Medium / Medium | S |
| SVC-15 | [REG-G16](tracks/G-regulation-money-trust.md) | G Regulation | Masked contact / relay between resident and vendor (no raw phone shared) | F3 (telephony provider) or F4 (defer; resident shares own number) | Medium / Medium (privacy) | L |
| SVC-15 | [UTL-G19](tracks/C-utilities-connectivity-energy.md) | C Utilities | Consumer "available providers + request service" page | F1/F2 | Low / S3 | 1 |
| SVC-15 | [VBL-G17](tracks/A-platform-baseline.md) | A Platform | No outbound webhooks or service accounts for aggregator/vendor-system integration | F3 | Medium / M | L |
| SVC-15 | [VBL-G18](tracks/A-platform-baseline.md) | A Platform | No configured deep-link directory (vendor apps, ISP portals) | F1 | Low / L | S |
| SVC-16 | [DLS-G15](tracks/B-daily-living-doorstep.md) | B Daily living | Worker data consent and retention: notice in the worker's language, purpose limitation (entry and attendance only), deletion on de-link + N days, worker access to own data, no biometrics in v1 | F2 identity/audit + F3 | High / H | M |
| SVC-16 | [FEL-G15](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Children in vendor activities: guardian-only enrolment, child as dependent, no tracking, roster export controls | F2 | High / blocker for child-facing classes | (in W2) |
| SVC-16 | [HRS-G13](tracks/D-home-repair-on-demand.md) | D Home repair | Vendor ratings and reviews | F3 + regulatory | Low / L (and risky) | M |
| SVC-16 | [REG-G03](tracks/G-regulation-money-trust.md) | G Regulation | Vendor-worker verification status (ID sighted, police verification date, BGV reference) with no Aadhaar number at rest; renewal reminders | F2 (residency/visitor or vendor context) | High / High (safety) | M |
| SVC-16 | [REG-G05](tracks/G-regulation-money-trust.md) | G Regulation | Ratings and reviews with integrity rules (visit-linked, one per visit, moderation, right of reply, property-scoped visibility) | F2 | Medium / Medium | M |
| SVC-16 | [REG-G06](tracks/G-regulation-money-trust.md) | G Regulation | Incident and suspension workflow (property-scoped ban; tenant-wide extension; platform-level suspend for abuse) | F2 (helpdesk R2) + platform policy | High / High (safety) | M |
| SVC-16 | [REG-G09](tracks/G-regulation-money-trust.md) | G Regulation | Intermediary and directory terms: listing rules, privacy notice for vendor content, grievance officer for listing content, takedown SOP (36 h on valid directions) | F1 (policy/content) + small admin tooling | High / High (legal) | S |
| SVC-16 | [REG-G10](tracks/G-regulation-money-trust.md) | G Regulation | Dark-pattern self-audit across the app (any future "featured" element, consent UIs, payment flows), with a self-declaration on file | F1 (process) | Medium / Medium | S |
| SVC-16 | [UTL-G20](tracks/C-utilities-connectivity-energy.md) | C Utilities | Consumption data privacy: purpose, retention, access by role for readings and smart-home data | F2 | High / S1 (compliance) | 1–2 |
| SVC-16 | [VBL-G16](tracks/A-platform-baseline.md) | A Platform | No ratings and reviews; moderation and defamation exposure | F3 | Low / L | M |
| SVC-16 | [VBL-G19](tracks/A-platform-baseline.md) | A Platform | DPDP role for platform-level vendor data (if model (a)) undetermined | — (legal) | High / H for (a), L for (b)/(c) | S |
| SVC-17 | [DLS-G18](tracks/B-daily-living-doorstep.md) | B Daily living | Gate and delivery analytics: volume by hour, by platform, by tower; worker attendance trends (aggregate only) | F2 reporting (read model of `visitors`) | Low / L | S |
| SVC-17 | [VRT-G14](tracks/F-facility-b2b-and-vertical-vendors.md) | F Facility B2B | Scorecards and `rpt_*` views (SLA, attendance, complaints, lapses) | F3 | Medium / minor | M |
| SVC-18 | [DLS-G19](tracks/B-daily-living-doorstep.md) | B Daily living | Household-side worker ledger (salary, advances, leave as notes, no money) | Out of scope (payroll; competitor feature) | Low / L | — |
| SVC-18 | [DLS-G20](tracks/B-daily-living-doorstep.md) | B Daily living | Consumer ordering / subscriptions / marketplace checkout | Out of scope (BRD §3; RBI PA) | n/a / — | — |
| SVC-18 | [FEL-G20](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Meal wallet / café ordering / vendor payments split | F4 (rejected) | n/a / — | — |
| SVC-18 | [FEL-G21](tracks/E-food-education-lifestyle.md) | E Food/edu/lifestyle | Home health services (booking nurses, labs, doctors; storing visits) | F4 (rejected) | n/a / — | — |
| SVC-18 | [HRS-G16](tracks/D-home-repair-on-demand.md) | D Home repair | Consumer-to-vendor payment, escrow, warranty, damage cover | F4 (do not build) | n/a / — | — |
| SVC-18 | [REG-G12](tracks/G-regulation-money-trust.md) | G Regulation | Split settlement for contracted vendors (Route/Easy Split under the collecting entity), separate credential and series, pass-through accounting outside the property ledger | F3 + counsel gate | Medium / Medium (only for concession/F&B campuses) | L |
| SVC-18 | [REG-G18](tracks/G-regulation-money-trust.md) | G Regulation | Architecture guard: CI/contract test that no vendor flow writes to `receivables` or creates gateway orders; arch rule that a vendor context cannot import receivables application commands | F2 (tests/rules) | High / High (protects NN 9) | S |
| SVC-18 | [REG-G19](tracks/G-regulation-money-trust.md) | G Regulation | Vendor commission, lead fees, ads, data products, PropSquare wallet | F4 (do not build) | n/a / — | — |
| SVC-18 | [VBL-G10](tracks/A-platform-baseline.md) | A Platform | No payee other than the property's single collecting entity; consumer → vendor payment impossible without holding funds | F4 (or F3 + legal) | High / H | XL |
| SVC-18 | [VBL-G12](tracks/A-platform-baseline.md) | A Platform | PropSquare cannot bill vendors itself (commission, listing) | F4 / out of scope | Low / L | L |
