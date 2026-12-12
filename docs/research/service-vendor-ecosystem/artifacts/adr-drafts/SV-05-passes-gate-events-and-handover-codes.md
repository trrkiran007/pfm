# SV-05: Passes, gate events, handover codes and guard devices

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. **Gated on owner decision V9** (offline guard
  device) and V12 (gate options), after the guard-device field study in 3–5 societies. Building the offline parts waits
  for V9; the online design (decisions 1–6, 9–11) applies to gate-lite too.
- Date: 2026-12-13
- Origin: R3-F02, R3-F07, R3-F15, R3-F22; R2-F12, R2 §5.3 and §7 "Gate offline"; 03 "Gate offline: both"; threats
  T-V01..T-V08, T-V24, T-V25
- Themes: SVC-03, SVC-04
- Wave / lane: Lane B. Gate-lite (online, optional) +1–2 TI in the minimal slice; full gate and mailroom 6–8 → 8–11 TI.
  **No gate sale or pilot before 99.9% availability is measured for a quarter**, a paper-fallback runbook is tested, and
  a k6 profile of 2,000 entries per hour per society passes.
- Depends on: SV-01 (essential access), SV-03 (`visitors`), SV-06 (worker data), SV-10 (guard role). Depended on by:
  SV-04 full (crew/goods passes), SV-11 (aggregator requests).
- Amends earlier drafts: VX-15 decision 3 (`visitors` pass states kept; tokens, devices and offline added).

## Context

- QR passes, keypad codes and parcel handover codes decide who reaches a unit. Nothing in the study parameterised them
  (R3-F02). NN 8 forbids guessable identifiers for documents; nothing equivalent exists for doors.
- Guard devices are shared, low-end Android, on poor networks, in several languages. The BRD MVP assumes connectivity
  (BRD line 211). Offline validation needs either a cached roster (PII on a shared device) or a token verifiable offline
  (R2-F12).
- ADR-0013 sessions assume one user per device; shared logins break attribution (ADM-01) (R3-F07).
- ADR-0005 addendum A gives `SecretMessageCommand`: a secret sent synchronously and never stored by communications.
- NFR-04 is 99.5% with maintenance windows; gates run 24x7 with a 06:30–09:30 peak (R3-F22).

## Decision

### Pass tokens (online)

1. A **pass token** is ≥ 128 bits from a CSPRNG, base32 or base64url, opaque, **stored only as HMAC-SHA256(pepper,
   token)** in `visitors.pass.token_hash`, never sequential, never derived from a phone number or name. It is shown once
   (QR or link via `SecretMessageCommand`) and never logged (redaction list: `passToken`, `handoverCode`).
2. A pass is bound to: property, `valid tstzrange` (schedule window in the property timezone), kind
   (`visitor`, `worker`, `crew`, `goods`, `delivery`, `staff_shift`, `delegate_viewing`), and either a household link or
   an origin (`origin_context`, `origin_ref`, e.g. a permit). States: `issued → checked_in → checked_out`; `issued |
   checked_in → expired | revoked`. Partial unique (`origin_ref`, `kind_code`) among live passes.
3. **Online check-in is decided by the server** (API-04): the device posts the scanned token; the server resolves the
   hash, window, state and restrictions and returns allow/deny with **unit code and first name only** (no phone, no
   trade for sensitive categories, SV-06).
4. **Keypad fallback**: ≥ 6 digits, unique per property among live passes, random (not sequential), rate-limited per
   device (e.g. 10/min) and per pass (5 failures → pass locked + alert). Codes are stored hashed.
5. **Anomaly rule**: a second check-in without a check-out alerts the guard and records `anomaly_code`.
6. **Revocation propagation target**: online revocation is effective on the next server decision (≤ 5 s p95); the
   offline revocation list (decision 13) has a maximum age stored per property (default 15 minutes).

### Handover codes (mailroom)

7. Parcel handover code: 6 digits, CSPRNG, **hashed**, bound to one parcel, **single use**, expires (setting, default 7
   days), **5 wrong attempts → locked** (staff re-issues), delivered only through `SecretMessageCommand` to the
   household's members. Concurrent double handover: a row lock on the parcel; one wins, the other gets 409
   `INVALID_STATE`. Proxy collection is a household-authorised pass holder, recorded by id.

### Guard devices and attribution

8. **Gate-device credential**: a property-scoped device enrolled by a property manager (one-time enrolment code,
   device key pair generated on the device, public key registered), revocable, no tenant-wide grant, no human login on
   its own. Session tokens follow ADR-0013 rotation, bound to the device.
9. **Per-guard shift PIN** (6 digits, Argon2id-hashed, lockout after 5 failures) on the shared device. Audit actor =
   (guard user id, device id). Guard role (SV-10): no resident-name search, no phone numbers, lookups rate-limited and
   audited; approvals for walk-in visitors go as an in-app push to the household.
10. **Language packs** for the guard UI are data (strings externalised); no free text from residents is shown on the
    guard device.

### Gate events

11. `visitors.gate_event` is **append-only** (no UPDATE/DELETE grant to `ps_app`), monthly partitioned for retention by
    partition drop: `pass_id`, `direction`, `gate_id`, `observed_at` (device time), `received_at` (server),
    `client_event_id uuid UNIQUE` (UUID v7 from the device), `device_id`, `guard_user_id`, `device_counter bigint`,
    `verification_code ∈ {online, offline_verified, offline_revoked_late, manual_backfill}`, `anomaly_code NULL`.
