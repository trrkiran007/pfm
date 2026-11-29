-- 0063_receivables_reconciliation_cheque_findings: the nightly check reports a receipt whose state does not match its
-- payment's, and live provisional allocations of a payment that should hold none (R-01, BR-MNY-04, OQ-05, OQ-06; architect
-- m4; I5 slice 3 fix pass). Runs as ps_migrator. Touches only the receivables schema. 0055's kind check is replaced (forward
-- only).

ALTER TABLE receivables.reconciliation_finding DROP CONSTRAINT reconciliation_finding_kind_check;
ALTER TABLE receivables.reconciliation_finding ADD CONSTRAINT reconciliation_finding_kind_check CHECK (kind IN (
  'balance_mismatch', 'advance_mismatch', 'amount_paid_mismatch',
  'series_gap', 'series_duplicate', 'series_next_number',
  'run_count_mismatch', 'run_total_mismatch',
  'payment_allocation_mismatch', 'payment_receipt_mismatch',
  'payment_receipt_state_mismatch', 'payment_provisional_mismatch'));
