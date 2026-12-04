CREATE INDEX "catalog_search_source_impacts_epoch_idx" ON "catalog"."search_source_impacts" ("tenant_id","epoch","impact_seq");
--> statement-breakpoint
-- Drain prior writers of every source table before the fence becomes the boundary. Tenants start at
-- epoch zero (no epoch row) on the installation incarnation. Nothing is backfilled: future-effective edges are read from the source
-- rows themselves, so the ones that already exist are seen.
LOCK TABLE "catalog"."attribute_definition_revisions",
  "catalog"."attribute_definitions",
  "catalog"."attribute_value_items",
  "catalog"."attribute_value_revisions",
  "catalog"."attribute_value_sets",
  "catalog"."brand_revisions",
  "catalog"."brands",
  "catalog"."catalog_local_override_heads",
  "catalog"."catalog_local_override_revisions",
  "catalog"."commercial_gtin_assignment_revisions",
  "catalog"."commercial_gtin_assignments",
  "catalog"."commercial_sku_assignment_revisions",
  "catalog"."commercial_sku_reservations",
  "catalog"."configuration_unit_revisions",
  "catalog"."controlled_attribute_value_revisions",
  "catalog"."controlled_attribute_values",
  "catalog"."discovery_field_grant_revisions",
  "catalog"."discovery_field_grants",
  "catalog"."discovery_localized_label_revisions",
  "catalog"."discovery_localized_labels",
  "catalog"."discovery_unit_binding_revisions",
  "catalog"."discovery_unit_bindings",
  "catalog"."package_content_revisions",
  "catalog"."package_definitions",
  "catalog"."package_option_role_revisions",
  "catalog"."product_attribute_applicability",
  "catalog"."product_attribute_applicability_revisions",
  "catalog"."product_brand_assignment_revisions",
  "catalog"."product_brand_assignments",
  "catalog"."product_categories",
  "catalog"."product_category_assignments",
  "catalog"."product_category_hierarchy_revisions",
  "catalog"."product_localized_fact_revisions",
  "catalog"."product_localized_facts",
  "catalog"."product_type_assignments",
  "catalog"."product_type_revision_attributes",
  "catalog"."product_type_revisions",
  "catalog"."product_types",
  "catalog"."product_units",
  "catalog"."product_variant_axes",
  "catalog"."product_variant_axis_allowance_events",
  "catalog"."product_variant_axis_allowed_values",
  "catalog"."product_variant_axis_events",
  "catalog"."product_variant_revisions",
  "catalog"."product_variants",
  "catalog"."products",
  "catalog"."variant_localized_fact_revisions",
  "catalog"."variant_localized_facts"
IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- The incarnation of every tenant that has no epoch row yet: data that existed before the fence and
-- tenants that are still empty read it at epoch zero. It is one row, so the restore rotation and
-- the stamp privileges cover it like any tenant row; tenant RLS hides it from the runtime role.
INSERT INTO "catalog"."search_source_epochs" ("tenant_id", "incarnation", "epoch")
VALUES ('00000000-0000-0000-0000-000000000000'::uuid, gen_random_uuid(), 0);
--> statement-breakpoint
ALTER TABLE "catalog"."search_source_epochs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Runtime reads the stamps; only the fence functions write them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE "catalog"."search_source_epochs" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."search_source_epochs" TO ontos_runtime;
--> statement-breakpoint
ALTER TABLE "catalog"."search_source_impacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Runtime reads the stamps; only the fence functions write them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE "catalog"."search_source_impacts" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."search_source_impacts" TO ontos_runtime;
--> statement-breakpoint
REVOKE ALL ON SEQUENCE "catalog"."search_source_impacts_impact_seq_seq" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION "catalog"."enter_search_source_statement"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_caller text;
  v_owned boolean;
  v_statement_id bigint;
