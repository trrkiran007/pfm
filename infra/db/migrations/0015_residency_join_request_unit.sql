-- 0015_residency_join_request_unit: a self-registration may name no unit; staff link one on approval (IAM-04, OQ-23).
-- Runs as ps_migrator. Touches only the `residency` schema. The length check still applies when a code is given.

ALTER TABLE residency.join_request ALTER COLUMN unit_code DROP NOT NULL;
