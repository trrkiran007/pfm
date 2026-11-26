-- 0047_tenancy_flags_i5: platform defaults for the P1 flags pay.convenience_fee (PAY-09), pay.settlement_import (PAY-11)
-- and rct.duplicate_reprint (RCT-07), all Q-12 / OQ-113 (owner ruling 2026-11-25). Runs as ps_migrator. Touches only the
-- `tenancy` schema (feature_flag rows).

-- Same approach as 0023 and 0028: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES
  ('01936f00-0000-7000-8000-000000000310', NULL, 'pay.convenience_fee', true),
  ('01936f00-0000-7000-8000-000000000311', NULL, 'pay.settlement_import', true),
  ('01936f00-0000-7000-8000-000000000312', NULL, 'rct.duplicate_reprint', true);

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
