-- 0078_receivables_receipt_cancelled_on: the property-local posting day of a receipt's cancellation (PAY-10, PAY-05, PAY-07,
-- RCT-06, BR-MNY-06; ADR-0015 addendum E; OQ-173; I5 slice 7 fix pass, reviews D1, D2 and M1). Runs as ps_migrator. Touches only
-- the receivables schema. Forward only: 0051, 0052 and 0077 are not edited.
--
-- A reversal (PAY-07) or a bounce (PAY-05) cancels the receipt in its posting transaction; the day it took effect is the posting
-- gate's day, which is also the business date of its ledger entries. It is stored here, once, in that transaction, so the daily
-- collection summary never recomputes it from the cancellation instant (a later time zone change, or an approval begun just
-- before midnight, would otherwise move it). The 0052 guard already freezes a cancelled receipt whole, this column included.
--
-- Existing rows: ps_migrator has no BYPASSRLS and FORCE ROW LEVEL SECURITY binds it, so a data statement here would see no tenant
-- row; none is attempted. A receipt cancelled without a stored day (before this migration, development databases only, or by
-- any path that does not stamp it) is dated by the summary from its reversal or bounce ledger entry, the same business date,
-- and only for a bounce that left no ledger entry (credit on receipt off) from the cancellation instant in the property zone.
-- The check below therefore only forbids a day on a live receipt; the posting use cases always stamp it on cancellation.

ALTER TABLE receivables.receipt ADD COLUMN cancelled_on date;

-- OQ-173: only a cancelled receipt carries a cancellation day (refused for every role, check_violation).
ALTER TABLE receivables.receipt ADD CONSTRAINT receipt_cancelled_on_only_cancelled
  CHECK (cancelled_on IS NULL OR state = 'cancelled');

-- The summary reads the receipts cancelled on a property-local day.
CREATE INDEX receipt_property_cancelled_on_idx ON receivables.receipt (tenant_id, property_id, cancelled_on)
  WHERE cancelled_on IS NOT NULL;

-- 0076: a column added to receivables.receipt needs its own SELECT grant to ps_app; 0052: the runtime role updates only the
-- columns the receipt machine changes, which now include the cancellation day.
GRANT SELECT (cancelled_on), UPDATE (cancelled_on) ON receivables.receipt TO ps_app;
