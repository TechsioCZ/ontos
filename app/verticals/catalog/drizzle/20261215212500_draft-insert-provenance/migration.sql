CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_products"()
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
  SELECT DISTINCT changed."tenant_id", CASE WHEN changed."lifecycle_state" = 'DRAFT' THEN 'DRAFT_PRODUCT_INSERT' ELSE 'PRODUCT' END,
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", src."product_id" AS "product_id", src."lifecycle_state"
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
