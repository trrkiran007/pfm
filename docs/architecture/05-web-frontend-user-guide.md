# 05 — Web frontend user guide (local, role by role)

Snapshot date: **2026-11-27**, branch `i5-payments-receipts` at `3eebc90` (I5 slices 0–3 delivered, slice 4
started). Descriptive, not binding: the server is the only authority on what a role may do (BR-ACC-01,
API-04). The web app hides controls for convenience only; every rule in this guide is enforced again by
the API.

No password appears in this document. The shared password for the `fms_*@grr.la` accounts was generated on
this machine and lives only in a local file outside the repository (see section 2).

---

## 1. Quick start

### 1.1 What runs where (local)

| Piece | Port | Source | Notes |
|---|---|---|---|
| PostgreSQL 16 | 55432 | `docker-compose.yml` service `postgres` | Roles `ps_app`, `ps_system`, `ps_migrator`, `ps_readonly` |
| Redis 7 | 56379 | `docker-compose.yml` service `redis` | BullMQ queues |
| Object store (SeaweedFS S3) | 9000 | `docker-compose.yml` service `objectstore` | Bucket `propsquare-local` |
| API (NestJS) | 3000 | `apps/api` | Base path `/api/v1`, health at `/api/v1/health` |
| Web (Next.js) | 3001 | `apps/web` | Staff console and resident portal in one app |
| Worker (BullMQ) | none | `apps/worker` | Outbox relay, PDF rendering, scheduled jobs |

Testcontainers runs (`pnpm test:int`, `pnpm test:e2e`) use their own random ports and never touch
55432, 56379, 3000 or 3001, so the local stack can run beside them.

### 1.2 Start it

Run from the repository root.

1. Infrastructure (already up if `docker ps` lists `propsquare-postgres-1`):

   ```bash
   docker compose up -d --wait
   ```

2. Database schema and demo data (local only; both are idempotent):

   ```bash
   pnpm db:migrate
   ```

   ```bash
   NODE_ENV=development pnpm db:seed
   ```

3. API and web, **without rebuilding packages**. `pnpm dev` runs `turbo run dev`, which rebuilds every
   package's `dist/` first. Avoid it while another session is running tests against those builds. Use the
   prebuilt entry points instead:

   ```bash
   NODE_ENV=development DATABASE_URL=postgres://ps_app:ps_app_local@localhost:55432/propsquare REDIS_URL=redis://localhost:56379 API_PORT=3000 CORS_ORIGINS=http://localhost:3001 S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY_ID=propsquare S3_SECRET_ACCESS_KEY=s3_local_only node apps/api/dist/main.js
   ```

   ```bash
   NEXT_PUBLIC_API_BASE_URL=http://localhost:3000 pnpm --filter @propsquare/web start
   ```

   In the Claude desktop app, the same two processes are defined in `.claude/launch.json` as `api` and `web`.
   `next start` serves the last `next build`. For live reload use `pnpm --filter @propsquare/web dev`
   (also on port 3001).

4. Worker (needed for invoice and statement PDFs, outbox consumers such as the CONSUMER grant after a join
   approval, and booking hold sweeps):

   ```bash
   NODE_ENV=development DATABASE_URL=postgres://ps_app:ps_app_local@localhost:55432/propsquare DATABASE_SYSTEM_URL=postgres://ps_system:ps_system_local@localhost:55432/propsquare REDIS_URL=redis://localhost:56379 S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY_ID=propsquare S3_SECRET_ACCESS_KEY=s3_local_only node apps/worker/dist/main.js
   ```

All values above are the development-only values from `env.example` and `docker-compose.yml`. The API falls
back to fixed development keys for `AUTH_JWT_PRIVATE_KEY`, `AUTH_OTP_PEPPER`, `AUDIT_KEK`, `MFA_SECRET_KEY` and
`RECEIVABLES_KEK` only when `NODE_ENV` is `development` or `test`.

5. Open **http://localhost:3001/sign-in**, keep the **Password** tab, enter an email from section 2 and the
   shared password.

### 1.3 Signing in: password, not OTP

Locally, OTP codes go to the fake notification adapters (`FakeOtpSender`), so they are never delivered
anywhere. Use the **Password** tab. The `grr.la` domain is never contacted: the local stack sends no email.

Password sign-in locks for 15 minutes after 10 failures in 15 minutes (`423`, OQ-26). OTP stays available
during the lock, but it is not usable locally.

