-- 0086_receivables_settlement_lag: the settlement lag of a property (PAY-11, owner ruling R6, 2026-11-29; I5 slice 9 fix). Runs as
-- ps_migrator. Touches only the receivables schema. Forward only; expand only.
--
-- A capture of day C settles on C + lag (Razorpay's standard T+3), so an import of settlement days [from, to] expects the
-- captures up to (to - lag) and shows the later ones as awaiting. The lag is a payment setting on the property's billing row
-- (it shares the version of the payment and billing settings, OQ-110), 0 to 30 days, 3 by default (CLAUDE.md section 1.12:
-- a stored setting with the default). An import records the lag it was matched with; the 0081 rows (none outside development)
-- read 0, the lag of the 0081 matching. The existing RLS policies and grants of property_billing (0029) cover the new column.

ALTER TABLE receivables.property_billing
  ADD COLUMN settlement_lag_days integer NOT NULL DEFAULT 3 CHECK (settlement_lag_days BETWEEN 0 AND 30);

ALTER TABLE receivables.settlement_import
  ADD COLUMN settlement_lag_days integer NOT NULL DEFAULT 0 CHECK (settlement_lag_days BETWEEN 0 AND 30);
