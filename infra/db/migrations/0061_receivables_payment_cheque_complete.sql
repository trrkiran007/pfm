-- 0061_receivables_payment_cheque_complete: a cheque row carries its number and date, and once it is past waiting (or
-- rejected) the credit-on-receipt setting it was received under (PAY-04, PAY-05, BR-PAY-05, OQ-05; architect m5; I5 slice 3
-- fix pass). Runs as ps_migrator. Touches only the receivables schema. Forward only: 0056 is not edited.
-- The application already requires all three; the database now refuses a cheque without them (check_violation).

ALTER TABLE receivables.payment ADD CONSTRAINT payment_cheque_complete CHECK (
  mode <> 'cheque'
  OR (cheque_number IS NOT NULL AND cheque_date IS NOT NULL
      AND (state IN ('pending_confirmation', 'rejected') OR credit_on_receipt IS NOT NULL)));
