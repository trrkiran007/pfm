# Discovery, pilot and economics — service-vendor ecosystem

2026-12-13 · research artifact · **descriptive, non-binding**

> Business-side artifact for the W0 work in report §12.1 (discovery, owner rulings, adviser briefs) and R1 §4
> (commercial assessment), as accepted in [03-cross-functional-review.md](../03-cross-functional-review.md).
>
> - **Every number marked ⚑ is a placeholder** to be replaced by discovery evidence. None is research.
> - Effort figures in team-iterations (TI) come from R3 §5.2 (±30%). **Cost figures are formulas with named
>   variables, not facts.** No salary, price or market-size figure is asserted here.
> - Competitor capabilities are **vendor-reported or press-reported and unverified** (Track B, D, G sources).
> - Tax statements need the CA (OQC-V38..V44, LG-05). Legal statements need counsel (OQC-V22..V37, LG-01/LG-04).
> - Nothing here is a customer commitment, a price list or a BRD requirement. The vendor layer is not in BRD
>   v0.0.2; it starts only after MVP launch and a BRD revision (non-negotiable 1; "nothing in I8").
> - Interviews and the field study collect **no worker personal data**: counts, device models, timings and
>   anonymised quotes only. Synthetic data in every demo.

---

## 1. What discovery must settle

| # | Question | Decision it feeds | Method |
|---|---|---|---|
| 1 | Which segment pack leads after permit v0 (Q-06 says high-rise residential is the pilot type) | V3/V19 sequence (OQC-V03) | Interviews per pack (§2), design-partner LOIs |
| 2 | Will buyers pay for vendor and permit tooling next to free, ad-funded gate apps | Pricing (Q-02, OQC-V06), V12 | Willingness-to-pay probes (§2.8) |
| 3 | Does gate-lite work on real guard devices and networks, next to an incumbent | V9, V12 (OQC-V07/V08) | Field study in 3–5 societies (§3) |
| 4 | Who is the buyer, and does a self-managed RWA buy | V14 (OQC-V04) | Interview quotas include RWAs as a separate cell |
| 5 | Is there a channel (IFM, security agency, CA firm) that brings the register | V18 (OQC-V13), OQC-V17 | Channel interviews |
| 6 | Is the posture (no ads, no marketplace) a selling point or a handicap | V1, V16 (OQC-V01, V11) | Interview probe; loss reasons in pilots |

---

## 2. Discovery plan per segment pack

Each pack below lists its hypotheses (H), the interview quota, what to collect and the design partners sought.
Hypotheses are written to be falsifiable; the "kill if" column names the evidence that would drop or defer the
pack.

### 2.1 Common minimal slice: permit v0 (all segments)

| ID | Hypothesis | Evidence that confirms | Kill if |
|---|---|---|---|
| H-P1 | Move-in/out and renovation permits are run today on paper, WhatsApp and spreadsheets, and cost the front office ⚑ hours a month | Time logs; sample (redacted) forms | Most target properties already run permits in an incumbent app they are happy with |
| H-P2 | Managers want the dues check before a move-out NOC, and residents accept it when it is not applied to people's entry | Manager and resident interviews | Counsel says the dues check is unlawful in the pilot state (OQC-V33) |
| H-P3 | A day deposit on the lift booking is acceptable for v0; long-lived deposits can wait | Manager interviews | Every partner requires a multi-week caution deposit before using permits (then v0 is not sellable without VX-10a) |
| H-P4 | Residents expect a refund to bank, not advance credit, at deposit release (OQC-V51) | Resident survey | — (informs the full offer only) |

**Interviews:** 8–10 property or facility managers across the packs below; 10–15 residents who moved or renovated
in the last 12 months. **Collect:** current permit rules (hours, blackouts, notice days, fees, deposits) as data
to calibrate the defaults in [catalogue-definitions.yaml](catalogue-definitions.yaml) §8.

### 2.2 Developer handover

