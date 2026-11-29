-- 0053_receivables_receipt_matches_payment: a receipt is its payment's: the same collecting entity and amount, numbered from a
-- receipt series of that entity (BR-RWA-01, BR-PAY-08, RCT-02, BR-MNY-05; I5 slice 2 fix pass, architect M3 and m4). Runs as
-- ps_migrator. Touches only the receivables schema. Refused for every role (check_violation).

CREATE FUNCTION receivables.receipt_matches_payment() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  pay_entity uuid;
  pay_amount bigint;
  ser_kind   text;
  ser_entity uuid;
BEGIN
  SELECT p.collecting_entity_id, p.amount_minor INTO pay_entity, pay_amount
    FROM receivables.payment p
   WHERE p.tenant_id = NEW.tenant_id AND p.property_id = NEW.property_id AND p.id = NEW.payment_id;
  IF NEW.collecting_entity_id IS DISTINCT FROM pay_entity THEN
    RAISE EXCEPTION 'receivables.receipt: the collecting entity of a receipt is its payment''s (BR-RWA-01)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.amount_minor IS DISTINCT FROM pay_amount THEN
    RAISE EXCEPTION 'receivables.receipt: the amount of a receipt is its payment''s (BR-PAY-08)'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT s.series, s.collecting_entity_id INTO ser_kind, ser_entity
    FROM receivables.number_series s
   WHERE s.tenant_id = NEW.tenant_id AND s.property_id = NEW.property_id AND s.id = NEW.number_series_id;
  IF ser_kind IS DISTINCT FROM 'receipt' OR ser_entity IS DISTINCT FROM NEW.collecting_entity_id THEN
    RAISE EXCEPTION 'receivables.receipt: a receipt is numbered from a receipt series of its collecting entity (RCT-02)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER receipt_matches_payment BEFORE INSERT ON receivables.receipt
  FOR EACH ROW EXECUTE FUNCTION receivables.receipt_matches_payment();
