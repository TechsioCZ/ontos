CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_discovery_field_grant_revisions"()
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
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN head."resource_type" = 'commerce.catalog.product-category'
      AND head."scope" = 'B2C_GUEST_DISCOVERY'
      AND head."member_variant_id" IS NULL AND head."attribute_definition_id" IS NULL
      AND ((head."field" = 'CATEGORY_IDENTITY' AND head."language" IS NULL)
        OR (head."field" = 'CATEGORY_LABEL' AND head."language" IS NOT NULL)) THEN head."resource_id" END AS "shared_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."discovery_field_grants" AS head ON head."tenant_id" = src."tenant_id" AND head."grant_id" = src."grant_id"
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN head."resource_type" = 'commerce.catalog.product-category'
      AND head."scope" = 'B2C_GUEST_DISCOVERY'
      AND head."member_variant_id" IS NULL AND head."attribute_definition_id" IS NULL
      AND ((head."field" = 'CATEGORY_IDENTITY' AND head."language" IS NULL)
        OR (head."field" = 'CATEGORY_LABEL' AND head."language" IS NOT NULL)) THEN head."resource_id" END AS "shared_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."discovery_field_grants" AS head ON head."tenant_id" = src."tenant_id" AND head."grant_id" = src."grant_id"
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN head."resource_type" = 'commerce.catalog.product-category'
      AND head."scope" = 'B2C_GUEST_DISCOVERY'
      AND head."member_variant_id" IS NULL AND head."attribute_definition_id" IS NULL
      AND ((head."field" = 'CATEGORY_IDENTITY' AND head."language" IS NULL)
        OR (head."field" = 'CATEGORY_LABEL' AND head."language" IS NOT NULL)) THEN head."resource_id" END AS "shared_id"
    FROM old_rows AS src
    LEFT JOIN "catalog"."discovery_field_grants" AS head ON head."tenant_id" = src."tenant_id" AND head."grant_id" = src."grant_id"
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN head."resource_type" = 'commerce.catalog.product-category'
      AND head."scope" = 'B2C_GUEST_DISCOVERY'
      AND head."member_variant_id" IS NULL AND head."attribute_definition_id" IS NULL
      AND ((head."field" = 'CATEGORY_IDENTITY' AND head."language" IS NULL)
        OR (head."field" = 'CATEGORY_LABEL' AND head."language" IS NOT NULL)) THEN head."resource_id" END AS "shared_id"
    FROM new_rows AS src
    LEFT JOIN "catalog"."discovery_field_grants" AS head ON head."tenant_id" = src."tenant_id" AND head."grant_id" = src."grant_id"
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE to_jsonb(same) = to_jsonb(src))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_discovery_field_grants"()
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
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category'
      AND src."scope" = 'B2C_GUEST_DISCOVERY'
      AND src."member_variant_id" IS NULL AND src."attribute_definition_id" IS NULL
      AND ((src."field" = 'CATEGORY_IDENTITY' AND src."language" IS NULL)
        OR (src."field" = 'CATEGORY_LABEL' AND src."language" IS NOT NULL)) THEN src."resource_id" END AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category'
      AND src."scope" = 'B2C_GUEST_DISCOVERY'
      AND src."member_variant_id" IS NULL AND src."attribute_definition_id" IS NULL
      AND ((src."field" = 'CATEGORY_IDENTITY' AND src."language" IS NULL)
        OR (src."field" = 'CATEGORY_LABEL' AND src."language" IS NOT NULL)) THEN src."resource_id" END AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'FIELD_GRANT',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category'
      AND src."scope" = 'B2C_GUEST_DISCOVERY'
      AND src."member_variant_id" IS NULL AND src."attribute_definition_id" IS NULL
      AND ((src."field" = 'CATEGORY_IDENTITY' AND src."language" IS NULL)
        OR (src."field" = 'CATEGORY_LABEL' AND src."language" IS NOT NULL)) THEN src."resource_id" END AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category'
      AND src."scope" = 'B2C_GUEST_DISCOVERY'
      AND src."member_variant_id" IS NULL AND src."attribute_definition_id" IS NULL
      AND ((src."field" = 'CATEGORY_IDENTITY' AND src."language" IS NULL)
        OR (src."field" = 'CATEGORY_LABEL' AND src."language" IS NOT NULL)) THEN src."resource_id" END AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "catalog"."fence_search_source_discovery_localized_labels"()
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
  SELECT DISTINCT changed."tenant_id", 'LOCALIZED_LABEL',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category' THEN src."resource_id" END AS "shared_id"
    FROM new_rows AS src
  ) AS changed;
  ELSIF TG_OP = 'DELETE' THEN
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'LOCALIZED_LABEL',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category' THEN src."resource_id" END AS "shared_id"
    FROM old_rows AS src
  ) AS changed;
  ELSE
  INSERT INTO "catalog"."search_source_impacts" ("tenant_id", "family", "impact_kind", "product_id", "shared_kind", "shared_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", 'LOCALIZED_LABEL',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", CASE WHEN changed."shared_id" IS NOT NULL THEN 'CATEGORY' END, changed."shared_id", v_statement_id
  FROM (
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category' THEN src."resource_id" END AS "shared_id"
    FROM old_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM new_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
    UNION ALL
    SELECT src."tenant_id" AS "tenant_id", NULL::uuid AS "product_id", CASE WHEN src."resource_type" = 'commerce.catalog.product-category' THEN src."resource_id" END AS "shared_id"
    FROM new_rows AS src
    WHERE NOT EXISTS (SELECT 1 FROM old_rows AS same WHERE (to_jsonb(same) - ARRAY['updated_at']::text[]) = (to_jsonb(src) - ARRAY['updated_at']::text[]))
  ) AS changed;
  END IF;
  RETURN NULL;
END;
$function$;