BEGIN
  SELECT c.relowner = current_user::regrole AND c.relpersistence = 't' AND c.relkind = 'r'
  INTO v_owned FROM pg_class AS c
  WHERE c.relnamespace = pg_my_temp_schema() AND c.relname = 'search_source_statement_frames';
  IF NOT FOUND THEN
    CREATE TEMP TABLE pg_temp."search_source_statement_frames" (
      "relation_id" oid NOT NULL,
      "trigger_depth" integer NOT NULL,
      "caller_context" text NOT NULL,
      "operation" text NOT NULL,
      "statement_id" bigint NOT NULL,
      PRIMARY KEY ("statement_id", "relation_id", "operation")
    ) ON COMMIT DELETE ROWS;
    REVOKE ALL ON TABLE pg_temp."search_source_statement_frames" FROM PUBLIC, ontos_runtime;
  ELSIF NOT v_owned THEN
    RAISE EXCEPTION 'Catalog discovery statement frame table has an unexpected owner or kind';
  END IF;
  GET DIAGNOSTICS v_caller = PG_CONTEXT;
  v_caller := coalesce(substr(v_caller, nullif(strpos(v_caller, chr(10)), 0) + 1), '');
  -- Join the active command in this scope across relations (writable CTEs) and actions
  -- (upsert or MERGE). Relation and operation distinguish individual trigger events only.
  -- Each AFTER event consumes its own frame even with empty transitions, so the next
  -- command in this scope starts with no reservation.
  SELECT max(frame."statement_id") INTO v_statement_id FROM pg_temp."search_source_statement_frames" AS frame
    WHERE frame."trigger_depth" = pg_trigger_depth() AND frame."caller_context" = v_caller;
  IF v_statement_id IS NULL THEN
    IF TG_RELID = '"catalog"."attribute_value_items"'::regclass AND TG_OP = 'DELETE'
    AND strpos(split_part(v_caller, chr(10), 1), 'DELETE FROM ONLY "catalog"."attribute_value_items" WHERE ') > 0
  THEN
    SELECT max(frame."statement_id") INTO v_statement_id FROM pg_temp."search_source_statement_frames" AS frame
    WHERE frame."relation_id" = '"catalog"."attribute_value_sets"'::regclass AND frame."operation" = 'DELETE'
      AND frame."trigger_depth" = pg_trigger_depth() - 1
      AND frame."caller_context" = coalesce(substr(v_caller, nullif(strpos(v_caller, chr(10)), 0) + 1), '');
  END IF;
  END IF;
  IF v_statement_id IS NULL THEN
    v_statement_id := nextval('"catalog"."search_source_impacts_impact_seq_seq"'::regclass);
  END IF;
  INSERT INTO pg_temp."search_source_statement_frames" ("relation_id", "trigger_depth", "caller_context", "operation", "statement_id")
  VALUES (TG_RELID, pg_trigger_depth(), v_caller, TG_OP, v_statement_id)
  -- PostgreSQL coalesces queued statement events for the same relation and operation within
  -- one query level, including multiple RI deletes. Nested commands have distinct IDs.
  ON CONFLICT ("statement_id", "relation_id", "operation") DO NOTHING;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."enter_search_source_statement"() FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION "catalog"."reject_search_source_truncate"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  RAISE EXCEPTION 'Catalog discovery source tables cannot be truncated' USING ERRCODE = '0A000';
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."reject_search_source_truncate"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."attribute_definition_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."attribute_definitions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."attribute_value_items"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."attribute_value_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."attribute_value_sets"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."brand_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."brands"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."catalog_local_override_heads"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."catalog_local_override_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."commercial_gtin_assignment_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."commercial_gtin_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."commercial_sku_assignment_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."commercial_sku_reservations"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."configuration_unit_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."controlled_attribute_value_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."controlled_attribute_values"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."discovery_field_grant_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."discovery_field_grants"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."discovery_localized_label_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."discovery_localized_labels"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."discovery_unit_binding_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."discovery_unit_bindings"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."package_content_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."package_definitions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."package_option_role_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_attribute_applicability"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_attribute_applicability_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_brand_assignment_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_brand_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_categories"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_category_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_category_hierarchy_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_localized_fact_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_localized_facts"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_type_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_type_revision_attributes"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_type_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_types"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_units"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_variant_axes"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_variant_axis_allowance_events"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_variant_axis_allowed_values"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_variant_axis_events"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_variant_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."product_variants"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."products"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."variant_localized_fact_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON "catalog"."variant_localized_facts"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."reject_search_source_truncate"();
--> statement-breakpoint
-- The only writer of the tenant source epoch and of ledger positions. It runs at commit for every
-- pending impact row; the first event settles all pending rows of the tenant, one epoch per source
-- statement in statement order, and the rest find none. The first epoch of a tenant keeps the
-- installation incarnation its epoch-zero readers saw; without that row the transaction fails.
CREATE FUNCTION "catalog"."advance_search_source_epoch"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement bigint;
  v_epoch bigint;
BEGIN
  FOR v_statement IN
    SELECT DISTINCT pending."statement_id" FROM "catalog"."search_source_impacts" AS pending
    WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL
    ORDER BY pending."statement_id"
  LOOP
    -- An immediate settlement may already have stamped another action of this statement. In that case
    -- the tenant epoch lock is still held by this transaction; reuse the existing epoch.
    SELECT settled."epoch" INTO v_epoch FROM "catalog"."search_source_impacts" AS settled
    WHERE settled."tenant_id" = NEW."tenant_id" AND settled."statement_id" = v_statement
      AND settled."epoch" IS NOT NULL
    LIMIT 1;
    IF NOT FOUND THEN
      INSERT INTO "catalog"."search_source_epochs" AS stamp ("tenant_id", "incarnation", "epoch")
      VALUES (
        NEW."tenant_id",
        (SELECT installation."incarnation" FROM "catalog"."search_source_epochs" AS installation
          WHERE installation."tenant_id" = '00000000-0000-0000-0000-000000000000'::uuid),
        1
      )
      ON CONFLICT ("tenant_id") DO UPDATE SET "epoch" = stamp."epoch" + 1
      RETURNING stamp."epoch" INTO v_epoch;
    END IF;
    UPDATE "catalog"."search_source_impacts" AS pending
    SET "epoch" = v_epoch, "impact_seq" = DEFAULT
    WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL
      AND pending."statement_id" = v_statement;
  END LOOP;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."advance_search_source_epoch"() FROM PUBLIC;
