-- 0043_receivables_unit_invoice_list_limit: how many invoices a unit detail lists (PRP-07, I4 slice 7 fix 3, m5). Runs as
-- ps_migrator. Touches only the receivables schema. It is a stored setting of the property's billing row with its own default
-- (50 invoices per unit, the most recent first) and bounds (1 to 500); the detail says whether more invoices exist.
ALTER TABLE receivables.property_billing ADD COLUMN unit_invoice_list_limit integer NOT NULL DEFAULT 50
  CHECK (unit_invoice_list_limit BETWEEN 1 AND 500);