---

## 2. Local login accounts

Created on 2026-11-27 by a one-off script that is not part of the repository:
`/private/tmp/claude-501/-Users-kirantirupati--claude-spares-spare-YJ7TK0/40f6fe2d-c5bd-4f17-8cf7-0478ce14fd23/scratchpad/provision/provision-fms.ts`.
It uses the same application use cases as `apps/api/scripts/seed-core.ts`:

- staff: invitation → invitation OTP → accept with password
- resident and member: CONSUMER invitation, then a join request with staff approval
- super admin: operator seed plus an `identity.platform_admin` row

**Shared password:** in `fms-password.txt` (mode 600) next to that script. It is not in git, not in this
document and not in the chat. The scratchpad is temporary, so copy the password into your password manager.
If the file is lost, the reset flow on the sign-in page cannot help locally, because its code goes to the
fake sender. Run `pnpm db:reset` and then the script, which writes a new password file.

| Role | Email | Grants (Demo Estates) | Landing route | Then |
|---|---|---|---|---|
| Platform Super Admin | `fms_superadmin@grr.la` | `PLATFORM_ADMIN` (no tenant data) | `/app/properties` | Choose **Platform** in the context switcher → `/app/platform` |
| Tenant Admin | `fms_tenantadmin@grr.la` | `TENANT_ADMIN`, tenant-wide | `/app/properties` | Pick *Demo Estates — Green Meadows* |
| Property Manager | `fms_manager@grr.la` | `PROPERTY_MANAGER` on Green Meadows and Meadows Club | `/app/properties` | Pick a property |
| Accountant | `fms_accountant@grr.la` | `ACCOUNTANT` on Green Meadows and Meadows Club | `/app/properties` | Pick a property → **Billing** |
| Front Desk | `fms_frontdesk@grr.la` | `FRONT_DESK` on Green Meadows | `/app/properties` | Pick Green Meadows → **Bookings** |
| Auditor | `fms_auditor@grr.la` | `AUDITOR` on Green Meadows and Meadows Club | `/app/properties` | Pick a property → **Audit** |
| Resident | `fms_resident@grr.la` | `CONSUMER` on Green Meadows; member with an active **tenant-occupant** occupancy of flat **B-110** (not primary) since 2026-11-01 | `/app/properties` | Pick Green Meadows → **My billing**, **Book**, **My bookings** |
| Club Member | `fms_member@grr.la` | `CONSUMER` on Meadows Club; active member **M000001**, no unit | `/app/properties` | Pick Meadows Club → **My billing**, **Book**, **My bookings** |

The original seed accounts on the `.test` domain (`platform.admin@`, `tenant.admin@`, `manager@`,
`accountant@`, `frontdesk@`, `auditor@`, `resident@propsquare.test`) still exist. Their development password
is `DEV_PASSWORD` in `apps/api/scripts/seed-core.ts`.

Property manager, accountant and auditor hold both properties so the club side can be explored. Front desk
holds Green Meadows only, as in the seed. That makes it the easiest account for testing a cross-property
404.

### 2.1 Data you start with

| Data | Green Meadows | Meadows Club |
|---|---|---|
| Structure | 2 towers × 10 floors × 10 flats (A-101 … B-1010), 2 BHK 1050 sqft / 3 BHK 1450 sqft | No units (module `structure` off) |
| Members | 200 primary owners ("Demo Owner …", synthetic) + `resident@propsquare.test` (A-101) + `fms_resident` (B-110) | 150 members (MEM-0001 …) + `fms_member` (M000001) |
| Amenities | 5 (seeded schedules) | 1 (Club Pool, member-only) |
| Billing setup | Collecting entity (synthetic GSTIN and TEST bank), monthly maintenance plan (fixed + per sqft) on every flat type | Collecting entity, "Club membership" plan (₹2,500) on every member |
| Invoices, accounts, bookings | **None yet** | **None yet** |

Billable accounts and invoices first appear after an invoice run is **posted** (section 4.4). Until then
**My billing** shows an empty state for the resident and the member. That is correct behaviour, not a fault.

---

## 3. How the shell works

- **Context switcher** (header, IAM-06 / ORG-08). It lists *Platform* (platform admins only), *Tenant — all
  properties* (tenant-wide roles, or anyone with more than one property), and one entry per property. The
  selected property scopes every screen. Switching issues a new access token (`POST /auth/context`) without
  signing out.
