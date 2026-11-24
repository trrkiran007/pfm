-- 0039_receivables_signed_link: the signed-link lifetime of the property's documents (API-07, CLAUDE.md 1.12; I4 slice 7 fix 2,
-- R1). Runs as ps_migrator. Touches only the receivables schema. It is a stored setting of the property's billing row with
-- its own default (300 seconds) and its own bounds (60 to 900 whole seconds); it is not part of the billing settings' defaults.
ALTER TABLE receivables.property_billing ADD COLUMN signed_link_seconds integer NOT NULL DEFAULT 300
  CHECK (signed_link_seconds BETWEEN 60 AND 900);
