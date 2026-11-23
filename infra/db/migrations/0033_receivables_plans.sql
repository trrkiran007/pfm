-- 0033_receivables_plans: charge heads (BIL-01), fee plans with lines (BIL-02), fee plan assignments (BIL-03), and the
-- cycle and assignment rulings of OQ-63, OQ-64 and OQ-65 (I4 slice 4).
-- Runs as ps_migrator. Touches only the receivables schema. Every table is property-scoped: RLS is enabled and forced,
-- with a tenant policy and a restrictive property policy (ADR-0004). Money is bigint paise (BR-MNY-01); no float column.
-- Charge heads and plans are never hard-deleted by the runtime role (a posted invoice snapshots them, BR-BIL-03); a
-- replaced plan line is soft-deleted, and an assignment is soft-deleted (BIL-03). No table gets a DELETE grant.

-- ---------- Charge head (BIL-01) ----------
-- Name, tax rate in basis points (0 is allowed; OQ-70), HSN/SAC (2 to 8 digits: the invoice line rule, M1), ledger code and allocation priority (1 to 1000, unique per property among live heads,
-- so the Slice 5 allocation order is total). The application copies the template's defaults at the first billing setup.
CREATE TABLE receivables.charge_head (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  name                text        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  tax_rate_bp         integer     NOT NULL CHECK (tax_rate_bp BETWEEN 0 AND 10000),
  hsn_sac             text        CHECK (hsn_sac ~ '^[0-9]{2,8}$'),
  ledger_code         text        CHECK (ledger_code ~ '^[A-Za-z0-9_.-]{1,32}$'),
  allocation_priority integer     NOT NULL CHECK (allocation_priority BETWEEN 1 AND 1000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id, id)
);
CREATE UNIQUE INDEX charge_head_live_name ON receivables.charge_head (tenant_id, property_id, lower(name))
  WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX charge_head_live_priority ON receivables.charge_head (tenant_id, property_id, allocation_priority)
  WHERE deleted_at IS NULL;

-- ---------- Fee plan (BIL-02) ----------
-- A plan is billed on a cycle. OQ-63: the property cycle is authoritative; a plan on another cycle may be stored and is
-- reported as a mismatch by the application (never a constraint here).
CREATE TABLE receivables.fee_plan (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  name                text        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  cycle               text        NOT NULL CHECK (cycle IN ('monthly', 'quarterly', 'half_yearly', 'yearly')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id, id)
);
CREATE UNIQUE INDEX fee_plan_live_name ON receivables.fee_plan (tenant_id, property_id, lower(name))
  WHERE deleted_at IS NULL;

-- One line of a plan. Its kind decides which fields it carries; nothing else is set:
--   fixed           amount_minor (paise)
--   per_area        rate_per_unit_minor (paise per area unit) and rate_uom (sqft or sqm); area is integer hundredths
--   per_unit_type   amount_minor for the unit type unit_type_id (a cross-context id, no foreign key)
-- A line names a charge head of its own property (composite key). A replaced line is soft-deleted, never removed.
CREATE TABLE receivables.fee_plan_line (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  fee_plan_id         uuid        NOT NULL,
  sort_order          integer     NOT NULL CHECK (sort_order >= 1),
  charge_head_id      uuid        NOT NULL,
  kind                text        NOT NULL CHECK (kind IN ('fixed', 'per_area', 'per_unit_type')),
  amount_minor        bigint      CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  rate_per_unit_minor bigint      CHECK (rate_per_unit_minor BETWEEN 1 AND 9007199254740991),
  rate_uom            text        CHECK (rate_uom IN ('sqft', 'sqm')),
  unit_type_id        uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT fee_plan_line_shape CHECK (
       (kind = 'fixed' AND amount_minor IS NOT NULL AND rate_per_unit_minor IS NULL AND rate_uom IS NULL AND unit_type_id IS NULL)
    OR (kind = 'per_area' AND rate_per_unit_minor IS NOT NULL AND rate_uom IS NOT NULL AND amount_minor IS NULL AND unit_type_id IS NULL)
    OR (kind = 'per_unit_type' AND amount_minor IS NOT NULL AND unit_type_id IS NOT NULL AND rate_per_unit_minor IS NULL AND rate_uom IS NULL)
  ),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT fee_plan_line_plan FOREIGN KEY (tenant_id, property_id, fee_plan_id)
    REFERENCES receivables.fee_plan (tenant_id, property_id, id),
  CONSTRAINT fee_plan_line_head FOREIGN KEY (tenant_id, property_id, charge_head_id)
    REFERENCES receivables.charge_head (tenant_id, property_id, id)
);
CREATE UNIQUE INDEX fee_plan_line_order ON receivables.fee_plan_line (fee_plan_id, sort_order)
  WHERE deleted_at IS NULL;