| ID | Hypothesis | Kill if |
|---|---|---|
| H-DH1 | During the handover year a developer runs hundreds of fit-out permits and crew passes per tower and pays to make it orderly | Developers say the facility contractor already handles it at no visible cost |
| H-DH2 | Developers accept a snag workspace **owned by the association** (they will resist; R1 §4.1) | No developer accepts association ownership, and associations do not pay for it either |
| H-DH3 | A flat handover-year price per property is easier to buy than per unit per month | — |

**Interviews:** 4–5 developers' CRM or handover heads; 2–3 facility contractors running handover; 2 association
committees of recently handed-over projects. **Design partners:** 1–2 developers with a tower in handover within
⚑ 6 months.

### 2.3 Managed residential (register → gate-lite/gate → staff attendance)

| ID | Hypothesis | Kill if |
|---|---|---|
| H-MR1 | Management companies value a vendor and compliance register (documents with expiry, PSARA, insurance, principal-employer evidence) as a liability shield | Fewer than ⚑ 3 of 8 rank it in their top three pains |
| H-MR2 | Gate-lite (household pre-approval and daily-help passes, online only) is useful **alongside** an incumbent gate app | Societies refuse to run two apps at the gate, and incumbents' terms prevent coexistence |
| H-MR3 | Buyers will not pay for gate parity; they pay for the bundle (receipts, permits, register, governance) | Buyers say gate is the only thing they would switch for |
| H-MR4 | Related-party disclosure (P4) is acceptable to management companies that supply their own manpower | Management companies refuse disclosure |

**Interviews:** 6–8 management companies (2–3 at more than ⚑ 20 properties); 4–6 association committees, of which
2–3 self-managed RWAs as a separate cell (V14); 4–6 front-office and security supervisors. **Design partners:**
2–3 management companies; the Q-06 reference pilot (high-rise residential) if it agrees.

### 2.4 Club (MVP segment)

| ID | Hypothesis | Kill if |
|---|---|---|
| H-CL1 | Clubs earn material non-dues revenue from trainers, coaches, stalls and event-vendor panels and track it badly | Vendor income is negligible or flat-fee only |
| H-CL2 | Prime-time caps for vendor bookings and published panel rules reduce member complaints | Members do not perceive vendor crowding |
| H-CL3 | Concession licences with revenue share and minimum guarantee are common enough to need a module | Most concessions are flat licences (then F1 configuration is enough) |

**Interviews:** 4–5 club managers or secretaries; 2–3 concessionaires (café, academy); 1–2 event-vendor panels.
**Design partners:** 1–2 clubs already on PropSquare MVP. Child-facing classes are **out** of the pilot until
OQC-V28 and the consent ledger (CAP-03).

### 2.5 Commercial and premises income

| ID | Hypothesis | Kill if |
|---|---|---|
| H-CO1 | Properties have recurring vendor licences (kiosks, ATMs, towers, ISP rack rooms, hoardings) billed on spreadsheets, with TDS receivables unreconciled | Few licences per property (fewer than ⚑ 5) |
| H-CO2 | Associations will publish rate cards and accept committee approval for activations and shoots (V16) | Committees prefer informal deals |
| H-CO3 | The GST-threshold monitor is a reason to buy (R1-F11) | CA firms already monitor it for them |

**Interviews:** 3–4 commercial or mall property managers; 3–4 large residential committees with towers or
hoardings; 2 CA firms serving associations. **Depends on** the earlier W1–W3a Receivables foundation; discovery
only until then.

### 2.6 Utilities-heavy (single-point supply)

| ID | Hypothesis | Kill if |
|---|---|---|
| H-UT1 | Single-point societies (concentrated in NCR) bill electricity, DG and water from sub-meters with spreadsheets or a meter vendor's portal, and dispute rates are high | Meter vendors' bundled portals already satisfy them |
| H-UT2 | A no-profit-no-loss cost statement helps committees answer residents and regulators | Committees do not want the cost side visible |
| H-UT3 | CSV import of readings is acceptable for the first release; AMR adapters can wait | Every candidate requires live AMR or prepaid integration on day one |

**Interviews:** 4–6 single-point society committees or managers; 2 metering vendors (as partners, not
customers); 1 CA on pure-agent practice. **Precondition:** CA view on pure agent (OQC-V39) before any pilot.

