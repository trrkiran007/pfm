-- 0083_tenancy_flag_convenience_fee_off: the platform default of pay.convenience_fee (PAY-09) turns off (owner ruling R1,
-- 2026-11-29; OQ-08: PAY-09 stays behind its flag until the fee's tax treatment is confirmed). Runs as ps_migrator. Touches only
-- the `tenancy` schema (one feature_flag row of 0047). Forward only; a tenant override, where one exists, is untouched.
-- pay.settlement_import and rct.duplicate_reprint stay on.

-- Same approach as 0023, 0028 and 0047: the owner lifts FORCE RLS for this transaction only, then restores it.
ALTER TABLE tenancy.feature_flag NO FORCE ROW LEVEL SECURITY;

UPDATE tenancy.feature_flag SET enabled = false
 WHERE tenant_id IS NULL AND key = 'pay.convenience_fee';

ALTER TABLE tenancy.feature_flag FORCE ROW LEVEL SECURITY;
