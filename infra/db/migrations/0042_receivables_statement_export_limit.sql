-- 0042_receivables_statement_export_limit: the per-member limit of a consumer's statement export requests (BIL-13, ADR-0007;
-- I4 slice 7 fix 3, C2). Runs as ps_migrator. Touches only the receivables schema. It is a stored setting of the property's
-- billing row with its own default (20 requests per member per hour) and bounds (1 to 1000); it is not part of the billing
-- settings' defaults. Staff requests are not limited.
ALTER TABLE receivables.property_billing ADD COLUMN statement_exports_per_member_hour integer NOT NULL DEFAULT 20
  CHECK (statement_exports_per_member_hour BETWEEN 1 AND 1000);
