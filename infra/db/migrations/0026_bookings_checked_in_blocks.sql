-- 0026_bookings_checked_in_blocks: OQ-52 (I3 review B1). A checked-in booking keeps blocking its slot, so the rest of a
-- checked-in multi-slot booking cannot be booked again. Forward migration: 0022 is not edited (ADR-0007 addendum).
-- Runs as ps_migrator. Touches only the `bookings` schema. The constraint keeps its name and its other rules.
-- Before this change, checked-in bookings were outside the constraint, so an overlap between a checked-in booking and a
-- later booking could exist in a database that ran I3 code. The ALTER fails in that case and must be resolved by hand.
ALTER TABLE bookings.booking DROP CONSTRAINT booking_exclusive_no_overlap;
ALTER TABLE bookings.booking ADD CONSTRAINT booking_exclusive_no_overlap
  EXCLUDE USING gist (tenant_id WITH =, amenity_id WITH =, blocked_during WITH &&)
  WHERE (exclusive AND status IN ('held', 'pending_approval', 'confirmed', 'checked_in'));
