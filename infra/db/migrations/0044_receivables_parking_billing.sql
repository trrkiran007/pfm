-- 0044_receivables_parking_billing: the parking charge terms of a property (PRK-09, OQ-76, I4 slice 9). Runs as ps_migrator.
-- Touches only the receivables schema. Property-scoped: RLS is enabled and forced with a tenant policy and a restrictive
-- property policy (ADR-0004). One row per property holds the charge head and the rate per allotted space per cycle; a row
-- is created by the first change, and until then nothing is configured. The terms are a setting: changed at a version, audited.
-- A parking charge is never deleted (BR-ACC-04); the runtime role cannot delete it.

CREATE TABLE receivables.parking_billing (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  charge_head_id  uuid,
  rate_minor      bigint      CHECK (rate_minor IS NULL OR rate_minor BETWEEN 0 AND 9007199254740991),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id),
  UNIQUE (tenant_id, property_id, id)
);

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.parking_billing ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.parking_billing FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.parking_billing
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.parking_billing AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads, inserts and updates the terms. No delete; the system and read-only roles get nothing.
REVOKE ALL ON receivables.parking_billing FROM ps_app;
GRANT SELECT, INSERT, UPDATE ON receivables.parking_billing TO ps_app;
REVOKE ALL ON receivables.parking_billing FROM ps_system;
REVOKE ALL ON receivables.parking_billing FROM ps_readonly;

-- ---------- Run item reason codes (PRK-09, OQ-76) ----------
-- Two parking exceptions join the documented item codes. 0034 is applied in databases already past it, so its checksum stays
-- as it was; the list is replaced here by name. The list is the domain's RUN_ITEM_CODES (packages/domain/receivables).
ALTER TABLE receivables.invoice_run_item DROP CONSTRAINT invoice_run_item_code_known;
ALTER TABLE receivables.invoice_run_item ADD CONSTRAINT invoice_run_item_code_known CHECK (code IS NULL OR code IN (
  'NO_FEE_PLAN', 'PLAN_CYCLE_MISMATCH', 'NO_APPLICABLE_LINE', 'LINE_NEEDS_UNIT', 'NO_AREA',
  'UNIT_OF_MEASURE_MISMATCH', 'CHARGE_HEAD_MISSING', 'LEDGER_CODE_MISSING', 'ZERO_TOTAL', 'AMOUNT_OUT_OF_RANGE',
  'TAX_REGISTRATION_REQUIRED', 'UNIT_NOT_FOUND', 'UNIT_BLOCKED', 'UNIT_NOT_BILLABLE',
  'ALREADY_INVOICED', 'VACANT_SKIPPED', 'MEMBER_IS_OCCUPANT', 'PARKING_FLAG_OFF', 'PARKING_NOT_CONFIGURED'));
