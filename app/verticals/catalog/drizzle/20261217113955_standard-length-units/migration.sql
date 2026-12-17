-- Catalog's standard length Units. Catalog already treated cm and mm of a length attribute as the
-- same quantity; that knowledge now lives only as recorded Unit conversions: m, cm = 1/100 m and
-- mm = 1/1000 m, provisioned per Tenant, and the cm and mm symbols of each length attribute whose
-- canonical unit is cm or mm bound to them. A Tenant's own Unit of the same code is used when it
-- measures length; one of another dimension is never taken over, so that symbol stays unconverted.
CREATE FUNCTION "catalog"."provision_standard_length_units"(
  p_tenant_id uuid,
  p_attribute_definition_id uuid,
  p_principal_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_standard record;
  v_unit_id uuid;
  v_revision integer;
  v_dimension text;
  v_lifecycle text;
  v_metre_id uuid;
  v_metre_revision integer;
  v_binding_id uuid;
BEGIN
  FOR v_standard IN
    SELECT standard.* FROM (VALUES
      (1, 'm', 'Metre', NULL::text, NULL::text),
      (2, 'cm', 'Centimetre, one hundredth of a metre', '1', '100'),
      (3, 'mm', 'Millimetre, one thousandth of a metre', '1', '1000')
    ) AS standard("ordinal", "code", "meaning", "numerator", "denominator")
    ORDER BY standard."ordinal"
  LOOP
    v_unit_id := NULL;
    v_revision := NULL;
    v_dimension := NULL;
    v_lifecycle := NULL;
    SELECT u."unit_id" INTO v_unit_id
    FROM "catalog"."configuration_units" AS u
    WHERE u."tenant_id" = p_tenant_id AND u."code" = v_standard."code";
    IF v_unit_id IS NULL THEN
      v_unit_id := gen_random_uuid();
      INSERT INTO "catalog"."configuration_units" ("unit_id", "tenant_id", "code")
      VALUES (v_unit_id, p_tenant_id, v_standard."code");
      INSERT INTO "catalog"."configuration_unit_revisions" (
        "tenant_id", "unit_id", "revision", "meaning", "dimension", "lifecycle_state", "effective_from",
        "reason", "evidence_refs", "action_invocation_id", "acting_principal_id",
        "base_unit_id", "base_unit_revision", "base_numerator", "base_denominator"
      )
      VALUES (
        p_tenant_id, v_unit_id, 1, v_standard."meaning", 'length', 'ACTIVE', now(),
        'Catalog standard length unit', ARRAY['catalog:standard-units:length'], gen_random_uuid(), p_principal_id,
        CASE WHEN v_standard."numerator" IS NOT NULL AND v_metre_id IS NOT NULL THEN v_metre_id END,
        CASE WHEN v_standard."numerator" IS NOT NULL AND v_metre_id IS NOT NULL THEN v_metre_revision END,
        CASE WHEN v_metre_id IS NOT NULL THEN v_standard."numerator" END,
        CASE WHEN v_metre_id IS NOT NULL THEN v_standard."denominator" END
      );
      v_revision := 1;
      v_dimension := 'length';
      v_lifecycle := 'ACTIVE';
    ELSE
      SELECT r."revision", r."dimension", r."lifecycle_state" INTO v_revision, v_dimension, v_lifecycle
      FROM "catalog"."configuration_unit_revisions" AS r
      WHERE r."tenant_id" = p_tenant_id AND r."unit_id" = v_unit_id
      ORDER BY r."revision" DESC
      LIMIT 1;
    END IF;
    CONTINUE WHEN v_lifecycle IS DISTINCT FROM 'ACTIVE' OR v_dimension IS DISTINCT FROM 'length';
    IF v_standard."code" = 'm' THEN
      v_metre_id := v_unit_id;
      v_metre_revision := v_revision;
      CONTINUE;
    END IF;
    -- A symbol the Tenant already bound keeps its own decision.
    IF NOT EXISTS (
      SELECT 1 FROM "catalog"."discovery_unit_bindings" AS b
      WHERE b."tenant_id" = p_tenant_id AND b."attribute_definition_id" = p_attribute_definition_id
        AND b."unit_symbol" = v_standard."code"
    ) THEN
      v_binding_id := gen_random_uuid();
      INSERT INTO "catalog"."discovery_unit_bindings" (
        "binding_id", "tenant_id", "attribute_definition_id", "unit_symbol", "current_revision"
      )
      VALUES (v_binding_id, p_tenant_id, p_attribute_definition_id, v_standard."code", 1);
      INSERT INTO "catalog"."discovery_unit_binding_revisions" (
        "tenant_id", "binding_id", "revision", "unit_id", "unit_revision", "state", "reason",
        "action_invocation_id", "acting_principal_id"
      )
      VALUES (
        p_tenant_id, v_binding_id, 1, v_unit_id, v_revision, 'BOUND',
        'Catalog standard length unit of a length attribute', gen_random_uuid(), p_principal_id
      );
    END IF;
  END LOOP;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."provision_standard_length_units"(uuid, uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."provision_standard_length_units"(uuid, uuid, uuid) TO ontos_runtime;
--> statement-breakpoint
CREATE FUNCTION "catalog"."provision_standard_length_units_for_definition"()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
BEGIN
  PERFORM "catalog"."provision_standard_length_units"(
    NEW."tenant_id", NEW."attribute_definition_id", NEW."created_by_principal_id"
  );
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."provision_standard_length_units_for_definition"() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER "catalog_attribute_definition_standard_length_units"
AFTER INSERT OR UPDATE OF "value_kind", "measured_quantity", "canonical_unit" ON "catalog"."attribute_definitions"
FOR EACH ROW
WHEN (NEW."value_kind" = 'MEASUREMENT' AND NEW."measured_quantity" = 'length' AND NEW."canonical_unit" IN ('mm', 'cm'))
EXECUTE FUNCTION "catalog"."provision_standard_length_units_for_definition"();
--> statement-breakpoint
-- Refuse a partial backfill if the migrator cannot see all tenants under forced RLS.
SET LOCAL row_security = off;
--> statement-breakpoint
-- Existing Tenants: every length attribute that converted cm and mm before converts them after.
SELECT "catalog"."provision_standard_length_units"(d."tenant_id", d."attribute_definition_id", d."created_by_principal_id")
FROM "catalog"."attribute_definitions" AS d
WHERE d."value_kind" = 'MEASUREMENT' AND d."measured_quantity" = 'length' AND d."canonical_unit" IN ('mm', 'cm')
ORDER BY d."tenant_id", d."attribute_definition_id";
--> statement-breakpoint
RESET row_security;
