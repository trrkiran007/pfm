-- 0108_bookings_booking_deposit: BKG-12 / OQ-220 / OQ-221 / BR-BKG-09 / BR-MNY-03 / ADR-0014 (I6 slice 8). The one decision about
-- a paid booking's deposit after the event: released in full, partially released (part kept, with a reason) or forfeited
-- (released 0, with a reason), by staff through the route (flag bkg.deposit_release on) or by the system's sweep after the end
-- (flag off). A deposit still held has no row (it is derived from the booking). The row is written once and never changed or
-- deleted, for every role. The account is a receivables id (cross-context UUID, no foreign key, CLAUDE.md section 5). The reason
-- is free text kept for staff only; events and the audit log never carry it (its length only, ADR-0014).
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive. RLS enabled and forced, tenant policy plus the
-- restrictive property policy (ADR-0004).

CREATE TABLE bookings.booking_deposit (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  booking_id        uuid        NOT NULL,
  account_id        uuid        NOT NULL,
  state             text        NOT NULL CHECK (state IN ('released', 'partially_released', 'forfeited')),
  held_minor        bigint      NOT NULL CHECK (held_minor > 0),
  released_minor    bigint      NOT NULL CHECK (released_minor >= 0),
  deducted_minor    bigint      NOT NULL CHECK (deducted_minor >= 0),
  reason            text        CHECK (reason IS NULL OR (char_length(reason) BETWEEN 1 AND 300 AND btrim(reason) <> '')),
  decided_by        text        NOT NULL CHECK (decided_by IN ('staff', 'system')),
  decided_by_user   uuid,
  decided_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz CHECK (deleted_at IS NULL),
  version           integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  -- BR-MNY-01: held = released + deducted, in paise.
  CONSTRAINT booking_deposit_sum CHECK (held_minor = released_minor + deducted_minor),
  -- BKG-12: the state names the split; any deduction has a reason, a release in full has none.
  CONSTRAINT booking_deposit_state_shape CHECK (
    CASE state
      WHEN 'released' THEN deducted_minor = 0
      WHEN 'forfeited' THEN released_minor = 0
      ELSE released_minor > 0 AND deducted_minor > 0
    END),
  CONSTRAINT booking_deposit_reason_iff_deducted CHECK ((deducted_minor > 0) = (reason IS NOT NULL)),
  -- OQ-220: staff decide by name; the system's sweep releases in full and names no user.
  CONSTRAINT booking_deposit_decider CHECK (
    (decided_by = 'staff') = (decided_by_user IS NOT NULL)
    AND (decided_by = 'staff' OR state = 'released'))
);

-- OQ-220: a deposit is decided once (a staff release racing the sweep, or a second request, is refused here).
CREATE UNIQUE INDEX booking_deposit_once ON bookings.booking_deposit (tenant_id, booking_id);

-- BKG-12: the decision names a booking of the same tenant and property that took this deposit.
CREATE FUNCTION bookings.booking_deposit_matches_booking() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM bookings.booking b
     WHERE b.id = NEW.booking_id AND b.tenant_id = NEW.tenant_id AND b.property_id = NEW.property_id
       AND b.deposit_minor = NEW.held_minor)
  THEN
    RAISE EXCEPTION 'bookings.booking_deposit: the decision names a booking of its property that took this deposit (BKG-12)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER booking_deposit_matches_booking BEFORE INSERT ON bookings.booking_deposit
  FOR EACH ROW EXECUTE FUNCTION bookings.booking_deposit_matches_booking();

-- BR-MNY-03: a decision is never changed or deleted, for every role (a trigger, not a grant).
CREATE FUNCTION bookings.booking_deposit_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bookings.booking_deposit: a deposit decision is never changed or deleted (BKG-12, BR-MNY-03)'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER booking_deposit_immutable BEFORE UPDATE OR DELETE ON bookings.booking_deposit
  FOR EACH ROW EXECUTE FUNCTION bookings.booking_deposit_immutable();
CREATE TRIGGER booking_deposit_no_truncate BEFORE TRUNCATE ON bookings.booking_deposit
  FOR EACH STATEMENT EXECUTE FUNCTION bookings.booking_deposit_immutable();

ALTER TABLE bookings.booking_deposit ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings.booking_deposit FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bookings.booking_deposit
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON bookings.booking_deposit AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- The runtime role inserts and reads only; the scheduler role and reporting have no access (the sweep runs as ps_app per tenant).
REVOKE UPDATE, DELETE, TRUNCATE ON bookings.booking_deposit FROM ps_app;
REVOKE ALL ON bookings.booking_deposit FROM ps_system;
REVOKE ALL ON bookings.booking_deposit FROM ps_readonly;

COMMENT ON TABLE bookings.booking_deposit IS
  'I6 slice 8 (BKG-12, OQ-220): one deposit decision per paid booking (staff or the flag-off sweep); append-only';
COMMENT ON COLUMN bookings.booking_deposit.reason IS
  'BKG-12: the deduction reason, shown to staff only; never in events or audit (ADR-0014)';
