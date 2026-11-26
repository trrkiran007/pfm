-- 0054_receivables_payment_column_grants: the runtime role updates only the columns the payment and approval machines change
-- (I5 slice 2 fix pass, architect m10; BR-MNY-03, OQ-07, ADR-0011). Runs as ps_migrator. Touches only the receivables schema.
-- The substance guards of 0050 still refuse every other change for every role; these grants make ps_app unable to try.

REVOKE UPDATE ON receivables.payment FROM ps_app;
GRANT UPDATE (state, posted_at, version, updated_at, updated_by) ON receivables.payment TO ps_app;

REVOKE UPDATE ON receivables.payment_approval FROM ps_app;
GRANT UPDATE (decision, reason, decided_by, decided_at, version, updated_at, updated_by) ON receivables.payment_approval TO ps_app;
