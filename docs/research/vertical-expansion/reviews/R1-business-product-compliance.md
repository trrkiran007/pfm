# Review R1 — Business, product, GTM, finance and compliance

**Date:** 2026-12-13 · **Status: non-binding review.** It creates no requirement, ruling or decision. It reviews
[`01-consolidated-report.md`](../01-consolidated-report.md) and [`02-capability-gap-matrix.md`](../02-capability-gap-matrix.md),
using tracks A–E as evidence and the BRD v0.0.2 (sections 2–5, NFRs, roadmap, open questions) and
`docs/architecture/README.md` as product context.

**Board personas:** Head of Product (PROD), Head of Sales/GTM (GTM), CFO with a chartered-accountant lens (CFO),
Legal/Compliance counsel for India (LEGAL). Legal and tax statements here are a board's spot-checks, **not advice**. They
do not replace the counsel and CA engagements (LG-04, LG-05) that the report already calls for.

---

## 1. Verdict summary

**Overall: Conditional Go for research to continue, No-Go for any build or customer commitment today.**

The analysis is strong on architecture fit and on the boundary principle. It is weaker as a business case. It has no
bottom-up market sizing for the first wedge, no unit economics, understated effort for wedges 1 and 2, and a few tax and
regulatory statements that are stale or incomplete. The most serious issue is the DPDP timeline. A 2026 MeitY proposal to
compress compliance from 18 to 12 months may already be in force (13 Nov 2026). The board could not confirm whether it was
notified. If it was, consent and children's-data handling is a gap in the **current** MVP, not only a vertical question.

| Persona | Verdict on the report | Position on wedge order |
|---|---|---|
| PROD | Agrees with the boundary principle (§3) and with themes before verticals (§6). Disagrees with the "M" effort for wedges 1 and 2. Both need parts of W1 **and** W2, and W1 and W2 are each sized L (§10). | Hostel/PG first: yes, but split it. **1a** is adult-only co-living and PG (residents 18+). **1b** is student and coaching hostels with minors, after CAP-03. |
| GTM | Accepts that the residential core transfers. Doubts "same buyer shape as today's customers". PG owner-operators are price-sensitive, churn often and expect self-serve, but self-serve onboarding (CAP-18) is in W6. | Move MOB out of the second slot (see §4). Make the second wedge institutional housing (medical-college and nursing hostels, staff quarters, worker dormitories), which reuses wedge 1. |
| CFO | No revenue model, no CAC, no contribution margin against NFR-20 (USD 300/month for 10 properties, PI-13 open). The report misses that PropSquare's own 18% GST is a cost exempt customers cannot recover. "About 70% vertical-neutral" is not derivable from the matrix. | Pricing per bed works only with a platform-fee floor. Hospital estate is a high-ticket, long-cycle deal. Fund it only with a named design partner. |
| LEGAL | The boundary principle is the right risk posture. Several citations are secondary, and the §8 rows are thin in ways that matter: 12A conditions, bill of supply, the advisory status of the MoE coaching guidelines, the DPDP timeline, Aadhaar handling and the Model Tenancy Act deposit caps. | Lead with adults (1a). Treat minors (Kota-type hostels, schools) as a separate, counsel-cleared step. |

**On the "student as unit" school pilot: the board agrees it must not reach production, and goes further.** No live-money
school pilot should run on that mapping (§5.4).

---

## 2. Findings

Severity: **critical** = blocks a Go or exposes us to a regulator; **major** = changes a recommendation or the business
case; **minor** = accuracy or presentation.

