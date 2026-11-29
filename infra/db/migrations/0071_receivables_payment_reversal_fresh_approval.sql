-- 0071_receivables_payment_reversal_fresh_approval: a payment moves to `reversed` only under a reversal request approved at or
-- after the payment's last change (PAY-07, OQ-07; ADR-0011 addendum D; I5 slice 5 fix pass, architect m1). Runs as ps_migrator.
-- Touches only the receivables schema. Forward only: 0070 is not edited; its function is replaced with the same name and trigger.
--
-- Why this is sound: the approval and the reversal are one transaction, so the approval row's updated_at (now(), the start of
-- that transaction) is at or after the payment's updated_at, which the payment's previous change set in an earlier transaction:
-- the request needs the payment already settled (0070 insert trigger) and the approver names a request that already exists, so
-- the approving transaction starts after that change committed. Nothing else updates a settled payment row. An approved row
-- left from before the payment's last change (never written by the application) no longer admits the move. The bounce rule of
-- 0070 is kept unchanged.

CREATE OR REPLACE FUNCTION receivables.payment_reversal_approved() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'reversed' AND OLD.state IS DISTINCT FROM 'reversed' AND NOT EXISTS (
    SELECT 1 FROM receivables.payment_approval a
     WHERE a.payment_id = NEW.id AND a.tenant_id = NEW.tenant_id AND a.property_id = NEW.property_id
       AND a.kind = 'reversal' AND a.decision = 'approved' AND a.updated_at >= OLD.updated_at) THEN
    RAISE EXCEPTION 'receivables.payment: a payment is reversed only under a reversal request approved since its last change (PAY-07)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'bounced' AND OLD.state IS DISTINCT FROM 'bounced' AND EXISTS (
    SELECT 1 FROM receivables.payment_approval a
     WHERE a.payment_id = NEW.id AND a.tenant_id = NEW.tenant_id AND a.property_id = NEW.property_id
       AND a.kind = 'reversal' AND a.decision IS NULL) THEN
    RAISE EXCEPTION 'receivables.payment: a cheque is not bounced while its reversal waits for a decision (PAY-07)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
