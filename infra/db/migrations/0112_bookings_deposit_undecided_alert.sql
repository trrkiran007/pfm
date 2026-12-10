-- 0112_bookings_deposit_undecided_alert: BKG-12 / OQ-300 (owner ruling R35) / NFR-13 / CLAUDE.md 1.12 (I6 slice 8 fix F2). With the
-- tenant's bkg.deposit_release on, staff decide every deposit; a deposit still undecided longer than N days after its booking's end
-- is alerted once (the system never releases it while the flag is on). N is a stored per-property booking setting with the
-- default 30 (a property without a settings row uses the default), a whole number of days from 1 to 365. The marker records that a
-- deposit was alerted, so a deposit is alerted once and the sweep never storms. Ids and a timestamp only (no personal data).
-- Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive. RLS enabled and forced on the new table, tenant
-- policy plus the restrictive property policy (ADR-0004).

ALTER TABLE bookings.property_setting
  ADD COLUMN deposit_decision_alert_days integer NOT NULL DEFAULT 30
    CONSTRAINT property_setting_deposit_decision_alert_days CHECK (deposit_decision_alert_days BETWEEN 1 AND 365);

COMMENT ON COLUMN bookings.property_setting.deposit_decision_alert_days IS
  'OQ-300 (R35): days after a booking''s end after which an undecided deposit is alerted (bkg.deposit_release on); 1 to 365';

CREATE TABLE bookings.deposit_undecided_alert (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  booking_id        uuid        NOT NULL,
  alerted_at        timestamptz NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz CHECK (deleted_at IS NULL),
  version           integer     NOT NULL DEFAULT 1 CHECK (version = 1)
);

-- OQ-300: a deposit is alerted once.
CREATE UNIQUE INDEX deposit_undecided_alert_once ON bookings.deposit_undecided_alert (tenant_id, booking_id);

-- The marker is never changed or deleted, for every role (a trigger, not a grant).
CREATE FUNCTION bookings.deposit_undecided_alert_immutable() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bookings.deposit_undecided_alert: an alert marker is never changed or deleted (OQ-300)'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER deposit_undecided_alert_immutable BEFORE UPDATE OR DELETE ON bookings.deposit_undecided_alert
  FOR EACH ROW EXECUTE FUNCTION bookings.deposit_undecided_alert_immutable();
CREATE TRIGGER deposit_undecided_alert_no_truncate BEFORE TRUNCATE ON bookings.deposit_undecided_alert
  FOR EACH STATEMENT EXECUTE FUNCTION bookings.deposit_undecided_alert_immutable();

ALTER TABLE bookings.deposit_undecided_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings.deposit_undecided_alert FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bookings.deposit_undecided_alert
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON bookings.deposit_undecided_alert AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- The runtime role (the sweep runs as ps_app per tenant) inserts and reads only; the scheduler role and reporting have no access.
GRANT SELECT, INSERT ON bookings.deposit_undecided_alert TO ps_app;
REVOKE UPDATE, DELETE, TRUNCATE ON bookings.deposit_undecided_alert FROM ps_app;
REVOKE ALL ON bookings.deposit_undecided_alert FROM ps_system;
REVOKE ALL ON bookings.deposit_undecided_alert FROM ps_readonly;

COMMENT ON TABLE bookings.deposit_undecided_alert IS
  'I6 slice 8 fix F2 (OQ-300, R35): a deposit undecided too long after its end was alerted (once); append-only';