| ID | Sev | Persona | Report section | Finding | Recommended change |
|---|---|---|---|---|---|
| R1-F01 | critical | LEGAL | §8 row 1; Track D §5.1; Track E §5 | The DPDP timeline is stated as "around May 2027" (18 months from 13 Nov 2025). MeitY publicly proposed compressing it to 12 months, i.e. **13 Nov 2026**, which is already past. The board could not confirm whether the change was notified. If it was, the consent ledger, notices, breach procedure and children's-data rules apply **now**, to the MVP residential product as well (LG-04 is open). | Verify against the Gazette before circulating. Add a dated "DPDP status" line. If the compressed timeline is in force, escalate LG-04 to the MVP owner immediately; that is outside this study's scope. |
| R1-F02 | critical | PROD/LEGAL | §1 table rank 1; §9.3; §10 | Wedge 1 effort is shown as **M**, but its own dependency list (§9.3) is "W1 (part), W2 (guardian, consent), deposits and refunds". W1 and W2 are each **L**. It also omits CAP-09: 12A-exempt rent must go on a **bill of supply**, not a 0% tax invoice (H14). | Re-size wedge 1 as L, listing the exact subset: CAP-01 bed kind, CAP-02 guardian, CAP-03 consent, CAP-08 stay deposit and refund recording, CAP-09 bill of supply plus the 12A rule. Show calendar-time ranges. |
| R1-F03 | critical | CFO | §9 (missing) | There are no unit economics: no price points, no CAC, no payback, no infra cost per bed or property. NFR-20 (USD 300/month for the first 10 properties) is not tested against a 5,000-bed operator (NFR-02 scale) or against messages to resident **and** guardian (doubling volume). | Add a §9.4 economics model per wedge: price, ARPA, infra and messaging cost per bed, gross margin, CAC by channel, payback. See §4 of this review for a skeleton. |
| R1-F04 | major | GTM | §9.1 | Wedge 1 has no bottom-up sizing. Schools get UDISE counts, but the hostel and PG segment has only top-down "12 M beds needed / under 1% organised" (secondary). There is no count of operators in the 50–5,000-bed band, the band that is actually targeted. | Add a bottom-up SAM: number of operators by bed band in 8–10 cities, beds under management, current tools. Validate with 15–20 discovery interviews before the BRD revision. |
| R1-F05 | major | GTM/CFO | §5.4, §9.3 | Kota-style coaching hostels are named as a lead segment. Public reporting shows Kota enrolment down about 30% year-on-year in 2024-25, many hostels vacant and rents falling. The segment is also under heavy regulatory and reputational pressure (Supreme Court 2025 guidelines, state coaching laws) and is full of minors. | Drop coaching-hub hostels from the lead segment. Revisit after CAP-03 and with evidence of operator spend. |
| R1-F06 | major | CFO | §9.2 (missing) | PropSquare's subscription is an 18% taxable supply. Hospitals, schools, colleges and doctor-tenants make exempt outward supplies, so they **cannot take ITC**. The effective price to them is list × 1.18. Doctors renting chambers also bear non-creditable 18% on rent. | Price-test GST-inclusive figures with exempt buyers. State this in every vertical pricing note. |
| R1-F07 | major | GTM/CFO | §1, §9.3 (MOB as wedge 2) | The MOB / chamber-rental case is thin. Track C found no price benchmark, calls the segment "young" and says single doctors are not payers. The 18% non-creditable rent pushes operators toward the clinic-share model (a clinical establishment billing patients), which PropSquare deliberately won't serve. Most MOB needs are R1 Commercial Building items anyway. | Fold MOB into the R1 Commercial Building template as a configuration pack, not a standalone wedge. Promote **institutional housing** to wedge 2: medical-college and nursing hostels, hospital staff quarters, corporate and industrial worker dormitories. |
| R1-F08 | major | GTM | §5, §9 | Missing segments that fit the bed-as-unit core well: **industrial and worker dormitories** (electronics and manufacturing clusters; corporate buyers, large bed counts, adults, no minors); **working-women hostels**; **corporate guest houses and transit hostels**; **senior living** (estate side only, care stays F4); **nursing-school hostels** as their own buyer. | Add a short "adjacent segments" table with a fit and priority call. Worker dormitories are a candidate for wedge 1a/2. |
| R1-F09 | major | GTM | §9.1, Track B/C/D/E §9 | Competitor coverage is uneven. Missing: residential society platforms that could move into PG (MyGate, NoBrokerHood, ADDA); the "Tally/Zoho Books + payment links + UPI QR" incumbent stack for PGs; global IWMS/CAFM tools (Planon, Archibus, IBM TRIRIGA) for hospital estates; fee-collection fintechs (Easebuzz and gateway-native school-fee products) and education-loan and fee-finance NBFCs beyond Jodo and GrayQuest. | Add a consolidated competitor table per wedge with "why we win / why we lose". Mark vendor claims as unverified. |
| R1-F10 | major | GTM | §9.3, §12 | There is no channel strategy. Per-bed SMB pricing cannot carry field-sales CAC. Plausible channels are not discussed: PG aggregators and listing platforms, CA firms that keep PG and trust books, IFM vendors (hospitals), ERP vendors (universities), fee-finance partners (schools). | Add decision D13: channel model per wedge, with partner margin assumptions. |
| R1-F11 | major | PROD/GTM | §9.3; CAP-18 in W6 | The wedge 1 target starts at 50 beds, but self-serve onboarding is W6. A 50-bed PG at per-bed pricing cannot fund assisted onboarding. G-6 (live in one working day) is measured on assisted onboarding. | Set a commercial floor (for example 150+ beds or a minimum platform fee) for wedge 1 until self-serve exists. Pull CAP-18's self-serve slice into the wedge 1 scope only if the floor is rejected. |
| R1-F12 | major | LEGAL/CFO | §5.4 tax nuance; §8 GST row | 12A is stated without its operational traps. (a) **Both** conditions apply: at most ₹20,000 per person per month **and** at least 90 continuous days. A resident who leaves early makes the stay retrospectively taxable. (b) Bundled food may make a composite supply, which changes the value tested. (c) The taxable rate when 12A fails changed with GST 2.0: hotel-type accommodation up to ₹7,500/day moved to 5% without ITC from 22 Sep 2025. Tracks still cite 12% or "not verified". (d) Exempt supplies need a bill of supply (H14). | Rewrite the 12A row with all four points. Make "early exit before 90 days" an explicit design case: a supplementary tax document, which needs credit and debit notes (R1). CA opinion before the BRD revision, not "at Go". |
| R1-F13 | major | LEGAL | §8 coaching row | The MoE coaching guidelines (16 Jan 2024) are an **advisory model framework to States**, binding only where adopted (e.g. Rajasthan Act 16 of 2025; Karnataka draft rules). The report reads as if the 10-day refund is a national rule. | Say "advisory; binding per adopting State". Make refund timelines per-property configuration, seeded per State. |
| R1-F14 | major | LEGAL | §8 (missing) | Missing for PG and hostels. (a) **Aadhaar**: operators routinely collect Aadhaar copies for police verification. PropSquare must not store full Aadhaar numbers (Aadhaar Act restrictions; store masked or reference only). (b) **Model Tenancy Act 2021** and adopting State laws cap residential security deposits; whether they apply to PG licences needs counsel. (c) State and police tenant-verification rules. (d) Rent receipts for residents' HRA claims (landlord PAN above thresholds). | Add these rows. Make "no Aadhaar number at rest" a product guardrail in the wedge 1 template. |
| R1-F15 | major | CFO/LEGAL | CAP-08; §11 refund row | Refunds of long-held caution deposits cannot reliably go "to source" through the gateway: refund windows are limited and the original instrument may be gone. Because PropSquare never holds funds, the payout must be the customer's own bank transfer, recorded in PropSquare, or a gateway refund within the window. Any payout facilitation touches Q-13 / LG-01. | State that MVP+wedge 1 records customer-executed bank refunds (with approval and separation of duties) and uses gateway refunds only inside the window. No payout rails. |
| R1-F16 | major | CFO | §1 "70% vertical-neutral" | The figure does not follow from the matrix. The eight themes listed (CAP-02, 05, 08, 09, 10, 12, 14, 15) account for 44 of 101 gaps (44%). All themes except CAP-16 and the out-of-scope rows account for 83 (82%). | Replace with the computed figure and its definition, or drop it. |
| R1-F17 | major | PROD | §12 D8 | Pulling the public API (R3) and custom roles (R2) forward is justified for wedges 3–5, not for wedges 1–2. PG operators don't integrate, and warden labels on existing roles suffice at first (SCH-G18 / HED-G15 pattern). | Change D8 to "pull forward only when wedge 3 has a signed design partner"; wedge 1 uses role labels. |
| R1-F18 | major | LEGAL/CFO | §12 D10 | "Engage counsel and CA **at Go**" is too late. 12A, bill of supply, DPDP children's rules and the Fourth Schedule scope decide whether wedge 1 is viable at all. LG-04 and LG-05 are already open for the MVP. | Engage **now**, bundled with LG-04/LG-05 under a combined scope: residential MVP plus the wedge 1a questions. Cost is small next to the risk. |
| R1-F19 | major | GTM | §5.1, §9.3 (hospital) | Hospital estate: sales cycle (likely 6–12+ months, CFO plus CIO veto), procurement and security questionnaires are not discussed. Buyers ask "will it help NABH?", which is the FM product we don't have. The estate-only pitch competes with "spreadsheets + Tally are good enough". | Add a hospital GTM note: design-partner-only, a medical-college or trust campus with large hostels first (reuses wedge 1 and 2). Never claim NABH compliance in marketing. |
| R1-F20 | minor | LEGAL | Tracks B §5.2 vs C §5 | The tracks disagree on Clinical Establishments Act adoption (B: 11 states/UTs per a 2018 report; C: 19 per the MoHFW portal). | Reconcile to the current MoHFW list with a date. |
| R1-F21 | minor | CFO | Track D §5.4 | Track D lists "admission/exam-related services" to institutions as exempt only up to higher secondary. The proviso to entry 66(b) is generally read as limiting only transport, catering and security/housekeeping. Admission and examination services are exempt for all educational institutions. | CA to confirm; correct Track D. |
| R1-F22 | minor | LEGAL | §8 UGC row | It cites only the 2018 slabs (5%, capped at ₹5,000, confirmed). It omits the 2024-25 policy (full refund until 30 Sep, ₹1,000 cap in October, per Track E) and that institutions publish their own variants. | Show both and state that refund policy is per-institution configuration. |
| R1-F23 | minor | PROD | §4 "Status per `docs/architecture/README.md`"; §13 | The README is stale: it shows I5 in progress and I6/I7 pending, while tags `v0.1.0-i5`, `-i6`, `-i6.1` exist and I7 is on this branch. The document map and §4/§7 cite files that do not exist yet: `README.md`, `03-cross-functional-review.md`, `artifacts/*` (the folder is empty). | Cite tags as the status source. Remove or create the referenced files before circulation. |
| R1-F24 | minor | GTM | §5.4, §9.3 | The report says wedge 1 has the "same buyer shape as today's customers". Only PG and co-living **chains** resemble management companies. Owner-operated PGs do not. | Qualify the claim by band. |
| R1-F25 | minor | LEGAL | §3, Track B Q02 | Attendant rooms and guest-house bookings by patients' relatives reveal an admission, which is health-adjacent data. That is a leak through the "estate" door. | Add to §3: bookings for attendant accommodation carry no admission reference; any HIS token stays opaque; the HIS issues passes. |
| R1-F26 | minor | CFO | §8 TDS row | "Thresholds to be verified." Under the Income-tax Act 2025 (from 1 Apr 2026), s.393 TDS on rent uses a **₹50,000 per month** threshold: 10% on land and buildings for specified payers, 2% for individuals and HUFs not under audit. That reaches individual doctor-tenants and some corporate bed leases, not only hospital outlets. | Update the row (CA to confirm row mapping in s.393 Table). Mark TDS receivable as required for wedge 2 and optional for 1a. |
| R1-F27 | minor | PROD | §12 | Missing decisions: D13 channel model; D14 commercial floor and minimum fee; D15 adults-first (1a) vs minors (1b); D16 design-partner commitments and paid-pilot terms; D17 brand and positioning (PropSquare is marketed as a residential product; sub-brand or not); D18 support hours (hostels expect evening and weekend support). | Add these to §12. |