### 2.7 Institution and estate operations

| ID | Hypothesis | Kill if |
|---|---|---|
| H-IN1 | Estate offices need contracts and AMCs, a bill register with approvals and a Tally/Zoho export, and will accept "never pays" | Buyers require vendor payments from the tool |
| H-IN2 | A principal-employer monthly checklist (aggregate EPF/ESI evidence) is a recurring pain | Contractors already provide a portal the buyer trusts |
| H-IN3 | IFM firms will act as a channel and accept that the client owns the tenant | IFMs insist on owning the tenant |

**Interviews:** 3–4 estate offices (hospital campus, university, school group); 2–3 IFM firms or security agencies;
2 CA firms. **Design partners:** 1 institution plus 1 IFM channel candidate.

### 2.8 Willingness-to-pay probe (all packs)

- Van Westendorp-style price questions on a **bundle**, not on gate alone, framed per unit per month and per
  property per month (⚑ ranges set after the first five interviews).
- Ask what they pay today for each incumbent tool (subscription, hardware, guard device, paper and staff time).
- Ask whether "no ads, no data sale" changes their choice; record the exact words.
- Never quote a price as an offer.

### 2.9 Interview guide (common core)

1. Portfolio: properties, units, towers, vendor types present (use the families in catalogue-definitions.yaml §2).
2. Current tools for gate, permits, vendor documents, licences and procurement; who chose them and when renewal is.
3. Pain ranking (top three) from: permits, vendor compliance, gate, deliveries, staff attendance, vendor income,
   utilities billing, procurement.
4. Money: which vendor-related fees and deposits they collect, how they account for them, TDS deducted by payers.
5. Governance: who approves vendors; disclosure of related parties; how residents are told.
6. Data: what worker data they keep today (photos, ID copies); how long; who sees it.
7. Constraints: language, devices, network, guard turnover.
8. Willingness to pay (§2.8) and buying process.

---

## 3. Guard-device field study (3–5 societies)

**Purpose.** Evidence for V9 (offline mode) and V12 (gate options) before any gate code (R3-F07, R3-F22).

| Item | Plan |
|---|---|
| Sample | 3–5 societies: at least one large (⚑ 1,000+ units), one mid-size, one with an incumbent gate app, one without, one in a weak-network area. Different cities if possible |
| Duration | 3–5 days per society, covering morning and evening peaks and one weekend day |
| Observe | Device models and RAM; who owns the device (agency, society, guard); charging; screen sharing between guards; language and literacy; number of guards per shift; shift handover |
| Measure | Entries per hour by type (daily help, delivery, visitor, vendor crew) at peak; time per entry today; network outages (count and duration, from a logging test app that sends **no personal data**, or manual logs); share of entries needing a resident call; paper register use |
| Test (paper prototype or clickable demo with synthetic data) | Household pre-approval flow; daily-help pass check; delivery leave-at-gate vs mailroom; sensitive visit shown as "visitor"; emergency vehicle rule |
| Do not collect | Worker names, photos, phone numbers, ID numbers, vehicle numbers. Quotes anonymised. Consent from the society; guards told what is observed and why |
| Outputs | Device and network profile; peak load figure for the k6 profile (R3 asks for 2,000 entries per hour per society); outage distribution; language list; a recommendation on V9 (online only, offline queue, or native app); a go/no-go for gate-lite |
| Owner | Product (field UX researcher, R3 §5.5 skill gap) |

**Decision rule (proposal).** If more than ⚑ 2% of peak-hour minutes are offline in two or more societies, online-only
gate-lite is not sellable there; either V9 allows the offline queue (ADR draft SV-05) or the gate waits for the R1
native app.

---

## 4. Pricing and packaging options

**Rules (from the posture).**

- PropSquare's price never varies with resident–vendor transactions, vendor income earned by the property, or
  resident attention (P3). No commission, lead fee, listing fee, ad or data product.
- The emergency and civic directory and the L1 vendor directory are free in every tier (V20, R1 §4.2).
- A flag may turn a feature off, never a control: no "security add-on" price for isolation, retention or redaction.
- Meters must be measurable from data PropSquare already holds (Q-02 models plans and limits as seeded, editable
  data).

