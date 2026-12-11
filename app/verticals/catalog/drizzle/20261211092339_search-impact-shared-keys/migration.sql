ALTER TABLE "catalog"."search_source_impacts" ADD COLUMN "shared_kind" text;--> statement-breakpoint
ALTER TABLE "catalog"."search_source_impacts" ADD COLUMN "shared_id" uuid;--> statement-breakpoint
ALTER TABLE "catalog"."search_source_impacts" ADD CONSTRAINT "catalog_search_source_impacts_shared_key_ck" CHECK (("shared_kind" is null and "shared_id" is null) or ("impact_kind" = 'SHARED_FAMILY' and (("shared_kind" = 'CLASSIFICATION' and "shared_id" is null) or ("shared_kind" in ('CATEGORY', 'BRAND', 'ATTRIBUTE') and "shared_id" is not null))));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_attribute_definition_revisions"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_attribute_definitions"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'ATTRIBUTE_DEFINITION',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_brand_revisions"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'BRAND', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'BRAND', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'BRAND', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_brands"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'BRAND', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'BRAND', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'BRAND',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'BRAND', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."brand_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."brand_id", src."name", src."lifecycle_state", src."current_revision"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."brand_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."brand_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."brand_id", src."name", src."lifecycle_state", src."current_revision"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_controlled_attribute_value_revisions"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_controlled_attribute_values"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CONTROLLED_VALUE',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'ATTRIBUTE', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."attribute_definition_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_product_categories"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'CATEGORY', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."category_id" AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'CATEGORY', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."category_id" AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'CATEGORY', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."category_id" AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."category_id", same."parent_category_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."category_id", src."parent_category_id", src."name", src."lifecycle_state", src."current_revision"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", src."category_id" AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."category_id", same."parent_category_id", same."name", same."lifecycle_state", same."current_revision") = jsonb_build_array(src."tenant_id", src."category_id", src."parent_category_id", src."name", src."lifecycle_state", src."current_revision"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_product_category_hierarchy_revisions"()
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
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'CLASSIFICATION', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", NULL::uuid AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'CLASSIFICATION', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", NULL::uuid AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'CATEGORY_HIERARCHY',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", 'CLASSIFICATION', changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", NULL::uuid AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE jsonb_build_array(same."tenant_id", same."hierarchy_revision", same."assignment_revision") = jsonb_build_array(src."tenant_id", src."hierarchy_revision", src."assignment_revision"))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", NULL::uuid AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE jsonb_build_array(same."tenant_id", same."hierarchy_revision", same."assignment_revision") = jsonb_build_array(src."tenant_id", src."hierarchy_revision", src."assignment_revision"))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