- **Navigation is computed from your grants and the property's modules** (`apps/web/src/app/app/layout.tsx`).
  An entry appears only if the module is on for the active property (ORG-04) **and** you hold a role that uses
  it. Typing a hidden route's URL still loads the page. The server then answers `403` (no permission) or
  `404` (not yours).
- **Signed-out** visits to any `/app/*` route redirect to `/sign-in`. Sign-in and invitation acceptance land on
  `/app/properties`.

| Nav entry | Route | Shown to |
|---|---|---|
| Platform | `/app/platform` | Platform context only |
| Properties | `/app/properties` | Everyone in a tenant context |
| Staff | `/app/staff` | Tenant admin, property manager, accountant, auditor |
| Settings | `/app/settings` | Tenant admin, property manager, accountant |
| Audit | `/app/audit` | Tenant admin, property manager, accountant, auditor |
| Amenities | `/app/amenities` | All staff roles, when `amenities` is on |
| Bookings | `/app/bookings` | All staff roles, when `booking` is on |
| Booking settings | `/app/booking-settings` | Tenant admin, property manager |
| Book | `/app/book` | Consumers, when `amenities` is on |
| My bookings | `/app/my-bookings` | Consumers, when `booking` is on |
| Billing | `/app/billing` | Tenant admin, property manager, accountant, auditor, front desk (read-only), when `billing` is on |
| My billing | `/app/my-billing` | Consumers, when `billing` is on |

---

## 4. Screen map (built in I1–I4)

### 4.1 Access and platform (I1)

| Route | Purpose | Requirement IDs |
|---|---|---|
| `/sign-in` | Email + password, or mobile/email + one-time code | IAM-01, BR-ACC-03 |
| `/invite` | Accept an invitation: code to the invited contact, then name and password | IAM-03 |
| `/app/platform` | Tenant list and provisioning (legal name, plan, first admin) | ADM-05, ORG-01 |
| `/app/properties` | Properties in scope; create a property from a template (Residential community, Clubhouse/gym) | ORG-03, ORG-08 |
| `/app/settings` | Tenant profile, plan limits and usage | ORG-02, ORG-06 |
| `/app/staff` | Invite staff, change roles, deactivate | IAM-03, IAM-04, IAM-05, IAM-09 |
| `/app/audit` | Search and export the audit log | ADM-01, ADM-02 |

### 4.2 Property registry and residency (I2)

The APIs for structure, units, CSV import, parking draw, members, occupancies, join codes and family
invitations are built and covered by E2E-01 and E2E-10. **Their screens were moved to I8 (OQ-39).** Today you
manage them through the API (OpenAPI in `packages/contracts/openapi`). The web app uses units and members only
inside other screens, such as booking on behalf of a member and fee-plan assignment.

### 4.3 Amenities and bookings (I3)