### 4.1 Options

| Option | Shape | Pros | Cons |
|---|---|---|---|
| A. Tiers | Core (MVP) · Operations (permits, register, gate-lite) · Estate (procurement, utilities, property income) per property tier | Simple to sell; predictable | Small properties overpay for unused modules |
| B. Core + add-on modules | Core per unit; each module (`permits`, `vendors`, `gate`, `mailroom`, `vendor_income`, `metering`, `procurement`) priced separately | Matches module flags; pay for use | Long price list; bundle value less visible |
| C. Hybrid (recommended for discovery) | Core per unit; "Permits and passes" add-on per unit or flat in the handover year; register, property income and procurement per property tier; utilities per meter | Each meter fits its value driver (R1 §4.2) | More meters to explain |
| D. Vendor-firm SaaS (explore, M3) | Flat subscription per vendor firm for a compliance passport, job cards, own-staff attendance | Second revenue line; channel effect | Counsel-gated (OQC-V13, V22); no resident access, no leads, no ranking effect |

### 4.2 Meters (Q-02 candidates)

| Module | Meter | Placeholder ⚑ | Note |
|---|---|---|---|
| Core | Per unit (or member for clubs) per month | ⚑ | BRD Q-02 |
| Permits and passes | Per unit per month, or flat per property in the handover year | ⚑ | First paid add-on |
| Vendor and compliance register | Per property tier (by unit band) | ⚑ | Channel through IFM and CA firms |
| Gate-lite → gate, mailroom | Per unit, gate-lite bundled into Permits and passes | ⚑ | Do not compete on gate price |
| Property income | Per property tier, flat | ⚑ | "Pays for itself"; never a percentage |
| Utilities | Per meter per month | ⚑ | Defensible, countable |
| Procurement | Per property tier | ⚑ | Institutions, large associations |
| Vendor-firm workspace (M3) | Per vendor firm per month | ⚑ | Only if V18 and counsel allow |

**GST effect.** 18% on the subscription is creditable for registered buyers and a cost for unregistered
associations; show GST-inclusive prices to them (CA, OQC-V40).

---

## 5. Unit economics sketch (variables, not facts)

### 5.1 Build cost per offer

Let:

- `TI_min`, `TI_max` = effort range in team-iterations (R3 §5.2; below).
- `team_size` ⚑ = people in one delivery team (engineers + QA + reviewer share).
- `weeks_per_TI` = calendar weeks per TI. R3 §5.1 measured **1–2.5 weeks** at today's pace.
- `cost_per_person_week` ⚑ = fully loaded cost per person-week (salary, overhead, tools, review agents).
- `adviser_cost` ⚑ = counsel, CA and DPO fees attributable to the offer (a shared brief is split across offers).

Then `build_cost = TI × team_size × weeks_per_TI × cost_per_person_week + adviser_cost`, computed at `TI_min` and
`TI_max` and at both ends of `weeks_per_TI`.

| Offer (R3 §5.2) | Minimal slice TI | Full offer TI (incremental) | If foundations missing |
|---|---|---|---|
| G guard rules | 0.5–1 | — | — |
| 1 Permits (v0 → full) | 2–3 | 4–6 | +3–4 (deposits and refunds) |
| 2 Vendor and compliance register | 3–4 | 4–6 | +1–1.5 |
| 3 Gate, daily help, mailroom | 6–8 | 8–11 (+2–3 aggregator requests) | +2–3 (consent basics) |
| 4 Property income | 1.5–2.5 | 2–3 | +6–9 (Receivables critical path) |
| 5 Metered utilities | 2.5–3.5 | 3–4.5 (+1.5–2.5 adapters) | +3–4 |
| 6 Procurement | 3–4 | 4–6 (+3–4 work orders and PPM) | +1 |
| 7 Vendor bookings and concessions | 1–1.5 | 1.5–2.5 | +2–3 |
| x Cross-cutting | — | 3–5 | — |
| **Full vendor layer** | | **about 28–44** | net of earlier W5: about 21–36 |

### 5.2 Run cost and contribution per property

Let, per property per month:

- `P` ⚑ = subscription price for the modules bought (from §4).
- `infra` ⚑ = hosting share. **Measure on staging (PI-13)**; do not assume. Gate events dominate volume (monthly
  partitions).
- `msg` ⚑ = messages per unit × cost per message (notices, pass alerts, OTPs); pass-through at cost plus margin
  where the BRD meters it (BR-COM-06).
- `support` ⚑ = tickets per 100 units × units/100 × cost per ticket; gate adds 24x7 L2 cover (R3 §8).
- `onboarding` ⚑ = one-off hours × cost per hour, amortised over `life_months` ⚑ (bulk onboarding of 1,500–3,000
  daily-help links for a 1,000-unit society is the big item).
- `cac` ⚑ = acquisition cost per property (field-assisted or channel margin).

`contribution = P − infra − msg − support − onboarding / life_months`

`payback_months = cac / contribution`

`properties_to_recover_build = build_cost / (contribution × horizon_months)` for a chosen `horizon_months` ⚑.

### 5.3 Targets to test (placeholders)

| Metric | Target ⚑ | No-go |
|---|---|---|
| Contribution margin | ⚑ ≥ 60% | Below ⚑ 40% at 50 properties |
| CAC payback | ≤ 12 months | Above 18 months (same rule as the earlier study) |
| Infra + messaging cost | ≤ ⚑ 15% of price | Above ⚑ 25% |
| Gate support load | ⚑ tickets per 1,000 entries | Needs a 24x7 team before ⚑ 20 gate properties |
| Logo churn | < 2% a month | > 4% a month in the pilot cohort |

---

## 6. Competitor comparison

All capabilities and business models below are **vendor-reported or press-reported and unverified** (Track B §10
sources, Track D sources, Track G §8). Revenue mixes are secondary-source estimates. Feature presence changes
often; re-check before any sales material, and have counsel review comparative claims (earlier study D18).

| Player | Segment | Reported vendor features | Reported monetisation | Overlap | PropSquare angle |
|---|---|---|---|---|---|
| MyGate | Society super-app | Gate and visitor management, daily-help management and attendance, pre-approvals, local services listing, parcel handling (vendor-reported) | Society subscription plus advertising (press reports put ads as the largest line), smart-home hardware | Gate, daily help, directory | Ad-free, finance-grade receipts and audit; coexist via gate-lite; property-curated directory with no paid ranking |
| NoBrokerHood | Society super-app | Gate, pre-approvals, daily help, advanced parcel management (vendor-reported) | Free or cheap core; ads per CPM/CPL (advertiser page); parent cross-sells home and financial services (press) | Gate, parcels, services | No ads, no cross-sell, no resident data to vendors |
| ADDA | Society management | Accounting, gate module, staff and domestic-help management, parcel management; claims smart-meter integration with slab bills and prepaid recharge (vendor-reported) | Subscription only; claims no ad or data revenue (company statements) | Closest to the posture | Win on permits, property income with GST-threshold monitor, procurement register, governance aids, gapless numbering; not on gate parity |
| ApnaComplex | Society management | Accounting, facility booking, helpdesk (vendor-reported) | Subscription from associations (secondary) | Accounting, bookings | Vendor layer and estate operations |
| Facilio | CAFM for commercial and enterprise | Work orders, PPM, assets, vendor management, connected buildings (vendor-reported) | Enterprise SaaS | Estate ops, procurement | Residential and club depth; association governance; India tax documents; lighter procurement for societies |
| Asset Infinity and similar CAFM | Asset and maintenance | Asset register, PPM (vendor-reported) | SaaS | Estate ops | Same as above |
| Urban Company, NoBroker services, Housejoy | Home-services marketplaces | Booking, pricing, worker allocation, payment (vendor-reported) | Commission (press estimates of take rate) | None by design | Deep-link partner only; PropSquare owns permits and access, not the job |
| Justdial, Sulekha | Lead marketplaces | Listings and leads | Pay-per-lead (vendor page) | Directory | No lead fees; property-curated, no paid ranking |
| Quick-commerce (Blinkit, Zepto, Instamart) | Deliveries | Rider apps | Retail margin | Delivery access | Delivery pre-approval and mailroom only |
| Snabbit, Pronto, InstaHelp | Instant domestic help | On-demand booking (press) | Per-booking fees | Domestic-help access | Pass requests later via integrations, household confirms (F4 booking) |
| Tally, Zoho Books | Accounting | Books of account | Licences | Payables | Export target; PropSquare never the books |
| AuthBridge, IDfy, OnGrid | Verification | Background checks | Per check | Verification | Partner; payer pays directly; status only |

