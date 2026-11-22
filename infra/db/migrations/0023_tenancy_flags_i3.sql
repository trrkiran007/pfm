-- 0023_tenancy_flags_i3: platform defaults for the P1 flags amn.structure_link (AMN-13) and bkg.attendance
-- (BKG-11, Q-12). Runs as ps_migrator. Touches only the `tenancy` schema (feature_flag rows).

-- Same approach as 0010 and 0012: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000306', NULL, 'amn.structure_link', true),
  ('01936f00-0000-7000-8000-000000000307', NULL, 'bkg.attendance', true);

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
