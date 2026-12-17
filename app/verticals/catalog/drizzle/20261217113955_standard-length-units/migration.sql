-- Catalog's standard length Units. Catalog used to treat cm and mm of a length attribute as the
-- same quantity by symbol (cm = 10 mm). That fact now lives only as recorded Unit conversions:
-- Catalog-owned m, cm = 1/100 m and mm = 1/1000 m under reserved codes no Tenant code can take, and
-- for every length attribute whose canonical unit is cm or mm, its cm and mm symbols resolve to a
-- Unit on that chain:
-- * an unbound symbol is bound to the standard Unit;
-- * a symbol bound to the Tenant's own Current, base-less length Unit keeps that Unit, which gets a
--   revision carrying the same fact as its base (1/100 or 1/1000 of the standard metre);
-- * a symbol bound to a Unit with no usable Current length revision, or to one whose next revision
--   is already scheduled, moves to the standard Unit;
-- * a Unit that already has a base, or that both symbols are bound to, is the merchant's decision
--   and stays as it is.
-- A binding keeps its BOUND or RETIRED state: whether Search publishes a symbol never decides
-- whether Catalog converts it.

-- The revision in force at p_at: the latest that started, not ended, with nothing later started.
CREATE FUNCTION "catalog"."configuration_unit_revision_in_force"(p_tenant_id uuid, p_unit_id uuid, p_at timestamptz)
RETURNS "catalog"."configuration_unit_revisions"
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT r.* FROM "catalog"."configuration_unit_revisions" AS r
  WHERE r."tenant_id" = p_tenant_id AND r."unit_id" = p_unit_id AND r."effective_from" <= p_at
    AND (r."effective_to" IS NULL OR p_at < r."effective_to")
    AND NOT EXISTS (
      SELECT 1 FROM "catalog"."configuration_unit_revisions" AS later
      WHERE later."tenant_id" = r."tenant_id" AND later."unit_id" = r."unit_id"
        AND later."revision" > r."revision" AND later."effective_from" <= p_at
    )
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."configuration_unit_revision_in_force"(uuid, uuid, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."configuration_unit_revision_in_force"(uuid, uuid, timestamptz) TO ontos_runtime;
--> statement-breakpoint
-- Ensure one Catalog standard Unit; answers its usable revision in force, or NULLs.
CREATE FUNCTION "catalog"."ensure_standard_length_unit"(
  p_tenant_id uuid,
  p_code text,
  p_meaning text,
  p_base_unit_id uuid,
  p_base_revision integer,
  p_numerator text,
  p_denominator text,
  p_principal_id uuid,
  OUT unit_id uuid,
  OUT revision integer
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_current "catalog"."configuration_unit_revisions";
BEGIN
  SELECT u."unit_id" INTO unit_id FROM "catalog"."configuration_units" AS u
  WHERE u."tenant_id" = p_tenant_id AND u."code" = p_code;
  IF unit_id IS NULL THEN
    unit_id := gen_random_uuid();
    INSERT INTO "catalog"."configuration_units" ("unit_id", "tenant_id", "code") VALUES (unit_id, p_tenant_id, p_code);
    INSERT INTO "catalog"."configuration_unit_revisions" (
      "tenant_id", "unit_id", "revision", "meaning", "dimension", "lifecycle_state", "effective_from",
      "reason", "evidence_refs", "action_invocation_id", "acting_principal_id",
      "base_unit_id", "base_unit_revision", "base_numerator", "base_denominator"
    )
    VALUES (
      p_tenant_id, unit_id, 1, p_meaning, 'length', 'ACTIVE', now(),
      'Catalog standard length unit', ARRAY['catalog:standard-units:length'], gen_random_uuid(), p_principal_id,
      p_base_unit_id, CASE WHEN p_base_unit_id IS NOT NULL THEN p_base_revision END,
      CASE WHEN p_base_unit_id IS NOT NULL THEN p_numerator END,
      CASE WHEN p_base_unit_id IS NOT NULL THEN p_denominator END
    );
    revision := 1;
    RETURN;
  END IF;
  -- A merchant may revise or retire a standard Unit; only its usable revision in force counts.
  v_current := "catalog"."configuration_unit_revision_in_force"(p_tenant_id, unit_id, now());
  IF v_current."lifecycle_state" IS DISTINCT FROM 'ACTIVE' OR v_current."dimension" IS DISTINCT FROM 'length' THEN
    unit_id := NULL;
    revision := NULL;
  ELSE
    revision := v_current."revision";
  END IF;
END;
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "catalog"."ensure_standard_length_unit"(uuid, text, text, uuid, integer, text, text, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION "catalog"."ensure_standard_length_unit"(uuid, text, text, uuid, integer, text, text, uuid) TO ontos_runtime;
--> statement-breakpoint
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
  v_metre record;
  v_centimetre record;
  v_millimetre record;
  v_symbol record;
  v_binding record;
  v_current "catalog"."configuration_unit_revisions";
  v_latest integer;
  v_target_id uuid;
  v_target_revision integer;
  v_shared boolean;
BEGIN
  -- One provisioning at a time per Tenant: two definitions created together share the standard Units.
  PERFORM pg_advisory_xact_lock(hashtextextended('catalog.standard-length-units:' || p_tenant_id::text, 0));
  SELECT * INTO v_metre FROM "catalog"."ensure_standard_length_unit"(
    p_tenant_id, 'catalog:standard:length:m', 'Metre', NULL::uuid, NULL::integer, NULL::text, NULL::text, p_principal_id
  );
  SELECT * INTO v_centimetre FROM "catalog"."ensure_standard_length_unit"(
    p_tenant_id, 'catalog:standard:length:cm', 'Centimetre, one hundredth of a metre',
    v_metre.unit_id, v_metre.revision, '1', '100', p_principal_id
  );
  SELECT * INTO v_millimetre FROM "catalog"."ensure_standard_length_unit"(
    p_tenant_id, 'catalog:standard:length:mm', 'Millimetre, one thousandth of a metre',
    v_metre.unit_id, v_metre.revision, '1', '1000', p_principal_id
  );
  FOR v_symbol IN
    SELECT * FROM (VALUES
      ('cm', v_centimetre.unit_id, v_centimetre.revision, '100'),
      ('mm', v_millimetre.unit_id, v_millimetre.revision, '1000')
    ) AS symbol("symbol", "standard_id", "standard_revision", "per_metre")
  LOOP
    SELECT b."binding_id", b."current_revision", r."unit_id", r."unit_revision", r."state" INTO v_binding
    FROM "catalog"."discovery_unit_bindings" AS b
    JOIN "catalog"."discovery_unit_binding_revisions" AS r
      ON r."tenant_id" = b."tenant_id" AND r."binding_id" = b."binding_id" AND r."revision" = b."current_revision"
    WHERE b."tenant_id" = p_tenant_id AND b."attribute_definition_id" = p_attribute_definition_id
      AND b."unit_symbol" = v_symbol."symbol";
    v_target_id := v_symbol."standard_id";
    v_target_revision := v_symbol."standard_revision";
    IF v_binding."binding_id" IS NOT NULL AND v_binding."unit_id" IS DISTINCT FROM v_symbol."standard_id" THEN
      v_current := "catalog"."configuration_unit_revision_in_force"(p_tenant_id, v_binding."unit_id", now());
      SELECT max(r."revision") INTO v_latest FROM "catalog"."configuration_unit_revisions" AS r
      WHERE r."tenant_id" = p_tenant_id AND r."unit_id" = v_binding."unit_id";
      SELECT EXISTS (
        SELECT 1 FROM "catalog"."discovery_unit_bindings" AS other
        JOIN "catalog"."discovery_unit_binding_revisions" AS o
          ON o."tenant_id" = other."tenant_id" AND o."binding_id" = other."binding_id"
          AND o."revision" = other."current_revision"
        WHERE other."tenant_id" = p_tenant_id AND other."attribute_definition_id" = p_attribute_definition_id
          AND other."unit_symbol" <> v_symbol."symbol" AND o."unit_id" = v_binding."unit_id"
      ) INTO v_shared;
      IF v_current."lifecycle_state" = 'ACTIVE' AND v_current."dimension" = 'length'
        AND (v_current."base_unit_id" IS NOT NULL OR v_shared) THEN
        -- The Unit already says what it is (or means both symbols): nothing is recorded over it. A
        -- binding pinned to an earlier revision only follows the Unit to its revision in force.
        CONTINUE WHEN v_current."base_unit_id" IS NULL OR v_binding."unit_revision" = v_current."revision";
        v_target_id := v_binding."unit_id";
        v_target_revision := v_current."revision";
      ELSIF v_current."lifecycle_state" = 'ACTIVE' AND v_current."dimension" = 'length'
        AND v_current."revision" = v_latest AND v_current."effective_to" IS NULL AND v_metre.unit_id IS NOT NULL THEN
        -- The Tenant's own base-less Unit keeps its identity and records the fact Catalog applied.
        INSERT INTO "catalog"."configuration_unit_revisions" (
          "tenant_id", "unit_id", "revision", "meaning", "dimension", "lifecycle_state", "effective_from",
          "reason", "evidence_refs", "action_invocation_id", "acting_principal_id",
          "base_unit_id", "base_unit_revision", "base_numerator", "base_denominator"
        )
        VALUES (
          p_tenant_id, v_binding."unit_id", v_latest + 1, v_current."meaning", v_current."dimension", 'ACTIVE',
          greatest(now(), v_current."effective_from" + interval '1 microsecond'),
          'Catalog length conversion carried from the former cm and mm rule', ARRAY['catalog:standard-units:length'],
          gen_random_uuid(), p_principal_id, v_metre.unit_id, v_metre.revision, '1', v_symbol."per_metre"
        );
        v_target_id := v_binding."unit_id";
        v_target_revision := v_latest + 1;
      END IF;
    ELSIF v_binding."binding_id" IS NOT NULL THEN
      -- Already bound to the standard Unit.
      CONTINUE;
    END IF;
    CONTINUE WHEN v_target_id IS NULL;
    IF v_binding."binding_id" IS NULL THEN
      v_binding."binding_id" := gen_random_uuid();
      INSERT INTO "catalog"."discovery_unit_bindings" (
        "binding_id", "tenant_id", "attribute_definition_id", "unit_symbol", "current_revision"
      )
      VALUES (v_binding."binding_id", p_tenant_id, p_attribute_definition_id, v_symbol."symbol", 1);
      INSERT INTO "catalog"."discovery_unit_binding_revisions" (
        "tenant_id", "binding_id", "revision", "unit_id", "unit_revision", "state", "reason",
        "action_invocation_id", "acting_principal_id"
      )
      VALUES (
        p_tenant_id, v_binding."binding_id", 1, v_target_id, v_target_revision, 'BOUND',
        'Catalog standard length unit of a length attribute', gen_random_uuid(), p_principal_id
      );
    ELSE
      INSERT INTO "catalog"."discovery_unit_binding_revisions" (
        "tenant_id", "binding_id", "revision", "unit_id", "unit_revision", "state", "reason",
        "action_invocation_id", "acting_principal_id"
      )
      VALUES (
        p_tenant_id, v_binding."binding_id", v_binding."current_revision" + 1, v_target_id, v_target_revision,
        v_binding."state", 'Catalog length conversion carried from the former cm and mm rule',
        gen_random_uuid(), p_principal_id
      );
      UPDATE "catalog"."discovery_unit_bindings" SET "current_revision" = v_binding."current_revision" + 1,
        "updated_at" = now()
      WHERE "tenant_id" = p_tenant_id AND "binding_id" = v_binding."binding_id";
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