**Read-across.** "Ad-free" is already ADDA's claim for self-managed RWAs (Track G). The defensible difference for
the BRD's buyers (developers, management companies, clubs, institutions) is the bundle: finance-grade receipts and
ledger, permits tied to deposits and dues, property income with tax monitoring, compliance register and
procurement, with association-visible governance. Gate parity is not the win condition (R1 §4.3).

---

## 7. Pilot design

### 7.1 Sequence

1. **Permit v0 pilot** (after G and permit v0 are built and tested on staging): 2–3 properties from different
   packs, ⚑ 3 months.
2. **Pack pilots** chosen by the discovery result for Q-06/V19: one pack at a time, 2–3 design partners each,
   ⚑ 4–6 months.
3. **Gate-lite pilot** only after the field study passes, the 99.9% availability measurement for a quarter, the
   paper-fallback runbook and the k6 profile (R3-F22).

### 7.2 Commercial terms (all pilots)

- Paid pilot at a disclosed discount, not free (earlier study D17).
- Data processing agreement: property as fiduciary, PropSquare as processor; written exit and data-return terms.
- No custom code; every rule a property needs must be data (non-negotiable 12). A request that needs code per
  customer is logged as a product gap, not built for one partner.
- Synthetic data in demos; no real worker data before OQC-V26 is answered.

### 7.3 Success metrics per pilot

| Pilot | Sellable when (measured over the pilot) |
|---|---|
| Permit v0 | ≥ ⚑ 80% of move and renovation permits raised in the product; median approval time down ⚑ 50% vs baseline; zero permit fees missing an invoice (outbox → ad-hoc invoice reconciles); zero day-deposit mismatches with the ledger; zero cases of entry refused for dues; ≥ 2 of 3 partners continue at list price |
| Developer handover | Crew-pass and permit volume per tower handled without paper; deposit liability reconciles every month end (after VX-10a); association accepts the snag workspace; developer CRM reference |
| Managed residential (register) | ≥ ⚑ 90% of active vendors with required documents on file; expiry reminders acted on within ⚑ 14 days; related-party flags recorded where applicable; manager reports fewer compliance surprises |
| Gate-lite | Peak entry time not worse than today; guard error rate ⚑; no availability incident beyond the paper fallback; no worker PII in logs (test); household satisfaction ⚑ |
| Club | Vendor income visible per concession; prime-time cap applied without member complaints rising; panel rules shown before booking in 100% of bookings |
| Commercial / premises income | 100% of licences invoiced on schedule with GSTIN on the document; TDS receivable reconciled to certificates; GST-threshold monitor reviewed by the CA |
| Utilities-heavy | 100% of meter lines reproducible from readings and the tariff version; dispute rate down ⚑ vs baseline; no-profit-no-loss report accepted by the committee and CA |
| Institution / estate ops | Bill register exported to Tally/Zoho every month without manual rework; principal-employer checklist complete for ⚑ 3 months; auditor accepts the trail |

### 7.4 Instrumentation

Baseline before go-live and monthly after: permits per month and approval time; front-office hours on vendors;
vendor documents on file and expired; gate peak entry time; support tickets per 100 units; infra and messaging
cost per property; vendor income invoiced vs expected; reading disputes; churn signals.

---

## 8. Go/no-go per pack (before its build starts)

Common gates for every pack:

