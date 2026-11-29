-- 0055_receivables_reconciliation_payment_findings: the nightly check reports payments too (R-01, BR-MNY-04, BR-PAY-08; I5
-- slice 2 fix pass, architect m4): a posted payment whose effective allocations and overpayment lot do not add up to its amount,
-- and a payment whose receipt count is not one when posted and none otherwise. Runs as ps_migrator. Touches only the
-- receivables schema. 0035's inline checks are replaced (forward only).

ALTER TABLE receivables.reconciliation_finding DROP CONSTRAINT reconciliation_finding_kind_check;
ALTER TABLE receivables.reconciliation_finding ADD CONSTRAINT reconciliation_finding_kind_check CHECK (kind IN (
  'balance_mismatch', 'advance_mismatch', 'amount_paid_mismatch',
  'series_gap', 'series_duplicate', 'series_next_number',
  'run_count_mismatch', 'run_total_mismatch',
  'payment_allocation_mismatch', 'payment_receipt_mismatch'));

ALTER TABLE receivables.reconciliation_finding DROP CONSTRAINT reconciliation_finding_subject_kind_check;
ALTER TABLE receivables.reconciliation_finding ADD CONSTRAINT reconciliation_finding_subject_kind_check
  CHECK (subject_kind IN ('billable_account', 'invoice', 'number_series', 'invoice_run', 'payment'));