12. **Batch endpoint**: `POST /api/v1/properties/{propertyId}/gate-events:batch` with `Idempotency-Key` (required),
    body ≤ 500 events, each with `clientEventId`. Server re-evaluates every event against the pass as it was at
    `observed_at` and as it is now; duplicates by `client_event_id` are no-ops; returns per-event outcome. Device events
    are signed by the device key over (`clientEventId`, `passId`, `observedAt`, `counter`); a counter gap or regression
    is flagged.

### Offline (only if V9 allows; flag `gate.offline_queue`, off by default)

13. **Signed short-lived offline pass tokens**: the server issues, per pass and validity slice, a compact token signed
    with **Ed25519 per property**, header `kid` (key id), claims {`passId`, `propertyId`, `nbf`, `exp` (≤ shift
    length, max 12 h), `kind`} — **no name, no unit, no photo**. Private keys live in the vault; rotation publishes the
    new `kid` before use and keeps the old one until its tokens expire.
14. The device holds only the property's public keys and a **revocation delta** (pass ids only, no PII), refreshed on
    every connection and refused as stale beyond the stored maximum age. No roster is cached; if a property enables
    worker photos (SV-06), thumbnails are cached encrypted with a per-shift key, TTL ≤ shift, wiped on device revoke.
15. Offline check-ins queue on the device and sync through decision 12. The server stamps `offline_revoked_late` where
    the pass was revoked before `observed_at`, alerts the property, and never silently drops the event.
16. **Degraded mode**: a paper register template and later digitisation with `verification_code = manual_backfill`,
    entered by a named staff user; runbook tested before any pilot. No planned maintenance 05:00–23:00 property time for
    gate endpoints.

## Consequences

- Positive: physical-access credentials meet ASVS L2-style handling (random, hashed, rate-limited, single-use,
  attributable); the server stays the truth even offline.
- Negative: device enrolment, key rotation and revocation freshness add ops load; field UX research is a prerequisite.
- Risk: an offline device can admit a revoked pass for up to the revocation-list age; flagged and alerted, not prevented.
- Risk: availability below 99.9% turns into unsafe paper fallback; hence the sales gate.

## Alternatives considered

| Option | Why not |
|---|---|
| Cached roster with names on the device | Bulk PII on shared devices (T-V04) |
| Static per-worker QR card | Photographed/forwarded (T-V01); kept only as an opaque token with window + anomaly rule |
| Short numeric codes only | Enumerable (T-V02) |
| HMAC-signed offline tokens with a shared property secret | Secret on every device; any device could mint passes. Ed25519 puts only public keys on devices |
| Push names/photos to MyGate/ADDA for interop | Contradicts VX-16 ids-only contract; interop is pull-by-id with a DPA (SV-11) |

## Requirement and finding references

- Candidate `VIS-01..VIS-12` (passes, household links, check-in/out, pre-approval, devices, batch sync), `MLR-01..04`
  (intake, notify, handover, proxy), `BR-VIS-02` (tokens), `BR-VIS-03` (handover code), `BR-VIS-04` (attribution).
- Themes SVC-03, SVC-04. Gaps DLS-G01..G05, DLS-G08, DLS-G16, DLS-G22, HRS-G03. Findings R3-F02, F07, F15, F22;
  R2-F12. Threats T-V01..T-V08, T-V24, T-V25. Decisions V9, V12.

## Tests that prove it

- `BR-VIS-02 (T-V01): a pass token has ≥ 128 bits of entropy and only its HMAC is stored` (unit + schema test).
- `BR-VIS-02 (T-V01): a pass outside its window is refused; a second concurrent check-in is flagged`.
- `BR-VIS-02 (T-V02): keypad brute force hits 429 and locks the pass after 5 failures`.
- `BR-VIS-03 (T-V07): a handover code locks after 5 wrong attempts; 10 parallel wrong attempts lock at exactly 5`.
- `BR-VIS-03 (T-V07): two concurrent handovers of one parcel → one success, one 409 INVALID_STATE`.
- `BR-VIS-03 (T-V24): pass tokens and handover codes never appear in tables (other than hashes), logs, events or
  Sentry` (log-redaction test).
- `BR-VIS-04 (T-V05): every gate event and audit row carries guard user id and device id`.
- `VIS-xx (T-V03): replaying a synced batch changes nothing; a counter gap is flagged`.
- `VIS-xx: an offline event for a pass revoked before observed_at is stored as offline_revoked_late and alerts`.
- `VIS-xx: an offline token with an unknown kid or past exp is rejected on the device and on the server`.
- `VIS-xx (T-V04): a revoked device gets 401 and receives no new shift key`.
- `NFR-08: a gate-device credential for P1 cannot read P2 in the same tenant`.
- `NFR-01 (T-V25): k6 morning-peak profile, 2,000 entries/hour/society, p95 within target`.
- Simulated clock: pass windows across midnight in the property timezone; handover-code expiry.

## Open questions

- Owner V9: offline allowed at all? If yes, maximum revocation-list age and maximum offline token lifetime.
- Owner V12: gate-lite in the minimal slice, or finance-only coexistence with incumbents?
- Security: key custody for per-property Ed25519 keys (vault path, rotation cadence) and whether the R1 native app
  replaces the PWA for offline.
- Field study: are QR scans feasible on the devices guards actually have, or is keypad the primary path?