| # | Gate | Owner |
|---|---|---|
| C1 | MVP launched; LG-01, LG-04, LG-05 closed | Owner |
| C2 | BRD revision with P1–P4 and the essential-access rule as §7 rules (OQC-V01) and the pack's requirements tagged | Product |
| C3 | Guard rules G1–G8 merged (OQC-V59) | Architecture |
| C4 | Counsel and CA briefs answered for the items the pack depends on | Counsel, CA |
| C5 | Pricing for the pack in the price book (Q-02) | CFO |
| C6 | ≥ 2 signed design-partner LOIs, ≥ 1 paying | GTM |
| C7 | Unit-economics model with staging-measured infra cost (PI-13) | CFO + SRE |

Pack-specific gates:

| Pack | Extra go criteria | Blocking candidates |
|---|---|---|
| Permit v0 | Permit-rule defaults validated in ≥ 5 properties; dues-check legality for the pilot state | OQC-V33, V57 |
| Developer handover | VX-10a deposit liability built; one developer accepts association-owned snag data | OQC-V51, V58 |
| Managed residential (register) | Earlier CAP-01 vocabularies and VX-17 roles available; retention classes confirmed; document pipeline with AV (approved download) | OQC-V15, V24, V25, V36, V45 |
| Managed residential (gate-lite/gate) | Field study passed; V9 and V12 ruled; worker-data opinion; 99.9% measured for a quarter (full gate); paper-fallback runbook; 24x7 support costed | OQC-V07, V08, V26, V27, V47, V48, V49, V60 |
| Club | Vendor booker and caps designed; child-facing classes excluded until POCSO answer and CAP-03 | OQC-V28, V37, V50 |
| Commercial / premises income | Earlier W1–W3a landed; vendor party kind; CA view on L5 tax and mutuality | OQC-V40, V56 |
| Utilities-heavy | CA pure-agent opinion; sub-paise ruling; meter placement ADR; VX-07 schedule dimension | OQC-V19, V35, V39, V55 |
| Institution / estate ops | Payables boundary ruled; V19 confirms or amends D5; principal-employer scope | OQC-V14, V34, V42 |

---

## 9. Kill criteria

Stop or defer a pack, and record why, if any of these hold:

1. **Posture breach required to sell.** Buyers make ordering, vendor payments, commission or ads a condition (P1–P3).
   The pack stops; the posture does not move.
2. **Adviser no-go.** Counsel finds that the pack's L1–L4 features make PropSquare an e-commerce operator or
   aggregator (OQC-V22, V29), or the CA finds unmanageable ECO liability (OQC-V38).
3. **Data-protection no-go.** DPDP obligations in force for the pack's data with LG-04 unresolved, or worker-data
   processing judged unlawful as designed (OQC-V26).
4. **Demand.** Fewer than 2 LOIs after the discovery quota for the pack, or willingness to pay below the cost floor
   from §5.
5. **Economics.** Projected CAC payback above 18 months, or contribution margin below the no-go in §5.3 at
   ⚑ 50 properties.
6. **Operations (gate).** The field study shows peak load or network conditions the product cannot meet without
   the native app, and the R1 app is not planned; or 24x7 support cannot be staffed.
7. **Configuration.** Any pilot needs per-customer code to work (non-negotiable 12).
8. **Delivery.** The pack's minimal slice overruns its TI range by more than 50% with the critical path (Lane A)
   affected.
9. **Incident.** A sev-1 in a pilot: cross-tenant exposure, ledger mismatch, numbering gap, worker PII in logs,
   or a person refused entry for dues.

---

## 10. Channel options

| Channel | Packs | Economics (⚑) | Risks |
|---|---|---|---|
| Direct, field-assisted | Developer handover, managed residential, club | CAC high; justified above ⚑ unit band | Slow; needs field onboarding staff |
| Management companies (the BRD tenant) | Managed residential | Land-and-expand across their portfolio | Related-party conflicts (P4) |
| IFM firms and security agencies | Register, estate ops, M3 | Reseller margin ⚑ | Must not own the tenant (OQC-V17) |
| CA firms serving associations | Property income, procurement, register | Referral fee ⚑ (disclosed, flat) | Quality of onboarding |
| Metering vendors | Utilities | Co-selling ⚑ | Dependency on their data formats |
| Background-verification providers | Register | None to PropSquare by default (OQC-V05) | Conflict with P3 if per-check |
