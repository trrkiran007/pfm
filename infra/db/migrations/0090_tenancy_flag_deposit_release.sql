-- 0090_tenancy_flag_deposit_release: platform default for the P1 flag bkg.deposit_release (BKG-12, Q-12), on (owner ruling
-- OQ-220, 2026-11-29). With the flag off the deposit is released in full automatically after the booking ends (I6 slice 8).
-- Runs as ps_migrator. Touches only the `tenancy` schema (one feature_flag row). Forward only. The I6 plan names this 0093;
-- migrations take the next free number in commit order.

-- Same approach as 0023, 0028 and 0047: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000313', NULL, 'bkg.deposit_release', true);

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