--> statement-breakpoint
-- The source change, its impact rows and the epoch become visible in the same commit, or none does.
-- The tenant row lock is taken at commit and held until settlement. SET CONSTRAINTS IMMEDIATE may
-- acquire it earlier, so this is not a promise of an always-short critical section.
CREATE CONSTRAINT TRIGGER "catalog_search_source_impacts_settle"
AFTER INSERT ON "catalog"."search_source_impacts"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (NEW."epoch" IS NULL)
EXECUTE FUNCTION "catalog"."advance_search_source_epoch"();
--> statement-breakpoint
-- Restore transition. A restored database repeats epochs it has already issued for other facts, so
-- the operator runs this as the owner role after every restore and before Catalog serves again:
-- every restored row gets a new incarnation and no earlier (incarnation, epoch) pair can recur.
-- The installation row is rotated with the tenant rows, so a tenant restored without an epoch row
-- reads, and later keeps, the rotated installation incarnation.
CREATE FUNCTION "catalog"."rotate_search_source_incarnation"()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_rotated bigint;
BEGIN
  UPDATE "catalog"."search_source_epochs" SET "incarnation" = gen_random_uuid();
  GET DIAGNOSTICS v_rotated = ROW_COUNT;
  RETURN v_rotated;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."rotate_search_source_incarnation"() FROM PUBLIC;
