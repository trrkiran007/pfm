-- 0069_receivables_online_order_validity: the validity window of an online order (OQ-141, PAY-01, CLAUDE.md section 1.12; I5
-- slice 4 fix pass). Runs as ps_migrator. Touches only the receivables schema, and only the property_billing row, as the other
-- payment settings (0045): the stored setting with its default of 24 hours, from 15 minutes to 7 days. The sweep fails an order
-- past this window only when the gateway confirms it unpaid. The existing RLS policies of property_billing cover the column; no
-- grant changes (ps_app updates property_billing as for 0045).

ALTER TABLE receivables.property_billing
  ADD COLUMN online_order_validity_minutes integer NOT NULL DEFAULT 1440
    CHECK (online_order_validity_minutes BETWEEN 15 AND 10080);
