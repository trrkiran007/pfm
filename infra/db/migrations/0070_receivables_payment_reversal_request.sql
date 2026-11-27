-- 0070_receivables_payment_reversal_request: a payment reversal request is a payment_approval row of kind `reversal` with the
-- requester's reason (PAY-07, OQ-07, RCT-06, BR-PAY-08, BR-MNY-03; ADR-0011 with Addendum A; I5 slice 5). Runs as ps_migrator.
-- Touches only the receivables schema. An accountant or a tenant administrator requests (created_by, request_reason); a property
-- manager or a tenant administrator, never the requester, approves or rejects it (decision, reason, decided_by, decided_at, as
-- 0050 already shapes them). One request waits at a time per payment; a rejected one may be followed by a new one. Only an online
-- or offline `success` or a `cleared` cheque can be the subject of a request, and a payment moves to `reversed` only once a
-- reversal request of it is approved. Forward only: 0050 and 0054 are not edited; the guard function of 0050 is replaced.

ALTER TABLE receivables.payment_approval
  ADD COLUMN request_reason text CHECK (request_reason IS NULL OR char_length(request_reason) BETWEEN 1 AND 500);

-- PAY-07: a reversal request carries its reason and its requester; no other kind of approval carries a request reason. The
-- requester never decides their own request (any role they hold).
ALTER TABLE receivables.payment_approval
  ADD CONSTRAINT payment_approval_reversal_reason CHECK ((kind = 'reversal') = (request_reason IS NOT NULL)),
  ADD CONSTRAINT payment_approval_reversal_requester CHECK (kind <> 'reversal' OR created_by IS NOT NULL),
  ADD CONSTRAINT payment_approval_reversal_not_own
    CHECK (kind <> 'reversal' OR decided_by IS NULL OR decided_by IS DISTINCT FROM created_by);

-- PAY-07: one undecided reversal request per payment (0050 allows several reversal rows over time).
CREATE UNIQUE INDEX payment_approval_one_pending_reversal ON receivables.payment_approval (payment_id)
  WHERE kind = 'reversal' AND decision IS NULL;

-- OQ-07: what an approval is for never changes, its request reason and requester included; a decision is fixed once given.
CREATE OR REPLACE FUNCTION receivables.payment_approval_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
    OR NEW.request_reason IS DISTINCT FROM OLD.request_reason
  THEN
    RAISE EXCEPTION 'receivables.payment_approval: what an approval is for never changes (OQ-07)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.decision IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'receivables.payment_approval: a decided approval is fixed (OQ-07)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- ADR-0011 / OQ-07: a reversal is requested only for an online or offline `success` or a `cleared` cheque (refused for every
-- role, check_violation). The payment row is read under the inserting role's RLS scope.
CREATE FUNCTION receivables.payment_reversal_request_source() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  pay_mode  text;
  pay_state text;
BEGIN
  IF NEW.kind <> 'reversal' THEN
    RETURN NEW;
  END IF;
  SELECT mode, state INTO pay_mode, pay_state FROM receivables.payment
   WHERE id = NEW.payment_id AND tenant_id = NEW.tenant_id AND property_id = NEW.property_id;
  IF pay_state IS NULL
    OR NOT ((pay_mode = 'cheque' AND pay_state = 'cleared') OR (pay_mode <> 'cheque' AND pay_state = 'success')) THEN
    RAISE EXCEPTION 'receivables.payment_approval: only a successful payment or a cleared cheque can be reversed (PAY-07, ADR-0011)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_reversal_request_source BEFORE INSERT ON receivables.payment_approval
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_reversal_request_source();

-- PAY-07 / OQ-07: a payment moves to `reversed` only once a reversal request of it is approved, and a cheque is not bounced while
-- a reversal request of it waits for a decision (refused for every role, check_violation).
CREATE FUNCTION receivables.payment_reversal_approved() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'reversed' AND OLD.state IS DISTINCT FROM 'reversed' AND NOT EXISTS (
    SELECT 1 FROM receivables.payment_approval a
     WHERE a.payment_id = NEW.id AND a.tenant_id = NEW.tenant_id AND a.property_id = NEW.property_id
       AND a.kind = 'reversal' AND a.decision = 'approved') THEN
    RAISE EXCEPTION 'receivables.payment: a payment is reversed only under an approved reversal request (PAY-07)'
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

CREATE TRIGGER payment_reversal_approved BEFORE UPDATE OF state ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_reversal_approved();