| Route | Purpose | Requirement IDs |
|---|---|---|
| `/app/amenities` | Amenity catalogue; create an amenity | AMN-01 |
| `/app/amenities/{amenityId}` | Edit one amenity: schedule, slots, capacity (exclusive or shared), blackouts, price rules (stored, charged from I6), cancellation policy, eligibility, approval | AMN-01 … AMN-09 |
| `/app/bookings` | Day-by-day agenda with amenity, status and date filters | BKG-05, BKG-06, BKG-09 |
| `/app/bookings/calendar` | Seven-day calendar of one amenity with blackouts | BKG-09 |
| `/app/bookings/new` | Book on behalf of a member (from a unit's occupants, or from members where there are no units) | BKG-06 |
| `/app/bookings/{bookingId}` | Approve, reject, cancel, check in, complete, no-show (only the legal transitions show) | BKG-07, BKG-11 |
| `/app/booking-settings` | Reminder offsets, grace minutes, hold length | BKG-04, BKG-10 |
| `/app/book` | Consumer: amenities I can see and book | AMN-13, BKG-01 |
| `/app/book/{amenityId}` | Consumer: availability by day or week, choose consecutive slots, server quote, accept terms, book | BKG-01 … BKG-03 |
| `/app/my-bookings` | Consumer: my bookings; cancel shows the refund the server calculated | BKG-03, BKG-06 |

### 4.4 Billing (I4)

| Route | Purpose | Write roles (others read) | Requirement IDs |
|---|---|---|---|
| `/app/billing` | Billing hub; sections shown per role | — | — |
| `/app/billing/entities` | Collecting entity (legal name, GSTIN, bank shown masked) | Tenant admin only | RWA-01, OQ-73 |
| `/app/billing/series` | Invoice number series; prefix and next number editable only before first use; open a new financial year | Tenant admin, accountant | ADM-04, BR-MNY-05 |
| `/app/billing/settings` | Billing cycle, due days, late fee, year start, BIL-14 and PRK-09 flags | Tenant admin, accountant | BIL-04, BIL-06, BIL-14, PRK-09 |
| `/app/billing/charge-heads` | Charge heads: name, tax %, HSN/SAC, ledger code, allocation priority | Tenant admin, manager, accountant | BIL-01 |
| `/app/billing/fee-plans` and `/{feePlanId}` | Fee plans with fixed, per-area and per-unit-type lines | Tenant admin, manager, accountant | BIL-02, BIL-04 |
| `/app/billing/assignments` | Assign a plan to a unit, node, unit type, member, or every member without units | Tenant admin, manager, accountant | BIL-03, OQ-64 |
| `/app/billing/runs` and `/{runId}` | Invoice run: preview (posts nothing), items with reason codes, post, resume, discard, progress | Tenant admin, manager, accountant | BIL-05, BR-BIL-01, NFR-02 |
| `/app/billing/invoices` | Staff invoice list; exact number search (staff list only, ADR-0008) | Read: all staff | BIL-07, BIL-09 |
| `/app/billing/invoices/new` | One ad-hoc invoice for a unit or member | Tenant admin, manager, accountant | BIL-08 |
| `/app/billing/invoices/bulk` | One run billing the same lines to many units or members | Tenant admin, manager, accountant | BIL-08 |
| `/app/billing/invoices/{invoiceId}` | Invoice detail, PDF via short-lived signed link, cancel with reason (number kept) | Cancel: tenant admin, accountant | BIL-07, BIL-09, BIL-10 |
| `/app/billing/opening-balances` | CSV of opening dues and advances: dry run, then commit | Tenant admin, manager, accountant | BIL-11, BIL-12 |
| `/app/billing/accounts` and `/{accountId}` | Billable accounts with balance and advance; statement for a range, PDF export | Export: tenant admin, manager, accountant | BIL-13 |
| `/app/my-billing` | Consumer: my accounts with balance and advance | Consumer | BR-ACC-02 |
| `/app/my-billing/invoices` and `/{invoiceId}` | Consumer: my invoices (never drafts), PDF | Consumer | BIL-07, OQ-94 |
| `/app/my-billing/accounts/{accountId}` | Consumer: my statement and PDF export | Consumer | BIL-13 |

PDFs (invoices, statements) are rendered by the worker. Without the worker, the screens say the document is
not ready yet (`INVALID_STATE`).

### 4.5 Coming in I5 slice 8 (`docs/iterations/I5.md`, Web) `[PENDING: I5]`

The I5 APIs are being built slice by slice. Offline payments, receipts and approvals (slice 2) and cheques
and bounces (slice 3) exist **at API level only**. No payment screen exists yet. Slice 8 adds:

- **Staff:** payment settings; gateway credential (a write-only form); record an offline payment with the
  server's allocation preview; approvals queue; cheque register; reversals; payments and receipts lists with
  receipt-number search; receipt detail and PDF; daily collections.
- **Consumer:** pay an invoice through hosted checkout, my payments, my receipts.
- **Seed:** a fake gateway credential per collecting entity, and payment settings at their defaults.
- **Exit:** E2E-03, E2E-04 and E2E-05 in Chromium at 360 and 1280 px, plus the axe and keyboard checks.

Paid bookings and deposits follow in I6, communications screens in I7, and reports, the registry and
residency screens and the support session in I8.

---

## 5. Walkthroughs by role

Each walkthrough assumes you are signed in with the account from section 2, and starts by picking the
context named there.

### 5.1 Platform Super Admin — `fms_superadmin@grr.la`

**Can do now**

1. In the context switcher choose **Platform**. You land on `/app/platform`, and the nav shows **Platform**
   only.
2. Review the tenant list (Demo Estates and anything you create).
3. Provision a tenant: legal name, plan, country, currency, timezone, billing contact and first admin email.
   The first admin's invitation goes to the fake sender. Locally, accept it with a script, as the seed does,
   or use an existing user.

**Guardrails to try**

- The context switcher offers no tenant or property for this account. A platform admin holds only
  `platform.*` permissions (ADR-0012).
- Open `/app/billing` or `/app/properties` directly. With no tenant context, the API refuses the tenant
  reads.
- Reaching tenant data needs the audited, time-boxed support session (ADM-06), which arrives in I8.

### 5.2 Tenant Admin — `fms_tenantadmin@grr.la`

**Can do now** (all properties of Demo Estates)

1. **Properties.** See both properties, or create a property from a template. Plan limits apply
   (`PLAN_LIMIT_REACHED`, 422).
2. **Settings.** Edit the tenant profile; see plan limits and usage.
3. **Staff.** Invite staff for any role and property, change roles, deactivate. Test the invitation on
   `/invite` with a fresh synthetic email; the code goes only to the fake sender.
4. **Amenities / Booking settings / Bookings.** Every staff booking action.
5. **Billing.** Everything, including the parts only this role can do:
   - **Collecting entity** (bank details masked on read).
   - **Number series** and **billing settings**.
   - **Cancel an invoice** (a reason is required; the number is kept).
6. **Monthly cycle (E2E-02):** go to *Billing → Runs* and preview a run for Green Meadows. Read the items
   and reason codes, then **Post**. Invoices get gapless numbers. Open one and its PDF, which needs the
   worker.
7. **Audit.** Search every event of the tenant, and export.

**Guardrails to try**

- Edit a charge head in two tabs and save both. The second save answers `409 VERSION_CONFLICT`.
- Open an invoice id of another tenant (there is none locally; the isolation suite covers it). The answer
  is `404` and a denial row is logged.

### 5.3 Property Manager — `fms_manager@grr.la`

**Can do now** (Green Meadows and Meadows Club)

1. Pick a property, or *Demo Estates — all properties*.
2. **Staff.** Invite and change roles below your own level.
3. **Amenities.** Create and edit amenities: schedules, capacity, blackouts and policies.
4. **Booking settings** and **Bookings**:
   - Book on behalf of a resident: Green Meadows by unit (e.g. B-110), Meadows Club by member.
   - Approve or reject bookings, check in, complete, mark no-show.
5. **Billing.** Write access to charge heads, fee plans, assignments, runs, ad-hoc and bulk invoices,
   opening balances and statements. Read access to the collecting entity, series and settings.
6. **Audit.** Search.

**Guardrails to try**

- *Billing → Entities*: the edit controls are absent. A direct API write answers `403`, because the entity
  is tenant-admin only (OQ-73).
- *Billing → Invoices → an invoice*: no **Cancel**, since cancellation is for the tenant admin and the
  accountant (BIL-10).
- *Billing → Series* and *Settings* are read-only.

### 5.4 Accountant — `fms_accountant@grr.la`

**Can do now** (Green Meadows and Meadows Club)

1. **Billing**, full finance operations:
   - number series (open the next financial year);
   - billing settings;
   - charge heads, fee plans and assignments;
   - preview, post, resume and discard runs;
   - ad-hoc and bulk invoices;
   - opening balances (dry run, then commit);
   - cancel invoices;
   - account statements and their PDF export.
2. **Club cycle:** switch to Meadows Club, then preview and post a run. The membership plan is assigned to
   every member without a unit, so the preview should list one invoice per active member, including
   M000001 for `fms_member`.
3. **Audit**: finance events only.
4. **Bookings**: read only.

**Guardrails to try**

- *Billing → Entities* is read-only (`403` on write).
- *Booking settings* is not in the nav. Opening `/app/booking-settings` directly lets the page load, but
  saving answers `403`.
- **Staff** is read-only.
- Post the same run twice (double click, or two tabs). It posts once (BR-BIL-01, resumable and idempotent).

### 5.5 Front Desk — `fms_frontdesk@grr.la`

**Can do now** (Green Meadows only)

1. **Bookings**:
   - the daily agenda;
   - book on behalf of a resident (pick unit B-110, then `FMS Resident`);
   - check in, complete and no-show as the state allows;
   - cancel.
2. **Amenities**: read only.
3. **Billing**: read-only invoice list and detail, and accounts.

**Guardrails to try**

- No **Staff**, **Settings** or **Audit** in the nav. Visiting `/app/audit` answers `403`.
- *Billing* shows no catalogue, run or setup sections (the read-only invoice view only).
- The context switcher has no Meadows Club. Calling any Meadows Club URL or id answers `404`, not `403`: other
  properties' records look absent (BR-ACC-01), and the attempt is logged.
- Cash above the per-property limit, when payments arrive, goes to `pending_confirmation` for an accountant
  (OQ-105). That is API-level today.

### 5.6 Auditor — `fms_auditor@grr.la`

**Can do now** (Green Meadows and Meadows Club, read-only)

1. **Audit**: search and export every event of the assigned properties (ADM-02).
2. **Billing**:
   - read setup: entity masked, series, settings, charge heads, plans, assignments;
   - read runs, invoices, accounts and statements.
3. **Staff**, **Amenities** and **Bookings**: read only.

**Guardrails to try**

- Every create, edit, post or cancel control is absent. Any direct write answers `403`.
- The collecting entity's bank account is masked for every role. No API returns it in full (RWA-01).

### 5.7 Resident — `fms_resident@grr.la`

**Can do now** (Green Meadows, flat B-110 as tenant-occupant)

1. Pick *Demo Estates — Green Meadows*. The nav shows **Properties**, **Book**, **My bookings** and
   **My billing**.
2. **Book.** Open an amenity, pick a day, choose consecutive slots, read the server quote and accept the
   terms, then book. Exclusive amenities refuse an overlapping slot with `409 BOOKING_SLOT_TAKEN` (BR-BKG-01).
   Free bookings only until I6.
3. **My bookings.** See your bookings and cancel. The refund shown is the server's calculation.
4. **My billing.** Your B-110 account with balance and advance; invoices; statement and PDF export. This is
   empty until a staff member posts a Green Meadows run (section 5.2 step 6 or 5.4).

**Guardrails to try**

- The flat's primary billing contact is "Demo Owner B-110". You still see the B-110 account, because you
  hold an **active occupancy** (BR-ACC-02). End the occupancy through the API and the account disappears from
  `/me`.
- Open another flat's account or invoice id (copy one from a staff session). The answer is `404` and a denial
  row is logged.
- Staff routes such as `/app/billing` or `/app/bookings` answer `403`.
- Documents never show other residents' contact details (OQ-78).

### 5.8 Club Member — `fms_member@grr.la`

**Can do now** (Meadows Club, member M000001, no unit)

1. Pick *Demo Estates — Meadows Club*. The nav matches the resident's.
2. **Book.** The **Club Pool** is member-only. You see it; non-members do not.
3. **My billing.** Your **member account** (not a unit account), membership invoices after a club run is
   posted (section 5.4 step 2), and your statement.

**Guardrails to try**

- No Green Meadows in the context switcher. Green Meadows URLs answer `404`.
- No unit screens; the club property has `structure` off.
- Only `active` members read `/me` documents (OQ-94). If staff suspend M000001 through the API, the documents
  stop.

---

## 6. Guardrail cheat sheet

| What you try | Expected answer | Rule |
|---|---|---|
| A route your role lacks the permission for | `403 FORBIDDEN` (page shows the error state) | BR-ACC-01, permission check in the use case |
| A module that is off for the property | `403 MODULE_DISABLED` | ORG-04 |
| Another property's or tenant's record id | `404 NOT_FOUND`, denial row in audit | BR-ACC-01, NFR-08, RLS |
| A stale edit | `409 VERSION_CONFLICT` | Optimistic concurrency |
| An illegal transition (e.g. complete a cancelled booking) | `409 INVALID_STATE` | CLAUDE.md section 12 |
| An overlapping exclusive booking | `409 BOOKING_SLOT_TAKEN` | BR-BKG-01 |
| Beyond the plan's limits | `422 PLAN_LIMIT_REACHED` | ORG-06 |
| 10 wrong passwords in 15 minutes | `423` for 15 minutes | OQ-26 |
| Too many requests | `429` | NFR-07 |

---

## 7. Resetting

| Goal | Command |
|---|---|
| Re-run the account script (idempotent, reuses the stored password) | `cd apps/api && NODE_ENV=development pnpm exec tsx <script path> "$(cd ../.. && pwd)" <password file>` |
| Start over with only the seed | `pnpm db:reset` (drops the local Postgres volume, migrates and seeds), then run the script again |

Local schema state: the local database was at migration 0008 (I1) until 2026-11-27 and is now at 0063 (the
I5 branch head). If the I5 session edits a migration that has not been merged yet, `pnpm db:migrate` reports a
checksum mismatch. Run `pnpm db:reset` in that case.
