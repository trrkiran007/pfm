-- 0027_bookings_blocked_range_check: m8 (I3 review). blocked_during is the range the exclusion constraint compares, so
-- it must be a non-empty, finite, half-open [start, end) range. Migration 0022 checked only the start and end columns.
-- Runs as ps_migrator. Touches only the `bookings` schema. Existing rows are written as tstzrange(start, blocked_end,
-- '[)') by the application, so they satisfy the check.
ALTER TABLE bookings.booking ADD CONSTRAINT booking_blocked_range_shape
  CHECK (NOT isempty(blocked_during)
         AND lower_inc(blocked_during) AND NOT upper_inc(blocked_during)
         AND NOT lower_inf(blocked_during) AND NOT upper_inf(blocked_during));