---

## 3. Claims checked by the board

Web spot-checks on 2026-12-13. "Confirmed" means consistent with the cited source; it is still subject to CA or counsel
sign-off. No personal or customer data was used in searches.

| # | Claim in report | Result | Source(s) | Note |
|---|---|---|---|---|
| V1 | GST entry 12A: accommodation up to ₹20,000 per person per month for 90+ continuous days is exempt, from 15 Jul 2024 | **Confirmed** | [Notification 04/2024-CT(Rate), Maharashtra GST copy](https://www.mahagst.gov.in/public/uploads/mvatservices/1768826785Notn.%20No.%2004.2024%20STR.pdf); [ClearTax, "GST on Hostel and PG Services"](https://cleartax.in/s/gst-on-hostel-and-pg) | Both conditions are cumulative; early exit loses the exemption; bundled-meal treatment needs CA (R1-F12) |
| V2 | Taxable rate when 12A fails | **Report incomplete** | [Taxscan, "GST on the Hospitality Industry … GST 2.0"](https://www.taxscan.in/gst/gst-on-the-hospitality-industry-in-india-everything-you-need-to-know-about-gst-20-2); [Deccan Herald, "GST bonanza: hotel rooms up to Rs 7,500 tariff to become cheaper"](https://www.deccanherald.com/business/gst-bonanza-hotel-rooms-up-to-rs-7500-tariff-to-become-cheaper-drive-tourism-3711814) | Hotel accommodation up to ₹7,500/day is 5% without ITC from 22 Sep 2025. Whether PG/hostel falls in the same entry is **unverified** (CA) |
| V3 | Non-ICU room rent above ₹5,000/day taxable at 5% without ITC | **Confirmed** | [Notification 03/2022-CT(Rate)](https://gstcouncil.gov.in/sites/default/files/2024-05/03_2022-ctr-eng_1.pdf); [ClearTax, "GST on hospital room rent"](https://cleartax.in/s/gst-on-hospital-room-rent-beds) | ICU/CCU exempt regardless; from 18 Jul 2022; generally read as applying to the whole room charge |
| V4 | Services **to** educational institutions (transport, catering, security/housekeeping) exempt only up to higher secondary | **Confirmed** | [GST Council flyer, "GST Education Services"](https://www.gstcouncil.gov.in/sites/default/files/e-version-gst-flyers/GST_Education_Services.pdf); [West Bengal CTD, "Education services under GST"](https://comtax.wb.gov.in/GST/GST_FAQ/EDUCATION_SERVICES_UNDER_GST.pdf) | Admission and exam services appear to be outside the proviso (R1-F21, unverified against the consolidated notification) |
| V5 | DPDP Rules 2025 notified Nov 2025; most obligations about May 2027 | **Partly confirmed; possibly superseded** | [Bar & Bench, "MeitY notifies final DPDP Rules 2025"](https://www.barandbench.com/view-point/meity-notifies-final-digital-personal-data-protection-rules-2025); [Mondaq, "MeitY plans to cut short DPDP compliance timeline"](https://www.mondaq.com/india/data-protection/1773554/meity-plans-to-cut-short-dpdp-compliance-timeline-and-notify-cross-border-restrictions-for-sdfs) | 18 months from 13 Nov 2025 is confirmed as notified. A 2026 **proposal** to compress to 12 months (13 Nov 2026) was found. Whether it was notified is **not confirmed** (R1-F01) |
| V6 | Fourth Schedule: educational institutions exempt from s.9(1)/9(3) only for tracking and behavioural monitoring for educational activities or the safety of enrolled children | **Confirmed (secondary text)** | [dpdpa.com, "Fourth Schedule"](https://www.dpdpa.com/schedule/schedule4.html); [Storyboard18, "DPDP Rules carve out key exemptions…"](https://www.storyboard18.com/digital/dpdp-rules-carve-out-key-exemptions-for-healthcare-providers-schools-and-childcare-services-processing-childrens-data-84208.htm) | The board agrees a third-party PG operator is not an "educational institution". Counsel to confirm against Gazette G.S.R. 846(E) |
| V7 | UGC refund: processing charge at most 5%, max ₹5,000, if 15+ days before last admission date | **Confirmed (2018 notice)** | [PIB PRID 1549293](https://pib.gov.in/PressReleasePage.aspx?PRID=1549293); [CollegeDekho, "Admission fee refund rules by UGC"](https://www.collegedekho.com/articles/admission-fee-refund-rules-ugc/) | Institutions publish variants (some a flat ₹5,000); the 2024-25 policy differs (R1-F22) |
| V8 | MoE coaching guidelines 2024: pro-rata refund within 10 days, including hostel and mess | **Confirmed, as advisory** | [MoE guidelines PDF](https://education.gov.in/sites/upload_files/mhrd/files/document-reports/Guideliens_Coaching_Centres_en.pdf); [The News Minute, "Govt issues guidelines for coaching centres…"](https://www.thenewsminute.com/news/govt-issues-guidelines-for-coaching-centres-violators-to-face-penalties-up-to-rs-1-lakh) | Model framework for States to adopt (R1-F13) |
| V9 | TDS on rent under the Income-tax Act 2025 ("thresholds to be verified") | **Now verified (threshold)** | [Income Tax Department, "FAQs on TDS on rent"](https://www.incometaxindia.gov.in/documents/d/guest/faqs-on-tds-on-rent); [Taxmann, "TDS on rent – Income-tax Act 2025"](https://www.taxmann.com/post/blog/tds-on-rent-income-tax-act-2025) | ₹50,000 per month; s.393 from 1 Apr 2026; rates 10% / 2% by payer class. Sources disagree on row mapping (CA) |
| V10 | Kota hostels as a strong first segment | **Contradicted by market signals** | [Business Standard, "Drop in number of students impact Kota's coaching hostel industry"](https://business-standard.com/education/news/drop-in-number-of-students-impact-kota-s-coaching-hostel-industry-124120800388_1.html); [YourStory, "Inside Kota's reckoning"](https://yourstory.com/2026/05/kota-coaching-crisis-education-capital-rebuild-student-mental-health) | Enrolment down about 30% in 2024-25 per reports; vacancy figures unverified (R1-F05) |
| V11 | UDISE+ 2024-25: 14.71 lakh schools, 24.69 crore students; about 3.4 lakh private unaided | **Not re-checked** | Track D cites PIB PRID 2161543 | Private unaided count is from a secondary analysis |
| V12 | Samarth "used by 5,000+ HEIs", Stanza "50–70k beds", co-living "1 M beds by 2030" | **Not checked** | Tracks E §1, §9 | Keep the *(secondary)* labels in the consolidated report too |
| V13 | Clinic tools from free to about ₹700–1,300/month | **Not checked** | Track C §9 | Directional only |

---

## 4. Business case notes per wedge

### Unit-economics skeleton (assumptions, to validate; every number below is a board placeholder, not research)

| Line | Wedge 1a (150-bed operator) | Why it matters |
|---|---|---|
| Price | ₹40–60 per bed per month, minimum fee ₹6,000/month (placeholder) | ARPA about ₹6–9k/month before GST. The 18% GST is creditable for a registered operator, a cost for an unregistered one |
| Infra | NFR-20 implies about USD 30 per property per month at 10 properties. Must fall to a few USD per property at 100+ properties | PI-13 is open: measure cost per property and per 1,000 beds on staging |
| Messaging | Resident plus guardian doubles WhatsApp volume; receipts, reminders, notices | Pass through at cost plus margin (BR-COM-06 metering exists) |
| CAC | Field-assisted SMB sale plus onboarding; target payback 12 months or less | At ₹6k/month this allows roughly ₹50–60k fully loaded CAC. Above that only channel or self-serve works (R1-F10, R1-F11) |
| Churn | PG operators churn more than societies | Target logo churn under 2% per month in the pilot cohort |

### Wedge 1 — Hostel / PG / co-living (agree first, split 1a/1b)

- **Why it is still first:** bed = unit with the room as parent reuses `occupancy_one_primary_per_unit`. Billing, receipts
  and notices are native. Pain (deposits, dues, receipts, reconciliation of UPI collections) is real.
- **What changes:** adults first (working-professional co-living, 18+ college PGs, worker dormitories). Defer minors
  (coaching hostels, first-year-under-18 halls) until CAP-03 and counsel sign-off. Commercial floor until self-serve
  exists. Tax: bill of supply plus the 12A rule with early-exit handling. No Aadhaar at rest.
- **Risks:** low ARPA; operator churn; Razorpay merchant onboarding friction for small operators (each collecting entity
  brings its own merchant account, Q-04); in-house stacks at the largest chains.

### Wedge 2 — proposed change: institutional housing instead of MOB

- Medical-college and nursing hostels, hospital staff quarters, corporate guest houses and worker dormitories reuse
  wedge 1 almost entirely. They add multi-entity (CAP-10), stay deposits (done in wedge 1) and, for guest houses, nightly
  stays (CAP-12).
- Larger tickets than wedge 1. Buyers are CFO and estate office, which opens the door to wedge 3.
- **MOB / chamber rental** becomes a configuration pack on the R1 Commercial Building template plus R1 recurring bookings.
  Keep it, but do not fund it as a wedge until 3+ operators confirm willingness to pay (R1-F07).

### Wedge 3 — Hospital campus estate (agree, design-partner only)

- High ticket, long cycle, CIO veto on data. The pitch is rent, CAM, quarters, hostels and halls with gapless GST
  documents and audit, replacing spreadsheets and Tally. Needs CAP-10, CAP-11 (lease billing schedules), TDS (CAP-09) and
  revenue share (CAP-06).
- Do not sell FM, NABH evidence or 24x7 until W5/W6 exist. Never use NABH wording as a claim.

### Wedge 4 — School fee office (agree fourth; tighten)

- The market is big but commoditised. ERP bundles price fees at near-zero marginal cost. The win is the money discipline
  (cash and cheque lifecycle, gapless verifiable receipts, per-campus settlement, auditor access) for 1,000–3,000-student
  schools and chains.
- Needs W2 + W3 in full plus CAP-03 for children's data. Fee-regulation profiles per State (Delhi 2025 Act, Tamil Nadu)
  are a selling point, not an afterthought.

### Wedge 5 — University estate and hostels (agree; ERP partner only)

- Only private and deemed universities; no public HEIs (Samarth, GeM). Hostel allotment rounds (CAP-13) plus a 30k-scale
  proof (CAP-18). Partner-led.

### Boundary principle

The board **endorses** §3 without change except R1-F25 (attendant bookings). The board recommends adding it to
the BRD revision as a business rule, so sales cannot trade it away in a deal.

### Decisions D1–D12

| # | Board position |
|---|---|
| D1 | Agree: estate and housing only |
| D2 | Amend: 1a adults' housing → 2 institutional housing (MOB folded into R1 Commercial) → 3 hospital estate → 4 school fees → 5 university; 1b minors' hostels when CAP-03 is done |
| D3 | Agree: after MVP launch. Add "and after LG-01, LG-04, LG-05 close" |
| D4 | Agree: lease billing schedules in, leasing CRM out |
| D5 | Amend: no compliance-register build before wedge 3 has a design partner; partner for FM |
| D6 | Agree: do not build patient appointments |
| D7 | Agree |
| D8 | Amend (R1-F17) |
| D9 | Agree, but start pricing research now (discovery interviews, R1-F04) |
| D10 | Amend: engage now, bundled with LG-04/LG-05 (R1-F18) |
| D11 | Agree |
| D12 | Agree (product hygiene; not a business decision) |
| D13–D18 | Add (R1-F27) |

---

## 5. Student-as-unit school pilot

**Board view: agree it must not reach production. Further, no live-money school pilot should run on this mapping.**

Reasons:

1. **Append-only finance makes pilot data permanent.** Every posted invoice, receipt and ledger entry against a
   "unit = student" account is immutable and gaplessly numbered (BR-MNY-03/05). Migrating to the real dependent and payer
   model later means reversals or a parallel history, and the receipts parents already hold will show the guardian as an
   "owner" of a "unit".
2. **Documents would be wrong for parents.** Receipts lack the student name (Track D §3.4). Parents need student-wise
   receipts and tuition certificates for tax claims. That is an embarrassment in front of the first customer.
3. **DPDP.** The school is the fiduciary and PropSquare the processor. A pilot holding children's identifiers (admission
   numbers) without the consent ledger and minimal-field rules runs ahead of CAP-03, possibly after the obligations have
   commenced (R1-F01).
4. **Commercial distortion.** Plan limits count students as units. Reports and reference stories would be built on a
   model we intend to discard.
5. **Little learning value.** The pilot would measure collection efficiency on a model with one plan per student, no
   instalments, no concessions register and no family payments: the exact features that decide school deals.

**Allowed instead:** a discovery and shadow exercise with synthetic or school-exported, de-identified data and no live
collections. It would validate fee structures, instalment calendars and counter workflows as input to W2/W3 requirements.

---

## 6. Success metrics per wedge (business acceptance criteria)

| Wedge | Acceptance criteria for "sellable" (all at design-partner scale, measured over 2+ billing cycles) |
|---|---|
| 1a Adults' housing | At least 3 paying operators, at least 1,500 beds live; onboarding of a 300-bed property within 1 working day (G-6); collection by due date up 10 points vs. baseline; 100% of payments with a numbered receipt or bill of supply; zero double-let beds; deposit liability reconciles to the ledger at every month end (BR-MNY-04); deposit refunds recorded within the operator's SLA; logo churn under 2% per month; infra plus messaging cost per bed within the model's target; CAC payback 12 months or less (projected) |
| 1b Minors' hostels | 1a criteria plus 100% of residents under 18 with a verifiable guardian consent record before processing; minors excluded from promotional messages (tested); counsel sign-off on the consent flow |
| 2 Institutional housing | At least 2 institutions live with 2+ collecting entities on one campus; correct document per entity and series; staff-quarter recovery export accepted by payroll; guest-house nights without double booking |
| 3 Hospital estate | 1 signed design partner (medical college or trust); outlet rent, CAM and quarters billed for 3 cycles; TDS receivable reconciled to Form 16A or successor certificates; no patient-identifying field in any payload (contract test); CFO reference |
| 4 School fees | Collection by instalment due date up 10 points; counter cash reconciled daily with zero unexplained variance; guardian-paid family payments; concession register accepted by the school's auditor; fee-regulation report accepted where a State regime applies |
| 5 University | 1 ERP partnership signed; 1 private university live on hostel allotment (draw reproducible from the seed) and estate billing; 30k-person perf proof passed |

---

## 7. Business go/no-go checklist (before any wedge build starts)

| # | Gate | Owner |
|---|---|---|
| 1 | MVP launched; LG-01 (Q-13), LG-04 (DPDP), LG-05 (CA) closed | Owner |
| 2 | DPDP timeline status confirmed from the Gazette (R1-F01) | Counsel |
| 3 | Written CA opinion on 12A (including early exit and bundled food), bill of supply, taxable fallback rate, TDS rows | CA |
| 4 | Written counsel opinion on Fourth Schedule scope for PG operators, Aadhaar handling, deposit caps | Counsel |
| 5 | Bottom-up SAM for wedge 1a plus 15–20 discovery interviews with documented willingness to pay | GTM |
| 6 | Pricing (Q-02) decided, including the per-bed meter, minimum fee and GST-inclusive view for exempt buyers | CFO |
| 7 | Unit-economics model with infra cost per property/bed measured on staging (PI-13) | CFO / platform |
| 8 | At least 3 signed design-partner LOIs for wedge 1a, at least 1 paying | GTM |
| 9 | Channel model chosen (D13) | GTM |
| 10 | BRD revision with requirement IDs for the wedge 1a scope; boundary principle recorded as a business rule | Product |
| 11 | Support model (hours, languages) costed (D18) | Ops |
| 12 | Marketing claims reviewed by counsel (no NABH or regulatory-compliance claims) | Counsel |

**No-go triggers:** DPDP obligations already in force with LG-04 unresolved; CA unable to give a 12A position; fewer
than 3 LOIs after discovery; projected CAC payback above 18 months.

---

## 8. Pilot plan — wedge 1a (adults' housing)

| Item | Plan |
|---|---|
| Design partners (4) | (1) Multi-city co-living chain, 500–3,000 beds; (2) single-city PG operator, 150–500 beds, owner-operated; (3) corporate or industrial worker dormitory, 300+ beds; (4) private college hostel with 18+ residents only (term cycle optional, to probe CAP-05) |
| Commercials | Paid pilot at a disclosed discount (not free); data processing agreement (PropSquare as processor); written exit and data-return terms; no custom code commitments |
| Preconditions | Go/no-go items 1–4 and 10; wedge 1a scope built and tested (bed kind, guardian as optional payer, stay deposit, refund recording, bill of supply plus 12A rule, no Aadhaar at rest) |
| Duration | About 6 months. Weeks 0–4 onboarding and migration (opening balances, BIL-11); months 2–5 live, covering at least 3 monthly cycles and one move-out wave with deposit refunds; month 6 review. Align with the July–August intake for partner 4 |
| Instrumentation | Baseline collection %, DSO, time-to-receipt, onboarding hours, support tickets per 100 beds, infra and messaging cost per bed, staff hours on reconciliation |
| Exit criteria (to scale) | §6 row 1a met by at least 3 of 4 partners; at least 2 partners convert to list-price annual contracts; zero sev-1 finance defects (ledger mismatch, numbering gap, double-let); no regulatory complaint |
| Exit criteria (to stop or pivot) | Fewer than 2 conversions; churn or price objection centred on per-bed pricing; tax handling needing per-customer code (breaks non-negotiable 12) |

---

## 9. Changes the report must make

1. **DPDP status (R1-F01):** verify whether the 12-month compression was notified. Date the statement. Escalate to LG-04 if it was.
2. **Re-size wedges 1 and 2 (R1-F02):** list exact capability subsets, including CAP-09 bill of supply and the 12A rule.
3. **Add §9.4 unit economics and a channel strategy (R1-F03, F10, F11):** price, minimum fee, CAC, payback, infra cost per
   bed vs NFR-20.
4. **Add bottom-up sizing for wedge 1 (R1-F04)** and an adjacent-segments table (R1-F08): worker dormitories,
   working-women hostels, guest houses, senior living estate side.
5. **Split wedge 1 into 1a (adults) and 1b (minors); drop Kota-type hostels as lead segment (R1-F05).**
6. **Reconsider wedge 2:** MOB into the R1 Commercial template; institutional housing as wedge 2 (R1-F07).
7. **Tax rows:** 12A full conditions and early exit, GST 2.0 fallback rate, bill of supply, non-creditable GST on our own
   subscription for exempt buyers, TDS s.393 at ₹50,000 per month (R1-F06, F12, F26, F21).
8. **Legal rows:** MoE coaching guidelines advisory; UGC 2024-25 variant; Aadhaar; Model Tenancy Act deposits; tenant
   verification; CEA adoption count reconciled (R1-F13, F14, F20, F22).
9. **Refunds:** customer-executed payouts only, recorded in PropSquare; gateway refunds within the window (R1-F15).
10. **Fix the "70% vertical-neutral" figure (R1-F16)** and broken references and the stale status source (R1-F23).
11. **Decisions:** amend D2, D3, D5, D8, D10; add D13–D18 (R1-F27).
12. **School pilot:** state "no live-money pilot on student-as-unit; discovery or shadow only" (§5).
13. **Boundary principle:** add the attendant-booking rule (R1-F25) and propose it as a BRD business rule.
