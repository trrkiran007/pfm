-- 0028_tenancy_flags_i4: platform defaults for the P1 flags bil.pro_rata (BIL-14, Q-12) and prk.billing (PRK-09, Q-12).
-- Runs as ps_migrator. Touches only the `tenancy` schema (feature_flag rows).

-- Same approach as 0023: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000308', NULL, 'bil.pro_rata', true),
  ('01936f00-0000-7000-8000-000000000309', NULL, 'prk.billing', true);

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