--> statement-breakpoint
-- The source basis of the session tenant: its own stamp, or the installation incarnation at epoch
-- zero while it has none. Definer rights are needed for the installation row only; the tenant is
-- taken from the session scope, never from an argument, so no other tenant's stamp can be read.
CREATE FUNCTION "catalog"."search_source_basis"()
RETURNS TABLE ("incarnation" uuid, "epoch" bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT coalesce(own."incarnation", installation."incarnation"), coalesce(own."epoch", 0)
  FROM "catalog"."search_source_epochs" AS installation
  LEFT JOIN "catalog"."search_source_epochs" AS own ON own."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid
  WHERE installation."tenant_id" = '00000000-0000-0000-0000-000000000000'::uuid
    AND nullif(current_setting('ontos.tenant_id', true), '')::uuid IS NOT NULL;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."search_source_basis"() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."search_source_basis"() TO ontos_runtime;
--> statement-breakpoint
-- Nearest future-effective edge of any source row after the given instant: a clock crossing
-- invalidates without any write. Read from the authoritative rows, as the caller under tenant RLS.
CREATE FUNCTION "catalog"."search_source_next_boundary"(p_tenant_id uuid, p_after timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT min(edges."edge")
  FROM (
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."attribute_definition_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."commercial_gtin_assignment_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."commercial_sku_assignment_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."effective_from") AS "edge" FROM "catalog"."configuration_unit_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_from" > p_after
    UNION ALL
    SELECT min(src."effective_to") AS "edge" FROM "catalog"."configuration_unit_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_to" > p_after
    UNION ALL
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."controlled_attribute_value_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."effective_from") AS "edge" FROM "catalog"."discovery_field_grant_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_from" > p_after
    UNION ALL
    SELECT min(src."effective_to") AS "edge" FROM "catalog"."discovery_field_grant_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_to" > p_after
    UNION ALL
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."package_content_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."package_option_role_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."effective_at") AS "edge" FROM "catalog"."product_type_revisions" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."effective_at" > p_after
    UNION ALL
    SELECT min(src."retired_effective_at") AS "edge" FROM "catalog"."products" AS src
    WHERE src."tenant_id" = p_tenant_id AND src."retired_effective_at" > p_after
  ) AS edges;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."search_source_next_boundary"(uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."search_source_next_boundary"(uuid, timestamptz) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_attribute_definition_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_attribute_definition_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."attribute_definition_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definition_revisions_source_insert"
AFTER INSERT ON "catalog"."attribute_definition_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_definition_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definition_revisions_source_update"
AFTER UPDATE ON "catalog"."attribute_definition_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_definition_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definition_revisions_source_delete"
AFTER DELETE ON "catalog"."attribute_definition_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_definition_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_attribute_definitions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_attribute_definitions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."attribute_definitions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definitions_source_insert"
AFTER INSERT ON "catalog"."attribute_definitions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_definitions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definitions_source_update"
AFTER UPDATE ON "catalog"."attribute_definitions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_definitions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definitions_source_delete"
AFTER DELETE ON "catalog"."attribute_definitions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_definitions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_attribute_value_items"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  PERFORM 1 FROM "catalog"."attribute_value_sets" AS head
  WHERE EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
  ORDER BY head."tenant_id", head."attribute_value_set_id"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  PERFORM 1 FROM "catalog"."attribute_value_sets" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
  ORDER BY head."tenant_id", head."attribute_value_set_id"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
  ) AS changed;
  ELSE
  PERFORM 1 FROM "catalog"."attribute_value_sets" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
    OR EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
  ORDER BY head."tenant_id", head."attribute_value_set_id"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_attribute_value_items"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."attribute_value_items"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_items_source_insert"
AFTER INSERT ON "catalog"."attribute_value_items"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_items"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_items_source_update"
AFTER UPDATE ON "catalog"."attribute_value_items"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_items"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_items_source_delete"
AFTER DELETE ON "catalog"."attribute_value_items"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_items"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_attribute_value_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  PERFORM 1 FROM "catalog"."attribute_value_sets" AS head
  WHERE EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
  ORDER BY head."tenant_id", head."attribute_value_set_id"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  PERFORM 1 FROM "catalog"."attribute_value_sets" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
  ORDER BY head."tenant_id", head."attribute_value_set_id"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
  ) AS changed;
  ELSE
  PERFORM 1 FROM "catalog"."attribute_value_sets" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
    OR EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."attribute_value_set_id" = head."attribute_value_set_id")
  ORDER BY head."tenant_id", head."attribute_value_set_id"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", head."product_id" AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."attribute_value_sets" AS head ON head."tenant_id" = src."tenant_id" AND head."attribute_value_set_id" = src."attribute_value_set_id"
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_attribute_value_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."attribute_value_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_revisions_source_insert"
AFTER INSERT ON "catalog"."attribute_value_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_revisions_source_update"
AFTER UPDATE ON "catalog"."attribute_value_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_revisions_source_delete"
AFTER DELETE ON "catalog"."attribute_value_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_attribute_value_sets"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_VALUES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_attribute_value_sets"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."attribute_value_sets"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_sets_source_insert"
AFTER INSERT ON "catalog"."attribute_value_sets"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_sets"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_sets_source_update"
AFTER UPDATE ON "catalog"."attribute_value_sets"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_sets"();
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_value_sets_source_delete"
AFTER DELETE ON "catalog"."attribute_value_sets"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_attribute_value_sets"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_brand_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_brand_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."brand_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_brand_revisions_source_insert"
AFTER INSERT ON "catalog"."brand_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_brand_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_brand_revisions_source_update"
AFTER UPDATE ON "catalog"."brand_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_brand_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_brand_revisions_source_delete"
AFTER DELETE ON "catalog"."brand_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_brand_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_brands"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."brand_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."brand_id", src."name", src."lifecycle_state", src."current_revision"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."brand_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."brand_id", src."name", src."lifecycle_state", src."current_revision"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_brands"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."brands"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_brands_source_insert"
AFTER INSERT ON "catalog"."brands"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_brands"();
--> statement-breakpoint
CREATE TRIGGER "catalog_brands_source_update"
AFTER UPDATE ON "catalog"."brands"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_brands"();
--> statement-breakpoint
CREATE TRIGGER "catalog_brands_source_delete"
AFTER DELETE ON "catalog"."brands"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_brands"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_catalog_local_override_heads"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SOURCE_OVERRIDE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SOURCE_OVERRIDE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SOURCE_OVERRIDE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_catalog_local_override_heads"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."catalog_local_override_heads"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_catalog_local_override_heads_source_insert"
AFTER INSERT ON "catalog"."catalog_local_override_heads"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_catalog_local_override_heads"();
--> statement-breakpoint
CREATE TRIGGER "catalog_catalog_local_override_heads_source_update"
AFTER UPDATE ON "catalog"."catalog_local_override_heads"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_catalog_local_override_heads"();
--> statement-breakpoint
CREATE TRIGGER "catalog_catalog_local_override_heads_source_delete"
AFTER DELETE ON "catalog"."catalog_local_override_heads"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_catalog_local_override_heads"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_catalog_local_override_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SOURCE_OVERRIDE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SOURCE_OVERRIDE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SOURCE_OVERRIDE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END AS "product_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."product_variants" AS variant ON variant."tenant_id" = src."tenant_id" AND variant."variant_id" = src."target_id" AND src."target_kind" = 'VARIANT'
    LEFT JOIN "catalog"."package_definitions" AS package ON package."tenant_id" = src."tenant_id" AND package."package_definition_id" = src."target_id" AND src."target_kind" = 'PACKAGE_DEFINITION'
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_catalog_local_override_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."catalog_local_override_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_catalog_local_override_revisions_source_insert"
AFTER INSERT ON "catalog"."catalog_local_override_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_catalog_local_override_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_catalog_local_override_revisions_source_update"
AFTER UPDATE ON "catalog"."catalog_local_override_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_catalog_local_override_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_catalog_local_override_revisions_source_delete"
AFTER DELETE ON "catalog"."catalog_local_override_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_catalog_local_override_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignment_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  PERFORM 1 FROM "catalog"."commercial_gtin_assignments" AS head
  WHERE EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."gtin" = head."gtin")
  ORDER BY head."tenant_id", head."gtin"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'GTIN',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM new_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_gtin_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."gtin" = src."gtin"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_gtin_assignments" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."gtin" = src."gtin"
    ) AS named ("product_id")
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  PERFORM 1 FROM "catalog"."commercial_gtin_assignments" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."gtin" = head."gtin")
  ORDER BY head."tenant_id", head."gtin"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'GTIN',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM old_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_gtin_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."gtin" = src."gtin"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_gtin_assignments" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."gtin" = src."gtin"
    ) AS named ("product_id")
  ) AS changed;
  ELSE
  PERFORM 1 FROM "catalog"."commercial_gtin_assignments" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."gtin" = head."gtin")
    OR EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."gtin" = head."gtin")
  ORDER BY head."tenant_id", head."gtin"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'GTIN',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM old_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_gtin_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."gtin" = src."gtin"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_gtin_assignments" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."gtin" = src."gtin"
    ) AS named ("product_id")
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM new_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_gtin_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."gtin" = src."gtin"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_gtin_assignments" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."gtin" = src."gtin"
    ) AS named ("product_id")
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_commercial_gtin_assignment_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."commercial_gtin_assignment_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_gtin_assignment_revisions_source_insert"
AFTER INSERT ON "catalog"."commercial_gtin_assignment_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignment_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_gtin_assignment_revisions_source_update"
AFTER UPDATE ON "catalog"."commercial_gtin_assignment_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignment_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_gtin_assignment_revisions_source_delete"
AFTER DELETE ON "catalog"."commercial_gtin_assignment_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignment_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignments"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'GTIN',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'GTIN',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'GTIN',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_commercial_gtin_assignments"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."commercial_gtin_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_gtin_assignments_source_insert"
AFTER INSERT ON "catalog"."commercial_gtin_assignments"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_gtin_assignments_source_update"
AFTER UPDATE ON "catalog"."commercial_gtin_assignments"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_gtin_assignments_source_delete"
AFTER DELETE ON "catalog"."commercial_gtin_assignments"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_gtin_assignments"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_commercial_sku_assignment_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  PERFORM 1 FROM "catalog"."commercial_sku_reservations" AS head
  WHERE EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."normalized_code" = head."normalized_code")
  ORDER BY head."tenant_id", head."normalized_code"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SKU',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM new_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_sku_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."normalized_code" = src."normalized_code"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_sku_reservations" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."normalized_code" = src."normalized_code"
    ) AS named ("product_id")
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  PERFORM 1 FROM "catalog"."commercial_sku_reservations" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."normalized_code" = head."normalized_code")
  ORDER BY head."tenant_id", head."normalized_code"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SKU',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM old_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_sku_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."normalized_code" = src."normalized_code"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_sku_reservations" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."normalized_code" = src."normalized_code"
    ) AS named ("product_id")
  ) AS changed;
  ELSE
  PERFORM 1 FROM "catalog"."commercial_sku_reservations" AS head
  WHERE EXISTS (SELECT 1 FROM old_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."normalized_code" = head."normalized_code")
    OR EXISTS (SELECT 1 FROM new_rows AS src WHERE src."tenant_id" = head."tenant_id" AND src."normalized_code" = head."normalized_code")
  ORDER BY head."tenant_id", head."normalized_code"
  FOR SHARE OF head;
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SKU',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM old_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_sku_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."normalized_code" = src."normalized_code"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_sku_reservations" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."normalized_code" = src."normalized_code"
    ) AS named ("product_id")
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", named."product_id" AS "product_id"
    FROM new_rows AS src
    CROSS JOIN LATERAL (
      SELECT src."product_id"
      UNION
      SELECT history."product_id" FROM "catalog"."commercial_sku_assignment_revisions" AS history
      WHERE history."tenant_id" = src."tenant_id" AND history."normalized_code" = src."normalized_code"
      UNION
      SELECT head."product_id" FROM "catalog"."commercial_sku_reservations" AS head
      WHERE head."tenant_id" = src."tenant_id" AND head."normalized_code" = src."normalized_code"
    ) AS named ("product_id")
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_commercial_sku_assignment_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."commercial_sku_assignment_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_sku_assignment_revisions_source_insert"
AFTER INSERT ON "catalog"."commercial_sku_assignment_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_sku_assignment_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_sku_assignment_revisions_source_update"
AFTER UPDATE ON "catalog"."commercial_sku_assignment_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_sku_assignment_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_sku_assignment_revisions_source_delete"
AFTER DELETE ON "catalog"."commercial_sku_assignment_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_sku_assignment_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_commercial_sku_reservations"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SKU',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SKU',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'SKU',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_commercial_sku_reservations"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."commercial_sku_reservations"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_sku_reservations_source_insert"
AFTER INSERT ON "catalog"."commercial_sku_reservations"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_sku_reservations"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_sku_reservations_source_update"
AFTER UPDATE ON "catalog"."commercial_sku_reservations"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_sku_reservations"();
--> statement-breakpoint
CREATE TRIGGER "catalog_commercial_sku_reservations_source_delete"
AFTER DELETE ON "catalog"."commercial_sku_reservations"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_commercial_sku_reservations"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_configuration_unit_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'MEASUREMENT_UNIT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'MEASUREMENT_UNIT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'MEASUREMENT_UNIT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_configuration_unit_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."configuration_unit_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_configuration_unit_revisions_source_insert"
AFTER INSERT ON "catalog"."configuration_unit_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_configuration_unit_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_configuration_unit_revisions_source_update"
AFTER UPDATE ON "catalog"."configuration_unit_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_configuration_unit_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_configuration_unit_revisions_source_delete"
AFTER DELETE ON "catalog"."configuration_unit_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_configuration_unit_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_controlled_attribute_value_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_controlled_attribute_value_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."controlled_attribute_value_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_controlled_attribute_value_revisions_source_insert"
AFTER INSERT ON "catalog"."controlled_attribute_value_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_controlled_attribute_value_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_controlled_attribute_value_revisions_source_update"
AFTER UPDATE ON "catalog"."controlled_attribute_value_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_controlled_attribute_value_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_controlled_attribute_value_revisions_source_delete"
AFTER DELETE ON "catalog"."controlled_attribute_value_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_controlled_attribute_value_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_controlled_attribute_values"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_controlled_attribute_values"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."controlled_attribute_values"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_controlled_attribute_values_source_insert"
AFTER INSERT ON "catalog"."controlled_attribute_values"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_controlled_attribute_values"();
--> statement-breakpoint
CREATE TRIGGER "catalog_controlled_attribute_values_source_update"
AFTER UPDATE ON "catalog"."controlled_attribute_values"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_controlled_attribute_values"();
--> statement-breakpoint
CREATE TRIGGER "catalog_controlled_attribute_values_source_delete"
AFTER DELETE ON "catalog"."controlled_attribute_values"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_controlled_attribute_values"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_discovery_field_grant_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_discovery_field_grant_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_field_grant_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grant_revisions_source_insert"
AFTER INSERT ON "catalog"."discovery_field_grant_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_field_grant_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grant_revisions_source_update"
AFTER UPDATE ON "catalog"."discovery_field_grant_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_field_grant_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grant_revisions_source_delete"
AFTER DELETE ON "catalog"."discovery_field_grant_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_field_grant_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_discovery_field_grants"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_discovery_field_grants"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_field_grants"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grants_source_insert"
AFTER INSERT ON "catalog"."discovery_field_grants"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_field_grants"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grants_source_update"
AFTER UPDATE ON "catalog"."discovery_field_grants"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_field_grants"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_field_grants_source_delete"
AFTER DELETE ON "catalog"."discovery_field_grants"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_field_grants"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_discovery_localized_labels"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'LOCALIZED_LABEL',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'LOCALIZED_LABEL',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'LOCALIZED_LABEL',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_discovery_localized_labels"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_localized_labels"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_localized_labels_source_insert"
AFTER INSERT ON "catalog"."discovery_localized_labels"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_localized_labels"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_localized_labels_source_update"
AFTER UPDATE ON "catalog"."discovery_localized_labels"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_localized_labels"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_localized_labels_source_delete"
AFTER DELETE ON "catalog"."discovery_localized_labels"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_localized_labels"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_discovery_unit_bindings"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'UNIT_BINDING',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'UNIT_BINDING',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'UNIT_BINDING',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_discovery_unit_bindings"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."discovery_unit_bindings"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_unit_bindings_source_insert"
AFTER INSERT ON "catalog"."discovery_unit_bindings"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_unit_bindings"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_unit_bindings_source_update"
AFTER UPDATE ON "catalog"."discovery_unit_bindings"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_unit_bindings"();
--> statement-breakpoint
CREATE TRIGGER "catalog_discovery_unit_bindings_source_delete"
AFTER DELETE ON "catalog"."discovery_unit_bindings"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_discovery_unit_bindings"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_package_content_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_package_content_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."package_content_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_content_revisions_source_insert"
AFTER INSERT ON "catalog"."package_content_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_content_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_content_revisions_source_update"
AFTER UPDATE ON "catalog"."package_content_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_content_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_content_revisions_source_delete"
AFTER DELETE ON "catalog"."package_content_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_content_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_package_definitions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_package_definitions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."package_definitions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_definitions_source_insert"
AFTER INSERT ON "catalog"."package_definitions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_definitions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_definitions_source_update"
AFTER UPDATE ON "catalog"."package_definitions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_definitions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_definitions_source_delete"
AFTER DELETE ON "catalog"."package_definitions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_definitions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_package_option_role_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_package_option_role_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."package_option_role_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_option_role_revisions_source_insert"
AFTER INSERT ON "catalog"."package_option_role_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_option_role_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_option_role_revisions_source_update"
AFTER UPDATE ON "catalog"."package_option_role_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_option_role_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_package_option_role_revisions_source_delete"
AFTER DELETE ON "catalog"."package_option_role_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_package_option_role_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_attribute_applicability"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_APPLICABILITY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_APPLICABILITY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_APPLICABILITY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_attribute_applicability"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_attribute_applicability"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_attribute_applicability_source_insert"
AFTER INSERT ON "catalog"."product_attribute_applicability"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_attribute_applicability"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_attribute_applicability_source_update"
AFTER UPDATE ON "catalog"."product_attribute_applicability"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_attribute_applicability"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_attribute_applicability_source_delete"
AFTER DELETE ON "catalog"."product_attribute_applicability"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_attribute_applicability"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_attribute_applicability_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_APPLICABILITY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_APPLICABILITY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_APPLICABILITY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_attribute_applicability_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_attribute_applicability_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_attribute_applicability_revisions_source_insert"
AFTER INSERT ON "catalog"."product_attribute_applicability_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_attribute_applicability_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_attribute_applicability_revisions_source_update"
AFTER UPDATE ON "catalog"."product_attribute_applicability_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_attribute_applicability_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_attribute_applicability_revisions_source_delete"
AFTER DELETE ON "catalog"."product_attribute_applicability_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_attribute_applicability_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_brand_assignment_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_brand_assignment_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_brand_assignment_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_brand_assignment_revisions_source_insert"
AFTER INSERT ON "catalog"."product_brand_assignment_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_brand_assignment_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_brand_assignment_revisions_source_update"
AFTER UPDATE ON "catalog"."product_brand_assignment_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_brand_assignment_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_brand_assignment_revisions_source_delete"
AFTER DELETE ON "catalog"."product_brand_assignment_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_brand_assignment_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_brand_assignments"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_brand_assignments"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_brand_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_brand_assignments_source_insert"
AFTER INSERT ON "catalog"."product_brand_assignments"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_brand_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_brand_assignments_source_update"
AFTER UPDATE ON "catalog"."product_brand_assignments"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_brand_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_brand_assignments_source_delete"
AFTER DELETE ON "catalog"."product_brand_assignments"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_brand_assignments"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_categories"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."category_id", same."parent_category_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."category_id", src."parent_category_id", src."name", src."lifecycle_state", src."current_revision"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."category_id", same."parent_category_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."category_id", src."parent_category_id", src."name", src."lifecycle_state", src."current_revision"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_categories"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_categories"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_categories_source_insert"
AFTER INSERT ON "catalog"."product_categories"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_categories"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_categories_source_update"
AFTER UPDATE ON "catalog"."product_categories"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_categories"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_categories_source_delete"
AFTER DELETE ON "catalog"."product_categories"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_categories"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_category_assignments"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_ASSIGNMENT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."product_id", same."category_id") = jsonb_build_array(src."tenant_id", src."product_id", src."category_id"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."product_id", same."category_id") = jsonb_build_array(src."tenant_id", src."product_id", src."category_id"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_category_assignments"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_category_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_category_assignments_source_insert"
AFTER INSERT ON "catalog"."product_category_assignments"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_category_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_category_assignments_source_update"
AFTER UPDATE ON "catalog"."product_category_assignments"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_category_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_category_assignments_source_delete"
AFTER DELETE ON "catalog"."product_category_assignments"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_category_assignments"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_category_hierarchy_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."hierarchy_revision", same."assignment_revision") = jsonb_build_array(src."tenant_id", src."hierarchy_revision", src."assignment_revision"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."hierarchy_revision", same."assignment_revision") = jsonb_build_array(src."tenant_id", src."hierarchy_revision", src."assignment_revision"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_category_hierarchy_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_category_hierarchy_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_category_hierarchy_revisions_source_insert"
AFTER INSERT ON "catalog"."product_category_hierarchy_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_category_hierarchy_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_category_hierarchy_revisions_source_update"
AFTER UPDATE ON "catalog"."product_category_hierarchy_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_category_hierarchy_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_category_hierarchy_revisions_source_delete"
AFTER DELETE ON "catalog"."product_category_hierarchy_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_category_hierarchy_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_localized_fact_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_localized_fact_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_localized_fact_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_localized_fact_revisions_source_insert"
AFTER INSERT ON "catalog"."product_localized_fact_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_localized_fact_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_localized_fact_revisions_source_update"
AFTER UPDATE ON "catalog"."product_localized_fact_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_localized_fact_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_localized_fact_revisions_source_delete"
AFTER DELETE ON "catalog"."product_localized_fact_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_localized_fact_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_localized_facts"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_localized_facts"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_localized_facts"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_localized_facts_source_insert"
AFTER INSERT ON "catalog"."product_localized_facts"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_localized_facts"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_localized_facts_source_update"
AFTER UPDATE ON "catalog"."product_localized_facts"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_localized_facts"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_localized_facts_source_delete"
AFTER DELETE ON "catalog"."product_localized_facts"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_localized_facts"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_type_assignments"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_type_assignments"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_type_assignments"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_assignments_source_insert"
AFTER INSERT ON "catalog"."product_type_assignments"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_assignments_source_update"
AFTER UPDATE ON "catalog"."product_type_assignments"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_assignments"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_assignments_source_delete"
AFTER DELETE ON "catalog"."product_type_assignments"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_assignments"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_type_revision_attributes"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_type_revision_attributes"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_type_revision_attributes"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_revision_attributes_source_insert"
AFTER INSERT ON "catalog"."product_type_revision_attributes"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_revision_attributes"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_revision_attributes_source_update"
AFTER UPDATE ON "catalog"."product_type_revision_attributes"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_revision_attributes"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_revision_attributes_source_delete"
AFTER DELETE ON "catalog"."product_type_revision_attributes"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_revision_attributes"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_type_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_type_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_type_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_revisions_source_insert"
AFTER INSERT ON "catalog"."product_type_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_revisions_source_update"
AFTER UPDATE ON "catalog"."product_type_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_type_revisions_source_delete"
AFTER DELETE ON "catalog"."product_type_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_type_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_types"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT_TYPE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_types"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_types"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_types_source_insert"
AFTER INSERT ON "catalog"."product_types"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_types"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_types_source_update"
AFTER UPDATE ON "catalog"."product_types"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_types"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_types_source_delete"
AFTER DELETE ON "catalog"."product_types"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_types"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_units"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PACKAGE_OPTION_ROLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."unit_id", same."lifecycle_state") = jsonb_build_array(src."tenant_id", src."unit_id", src."lifecycle_state"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."unit_id", same."lifecycle_state") = jsonb_build_array(src."tenant_id", src."unit_id", src."lifecycle_state"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_units"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_units"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_units_source_insert"
AFTER INSERT ON "catalog"."product_units"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_units"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_units_source_update"
AFTER UPDATE ON "catalog"."product_units"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_units"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_units_source_delete"
AFTER DELETE ON "catalog"."product_units"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_units"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_variant_axes"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_variant_axes"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_variant_axes"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axes_source_insert"
AFTER INSERT ON "catalog"."product_variant_axes"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axes"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axes_source_update"
AFTER UPDATE ON "catalog"."product_variant_axes"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axes"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axes_source_delete"
AFTER DELETE ON "catalog"."product_variant_axes"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axes"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowance_events"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXIS_ALLOWANCES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXIS_ALLOWANCES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXIS_ALLOWANCES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_variant_axis_allowance_events"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_variant_axis_allowance_events"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_allowance_events_source_insert"
AFTER INSERT ON "catalog"."product_variant_axis_allowance_events"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowance_events"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_allowance_events_source_update"
AFTER UPDATE ON "catalog"."product_variant_axis_allowance_events"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowance_events"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_allowance_events_source_delete"
AFTER DELETE ON "catalog"."product_variant_axis_allowance_events"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowance_events"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowed_values"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXIS_ALLOWANCES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXIS_ALLOWANCES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXIS_ALLOWANCES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_variant_axis_allowed_values"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_variant_axis_allowed_values"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_allowed_values_source_insert"
AFTER INSERT ON "catalog"."product_variant_axis_allowed_values"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowed_values"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_allowed_values_source_update"
AFTER UPDATE ON "catalog"."product_variant_axis_allowed_values"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowed_values"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_allowed_values_source_delete"
AFTER DELETE ON "catalog"."product_variant_axis_allowed_values"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_allowed_values"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_variant_axis_events"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_AXES',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_variant_axis_events"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_variant_axis_events"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_events_source_insert"
AFTER INSERT ON "catalog"."product_variant_axis_events"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_events"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_events_source_update"
AFTER UPDATE ON "catalog"."product_variant_axis_events"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_events"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_axis_events_source_delete"
AFTER DELETE ON "catalog"."product_variant_axis_events"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_axis_events"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_variant_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_variant_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_variant_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_revisions_source_insert"
AFTER INSERT ON "catalog"."product_variant_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_revisions_source_update"
AFTER UPDATE ON "catalog"."product_variant_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variant_revisions_source_delete"
AFTER DELETE ON "catalog"."product_variant_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variant_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_product_variants"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LIFECYCLE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_product_variants"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."product_variants"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variants_source_insert"
AFTER INSERT ON "catalog"."product_variants"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variants"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variants_source_update"
AFTER UPDATE ON "catalog"."product_variants"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variants"();
--> statement-breakpoint
CREATE TRIGGER "catalog_product_variants_source_delete"
AFTER DELETE ON "catalog"."product_variants"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_product_variants"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_products"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'PRODUCT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."product_id", same."lifecycle_state", same."current_revision", same."name", same."description", same."retired_effective_at") = jsonb_build_array(src."tenant_id", src."product_id", src."lifecycle_state", src."current_revision", src."name", src."description", src."retired_effective_at"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."product_id", same."lifecycle_state", same."current_revision", same."name", same."description", same."retired_effective_at") = jsonb_build_array(src."tenant_id", src."product_id", src."lifecycle_state", src."current_revision", src."name", src."description", src."retired_effective_at"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_products"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."products"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_products_source_insert"
AFTER INSERT ON "catalog"."products"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_products"();
--> statement-breakpoint
CREATE TRIGGER "catalog_products_source_update"
AFTER UPDATE ON "catalog"."products"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_products"();
--> statement-breakpoint
CREATE TRIGGER "catalog_products_source_delete"
AFTER DELETE ON "catalog"."products"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_products"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_variant_localized_fact_revisions"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_variant_localized_fact_revisions"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."variant_localized_fact_revisions"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_variant_localized_fact_revisions_source_insert"
AFTER INSERT ON "catalog"."variant_localized_fact_revisions"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_variant_localized_fact_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_variant_localized_fact_revisions_source_update"
AFTER UPDATE ON "catalog"."variant_localized_fact_revisions"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_variant_localized_fact_revisions"();
--> statement-breakpoint
CREATE TRIGGER "catalog_variant_localized_fact_revisions_source_delete"
AFTER DELETE ON "catalog"."variant_localized_fact_revisions"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_variant_localized_fact_revisions"();
--> statement-breakpoint
CREATE FUNCTION "catalog"."fence_search_source_variant_localized_facts"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM pg_temp."search_source_statement_frames" AS frame
  WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM pg_temp."search_source_statement_frames" AS frame
      WHERE frame."relation_id" = TG_RELID AND frame."operation" = TG_OP
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'VARIANT_LOCALIZED',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."fence_search_source_variant_localized_facts"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON "catalog"."variant_localized_facts"
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."enter_search_source_statement"();
--> statement-breakpoint
CREATE TRIGGER "catalog_variant_localized_facts_source_insert"
AFTER INSERT ON "catalog"."variant_localized_facts"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_variant_localized_facts"();
--> statement-breakpoint
CREATE TRIGGER "catalog_variant_localized_facts_source_update"
AFTER UPDATE ON "catalog"."variant_localized_facts"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_variant_localized_facts"();
--> statement-breakpoint
CREATE TRIGGER "catalog_variant_localized_facts_source_delete"
AFTER DELETE ON "catalog"."variant_localized_facts"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "catalog"."fence_search_source_variant_localized_facts"();
