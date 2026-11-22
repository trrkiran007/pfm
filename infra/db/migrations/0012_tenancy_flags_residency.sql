-- 0012_tenancy_flags_residency: platform default for the P1 flag mem.family_invites (MEM-07, Q-12).
-- Runs as ps_migrator. Touches only the `tenancy` schema (feature_flag row).

-- Same approach as 0010: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000305', NULL, 'mem.family_invites', true);

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
