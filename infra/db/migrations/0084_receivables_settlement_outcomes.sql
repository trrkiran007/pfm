-- 0084_receivables_settlement_outcomes: two settlement outcomes (PAY-11, owner rulings R6 and R7, 2026-11-29; I5 slice 9 fix).
-- Runs as ps_migrator. Touches only the receivables schema. Forward only; expand only (every 0081 row stays valid).
--
-- R6 `awaiting_settlement`: one of our captures that settles after the import's settlement days (captured within the property's
-- settlement lag before the period's end), not named by the report; like `missing` it has no file line and names our payment,
-- but it is neither flagged nor alerted. R7 `non_payment_entry`: a line that is not a payment and not a settlement or transfer
-- total (a refund, adjustment, dispute or chargeback); a file line naming no payment of ours, flagged and alerted.

ALTER TABLE receivables.settlement_line DROP CONSTRAINT settlement_line_outcome_check;
ALTER TABLE receivables.settlement_line ADD CONSTRAINT settlement_line_outcome_check CHECK (outcome IN (
  'matched', 'amount_mismatch', 'unknown', 'missing', 'duplicate_line', 'ignored', 'awaiting_settlement', 'non_payment_entry'));

-- A missing or awaiting payment has no file line; every other outcome is a line of the file.
ALTER TABLE receivables.settlement_line DROP CONSTRAINT settlement_line_shape;
ALTER TABLE receivables.settlement_line ADD CONSTRAINT settlement_line_shape CHECK (
  (outcome IN ('missing', 'awaiting_settlement')) = (line_no IS NULL));

-- A matched, mismatched, missing or awaiting outcome names our payment; an unknown one or a non-payment entry never does.
ALTER TABLE receivables.settlement_line DROP CONSTRAINT settlement_line_payment;
ALTER TABLE receivables.settlement_line ADD CONSTRAINT settlement_line_payment CHECK (
  (outcome IN ('matched', 'amount_mismatch', 'missing', 'awaiting_settlement')
     AND payment_id IS NOT NULL AND expected_minor IS NOT NULL)
  OR (outcome IN ('unknown', 'non_payment_entry') AND payment_id IS NULL)
  OR outcome IN ('duplicate_line', 'ignored'));
