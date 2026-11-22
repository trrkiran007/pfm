-- 0016_property_registry_tandem_pair: explicit tandem pairs (M1, PRK-02, BR-PRK-04). Expand only: the `tandem`
-- boolean of 0009 stays and keeps its meaning. Runs as ps_migrator. Touches only the `property_registry` schema.

ALTER TABLE property_registry.parking_space
  ADD COLUMN tandem_pair_key text CHECK (tandem_pair_key IS NULL OR char_length(tandem_pair_key) BETWEEN 1 AND 40),
  ADD CONSTRAINT parking_space_pair_key_needs_tandem CHECK (tandem_pair_key IS NULL OR tandem);

-- At most two spaces share a pair key within a property. The advisory lock serialises concurrent writers of one key,
-- so two inserts cannot both see one partner and leave three spaces behind.
CREATE FUNCTION property_registry.guard_tandem_pair() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.tandem_pair_key IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.property_id::text || ':' || NEW.tandem_pair_key, 0));
  IF (SELECT count(*) FROM property_registry.parking_space s
       WHERE s.property_id = NEW.property_id
         AND s.tandem_pair_key = NEW.tandem_pair_key
         AND s.unit_id <> NEW.unit_id) >= 2 THEN
    RAISE EXCEPTION 'at most two spaces share a tandem pair key (M1)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER parking_space_tandem_pair
  BEFORE INSERT OR UPDATE OF tandem_pair_key, property_id ON property_registry.parking_space
  FOR EACH ROW EXECUTE FUNCTION property_registry.guard_tandem_pair();
