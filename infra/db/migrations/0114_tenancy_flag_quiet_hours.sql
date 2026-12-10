-- 0114_tenancy_flag_quiet_hours: platform default for the P1 flag com.quiet_hours (COM-09, Q-12), off (owner rulings OQ-325
-- and R1 / OQ-340, 2026-12-10). With the flag off nothing is held for quiet hours (I7 slice 8 builds the feature behind it).
-- Runs as ps_migrator. Touches only the `tenancy` schema (one feature_flag row). Forward only. The booking_money and
-- staff_operational notification types of the plan's 0114 row move to slice 2 (R1).

-- Same approach as 0023, 0028, 0047 and 0090: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000314', NULL, 'com.quiet_hours', false);

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
