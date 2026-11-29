-- 0060_receivables_allocation_reversal_exact: a payment allocation's reversal row is of the reversed row's kind and its
-- exact negative (BR-MNY-03, BR-MNY-04, OQ-05; architect m5; I5 slice 3 fix pass). Runs as ps_migrator. Touches only the
-- receivables schema. Forward only: 0050 is not edited (its foreign key already ties a reversal to the same payment and
-- invoice; this guard adds the kind and the amount).
-- A reversal names an original row (never another reversal), has the same `provisional` flag and the negated amount, so a
-- provisional hold can never be cancelled by an effective row or the reverse, and a reversal can never over- or under-shoot.

CREATE FUNCTION receivables.payment_allocation_reversal_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  original record;
BEGIN
  IF NEW.reverses_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT provisional, amount_minor, reverses_id INTO original
    FROM receivables.payment_allocation
   WHERE tenant_id = NEW.tenant_id AND property_id = NEW.property_id AND id = NEW.reverses_id;
  IF NOT FOUND OR original.reverses_id IS NOT NULL
    OR original.provisional IS DISTINCT FROM NEW.provisional
    OR original.amount_minor <> -NEW.amount_minor
  THEN
    RAISE EXCEPTION 'receivables.payment_allocation: a reversal is the exact negative of an original row of its kind (BR-MNY-03)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_allocation_reversal_exact BEFORE INSERT ON receivables.payment_allocation
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_allocation_reversal_guard();
