-- 0089_receivables_settlement_lag_default_5: the default settlement lag of a property becomes 5 days (PAY-11, owner ruling R9,
-- 2026-11-29; I5 slice 9 fix pass 2). Razorpay's T+3 counts working days; 5 calendar days cover a weekend. Runs as ps_migrator.
-- Touches only the receivables schema. Forward only; the range (0 to 30) and the meaning (settlement days, calendar) of 0086
-- are unchanged. A lag counted in working days with a holiday calendar is I8 work.
--
-- Rows still at the old default 3 move to 5 (the setting is unreleased and nobody has set it). The owner lifts FORCE RLS for
-- this transaction only so the update sees every tenant's rows, then restores it (same approach as 0023, 0028, 0047, 0083).
-- The shared settings version is not bumped: the value a reader already holds was a default, not a choice.

ALTER TABLE receivables.property_billing ALTER COLUMN settlement_lag_days SET DEFAULT 5;

ALTER TABLE receivables.property_billing NO FORCE ROW LEVEL SECURITY;

UPDATE receivables.property_billing SET settlement_lag_days = 5 WHERE settlement_lag_days = 3;

ALTER TABLE receivables.property_billing FORCE ROW LEVEL SECURITY;