-- M2: one live line per charge head and kind: a fixed line once per head; a per-area line once per unit of measure; a
-- per-unit-type line once per unit type. The application refuses a duplicate in the body (400); these are the backstop.
CREATE UNIQUE INDEX fee_plan_line_one_fixed ON receivables.fee_plan_line (fee_plan_id, charge_head_id)
  WHERE kind = 'fixed' AND deleted_at IS NULL;
CREATE UNIQUE INDEX fee_plan_line_one_area ON receivables.fee_plan_line (fee_plan_id, charge_head_id, rate_uom)
  WHERE kind = 'per_area' AND deleted_at IS NULL;
CREATE UNIQUE INDEX fee_plan_line_one_unit_type ON receivables.fee_plan_line (fee_plan_id, charge_head_id, unit_type_id)
  WHERE kind = 'per_unit_type' AND deleted_at IS NULL;
-- m10: the lookup of a head's lines (the head is referenced by every line of every plan).
CREATE INDEX fee_plan_line_by_head ON receivables.fee_plan_line (charge_head_id);

-- ---------- Fee plan assignment (BIL-03, OQ-64, OQ-65) ----------
-- The only authority for which plan applies (OQ-65). One live assignment per target (BIL-03). The property default for
-- members (OQ-64) targets the property itself, so its target id is the property id. A soft-deleted assignment frees its
-- target. A unit type target is a cross-context id, so it carries no foreign key.
CREATE TABLE receivables.fee_plan_assignment (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  fee_plan_id         uuid        NOT NULL,
  target_type         text        NOT NULL
                                  CHECK (target_type IN ('unit', 'structure_node', 'unit_type', 'member', 'property_members')),
  target_id           uuid        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT fee_plan_assignment_default_is_property
    CHECK (target_type <> 'property_members' OR target_id = property_id),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT fee_plan_assignment_plan FOREIGN KEY (tenant_id, property_id, fee_plan_id)
    REFERENCES receivables.fee_plan (tenant_id, property_id, id)
);
CREATE UNIQUE INDEX fee_plan_assignment_one_live_target
  ON receivables.fee_plan_assignment (tenant_id, property_id, target_type, target_id)
  WHERE deleted_at IS NULL;
-- m10: the assignments of one plan within a property (the plan's dangling-assignment check and the plan filter).
CREATE INDEX fee_plan_assignment_by_plan ON receivables.fee_plan_assignment (tenant_id, property_id, fee_plan_id);

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.charge_head ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.charge_head FORCE ROW LEVEL SECURITY;
ALTER TABLE receivables.fee_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.fee_plan FORCE ROW LEVEL SECURITY;
ALTER TABLE receivables.fee_plan_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.fee_plan_line FORCE ROW LEVEL SECURITY;
ALTER TABLE receivables.fee_plan_assignment ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.fee_plan_assignment FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.charge_head
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON receivables.fee_plan
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON receivables.fee_plan_line
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY tenant_isolation ON receivables.fee_plan_assignment
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());

CREATE POLICY property_scope ON receivables.charge_head AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
CREATE POLICY property_scope ON receivables.fee_plan AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
CREATE POLICY property_scope ON receivables.fee_plan_line AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());
CREATE POLICY property_scope ON receivables.fee_plan_assignment AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- Records with history are never deleted by the runtime role (BR-ACC-04, BIL-03 soft delete). The default privileges of
-- migration 0001 grant DELETE to ps_app and ps_system and SELECT to ps_readonly, so each table is revoked explicitly.
REVOKE DELETE ON receivables.charge_head, receivables.fee_plan, receivables.fee_plan_line,
  receivables.fee_plan_assignment FROM ps_app;
REVOKE ALL ON receivables.charge_head, receivables.fee_plan, receivables.fee_plan_line,
  receivables.fee_plan_assignment FROM ps_system;
REVOKE ALL ON receivables.charge_head, receivables.fee_plan, receivables.fee_plan_line,
  receivables.fee_plan_assignment FROM ps_readonly;
